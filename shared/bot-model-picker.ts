import { splitBotProviderSpec } from "./bots.js";

export interface BotThinkingOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
}

export interface BotProviderModelOption {
  readonly id: string;
  readonly label?: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly legacy?: boolean;
  readonly isSelectable?: boolean;
  readonly thinkingOptions?: readonly BotThinkingOption[];
  readonly defaultThinkingOptionId?: string | null;
}

export interface BotProviderCatalogEntry {
  readonly provider: string;
  readonly models: readonly string[];
  readonly available: boolean;
  readonly label?: string;
  readonly description?: string;
  readonly error?: string;
  readonly modelOptions?: readonly BotProviderModelOption[];
  readonly shownModels?: readonly string[];
}

export interface FilteredProviderModels {
  readonly visible: BotProviderModelOption[];
  readonly hiddenLegacyCount: number;
  readonly legacyCount: number;
  readonly totalCount: number;
  readonly hasSelectedCustomModel: boolean;
  readonly selectedIsLegacy: boolean;
}

function buildShownOrderMap(shownModels?: readonly string[]): Map<string, number> {
  const order = new Map<string, number>();
  if (!shownModels) {
    return order;
  }
  let rank = 0;
  for (const rawId of shownModels) {
    const id = rawId.trim();
    if (!id || order.has(id)) continue;
    order.set(id, rank);
    rank += 1;
  }
  return order;
}

export function normalizeProviderModelOptions(
  entry: BotProviderCatalogEntry | null | undefined,
): BotProviderModelOption[] {
  if (!entry) {
    return [];
  }
  const source: readonly BotProviderModelOption[] =
    entry.modelOptions && entry.modelOptions.length > 0
      ? entry.modelOptions
      : entry.models.map((id) => ({ id, label: id }));

  const deduped = new Map<string, BotProviderModelOption>();
  for (const item of source) {
    const id = item.id.trim();
    if (!id || item.isSelectable === false || deduped.has(id)) {
      continue;
    }
    const cleanThinking = item.thinkingOptions
      ?.filter((opt) => Boolean(opt?.id?.trim()))
      .map((opt) => ({
        id: opt.id.trim(),
        label: opt.label?.trim() || opt.id.trim(),
        ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
        ...(opt.isDefault ? { isDefault: true } : {}),
      }));
    deduped.set(id, {
      id,
      label: item.label?.trim() || id,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      ...(item.isDefault ? { isDefault: true } : {}),
      ...(item.legacy ? { legacy: true } : {}),
      ...(cleanThinking && cleanThinking.length > 0 ? { thinkingOptions: cleanThinking } : {}),
      ...(item.defaultThinkingOptionId?.trim()
        ? { defaultThinkingOptionId: item.defaultThinkingOptionId.trim() }
        : {}),
    });
  }

  const shownOrder = buildShownOrderMap(entry.shownModels);
  return Array.from(deduped.values()).sort((a, b) => {
    const defDiff = Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault));
    if (defDiff !== 0) {
      return defDiff;
    }
    if (shownOrder.size > 0) {
      const rankA = shownOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rankB = shownOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) {
        return rankA - rankB;
      }
    }
    const legacyDiff = Number(Boolean(a.legacy)) - Number(Boolean(b.legacy));
    if (legacyDiff !== 0) {
      return legacyDiff;
    }
    const labelA = (a.label || a.id).toLowerCase();
    const labelB = (b.label || b.id).toLowerCase();
    if (labelA !== labelB) {
      return labelA.localeCompare(labelB);
    }
    return a.id.localeCompare(b.id);
  });
}

export function filterProviderModels(params: {
  entry: BotProviderCatalogEntry | null | undefined;
  selectedModelId?: string | null;
  searchQuery?: string;
  showLegacy?: boolean;
}): FilteredProviderModels {
  const all = normalizeProviderModelOptions(params.entry);
  const selectedId = params.selectedModelId?.trim() || "";
  const query = params.searchQuery?.trim().toLowerCase() ?? "";
  const showLegacy = Boolean(params.showLegacy);

  const selectedEntry = selectedId ? all.find((item) => item.id === selectedId) : undefined;
  const legacyItems = all.filter((item) => Boolean(item.legacy));

  let visible: BotProviderModelOption[];
  if (query) {
    visible = all.filter((item) => {
      const haystack = `${item.id}\n${item.label ?? ""}\n${item.description ?? ""}`.toLowerCase();
      return haystack.includes(query);
    });
  } else if (showLegacy) {
    visible = all;
  } else {
    visible = all.filter((item) => !item.legacy || item.id === selectedId);
  }

  const hiddenLegacyCount =
    query || showLegacy ? 0 : legacyItems.filter((item) => item.id !== selectedId).length;

  return {
    visible,
    hiddenLegacyCount,
    legacyCount: legacyItems.length,
    totalCount: all.length,
    hasSelectedCustomModel: Boolean(selectedId && !selectedEntry),
    selectedIsLegacy: Boolean(selectedEntry?.legacy),
  };
}

