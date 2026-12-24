import {
  normalizeProviderModelOptions,
  type BotProviderCatalogEntry,
  type BotProviderModelOption,
} from "../shared/bot-model-picker.js";
import type { ResolvedModelPricing } from "../shared/model-pricing.js";
import {
  cloneEmptyTierModels,
  inferProviderFamily,
  resolveCatalogEntryTiers,
  ROUTING_TIERS,
  type RoutingCatalogEntry,
  type RoutingModelCapabilities,
  type RoutingTier,
  type RoutingTierModels,
} from "../shared/model-routing.js";

const LIGHT_MODEL_PATTERN =
  /(?:^|[^a-z0-9])(mini|nano|lite|tiny|small|fast|instant|flash)(?:$|[^a-z0-9])/i;
const HEAVY_MODEL_PATTERN =
  /(?:^|[^a-z0-9])(pro|max|ultra|large|reasoning|thinking)(?:$|[^a-z0-9])/i;

const LONG_CONTEXT_THRESHOLD_TOKENS = 128_000;
const LOW_BLENDED_PRICE_USD = 1.5;
const HIGH_BLENDED_PRICE_USD = 6.0;
const LOW_PERCENTILE_CUTOFF = 0.35;
const HIGH_PERCENTILE_CUTOFF = 0.75;

export interface PricingResolverLike {
  resolve(provider?: string | null, model?: string | null): ResolvedModelPricing | null;
}

export interface DiscoveredPoolModel {
  readonly spec: string;
  readonly provider: string;
  readonly modelId: string;
  readonly label: string;
  readonly available: boolean;
  readonly legacy: boolean;
  readonly isDefault: boolean;
  readonly shownRank: number | null;
  readonly hasThinking: boolean;
  readonly thinkingOptionCount: number;
  readonly defaultThinkingOptionId?: string;
  readonly family: string;
  readonly caps: RoutingModelCapabilities;
  readonly blendedPriceUsd: number | null;
  readonly inputPerMillionUsd: number | null;
  readonly outputPerMillionUsd: number | null;
  readonly contextWindow: number | null;
  readonly pricingSource: "models_dev" | "override" | null;
  readonly recommendedTiers: RoutingTier[];
}

export interface RecommendModelPoolInput {
  readonly snapshotCatalog: readonly BotProviderCatalogEntry[];
  readonly pricingResolver?: PricingResolverLike | null;
  readonly existingCatalog?: Readonly<Record<string, RoutingCatalogEntry>>;
}

export interface RecommendModelPoolResult {
  readonly catalog: Record<string, RoutingCatalogEntry>;
  readonly tierModels: RoutingTierModels;
  readonly discoveredModels: DiscoveredPoolModel[];
}

interface CandidateMeta {
  spec: string;
  provider: string;
  modelId: string;
  label: string;
  legacy: boolean;
  isDefault: boolean;
  shownRank: number;
  hasThinking: boolean;
  thinkingOptionCount: number;
  defaultThinkingOptionId?: string;
  family: string;
  caps: RoutingModelCapabilities;
  blendedPriceUsd: number | null;
  inputPerMillionUsd: number | null;
  outputPerMillionUsd: number | null;
  contextWindow: number | null;
  pricingSource: "models_dev" | "override" | null;
  tiers: RoutingTier[];
  percentile: number | null;
  manualEntry?: RoutingCatalogEntry;
}

function computeBlendedPrice(inputPerMillion: number, outputPerMillion: number): number {
  return (inputPerMillion + 3 * outputPerMillion) / 4;
}

function buildShownRankMap(shownModels?: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  if (!shownModels) {
    return map;
  }
  let rank = 0;
  for (const raw of shownModels) {
    const id = raw.trim();
    if (!id || map.has(id)) continue;
    map.set(id, rank);
    rank += 1;
  }
  return map;
}

function resolveDefaultThinkingOption(modelOption: BotProviderModelOption): string | undefined {
  const explicit = modelOption.defaultThinkingOptionId?.trim();
  if (explicit) {
    return explicit;
  }
  const markedDefault = modelOption.thinkingOptions?.find((opt) => opt.isDefault)?.id?.trim();
  return markedDefault || undefined;
}

function buildSpec(provider: string, modelId: string): string {
  const cleanProvider = provider.trim();
  const cleanModel = modelId.trim();
  if (!cleanModel) {
    return cleanProvider;
  }
  return cleanProvider.includes("/") ? cleanProvider : `${cleanProvider}/${cleanModel}`;
}

