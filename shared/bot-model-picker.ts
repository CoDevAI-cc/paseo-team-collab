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

export interface RawHostProviderThinkingOption {
  readonly id?: string | null;
  readonly label?: string | null;
  readonly description?: string | null;
  readonly isDefault?: boolean | null;
}

export interface RawHostProviderThinkingSet {
  readonly options?: readonly RawHostProviderThinkingOption[] | null;
  readonly defaultOptionId?: string | null;
}

export interface RawHostProviderModel {
  readonly id?: string | null;
  readonly label?: string | null;
  readonly description?: string | null;
  readonly isDefault?: boolean | null;
  readonly isSelectable?: boolean | null;
  readonly legacy?: boolean | null;
  readonly defaultThinkingOptionId?: string | null;
  readonly thinkingSet?: number | null;
  readonly thinkingOptions?: readonly RawHostProviderThinkingOption[] | null;
}

export interface RawHostProviderMode {
  readonly id?: string | null;
  readonly label?: string | null;
  readonly isUnattended?: boolean | null;
  readonly isReadonly?: boolean | null;
}

export interface ProviderModeCapability {
  readonly id: string;
  readonly isUnattended?: boolean;
  readonly isReadonly?: boolean;
}

export interface ProviderModeCapabilities {
  readonly modes: readonly ProviderModeCapability[] | null;
  readonly defaultModeId: string | null;
}

export interface RawHostProviderSnapshotEntry {
  readonly id?: string | null;
  readonly provider?: string | null;
  readonly label?: string | null;
  readonly description?: string | null;
  readonly error?: string | null;
  readonly enabled?: boolean | null;
  readonly status?: string | null;
  readonly shownModels?: readonly string[] | null;
  readonly models?: readonly RawHostProviderModel[] | null;
  readonly modes?: unknown;
  readonly availableModes?: unknown;
  readonly defaultModeId?: string | null;
  readonly defaultMode?: string | null;
}

/**
 * Extracts normalized mode capabilities from a raw host provider snapshot entry.
 * Preserves `modes: []` (providers with no dynamic modes such as `pi`) distinctly from `modes: null`.
 */
export function extractProviderModeCapabilities(
  entry: RawHostProviderSnapshotEntry | null | undefined,
): ProviderModeCapabilities {
  if (!entry || typeof entry !== "object") {
    return { modes: null, defaultModeId: null };
  }
  let rawDefault: string | null = null;
  if (typeof entry.defaultModeId === "string" && entry.defaultModeId.trim()) {
    rawDefault = entry.defaultModeId.trim();
  } else if (typeof entry.defaultMode === "string" && entry.defaultMode.trim()) {
    rawDefault = entry.defaultMode.trim();
  }
  let rawList: unknown[] | null = null;
  if (Array.isArray(entry.availableModes)) {
    rawList = entry.availableModes;
  } else if (Array.isArray(entry.modes)) {
    rawList = entry.modes;
  }
  if (!rawList) {
    return { modes: null, defaultModeId: rawDefault };
  }
  const modes: ProviderModeCapability[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (typeof item === "string") {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      modes.push({ id });
    } else if (item && typeof item === "object") {
      const rec = item as RawHostProviderMode;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      modes.push({
        id,
        ...(typeof rec.isUnattended === "boolean" ? { isUnattended: rec.isUnattended } : {}),
        ...(typeof rec.isReadonly === "boolean" ? { isReadonly: rec.isReadonly } : {}),
      });
    }
  }
  return { modes, defaultModeId: rawDefault };
}

export interface RawHostProviderSnapshot {
  readonly entries?: readonly RawHostProviderSnapshotEntry[] | null;
  readonly compactSnapshot?: {
    readonly entries?: readonly RawHostProviderSnapshotEntry[] | null;
    readonly thinkingSets?: readonly RawHostProviderThinkingSet[] | null;
  } | null;
}

export interface RawHostAvailableProviderEntry {
  readonly provider?: string | null;
  readonly id?: string | null;
  readonly available?: boolean | null;
  readonly error?: string | null;
}

