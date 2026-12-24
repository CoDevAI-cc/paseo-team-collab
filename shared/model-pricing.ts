import { z } from "zod";

export const DEFAULT_MODELS_DEV_ENDPOINT_URL = "https://models.dev/api.json";

export const ModelPriceOverrideSchema = z.object({
  pattern: z.string().trim().min(1).max(128),
  inputPerMillionUsd: z.number().min(0).max(10000),
  outputPerMillionUsd: z.number().min(0).max(10000),
  cacheReadPerMillionUsd: z.number().min(0).max(10000).optional(),
  cacheWritePerMillionUsd: z.number().min(0).max(10000).optional(),
});

export type ModelPriceOverride = z.infer<typeof ModelPriceOverrideSchema>;

export const ModelPriceEntrySchema = z.object({
  providerId: z.string().min(1),
  providerName: z.string(),
  modelId: z.string().min(1),
  name: z.string(),
  inputPerMillionUsd: z.number().min(0),
  outputPerMillionUsd: z.number().min(0),
  cacheReadPerMillionUsd: z.number().min(0).nullable(),
  cacheWritePerMillionUsd: z.number().min(0).nullable(),
  reasoningPerMillionUsd: z.number().min(0).nullable(),
  contextWindow: z.number().int().min(0).nullable(),
  maxOutput: z.number().int().min(0).nullable(),
  supportsTools: z.boolean().nullable().optional().catch(null),
  supportsVision: z.boolean().nullable().optional().catch(null),
  supportsReasoning: z.boolean().nullable().optional().catch(null),
  family: z.string().nullable().optional().catch(null),
});

export type ModelPriceEntry = z.infer<typeof ModelPriceEntrySchema>;

export const CostSourceSchema = z.enum(["reported", "models_dev", "override", "none"]);
export type CostSource = z.infer<typeof CostSourceSchema>;

export interface ResolvedModelPricing {
  readonly entry: ModelPriceEntry;
  readonly source: "override" | "models_dev";
  readonly matchKind: "override" | "exact_provider_model" | "exact_model" | "normalized_model";
}

const PROVIDER_ALIAS_MAP: Readonly<Record<string, readonly string[]>> = {
  "claude-code": ["anthropic"],
  claude: ["anthropic"],
  anthropic: ["anthropic"],
  codex: ["openai"],
  openai: ["openai"],
  antigravity: ["google", "google-vertex", "anthropic", "openai"],
  gemini: ["google", "google-vertex"],
  google: ["google", "google-vertex"],
  cursor: ["anthropic", "openai", "google"],
  opencode: [],
  pi: [],
};

export function expandProviderAliases(provider: string | null | undefined): string[] {
  const raw = provider?.trim().toLowerCase() ?? "";
  if (!raw) return [];
  const base = raw.split("/")[0]?.trim() ?? raw;
  const aliases = PROVIDER_ALIAS_MAP[base];
  if (aliases && aliases.length > 0) {
    return Array.from(new Set([base, ...aliases]));
  }
  return [base];
}

export function normalizeModelIdentifier(rawModel: string): string {
  let s = rawModel.trim().toLowerCase();
  if (!s) return "";
  // Strip provider prefix if passed as "provider/model"
  const slashIdx = s.indexOf("/");
  if (slashIdx > 0 && slashIdx < s.length - 1) {
    s = s.slice(slashIdx + 1);
  }
  // Strip @thinking / :variant suffixes
  s = s.replace(/[@:][a-z0-9._-]+$/i, "");
  // Strip Antigravity tier suffixes like -tiered-xhigh
  s = s.replace(/-tiered-(?:low|medium|high|xhigh)$/i, "");
  // Strip trailing -YYYYMMDD or -YYYY-MM-DD date stamps
  s = s.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|latest)$/i, "");
  return s.trim();
}

function matchesOverridePattern(
  patternRaw: string,
  providerRaw: string,
  modelRaw: string,
): boolean {
  const pattern = patternRaw.trim().toLowerCase();
  if (!pattern) return false;
  const model = modelRaw.trim().toLowerCase();
  const provider = providerRaw.trim().toLowerCase();
  const combined = provider ? `${provider}/${model}` : model;
  const normalizedModel = normalizeModelIdentifier(model);

  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return (
      combined.startsWith(prefix) || model.startsWith(prefix) || normalizedModel.startsWith(prefix)
    );
  }
  return combined === pattern || model === pattern || normalizedModel === pattern;
}

const CANONICAL_NATIVE_PROVIDERS = new Set(["openai", "anthropic", "google", "google-vertex"]);

const INCLUSIVE_CACHED_INPUT_PROVIDERS = new Set(["openai", "codex"]);

function isInclusiveCachedInputProvider(provider: string | null | undefined): boolean {
  const base = provider?.trim().toLowerCase().split("/")[0]?.trim() ?? "";
  return INCLUSIVE_CACHED_INPUT_PROVIDERS.has(base);
}

