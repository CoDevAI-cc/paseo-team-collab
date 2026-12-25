import React, { memo, useCallback, useMemo, useState } from "react";
import { Pressable, StyleSheet, Switch, Text, View } from "react-native";
import { type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import {
  cloneEmptyTierModels,
  inferProviderFamily,
  resolveCatalogEntryTiers,
  ROUTING_CAPABILITY_REQUIREMENTS,
  ROUTING_TIERS,
  type HostModelRoutingSettings,
  type RoutingCapabilityRequirement,
  type RoutingCatalogEntry,
  type RoutingTier,
  type RoutingTierModels,
  type TeamCollabModelRoutingPoolInspectOutput,
} from "../shared/contracts.js";
import { useTeamCollabTranslation } from "./messages.js";
import { ActionButton, formatCompactNumber, monoFontFamily, StatusTag } from "./ui-primitives.js";

export type DiscoveredModelItem =
  TeamCollabModelRoutingPoolInspectOutput["discoveredModels"][number];

export interface ModelRoutingPoolEditorProps {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  draft: HostModelRoutingSettings;
  presetIds: readonly string[];
  poolInspect: TeamCollabModelRoutingPoolInspectOutput | null;
  inspectLoading: boolean;
  inspectError: string | null;
  hostEditable: boolean;
  controlsDisabled: boolean;
  softLimitTextBySpec: Readonly<Record<string, string>>;
  hardLimitTextBySpec: Readonly<Record<string, string>>;
  providerLimitTextByProvider: Readonly<Record<string, string>>;
  onRedetect(): void;
  onApplyRecommendations(overwriteManual: boolean): void;
  onUpdateDraft(updater: (prev: HostModelRoutingSettings) => HostModelRoutingSettings): void;
  onChangeSoftLimitText(spec: string, value: string): void;
  onChangeHardLimitText(spec: string, value: string): void;
  onChangeProviderLimitText(provider: string, value: string): void;
  onAddProviderLimit(provider: string, limitText: string): void;
  onRemoveProviderLimit(provider: string): void;
}

export function splitModelSpec(spec: string): { provider: string; modelId: string } {
  const trimmed = spec.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slashIdx).trim(),
      modelId: trimmed.slice(slashIdx + 1).trim(),
    };
  }
  return { provider: trimmed, modelId: trimmed };
}