function computePercentileRanks(candidates: CandidateMeta[]): void {
  const priced = candidates
    .filter((c) => !c.legacy && c.blendedPriceUsd !== null)
    .map((c) => c.blendedPriceUsd!)
    .sort((a, b) => a - b);

  if (priced.length === 0) {
    return;
  }
  for (const cand of candidates) {
    if (cand.legacy || cand.blendedPriceUsd === null) {
      cand.percentile = null;
      continue;
    }
    if (priced.length === 1) {
      cand.percentile = 0.5;
      continue;
    }
    let lastIdx = 0;
    for (let i = 0; i < priced.length; i += 1) {
      if (priced[i]! <= cand.blendedPriceUsd) {
        lastIdx = i;
      }
    }
    cand.percentile = lastIdx / (priced.length - 1);
  }
}

function assignVendorAgnosticTiers(candidates: CandidateMeta[]): void {
  computePercentileRanks(candidates);

  const pricedActive = candidates.filter(
    (c) => !c.legacy && !c.manualEntry && c.blendedPriceUsd !== null,
  );
  const priceBandBySpec = new Map<string, "low" | "mid" | "high">();
  let hasMidBand = false;

  for (const cand of pricedActive) {
    const price = cand.blendedPriceUsd!;
    const pct = cand.percentile ?? 0.5;
    const highCap =
      cand.hasThinking ||
      (cand.contextWindow !== null && cand.contextWindow >= LONG_CONTEXT_THRESHOLD_TOKENS);
    const matchesLow = price <= LOW_BLENDED_PRICE_USD || pct <= LOW_PERCENTILE_CUTOFF;
    const matchesHigh =
      (price > HIGH_BLENDED_PRICE_USD || pct >= HIGH_PERCENTILE_CUTOFF) && highCap;
    const matchesMid =
      (price > LOW_BLENDED_PRICE_USD && price <= HIGH_BLENDED_PRICE_USD) ||
      (pct > LOW_PERCENTILE_CUTOFF && pct < HIGH_PERCENTILE_CUTOFF);

    if (matchesHigh && !matchesMid && price > HIGH_BLENDED_PRICE_USD) {
      priceBandBySpec.set(cand.spec, "high");
    } else if (matchesLow && price <= LOW_BLENDED_PRICE_USD) {
      priceBandBySpec.set(cand.spec, "low");
    } else if (matchesHigh) {
      priceBandBySpec.set(cand.spec, "high");
    } else if (matchesLow) {
      priceBandBySpec.set(cand.spec, "low");
    } else {
      priceBandBySpec.set(cand.spec, "mid");
      hasMidBand = true;
    }
  }

  for (const cand of candidates) {
    if (cand.manualEntry) {
      cand.tiers = resolveCatalogEntryTiers(cand.manualEntry);
      continue;
    }
    if (cand.legacy) {
      cand.tiers = [];
      continue;
    }

    const tiers = new Set<RoutingTier>();
    if (cand.blendedPriceUsd !== null) {
      const band = priceBandBySpec.get(cand.spec) ?? "mid";
      if (band === "low") {
        tiers.add("fast");
        if (!hasMidBand) {
          tiers.add("standard");
        }
      } else if (band === "mid") {
        tiers.add("standard");
        if (cand.hasThinking) {
          tiers.add("review");
        }
      } else {
        tiers.add("plan");
        tiers.add("review");
        tiers.add("max");
      }
    } else {
      const probe = `${cand.modelId} ${cand.label}`;
      const isHeavy = HEAVY_MODEL_PATTERN.test(probe) || cand.thinkingOptionCount >= 3;
      const isLight = LIGHT_MODEL_PATTERN.test(probe);

      if (isHeavy) {
        tiers.add("standard");
        tiers.add("plan");
        tiers.add("review");
        tiers.add("max");
      } else if (isLight) {
        tiers.add("fast");
      } else {
        tiers.add("standard");
      }
    }

    if (tiers.size === 0) {
      tiers.add("standard");
    }
    cand.tiers = Array.from(tiers);
  }
}

function compareByTierFitness(tier: RoutingTier, a: CandidateMeta, b: CandidateMeta): number {
  const defDiff = Number(b.isDefault) - Number(a.isDefault);
  if (defDiff !== 0) {
    return defDiff;
  }
  if (a.shownRank !== b.shownRank) {
    return a.shownRank - b.shownRank;
  }

  if (tier === "fast") {
    const priceA = a.blendedPriceUsd ?? Number.POSITIVE_INFINITY;
    const priceB = b.blendedPriceUsd ?? Number.POSITIVE_INFINITY;
    if (priceA !== priceB) {
      return priceA - priceB;
    }
  } else if (tier === "plan" || tier === "max" || tier === "review") {
    const thinkDiff = Number(b.hasThinking) - Number(a.hasThinking);
    if (thinkDiff !== 0) {
      return thinkDiff;
    }
    const longCtxDiff = Number(b.caps.longContext === true) - Number(a.caps.longContext === true);
    if (longCtxDiff !== 0) {
      return longCtxDiff;
    }
    const priceA = a.blendedPriceUsd ?? -1;
    const priceB = b.blendedPriceUsd ?? -1;
    if (priceA !== priceB) {
      return priceB - priceA;
    }
  }

  return a.spec.localeCompare(b.spec);
}

