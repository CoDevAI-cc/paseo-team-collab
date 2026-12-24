// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recommendModelPool } from "../server/model-pool-recommender.js";
import { ModelsDevPricingService, parseModelsDevApiPayload } from "../server/models-dev-pricing.js";
import type { BotProviderCatalogEntry } from "../shared/bot-model-picker.js";
import { ModelPriceEntrySchema } from "../shared/model-pricing.js";
import { ROUTING_TIERS } from "../shared/model-routing.js";

describe("models.dev capability metadata & dynamic model pool recommender", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-pool-rec-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses capability metadata from models.dev payload and stays compatible with legacy cache files", () => {
    const entries = parseModelsDevApiPayload({
      alpha: {
        id: "alpha",
        name: "Alpha Corp",
        models: {
          "a-lite": {
            id: "a-lite",
            name: "Alpha Lite",
            family: "alpha-lite-fam",
            tool_call: true,
            attachment: false,
            modalities: { input: ["text"], output: ["text"] },
            reasoning: false,
            cost: { input: 0.2, output: 0.6 },
            limit: { context: 64_000, output: 4_096 },
          },
          "a-pro": {
            id: "a-pro",
            name: "Alpha Pro",
            tool_call: true,
            attachment: true,
            modalities: { input: ["text", "image"], output: ["text"] },
            cost: { input: 3, output: 12, reasoning: 15 },
            limit: { context: 200_000, output: 16_384 },
          },
        },
      },
    });

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      providerId: "alpha",
      modelId: "a-lite",
      supportsTools: true,
      supportsVision: false,
      supportsReasoning: false,
      family: "alpha-lite-fam",
    });
    expect(entries[1]).toMatchObject({
      providerId: "alpha",
      modelId: "a-pro",
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: true,
      family: "alpha",
    });

    // Legacy v1 cache file missing new optional fields parses cleanly
    const legacyEntry = ModelPriceEntrySchema.parse({
      providerId: "beta",
      providerName: "Beta",
      modelId: "b-1",
      name: "Beta 1",
      inputPerMillionUsd: 1,
      outputPerMillionUsd: 3,
      cacheReadPerMillionUsd: null,
      cacheWritePerMillionUsd: null,
      reasoningPerMillionUsd: null,
      contextWindow: 128_000,
      maxOutput: 8_192,
    });
    expect(legacyEntry.providerId).toBe("beta");
    expect(legacyEntry.supportsTools).toBeUndefined();

    const cachePath = path.join(tmpDir, "models-dev-cache.json");
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        version: 1,
        endpointUrl: "https://models.dev/api.json",
        fetchedAt: "2026-12-20T00:00:00.000Z",
        entries: [legacyEntry],
      }),
      "utf8",
    );
    const service = new ModelsDevPricingService({
      dataDir: tmpDir,
      getEnabled: () => true,
      getEndpointUrl: () => "https://models.dev/api.json",
      getOverrides: () => [],
    });
    expect(service.getLastFetchedAt()).toBe("2026-12-20T00:00:00.000Z");
    expect(service.resolve("beta", "b-1")?.entry.modelId).toBe("b-1");
  });

  it("buckets priced host models into tiers, prioritizes cross-family review, and marks legacy disabled", () => {
    const snapshot: BotProviderCatalogEntry[] = [
      {
        provider: "prov-a",
        available: true,
        models: ["a-cheap", "a-mid", "a-heavy", "a-old"],
        shownModels: ["a-mid", "a-cheap", "a-heavy"],
        modelOptions: [
          { id: "a-cheap", label: "Cheap" },
          { id: "a-mid", label: "Mid", isDefault: true },
          {
            id: "a-heavy",
            label: "Heavy",
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
          { id: "a-old", label: "Old", legacy: true },
        ],
      },
      {
        provider: "prov-b",
        available: true,
        models: ["b-reason"],
        modelOptions: [
          {
            id: "b-reason",
            label: "Reason",
            thinkingOptions: [{ id: "max", label: "Max", isDefault: true }],
          },
        ],
      },
    ];

    const priceMap = new Map([
      [
        "prov-a/a-cheap",
        { in: 0.2, out: 0.6, ctx: 64_000, fam: "fam-a", reasoning: false, vis: false },
      ],
      ["prov-a/a-mid", { in: 2, out: 4, ctx: 128_000, fam: "fam-a", reasoning: false, vis: true }],
      [
        "prov-a/a-heavy",
        { in: 8, out: 20, ctx: 200_000, fam: "fam-a", reasoning: true, vis: true },
      ],
      [
        "prov-b/b-reason",
        { in: 10, out: 24, ctx: 200_000, fam: "fam-b", reasoning: true, vis: false },
      ],
    ]);

    const res = recommendModelPool({
      snapshotCatalog: snapshot,
      pricingResolver: {
        resolve: (prov, model) => {
          const item = priceMap.get(`${prov}/${model}`);
          if (!item) return null;
          return {
            source: "models_dev",
            matchKind: "exact_provider_model",
            entry: {
              providerId: prov ?? "",
              providerName: prov ?? "",
              modelId: model ?? "",
              name: model ?? "",
              inputPerMillionUsd: item.in,
              outputPerMillionUsd: item.out,
              cacheReadPerMillionUsd: null,
              cacheWritePerMillionUsd: null,
              reasoningPerMillionUsd: null,
              contextWindow: item.ctx,
              maxOutput: 8_192,
              supportsTools: true,
              supportsVision: item.vis,
              supportsReasoning: item.reasoning,
              family: item.fam,
            },
          };
        },
      },
    });

    expect(res.catalog["prov-a/a-old"]?.enabled).toBe(false);
    expect(res.catalog["prov-a/a-old"]?.source).toBe("auto");
    expect(res.catalog["prov-a/a-heavy"]?.thinkingOptionId).toBe("high");
    expect(res.catalog["prov-a/a-mid"]?.caps).toEqual({
      tools: true,
      vision: true,
      longContext: true,
    });

    expect(res.tierModels.fast).toContain("prov-a/a-cheap");
    expect(res.tierModels.standard[0]).toBe("prov-a/a-mid");
    expect(res.tierModels.plan).toEqual(
      expect.arrayContaining(["prov-a/a-heavy", "prov-b/b-reason"]),
    );
    expect(res.tierModels.max).toEqual(
      expect.arrayContaining(["prov-a/a-heavy", "prov-b/b-reason"]),
    );
    // Review puts fam-b ahead of fam-a because standard[0] belongs to fam-a
    expect(res.tierModels.review[0]).toBe("prov-b/b-reason");

    for (const tier of ROUTING_TIERS) {
      expect(res.tierModels[tier].length).toBeGreaterThan(0);
      expect(res.tierModels[tier]).not.toContain("prov-a/a-old");
    }
  });

  it("handles offline unpriced cold-start with structural heuristics and full-tier backfill", () => {
    const snapshot: BotProviderCatalogEntry[] = [
      {
        provider: "local",
        available: true,
        models: ["local-mini", "local-base", "local-pro"],
        modelOptions: [
          { id: "local-mini", label: "Local Mini" },
          { id: "local-base", label: "Local Base", isDefault: true },
          {
            id: "local-pro",
            label: "Local Pro",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "med", label: "Med" },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    ];

    const res = recommendModelPool({ snapshotCatalog: snapshot, pricingResolver: null });
    expect(res.tierModels.fast).toContain("local/local-mini");
    expect(res.tierModels.standard).toContain("local/local-base");
    expect(res.tierModels.plan).toContain("local/local-pro");
    expect(res.tierModels.review).toContain("local/local-pro");
    expect(res.tierModels.max).toContain("local/local-pro");

    // Single lightweight model host still backfills every tier safely
    const singleRes = recommendModelPool({
      snapshotCatalog: [
        {
          provider: "solo",
          available: true,
          models: ["solo-flash"],
          modelOptions: [{ id: "solo-flash", label: "Solo Flash" }],
        },
      ],
    });
    for (const tier of ROUTING_TIERS) {
      expect(singleRes.tierModels[tier]).toEqual(["solo/solo-flash"]);
    }
  });

  it("preserves manual catalog entries untouched (including offline or disabled entries)", () => {
    const existingCatalog = {
      "vendor-a/m1": {
        enabled: true,
        family: "custom-fam",
        tiers: ["plan" as const],
        caps: { tools: true, vision: true, longContext: true },
        softConcurrencyLimit: 2,
        hardConcurrencyLimit: 5,
        excludePresets: ["scout"],
        thinkingOptionId: "xhigh",
        source: "manual" as const,
      },
      "offline-manual/m9": {
        enabled: true,
        family: "manual-fam",
        tiers: ["max" as const],
        caps: { tools: true },
        excludePresets: [],
        source: "manual" as const,
      },
      "vendor-a/m-disabled": {
        enabled: false,
        family: "fam-d",
        tiers: ["fast" as const],
        caps: {},
        excludePresets: [],
        source: "manual" as const,
      },
    };
    const snapshot: BotProviderCatalogEntry[] = [
      {
        provider: "vendor-a",
        available: true,
        models: ["m1", "m-disabled", "m-auto"],
        modelOptions: [
          { id: "m1", label: "M1" },
          { id: "m-disabled", label: "Disabled" },
          { id: "m-auto", label: "Auto" },
        ],
      },
    ];

    const res = recommendModelPool({ snapshotCatalog: snapshot, existingCatalog });
    expect(res.catalog["vendor-a/m1"]).toEqual(existingCatalog["vendor-a/m1"]);
    expect(res.catalog["offline-manual/m9"]).toEqual(existingCatalog["offline-manual/m9"]);
    expect(res.catalog["vendor-a/m-disabled"]).toEqual(existingCatalog["vendor-a/m-disabled"]);
    expect(res.catalog["vendor-a/m-auto"]?.source).toBe("auto");
    expect(res.tierModels.fast).not.toContain("vendor-a/m-disabled");
    expect(res.tierModels.plan).toContain("vendor-a/m1");
  });
});