export function sanitizeSpecTestId(spec: string): string {
  return spec.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function buildFallbackCatalogEntry(
  spec: string,
  discovered?: DiscoveredModelItem,
  recommended?: RoutingCatalogEntry,
): RoutingCatalogEntry {
  if (recommended) {
    return {
      enabled: recommended.enabled !== false,
      family: recommended.family,
      ...(recommended.tier !== undefined ? { tier: recommended.tier } : {}),
      ...(recommended.tiers !== undefined ? { tiers: [...recommended.tiers] } : {}),
      caps: { ...recommended.caps },
      ...(recommended.softConcurrencyLimit !== undefined
        ? { softConcurrencyLimit: recommended.softConcurrencyLimit }
        : {}),
      ...(recommended.hardConcurrencyLimit !== undefined
        ? { hardConcurrencyLimit: recommended.hardConcurrencyLimit }
        : {}),
      excludePresets: [...(recommended.excludePresets ?? [])],
      ...(recommended.thinkingOptionId !== undefined
        ? { thinkingOptionId: recommended.thinkingOptionId }
        : {}),
      source: "manual",
    };
  }
  const tiers = discovered?.recommendedTiers?.length
    ? [...discovered.recommendedTiers]
    : (["standard"] as RoutingTier[]);
  return {
    enabled: discovered ? !discovered.legacy : true,
    family: discovered?.family || inferProviderFamily(spec),
    tier: tiers[0],
    tiers,
    caps: discovered?.caps ? { ...discovered.caps } : {},
    excludePresets: [],
    ...(discovered?.defaultThinkingOptionId
      ? { thinkingOptionId: discovered.defaultThinkingOptionId }
      : {}),
    source: "manual",
  };
}

/** Toggles tier membership for a pool model, syncing `tiers`, `tier`, and `tierModels[tier]`. */
export function toggleCatalogEntryTier(
  prev: HostModelRoutingSettings,
  spec: string,
  tier: RoutingTier,
  fallback?: { discovered?: DiscoveredModelItem; recommended?: RoutingCatalogEntry },
): HostModelRoutingSettings {
  const existing = prev.catalog[spec];
  const baseEntry = existing
    ? {
        ...existing,
        caps: { ...existing.caps },
        excludePresets: [...(existing.excludePresets ?? [])],
      }
    : buildFallbackCatalogEntry(spec, fallback?.discovered, fallback?.recommended);

  const currentTiers = resolveCatalogEntryTiers(baseEntry);
  const hasTier = currentTiers.includes(tier);
  const nextTiers = hasTier
    ? currentTiers.filter((item) => item !== tier)
    : ROUTING_TIERS.filter((item) => item === tier || currentTiers.includes(item));

  const nextEntry: RoutingCatalogEntry = {
    ...baseEntry,
    tiers: nextTiers,
    source: "manual",
  };
  if (nextTiers.length > 0) {
    nextEntry.tier = nextTiers[0];
  } else {
    delete nextEntry.tier;
  }

  const prevTierQueue = [...(prev.tierModels?.[tier] ?? [])];
  let nextTierQueue: string[];
  if (hasTier) {
    nextTierQueue = prevTierQueue.filter((item) => item !== spec);
  } else if (prevTierQueue.includes(spec)) {
    nextTierQueue = prevTierQueue;
  } else {
    nextTierQueue = [...prevTierQueue, spec];
  }

  return {
    ...prev,
    catalog: {
      ...prev.catalog,
      [spec]: nextEntry,
    },
    tierModels: {
      ...(prev.tierModels ?? cloneEmptyTierModels()),
      [tier]: nextTierQueue,
    },
  };
}

/** Applies recommended catalog & tier queues, preserving `source: "manual"` entries unless overwriteManual is true. */
export function applyRecommendedPoolToDraft(
  prev: HostModelRoutingSettings,
  recommendedCatalog: Readonly<Record<string, RoutingCatalogEntry>>,
  recommendedTierModels: RoutingTierModels,
  options?: { overwriteManual?: boolean },
): HostModelRoutingSettings {
  const overwriteManual = Boolean(options?.overwriteManual);
  const nextCatalog: Record<string, RoutingCatalogEntry> = {};

  if (!overwriteManual) {
    Object.entries(prev.catalog).forEach(([spec, entry]) => {
      if (entry && entry.source === "manual") {
        nextCatalog[spec] = {
          ...entry,
          caps: { ...entry.caps },
          ...(entry.tiers !== undefined ? { tiers: [...entry.tiers] } : {}),
          excludePresets: [...(entry.excludePresets ?? [])],
        };
      }
    });
  }

  Object.entries(recommendedCatalog).forEach(([spec, recEntry]) => {
    if (!recEntry) return;
    if (!overwriteManual && nextCatalog[spec]?.source === "manual") {
      return;
    }
    const tiers = resolveCatalogEntryTiers(recEntry);
    nextCatalog[spec] = {
      enabled: recEntry.enabled !== false,
      family: recEntry.family,
      ...(tiers.length > 0 ? { tier: tiers[0] } : {}),
      tiers,
      caps: { ...recEntry.caps },
      ...(recEntry.softConcurrencyLimit !== undefined
        ? { softConcurrencyLimit: recEntry.softConcurrencyLimit }
        : {}),
      ...(recEntry.hardConcurrencyLimit !== undefined
        ? { hardConcurrencyLimit: recEntry.hardConcurrencyLimit }
        : {}),
      excludePresets: [...(recEntry.excludePresets ?? [])],
      ...(recEntry.thinkingOptionId !== undefined
        ? { thinkingOptionId: recEntry.thinkingOptionId }
        : {}),
      source: "auto",
    };
  });

  const nextTierModels = cloneEmptyTierModels();
  ROUTING_TIERS.forEach((tier) => {
    const queue: string[] = [];
    const seen = new Set<string>();
    const recList = recommendedTierModels[tier] ?? [];
    recList.forEach((spec) => {
      if (seen.has(spec)) return;
      const entry = nextCatalog[spec];
      if (!entry || entry.enabled === false) return;
      if (!resolveCatalogEntryTiers(entry).includes(tier)) return;
      seen.add(spec);
      queue.push(spec);
    });

    if (!overwriteManual) {
      const prevTierList = prev.tierModels?.[tier] ?? [];
      prevTierList.forEach((spec) => {
        if (seen.has(spec)) return;
        const entry = nextCatalog[spec];
        if (!entry || entry.source !== "manual" || entry.enabled === false) return;
        if (!resolveCatalogEntryTiers(entry).includes(tier)) return;
        seen.add(spec);
        queue.push(spec);
      });
      Object.entries(nextCatalog).forEach(([spec, entry]) => {
        if (seen.has(spec)) return;
        if (entry.source !== "manual" || entry.enabled === false) return;
        if (!resolveCatalogEntryTiers(entry).includes(tier)) return;
        seen.add(spec);
        queue.push(spec);
      });
    }

    nextTierModels[tier] = queue;
  });

  return {
    ...prev,
    catalog: nextCatalog,
    tierModels: nextTierModels,
  };
}

function parseOptionalInt(raw: string | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return Number.NaN;
  return Number(trimmed);
}

export const ModelRoutingPoolEditor = memo(function ModelRoutingPoolEditor({
  theme,
  layout,
  draft,
  presetIds,
  poolInspect,
  inspectLoading,
  inspectError,
  hostEditable,
  controlsDisabled,
  softLimitTextBySpec,
  hardLimitTextBySpec,
  providerLimitTextByProvider,
  onRedetect,
  onApplyRecommendations,
  onUpdateDraft,
  onChangeSoftLimitText,
  onChangeHardLimitText,
  onChangeProviderLimitText,
  onAddProviderLimit,
  onRemoveProviderLimit,
}: ModelRoutingPoolEditorProps) {
  const { t } = useTeamCollabTranslation();
  const mono = monoFontFamily(layout.platform);

  const [providerFilter, setProviderFilter] = useState<string>("__all__");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [enabledOnly, setEnabledOnly] = useState<boolean>(false);
  const [expandedAdvBySpec, setExpandedAdvBySpec] = useState<Record<string, boolean>>({});
  const [showAddForm, setShowAddForm] = useState<boolean>(false);
  const [addSpecText, setAddSpecText] = useState<string>("");
  const [addFamilyText, setAddFamilyText] = useState<string>("");
  const [addTiers, setAddTiers] = useState<RoutingTier[]>(["standard"]);
  const [addSoftText, setAddSoftText] = useState<string>("");
  const [addHardText, setAddHardText] = useState<string>("");
  const [addFormError, setAddFormError] = useState<string | null>(null);
  const [showRebuildPrompt, setShowRebuildPrompt] = useState<boolean>(false);
  const [providerLimitsExpanded, setProviderLimitsExpanded] = useState<boolean>(false);
  const [newProviderName, setNewProviderName] = useState<string>("");
  const [newProviderLimitText, setNewProviderLimitText] = useState<string>("2");

  const discoveredBySpec = useMemo(() => {
    const map = new Map<string, DiscoveredModelItem>();
    (poolInspect?.discoveredModels ?? []).forEach((item) => {
      map.set(item.spec, item);
    });
    return map;
  }, [poolInspect?.discoveredModels]);

  const thinkingOptionsBySpec = useMemo(() => {
    const map = new Map<string, readonly { id: string; label: string }[]>();
    (poolInspect?.providers ?? []).forEach((prov) => {
      (prov.modelOptions ?? []).forEach((opt) => {
        if (opt.thinkingOptions && opt.thinkingOptions.length > 0) {
          map.set(
            `${prov.provider}/${opt.id}`,
            opt.thinkingOptions.map((item) => ({ id: item.id, label: item.label })),
          );
        }
      });
    });
    return map;
  }, [poolInspect?.providers]);

  const circuitByProvider = useMemo(() => {
    const map = new Map<string, TeamCollabModelRoutingPoolInspectOutput["circuitStates"][number]>();
    (poolInspect?.circuitStates ?? []).forEach((state) => {
      map.set(state.providerKey.toLowerCase(), state);
    });
    return map;
  }, [poolInspect?.circuitStates]);

  const allPoolSpecs = useMemo(() => {
    const specSet = new Set<string>();
    Object.keys(draft.catalog).forEach((spec) => specSet.add(spec));
    (poolInspect?.discoveredModels ?? []).forEach((item) => specSet.add(item.spec));
    return Array.from(specSet).sort((a, b) => {
      const aEntry = draft.catalog[a];
      const bEntry = draft.catalog[b];
      const aEnabled = aEntry
        ? aEntry.enabled !== false
        : !(discoveredBySpec.get(a)?.legacy ?? false);
      const bEnabled = bEntry
        ? bEntry.enabled !== false
        : !(discoveredBySpec.get(b)?.legacy ?? false);
      if (aEnabled !== bEnabled) return aEnabled ? -1 : 1;
      return a.localeCompare(b);
    });
  }, [discoveredBySpec, draft.catalog, poolInspect?.discoveredModels]);

  const providerList = useMemo(() => {
    const set = new Set<string>();
    allPoolSpecs.forEach((spec) => {
      const { provider } = splitModelSpec(spec);
      if (provider) set.add(provider);
    });
    (poolInspect?.providers ?? []).forEach((prov) => {
      if (prov.provider) set.add(prov.provider);
    });
    return Array.from(set).sort();
  }, [allPoolSpecs, poolInspect?.providers]);

  const manualCount = useMemo(
    () => Object.values(draft.catalog).filter((entry) => entry && entry.source === "manual").length,
    [draft.catalog],
  );

  const hasRecommendations = Boolean(
    poolInspect && Object.keys(poolInspect.recommendedCatalog).length > 0,
  );

  const filteredSpecs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allPoolSpecs.filter((spec) => {
      const { provider, modelId } = splitModelSpec(spec);
      if (providerFilter !== "__all__" && provider !== providerFilter) {
        return false;
      }
      const entry = draft.catalog[spec];
      const discovered = discoveredBySpec.get(spec);
      const isEnabled = entry ? entry.enabled !== false : !(discovered?.legacy ?? false);
      if (enabledOnly && !isEnabled) {
        return false;
      }
      if (!q) return true;
      const family = entry?.family ?? discovered?.family ?? "";
      const label = discovered?.label ?? "";
      return (
        spec.toLowerCase().includes(q) ||
        provider.toLowerCase().includes(q) ||
        modelId.toLowerCase().includes(q) ||
        family.toLowerCase().includes(q) ||
        label.toLowerCase().includes(q)
      );
    });
  }, [allPoolSpecs, discoveredBySpec, draft.catalog, enabledOnly, providerFilter, searchQuery]);

  const ensureEntryUpdated = useCallback(
    (spec: string, mutator: (entry: RoutingCatalogEntry) => RoutingCatalogEntry) => {
      const discovered = discoveredBySpec.get(spec);
      const recommended = poolInspect?.recommendedCatalog[spec];
      onUpdateDraft((prev) => {
        const current = prev.catalog[spec]
          ? {
              ...prev.catalog[spec]!,
              caps: { ...prev.catalog[spec]!.caps },
              excludePresets: [...(prev.catalog[spec]!.excludePresets ?? [])],
            }
          : buildFallbackCatalogEntry(spec, discovered, recommended);
        const nextEntry = mutator(current);
        return {
          ...prev,
          catalog: {
            ...prev.catalog,
            [spec]: nextEntry,
          },
        };
      });
    },
    [discoveredBySpec, onUpdateDraft, poolInspect?.recommendedCatalog],
  );

  const handleToggleEnabled = useCallback(
    (spec: string, nextEnabled: boolean) => {
      if (controlsDisabled) return;
      ensureEntryUpdated(spec, (entry) => ({
        ...entry,
        enabled: nextEnabled,
        source: "manual",
      }));
    },
    [controlsDisabled, ensureEntryUpdated],
  );

  const handleToggleTier = useCallback(
    (spec: string, tier: RoutingTier) => {
      if (controlsDisabled) return;
      const discovered = discoveredBySpec.get(spec);
      const recommended = poolInspect?.recommendedCatalog[spec];
      onUpdateDraft((prev) =>
        toggleCatalogEntryTier(prev, spec, tier, { discovered, recommended }),
      );
    },
    [controlsDisabled, discoveredBySpec, onUpdateDraft, poolInspect?.recommendedCatalog],
  );

  const handleToggleCap = useCallback(
    (spec: string, cap: RoutingCapabilityRequirement) => {
      if (controlsDisabled) return;
      ensureEntryUpdated(spec, (entry) => ({
        ...entry,
        caps: {
          ...entry.caps,
          [cap]: !entry.caps[cap],
        },
        source: "manual",
      }));
    },
    [controlsDisabled, ensureEntryUpdated],
  );

  const handleToggleExcludePreset = useCallback(
    (spec: string, presetId: string) => {
      if (controlsDisabled) return;
      ensureEntryUpdated(spec, (entry) => {
        const list = entry.excludePresets ?? [];
        const nextList = list.includes(presetId)
          ? list.filter((item) => item !== presetId)
          : [...list, presetId];
        return {
          ...entry,
          excludePresets: nextList,
          source: "manual",
        };
      });
    },
    [controlsDisabled, ensureEntryUpdated],
  );

  const handleRemoveFromCatalog = useCallback(
    (spec: string) => {
      if (controlsDisabled) return;
      onUpdateDraft((prev) => {
        const nextCatalog = { ...prev.catalog };
        delete nextCatalog[spec];
        const nextTierModels = cloneEmptyTierModels();
        ROUTING_TIERS.forEach((tier) => {
          nextTierModels[tier] = (prev.tierModels?.[tier] ?? []).filter((item) => item !== spec);
        });
        return {
          ...prev,
          catalog: nextCatalog,
          tierModels: nextTierModels,
        };
      });
    },
    [controlsDisabled, onUpdateDraft],
  );

  const handleSubmitAddModel = useCallback(() => {
    if (controlsDisabled) return;
    const spec = addSpecText.trim();
    if (!spec || !spec.includes("/") || spec.startsWith("/") || spec.endsWith("/")) {
      setAddFormError(t("modelRouting.poolAddInvalidSpec"));
      return;
    }
    if (draft.catalog[spec]) {
      setAddFormError(t("modelRouting.poolAddDuplicateSpec"));
      return;
    }
    const softParsed = parseOptionalInt(addSoftText);
    const hardParsed = parseOptionalInt(addHardText);
    if (
      (softParsed !== null && (Number.isNaN(softParsed) || softParsed < 1 || softParsed > 100)) ||
      (hardParsed !== null && (Number.isNaN(hardParsed) || hardParsed < 1 || hardParsed > 100))
    ) {
      setAddFormError(t("modelRouting.validationCatalogConcurrencyRange", { spec }));
      return;
    }
    if (softParsed !== null && hardParsed !== null && softParsed > hardParsed) {
      setAddFormError(t("modelRouting.validationCatalogSoftGtHard", { spec }));
      return;
    }
    const family = addFamilyText.trim() || inferProviderFamily(spec);
    const tiers = [...addTiers];
    const entry: RoutingCatalogEntry = {
      enabled: true,
      family,
      ...(tiers.length > 0 ? { tier: tiers[0] } : {}),
      tiers,
      caps: { tools: true },
      ...(softParsed !== null ? { softConcurrencyLimit: softParsed } : {}),
      ...(hardParsed !== null ? { hardConcurrencyLimit: hardParsed } : {}),
      excludePresets: [],
      source: "manual",
    };

    onUpdateDraft((prev) => {
      const nextTierModels = { ...(prev.tierModels ?? cloneEmptyTierModels()) };
      tiers.forEach((tier) => {
        const list = [...(nextTierModels[tier] ?? [])];
        if (!list.includes(spec)) {
          list.push(spec);
        }
        nextTierModels[tier] = list;
      });
      return {
        ...prev,
        catalog: {
          ...prev.catalog,
          [spec]: entry,
        },
        tierModels: nextTierModels,
      };
    });
    if (softParsed !== null) {
      onChangeSoftLimitText(spec, String(softParsed));
    }
    if (hardParsed !== null) {
      onChangeHardLimitText(spec, String(hardParsed));
    }
    setAddSpecText("");
    setAddFamilyText("");
    setAddTiers(["standard"]);
    setAddSoftText("");
    setAddHardText("");
    setAddFormError(null);
    setShowAddForm(false);
  }, [
    addFamilyText,
    addHardText,
    addSoftText,
    addSpecText,
    addTiers,
    controlsDisabled,
    draft.catalog,
    onChangeHardLimitText,
    onChangeSoftLimitText,
    onUpdateDraft,
    t,
  ]);

  const providerLimitEntries = useMemo(
    () =>
      Object.entries(draft.providerConcurrencyLimits ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    [draft.providerConcurrencyLimits],
  );

  return (
    <View testID="model-routing-pool-section" style={styles.sectionWrap}>
      {/* Top toolbar */}
      <View style={styles.toolbarHeader}>
        <View style={styles.toolbarTitleCol}>
          <View style={styles.inlineRow}>
            <Icon name="Cpu" size={14} color={theme.colors.accent} />
            <Text style={[styles.heading, { color: theme.colors.foreground }]}>
              {t("modelRouting.poolHeading")}
            </Text>
          </View>
          <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
            {t("modelRouting.poolSummary", {
              models: allPoolSpecs.length,
              providers: providerList.length,
            })}
          </Text>
        </View>

        <View style={styles.toolbarActions}>
          <ActionButton
            testID="model-routing-pool-redetect-btn"
            label={
              inspectLoading
                ? t("modelRouting.poolRedetectingAction")
                : t("modelRouting.poolRedetectAction")
            }
            icon="RefreshCw"
            variant="outline"
            compactSize
            disabled={inspectLoading}
            theme={theme}
            compactLayout={layout.compact}
            onPress={onRedetect}
          />
          {hostEditable ? (
            <ActionButton
              testID="model-routing-pool-apply-rec-btn"
              label={t("modelRouting.poolApplyRecAction")}
              icon="Sparkles"
              variant="outline"
              compactSize
              disabled={controlsDisabled || !hasRecommendations}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => {
                onApplyRecommendations(false);
                if (manualCount > 0) {
                  setShowRebuildPrompt(true);
                }
              }}
            />
          ) : null}
          {hostEditable ? (
            <ActionButton
              testID="model-routing-pool-add-btn"
              label={t("modelRouting.poolAddModelAction")}
              icon="Plus"
              variant="outline"
              compactSize
              disabled={controlsDisabled}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => {
                setShowAddForm((prev) => !prev);
                setAddFormError(null);
              }}
            />
          ) : null}
        </View>
      </View>

      {inspectError ? (
        <View
          style={[
            styles.banner,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.statusWarning },
          ]}
        >
          <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
          <Text style={[styles.bannerText, { color: theme.colors.foregroundMuted }]}>
            {inspectError}
          </Text>
        </View>
      ) : null}

      {showRebuildPrompt && hostEditable && hasRecommendations && manualCount > 0 ? (
        <View
          testID="model-routing-pool-rebuild-banner"
          style={[
            styles.banner,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="Info" size={13} color={theme.colors.accent} />
          <Text style={[styles.bannerText, { color: theme.colors.foregroundMuted }]}>
            {t("modelRouting.poolRebuildConfirmHint", { count: manualCount })}
          </Text>
          <ActionButton
            testID="model-routing-pool-rebuild-all-btn"
            label={t("modelRouting.poolRebuildAllAction")}
            variant="outline"
            compactSize
            disabled={controlsDisabled}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => {
              onApplyRecommendations(true);
              setShowRebuildPrompt(false);
            }}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("modelRouting.poolAddCancel")}
            onPress={() => setShowRebuildPrompt(false)}
            style={styles.dismissBtn}
          >
            <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      {/* Inline Add Model Form */}
      {showAddForm && hostEditable ? (
        <View
          testID="model-routing-pool-add-form"
          style={[
            styles.addFormCard,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
          ]}
        >
          <Text style={[styles.subHeading, { color: theme.colors.foreground }]}>
            {t("modelRouting.poolAddFormTitle")}
          </Text>
          <View style={layout.compact ? styles.stackedCols : styles.twoCols}>
            <View style={styles.col}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                {t("modelRouting.poolAddSpecLabel")}
              </Text>
              <TextInput
                testID="model-routing-pool-add-spec-input"
                editable={!controlsDisabled}
                value={addSpecText}
                placeholder="provider/model"
                placeholderTextColor={theme.colors.foregroundMuted}
                onChangeText={(val) => {
                  setAddSpecText(val);
                  setAddFormError(null);
                }}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    fontFamily: mono,
                  },
                ]}
              />
            </View>
            <View style={styles.col}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                {t("modelRouting.poolFieldFamily")}
              </Text>
              <TextInput
                testID="model-routing-pool-add-family-input"
                editable={!controlsDisabled}
                value={addFamilyText}
                placeholder="family"
                placeholderTextColor={theme.colors.foregroundMuted}
                onChangeText={setAddFamilyText}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    fontFamily: mono,
                  },
                ]}
              />
            </View>
          </View>

          <View style={styles.chipRow}>
            {ROUTING_TIERS.map((tier) => {
              const selected = addTiers.includes(tier);
              return (
                <Pressable
                  key={tier}
                  testID={`model-routing-pool-add-tier-${tier}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() =>
                    setAddTiers((prev) =>
                      prev.includes(tier)
                        ? prev.filter((item) => item !== tier)
                        : ROUTING_TIERS.filter((item) => item === tier || prev.includes(item)),
                    )
                  }
                  style={({ pressed }) => [
                    styles.tierChip,
                    {
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                    pressed && styles.pressedDim,
                  ]}
                >
                  <Text
                    style={[
                      styles.tierChipText,
                      {
                        color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontWeight: selected ? "600" : "400",
                      },
                    ]}
                  >
                    {t(`modelRouting.tier.${tier}`)}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={layout.compact ? styles.stackedCols : styles.twoCols}>
            <View style={styles.col}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                {t("modelRouting.poolFieldSoftLimit")}
              </Text>
              <TextInput
                testID="model-routing-pool-add-soft-input"
                editable={!controlsDisabled}
                keyboardType="numeric"
                value={addSoftText}
                placeholder="2"
                placeholderTextColor={theme.colors.foregroundMuted}
                onChangeText={setAddSoftText}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    fontFamily: mono,
                  },
                ]}
              />
            </View>
            <View style={styles.col}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                {t("modelRouting.poolFieldHardLimit")}
              </Text>
              <TextInput
                testID="model-routing-pool-add-hard-input"
                editable={!controlsDisabled}
                keyboardType="numeric"
                value={addHardText}
                placeholder="4"
                placeholderTextColor={theme.colors.foregroundMuted}
                onChangeText={setAddHardText}
                style={[
                  styles.input,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    fontFamily: mono,
                  },
                ]}
              />
            </View>
          </View>

          {addFormError ? (
            <Text style={[styles.inlineError, { color: theme.colors.statusDanger }]}>
              {addFormError}
            </Text>
          ) : null}

          <View style={styles.addFormActions}>
            <ActionButton
              label={t("modelRouting.poolAddCancel")}
              variant="ghost"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => {
                setShowAddForm(false);
                setAddFormError(null);
              }}
            />
            <ActionButton
              testID="model-routing-pool-add-submit"
              label={t("modelRouting.poolAddSubmit")}
              icon="Check"
              variant="primary"
              compactSize
              disabled={controlsDisabled}
              theme={theme}
              compactLayout={layout.compact}
              onPress={handleSubmitAddModel}
            />
          </View>
        </View>
      ) : null}

      {/* Filter bar */}
      <View style={styles.filterBar}>
        <View style={styles.chipRow}>
          <Pressable
            testID="model-routing-pool-filter-provider-all"
            accessibilityRole="button"
            accessibilityState={{ selected: providerFilter === "__all__" }}
            onPress={() => setProviderFilter("__all__")}
            style={({ pressed }) => [
              styles.filterChip,
              {
                minHeight: layout.compact ? 30 : 24,
                backgroundColor:
                  providerFilter === "__all__" ? theme.colors.surface2 : theme.colors.surface0,
                borderColor:
                  providerFilter === "__all__" ? theme.colors.accent : theme.colors.border,
              },
              pressed && styles.pressedDim,
            ]}
          >
            <Text
              style={[
                styles.filterChipText,
                {
                  color:
                    providerFilter === "__all__"
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted,
                },
              ]}
            >
              {t("modelRouting.poolFilterAll")}
            </Text>
          </Pressable>
          {providerList.map((prov) => {
            const active = providerFilter === prov;
            return (
              <Pressable
                key={prov}
                testID={`model-routing-pool-filter-provider-${prov}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setProviderFilter(prov)}
                style={({ pressed }) => [
                  styles.filterChip,
                  {
                    minHeight: layout.compact ? 30 : 24,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                  },
                  pressed && styles.pressedDim,
                ]}
              >
                <Text
                  style={[
                    styles.filterChipText,
                    {
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontFamily: mono,
                    },
                  ]}
                >
                  {prov}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={layout.compact ? styles.stackedCols : styles.searchRow}>
          <View style={styles.searchInputWrap}>
            <TextInput
              testID="model-routing-pool-search-input"
              value={searchQuery}
              placeholder={t("modelRouting.poolSearchPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              onChangeText={setSearchQuery}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            />
          </View>
          <Pressable
            testID="model-routing-pool-enabled-only-toggle"
            accessibilityRole="button"
            accessibilityState={{ selected: enabledOnly }}
            onPress={() => setEnabledOnly((prev) => !prev)}
            style={({ pressed }) => [
              styles.filterChip,
              {
                minHeight: layout.compact ? 34 : 32,
                backgroundColor: enabledOnly ? theme.colors.surface2 : theme.colors.surface0,
                borderColor: enabledOnly ? theme.colors.accent : theme.colors.border,
              },
              pressed && styles.pressedDim,
            ]}
          >
            {enabledOnly ? <Icon name="Check" size={12} color={theme.colors.accent} /> : null}
            <Text
              style={[
                styles.filterChipText,
                {
                  color: enabledOnly ? theme.colors.foreground : theme.colors.foregroundMuted,
                },
              ]}
            >
              {t("modelRouting.poolEnabledOnly")}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Model Cards Grid */}
      {filteredSpecs.length === 0 ? (
        <View
          style={[
            styles.emptyBox,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
            {t("modelRouting.poolEmpty")}
          </Text>
        </View>
      ) : (
        <View style={layout.compact ? styles.cardsStacked : styles.cardsGrid}>
          {filteredSpecs.map((spec) => {
            const safeSpec = sanitizeSpecTestId(spec);
            const { provider, modelId } = splitModelSpec(spec);
            const entry = draft.catalog[spec];
            const discovered = discoveredBySpec.get(spec);
            const recommended = poolInspect?.recommendedCatalog[spec];
            const effectiveEntry =
              entry ?? buildFallbackCatalogEntry(spec, discovered, recommended);
            const isEnabled = entry ? entry.enabled !== false : !(discovered?.legacy ?? false);
            const effectiveTiers = entry
              ? resolveCatalogEntryTiers(entry)
              : resolveCatalogEntryTiers(effectiveEntry);
            const circuitState = circuitByProvider.get(provider.toLowerCase());
            const activeCount = poolInspect?.concurrencyByModel[spec] ?? 0;
            const softText =
              softLimitTextBySpec[spec] ??
              (entry?.softConcurrencyLimit !== undefined ? String(entry.softConcurrencyLimit) : "");
            const hardText =
              hardLimitTextBySpec[spec] ??
              (entry?.hardConcurrencyLimit !== undefined ? String(entry.hardConcurrencyLimit) : "");
            const softVal = parseOptionalInt(softText);
            const hardVal = parseOptionalInt(hardText);
            const softGtHard =
              softVal !== null &&
              hardVal !== null &&
              !Number.isNaN(softVal) &&
              !Number.isNaN(hardVal) &&
              softVal > hardVal;
            const advOpen = Boolean(expandedAdvBySpec[spec]);
            const thinkingChoices = thinkingOptionsBySpec.get(spec) ?? [];
            const inCatalog = Boolean(entry);

            const concLabel = `${activeCount}/${
              entry?.softConcurrencyLimit ?? "-"
            }/${entry?.hardConcurrencyLimit ?? "-"}`;
            let concTone: "danger" | "warning" | "neutral" = "neutral";
            if (entry?.hardConcurrencyLimit && activeCount >= entry.hardConcurrencyLimit) {
              concTone = "danger";
            } else if (entry?.softConcurrencyLimit && activeCount >= entry.softConcurrencyLimit) {
              concTone = "warning";
            }
            const showAvailabilityBadge = Boolean(discovered || poolInspect);
            const isOnlineBadge = Boolean(discovered?.available);
            let circuitBadgeLabel: string | null = null;
            let circuitBadgeTone: "danger" | "warning" = "warning";
            if (circuitState?.open) {
              circuitBadgeLabel = t("modelRouting.poolStatusCircuitOpen");
              circuitBadgeTone = "danger";
            } else if (circuitState?.halfOpen) {
              circuitBadgeLabel = t("modelRouting.poolStatusHalfOpen");
              circuitBadgeTone = "warning";
            }
            const priceLabel =
              discovered &&
              discovered.inputPerMillionUsd !== null &&
              discovered.outputPerMillionUsd !== null
                ? `$${discovered.inputPerMillionUsd}/$${discovered.outputPerMillionUsd}`
                : null;
            const ctxLabel =
              discovered?.contextWindow && discovered.contextWindow > 0
                ? formatCompactNumber(discovered.contextWindow)
                : null;

            return (
              <View
                key={spec}
                testID={`model-routing-pool-card-${safeSpec}`}
                style={[
                  styles.modelCard,
                  !layout.compact && styles.modelCardDesktop,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: softGtHard ? theme.colors.statusDanger : theme.colors.border,
                    opacity: isEnabled ? 1 : 0.72,
                  },
                ]}
              >
                {/* Card header */}
                <View style={styles.cardHeaderRow}>
                  <View style={styles.cardTitleCol}>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.modelTitle,
                        { color: theme.colors.foreground, fontFamily: mono },
                      ]}
                    >
                      {modelId}
                    </Text>
                    <View style={styles.chipRow}>
                      <StatusTag
                        label={provider}
                        tone="neutral"
                        mono
                        platform={layout.platform}
                        theme={theme}
                      />
                      {showAvailabilityBadge ? (
                        <StatusTag
                          label={
                            isOnlineBadge
                              ? t("modelRouting.poolStatusOnline")
                              : t("modelRouting.poolStatusOffline")
                          }
                          tone={isOnlineBadge ? "success" : "warning"}
                          platform={layout.platform}
                          theme={theme}
                        />
                      ) : null}
                      {circuitBadgeLabel ? (
                        <StatusTag
                          label={circuitBadgeLabel}
                          tone={circuitBadgeTone}
                          platform={layout.platform}
                          theme={theme}
                        />
                      ) : null}
                      {entry?.source === "manual" ? (
                        <StatusTag
                          label={t("modelRouting.poolSourceManual")}
                          tone="accent"
                          platform={layout.platform}
                          theme={theme}
                        />
                      ) : (
                        <StatusTag
                          label={t("modelRouting.poolSourceAuto")}
                          tone="neutral"
                          platform={layout.platform}
                          theme={theme}
                        />
                      )}
                    </View>
                  </View>
                  <Switch
                    testID={`model-routing-pool-enable-${safeSpec}`}
                    value={isEnabled}
                    disabled={controlsDisabled}
                    onValueChange={(val) => handleToggleEnabled(spec, val)}
                  />
                </View>

                {/* Live metrics strip */}
                <View style={styles.chipRow}>
                  <StatusTag
                    label={concLabel}
                    tone={concTone}
                    mono
                    platform={layout.platform}
                    theme={theme}
                  />
                  {priceLabel ? (
                    <StatusTag
                      label={priceLabel}
                      tone="neutral"
                      mono
                      platform={layout.platform}
                      theme={theme}
                    />
                  ) : null}
                  {ctxLabel ? (
                    <StatusTag
                      label={ctxLabel}
                      tone="neutral"
                      mono
                      platform={layout.platform}
                      theme={theme}
                    />
                  ) : null}
                </View>

                {/* 5-tier multi-select */}
                <View style={styles.chipRow}>
                  {ROUTING_TIERS.map((tier) => {
                    const selected = effectiveTiers.includes(tier);
                    return (
                      <Pressable
                        key={tier}
                        testID={`model-routing-pool-tier-${safeSpec}-${tier}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected, disabled: controlsDisabled }}
                        disabled={controlsDisabled}
                        onPress={() => handleToggleTier(spec, tier)}
                        style={({ pressed }) => [
                          styles.tierChip,
                          {
                            minHeight: layout.compact ? 30 : 24,
                            backgroundColor: selected
                              ? theme.colors.surface2
                              : theme.colors.surface1,
                            borderColor: selected ? theme.colors.accent : theme.colors.border,
                            opacity: controlsDisabled ? 0.55 : 1,
                          },
                          pressed && !controlsDisabled && styles.pressedDim,
                        ]}
                      >
                        {selected ? (
                          <Icon name="Check" size={10} color={theme.colors.accent} />
                        ) : null}
                        <Text
                          style={[
                            styles.tierChipText,
                            {
                              color: selected
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
                              fontWeight: selected ? "600" : "400",
                            },
                          ]}
                        >
                          {t(`modelRouting.tier.${tier}`)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {softGtHard ? (
                  <Text style={[styles.inlineError, { color: theme.colors.statusDanger }]}>
                    {t("modelRouting.poolSoftExceedsHardInline")}
                  </Text>
                ) : null}

                {/* Advanced toggle */}
                <Pressable
                  testID={`model-routing-pool-adv-toggle-${safeSpec}`}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: advOpen }}
                  onPress={() => setExpandedAdvBySpec((prev) => ({ ...prev, [spec]: !prev[spec] }))}
                  style={({ pressed }) => [styles.advToggleRow, pressed && styles.pressedDim]}
                >
                  <Icon
                    name={advOpen ? "ChevronUp" : "ChevronDown"}
                    size={13}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={[styles.advToggleText, { color: theme.colors.foregroundMuted }]}>
                    {t("modelRouting.poolAdvancedToggle")}
                  </Text>
                </Pressable>

                {advOpen ? (
                  <View
                    testID={`model-routing-pool-adv-${safeSpec}`}
                    style={[styles.advBody, { borderTopColor: theme.colors.border }]}
                  >
                    <View style={layout.compact ? styles.stackedCols : styles.twoCols}>
                      <View style={styles.col}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.poolFieldFamily")}
                        </Text>
                        <TextInput
                          testID={`model-routing-pool-family-${safeSpec}`}
                          editable={!controlsDisabled}
                          value={effectiveEntry.family}
                          placeholder="family"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) =>
                            ensureEntryUpdated(spec, (prev) => ({
                              ...prev,
                              family: text,
                              source: "manual",
                            }))
                          }
                          style={[
                            styles.input,
                            {
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                              fontFamily: mono,
                            },
                          ]}
                        />
                      </View>
                      <View style={styles.col}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.poolFieldThinking")}
                        </Text>
                        <TextInput
                          testID={`model-routing-pool-thinking-${safeSpec}`}
                          editable={!controlsDisabled}
                          value={effectiveEntry.thinkingOptionId ?? ""}
                          placeholder="default"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) =>
                            ensureEntryUpdated(spec, (prev) => ({
                              ...prev,
                              thinkingOptionId: text,
                              source: "manual",
                            }))
                          }
                          style={[
                            styles.input,
                            {
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                              fontFamily: mono,
                            },
                          ]}
                        />
                      </View>
                    </View>

                    {thinkingChoices.length > 0 ? (
                      <View style={styles.chipRow}>
                        <Pressable
                          accessibilityRole="button"
                          disabled={controlsDisabled}
                          onPress={() =>
                            ensureEntryUpdated(spec, (prev) => {
                              const next = { ...prev, source: "manual" as const };
                              delete next.thinkingOptionId;
                              return next;
                            })
                          }
                          style={({ pressed }) => [
                            styles.tierChip,
                            {
                              backgroundColor: !effectiveEntry.thinkingOptionId
                                ? theme.colors.surface2
                                : theme.colors.surface1,
                              borderColor: !effectiveEntry.thinkingOptionId
                                ? theme.colors.accent
                                : theme.colors.border,
                            },
                            pressed && !controlsDisabled && styles.pressedDim,
                          ]}
                        >
                          <Text style={[styles.tierChipText, { color: theme.colors.foreground }]}>
                            {t("modelRouting.poolThinkingDefault")}
                          </Text>
                        </Pressable>
                        {thinkingChoices.map((choice) => {
                          const selected = effectiveEntry.thinkingOptionId === choice.id;
                          return (
                            <Pressable
                              key={choice.id}
                              accessibilityRole="button"
                              disabled={controlsDisabled}
                              onPress={() =>
                                ensureEntryUpdated(spec, (prev) => ({
                                  ...prev,
                                  thinkingOptionId: choice.id,
                                  source: "manual",
                                }))
                              }
                              style={({ pressed }) => [
                                styles.tierChip,
                                {
                                  backgroundColor: selected
                                    ? theme.colors.surface2
                                    : theme.colors.surface1,
                                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                                },
                                pressed && !controlsDisabled && styles.pressedDim,
                              ]}
                            >
                              <Text
                                style={[
                                  styles.tierChipText,
                                  {
                                    color: selected
                                      ? theme.colors.foreground
                                      : theme.colors.foregroundMuted,
                                    fontFamily: mono,
                                  },
                                ]}
                              >
                                {choice.id}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ) : null}

                    {/* Concurrency soft & hard limits */}
                    <View style={layout.compact ? styles.stackedCols : styles.twoCols}>
                      <View style={styles.col}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.poolFieldSoftLimit")}
                        </Text>
                        <TextInput
                          testID={`model-routing-pool-soft-${safeSpec}`}
                          editable={!controlsDisabled}
                          keyboardType="numeric"
                          value={softText}
                          placeholder="-"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) => onChangeSoftLimitText(spec, text)}
                          style={[
                            styles.input,
                            {
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                              borderColor: softGtHard
                                ? theme.colors.statusDanger
                                : theme.colors.border,
                              fontFamily: mono,
                            },
                          ]}
                        />
                      </View>
                      <View style={styles.col}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.poolFieldHardLimit")}
                        </Text>
                        <TextInput
                          testID={`model-routing-pool-hard-${safeSpec}`}
                          editable={!controlsDisabled}
                          keyboardType="numeric"
                          value={hardText}
                          placeholder="-"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) => onChangeHardLimitText(spec, text)}
                          style={[
                            styles.input,
                            {
                              color: theme.colors.foreground,
                              backgroundColor: theme.colors.surface1,
                              borderColor: softGtHard
                                ? theme.colors.statusDanger
                                : theme.colors.border,
                              fontFamily: mono,
                            },
                          ]}
                        />
                      </View>
                    </View>

                    {/* Capabilities */}
                    <View style={styles.advGroup}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                        {t("modelRouting.poolFieldCaps")}
                      </Text>
                      <View style={styles.chipRow}>
                        {ROUTING_CAPABILITY_REQUIREMENTS.map((cap) => {
                          const active = Boolean(effectiveEntry.caps[cap]);
                          return (
                            <Pressable
                              key={cap}
                              testID={`model-routing-pool-cap-${safeSpec}-${cap}`}
                              accessibilityRole="button"
                              accessibilityState={{ selected: active, disabled: controlsDisabled }}
                              disabled={controlsDisabled}
                              onPress={() => handleToggleCap(spec, cap)}
                              style={({ pressed }) => [
                                styles.tierChip,
                                {
                                  backgroundColor: active
                                    ? theme.colors.surface2
                                    : theme.colors.surface1,
                                  borderColor: active ? theme.colors.accent : theme.colors.border,
                                },
                                pressed && !controlsDisabled && styles.pressedDim,
                              ]}
                            >
                              <Text
                                style={[
                                  styles.tierChipText,
                                  {
                                    color: active
                                      ? theme.colors.foreground
                                      : theme.colors.foregroundMuted,
                                  },
                                ]}
                              >
                                {t(`modelRouting.cap.${cap}`)}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>

                    {/* Exclude presets */}
                    <View style={styles.advGroup}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                        {t("modelRouting.poolFieldExcludePresets")}
                      </Text>
                      <View style={styles.chipRow}>
                        {presetIds.map((pid) => {
                          const excluded = (effectiveEntry.excludePresets ?? []).includes(pid);
                          return (
                            <Pressable
                              key={pid}
                              testID={`model-routing-pool-exclude-${safeSpec}-${pid}`}
                              accessibilityRole="button"
                              accessibilityState={{
                                selected: excluded,
                                disabled: controlsDisabled,
                              }}
                              disabled={controlsDisabled}
                              onPress={() => handleToggleExcludePreset(spec, pid)}
                              style={({ pressed }) => [
                                styles.tierChip,
                                {
                                  backgroundColor: excluded
                                    ? theme.colors.surface2
                                    : theme.colors.surface1,
                                  borderColor: excluded
                                    ? theme.colors.statusWarning
                                    : theme.colors.border,
                                },
                                pressed && !controlsDisabled && styles.pressedDim,
                              ]}
                            >
                              <Text
                                style={[
                                  styles.tierChipText,
                                  {
                                    color: excluded
                                      ? theme.colors.statusWarning
                                      : theme.colors.foregroundMuted,
                                    fontFamily: mono,
                                  },
                                ]}
                              >
                                {pid}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>

                    {hostEditable && inCatalog ? (
                      <View style={styles.removeRow}>
                        <ActionButton
                          testID={`model-routing-pool-remove-${safeSpec}`}
                          label={t("modelRouting.poolRemoveModelAction")}
                          icon="Trash2"
                          variant="ghost"
                          compactSize
                          disabled={controlsDisabled}
                          theme={theme}
                          compactLayout={layout.compact}
                          onPress={() => handleRemoveFromCatalog(spec)}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {/* Bottom collapsible Provider Concurrency Hard Limits card */}
      <View
        style={[
          styles.providerLimitsCard,
          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
        ]}
      >
        <Pressable
          testID="model-routing-provider-limits-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded: providerLimitsExpanded }}
          onPress={() => setProviderLimitsExpanded((prev) => !prev)}
          style={({ pressed }) => [styles.providerLimitsHeader, pressed && styles.pressedDim]}
        >
          <View style={styles.inlineRow}>
            <Icon name="Shield" size={13} color={theme.colors.foregroundMuted} />
            <Text style={[styles.subHeading, { color: theme.colors.foreground }]}>
              {t("modelRouting.providerLimitsHeading", { count: providerLimitEntries.length })}
            </Text>
          </View>
          <Icon
            name={providerLimitsExpanded ? "ChevronUp" : "ChevronDown"}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        {providerLimitsExpanded ? (
          <View testID="model-routing-provider-limits-body" style={styles.providerLimitsBody}>
            <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
              {t("modelRouting.providerLimitsHint")}
            </Text>
            {providerLimitEntries.length === 0 ? (
              <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
                {t("modelRouting.providerLimitsEmpty")}
              </Text>
            ) : (
              providerLimitEntries.map(([prov, limit]) => (
                <View key={prov} style={styles.providerLimitRow}>
                  <Text
                    style={[
                      styles.providerLimitName,
                      { color: theme.colors.foreground, fontFamily: mono },
                    ]}
                  >
                    {prov}
                  </Text>
                  <TextInput
                    testID={`model-routing-provider-limit-input-${prov}`}
                    editable={!controlsDisabled}
                    keyboardType="numeric"
                    value={providerLimitTextByProvider[prov] ?? String(limit)}
                    placeholder="2"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    onChangeText={(text) => onChangeProviderLimitText(prov, text)}
                    style={[
                      styles.input,
                      styles.providerLimitInput,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                  {hostEditable ? (
                    <Pressable
                      testID={`model-routing-provider-limit-remove-${prov}`}
                      accessibilityRole="button"
                      disabled={controlsDisabled}
                      onPress={() => onRemoveProviderLimit(prov)}
                      style={[
                        styles.iconBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                    </Pressable>
                  ) : null}
                </View>
              ))
            )}

            {hostEditable ? (
              <View style={layout.compact ? styles.stackedCols : styles.providerLimitAddRow}>
                <TextInput
                  testID="model-routing-provider-limit-add-name"
                  editable={!controlsDisabled}
                  value={newProviderName}
                  placeholder={t("modelRouting.providerLimitsProviderPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onChangeText={setNewProviderName}
                  style={[
                    styles.input,
                    styles.providerLimitAddNameInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      fontFamily: mono,
                    },
                  ]}
                />
                <TextInput
                  testID="model-routing-provider-limit-add-value"
                  editable={!controlsDisabled}
                  keyboardType="numeric"
                  value={newProviderLimitText}
                  placeholder={t("modelRouting.providerLimitsLimitPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  onChangeText={setNewProviderLimitText}
                  style={[
                    styles.input,
                    styles.providerLimitInput,
                    {
                      color: theme.colors.foreground,
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      fontFamily: mono,
                    },
                  ]}
                />
                <ActionButton
                  testID="model-routing-provider-limit-add-btn"
                  label={t("modelRouting.providerLimitsAddAction")}
                  icon="Plus"
                  variant="outline"
                  compactSize
                  disabled={controlsDisabled || !newProviderName.trim()}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => {
                    const name = newProviderName.trim();
                    if (!name) return;
                    onAddProviderLimit(name, newProviderLimitText);
                    setNewProviderName("");
                    setNewProviderLimitText("2");
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  sectionWrap: {
    gap: 10,
  },
  toolbarHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  toolbarTitleCol: {
    gap: 2,
  },
  toolbarActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  heading: {
    fontSize: 13,
    fontWeight: "600",
  },
  subHeading: {
    fontSize: 12,
    fontWeight: "600",
  },
  subtitle: {
    fontSize: 11,
    lineHeight: 15,
  },
  banner: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  bannerText: {
    flex: 1,
    minWidth: 140,
    fontSize: 11,
    lineHeight: 15,
  },
  dismissBtn: {
    padding: 4,
  },
  addFormCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 8,
  },
  addFormActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  filterBar: {
    gap: 8,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInputWrap: {
    flex: 1,
    minWidth: 0,
  },
  filterChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
  },
  filterChipText: {
    fontSize: 11,
    fontWeight: "500",
  },
  emptyBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    alignItems: "center",
  },
  cardsStacked: {
    gap: 8,
  },
  cardsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  modelCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 8,
  },
  modelCardDesktop: {
    width: "48.8%",
    minWidth: 260,
    flexGrow: 1,
  },
  cardHeaderRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  cardTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  modelTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  chipRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 5,
  },
  tierChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
  },
  tierChipText: {
    fontSize: 10,
  },
  inlineError: {
    fontSize: 11,
    lineHeight: 15,
  },
  advToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    alignSelf: "flex-start",
  },
  advToggleText: {
    fontSize: 11,
    fontWeight: "500",
  },
  advBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 8,
  },
  advGroup: {
    gap: 4,
  },
  removeRow: {
    alignItems: "flex-end",
  },
  twoCols: {
    flexDirection: "row",
    gap: 8,
  },
  stackedCols: {
    gap: 8,
  },
  col: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  fieldLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 6,
    fontSize: 12,
    minHeight: 32,
  },
  providerLimitsCard: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  providerLimitsHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  providerLimitsBody: {
    gap: 8,
    paddingTop: 4,
  },
  providerLimitRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  providerLimitName: {
    flex: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  providerLimitInput: {
    width: 72,
  },
  providerLimitAddRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  providerLimitAddNameInput: {
    flex: 1,
    minWidth: 0,
  },
  iconBtn: {
    width: 30,
    height: 30,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  pressedDim: {
    opacity: 0.78,
  },
});