/**
 * Generates a vendor-agnostic dynamic model pool and ordered tier queues from a decoded host
 * provider snapshot and optional cached pricing metadata. Never calls `providers.refresh()` or
 * mutates persisted settings, and preserves `source: "manual"` entries from `existingCatalog`.
 */
export function recommendModelPool(input: RecommendModelPoolInput): RecommendModelPoolResult {
  const existingCatalog = input.existingCatalog ?? {};
  const candidates: CandidateMeta[] = [];
  const seenSpecs = new Set<string>();

  for (const provEntry of input.snapshotCatalog) {
    if (!provEntry || !provEntry.available) {
      continue;
    }
    const provider = provEntry.provider.trim();
    if (!provider) {
      continue;
    }

    const shownRankMap = buildShownRankMap(provEntry.shownModels);
    const options = normalizeProviderModelOptions(provEntry);

    if (options.length === 0) {
      const spec = provider;
      if (seenSpecs.has(spec)) continue;
      seenSpecs.add(spec);
      const manualEntry =
        existingCatalog[spec]?.source === "manual" ? existingCatalog[spec] : undefined;
      candidates.push({
        spec,
        provider,
        modelId: "",
        label: provEntry.label?.trim() || provider,
        legacy: false,
        isDefault: true,
        shownRank: Number.MAX_SAFE_INTEGER,
        hasThinking: false,
        thinkingOptionCount: 0,
        family:
          manualEntry?.family?.trim().toLowerCase() || inferProviderFamily(spec, existingCatalog),
        caps: manualEntry ? { ...manualEntry.caps } : { tools: true },
        blendedPriceUsd: null,
        inputPerMillionUsd: null,
        outputPerMillionUsd: null,
        contextWindow: null,
        pricingSource: null,
        tiers: [],
        percentile: null,
        manualEntry,
      });
      continue;
    }

    for (const modelOption of options) {
      if (modelOption.isSelectable === false) {
        continue;
      }
      const modelId = modelOption.id.trim();
      if (!modelId) continue;
      const spec = buildSpec(provider, modelId);
      if (seenSpecs.has(spec)) continue;
      seenSpecs.add(spec);

      const manualEntry =
        existingCatalog[spec]?.source === "manual" ? existingCatalog[spec] : undefined;
      const resolvedPricing = input.pricingResolver?.resolve(provider, modelId) ?? null;
      const priceEntry = resolvedPricing?.entry ?? null;
      const thinkingOptionCount = modelOption.thinkingOptions?.length ?? 0;
      const hasThinking = thinkingOptionCount > 0 || priceEntry?.supportsReasoning === true;
      const contextWindow = priceEntry?.contextWindow ?? null;
      const caps: RoutingModelCapabilities = manualEntry
        ? { ...manualEntry.caps }
        : {
            tools: priceEntry?.supportsTools ?? true,
            ...(priceEntry?.supportsVision !== null && priceEntry?.supportsVision !== undefined
              ? { vision: priceEntry.supportsVision }
              : {}),
            ...(contextWindow !== null
              ? { longContext: contextWindow >= LONG_CONTEXT_THRESHOLD_TOKENS }
              : {}),
          };
      const family =
        manualEntry?.family?.trim().toLowerCase() ||
        priceEntry?.family?.trim().toLowerCase() ||
        priceEntry?.providerId?.trim().toLowerCase() ||
        inferProviderFamily(spec, existingCatalog);
      const blendedPriceUsd =
        priceEntry !== null
          ? computeBlendedPrice(priceEntry.inputPerMillionUsd, priceEntry.outputPerMillionUsd)
          : null;

      candidates.push({
        spec,
        provider,
        modelId,
        label: modelOption.label?.trim() || modelId,
        legacy: Boolean(modelOption.legacy),
        isDefault: Boolean(modelOption.isDefault),
        shownRank: shownRankMap.get(modelId) ?? Number.MAX_SAFE_INTEGER,
        hasThinking,
        thinkingOptionCount,
        defaultThinkingOptionId: resolveDefaultThinkingOption(modelOption),
        family,
        caps,
        blendedPriceUsd,
        inputPerMillionUsd: priceEntry?.inputPerMillionUsd ?? null,
        outputPerMillionUsd: priceEntry?.outputPerMillionUsd ?? null,
        contextWindow,
        pricingSource: resolvedPricing?.source ?? null,
        tiers: [],
        percentile: null,
        manualEntry,
      });
    }
  }

  assignVendorAgnosticTiers(candidates);

  const catalog: Record<string, RoutingCatalogEntry> = {};
  for (const [key, entry] of Object.entries(existingCatalog)) {
    if (entry?.source === "manual") {
      catalog[key] = {
        ...entry,
        caps: { ...entry.caps },
        excludePresets: [...(entry.excludePresets ?? [])],
        ...(entry.tiers ? { tiers: [...entry.tiers] } : {}),
      };
    }
  }

  for (const cand of candidates) {
    if (cand.manualEntry) {
      continue;
    }
    const tiers = cand.tiers;
    catalog[cand.spec] = {
      enabled: !cand.legacy,
      family: cand.family,
      ...(tiers.length > 0 ? { tier: tiers[0] } : {}),
      tiers: [...tiers],
      caps: { ...cand.caps },
      excludePresets: [],
      ...(cand.defaultThinkingOptionId ? { thinkingOptionId: cand.defaultThinkingOptionId } : {}),
      source: "auto",
    };
  }

  const tierBuckets: Record<RoutingTier, CandidateMeta[]> = {
    fast: [],
    standard: [],
    plan: [],
    review: [],
    max: [],
  };

  const activeCandidates = candidates.filter((cand) => {
    const entry = catalog[cand.spec];
    return entry ? entry.enabled !== false : !cand.legacy;
  });

  for (const cand of activeCandidates) {
    for (const tier of cand.tiers) {
      tierBuckets[tier].push(cand);
    }
  }

  for (const tier of ROUTING_TIERS) {
    tierBuckets[tier].sort((a, b) => compareByTierFitness(tier, a, b));
  }

  // Full-tier safety backfill when at least one selectable non-legacy model exists.
  if (activeCandidates.length > 0) {
    const backfillOrder: Readonly<Record<RoutingTier, readonly RoutingTier[]>> = {
      standard: ["plan", "fast", "max", "review"],
      fast: ["standard"],
      plan: ["max", "standard"],
      review: ["plan", "standard"],
      max: ["plan", "standard"],
    };
    const fillFrom = (target: RoutingTier) => {
      if (tierBuckets[target].length > 0) return;
      for (const donor of backfillOrder[target]) {
        if (tierBuckets[donor].length > 0) {
          tierBuckets[target] = [...tierBuckets[donor]].sort((a, b) =>
            compareByTierFitness(target, a, b),
          );
          return;
        }
      }
      tierBuckets[target] = [...activeCandidates].sort((a, b) =>
        compareByTierFitness(target, a, b),
      );
    };

    // Backfill standard first so neighboring tiers can reliably inherit from it.
    fillFrom("standard");
    fillFrom("fast");
    fillFrom("max");
    fillFrom("plan");
    fillFrom("review");
  }

  // Prioritize cross-family candidates in `review` when multiple families exist.
  const standardPrimary = tierBuckets.standard[0];
  if (standardPrimary && standardPrimary.family && standardPrimary.family !== "unknown") {
    const primaryFamily = standardPrimary.family;
    const diffFamily = tierBuckets.review.filter((c) => c.family !== primaryFamily);
    if (diffFamily.length > 0) {
      const sameFamily = tierBuckets.review.filter((c) => c.family === primaryFamily);
      tierBuckets.review = [...diffFamily, ...sameFamily];
    }
  }

  const tierModels = cloneEmptyTierModels();
  for (const tier of ROUTING_TIERS) {
    tierModels[tier] = tierBuckets[tier].map((c) => c.spec);
  }

  const discoveredModels: DiscoveredPoolModel[] = candidates.map((cand) => ({
    spec: cand.spec,
    provider: cand.provider,
    modelId: cand.modelId,
    label: cand.label,
    available: true,
    legacy: cand.legacy,
    isDefault: cand.isDefault,
    shownRank: cand.shownRank === Number.MAX_SAFE_INTEGER ? null : cand.shownRank,
    hasThinking: cand.hasThinking,
    thinkingOptionCount: cand.thinkingOptionCount,
    ...(cand.defaultThinkingOptionId
      ? { defaultThinkingOptionId: cand.defaultThinkingOptionId }
      : {}),
    family: cand.family,
    caps: { ...cand.caps },
    blendedPriceUsd: cand.blendedPriceUsd,
    inputPerMillionUsd: cand.inputPerMillionUsd,
    outputPerMillionUsd: cand.outputPerMillionUsd,
    contextWindow: cand.contextWindow,
    pricingSource: cand.pricingSource,
    recommendedTiers: [...cand.tiers],
  }));

  return {
    catalog,
    tierModels,
    discoveredModels,
  };
}
