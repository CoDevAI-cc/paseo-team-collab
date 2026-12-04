import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelsDevPricingService, parseModelsDevApiPayload } from "../server/models-dev-pricing.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  calculateTurnCostUsd,
  resolveModelPricing,
  searchModelPricingCatalog,
} from "../shared/model-pricing.js";

const SAMPLE_MODELS_DEV_JSON = {
  anthropic: {
    id: "anthropic",
    name: "Anthropic",
    models: {
      "claude-sonnet-4-5": {
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
        limit: { context: 200000, output: 16384 },
      },
      "free-preview": {
        id: "free-preview",
        name: "No Cost",
      },
    },
  },
  openai: {
    id: "openai",
    name: "OpenAI",
    models: {
      "gpt-5.4": {
        id: "gpt-5.4",
        name: "GPT-5.4",
        cost: { input: 2.5, output: 10, cache_read: 0.25 },
        limit: { context: 128000, output: 16384 },
      },
    },
  },
  google: {
    id: "google",
    name: "Google",
    models: {
      "gemini-2.5-pro": {
        id: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        cost: { input: 1.25, output: 10, cache_read: 0.31 },
        limit: { context: 1000000, output: 65536 },
      },
    },
  },
};

describe("models.dev pricing catalog, resolution, and ledger fallback", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "team-collab-pricing-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("parses models.dev payload, resolves provider aliases and overrides, and searches catalog", () => {
    const catalog = parseModelsDevApiPayload(SAMPLE_MODELS_DEV_JSON);
    expect(catalog).toHaveLength(3);

    // Provider alias: codex -> openai
    const codexMatch = resolveModelPricing({
      provider: "codex",
      model: "gpt-5.4",
      catalog,
    });
    expect(codexMatch?.source).toBe("models_dev");
    expect(codexMatch?.matchKind).toBe("exact_provider_model");
    expect(codexMatch?.entry.inputPerMillionUsd).toBe(2.5);

    // Date-suffix normalization: claude-sonnet-4-5-20250929 -> claude-sonnet-4-5
    const claudeNormalized = resolveModelPricing({
      provider: "claude-code",
      model: "claude-sonnet-4-5-20250929",
      catalog,
    });
    expect(claudeNormalized?.matchKind).toBe("normalized_model");
    expect(claudeNormalized?.entry.modelId).toBe("claude-sonnet-4-5");

    // Override takes precedence over models.dev
    const overridden = resolveModelPricing({
      provider: "openai",
      model: "gpt-5.4-internal",
      overrides: [
        {
          pattern: "gpt-5.4*",
          inputPerMillionUsd: 5,
          outputPerMillionUsd: 20,
          cacheReadPerMillionUsd: 0.5,
        },
      ],
      catalog,
    });
    expect(overridden?.source).toBe("override");
    expect(overridden?.entry.inputPerMillionUsd).toBe(5);

    // Search
    expect(searchModelPricingCatalog(catalog, "gemini", 10)).toHaveLength(1);
    expect(searchModelPricingCatalog(catalog, "sonnet", 10)[0]?.modelId).toBe("claude-sonnet-4-5");
  });

  it("calculates turn USD cost accurately for inclusive (codex) and separate (anthropic) cached tokens", () => {
    const pricing = {
      inputPerMillionUsd: 3,
      cacheReadPerMillionUsd: 0.3,
      outputPerMillionUsd: 15,
    };

    // OpenAI / Codex: inputTokens includes cachedInputTokens
    const codexCost = calculateTurnCostUsd(
      {
        inputTokens: 100_000,
        cachedInputTokens: 80_000,
        outputTokens: 10_000,
        provider: "codex",
      },
      pricing,
    );
    // Uncached: 20_000 * 3 / 1M = 0.06; Cached: 80_000 * 0.3 / 1M = 0.024; Output: 0.15 => 0.234
    expect(codexCost).toBe(0.234);

    // Anthropic / Claude: inputTokens and cachedInputTokens are separate non-overlapping counters
    const claudeCost = calculateTurnCostUsd(
      {
        inputTokens: 20_000,
        cachedInputTokens: 80_000,
        outputTokens: 10_000,
        provider: "claude-code",
      },
      pricing,
    );
    // Input: 20_000 * 3 / 1M = 0.06; Cached: 80_000 * 0.3 / 1M = 0.024; Output: 0.15 => 0.234
    expect(claudeCost).toBe(0.234);
  });

  it("persists cache to disk and falls back to stale cache when fetch fails", async () => {
    const dir = makeTempDir();
    const fetchOk = vi.fn(async () => {
      return new Response(JSON.stringify(SAMPLE_MODELS_DEV_JSON), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const service1 = new ModelsDevPricingService({
      dataDir: dir,
      getEnabled: () => true,
      getEndpointUrl: () => "https://models.dev/api.json",
      getOverrides: () => [],
      fetchFn: fetchOk as unknown as typeof fetch,
    });

    const refreshRes = await service1.refresh();
    expect(refreshRes.ok).toBe(true);
    expect(refreshRes.totalModels).toBe(3);

    // Second instance loads from disk even if network fails
    const fetchFail = vi.fn(async () => {
      throw new Error("network down");
    });
    const service2 = new ModelsDevPricingService({
      dataDir: dir,
      getEnabled: () => true,
      getEndpointUrl: () => "https://models.dev/api.json",
      getOverrides: () => [],
      fetchFn: fetchFail as unknown as typeof fetch,
    });

    const lookupRes = await service2.lookup({ query: "gpt" });
    expect(lookupRes.totalModels).toBe(3);
    expect(lookupRes.matches[0]?.modelId).toBe("gpt-5.4");

    const failRefresh = await service2.refresh();
    expect(failRefresh.ok).toBe(false);
    expect(failRefresh.error).toContain("network down");
    expect(failRefresh.totalModels).toBe(3);
  });

  it("recovers inflightRefresh after invalid URL error and invalidates cache when endpoint changes", async () => {
    const dir = makeTempDir();
    let endpoint = "ftp://invalid.example.com/api.json";
    const service = new ModelsDevPricingService({
      dataDir: dir,
      getEnabled: () => true,
      getEndpointUrl: () => endpoint,
      getOverrides: () => [],
      fetchFn: (async () =>
        new Response(JSON.stringify(SAMPLE_MODELS_DEV_JSON), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    const bad = await service.refresh();
    expect(bad.ok).toBe(false);

    // Fix URL — must not be locked on the previous rejected/failed promise
    endpoint = "https://models.dev/api.json";
    const good = await service.refresh();
    expect(good.ok).toBe(true);
    expect(good.totalModels).toBe(3);
    expect(service.isStale()).toBe(false);

    // Switching endpoint URL immediately marks cache stale
    endpoint = "https://mirror.internal/models.json";
    expect(service.isStale()).toBe(true);
  });

  it("estimates missing turn costs in UsageLedger and backfills historical $0 turns", async () => {
    const dir = makeTempDir();
    let catalogReady = false;
    const service = new ModelsDevPricingService({
      dataDir: dir,
      getEnabled: () => catalogReady,
      getEndpointUrl: () => "https://models.dev/api.json",
      getOverrides: () => [],
      fetchFn: (async () =>
        new Response(JSON.stringify(SAMPLE_MODELS_DEV_JSON), {
          status: 200,
        })) as unknown as typeof fetch,
    });

    const ledger = new UsageLedger({
      dataDir: dir,
      estimateTurnCost: (input) => service.estimateTurnCost(input),
    });

    try {
      // Turn 1 recorded before catalog is warm -> $0
      ledger.recordTurnEnd({
        agentId: "agent_1",
        turnId: "turn_1",
        owner: null,
        provider: "codex",
        model: "gpt-5.4",
        currentUsage: {
          inputTokens: 1_000_000,
          cachedInputTokens: 0,
          outputTokens: 100_000,
        },
        outcome: "completed",
      });

      const beforeQuery = await ledger.queryUsage({ limitTurns: 50 });
      expect(beforeQuery.totals.totalCostUsd).toBe(0);

      // Warm catalog, dry-run backfill, then apply backfill
      catalogReady = true;
      await service.refresh();

      const dryRun = ledger.backfillZeroCostTurns({ dryRun: true });
      expect(dryRun.scannedTurns).toBe(1);
      expect(dryRun.matchedTurns).toBe(1);
      expect(dryRun.updatedTurns).toBe(0);
      expect(dryRun.totalAddedCostUsd).toBe(3.5);

      const applied = ledger.backfillZeroCostTurns({ dryRun: false });
      expect(applied.updatedTurns).toBe(1);
      expect(applied.totalAddedCostUsd).toBe(3.5);

      const afterBackfill = await ledger.queryUsage({ limitTurns: 50 });
      expect(afterBackfill.totals.totalCostUsd).toBe(3.5);

      // Turn 2 recorded with catalog warm -> automatically estimated
      ledger.recordTurnEnd({
        agentId: "agent_2",
        turnId: "turn_2",
        owner: null,
        provider: "claude-code",
        model: "claude-sonnet-4-5",
        currentUsage: {
          inputTokens: 1_000_000,
          cachedInputTokens: 0,
          outputTokens: 100_000,
        },
        outcome: "completed",
      });

      const afterTurn2 = await ledger.queryUsage({ limitTurns: 50 });
      // 3.5 + (3 + 1.5) = 8.0
      expect(afterTurn2.totals.totalCostUsd).toBe(8);
    } finally {
      ledger.close();
    }
  });
});
