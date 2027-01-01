import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import {
  cloneDefaultRoutingPresets,
  cloneEmptyTierModels,
  DEFAULT_ROUTING_PRESETS,
  HostModelRoutingSettingsSchema,
  resolveCatalogEntryTiers,
  resolveDefaultFirstByteTimeoutSec,
  resolveOrderedTierModels,
  ROUTING_CAPABILITY_REQUIREMENTS,
  ROUTING_LOAD_BALANCE_MODES,
  ROUTING_TIERS,
  teamCollabModelRoutingPoolInspectRpc,
  teamCollabModelRoutingPreviewRpc,
  type HostModelRoutingSettings,
  type RoutingCapabilityRequirement,
  type RoutingCatalogEntry,
  type RoutingEscalationMode,
  type RoutingFallbackCandidate,
  type RoutingFallbackStrategy,
  type RoutingLoadBalanceMode,
  type RoutingPreset,
  type RoutingTier,
  type TeamCollabModelRoutingPoolInspectInput,
  type TeamCollabModelRoutingPoolInspectOutput,
  type TeamCollabModelRoutingPreviewInput,
  type TeamCollabModelRoutingPreviewOutput,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { useTeamCollabTranslation } from "./messages.js";
import {
  applyRecommendedPoolToDraft,
  ModelRoutingPoolEditor,
  sanitizeSpecTestId,
  toggleCatalogEntryTier,
} from "./model-routing-pool-editor.js";
import { ModelRoutingPreviewBar } from "./model-routing-preview-bar.js";
import { ResponsiveSettingsRow, ResponsiveSettingsSelect } from "./settings-layout-primitives.js";
import {
  ActionButton,
  monoFontFamily,
  SegmentedTabs,
  StatusTag,
  type SegmentedOption,
} from "./ui-primitives.js";

export interface ModelRoutingSettingsSectionProps {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  hostModelRoutingSettings: HostModelRoutingSettings;
  hostEditable: boolean;
  hostSaving: boolean;
  hostId?: string;
  defaultExpanded?: boolean;
  onSaveHostModelRoutingSettings(next: HostModelRoutingSettings): Promise<boolean>;
  inspectPoolOverride?(
    input: TeamCollabModelRoutingPoolInspectInput,
  ): Promise<TeamCollabModelRoutingPoolInspectOutput>;
  previewRoutingOverride?(
    input: TeamCollabModelRoutingPreviewInput,
  ): Promise<TeamCollabModelRoutingPreviewOutput>;
}

const BUILTIN_PRESET_ORDER: readonly string[] = [
  "coordinator",
  "plan",
  "architect",
  "review",
  "impl",
  "scout",
  "scheduled",
  "peak",
];

type OrchestrationView = "presets" | "tiers";

function clonePreset(id: string, preset: RoutingPreset): RoutingPreset {
  return {
    id,
    tier: preset.tier,
    loadBalanceMode: preset.loadBalanceMode ?? "priority",
    ...(preset.primary !== undefined ? { primary: preset.primary } : {}),
    ...(preset.preferredModels !== undefined
      ? { preferredModels: [...preset.preferredModels] }
      : {}),
    ...(preset.thinkingOptionId !== undefined ? { thinkingOptionId: preset.thinkingOptionId } : {}),
    fallbackChain: (preset.fallbackChain ?? []).map((cand) => ({
      provider: cand.provider,
      strategy: cand.strategy,
      ...(cand.thinkingOptionId !== undefined ? { thinkingOptionId: cand.thinkingOptionId } : {}),
    })),
    ...(preset.disallowedFallbacks !== undefined
      ? { disallowedFallbacks: [...preset.disallowedFallbacks] }
      : {}),
    ...(preset.escalationTarget !== undefined ? { escalationTarget: preset.escalationTarget } : {}),
    readonly: Boolean(preset.readonly),
    leaf: preset.leaf !== false,
    ...(preset.lazyToolConfig !== undefined ? { lazyToolConfig: preset.lazyToolConfig } : {}),
    requiredCaps: [...(preset.requiredCaps ?? [])],
    heterogeneous: Boolean(preset.heterogeneous),
    firstByteTimeoutSec: preset.firstByteTimeoutSec ?? resolveDefaultFirstByteTimeoutSec(id),
    ...(preset.softMaxToolCalls !== undefined ? { softMaxToolCalls: preset.softMaxToolCalls } : {}),
    ...(preset.maxToolCalls !== undefined ? { maxToolCalls: preset.maxToolCalls } : {}),
    ...(preset.incrementalSoftMaxToolCalls !== undefined
      ? { incrementalSoftMaxToolCalls: preset.incrementalSoftMaxToolCalls }
      : {}),
    ...(preset.incrementalMaxToolCalls !== undefined
      ? { incrementalMaxToolCalls: preset.incrementalMaxToolCalls }
      : {}),
    ...(preset.maxTurns !== undefined ? { maxTurns: preset.maxTurns } : {}),
    ...(preset.stepDownOnPlanApprove !== undefined
      ? { stepDownOnPlanApprove: preset.stepDownOnPlanApprove }
      : {}),
  };
}

function cloneRoutingSettings(src: HostModelRoutingSettings): HostModelRoutingSettings {
  const defaults = cloneDefaultRoutingPresets();
  const presets: Record<string, RoutingPreset> = {};
  Object.entries(defaults).forEach(([id, preset]) => {
    presets[id] = clonePreset(id, preset);
  });
  Object.entries(src.presets ?? {}).forEach(([id, preset]) => {
    if (preset) {
      presets[id] = clonePreset(id, preset);
    }
  });
  const catalog: HostModelRoutingSettings["catalog"] = {};
  Object.entries(src.catalog ?? {}).forEach(([key, entry]) => {
    if (entry) {
      catalog[key] = {
        enabled: entry.enabled !== false,
        family: entry.family,
        tiers: resolveCatalogEntryTiers(entry),
        caps: { ...entry.caps },
        ...(entry.softConcurrencyLimit !== undefined
          ? { softConcurrencyLimit: entry.softConcurrencyLimit }
          : {}),
        ...(entry.hardConcurrencyLimit !== undefined
          ? { hardConcurrencyLimit: entry.hardConcurrencyLimit }
          : {}),
        excludePresets: [...(entry.excludePresets ?? [])],
        ...(entry.thinkingOptionId !== undefined
          ? { thinkingOptionId: entry.thinkingOptionId }
          : {}),
        ...(entry.source !== undefined ? { source: entry.source } : {}),
      };
    }
  });
  const tierModels = cloneEmptyTierModels();
  if (src.tierModels) {
    tierModels.fast = [...(src.tierModels.fast ?? [])];
    tierModels.standard = [...(src.tierModels.standard ?? [])];
    tierModels.plan = [...(src.tierModels.plan ?? [])];
    tierModels.review = [...(src.tierModels.review ?? [])];
    tierModels.max = [...(src.tierModels.max ?? [])];
  }
  return {
    enabled: Boolean(src.enabled),
    catalog,
    tierModels,
    scenarios: cloneRoutingScenarios(src.scenarios),
    presets,
    triggerRules: {
      scheduledTier: src.triggerRules?.scheduledTier ?? "fast",
      backgroundTier: src.triggerRules?.backgroundTier ?? "fast",
      highRiskBumpOneTier: src.triggerRules?.highRiskBumpOneTier !== false,
    },
    circuitBreaker: {
      failureThreshold: src.circuitBreaker?.failureThreshold ?? 2,
      cooldownSec: src.circuitBreaker?.cooldownSec ?? 300,
      quotaMaxCooldownSec: src.circuitBreaker?.quotaMaxCooldownSec ?? 1800,
    },
    escalation: {
      maxAutoStepsPerTask: src.escalation?.maxAutoStepsPerTask ?? 1,
      failureStreakThreshold: src.escalation?.failureStreakThreshold ?? 2,
      loopDefaultMode: src.escalation?.loopDefaultMode ?? "advisor",
      outerFailureDefaultMode: src.escalation?.outerFailureDefaultMode ?? "takeover",
    },
    allowHeterogeneousDegradation: src.allowHeterogeneousDegradation !== false,
    autoRolloverPrimaryThreads: src.autoRolloverPrimaryThreads !== false,
    providerConcurrencyLimits: { ...src.providerConcurrencyLimits },
    ...(src.providerReadonlySupport !== undefined
      ? { providerReadonlySupport: { ...src.providerReadonlySupport } }
      : {}),
    readonlyGuardMode: src.readonlyGuardMode ?? "strict",
  };
}

function cloneRoutingScenarios(
  scenarios?: HostModelRoutingSettings["scenarios"],
): HostModelRoutingSettings["scenarios"] {
  const out: HostModelRoutingSettings["scenarios"] = {};
  Object.entries(scenarios ?? {}).forEach(([key, rule]) => {
    if (!rule) return;
    out[key] = {
      id: rule.id,
      enabled: rule.enabled !== false,
      matchRecipes: [...(rule.matchRecipes ?? [])],
      matchTags: [...(rule.matchTags ?? [])],
      ...(rule.presetId !== undefined ? { presetId: rule.presetId } : {}),
      ...(rule.tier !== undefined ? { tier: rule.tier } : {}),
      preferredModels: [...(rule.preferredModels ?? [])],
      requiredCaps: [...(rule.requiredCaps ?? [])],
      ...(rule.readonly !== undefined ? { readonly: rule.readonly } : {}),
      ...(rule.heterogeneous !== undefined ? { heterogeneous: rule.heterogeneous } : {}),
      ...(rule.thinkingOptionId !== undefined ? { thinkingOptionId: rule.thinkingOptionId } : {}),
    };
  });
  return out;
}

function orderPresetIds(presets: Readonly<Record<string, RoutingPreset>>): string[] {
  const builtins = BUILTIN_PRESET_ORDER.filter((id) => id in presets);
  const extras = Object.keys(presets)
    .filter((id) => !BUILTIN_PRESET_ORDER.includes(id))
    .sort();
  return [...builtins, ...extras];
}

function buildTimeoutTextMap(
  presets: Readonly<Record<string, RoutingPreset>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  Object.entries(presets).forEach(([id, preset]) => {
    out[id] = String(preset.firstByteTimeoutSec ?? resolveDefaultFirstByteTimeoutSec(id));
  });
  return out;
}

function buildMaxToolCallsTextMap(
  presets: Readonly<Record<string, RoutingPreset>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  Object.entries(presets).forEach(([id, preset]) => {
    if (preset.maxToolCalls !== undefined) {
      out[id] = String(preset.maxToolCalls);
    }
  });
  return out;
}

function buildCatalogLimitMaps(catalog: HostModelRoutingSettings["catalog"]): {
  soft: Record<string, string>;
  hard: Record<string, string>;
} {
  const soft: Record<string, string> = {};
  const hard: Record<string, string> = {};
  Object.entries(catalog).forEach(([spec, entry]) => {
    if (!entry) return;
    if (entry.softConcurrencyLimit !== undefined) {
      soft[spec] = String(entry.softConcurrencyLimit);
    }
    if (entry.hardConcurrencyLimit !== undefined) {
      hard[spec] = String(entry.hardConcurrencyLimit);
    }
  });
  return { soft, hard };
}

function buildProviderLimitTextMap(
  limits: Readonly<Record<string, number>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  Object.entries(limits ?? {}).forEach(([prov, val]) => {
    out[prov] = String(val);
  });
  return out;
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return null;
  }
  return num;
}

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const ModelRoutingSettingsSection = memo(function ModelRoutingSettingsSection({
  theme,
  layout,
  hostModelRoutingSettings,
  hostEditable,
  hostSaving,
  hostId,
  defaultExpanded = false,
  onSaveHostModelRoutingSettings,
  inspectPoolOverride,
  previewRoutingOverride,
}: ModelRoutingSettingsSectionProps) {
  const { t } = useTeamCollabTranslation();
  const windowDims = useWindowDimensions();
  const isCompact = layout.compact || (windowDims.width > 0 && windowDims.width < 640);
  const fieldColStyle = isCompact ? styles.fieldGroupStack : styles.fieldGroupCol;
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const mono = monoFontFamily(layout.platform);
  const controlsDisabled = !hostEditable || hostSaving;

  const rpcInspectPool = useRpc(teamCollabModelRoutingPoolInspectRpc);
  const rpcPreviewRouting = useRpc(teamCollabModelRoutingPreviewRpc);
  const inspectPoolFn = inspectPoolOverride ?? rpcInspectPool;
  const previewRoutingFn = previewRoutingOverride ?? rpcPreviewRouting;

  const [expanded, setExpanded] = useState<boolean>(Boolean(defaultExpanded));
  const [draft, setDraft] = useState<HostModelRoutingSettings>(() =>
    cloneRoutingSettings(hostModelRoutingSettings),
  );
  const [timeoutTextByPreset, setTimeoutTextByPreset] = useState<Record<string, string>>(() =>
    buildTimeoutTextMap(draft.presets),
  );
  const [maxToolCallsTextByPreset, setMaxToolCallsTextByPreset] = useState<Record<string, string>>(
    () => buildMaxToolCallsTextMap(draft.presets),
  );
  const [softLimitTextBySpec, setSoftLimitTextBySpec] = useState<Record<string, string>>(
    () => buildCatalogLimitMaps(draft.catalog).soft,
  );
  const [hardLimitTextBySpec, setHardLimitTextBySpec] = useState<Record<string, string>>(
    () => buildCatalogLimitMaps(draft.catalog).hard,
  );
  const [providerLimitTextByProvider, setProviderLimitTextByProvider] = useState<
    Record<string, string>
  >(() => buildProviderLimitTextMap(draft.providerConcurrencyLimits));
  const [cbFailureThresholdText, setCbFailureThresholdText] = useState<string>(() =>
    String(draft.circuitBreaker.failureThreshold),
  );
  const [cbCooldownSecText, setCbCooldownSecText] = useState<string>(() =>
    String(draft.circuitBreaker.cooldownSec),
  );
  const [cbQuotaMaxCooldownSecText, setCbQuotaMaxCooldownSecText] = useState<string>(() =>
    String(draft.circuitBreaker.quotaMaxCooldownSec),
  );
  const [escMaxAutoStepsText, setEscMaxAutoStepsText] = useState<string>(() =>
    String(draft.escalation.maxAutoStepsPerTask),
  );
  const [escFailureStreakText, setEscFailureStreakText] = useState<string>(() =>
    String(draft.escalation.failureStreakThreshold),
  );

  const [orchestrationView, setOrchestrationView] = useState<OrchestrationView>("presets");
  const [selectedTierQueue, setSelectedTierQueue] = useState<RoutingTier>("standard");
  const [selectedPresetId, setSelectedPresetId] = useState<string>("plan");
  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const [poolInspect, setPoolInspect] = useState<TeamCollabModelRoutingPoolInspectOutput | null>(
    null,
  );
  const [inspectLoading, setInspectLoading] = useState<boolean>(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const inspectSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const inspectPoolRef = useRef(inspectPoolFn);
  inspectPoolRef.current = inspectPoolFn;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inspectSeqRef.current += 1;
    };
  }, []);

  const runPoolInspect = useCallback(async (refresh: boolean) => {
    const seq = inspectSeqRef.current + 1;
    inspectSeqRef.current = seq;
    setInspectLoading(true);
    setInspectError(null);
    try {
      const res = await inspectPoolRef.current({ refresh });
      if (!mountedRef.current || seq !== inspectSeqRef.current) {
        return;
      }
      if (res && typeof res === "object" && Array.isArray(res.discoveredModels)) {
        setPoolInspect(res);
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== inspectSeqRef.current) {
        return;
      }
      setInspectError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === inspectSeqRef.current) {
        setInspectLoading(false);
      }
    }
  }, []);

  // Load cached pool state when expanded (never triggers external refresh=true automatically)
  useEffect(() => {
    if (!expanded) {
      return;
    }
    void runPoolInspect(false);
    return () => {
      inspectSeqRef.current += 1;
    };
  }, [expanded, hostId, runPoolInspect]);

  const isDirtyRef = useRef<boolean>(isDirty);
  isDirtyRef.current = isDirty;
  const prevRemoteObjRef = useRef<HostModelRoutingSettings>(hostModelRoutingSettings);
  const prevRemoteJsonRef = useRef<string | null>(null);

  const applyRemoteToState = useCallback((source: HostModelRoutingSettings) => {
    const cloned = cloneRoutingSettings(source);
    const limitMaps = buildCatalogLimitMaps(cloned.catalog);
    setDraft(cloned);
    setTimeoutTextByPreset(buildTimeoutTextMap(cloned.presets));
    setMaxToolCallsTextByPreset(buildMaxToolCallsTextMap(cloned.presets));
    setSoftLimitTextBySpec(limitMaps.soft);
    setHardLimitTextBySpec(limitMaps.hard);
    setProviderLimitTextByProvider(buildProviderLimitTextMap(cloned.providerConcurrencyLimits));
    setCbFailureThresholdText(String(cloned.circuitBreaker.failureThreshold));
    setCbCooldownSecText(String(cloned.circuitBreaker.cooldownSec));
    setCbQuotaMaxCooldownSecText(String(cloned.circuitBreaker.quotaMaxCooldownSec));
    setEscMaxAutoStepsText(String(cloned.escalation.maxAutoStepsPerTask));
    setEscFailureStreakText(String(cloned.escalation.failureStreakThreshold));
    setValidationError(null);
  }, []);

  useEffect(() => {
    if (hostModelRoutingSettings === prevRemoteObjRef.current) {
      return;
    }
    if (prevRemoteJsonRef.current === null) {
      prevRemoteJsonRef.current = JSON.stringify(prevRemoteObjRef.current);
    }
    const nextRemoteJson = JSON.stringify(hostModelRoutingSettings);
    prevRemoteObjRef.current = hostModelRoutingSettings;
    if (nextRemoteJson === prevRemoteJsonRef.current) {
      return;
    }
    prevRemoteJsonRef.current = nextRemoteJson;
    if (isDirtyRef.current) {
      return;
    }
    applyRemoteToState(hostModelRoutingSettings);
  }, [applyRemoteToState, hostModelRoutingSettings]);

  const presetIds = useMemo(() => orderPresetIds(draft.presets), [draft.presets]);
  const activePresetId = presetIds.includes(selectedPresetId)
    ? selectedPresetId
    : (presetIds[0] ?? "plan");
  const activePreset: RoutingPreset = useMemo(() => {
    const found = draft.presets[activePresetId];
    if (found) {
      return found;
    }
    const fallback = DEFAULT_ROUTING_PRESETS[activePresetId] ?? DEFAULT_ROUTING_PRESETS.impl!;
    return clonePreset(activePresetId, fallback);
  }, [activePresetId, draft.presets]);

  const poolSpecs = useMemo(() => {
    const set = new Set<string>();
    Object.entries(draft.catalog).forEach(([spec, entry]) => {
      if (entry && entry.enabled !== false) {
        set.add(spec);
      }
    });
    (poolInspect?.discoveredModels ?? []).forEach((item) => {
      if (!item.legacy && draft.catalog[item.spec]?.enabled !== false) {
        set.add(item.spec);
      }
    });
    return Array.from(set).sort();
  }, [draft.catalog, poolInspect?.discoveredModels]);

  const thinkingOptionsForActivePreset = useMemo(() => {
    const set = new Set<string>(["low", "medium", "high", "xhigh"]);
    const primary = activePreset.primary?.trim();
    (poolInspect?.providers ?? []).forEach((prov) => {
      (prov.modelOptions ?? []).forEach((opt) => {
        const spec = `${prov.provider}/${opt.id}`;
        if (!primary || primary === spec) {
          (opt.thinkingOptions ?? []).forEach((item) => set.add(item.id));
        }
      });
    });
    return Array.from(set);
  }, [activePreset.primary, poolInspect?.providers]);

  const markDirty = useCallback(() => {
    if (!isDirtyRef.current) {
      isDirtyRef.current = true;
      setIsDirty(true);
    }
    setValidationError(null);
  }, []);

  const updateDraft = useCallback(
    (updater: (prev: HostModelRoutingSettings) => HostModelRoutingSettings) => {
      if (controlsDisabled) return;
      markDirty();
      setDraft(updater);
    },
    [controlsDisabled, markDirty],
  );

  const updateActivePreset = useCallback(
    (updater: (prev: RoutingPreset) => RoutingPreset) => {
      if (controlsDisabled) return;
      markDirty();
      setDraft((prev) => {
        const current =
          prev.presets[activePresetId] ??
          clonePreset(
            activePresetId,
            DEFAULT_ROUTING_PRESETS[activePresetId] ?? DEFAULT_ROUTING_PRESETS.impl!,
          );
        const nextPreset = updater(current);
        return {
          ...prev,
          presets: {
            ...prev.presets,
            [activePresetId]: nextPreset,
          },
        };
      });
    },
    [activePresetId, controlsDisabled, markDirty],
  );

  const handleApplyRecommendations = useCallback(
    (overwriteManual: boolean) => {
      if (controlsDisabled || !poolInspect) return;
      markDirty();
      setDraft((prev) => {
        const next = applyRecommendedPoolToDraft(
          prev,
          poolInspect.recommendedCatalog,
          poolInspect.recommendedTierModels,
          { overwriteManual },
        );
        const limitMaps = buildCatalogLimitMaps(next.catalog);
        setSoftLimitTextBySpec(limitMaps.soft);
        setHardLimitTextBySpec(limitMaps.hard);
        return next;
      });
    },
    [controlsDisabled, markDirty, poolInspect],
  );

  const handleChangeSoftLimitText = useCallback(
    (spec: string, value: string) => {
      if (controlsDisabled) return;
      markDirty();
      setSoftLimitTextBySpec((prev) => ({ ...prev, [spec]: value }));
      setDraft((prev) => {
        const existing = prev.catalog[spec];
        if (!existing) {
          return prev;
        }
        const trimmed = value.trim();
        const nextEntry: RoutingCatalogEntry = { ...existing, source: "manual" };
        if (!trimmed) {
          delete nextEntry.softConcurrencyLimit;
        } else {
          const parsed = parseBoundedInt(trimmed, 1, 100);
          if (parsed !== null) {
            nextEntry.softConcurrencyLimit = parsed;
          }
        }
        return { ...prev, catalog: { ...prev.catalog, [spec]: nextEntry } };
      });
    },
    [controlsDisabled, markDirty],
  );

  const handleChangeHardLimitText = useCallback(
    (spec: string, value: string) => {
      if (controlsDisabled) return;
      markDirty();
      setHardLimitTextBySpec((prev) => ({ ...prev, [spec]: value }));
      setDraft((prev) => {
        const existing = prev.catalog[spec];
        if (!existing) {
          return prev;
        }
        const trimmed = value.trim();
        const nextEntry: RoutingCatalogEntry = { ...existing, source: "manual" };
        if (!trimmed) {
          delete nextEntry.hardConcurrencyLimit;
        } else {
          const parsed = parseBoundedInt(trimmed, 1, 100);
          if (parsed !== null) {
            nextEntry.hardConcurrencyLimit = parsed;
          }
        }
        return { ...prev, catalog: { ...prev.catalog, [spec]: nextEntry } };
      });
    },
    [controlsDisabled, markDirty],
  );

  const handleChangeProviderLimitText = useCallback(
    (provider: string, value: string) => {
      if (controlsDisabled) return;
      markDirty();
      setProviderLimitTextByProvider((prev) => ({ ...prev, [provider]: value }));
      const parsed = parseBoundedInt(value, 1, 100);
      if (parsed !== null) {
        setDraft((prev) => ({
          ...prev,
          providerConcurrencyLimits: {
            ...prev.providerConcurrencyLimits,
            [provider]: parsed,
          },
        }));
      }
    },
    [controlsDisabled, markDirty],
  );

  const handleAddProviderLimit = useCallback(
    (provider: string, limitText: string) => {
      if (controlsDisabled) return;
      const trimmed = provider.trim();
      if (!trimmed) return;
      markDirty();
      setProviderLimitTextByProvider((prev) => ({ ...prev, [trimmed]: limitText.trim() || "2" }));
      const parsed = parseBoundedInt(limitText, 1, 100) ?? 2;
      setDraft((prev) => ({
        ...prev,
        providerConcurrencyLimits: {
          ...prev.providerConcurrencyLimits,
          [trimmed]: parsed,
        },
      }));
    },
    [controlsDisabled, markDirty],
  );

  const handleRemoveProviderLimit = useCallback(
    (provider: string) => {
      if (controlsDisabled) return;
      markDirty();
      setProviderLimitTextByProvider((prev) => {
        const next = { ...prev };
        delete next[provider];
        return next;
      });
      setDraft((prev) => {
        const nextLimits = { ...prev.providerConcurrencyLimits };
        delete nextLimits[provider];
        return {
          ...prev,
          providerConcurrencyLimits: nextLimits,
        };
      });
    },
    [controlsDisabled, markDirty],
  );

  // Tier queue actions
  const orderedSelectedTierModels = useMemo(
    () => resolveOrderedTierModels(selectedTierQueue, draft),
    [draft, selectedTierQueue],
  );

  const addableTierPoolModels = useMemo(
    () => poolSpecs.filter((spec) => !orderedSelectedTierModels.includes(spec)),
    [orderedSelectedTierModels, poolSpecs],
  );

  const handleMoveTierModel = useCallback(
    (index: number, delta: -1 | 1) => {
      if (controlsDisabled) return;
      const targetIndex = index + delta;
      if (targetIndex < 0 || targetIndex >= orderedSelectedTierModels.length) return;
      const reordered = [...orderedSelectedTierModels];
      const [moved] = reordered.splice(index, 1);
      if (!moved) return;
      reordered.splice(targetIndex, 0, moved);
      updateDraft((prev) => ({
        ...prev,
        tierModels: {
          ...(prev.tierModels ?? cloneEmptyTierModels()),
          [selectedTierQueue]: reordered,
        },
      }));
    },
    [controlsDisabled, orderedSelectedTierModels, selectedTierQueue, updateDraft],
  );

  const handleRemoveFromTierQueue = useCallback(
    (spec: string) => {
      if (controlsDisabled) return;
      updateDraft((prev) => {
        const nextTierQueue = resolveOrderedTierModels(selectedTierQueue, prev).filter(
          (item) => item !== spec,
        );
        const existing = prev.catalog[spec];
        const nextCatalog = { ...prev.catalog };
        if (existing) {
          const nextTiers = resolveCatalogEntryTiers(existing).filter(
            (tier) => tier !== selectedTierQueue,
          );
          const nextEntry: RoutingCatalogEntry = {
            ...existing,
            tiers: nextTiers,
            source: "manual",
          };
          delete nextEntry.tier;
          nextCatalog[spec] = nextEntry;
        }
        return {
          ...prev,
          catalog: nextCatalog,
          tierModels: {
            ...(prev.tierModels ?? cloneEmptyTierModels()),
            [selectedTierQueue]: nextTierQueue,
          },
        };
      });
    },
    [controlsDisabled, selectedTierQueue, updateDraft],
  );

  const handleAddToTierQueue = useCallback(
    (spec: string) => {
      if (controlsDisabled) return;
      const discovered = poolInspect?.discoveredModels.find((item) => item.spec === spec);
      const recommended = poolInspect?.recommendedCatalog[spec];
      updateDraft((prev) => {
        const existing = prev.catalog[spec];
        if (!existing || !resolveCatalogEntryTiers(existing).includes(selectedTierQueue)) {
          return toggleCatalogEntryTier(prev, spec, selectedTierQueue, {
            discovered,
            recommended,
          });
        }
        const currentQueue = resolveOrderedTierModels(selectedTierQueue, prev);
        if (currentQueue.includes(spec)) return prev;
        return {
          ...prev,
          tierModels: {
            ...(prev.tierModels ?? cloneEmptyTierModels()),
            [selectedTierQueue]: [...currentQueue, spec],
          },
        };
      });
    },
    [controlsDisabled, poolInspect, selectedTierQueue, updateDraft],
  );

  // Preset stage preferredModels actions
  const handleAddPreferredModel = useCallback(
    (spec: string) => {
      updateActivePreset((prev) => {
        const list = [...(prev.preferredModels ?? [])];
        if (list.includes(spec) || list.length >= 16) return prev;
        list.push(spec);
        return { ...prev, preferredModels: list };
      });
    },
    [updateActivePreset],
  );

  const handleMovePreferredModel = useCallback(
    (index: number, delta: -1 | 1) => {
      updateActivePreset((prev) => {
        const list = [...(prev.preferredModels ?? [])];
        const target = index + delta;
        if (target < 0 || target >= list.length) return prev;
        const [moved] = list.splice(index, 1);
        if (!moved) return prev;
        list.splice(target, 0, moved);
        return { ...prev, preferredModels: list };
      });
    },
    [updateActivePreset],
  );

  const handleRemovePreferredModel = useCallback(
    (index: number) => {
      updateActivePreset((prev) => {
        const list = (prev.preferredModels ?? []).filter((_, idx) => idx !== index);
        const next = { ...prev };
        if (list.length > 0) {
          next.preferredModels = list;
        } else {
          delete next.preferredModels;
        }
        return next;
      });
    },
    [updateActivePreset],
  );

  const handleToggleCap = useCallback(
    (cap: RoutingCapabilityRequirement) => {
      updateActivePreset((prev) => {
        const has = prev.requiredCaps.includes(cap);
        const nextCaps = has
          ? prev.requiredCaps.filter((item) => item !== cap)
          : [...prev.requiredCaps, cap];
        return { ...prev, requiredCaps: nextCaps };
      });
    },
    [updateActivePreset],
  );

  const handleAddFallbackCandidate = useCallback(
    (providerSpec = "") => {
      updateActivePreset((prev) => {
        if (prev.fallbackChain.length >= 16) return prev;
        const nextChain: RoutingFallbackCandidate[] = [
          ...prev.fallbackChain,
          { provider: providerSpec, strategy: "peer_first" },
        ];
        return { ...prev, fallbackChain: nextChain };
      });
    },
    [updateActivePreset],
  );

  const handleUpdateFallbackCandidate = useCallback(
    (index: number, patch: Partial<RoutingFallbackCandidate>) => {
      updateActivePreset((prev) => ({
        ...prev,
        fallbackChain: prev.fallbackChain.map((cand, idx) =>
          idx === index ? { ...cand, ...patch } : cand,
        ),
      }));
    },
    [updateActivePreset],
  );

  const handleRemoveFallbackCandidate = useCallback(
    (index: number) => {
      updateActivePreset((prev) => ({
        ...prev,
        fallbackChain: prev.fallbackChain.filter((_, idx) => idx !== index),
      }));
    },
    [updateActivePreset],
  );

  const handleDiscard = useCallback(() => {
    applyRemoteToState(hostModelRoutingSettings);
    isDirtyRef.current = false;
    setIsDirty(false);
  }, [applyRemoteToState, hostModelRoutingSettings]);

  const handleSave = useCallback(async () => {
    if (controlsDisabled) return;

    const cbFailureThreshold = parseBoundedInt(cbFailureThresholdText, 1, 20);
    if (cbFailureThreshold === null) {
      setValidationError(t("modelRouting.validationFailureThreshold"));
      return;
    }
    const cbCooldownSec = parseBoundedInt(cbCooldownSecText, 10, 86400);
    if (cbCooldownSec === null) {
      setValidationError(t("modelRouting.validationCooldownSec"));
      return;
    }
    const cbQuotaMaxCooldownSec = parseBoundedInt(cbQuotaMaxCooldownSecText, 60, 86400);
    if (cbQuotaMaxCooldownSec === null) {
      setValidationError(t("modelRouting.validationQuotaMaxCooldownSec"));
      return;
    }
    const escMaxAutoSteps = parseBoundedInt(escMaxAutoStepsText, 0, 10);
    if (escMaxAutoSteps === null) {
      setValidationError(t("modelRouting.validationMaxAutoSteps"));
      return;
    }
    const escFailureStreak = parseBoundedInt(escFailureStreakText, 1, 20);
    if (escFailureStreak === null) {
      setValidationError(t("modelRouting.validationFailureStreak"));
      return;
    }

    // Validate catalog entries (concurrency range and soft <= hard)
    const normalizedCatalog: HostModelRoutingSettings["catalog"] = {};
    let catalogError: string | null = null;
    const allCatalogKeys = new Set<string>([
      ...Object.keys(draft.catalog),
      ...Object.keys(softLimitTextBySpec),
      ...Object.keys(hardLimitTextBySpec),
    ]);
    Array.from(allCatalogKeys).forEach((spec) => {
      if (catalogError !== null) return;
      const entry = draft.catalog[spec];
      if (!entry) {
        const rawSoft = (softLimitTextBySpec[spec] ?? "").trim();
        const rawHard = (hardLimitTextBySpec[spec] ?? "").trim();
        if (!rawSoft && !rawHard) return;
        const soft = rawSoft ? parseBoundedInt(rawSoft, 1, 100) : undefined;
        const hard = rawHard ? parseBoundedInt(rawHard, 1, 100) : undefined;
        if ((rawSoft && soft === null) || (rawHard && hard === null)) {
          catalogError = t("modelRouting.validationCatalogConcurrencyRange", { spec });
          return;
        }
        if (typeof soft === "number" && typeof hard === "number" && soft > hard) {
          catalogError = t("modelRouting.validationCatalogSoftGtHard", { spec });
          return;
        }
        return;
      }

      let rawSoft = "";
      if (softLimitTextBySpec[spec] !== undefined) {
        rawSoft = softLimitTextBySpec[spec]!.trim();
      } else if (entry.softConcurrencyLimit !== undefined) {
        rawSoft = String(entry.softConcurrencyLimit);
      }
      let rawHard = "";
      if (hardLimitTextBySpec[spec] !== undefined) {
        rawHard = hardLimitTextBySpec[spec]!.trim();
      } else if (entry.hardConcurrencyLimit !== undefined) {
        rawHard = String(entry.hardConcurrencyLimit);
      }

      let softLimit: number | undefined;
      let hardLimit: number | undefined;
      if (rawSoft) {
        const parsedSoft = parseBoundedInt(rawSoft, 1, 100);
        if (parsedSoft === null) {
          catalogError = t("modelRouting.validationCatalogConcurrencyRange", { spec });
          return;
        }
        softLimit = parsedSoft;
      }
      if (rawHard) {
        const parsedHard = parseBoundedInt(rawHard, 1, 100);
        if (parsedHard === null) {
          catalogError = t("modelRouting.validationCatalogConcurrencyRange", { spec });
          return;
        }
        hardLimit = parsedHard;
      }
      if (softLimit !== undefined && hardLimit !== undefined && softLimit > hardLimit) {
        catalogError = t("modelRouting.validationCatalogSoftGtHard", { spec });
        return;
      }

      const family = entry.family.trim() || "unknown";
      const thinkingOptionId = normalizeOptionalString(entry.thinkingOptionId);
      const excludePresets = [...(entry.excludePresets ?? [])];
      normalizedCatalog[spec] = {
        enabled: entry.enabled !== false,
        family,
        tiers: resolveCatalogEntryTiers(entry),
        caps: { ...entry.caps },
        ...(softLimit !== undefined ? { softConcurrencyLimit: softLimit } : {}),
        ...(hardLimit !== undefined ? { hardConcurrencyLimit: hardLimit } : {}),
        excludePresets,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(entry.source !== undefined ? { source: entry.source } : {}),
      };
    });

    if (catalogError !== null) {
      setValidationError(catalogError);
      return;
    }

    // Validate provider concurrency limits
    const normalizedProviderLimits: Record<string, number> = {};
    let providerLimitError: string | null = null;
    Object.keys(draft.providerConcurrencyLimits ?? {}).forEach((prov) => {
      if (providerLimitError !== null) return;
      const raw =
        providerLimitTextByProvider[prov] ?? String(draft.providerConcurrencyLimits[prov] ?? "");
      const parsedLimit = parseBoundedInt(raw, 1, 100);
      if (parsedLimit === null) {
        providerLimitError = t("modelRouting.validationProviderLimit", { provider: prov });
        return;
      }
      normalizedProviderLimits[prov] = parsedLimit;
    });

    if (providerLimitError !== null) {
      setValidationError(providerLimitError);
      return;
    }

    const normalizedPresets: Record<string, RoutingPreset> = {};
    let presetError: string | null = null;

    orderPresetIds(draft.presets).forEach((id) => {
      if (presetError !== null) {
        return;
      }
      const preset = draft.presets[id]!;
      const timeoutRaw =
        timeoutTextByPreset[id] ??
        String(preset.firstByteTimeoutSec ?? resolveDefaultFirstByteTimeoutSec(id));
      const parsedTimeout = parseBoundedInt(timeoutRaw, 5, 600);
      if (parsedTimeout === null) {
        presetError = t("modelRouting.validationTimeout", { preset: id });
        return;
      }

      let maxToolCallsRaw = "";
      if (maxToolCallsTextByPreset[id] !== undefined) {
        maxToolCallsRaw = maxToolCallsTextByPreset[id]!.trim();
      } else if (preset.maxToolCalls !== undefined) {
        maxToolCallsRaw = String(preset.maxToolCalls);
      }
      let parsedMaxToolCalls: number | undefined;
      if (maxToolCallsRaw) {
        const val = parseBoundedInt(maxToolCallsRaw, 1, 500);
        if (val === null) {
          presetError = t("modelRouting.validationMaxToolCalls", { preset: id });
          return;
        }
        parsedMaxToolCalls = val;
      }

      const normalizedChain: RoutingFallbackCandidate[] = [];
      preset.fallbackChain.forEach((cand) => {
        if (presetError !== null) {
          return;
        }
        const provider = cand.provider.trim();
        if (!provider || provider.length > 160) {
          presetError = t("modelRouting.validationFallbackProvider", { preset: id });
          return;
        }
        const thinkingOptionId = normalizeOptionalString(cand.thinkingOptionId);
        if (thinkingOptionId && thinkingOptionId.length > 64) {
          presetError = t("modelRouting.validationFallbackThinking", { preset: id });
          return;
        }
        normalizedChain.push({
          provider,
          strategy: cand.strategy,
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
        });
      });

      if (presetError !== null) {
        return;
      }

      const primary = normalizeOptionalString(preset.primary);
      const thinkingOptionId = normalizeOptionalString(preset.thinkingOptionId);
      const escalationTarget = normalizeOptionalString(preset.escalationTarget);
      const stepDownOnPlanApprove = normalizeOptionalString(preset.stepDownOnPlanApprove);
      const lazyToolConfig = normalizeOptionalString(preset.lazyToolConfig);

      normalizedPresets[id] = {
        id,
        tier: preset.tier,
        loadBalanceMode: preset.loadBalanceMode ?? "priority",
        ...(primary ? { primary } : {}),
        ...(preset.preferredModels !== undefined
          ? { preferredModels: [...preset.preferredModels] }
          : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        fallbackChain: normalizedChain,
        ...(preset.disallowedFallbacks !== undefined
          ? { disallowedFallbacks: [...preset.disallowedFallbacks] }
          : {}),
        ...(escalationTarget ? { escalationTarget } : {}),
        readonly: Boolean(preset.readonly),
        leaf: preset.leaf !== false,
        ...(lazyToolConfig ? { lazyToolConfig } : {}),
        requiredCaps: [...preset.requiredCaps],
        heterogeneous: Boolean(preset.heterogeneous),
        firstByteTimeoutSec: parsedTimeout,
        ...(preset.softMaxToolCalls !== undefined
          ? { softMaxToolCalls: preset.softMaxToolCalls }
          : {}),
        ...(parsedMaxToolCalls !== undefined ? { maxToolCalls: parsedMaxToolCalls } : {}),
        ...(preset.incrementalSoftMaxToolCalls !== undefined
          ? { incrementalSoftMaxToolCalls: preset.incrementalSoftMaxToolCalls }
          : {}),
        ...(preset.incrementalMaxToolCalls !== undefined
          ? { incrementalMaxToolCalls: preset.incrementalMaxToolCalls }
          : {}),
        ...(preset.maxTurns !== undefined ? { maxTurns: preset.maxTurns } : {}),
        ...(stepDownOnPlanApprove ? { stepDownOnPlanApprove } : {}),
      };
    });

    if (presetError !== null) {
      setValidationError(presetError);
      return;
    }

    const candidate = {
      enabled: draft.enabled,
      catalog: normalizedCatalog,
      tierModels: draft.tierModels ?? cloneEmptyTierModels(),
      scenarios: cloneRoutingScenarios(draft.scenarios),
      presets: normalizedPresets,
      triggerRules: draft.triggerRules,
      circuitBreaker: {
        failureThreshold: cbFailureThreshold,
        cooldownSec: cbCooldownSec,
        quotaMaxCooldownSec: cbQuotaMaxCooldownSec,
      },
      escalation: {
        maxAutoStepsPerTask: escMaxAutoSteps,
        failureStreakThreshold: escFailureStreak,
        loopDefaultMode: draft.escalation.loopDefaultMode,
        outerFailureDefaultMode: draft.escalation.outerFailureDefaultMode,
      },
      allowHeterogeneousDegradation: draft.allowHeterogeneousDegradation,
      autoRolloverPrimaryThreads: draft.autoRolloverPrimaryThreads,
      providerConcurrencyLimits: normalizedProviderLimits,
      ...(draft.providerReadonlySupport !== undefined
        ? { providerReadonlySupport: { ...draft.providerReadonlySupport } }
        : {}),
      readonlyGuardMode: draft.readonlyGuardMode ?? "strict",
    };

    const parsed = HostModelRoutingSettingsSchema.safeParse(candidate);
    if (!parsed.success) {
      setValidationError(t("modelRouting.validationSchemaFailed"));
      return;
    }

    const serializedCatalog: Record<string, RoutingCatalogEntry> = {};
    Object.entries(parsed.data.catalog).forEach(([spec, entry]) => {
      const cleanEntry: Record<string, unknown> = {
        ...entry,
        tiers: resolveCatalogEntryTiers(entry),
      };
      delete cleanEntry.tier;
      if (Array.isArray(entry.excludePresets) && entry.excludePresets.length === 0) {
        delete cleanEntry.excludePresets;
      }
      serializedCatalog[spec] = cleanEntry as RoutingCatalogEntry;
    });
    const serializedPresets: Record<string, RoutingPreset> = {};
    Object.entries(parsed.data.presets).forEach(([id, preset]) => {
      const cleanPreset: Record<string, unknown> = { ...preset };
      if (Array.isArray(preset.fallbackChain) && preset.fallbackChain.length === 0) {
        delete cleanPreset.fallbackChain;
      }
      serializedPresets[id] = cleanPreset as RoutingPreset;
    });
    const savePayload: HostModelRoutingSettings = {
      ...parsed.data,
      catalog: serializedCatalog,
      presets: serializedPresets,
    };

    const ok = await onSaveHostModelRoutingSettings(savePayload);
    if (ok) {
      // Compare against canonical cloned shape (matching remote load normalization) so omitting empty arrays does not trigger spurious re-sync.
      const canonicalSaved = cloneRoutingSettings(savePayload);
      prevRemoteObjRef.current = canonicalSaved;
      prevRemoteJsonRef.current = JSON.stringify(canonicalSaved);
      applyRemoteToState(canonicalSaved);
      isDirtyRef.current = false;
      setIsDirty(false);
    }
  }, [
    applyRemoteToState,
    cbCooldownSecText,
    cbFailureThresholdText,
    cbQuotaMaxCooldownSecText,
    controlsDisabled,
    draft,
    escFailureStreakText,
    escMaxAutoStepsText,
    hardLimitTextBySpec,
    maxToolCallsTextByPreset,
    onSaveHostModelRoutingSettings,
    providerLimitTextByProvider,
    softLimitTextBySpec,
    t,
    timeoutTextByPreset,
  ]);

  const tierOptions: readonly SegmentedOption<RoutingTier>[] = useMemo(
    () =>
      ROUTING_TIERS.map((tier) => ({
        value: tier,
        label: t(`modelRouting.tier.${tier}`),
      })),
    [t],
  );

  const loadBalanceOptions: readonly SegmentedOption<RoutingLoadBalanceMode>[] = useMemo(
    () =>
      ROUTING_LOAD_BALANCE_MODES.map((mode) => ({
        value: mode,
        label: t(`modelRouting.loadBalance.${mode}`),
      })),
    [t],
  );

  const orchestrationViewOptions: readonly SegmentedOption<OrchestrationView>[] = useMemo(
    () => [
      { value: "presets", label: t("modelRouting.orchestrationViewPresets") },
      { value: "tiers", label: t("modelRouting.orchestrationViewTiers") },
    ],
    [t],
  );

  const escalationModeOptions: readonly SegmentedOption<RoutingEscalationMode>[] = useMemo(
    () => [
      { value: "advisor", label: t("modelRouting.escalationModeAdvisor") },
      { value: "takeover", label: t("modelRouting.escalationModeTakeover") },
    ],
    [t],
  );

  const activeTimeoutText =
    timeoutTextByPreset[activePresetId] ??
    String(activePreset.firstByteTimeoutSec ?? resolveDefaultFirstByteTimeoutSec(activePresetId));
  const previewDraftValidationError = useMemo(() => {
    const invalidId = presetIds.find((id) => {
      const raw = timeoutTextByPreset[id];
      return raw !== undefined && parseBoundedInt(raw, 5, 600) === null;
    });
    return invalidId ? t("modelRouting.validationTimeout", { preset: invalidId }) : null;
  }, [presetIds, t, timeoutTextByPreset]);
  const activeMaxToolCallsText =
    maxToolCallsTextByPreset[activePresetId] ??
    (activePreset.maxToolCalls !== undefined ? String(activePreset.maxToolCalls) : "");

  const catalogCount = Object.keys(draft.catalog).length;

  return (
    <SettingsSection title={t("modelRouting.sectionTitle")} info={t("modelRouting.sectionInfo")}>
      <SettingsCard>
        <Pressable
          testID="settings-model-routing-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((prev) => !prev)}
          style={({ pressed }) => [
            styles.toggleHeader,
            {
              backgroundColor: theme.colors.surface1,
              borderBottomWidth: expanded ? StyleSheet.hairlineWidth : 0,
              borderBottomColor: theme.colors.border,
            },
            pressed && styles.pressedDim,
          ]}
        >
          <View style={styles.toggleHeaderLeft}>
            <View style={styles.toggleTitleRow}>
              <Icon name="SlidersHorizontal" size={15} color={theme.colors.accent} />
              <Text style={[styles.toggleTitle, { color: theme.colors.foreground }]}>
                {t("modelRouting.cardHeading")}
              </Text>
              {isDirty ? (
                <StatusTag
                  label={t("modelRouting.unsavedBadge")}
                  tone="warning"
                  platform={layout.platform}
                  theme={theme}
                />
              ) : null}
            </View>
            <View testID="model-routing-summary-badges" style={styles.badgeWrapRow}>
              <StatusTag
                label={
                  draft.enabled
                    ? t("modelRouting.summaryEnabled")
                    : t("modelRouting.summaryDisabled")
                }
                tone={draft.enabled ? "success" : "neutral"}
                platform={layout.platform}
                theme={theme}
              />
              {catalogCount > 0 ? (
                <StatusTag
                  label={t("modelRouting.summaryPool", { count: catalogCount })}
                  tone="neutral"
                  platform={layout.platform}
                  theme={theme}
                />
              ) : null}
              <StatusTag
                label={t("modelRouting.summaryPresets", { count: presetIds.length })}
                tone="neutral"
                platform={layout.platform}
                theme={theme}
              />
              <StatusTag
                label={t("modelRouting.summaryBreaker", {
                  threshold: draft.circuitBreaker.failureThreshold,
                  cooldownSec: draft.circuitBreaker.cooldownSec,
                })}
                tone="neutral"
                mono
                platform={layout.platform}
                theme={theme}
              />
            </View>
          </View>
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={16}
            color={theme.colors.foregroundMuted}
          />
        </Pressable>

        {expanded ? (
          <View testID="model-routing-expanded-body" style={styles.expandedBody}>
            {!hostEditable ? (
              <View
                testID="model-routing-readonly-notice"
                style={[
                  styles.infoBanner,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="Lock" size={13} color={theme.colors.foregroundMuted} />
                <Text style={[styles.infoBannerText, { color: theme.colors.foregroundMuted }]}>
                  {t("modelRouting.readonlyNotice")}
                </Text>
              </View>
            ) : null}

            {/* Block ③: Live Dry-Run Routing Preview Bar (normal flow, zero position: sticky) */}
            <ModelRoutingPreviewBar
              theme={theme}
              layout={layout}
              draft={draft}
              presetIds={presetIds}
              poolSpecs={poolSpecs}
              poolInspect={poolInspect}
              previewRpc={previewRoutingFn}
              hostId={hostId}
              active={expanded}
              draftValidationError={previewDraftValidationError}
            />

            {/* Block ①: Dynamic Host Model Pool Management */}
            <View
              style={[
                styles.groupBlock,
                styles.groupDivider,
                { borderTopColor: theme.colors.border },
              ]}
            >
              <ModelRoutingPoolEditor
                theme={theme}
                layout={layout}
                draft={draft}
                presetIds={presetIds}
                poolInspect={poolInspect}
                inspectLoading={inspectLoading}
                inspectError={inspectError}
                hostEditable={hostEditable}
                controlsDisabled={controlsDisabled}
                softLimitTextBySpec={softLimitTextBySpec}
                hardLimitTextBySpec={hardLimitTextBySpec}
                providerLimitTextByProvider={providerLimitTextByProvider}
                onRedetect={() => void runPoolInspect(true)}
                onApplyRecommendations={handleApplyRecommendations}
                onUpdateDraft={updateDraft}
                onChangeSoftLimitText={handleChangeSoftLimitText}
                onChangeHardLimitText={handleChangeHardLimitText}
                onChangeProviderLimitText={handleChangeProviderLimitText}
                onAddProviderLimit={handleAddProviderLimit}
                onRemoveProviderLimit={handleRemoveProviderLimit}
              />
            </View>

            {/* Block ②: Tier Queues & 8-Stage Preset Orchestration */}
            <View
              testID="model-routing-orchestration-section"
              style={[
                styles.groupBlock,
                styles.groupDivider,
                { borderTopColor: theme.colors.border },
              ]}
            >
              <View style={styles.orchestrationHeader}>
                <View style={styles.inlineRow}>
                  <Icon name="Layers" size={14} color={theme.colors.accent} />
                  <Text style={[styles.groupHeading, { color: theme.colors.foreground }]}>
                    {t("modelRouting.orchestrationHeading")}
                  </Text>
                </View>
                <SegmentedTabs<OrchestrationView>
                  testID="model-routing-orchestration-view"
                  itemTestIdPrefix="model-routing-orchestration-view"
                  options={orchestrationViewOptions}
                  value={orchestrationView}
                  compactLayout={layout.compact}
                  theme={theme}
                  onChange={setOrchestrationView}
                />
              </View>

              {orchestrationView === "tiers" ? (
                <View
                  testID="model-routing-tier-queue-panel"
                  style={[
                    styles.presetEditorCard,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <View style={styles.chipWrapRow}>
                    {ROUTING_TIERS.map((tier) => {
                      const active = tier === selectedTierQueue;
                      const count = resolveOrderedTierModels(tier, draft).length;
                      return (
                        <Pressable
                          key={tier}
                          testID={`model-routing-tier-queue-tab-${tier}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setSelectedTierQueue(tier)}
                          style={({ pressed }) => [
                            styles.presetTabChip,
                            {
                              minHeight: layout.compact ? 34 : 26,
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface1,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            },
                            pressed && styles.pressedDim,
                          ]}
                        >
                          <Text
                            style={[
                              styles.presetTabId,
                              {
                                color: active
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                                fontWeight: active ? "600" : "400",
                              },
                            ]}
                          >
                            {t(`modelRouting.tier.${tier}`)}
                          </Text>
                          <Text
                            style={[
                              styles.presetTabTier,
                              {
                                color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            {count}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  {orderedSelectedTierModels.length === 0 ? (
                    <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                      {t("modelRouting.tierQueueEmpty", {
                        tier: t(`modelRouting.tier.${selectedTierQueue}`),
                      })}
                    </Text>
                  ) : (
                    <View style={styles.fallbackList}>
                      {orderedSelectedTierModels.map((spec, idx) => {
                        const safeSpec = sanitizeSpecTestId(spec);
                        const entry = draft.catalog[spec];
                        const activeConc = poolInspect?.concurrencyByModel[spec] ?? 0;
                        const concLabel = `${activeConc}/${
                          entry?.softConcurrencyLimit ?? "-"
                        }/${entry?.hardConcurrencyLimit ?? "-"}`;
                        return (
                          <View
                            key={spec}
                            testID={`model-routing-tier-queue-row-${idx}`}
                            style={[
                              styles.queueRow,
                              {
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <View style={styles.queueRowLeft}>
                              <StatusTag
                                label={`#${idx + 1}`}
                                tone="neutral"
                                mono
                                platform={layout.platform}
                                theme={theme}
                              />
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.queueSpecText,
                                  { color: theme.colors.foreground, fontFamily: mono },
                                ]}
                              >
                                {spec}
                              </Text>
                              <StatusTag
                                label={concLabel}
                                tone="neutral"
                                mono
                                platform={layout.platform}
                                theme={theme}
                              />
                            </View>
                            {hostEditable ? (
                              <View style={styles.queueRowActions}>
                                <Pressable
                                  testID={`model-routing-tier-queue-up-${safeSpec}`}
                                  accessibilityRole="button"
                                  accessibilityLabel={t("modelRouting.tierQueueMoveUp")}
                                  disabled={controlsDisabled || idx === 0}
                                  onPress={() => handleMoveTierModel(idx, -1)}
                                  style={({ pressed }) => [
                                    styles.iconRemoveBtn,
                                    {
                                      borderColor: theme.colors.border,
                                      backgroundColor: theme.colors.surface0,
                                      opacity: controlsDisabled || idx === 0 ? 0.4 : 1,
                                    },
                                    pressed && !controlsDisabled && idx > 0 && styles.pressedDim,
                                  ]}
                                >
                                  <Icon name="ArrowUp" size={12} color={theme.colors.foreground} />
                                </Pressable>
                                <Pressable
                                  testID={`model-routing-tier-queue-down-${safeSpec}`}
                                  accessibilityRole="button"
                                  accessibilityLabel={t("modelRouting.tierQueueMoveDown")}
                                  disabled={
                                    controlsDisabled || idx === orderedSelectedTierModels.length - 1
                                  }
                                  onPress={() => handleMoveTierModel(idx, 1)}
                                  style={({ pressed }) => [
                                    styles.iconRemoveBtn,
                                    {
                                      borderColor: theme.colors.border,
                                      backgroundColor: theme.colors.surface0,
                                      opacity:
                                        controlsDisabled ||
                                        idx === orderedSelectedTierModels.length - 1
                                          ? 0.4
                                          : 1,
                                    },
                                    pressed &&
                                      !controlsDisabled &&
                                      idx < orderedSelectedTierModels.length - 1 &&
                                      styles.pressedDim,
                                  ]}
                                >
                                  <Icon
                                    name="ArrowDown"
                                    size={12}
                                    color={theme.colors.foreground}
                                  />
                                </Pressable>
                                <Pressable
                                  testID={`model-routing-tier-queue-remove-${safeSpec}`}
                                  accessibilityRole="button"
                                  accessibilityLabel={t("modelRouting.tierQueueRemove")}
                                  disabled={controlsDisabled}
                                  onPress={() => handleRemoveFromTierQueue(spec)}
                                  style={({ pressed }) => [
                                    styles.iconRemoveBtn,
                                    {
                                      borderColor: theme.colors.border,
                                      backgroundColor: theme.colors.surface0,
                                      opacity: controlsDisabled ? 0.55 : 1,
                                    },
                                    pressed && !controlsDisabled && styles.pressedDim,
                                  ]}
                                >
                                  <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                                </Pressable>
                              </View>
                            ) : null}
                          </View>
                        );
                      })}
                    </View>
                  )}

                  {hostEditable ? (
                    <View style={styles.fieldGroup}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                        {t("modelRouting.tierQueueAddFromPool")}
                      </Text>
                      {addableTierPoolModels.length === 0 ? (
                        <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.tierQueueAllAdded")}
                        </Text>
                      ) : (
                        <View style={styles.chipWrapRow}>
                          {addableTierPoolModels.map((spec) => (
                            <Pressable
                              key={spec}
                              testID={`model-routing-tier-queue-add-${sanitizeSpecTestId(spec)}`}
                              accessibilityRole="button"
                              disabled={controlsDisabled}
                              onPress={() => handleAddToTierQueue(spec)}
                              style={({ pressed }) => [
                                styles.optionChip,
                                {
                                  minHeight: layout.compact ? 32 : 24,
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                  opacity: controlsDisabled ? 0.55 : 1,
                                },
                                pressed && !controlsDisabled && styles.pressedDim,
                              ]}
                            >
                              <Icon name="Plus" size={11} color={theme.colors.accent} />
                              <Text
                                style={[
                                  styles.optionChipText,
                                  { color: theme.colors.foreground, fontFamily: mono },
                                ]}
                              >
                                {spec}
                              </Text>
                            </Pressable>
                          ))}
                        </View>
                      )}
                    </View>
                  ) : null}
                </View>
              ) : (
                <>
                  <View style={styles.chipWrapRow}>
                    {presetIds.map((id) => {
                      const preset = draft.presets[id]!;
                      const active = id === activePresetId;
                      return (
                        <Pressable
                          key={id}
                          testID={`model-routing-preset-tab-${id}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setSelectedPresetId(id)}
                          style={({ pressed }) => [
                            styles.presetTabChip,
                            {
                              minHeight: layout.compact ? 36 : 28,
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            },
                            pressed && styles.pressedDim,
                          ]}
                        >
                          <Text
                            style={[
                              styles.presetTabId,
                              {
                                color: active
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                                fontFamily: mono,
                                fontWeight: active ? "600" : "400",
                              },
                            ]}
                          >
                            {id}
                          </Text>
                          <Text
                            style={[
                              styles.presetTabTier,
                              {
                                color: active ? theme.colors.accent : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            {preset.tier}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>

                  <View
                    testID="model-routing-preset-card"
                    style={[
                      styles.presetEditorCard,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.presetCardHeader}>
                      <Text
                        style={[
                          styles.presetCardTitle,
                          { color: theme.colors.foreground, fontFamily: mono },
                        ]}
                      >
                        {activePresetId}
                      </Text>
                      <View testID="model-routing-preset-badges" style={styles.badgeWrapRow}>
                        <StatusTag
                          label={t(`modelRouting.loadBalance.${activePreset.loadBalanceMode}`)}
                          tone="neutral"
                          platform={layout.platform}
                          theme={theme}
                        />
                        {activePreset.readonly ? (
                          <StatusTag
                            icon="Lock"
                            label={t("modelRouting.badgeReadonly")}
                            tone="warning"
                            platform={layout.platform}
                            theme={theme}
                          />
                        ) : null}
                        {activePreset.heterogeneous ? (
                          <StatusTag
                            icon="ShieldCheck"
                            label={t("modelRouting.badgeHeterogeneous")}
                            tone="accent"
                            platform={layout.platform}
                            theme={theme}
                          />
                        ) : null}
                        {activePreset.leaf ? (
                          <StatusTag
                            icon="GitBranch"
                            label={t("modelRouting.badgeLeaf")}
                            tone="neutral"
                            platform={layout.platform}
                            theme={theme}
                          />
                        ) : null}
                      </View>
                    </View>

                    <View
                      style={
                        layout.compact || isCompact ? styles.stackedFields : styles.gridTwoCols
                      }
                    >
                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldTier")}
                        </Text>
                        <SegmentedTabs<RoutingTier>
                          testID="model-routing-preset-tier"
                          itemTestIdPrefix="model-routing-preset-tier"
                          options={tierOptions}
                          value={activePreset.tier}
                          disabled={controlsDisabled}
                          compactLayout={isCompact}
                          theme={theme}
                          onChange={(nextTier) =>
                            updateActivePreset((prev) => ({ ...prev, tier: nextTier }))
                          }
                        />
                      </View>

                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.loadBalanceLabel")}
                        </Text>
                        <SegmentedTabs<RoutingLoadBalanceMode>
                          testID="model-routing-preset-lb-mode"
                          itemTestIdPrefix="model-routing-preset-lb-mode"
                          options={loadBalanceOptions}
                          value={activePreset.loadBalanceMode ?? "priority"}
                          disabled={controlsDisabled}
                          compactLayout={isCompact}
                          theme={theme}
                          onChange={(nextMode) =>
                            updateActivePreset((prev) => ({ ...prev, loadBalanceMode: nextMode }))
                          }
                        />
                      </View>
                    </View>

                    <View
                      style={
                        layout.compact || isCompact ? styles.stackedFields : styles.gridTwoCols
                      }
                    >
                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldPrimary")}
                        </Text>
                        <TextInput
                          testID="model-routing-preset-primary-input"
                          editable={!controlsDisabled}
                          value={activePreset.primary ?? ""}
                          placeholder="provider/model"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) =>
                            updateActivePreset((prev) => ({ ...prev, primary: text }))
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
                        {hostEditable && poolSpecs.length > 0 ? (
                          <View style={styles.chipWrapRow}>
                            {poolSpecs.slice(0, 6).map((spec) => {
                              const picked = activePreset.primary === spec;
                              return (
                                <Pressable
                                  key={spec}
                                  testID={`model-routing-preset-primary-pick-${sanitizeSpecTestId(spec)}`}
                                  accessibilityRole="button"
                                  disabled={controlsDisabled}
                                  onPress={() =>
                                    updateActivePreset((prev) => ({
                                      ...prev,
                                      primary: picked ? "" : spec,
                                    }))
                                  }
                                  style={({ pressed }) => [
                                    styles.quickPickChip,
                                    {
                                      backgroundColor: picked
                                        ? theme.colors.surface2
                                        : theme.colors.surface1,
                                      borderColor: picked
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                    },
                                    pressed && !controlsDisabled && styles.pressedDim,
                                  ]}
                                >
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.quickPickText,
                                      {
                                        color: picked
                                          ? theme.colors.foreground
                                          : theme.colors.foregroundMuted,
                                        fontFamily: mono,
                                      },
                                    ]}
                                  >
                                    {spec}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        ) : null}
                      </View>

                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldThinking")}
                        </Text>
                        <TextInput
                          testID="model-routing-preset-thinking-input"
                          editable={!controlsDisabled}
                          value={activePreset.thinkingOptionId ?? ""}
                          placeholder="default"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) =>
                            updateActivePreset((prev) => ({ ...prev, thinkingOptionId: text }))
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
                        {hostEditable ? (
                          <View style={styles.chipWrapRow}>
                            {thinkingOptionsForActivePreset.slice(0, 6).map((optId) => {
                              const selected = activePreset.thinkingOptionId === optId;
                              return (
                                <Pressable
                                  key={optId}
                                  testID={`model-routing-preset-thinking-pick-${optId}`}
                                  accessibilityRole="button"
                                  disabled={controlsDisabled}
                                  onPress={() =>
                                    updateActivePreset((prev) => ({
                                      ...prev,
                                      thinkingOptionId: selected ? "" : optId,
                                    }))
                                  }
                                  style={({ pressed }) => [
                                    styles.quickPickChip,
                                    {
                                      backgroundColor: selected
                                        ? theme.colors.surface2
                                        : theme.colors.surface1,
                                      borderColor: selected
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                    },
                                    pressed && !controlsDisabled && styles.pressedDim,
                                  ]}
                                >
                                  <Text
                                    style={[
                                      styles.quickPickText,
                                      {
                                        color: selected
                                          ? theme.colors.foreground
                                          : theme.colors.foregroundMuted,
                                        fontFamily: mono,
                                      },
                                    ]}
                                  >
                                    {optId}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        ) : null}
                      </View>
                    </View>

                    {/* Stage ordered preferredModels from pool */}
                    <View style={styles.fieldGroup}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                        {t("modelRouting.fieldPreferredModels", {
                          count: activePreset.preferredModels?.length ?? 0,
                        })}
                      </Text>
                      {(activePreset.preferredModels ?? []).length === 0 ? (
                        <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.preferredModelsEmpty")}
                        </Text>
                      ) : (
                        <View style={styles.fallbackList}>
                          {(activePreset.preferredModels ?? []).map((spec, idx) => (
                            <View
                              key={`${spec}-${idx}`}
                              style={[
                                styles.queueRow,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <View style={styles.queueRowLeft}>
                                <StatusTag
                                  label={`#${idx + 1}`}
                                  tone="neutral"
                                  mono
                                  platform={layout.platform}
                                  theme={theme}
                                />
                                <Text
                                  numberOfLines={1}
                                  style={[
                                    styles.queueSpecText,
                                    { color: theme.colors.foreground, fontFamily: mono },
                                  ]}
                                >
                                  {spec}
                                </Text>
                              </View>
                              {hostEditable ? (
                                <View style={styles.queueRowActions}>
                                  <Pressable
                                    accessibilityRole="button"
                                    disabled={controlsDisabled || idx === 0}
                                    onPress={() => handleMovePreferredModel(idx, -1)}
                                    style={[
                                      styles.iconRemoveBtn,
                                      {
                                        borderColor: theme.colors.border,
                                        backgroundColor: theme.colors.surface0,
                                        opacity: controlsDisabled || idx === 0 ? 0.4 : 1,
                                      },
                                    ]}
                                  >
                                    <Icon
                                      name="ArrowUp"
                                      size={12}
                                      color={theme.colors.foreground}
                                    />
                                  </Pressable>
                                  <Pressable
                                    accessibilityRole="button"
                                    disabled={
                                      controlsDisabled ||
                                      idx === (activePreset.preferredModels?.length ?? 0) - 1
                                    }
                                    onPress={() => handleMovePreferredModel(idx, 1)}
                                    style={[
                                      styles.iconRemoveBtn,
                                      {
                                        borderColor: theme.colors.border,
                                        backgroundColor: theme.colors.surface0,
                                        opacity:
                                          controlsDisabled ||
                                          idx === (activePreset.preferredModels?.length ?? 0) - 1
                                            ? 0.4
                                            : 1,
                                      },
                                    ]}
                                  >
                                    <Icon
                                      name="ArrowDown"
                                      size={12}
                                      color={theme.colors.foreground}
                                    />
                                  </Pressable>
                                  <Pressable
                                    accessibilityRole="button"
                                    disabled={controlsDisabled}
                                    onPress={() => handleRemovePreferredModel(idx)}
                                    style={[
                                      styles.iconRemoveBtn,
                                      {
                                        borderColor: theme.colors.border,
                                        backgroundColor: theme.colors.surface0,
                                      },
                                    ]}
                                  >
                                    <Icon
                                      name="Trash2"
                                      size={12}
                                      color={theme.colors.statusDanger}
                                    />
                                  </Pressable>
                                </View>
                              ) : null}
                            </View>
                          ))}
                        </View>
                      )}
                      {hostEditable && poolSpecs.length > 0 ? (
                        <View style={styles.chipWrapRow}>
                          {poolSpecs
                            .filter((spec) => !(activePreset.preferredModels ?? []).includes(spec))
                            .slice(0, 6)
                            .map((spec) => (
                              <Pressable
                                key={spec}
                                testID={`model-routing-preset-preferred-add-${sanitizeSpecTestId(spec)}`}
                                accessibilityRole="button"
                                disabled={controlsDisabled}
                                onPress={() => handleAddPreferredModel(spec)}
                                style={({ pressed }) => [
                                  styles.quickPickChip,
                                  {
                                    backgroundColor: theme.colors.surface1,
                                    borderColor: theme.colors.border,
                                  },
                                  pressed && !controlsDisabled && styles.pressedDim,
                                ]}
                              >
                                <Icon name="Plus" size={10} color={theme.colors.accent} />
                                <Text
                                  numberOfLines={1}
                                  style={[
                                    styles.quickPickText,
                                    { color: theme.colors.foreground, fontFamily: mono },
                                  ]}
                                >
                                  {spec}
                                </Text>
                              </Pressable>
                            ))}
                        </View>
                      ) : null}
                    </View>

                    <View
                      style={
                        layout.compact || isCompact ? styles.stackedFields : styles.gridTwoCols
                      }
                    >
                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldEscalationTarget")}
                        </Text>
                        <TextInput
                          testID="model-routing-preset-escalation-input"
                          editable={!controlsDisabled}
                          value={activePreset.escalationTarget ?? ""}
                          placeholder="peak | provider/model"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) =>
                            updateActivePreset((prev) => ({ ...prev, escalationTarget: text }))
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
                        <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldEscalationTargetHint")}
                        </Text>
                      </View>
                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldStepDown")}
                        </Text>
                        <TextInput
                          testID="model-routing-preset-stepdown-input"
                          editable={!controlsDisabled}
                          value={activePreset.stepDownOnPlanApprove ?? ""}
                          placeholder="impl"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) =>
                            updateActivePreset((prev) => ({
                              ...prev,
                              stepDownOnPlanApprove: text,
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
                        <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldStepDownHint")}
                        </Text>
                      </View>
                    </View>

                    <View
                      style={
                        layout.compact || isCompact ? styles.stackedFields : styles.gridThreeCols
                      }
                    >
                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldLazyToolConfig")}
                        </Text>
                        <TextInput
                          testID="model-routing-preset-lazytool-input"
                          editable={!controlsDisabled}
                          value={activePreset.lazyToolConfig ?? ""}
                          placeholder="review.yaml"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) =>
                            updateActivePreset((prev) => ({ ...prev, lazyToolConfig: text }))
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
                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldFirstByteTimeout")}
                        </Text>
                        <TextInput
                          testID="model-routing-preset-timeout-input"
                          editable={!controlsDisabled}
                          keyboardType="numeric"
                          value={activeTimeoutText}
                          placeholder="60"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) => {
                            if (controlsDisabled) return;
                            markDirty();
                            setTimeoutTextByPreset((prev) => ({
                              ...prev,
                              [activePresetId]: text,
                            }));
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
                      <View style={fieldColStyle}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldMaxToolCalls")}
                        </Text>
                        <TextInput
                          testID="model-routing-preset-maxtools-input"
                          editable={!controlsDisabled}
                          keyboardType="numeric"
                          value={activeMaxToolCallsText}
                          placeholder="-"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          onChangeText={(text) => {
                            if (controlsDisabled) return;
                            markDirty();
                            setMaxToolCallsTextByPreset((prev) => ({
                              ...prev,
                              [activePresetId]: text,
                            }));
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
                    </View>

                    <View style={styles.fieldGroup}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                        {t("modelRouting.fieldFlags")}
                      </Text>
                      <View style={styles.chipWrapRow}>
                        <Pressable
                          testID="model-routing-preset-readonly-toggle"
                          accessibilityRole="button"
                          accessibilityState={{
                            selected: activePreset.readonly,
                            disabled: controlsDisabled,
                          }}
                          disabled={controlsDisabled}
                          onPress={() =>
                            updateActivePreset((prev) => ({ ...prev, readonly: !prev.readonly }))
                          }
                          style={({ pressed }) => [
                            styles.optionChip,
                            {
                              minHeight: layout.compact ? 36 : 28,
                              backgroundColor: activePreset.readonly
                                ? theme.colors.surface2
                                : theme.colors.surface1,
                              borderColor: activePreset.readonly
                                ? theme.colors.statusWarning
                                : theme.colors.border,
                              opacity: controlsDisabled ? 0.55 : 1,
                            },
                            pressed && !controlsDisabled && styles.pressedDim,
                          ]}
                        >
                          <Icon
                            name="Lock"
                            size={12}
                            color={
                              activePreset.readonly
                                ? theme.colors.statusWarning
                                : theme.colors.foregroundMuted
                            }
                          />
                          <Text
                            style={[
                              styles.optionChipText,
                              {
                                color: activePreset.readonly
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            {t("modelRouting.flagReadonly")}
                          </Text>
                        </Pressable>

                        <Pressable
                          testID="model-routing-preset-leaf-toggle"
                          accessibilityRole="button"
                          accessibilityState={{
                            selected: activePreset.leaf,
                            disabled: controlsDisabled,
                          }}
                          disabled={controlsDisabled}
                          onPress={() =>
                            updateActivePreset((prev) => ({ ...prev, leaf: !prev.leaf }))
                          }
                          style={({ pressed }) => [
                            styles.optionChip,
                            {
                              minHeight: layout.compact ? 36 : 28,
                              backgroundColor: activePreset.leaf
                                ? theme.colors.surface2
                                : theme.colors.surface1,
                              borderColor: activePreset.leaf
                                ? theme.colors.accent
                                : theme.colors.border,
                              opacity: controlsDisabled ? 0.55 : 1,
                            },
                            pressed && !controlsDisabled && styles.pressedDim,
                          ]}
                        >
                          <Icon
                            name="GitBranch"
                            size={12}
                            color={
                              activePreset.leaf ? theme.colors.accent : theme.colors.foregroundMuted
                            }
                          />
                          <Text
                            style={[
                              styles.optionChipText,
                              {
                                color: activePreset.leaf
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            {t("modelRouting.flagLeaf")}
                          </Text>
                        </Pressable>

                        <Pressable
                          testID="model-routing-preset-hetero-toggle"
                          accessibilityRole="button"
                          accessibilityState={{
                            selected: activePreset.heterogeneous,
                            disabled: controlsDisabled,
                          }}
                          disabled={controlsDisabled}
                          onPress={() =>
                            updateActivePreset((prev) => ({
                              ...prev,
                              heterogeneous: !prev.heterogeneous,
                            }))
                          }
                          style={({ pressed }) => [
                            styles.optionChip,
                            {
                              minHeight: layout.compact ? 36 : 28,
                              backgroundColor: activePreset.heterogeneous
                                ? theme.colors.surface2
                                : theme.colors.surface1,
                              borderColor: activePreset.heterogeneous
                                ? theme.colors.accent
                                : theme.colors.border,
                              opacity: controlsDisabled ? 0.55 : 1,
                            },
                            pressed && !controlsDisabled && styles.pressedDim,
                          ]}
                        >
                          <Icon
                            name="ShieldCheck"
                            size={12}
                            color={
                              activePreset.heterogeneous
                                ? theme.colors.accent
                                : theme.colors.foregroundMuted
                            }
                          />
                          <Text
                            style={[
                              styles.optionChipText,
                              {
                                color: activePreset.heterogeneous
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                              },
                            ]}
                          >
                            {t("modelRouting.flagHeterogeneous")}
                          </Text>
                        </Pressable>
                      </View>
                    </View>

                    <View style={styles.fieldGroup}>
                      <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                        {t("modelRouting.fieldRequiredCaps")}
                      </Text>
                      <View style={styles.chipWrapRow}>
                        {ROUTING_CAPABILITY_REQUIREMENTS.map((cap) => {
                          const selected = activePreset.requiredCaps.includes(cap);
                          return (
                            <Pressable
                              key={cap}
                              testID={`model-routing-preset-cap-${cap}`}
                              accessibilityRole="button"
                              accessibilityState={{ selected, disabled: controlsDisabled }}
                              disabled={controlsDisabled}
                              onPress={() => handleToggleCap(cap)}
                              style={({ pressed }) => [
                                styles.optionChip,
                                {
                                  minHeight: layout.compact ? 36 : 28,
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
                                <Icon name="Check" size={12} color={theme.colors.accent} />
                              ) : null}
                              <Text
                                style={[
                                  styles.optionChipText,
                                  {
                                    color: selected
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

                    <View style={styles.fieldGroup}>
                      <View style={styles.fallbackHeaderRow}>
                        <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fieldFallbackChain", {
                            count: activePreset.fallbackChain.length,
                          })}
                        </Text>
                        {hostEditable && activePreset.fallbackChain.length < 16 ? (
                          <Pressable
                            testID="model-routing-fallback-add"
                            accessibilityRole="button"
                            disabled={controlsDisabled}
                            onPress={() => handleAddFallbackCandidate("")}
                            style={({ pressed }) => [
                              styles.optionChip,
                              {
                                minHeight: layout.compact ? 32 : 24,
                                backgroundColor: theme.colors.surface1,
                                borderColor: theme.colors.border,
                                opacity: controlsDisabled ? 0.55 : 1,
                              },
                              pressed && !controlsDisabled && styles.pressedDim,
                            ]}
                          >
                            <Icon name="Plus" size={12} color={theme.colors.accent} />
                            <Text
                              style={[styles.optionChipText, { color: theme.colors.foreground }]}
                            >
                              {t("modelRouting.fallbackAdd")}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>

                      {hostEditable &&
                      poolSpecs.length > 0 &&
                      activePreset.fallbackChain.length < 16 ? (
                        <View style={styles.chipWrapRow}>
                          {poolSpecs.slice(0, 6).map((spec) => (
                            <Pressable
                              key={spec}
                              accessibilityRole="button"
                              disabled={controlsDisabled}
                              onPress={() => handleAddFallbackCandidate(spec)}
                              style={({ pressed }) => [
                                styles.quickPickChip,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                },
                                pressed && !controlsDisabled && styles.pressedDim,
                              ]}
                            >
                              <Icon name="Plus" size={10} color={theme.colors.accent} />
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.quickPickText,
                                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                                ]}
                              >
                                {spec}
                              </Text>
                            </Pressable>
                          ))}
                        </View>
                      ) : null}

                      {activePreset.fallbackChain.length === 0 ? (
                        <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                          {t("modelRouting.fallbackEmpty")}
                        </Text>
                      ) : (
                        <View style={styles.fallbackList}>
                          {activePreset.fallbackChain.map((cand, idx) => (
                            <View
                              key={`${activePresetId}-fb-${idx}`}
                              testID={`model-routing-fallback-row-${idx}`}
                              style={[
                                styles.fallbackRow,
                                {
                                  backgroundColor: theme.colors.surface1,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <View
                                style={
                                  layout.compact ? styles.stackedFields : styles.fallbackInputsRow
                                }
                              >
                                <TextInput
                                  testID={`model-routing-fallback-provider-${idx}`}
                                  editable={!controlsDisabled}
                                  value={cand.provider}
                                  placeholder="provider/model"
                                  placeholderTextColor={theme.colors.foregroundMuted}
                                  onChangeText={(text) =>
                                    handleUpdateFallbackCandidate(idx, { provider: text })
                                  }
                                  style={[
                                    styles.input,
                                    styles.fallbackProviderInput,
                                    {
                                      color: theme.colors.foreground,
                                      backgroundColor: theme.colors.surface0,
                                      borderColor: theme.colors.border,
                                      fontFamily: mono,
                                    },
                                  ]}
                                />
                                <TextInput
                                  testID={`model-routing-fallback-thinking-${idx}`}
                                  editable={!controlsDisabled}
                                  value={cand.thinkingOptionId ?? ""}
                                  placeholder={t("modelRouting.fallbackThinkingPlaceholder")}
                                  placeholderTextColor={theme.colors.foregroundMuted}
                                  onChangeText={(text) =>
                                    handleUpdateFallbackCandidate(idx, { thinkingOptionId: text })
                                  }
                                  style={[
                                    styles.input,
                                    styles.fallbackThinkingInput,
                                    {
                                      color: theme.colors.foreground,
                                      backgroundColor: theme.colors.surface0,
                                      borderColor: theme.colors.border,
                                      fontFamily: mono,
                                    },
                                  ]}
                                />
                              </View>
                              <View style={styles.fallbackMetaRow}>
                                <View style={styles.chipWrapRow}>
                                  {(
                                    [
                                      "peer_first",
                                      "tier_down",
                                    ] as readonly RoutingFallbackStrategy[]
                                  ).map((strategy) => {
                                    const selected = cand.strategy === strategy;
                                    return (
                                      <Pressable
                                        key={strategy}
                                        testID={`model-routing-fallback-strategy-${idx}-${strategy}`}
                                        accessibilityRole="button"
                                        accessibilityState={{
                                          selected,
                                          disabled: controlsDisabled,
                                        }}
                                        disabled={controlsDisabled}
                                        onPress={() =>
                                          handleUpdateFallbackCandidate(idx, { strategy })
                                        }
                                        style={({ pressed }) => [
                                          styles.optionChip,
                                          {
                                            minHeight: layout.compact ? 32 : 24,
                                            backgroundColor: selected
                                              ? theme.colors.surface2
                                              : theme.colors.surface0,
                                            borderColor: selected
                                              ? theme.colors.accent
                                              : theme.colors.border,
                                            opacity: controlsDisabled ? 0.55 : 1,
                                          },
                                          pressed && !controlsDisabled && styles.pressedDim,
                                        ]}
                                      >
                                        <Text
                                          style={[
                                            styles.optionChipText,
                                            {
                                              color: selected
                                                ? theme.colors.foreground
                                                : theme.colors.foregroundMuted,
                                            },
                                          ]}
                                        >
                                          {t(`modelRouting.strategy.${strategy}`)}
                                        </Text>
                                      </Pressable>
                                    );
                                  })}
                                </View>
                                {hostEditable ? (
                                  <Pressable
                                    testID={`model-routing-fallback-remove-${idx}`}
                                    accessibilityRole="button"
                                    accessibilityLabel={t("modelRouting.fallbackRemove")}
                                    disabled={controlsDisabled}
                                    onPress={() => handleRemoveFallbackCandidate(idx)}
                                    style={({ pressed }) => [
                                      styles.iconRemoveBtn,
                                      {
                                        borderColor: theme.colors.border,
                                        backgroundColor: theme.colors.surface0,
                                        opacity: controlsDisabled ? 0.55 : 1,
                                      },
                                      pressed && !controlsDisabled && styles.pressedDim,
                                    ]}
                                  >
                                    <Icon
                                      name="Trash2"
                                      size={13}
                                      color={theme.colors.statusDanger}
                                    />
                                  </Pressable>
                                ) : null}
                              </View>
                            </View>
                          ))}
                        </View>
                      )}
                    </View>
                  </View>
                </>
              )}
            </View>

            {/* Global switches */}
            <View
              style={[
                styles.groupBlock,
                styles.groupDivider,
                { borderTopColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.groupHeading, { color: theme.colors.foreground }]}>
                {t("modelRouting.groupGlobal")}
              </Text>
              <SettingsSwitch
                testID="model-routing-enabled-switch"
                label={t("modelRouting.enabledLabel")}
                hint={t("modelRouting.enabledHint")}
                value={draft.enabled}
                disabled={controlsDisabled}
                onValueChange={(val) => {
                  markDirty();
                  setDraft((prev) => ({ ...prev, enabled: val }));
                }}
              />
              <SettingsSwitch
                testID="model-routing-hetero-degrade-switch"
                label={t("modelRouting.allowHeteroDegradeLabel")}
                hint={t("modelRouting.allowHeteroDegradeHint")}
                value={draft.allowHeterogeneousDegradation}
                disabled={controlsDisabled}
                onValueChange={(val) => {
                  markDirty();
                  setDraft((prev) => ({ ...prev, allowHeterogeneousDegradation: val }));
                }}
              />
              <SettingsSwitch
                testID="model-routing-rollover-switch"
                label={t("modelRouting.autoRolloverLabel")}
                hint={t("modelRouting.autoRolloverHint")}
                value={draft.autoRolloverPrimaryThreads}
                disabled={controlsDisabled}
                onValueChange={(val) => {
                  markDirty();
                  setDraft((prev) => ({ ...prev, autoRolloverPrimaryThreads: val }));
                }}
              />
            </View>

            {/* Trigger rules & repo config info */}
            <View
              style={[
                styles.groupBlock,
                styles.groupDivider,
                { borderTopColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.groupHeading, { color: theme.colors.foreground }]}>
                {t("modelRouting.groupTriggers")}
              </Text>
              <ResponsiveSettingsSelect<RoutingTier>
                testID="model-routing-trigger-scheduled-tier"
                label={t("modelRouting.scheduledTierLabel")}
                hint={t("modelRouting.scheduledTierHint")}
                value={draft.triggerRules.scheduledTier}
                options={tierOptions}
                disabled={controlsDisabled}
                compact={layout.compact}
                theme={theme}
                onValueChange={(nextTier) => {
                  markDirty();
                  setDraft((prev) => ({
                    ...prev,
                    triggerRules: { ...prev.triggerRules, scheduledTier: nextTier },
                  }));
                }}
              />
              <ResponsiveSettingsSelect<RoutingTier>
                testID="model-routing-trigger-background-tier"
                label={t("modelRouting.backgroundTierLabel")}
                hint={t("modelRouting.backgroundTierHint")}
                value={draft.triggerRules.backgroundTier}
                options={tierOptions}
                disabled={controlsDisabled}
                compact={layout.compact}
                theme={theme}
                onValueChange={(nextTier) => {
                  markDirty();
                  setDraft((prev) => ({
                    ...prev,
                    triggerRules: { ...prev.triggerRules, backgroundTier: nextTier },
                  }));
                }}
              />
              <SettingsSwitch
                testID="model-routing-trigger-highrisk-switch"
                label={t("modelRouting.highRiskBumpLabel")}
                hint={t("modelRouting.highRiskBumpHint")}
                value={draft.triggerRules.highRiskBumpOneTier}
                disabled={controlsDisabled}
                onValueChange={(val) => {
                  markDirty();
                  setDraft((prev) => ({
                    ...prev,
                    triggerRules: { ...prev.triggerRules, highRiskBumpOneTier: val },
                  }));
                }}
              />
              <View
                testID="model-routing-repo-config-info"
                style={[
                  styles.repoInfoCard,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.repoInfoHeader}>
                  <Icon name="FileCode" size={14} color={theme.colors.accent} />
                  <Text
                    style={[
                      styles.repoInfoTitle,
                      { color: theme.colors.foreground, fontFamily: mono },
                    ]}
                  >
                    {"<repo>/.paseo/team-collab.json"}
                  </Text>
                </View>
                <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                  {t("modelRouting.repoConfigInfo")}
                </Text>
              </View>
            </View>

            {/* Circuit breaker & auto-escalation */}
            <View
              style={[
                styles.groupBlock,
                styles.groupDivider,
                { borderTopColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.groupHeading, { color: theme.colors.foreground }]}>
                {t("modelRouting.groupBreakerEscalation")}
              </Text>

              <View
                style={layout.compact || isCompact ? styles.stackedFields : styles.gridThreeCols}
              >
                <View style={fieldColStyle}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("modelRouting.cbFailureThresholdLabel")}
                  </Text>
                  <TextInput
                    testID="model-routing-cb-failure-threshold-input"
                    editable={!controlsDisabled}
                    keyboardType="numeric"
                    value={cbFailureThresholdText}
                    placeholder="2"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    onChangeText={(text) => {
                      markDirty();
                      setCbFailureThresholdText(text);
                    }}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                </View>
                <View style={fieldColStyle}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("modelRouting.cbCooldownSecLabel")}
                  </Text>
                  <TextInput
                    testID="model-routing-cb-cooldown-input"
                    editable={!controlsDisabled}
                    keyboardType="numeric"
                    value={cbCooldownSecText}
                    placeholder="300"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    onChangeText={(text) => {
                      markDirty();
                      setCbCooldownSecText(text);
                    }}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                </View>
                <View style={fieldColStyle}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("modelRouting.cbQuotaMaxCooldownSecLabel")}
                  </Text>
                  <TextInput
                    testID="model-routing-cb-quota-cooldown-input"
                    editable={!controlsDisabled}
                    keyboardType="numeric"
                    value={cbQuotaMaxCooldownSecText}
                    placeholder="1800"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    onChangeText={(text) => {
                      markDirty();
                      setCbQuotaMaxCooldownSecText(text);
                    }}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                </View>
              </View>

              <View style={layout.compact || isCompact ? styles.stackedFields : styles.gridTwoCols}>
                <View style={fieldColStyle}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("modelRouting.escMaxAutoStepsLabel")}
                  </Text>
                  <TextInput
                    testID="model-routing-esc-max-steps-input"
                    editable={!controlsDisabled}
                    keyboardType="numeric"
                    value={escMaxAutoStepsText}
                    placeholder="1"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    onChangeText={(text) => {
                      markDirty();
                      setEscMaxAutoStepsText(text);
                    }}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                </View>
                <View style={fieldColStyle}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("modelRouting.escFailureStreakLabel")}
                  </Text>
                  <TextInput
                    testID="model-routing-esc-failure-streak-input"
                    editable={!controlsDisabled}
                    keyboardType="numeric"
                    value={escFailureStreakText}
                    placeholder="2"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    onChangeText={(text) => {
                      markDirty();
                      setEscFailureStreakText(text);
                    }}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                </View>
              </View>

              <ResponsiveSettingsRow
                label={t("modelRouting.escLoopModeLabel")}
                hint={t("modelRouting.escLoopModeHint")}
                compact={layout.compact}
                theme={theme}
              >
                <SegmentedTabs<RoutingEscalationMode>
                  testID="model-routing-esc-loop-mode"
                  itemTestIdPrefix="model-routing-esc-loop-mode"
                  options={escalationModeOptions}
                  value={draft.escalation.loopDefaultMode}
                  disabled={controlsDisabled}
                  compactLayout={layout.compact}
                  theme={theme}
                  onChange={(nextMode) => {
                    markDirty();
                    setDraft((prev) => ({
                      ...prev,
                      escalation: { ...prev.escalation, loopDefaultMode: nextMode },
                    }));
                  }}
                />
              </ResponsiveSettingsRow>

              <ResponsiveSettingsRow
                label={t("modelRouting.escOuterModeLabel")}
                hint={t("modelRouting.escOuterModeHint")}
                compact={layout.compact}
                theme={theme}
              >
                <SegmentedTabs<RoutingEscalationMode>
                  testID="model-routing-esc-outer-mode"
                  itemTestIdPrefix="model-routing-esc-outer-mode"
                  options={escalationModeOptions}
                  value={draft.escalation.outerFailureDefaultMode}
                  disabled={controlsDisabled}
                  compactLayout={layout.compact}
                  theme={theme}
                  onChange={(nextMode) => {
                    markDirty();
                    setDraft((prev) => ({
                      ...prev,
                      escalation: { ...prev.escalation, outerFailureDefaultMode: nextMode },
                    }));
                  }}
                />
              </ResponsiveSettingsRow>
            </View>

            {validationError ? (
              <View
                testID="model-routing-validation-error"
                style={[
                  styles.errorBanner,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <Icon name="AlertCircle" size={14} color={theme.colors.statusDanger} />
                <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                  {validationError}
                </Text>
              </View>
            ) : null}

            {hostEditable ? (
              <View style={[styles.footerActions, { borderTopColor: theme.colors.border }]}>
                <ActionButton
                  label={t("modelRouting.discardAction")}
                  icon="RotateCcw"
                  variant="outline"
                  compactSize
                  disabled={hostSaving || !isDirty}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={handleDiscard}
                />
                <Pressable
                  testID="model-routing-save-btn"
                  accessibilityRole="button"
                  accessibilityState={{ disabled: hostSaving }}
                  disabled={hostSaving}
                  onPress={() => void handleSave()}
                  style={({ pressed }) => [
                    styles.saveBtn,
                    {
                      minHeight: layout.compact ? 36 : 30,
                      backgroundColor: theme.colors.accent,
                      borderColor: theme.colors.accent,
                      opacity: hostSaving ? 0.6 : 1,
                    },
                    pressed && !hostSaving && styles.pressedDim,
                  ]}
                >
                  <Text style={[styles.saveBtnLabel, { color: accentFg }]}>
                    {hostSaving ? t("modelRouting.savingAction") : t("modelRouting.saveAction")}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
});

const styles = StyleSheet.create({
  toggleHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  toggleHeaderLeft: {
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  toggleTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  toggleTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  badgeWrapRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  expandedBody: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 16,
  },
  infoBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  infoBannerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  groupBlock: {
    gap: 10,
  },
  groupDivider: {
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  groupHeading: {
    fontSize: 13,
    fontWeight: "600",
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  orchestrationHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  chipWrapRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  presetTabChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
  },
  presetTabId: {
    fontSize: 12,
  },
  presetTabTier: {
    fontSize: 10,
    fontWeight: "500",
  },
  presetEditorCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 12,
  },
  presetCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  presetCardTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  fieldGroup: {
    gap: 6,
  },
  fieldGroupCol: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  fieldGroupStack: {
    width: "100%",
    minWidth: 0,
    flexShrink: 0,
    gap: 4,
  },
  fieldLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  hintText: {
    fontSize: 12,
    lineHeight: 17,
  },
  stackedFields: {
    gap: 10,
  },
  gridTwoCols: {
    flexDirection: "row",
    gap: 10,
  },
  gridThreeCols: {
    flexDirection: "row",
    gap: 10,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
    minHeight: 34,
  },
  optionChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    borderWidth: 1,
  },
  optionChipText: {
    fontSize: 11,
    fontWeight: "500",
  },
  quickPickChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
    maxWidth: 210,
  },
  quickPickText: {
    fontSize: 10,
  },
  queueRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  queueRowLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  queueSpecText: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  queueRowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  fallbackHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  fallbackList: {
    gap: 8,
  },
  fallbackRow: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 8,
  },
  fallbackInputsRow: {
    flexDirection: "row",
    gap: 8,
  },
  fallbackProviderInput: {
    flex: 2,
    minWidth: 0,
  },
  fallbackThinkingInput: {
    flex: 1,
    minWidth: 0,
  },
  fallbackMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  iconRemoveBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  repoInfoCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 4,
  },
  repoInfoHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  repoInfoTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  saveBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  saveBtnLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  pressedDim: {
    opacity: 0.78,
  },
});