export interface ProviderCatalogClientApi {
  readonly snapshot?: () => Promise<RawHostProviderSnapshot | null | undefined>;
  readonly refresh?: () => Promise<unknown>;
  readonly waitForReady?: (options?: {
    timeoutMs?: number;
  }) => Promise<RawHostProviderSnapshot | null | undefined>;
  readonly listAvailable?: () => Promise<
    | {
        readonly providers?: readonly RawHostAvailableProviderEntry[] | null;
      }
    | null
    | undefined
  >;
}

function expandCompactModel(
  model: RawHostProviderModel,
  thinkingSets: readonly RawHostProviderThinkingSet[],
): RawHostProviderModel {
  if (
    (!model.thinkingOptions || model.thinkingOptions.length === 0) &&
    typeof model.thinkingSet === "number" &&
    model.thinkingSet >= 0 &&
    model.thinkingSet < thinkingSets.length
  ) {
    const set = thinkingSets[model.thinkingSet];
    if (set) {
      return {
        ...model,
        thinkingOptions: set.options ?? undefined,
        defaultThinkingOptionId: model.defaultThinkingOptionId ?? set.defaultOptionId ?? undefined,
      };
    }
  }
  return model;
}

/**
 * Extracts normalized provider entries from either expanded `snapshot.entries`
 * or Paseo wire-format `snapshot.compactSnapshot`.
 */
export function extractProviderSnapshotEntries(
  snapshot: RawHostProviderSnapshot | null | undefined,
): RawHostProviderSnapshotEntry[] {
  let rawEntries: readonly RawHostProviderSnapshotEntry[] = [];
  if (snapshot?.entries && snapshot.entries.length > 0) {
    rawEntries = snapshot.entries;
  } else if (snapshot?.compactSnapshot?.entries && snapshot.compactSnapshot.entries.length > 0) {
    rawEntries = snapshot.compactSnapshot.entries;
  }
  if (rawEntries.length === 0) {
    return [];
  }
  const thinkingSets = snapshot?.compactSnapshot?.thinkingSets ?? [];
  const out: RawHostProviderSnapshotEntry[] = [];
  for (const entry of rawEntries) {
    const provider = entry?.provider?.trim() || entry?.id?.trim() || "";
    if (!provider) continue;
    const expandedModels =
      thinkingSets.length > 0 && entry.models
        ? entry.models.map((m) => (m ? expandCompactModel(m, thinkingSets) : m))
        : entry.models;
    out.push({
      ...entry,
      provider,
      ...(expandedModels !== undefined ? { models: expandedModels } : {}),
    });
  }
  return out;
}

/** Maps raw host model entries (with optional compact `thinkingSets`) to UI options. */
export function mapRawProviderModels(
  models: readonly RawHostProviderModel[] | null | undefined,
  thinkingSets?: readonly RawHostProviderThinkingSet[] | null,
): BotProviderModelOption[] {
  const out: BotProviderModelOption[] = [];
  const sets = thinkingSets ?? [];
  for (const item of models ?? []) {
    if (!item) continue;
    const raw = sets.length > 0 ? expandCompactModel(item, sets) : item;
    const id = raw.id?.trim() ?? "";
    if (!id || raw.isSelectable === false) continue;
    const thinking = (raw.thinkingOptions ?? [])
      .filter((opt) => Boolean(opt?.id?.trim()))
      .map((opt) => ({
        id: opt.id!.trim(),
        label: opt.label?.trim() || opt.id!.trim(),
        ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
        ...(opt.isDefault ? { isDefault: true } : {}),
      }));
    out.push({
      id,
      label: raw.label?.trim() || id,
      ...(raw.description?.trim() ? { description: raw.description.trim() } : {}),
      ...(raw.isDefault ? { isDefault: true } : {}),
      ...(raw.legacy ? { legacy: true } : {}),
      ...(thinking.length > 0 ? { thinkingOptions: thinking } : {}),
      ...(raw.defaultThinkingOptionId?.trim()
        ? { defaultThinkingOptionId: raw.defaultThinkingOptionId.trim() }
        : {}),
    });
  }
  return out;
}