export function findProviderModelOption(
  catalog: readonly BotProviderCatalogEntry[],
  provider: string | null | undefined,
  modelId: string | null | undefined,
): BotProviderModelOption | null {
  const normProvider = provider?.trim() || "";
  const normModel = modelId?.trim() || "";
  if (!normProvider || !normModel) {
    return null;
  }
  const provEntry = catalog.find((entry) => entry.provider === normProvider);
  if (!provEntry) {
    return null;
  }
  const options = normalizeProviderModelOptions(provEntry);
  return options.find((item) => item.id === normModel) ?? null;
}

export function resolveNextThinkingOptionId(params: {
  nextProvider: string | null | undefined;
  nextModel: string | null | undefined;
  currentThinkingOptionId: string | null | undefined;
  catalog: readonly BotProviderCatalogEntry[];
}): string | null {
  const normProvider = params.nextProvider?.trim() || "";
  const normThinking = params.currentThinkingOptionId?.trim() || "";
  if (!normProvider || !normThinking) {
    return null;
  }
  const modelEntry = findProviderModelOption(params.catalog, normProvider, params.nextModel);
  if (!modelEntry?.thinkingOptions || modelEntry.thinkingOptions.length === 0) {
    return null;
  }
  return modelEntry.thinkingOptions.some((opt) => opt.id === normThinking) ? normThinking : null;
}

export function resolveProviderSelectionTransition(params: {
  prevProvider: string | null | undefined;
  prevModel: string | null | undefined;
  prevThinkingOptionId: string | null | undefined;
  nextProvider: string | null | undefined;
  catalog: readonly BotProviderCatalogEntry[];
}): { provider: string | null; model: string | null; thinkingOptionId: string | null } {
  const nextProv = params.nextProvider?.trim() || "";
  if (!nextProv) {
    return { provider: null, model: null, thinkingOptionId: null };
  }
  if (nextProv === (params.prevProvider?.trim() || "")) {
    return {
      provider: nextProv,
      model: params.prevModel?.trim() || null,
      thinkingOptionId: params.prevThinkingOptionId?.trim() || null,
    };
  }
  const entry = params.catalog.find((item) => item.provider === nextProv);
  const options = normalizeProviderModelOptions(entry);
  const picked =
    options.find((item) => item.isDefault && !item.legacy) ??
    options.find((item) => !item.legacy) ??
    options[0] ??
    null;
  return {
    provider: nextProv,
    model: picked ? picked.id : null,
    thinkingOptionId: null,
  };
}

export function resolveHostSwitchModelState(params: {
  isEditing: boolean;
  provider: string | null | undefined;
  model: string | null | undefined;
  thinkingOptionId: string | null | undefined;
  nextCatalog: readonly BotProviderCatalogEntry[];
}): { provider: string | null; model: string | null; thinkingOptionId: string | null } {
  const normProvider = params.provider?.trim() || null;
  const normModel = params.model?.trim() || null;
  const normThinking = params.thinkingOptionId?.trim() || null;

  if (params.isEditing) {
    return {
      provider: normProvider,
      model: normModel,
      thinkingOptionId: normThinking,
    };
  }

  if (!normProvider) {
    return { provider: null, model: null, thinkingOptionId: null };
  }

  const provEntry = params.nextCatalog.find(
    (entry) => entry.provider === normProvider && entry.available,
  );
  if (!provEntry) {
    return { provider: null, model: null, thinkingOptionId: null };
  }

  const options = normalizeProviderModelOptions(provEntry);
  if (!normModel || !options.some((item) => item.id === normModel)) {
    return { provider: normProvider, model: null, thinkingOptionId: null };
  }

  return {
    provider: normProvider,
    model: normModel,
    thinkingOptionId: resolveNextThinkingOptionId({
      nextProvider: normProvider,
      nextModel: normModel,
      currentThinkingOptionId: normThinking,
      catalog: params.nextCatalog,
    }),
  };
}

