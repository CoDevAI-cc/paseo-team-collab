import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  calculateTurnCostUsd,
  DEFAULT_MODELS_DEV_ENDPOINT_URL,
  ModelPriceEntrySchema,
  resolveModelPricing,
  searchModelPricingCatalog,
  type CostSource,
  type ModelPriceEntry,
  type ModelPriceOverride,
  type ResolvedModelPricing,
} from "../shared/model-pricing.js";

const CACHE_FILENAME = "models-dev-cache.json";
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

interface PersistedModelsDevCache {
  readonly version: 1;
  readonly endpointUrl: string;
  readonly fetchedAt: string;
  readonly entries: ModelPriceEntry[];
}

export interface ModelsDevPricingServiceOptions {
  readonly dataDir: string;
  readonly getEnabled: () => boolean;
  readonly getEndpointUrl: () => string;
  readonly getOverrides: () => readonly ModelPriceOverride[];
  readonly ttlMs?: number;
  readonly fetchFn?: typeof fetch;
}

export interface TurnCostEstimateResult {
  readonly costUsd: number;
  readonly costSource: Extract<CostSource, "models_dev" | "override">;
  readonly matchedModel: string;
}

function toFiniteNonNeg(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : null;
}

function toFiniteNonNegInt(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : null;
}

export function parseModelsDevApiPayload(raw: unknown): ModelPriceEntry[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid models.dev payload: expected provider object");
  }

  const entries: ModelPriceEntry[] = [];
  for (const [providerKey, providerVal] of Object.entries(raw as Record<string, unknown>)) {
    if (!providerVal || typeof providerVal !== "object" || Array.isArray(providerVal)) {
      continue;
    }
    const provObj = providerVal as Record<string, unknown>;
    const providerId =
      typeof provObj.id === "string" && provObj.id.trim() ? provObj.id.trim() : providerKey;
    const providerName =
      typeof provObj.name === "string" && provObj.name.trim() ? provObj.name.trim() : providerId;
    const modelsRaw = provObj.models;
    if (!modelsRaw || typeof modelsRaw !== "object" || Array.isArray(modelsRaw)) {
      continue;
    }

    for (const [modelKey, modelVal] of Object.entries(modelsRaw as Record<string, unknown>)) {
      if (!modelVal || typeof modelVal !== "object" || Array.isArray(modelVal)) {
        continue;
      }
      const modObj = modelVal as Record<string, unknown>;
      const modelId =
        typeof modObj.id === "string" && modObj.id.trim() ? modObj.id.trim() : modelKey;
      const name =
        typeof modObj.name === "string" && modObj.name.trim() ? modObj.name.trim() : modelId;

      const costObj =
        modObj.cost && typeof modObj.cost === "object" && !Array.isArray(modObj.cost)
          ? (modObj.cost as Record<string, unknown>)
          : null;
      if (!costObj) {
        continue;
      }

      const inputRate = toFiniteNonNeg(costObj.input);
      const outputRate = toFiniteNonNeg(costObj.output);
      if (inputRate === null || outputRate === null) {
        continue;
      }

      const limitObj =
        modObj.limit && typeof modObj.limit === "object" && !Array.isArray(modObj.limit)
          ? (modObj.limit as Record<string, unknown>)
          : null;
      const modalitiesObj =
        modObj.modalities &&
        typeof modObj.modalities === "object" &&
        !Array.isArray(modObj.modalities)
          ? (modObj.modalities as Record<string, unknown>)
          : null;
      const inputModalities = Array.isArray(modalitiesObj?.input)
        ? modalitiesObj.input.filter((m): m is string => typeof m === "string")
        : null;
      const supportsTools = typeof modObj.tool_call === "boolean" ? modObj.tool_call : null;
      let supportsVision: boolean | null = null;
      if (modObj.attachment === true || inputModalities?.some((m) => m.toLowerCase() === "image")) {
        supportsVision = true;
      } else if (inputModalities && inputModalities.length > 0 && modObj.attachment !== true) {
        supportsVision = false;
      } else if (modObj.attachment === false) {
        supportsVision = false;
      }
      const reasoningRate = toFiniteNonNeg(costObj.reasoning);
      let supportsReasoning: boolean | null = null;
      if (modObj.reasoning === true || reasoningRate !== null) {
        supportsReasoning = true;
      } else if (modObj.reasoning === false) {
        supportsReasoning = false;
      }
      const family =
        typeof modObj.family === "string" && modObj.family.trim()
          ? modObj.family.trim()
          : providerId;

      entries.push({
        providerId,
        providerName,
        modelId,
        name,
        inputPerMillionUsd: inputRate,
        outputPerMillionUsd: outputRate,
        cacheReadPerMillionUsd: toFiniteNonNeg(costObj.cache_read),
        cacheWritePerMillionUsd: toFiniteNonNeg(costObj.cache_write),
        reasoningPerMillionUsd: reasoningRate,
        contextWindow: limitObj ? toFiniteNonNegInt(limitObj.context) : null,
        maxOutput: limitObj ? toFiniteNonNegInt(limitObj.output) : null,
        supportsTools,
        supportsVision,
        supportsReasoning,
        family,
      });
    }
  }

  entries.sort(
    (a, b) => a.providerId.localeCompare(b.providerId) || a.modelId.localeCompare(b.modelId),
  );
  return entries;
}

function validateEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim() || DEFAULT_MODELS_DEV_ENDPOINT_URL;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported models.dev endpoint protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export class ModelsDevPricingService {
  private readonly cachePath: string;
  private readonly getEnabled: () => boolean;
  private readonly getEndpointUrl: () => string;
  private readonly getOverrides: () => readonly ModelPriceOverride[];
  private readonly ttlMs: number;
  private readonly fetchFn: typeof fetch;

  private entries: ModelPriceEntry[] = [];
  private cachedEndpointUrl: string | null = null;
  private fetchedAtMs: number | null = null;
  private lastFetchedAtIso: string | null = null;
  private lastError: string | null = null;
  private inflightRefresh: Promise<{
    ok: boolean;
    totalModels: number;
    lastFetchedAt: string | null;
    error: string | null;
  }> | null = null;

  constructor(options: ModelsDevPricingServiceOptions) {
    this.cachePath = path.join(options.dataDir, CACHE_FILENAME);
    this.getEnabled = options.getEnabled;
    this.getEndpointUrl = options.getEndpointUrl;
    this.getOverrides = options.getOverrides;
    this.ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.fetchFn = options.fetchFn ?? fetch;
    this.loadCacheFromDisk();
  }

  private loadCacheFromDisk(): void {
    try {
      if (!existsSync(this.cachePath)) return;
      const raw = readFileSync(this.cachePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedModelsDevCache>;
      if (parsed.version === 1 && Array.isArray(parsed.entries)) {
        const validEntries: ModelPriceEntry[] = [];
        for (const item of parsed.entries) {
          const checked = ModelPriceEntrySchema.safeParse(item);
          if (checked.success) {
            validEntries.push(checked.data);
          }
        }
        this.entries = validEntries;
        this.cachedEndpointUrl = typeof parsed.endpointUrl === "string" ? parsed.endpointUrl : null;
        this.lastFetchedAtIso = typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : null;
        const ms = this.lastFetchedAtIso ? Date.parse(this.lastFetchedAtIso) : Number.NaN;
        this.fetchedAtMs = Number.isFinite(ms) ? ms : null;
      }
    } catch {
      // Ignore corrupt cache file; next refresh will overwrite
    }
  }

  private saveCacheToDisk(
    endpointUrl: string,
    fetchedAt: string,
    entries: ModelPriceEntry[],
  ): void {
    try {
      mkdirSync(path.dirname(this.cachePath), { recursive: true, mode: 0o700 });
      const payload: PersistedModelsDevCache = {
        version: 1,
        endpointUrl,
        fetchedAt,
        entries,
      };
      const tmpPath = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, this.cachePath);
    } catch {
      // Non-fatal: in-memory catalog remains available
    }
  }

  isStale(nowMs = Date.now()): boolean {
    if (this.fetchedAtMs === null) return true;
    try {
      const configuredUrl = validateEndpointUrl(this.getEndpointUrl());
      if (this.cachedEndpointUrl !== null && this.cachedEndpointUrl !== configuredUrl) {
        return true;
      }
    } catch {
      // Invalid endpoint URL will be surfaced on refresh
    }
    return nowMs - this.fetchedAtMs >= this.ttlMs;
  }

  async ensureWarm(): Promise<void> {
    if (!this.getEnabled()) return;
    if (!this.isStale() && this.entries.length > 0) return;
    await this.refresh();
  }

  async refresh(): Promise<{
    ok: boolean;
    totalModels: number;
    lastFetchedAt: string | null;
    error: string | null;
  }> {
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }

    const run = (async () => {
      // Yield a microtask so `this.inflightRefresh = run` is always assigned before `finally` runs.
      await Promise.resolve();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const endpointUrl = validateEndpointUrl(this.getEndpointUrl());
        const res = await this.fetchFn(endpointUrl, {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        const json = (await res.json()) as unknown;
        const parsed = parseModelsDevApiPayload(json);
        const nowIso = new Date().toISOString();
        this.entries = parsed;
        this.cachedEndpointUrl = endpointUrl;
        this.fetchedAtMs = Date.parse(nowIso);
        this.lastFetchedAtIso = nowIso;
        this.lastError = null;
        this.saveCacheToDisk(endpointUrl, nowIso, parsed);
        return {
          ok: true,
          totalModels: parsed.length,
          lastFetchedAt: nowIso,
          error: null,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.lastError = message;
        return {
          ok: false,
          totalModels: this.entries.length,
          lastFetchedAt: this.lastFetchedAtIso,
          error: message,
        };
      } finally {
        clearTimeout(timer);
        this.inflightRefresh = null;
      }
    })();

    this.inflightRefresh = run;
    return run;
  }

  getLastFetchedAt(): string | null {
    return this.lastFetchedAtIso;
  }

  getLastFetchedAtMs(): number | null {
    return this.fetchedAtMs;
  }

  getStatus(): {
    readonly enabled: boolean;
    readonly lastFetchedAt: string | null;
    readonly totalModels: number;
    readonly stale: boolean;
    readonly lastError: string | null;
  } {
    return {
      enabled: this.getEnabled(),
      lastFetchedAt: this.lastFetchedAtIso,
      totalModels: this.entries.length,
      stale: this.isStale(),
      lastError: this.lastError,
    };
  }

  resolve(provider?: string | null, model?: string | null): ResolvedModelPricing | null {
    const catalog = this.getEnabled() ? this.entries : [];
    return resolveModelPricing({
      provider,
      model,
      overrides: this.getOverrides(),
      catalog,
    });
  }

  estimateTurnCost(params: {
    readonly provider?: string | null;
    readonly model?: string | null;
    readonly inputTokens: number;
    readonly cachedInputTokens: number;
    readonly outputTokens: number;
  }): TurnCostEstimateResult | null {
    const resolved = this.resolve(params.provider, params.model);
    if (!resolved) {
      return null;
    }
    const costUsd = calculateTurnCostUsd(
      {
        inputTokens: params.inputTokens,
        cachedInputTokens: params.cachedInputTokens,
        outputTokens: params.outputTokens,
        provider: params.provider,
      },
      resolved.entry,
    );
    return {
      costUsd,
      costSource: resolved.source,
      matchedModel: `${resolved.entry.providerId}/${resolved.entry.modelId}`,
    };
  }

  async lookup(params: {
    readonly query?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly limit?: number;
  }) {
    if (this.getEnabled() && this.entries.length === 0) {
      await this.ensureWarm();
    }
    const catalog = this.getEnabled() ? this.entries : [];
    const matches = searchModelPricingCatalog(catalog, params.query ?? "", params.limit ?? 30);
    const resolved = params.model ? this.resolve(params.provider, params.model) : null;
    return {
      enabled: this.getEnabled(),
      endpointUrl: this.getEndpointUrl() || DEFAULT_MODELS_DEV_ENDPOINT_URL,
      lastFetchedAt: this.lastFetchedAtIso,
      totalModels: this.entries.length,
      stale: this.isStale(),
      lastError: this.lastError,
      matches,
      resolved: resolved
        ? {
            entry: resolved.entry,
            source: resolved.source,
            matchKind: resolved.matchKind,
          }
        : null,
    };
  }
}