/** Maps a Paseo `providers.snapshot()` response (wire or expanded) into Bot picker entries. */
export function mapProviderSnapshotToCatalog(
  snapshot: RawHostProviderSnapshot | null | undefined,
): BotProviderCatalogEntry[] {
  const entries = extractProviderSnapshotEntries(snapshot);
  const out: BotProviderCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const provider = entry.provider?.trim() || entry.id?.trim() || "";
    if (!provider || seen.has(provider)) continue;
    seen.add(provider);
    const shownModels = (entry.shownModels ?? [])
      .map((id) => (typeof id === "string" ? id.trim() : ""))
      .filter(Boolean);
    const available = entry.enabled !== false && entry.status !== "unavailable";
    const modelOptions = normalizeProviderModelOptions({
      provider,
      models: [],
      available,
      shownModels,
      modelOptions: mapRawProviderModels(entry.models),
    });
    out.push({
      provider,
      ...(entry.label?.trim() ? { label: entry.label.trim() } : {}),
      ...(entry.description?.trim() ? { description: entry.description.trim() } : {}),
      ...(entry.error?.trim() ? { error: entry.error.trim() } : {}),
      available,
      ...(shownModels.length > 0 ? { shownModels } : {}),
      modelOptions,
      models: modelOptions.map((m) => m.id),
    });
  }
  return out;
}

/** Maps `providers.listAvailable()` fallback rows into catalog entries without model lists. */
export function mapAvailableProvidersToCatalog(
  entries: readonly RawHostAvailableProviderEntry[] | null | undefined,
): BotProviderCatalogEntry[] {
  const out: BotProviderCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries ?? []) {
    const provider = entry?.provider?.trim() || entry?.id?.trim() || "";
    if (!provider || seen.has(provider)) continue;
    seen.add(provider);
    out.push({
      provider,
      available: Boolean(entry.available),
      ...(entry.error?.trim() ? { error: entry.error.trim() } : {}),
      modelOptions: [],
      models: [],
    });
  }
  return out;
}