export function formatFallbackModelIdentifier(raw: string): string {
  return raw.replace(/[-_]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function formatBotModelSummary(params: {
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  catalog?: readonly BotProviderCatalogEntry[];
  defaultLabel?: string;
}): string {
  const normProvider = params.provider?.trim() || "";
  const normModel = params.model?.trim() || "";
  const normThinking = params.thinkingOptionId?.trim() || "";
  if (!normProvider) {
    return params.defaultLabel ?? "auto";
  }

  const catalog = params.catalog ?? [];
  const provEntry = catalog.find((entry) => entry.provider === normProvider);
  const modelEntry = normModel
    ? normalizeProviderModelOptions(provEntry).find((item) => item.id === normModel)
    : undefined;

  const providerLabel = provEntry?.label?.trim() || formatFallbackModelIdentifier(normProvider);
  const modelLabel = normModel ? modelEntry?.label?.trim() || normModel : "";
  const thinkingLabel = normThinking
    ? modelEntry?.thinkingOptions?.find((opt) => opt.id === normThinking)?.label?.trim() ||
      formatFallbackModelIdentifier(normThinking)
    : "";

  const base = modelLabel ? `${providerLabel} · ${modelLabel}` : providerLabel;
  return thinkingLabel ? `${base} (${thinkingLabel})` : base;
}

export function buildBotModelSubmitPayload(params: {
  mode: "auto" | "custom";
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  isEditing: boolean;
}): {
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
} {
  const normProvider = params.provider?.trim() || "";
  const normModel = params.model?.trim() || "";
  const normThinking = params.thinkingOptionId?.trim() || "";

  if (params.mode === "auto" || !normProvider) {
    return params.isEditing ? { provider: null, model: null, thinkingOptionId: null } : {};
  }

  if (params.isEditing) {
    return {
      provider: normProvider,
      model: normModel || null,
      thinkingOptionId: normThinking || null,
    };
  }

  return {
    provider: normProvider,
    ...(normModel ? { model: normModel } : {}),
    ...(normThinking ? { thinkingOptionId: normThinking } : {}),
  };
}

export interface BotThreadModelDrift {
  readonly drifted: boolean;
  readonly configuredSummary: string | null;
  readonly liveSummary: string | null;
}

export function detectBotThreadModelDrift(params: {
  configuredProvider?: string | null;
  configuredModel?: string | null;
  configuredThinkingOptionId?: string | null;
  liveProvider?: string | null;
  liveModel?: string | null;
  liveThinkingOptionId?: string | null;
  catalog?: readonly BotProviderCatalogEntry[];
  defaultLabel?: string;
}): BotThreadModelDrift {
  const configuredSpec = splitBotProviderSpec(params.configuredProvider, params.configuredModel);
  const confProvider = configuredSpec.provider?.trim() || "";
  const confModel = configuredSpec.model?.trim() || "";
  const confThinking = confProvider ? params.configuredThinkingOptionId?.trim() || "" : "";

  const liveSpec = splitBotProviderSpec(params.liveProvider, params.liveModel);
  const liveProvider = liveSpec.provider?.trim() || "";
  const liveModel = liveSpec.model?.trim() || "";
  const liveThinking = params.liveThinkingOptionId?.trim() || "";

  if ((!liveProvider && !liveModel) || !confProvider) {
    return {
      drifted: false,
      configuredSummary: null,
      liveSummary: null,
    };
  }

  const providerDiff = Boolean(liveProvider) && liveProvider !== confProvider;
  const modelDiff = Boolean(confModel) && Boolean(liveModel) && liveModel !== confModel;
  const thinkingDiff =
    !providerDiff &&
    !modelDiff &&
    Boolean(confThinking) &&
    Boolean(liveThinking) &&
    liveThinking !== confThinking;

  if (!providerDiff && !modelDiff && !thinkingDiff) {
    return {
      drifted: false,
      configuredSummary: null,
      liveSummary: null,
    };
  }

  let liveSummary: string;
  if (liveProvider) {
    liveSummary = formatBotModelSummary({
      provider: liveProvider,
      model: liveModel || null,
      thinkingOptionId: liveThinking || null,
      catalog: params.catalog,
      defaultLabel: params.defaultLabel,
    });
  } else {
    let matchedModelOption: BotProviderModelOption | undefined;
    for (const entry of params.catalog ?? []) {
      const found = normalizeProviderModelOptions(entry).find((item) => item.id === liveModel);
      if (found) {
        matchedModelOption = found;
        break;
      }
    }
    const modelLabel = matchedModelOption?.label?.trim() || liveModel;
    const thinkingLabel = liveThinking
      ? matchedModelOption?.thinkingOptions
          ?.find((opt) => opt.id === liveThinking)
          ?.label?.trim() || formatFallbackModelIdentifier(liveThinking)
      : "";
    liveSummary = thinkingLabel ? `${modelLabel} (${thinkingLabel})` : modelLabel;
  }

  return {
    drifted: true,
    configuredSummary: formatBotModelSummary({
      provider: confProvider,
      model: confModel || null,
      thinkingOptionId: confThinking || null,
      catalog: params.catalog,
      defaultLabel: params.defaultLabel,
    }),
    liveSummary,
  };
}