export function resolveModelPricing(params: {
  provider?: string | null;
  model?: string | null;
  overrides?: readonly ModelPriceOverride[];
  catalog: readonly ModelPriceEntry[];
}): ResolvedModelPricing | null {
  const rawModel = params.model?.trim() ?? "";
  if (!rawModel || rawModel.toLowerCase() === "unknown") {
    return null;
  }

  const rawProvider = params.provider?.trim() ?? "";
  // Support "provider/model" passed directly in model field
  const slashIdx = rawModel.indexOf("/");
  const inferredProvider =
    slashIdx > 0 && slashIdx < rawModel.length - 1 ? rawModel.slice(0, slashIdx) : rawProvider;
  const bareModel =
    slashIdx > 0 && slashIdx < rawModel.length - 1 ? rawModel.slice(slashIdx + 1) : rawModel;

  // 1. User-defined price overrides take highest precedence
  if (params.overrides && params.overrides.length > 0) {
    for (const ov of params.overrides) {
      if (matchesOverridePattern(ov.pattern, inferredProvider, bareModel)) {
        return {
          source: "override",
          matchKind: "override",
          entry: {
            providerId: inferredProvider || "custom",
            providerName: "Custom Override",
            modelId: bareModel,
            name: bareModel,
            inputPerMillionUsd: ov.inputPerMillionUsd,
            outputPerMillionUsd: ov.outputPerMillionUsd,
            cacheReadPerMillionUsd: ov.cacheReadPerMillionUsd ?? null,
            cacheWritePerMillionUsd: ov.cacheWritePerMillionUsd ?? null,
            reasoningPerMillionUsd: null,
            contextWindow: null,
            maxOutput: null,
          },
        };
      }
    }
  }

  if (params.catalog.length === 0) {
    return null;
  }

  const targetLower = bareModel.toLowerCase();
  const targetNorm = normalizeModelIdentifier(bareModel);
  const providerCandidates = expandProviderAliases(inferredProvider);

  // 2. Exact match within aliased providers (in declared priority order)
  for (const cand of providerCandidates) {
    for (const entry of params.catalog) {
      if (entry.providerId.toLowerCase() === cand && entry.modelId.toLowerCase() === targetLower) {
        return {
          entry,
          source: "models_dev",
          matchKind: "exact_provider_model",
        };
      }
    }
  }

  // 3. Exact modelId match across all providers (prefer canonical native providers first)
  let fallbackExact: ModelPriceEntry | null = null;
  for (const entry of params.catalog) {
    if (entry.modelId.toLowerCase() === targetLower) {
      if (CANONICAL_NATIVE_PROVIDERS.has(entry.providerId.toLowerCase())) {
        return {
          entry,
          source: "models_dev",
          matchKind: "exact_model",
        };
      }
      if (!fallbackExact) {
        fallbackExact = entry;
      }
    }
  }
  if (fallbackExact) {
    return {
      entry: fallbackExact,
      source: "models_dev",
      matchKind: "exact_model",
    };
  }

  // 4. Normalized match (prefer aliased providers in order, then canonical native, then any)
  if (targetNorm) {
    for (const cand of providerCandidates) {
      for (const entry of params.catalog) {
        if (
          entry.providerId.toLowerCase() === cand &&
          normalizeModelIdentifier(entry.modelId) === targetNorm
        ) {
          return {
            entry,
            source: "models_dev",
            matchKind: "normalized_model",
          };
        }
      }
    }
    let fallbackNorm: ModelPriceEntry | null = null;
    for (const entry of params.catalog) {
      if (normalizeModelIdentifier(entry.modelId) === targetNorm) {
        if (CANONICAL_NATIVE_PROVIDERS.has(entry.providerId.toLowerCase())) {
          return {
            entry,
            source: "models_dev",
            matchKind: "normalized_model",
          };
        }
        if (!fallbackNorm) {
          fallbackNorm = entry;
        }
      }
    }
    if (fallbackNorm) {
      return {
        entry: fallbackNorm,
        source: "models_dev",
        matchKind: "normalized_model",
      };
    }
  }

  return null;
}

export function calculateTurnCostUsd(
  tokens: {
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly outputTokens: number;
    readonly provider?: string | null;
  },
  pricing: Pick<
    ModelPriceEntry,
    "inputPerMillionUsd" | "outputPerMillionUsd" | "cacheReadPerMillionUsd"
  >,
): number {
  const input = Math.max(0, Number.isFinite(tokens.inputTokens) ? tokens.inputTokens : 0);
  const cached = Math.max(
    0,
    Number.isFinite(tokens.cachedInputTokens) ? tokens.cachedInputTokens : 0,
  );
  const output = Math.max(0, Number.isFinite(tokens.outputTokens) ? tokens.outputTokens : 0);

  // OpenAI/Codex report inputTokens inclusive of cached tokens; Anthropic/Google report them separately.
  const uncachedInput =
    pricing.cacheReadPerMillionUsd !== null && isInclusiveCachedInputProvider(tokens.provider)
      ? Math.max(0, input - Math.min(input, cached))
      : input;
  const cachedRate = pricing.cacheReadPerMillionUsd ?? 0;

  const usd =
    (uncachedInput * pricing.inputPerMillionUsd +
      cached * cachedRate +
      output * pricing.outputPerMillionUsd) /
    1_000_000;

  return Math.round(Math.max(0, usd) * 1e8) / 1e8;
}

export function searchModelPricingCatalog(
  catalog: readonly ModelPriceEntry[],
  query: string,
  limit = 40,
): ModelPriceEntry[] {
  const q = query.trim().toLowerCase();
  const cappedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
  if (!q) {
    return catalog.slice(0, cappedLimit);
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ entry: ModelPriceEntry; score: number }> = [];

  for (const entry of catalog) {
    const haystack =
      `${entry.providerId} ${entry.providerName} ${entry.modelId} ${entry.name}`.toLowerCase();
    if (!tokens.every((tok) => haystack.includes(tok))) {
      continue;
    }
    let score = 0;
    const modelLower = entry.modelId.toLowerCase();
    if (modelLower === q) score += 100;
    else if (modelLower.startsWith(q)) score += 50;
    else if (entry.providerId.toLowerCase() === q) score += 30;
    scored.push({ entry, score });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.entry.providerId.localeCompare(b.entry.providerId) ||
      a.entry.modelId.localeCompare(b.entry.modelId),
  );
  return scored.slice(0, cappedLimit).map((item) => item.entry);
}