async function withTimeoutResult<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ readonly timedOut: boolean; readonly value: T | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise).then(
        (value) => ({ timedOut: false, value }),
        () => ({ timedOut: false, value: null }),
      ),
      new Promise<{ readonly timedOut: boolean; readonly value: T | null }>((resolve) => {
        timer = setTimeout(
          () => {
            resolve({ timedOut: true, value: null });
          },
          Math.max(1, timeoutMs),
        );
        const maybeTimer = timer as unknown as { unref?: () => void };
        if (typeof maybeTimer?.unref === "function") {
          maybeTimer.unref();
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Reads and optionally refreshes a Paseo host's provider catalog with bounded timeouts
 * across `refresh`, `snapshot` (including wire `compactSnapshot`), `waitForReady`, and `listAvailable`.
 */
export async function readProviderCatalogFromApi(
  providersApi: ProviderCatalogClientApi | null | undefined,
  options?: {
    readonly refresh?: boolean;
    readonly refreshTimeoutMs?: number;
    readonly snapshotTimeoutMs?: number;
    readonly waitForReadyTimeoutMs?: number;
    readonly listAvailableTimeoutMs?: number;
    readonly onWarning?: (message: string) => void;
  },
): Promise<BotProviderCatalogEntry[]> {
  if (!providersApi) {
    return [];
  }
  const refreshTimeoutMs = options?.refreshTimeoutMs ?? 5_000;
  const snapshotTimeoutMs = options?.snapshotTimeoutMs ?? 6_000;
  const waitForReadyTimeoutMs = options?.waitForReadyTimeoutMs ?? 3_500;
  const listAvailableTimeoutMs = options?.listAvailableTimeoutMs ?? 5_000;

  if (options?.refresh && typeof providersApi.refresh === "function") {
    const refreshRes = await withTimeoutResult(
      Promise.resolve(providersApi.refresh()),
      refreshTimeoutMs,
    );
    if (refreshRes.timedOut) {
      options?.onWarning?.(
        `providers.refresh() timed out after ${refreshTimeoutMs}ms; reading latest snapshot`,
      );
    }
  }

  const snapRes =
    typeof providersApi.snapshot === "function"
      ? await withTimeoutResult(Promise.resolve(providersApi.snapshot()), snapshotTimeoutMs)
      : { timedOut: false, value: null };
  if (snapRes.timedOut) {
    options?.onWarning?.(`providers.snapshot() timed out after ${snapshotTimeoutMs}ms`);
  }
  const snap = snapRes.value;

  const rawEntries = extractProviderSnapshotEntries(snap);
  let catalog = mapProviderSnapshotToCatalog(snap);

  if (
    options?.refresh &&
    (catalog.length === 0 || rawEntries.some((entry) => entry.status === "loading")) &&
    typeof providersApi.waitForReady === "function"
  ) {
    const readyRes = await withTimeoutResult(
      Promise.resolve(
        providersApi.waitForReady({ timeoutMs: Math.max(500, waitForReadyTimeoutMs - 500) }),
      ),
      waitForReadyTimeoutMs,
    );
    if (readyRes.timedOut) {
      options?.onWarning?.(`providers.waitForReady() timed out after ${waitForReadyTimeoutMs}ms`);
    }
    const readyCatalog = mapProviderSnapshotToCatalog(readyRes.value);
    if (readyCatalog.length > 0) {
      catalog = readyCatalog;
    }
  }

  if (catalog.length === 0 && typeof providersApi.listAvailable === "function") {
    const availRes = await withTimeoutResult(
      Promise.resolve(providersApi.listAvailable()),
      listAvailableTimeoutMs,
    );
    const availCatalog = mapAvailableProvidersToCatalog(availRes.value?.providers);
    if (availCatalog.length > 0) {
      options?.onWarning?.(
        "providers.snapshot() returned empty catalog; fell back to providers.listAvailable()",
      );
      catalog = availCatalog;
    }
  }

  return catalog;
}

export interface ProviderModeCapabilitiesReader {
  get(
    paseo:
      | { readonly providers?: { readonly snapshot?: () => Promise<unknown> } }
      | null
      | undefined,
    providerSpec: string | null | undefined,
  ): Promise<ProviderModeCapabilities | null>;
  clear(): void;
}

/**
 * Shared 30s-TTL, 2000ms-timeout reader for provider mode capabilities (decoded via
 * `extractProviderSnapshotEntries`, never caching failed/timed-out snapshots).
 */
export function createProviderModeCapabilitiesReader(options?: {
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
}): ProviderModeCapabilitiesReader {
  const ttlMs = options?.ttlMs ?? 30_000;
  const timeoutMs = options?.timeoutMs ?? 2_000;
  let cache: {
    paseo: unknown;
    fetchedAtMs: number;
    byProvider: Map<string, ProviderModeCapabilities>;
  } | null = null;

  return {
    async get(paseo, providerSpec) {
      const cleanSpec = providerSpec?.trim() || "";
      const providersObj = paseo?.providers;
      const snapshotFn = providersObj?.snapshot;
      if (!cleanSpec || !providersObj || typeof snapshotFn !== "function") {
        return null;
      }
      const targetProvider = splitBotProviderSpec(cleanSpec).provider;
      if (!targetProvider) {
        return null;
      }
      const nowMs = Date.now();
      if (cache && cache.paseo === paseo && nowMs - cache.fetchedAtMs < ttlMs) {
        return cache.byProvider.get(targetProvider) ?? null;
      }
      const snapRes = await withTimeoutResult(
        Promise.resolve().then(() => snapshotFn.call(providersObj)),
        timeoutMs,
      );
      if (snapRes.timedOut || !snapRes.value) {
        return null;
      }
      const entries = extractProviderSnapshotEntries(snapRes.value as RawHostProviderSnapshot);
      const byProvider = new Map<string, ProviderModeCapabilities>();
      for (const entry of entries) {
        const providerId = entry.provider?.trim() || entry.id?.trim() || "";
        if (!providerId) continue;
        byProvider.set(providerId, extractProviderModeCapabilities(entry));
      }
      cache = { paseo, fetchedAtMs: Date.now(), byProvider };
      return byProvider.get(targetProvider) ?? null;
    },
    clear() {
      cache = null;
    },
  };
}
