// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { adaptProviderParams, ModelRouter } from "../server/model-router.js";
import {
  normalizeModelSpecKey,
  ProviderCircuitBreaker,
  resolveProviderHardLimitFromMap,
  RoutingFailoverManager,
} from "../server/routing-failover.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  cloneDefaultHostModelRoutingSettings,
  evaluateUnattendedChildModeGuard,
  teamCollabModelRoutingPoolInspectRpc,
  teamCollabModelRoutingPreviewRpc,
  type HostModelRoutingSettings,
  type RoutingCatalogEntry,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeSnapshotPaseo(
  providers: Array<{
    provider: string;
    available?: boolean;
    models: Array<{
      id: string;
      thinkingOptions?: Array<{ id: string; label: string; isDefault?: boolean }>;
      defaultThinkingOptionId?: string;
    }>;
  }>,
) {
  return {
    providers: {
      snapshot: async () => ({
        entries: providers.map((p) => ({
          provider: p.provider,
          enabled: p.available !== false,
          status: p.available === false ? "unavailable" : "ready",
          models: p.models.map((m) => ({
            id: m.id,
            label: m.id,
            ...(m.thinkingOptions ? { thinkingOptions: m.thinkingOptions } : {}),
            ...(m.defaultThinkingOptionId
              ? { defaultThinkingOptionId: m.defaultThinkingOptionId }
              : {}),
          })),
          modes: [
            { id: "plan", isUnattended: false },
            { id: "auto", label: "Auto" },
          ],
        })),
      }),
    },
  };
}

function makeCatalogEntry(overrides: Partial<RoutingCatalogEntry> = {}): RoutingCatalogEntry {
  return {
    enabled: true,
    family: "alpha",
    tiers: ["standard"],
    caps: { tools: true },
    excludePresets: [],
    ...overrides,
  };
}

describe("PR-3: dual-layer concurrency accounting, 4-stage routing pipeline, and dry-run preview", () => {
  it("tracks provider and exact provider/model concurrency, enforces hard limits only, clamps soft > hard, and handles transfer/release races", () => {
    let nowMs = 10_000;
    const catalog: Record<string, RoutingCatalogEntry> = {
      "prov-a/model-1": makeCatalogEntry({
        family: "fam-a",
        softConcurrencyLimit: 2,
        hardConcurrencyLimit: 4,
      }),
      "prov-a/model-2": makeCatalogEntry({
        family: "fam-a",
        softConcurrencyLimit: 6,
        hardConcurrencyLimit: 2,
      }),
    };
    const failover = new RoutingFailoverManager({
      now: () => nowMs,
      getProviderConcurrencyLimits: () => ({ "prov-a": 5 }),
      getCatalog: () => catalog,
    });

    expect(normalizeModelSpecKey(" Prov-A / Custom/Model-1 ")).toBe("prov-a/custom/model-1");
    expect(normalizeModelSpecKey("prov-a")).toBe("prov-a");
    expect(normalizeModelSpecKey("   ")).toBeNull();

    // Defensive clamp: soft=6, hard=2 -> effectiveSoft=2
    const clampedSnap = failover.getCandidateConcurrency("prov-a/model-2");
    expect(clampedSnap.modelSoftLimit).toBe(2);
    expect(clampedSnap.modelHardLimit).toBe(2);
    expect(clampedSnap.softSaturated).toBe(false);
    expect(clampedSnap.hardLimited).toBe(false);

    // Acquire up to soft (2) and past soft (3, 4) — soft limit NEVER blocks acquisition
    expect(failover.acquireConcurrencySlot("ag-1", "prov-a/model-1")).toBe(true);
    expect(failover.acquireConcurrencySlot("ag-2", "prov-a/model-1")).toBe(true);
    const atSoft = failover.getCandidateConcurrency("prov-a/model-1");
    expect(atSoft.modelActive).toBe(2);
    expect(atSoft.providerActive).toBe(2);
    expect(atSoft.softSaturated).toBe(true);
    expect(atSoft.hardLimited).toBe(false);
    expect(atSoft.occupancyRatio).toBeCloseTo(0.5); // max(2/4, 2/5) = 0.5

    // Exclude self deducts from both model & provider counts
    const excludingSelf = failover.getCandidateConcurrency("prov-a/model-1", undefined, "ag-2");
    expect(excludingSelf.modelActive).toBe(1);
    expect(excludingSelf.providerActive).toBe(1);
    expect(excludingSelf.softSaturated).toBe(false);

    expect(failover.acquireConcurrencySlot("ag-3", "prov-a/model-1")).toBe(true);
    expect(failover.acquireConcurrencySlot("ag-4", "prov-a/model-1")).toBe(true);
    // Model hard limit (4) now blocks 5th acquisition on prov-a/model-1
    expect(failover.acquireConcurrencySlot("ag-5", "prov-a/model-1")).toBe(false);
    expect(failover.getCandidateConcurrency("prov-a/model-1").hardLimited).toBe(true);

    // Provider still has 1 remaining slot (4 < 5) for prov-a/model-2
    expect(failover.acquireConcurrencySlot("ag-5", "prov-a/model-2")).toBe(true);
    // Provider hard limit (5) now blocks 6th acquisition even though prov-a/model-2 modelActive=1 < 2
    expect(failover.acquireConcurrencySlot("ag-6", "prov-a/model-2")).toBe(false);
    expect(failover.getCandidateConcurrency("prov-a/model-2").hardLimited).toBe(true);

    expect(failover.getConcurrencyByProvider()).toEqual({ "prov-a": 5 });
    expect(failover.getConcurrencyByModel()).toEqual({
      "prov-a/model-1": 4,
      "prov-a/model-2": 1,
    });

    // Transfer preserves dual-layer counts cleanly
    expect(failover.releaseConcurrencySlot("ag-4")).toBe(true);
    expect(failover.acquireConcurrencySlot("pending:1", "prov-a/model-1")).toBe(true);
    expect(failover.transferConcurrencySlot("pending:1", "ag-transferred")).toBe(true);
    expect(failover.getInFlightCount("prov-a")).toBe(5);
    expect(failover.getModelInFlightCount("prov-a/model-1")).toBe(4);

    // Race guard: turn ends before transfer -> pending slot released, zero leak
    expect(failover.releaseConcurrencySlot("ag-transferred")).toBe(true);
    expect(failover.acquireConcurrencySlot("pending:race", "prov-a/model-1")).toBe(true);
    nowMs += 50;
    failover.onTurnEnd("ag-fast");
    expect(failover.transferConcurrencySlot("pending:race", "ag-fast")).toBe(false);
    expect(failover.getModelInFlightCount("prov-a/model-1")).toBe(3);

    // onTurnStart updates model spec atomically and forgetAgent cleans up both layers
    failover.onTurnStart("ag-turn", "prov-a/model-2");
    expect(failover.getModelInFlightCount("prov-a/model-2")).toBe(2);
    failover.forgetAgent("ag-turn");
    expect(failover.getModelInFlightCount("prov-a/model-2")).toBe(1);

    failover.dispose();
  });

  it("spills past soft-saturated primary in overflow mode, picks lowest occupancy when all same-tier are soft-saturated, and never downgrades to tier_down/default on soft saturation", async () => {
    const settings: HostModelRoutingSettings = {
      ...cloneDefaultHostModelRoutingSettings(),
      catalog: {
        "prov-a/m1": makeCatalogEntry({
          family: "fam-a",
          tiers: ["standard"],
          softConcurrencyLimit: 2,
          hardConcurrencyLimit: 4,
        }),
        "prov-b/m2": makeCatalogEntry({
          family: "fam-b",
          tiers: ["standard"],
          softConcurrencyLimit: 2,
          hardConcurrencyLimit: 4,
        }),
        "prov-c/low": makeCatalogEntry({
          family: "fam-c",
          tiers: ["fast"],
          softConcurrencyLimit: 4,
          hardConcurrencyLimit: 8,
        }),
      },
      tierModels: {
        fast: ["prov-c/low"],
        standard: ["prov-a/m1", "prov-b/m2"],
        plan: [],
        review: [],
        max: [],
      },
    };
    settings.presets.impl = {
      ...settings.presets.impl!,
      tier: "standard",
      loadBalanceMode: "overflow",
      fallbackChain: [{ provider: "prov-c/low", strategy: "tier_down" }],
    };

    const failover = new RoutingFailoverManager({
      getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
      getCatalog: () => settings.catalog,
    });
    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      routingFailover: failover,
    });
    const bot = makeBotDefinition({ id: "overflow-bot", ownerMemberId: "alex" });
    const paseo = makeSnapshotPaseo([
      { provider: "prov-a", models: [{ id: "m1" }] },
      { provider: "prov-b", models: [{ id: "m2" }] },
      { provider: "prov-c", models: [{ id: "low" }] },
    ]);

    // 1. prov-a/m1 at soft=2, prov-b/m2 at 0 -> spills to prov-b/m2 with auditable reason
    failover.acquireConcurrencySlot("a1", "prov-a/m1");
    failover.acquireConcurrencySlot("a2", "prov-a/m1");

    const spillRes = await router.resolve({ bot, paseo, profile: "impl" });
    expect(spillRes.ok).toBe(true);
    if (spillRes.ok) {
      expect(spillRes.decision.actualProvider).toBe("prov-b/m2");
      expect(spillRes.decision.fallbackUsed).toBe(true);
      expect(spillRes.decision.reason).toContain("concurrency_overflow:prov-a/m1->prov-b/m2");
    }

    // 2. Both same-tier candidates soft-saturated: m1=3/4 (0.75), m2=2/4 (0.5), tier_down low=0/8
    // MUST select same-tier prov-b/m2 (lowest occupancy), NEVER downgrade to prov-c/low or return circuit_open
    failover.acquireConcurrencySlot("a3", "prov-a/m1");
    failover.acquireConcurrencySlot("b1", "prov-b/m2");
    failover.acquireConcurrencySlot("b2", "prov-b/m2");

    const satRes = await router.resolve({
      bot,
      paseo,
      profile: "impl",
      fallbackDefaultProvider: "prov-c/low",
    });
    expect(satRes.ok).toBe(true);
    if (satRes.ok) {
      expect(satRes.decision.actualProvider).toBe("prov-b/m2");
      expect(satRes.decision.reason).toContain(
        "concurrency_overflow:saturated->prov-b/m2(active=2/4)",
      );
    }

    // 3. Only when BOTH same-tier candidates hit hard limit (4/4) does routing enter tier_down prov-c/low
    failover.acquireConcurrencySlot("a4", "prov-a/m1");
    failover.acquireConcurrencySlot("b3", "prov-b/m2");
    failover.acquireConcurrencySlot("b4", "prov-b/m2");

    const hardDowngradeRes = await router.resolve({ bot, paseo, profile: "impl" });
    expect(hardDowngradeRes.ok).toBe(true);
    if (hardDowngradeRes.ok) {
      expect(hardDowngradeRes.decision.actualProvider).toBe("prov-c/low");
    }

    failover.dispose();
  });

  it("selects lowest occupancy in least_loaded mode, enforces strict 4-stage order (heterogeneous before load balance), and honors same-tier isolation", async () => {
    const settings: HostModelRoutingSettings = {
      ...cloneDefaultHostModelRoutingSettings(),
      catalog: {
        "prov-x/excluded": makeCatalogEntry({
          family: "beta",
          tiers: ["review"],
          hardConcurrencyLimit: 4,
          excludePresets: ["review"],
        }),
        "prov-a/same-fam": makeCatalogEntry({
          family: "alpha",
          tiers: ["review"],
          hardConcurrencyLimit: 4,
        }),
        "prov-b/hard-full": makeCatalogEntry({
          family: "beta",
          tiers: ["review"],
          hardConcurrencyLimit: 2,
        }),
        "prov-b/busy": makeCatalogEntry({
          family: "beta",
          tiers: ["review"],
          softConcurrencyLimit: 1,
          hardConcurrencyLimit: 4,
        }),
        "prov-c/lighter": makeCatalogEntry({
          family: "beta",
          tiers: ["review"],
          softConcurrencyLimit: 1,
          hardConcurrencyLimit: 4,
        }),
        "prov-d/tier-down": makeCatalogEntry({
          family: "gamma",
          tiers: ["standard"],
          hardConcurrencyLimit: 4,
        }),
      },
      tierModels: {
        fast: [],
        standard: ["prov-d/tier-down"],
        plan: [],
        review: [
          "prov-x/excluded",
          "prov-a/same-fam",
          "prov-b/hard-full",
          "prov-b/busy",
          "prov-c/lighter",
        ],
        max: [],
      },
    };
    settings.presets.review = {
      ...settings.presets.review!,
      tier: "review",
      heterogeneous: true,
      loadBalanceMode: "least_loaded",
      fallbackChain: [{ provider: "prov-d/tier-down", strategy: "tier_down" }],
    };

    const failover = new RoutingFailoverManager({
      getCatalog: () => settings.catalog,
    });
    // prov-b/hard-full at hard limit (2/2); prov-b/busy at 2/4; prov-c/lighter at 1/4; prov-d/tier-down at 0/4
    failover.acquireConcurrencySlot("hf1", "prov-b/hard-full");
    failover.acquireConcurrencySlot("hf2", "prov-b/hard-full");
    failover.acquireConcurrencySlot("bu1", "prov-b/busy");
    failover.acquireConcurrencySlot("bu2", "prov-b/busy");
    failover.acquireConcurrencySlot("li1", "prov-c/lighter");

    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      routingFailover: failover,
    });
    const bot = makeBotDefinition({ id: "review-bot", ownerMemberId: "alex" });
    const paseo = makeSnapshotPaseo([
      { provider: "prov-x", models: [{ id: "excluded" }] },
      { provider: "prov-a", models: [{ id: "same-fam" }] },
      { provider: "prov-b", models: [{ id: "hard-full" }, { id: "busy" }] },
      { provider: "prov-c", models: [{ id: "lighter" }] },
      { provider: "prov-d", models: [{ id: "tier-down" }] },
    ]);

    const res = await router.resolvePreview({
      bot,
      paseo,
      profile: "review",
      producerProvider: "prov-a/same-fam",
      producerFamily: "alpha",
    });

    expect(res.ok).toBe(true);
    expect(res.loadBalanceMode).toBe("least_loaded");
    // Stage 1 drops prov-x/excluded; Stage 2 drops prov-b/hard-full; Stage 3 drops prov-a/same-fam;
    // Stage 4 stays in same-tier pool (ignores tier_down prov-d/tier-down at 0/4) and picks prov-c/lighter (1/4 < 2/4)
    expect(res.decision?.actualProvider).toBe("prov-c/lighter");
    expect(res.decision?.reason).toContain("heterogeneous_selected");
    expect(res.decision?.reason).toContain("least_loaded:prov-c/lighter(active=1/4)");

    const bySpec = new Map(res.trace.map((t) => [t.spec, t]));
    expect(bySpec.get("prov-x/excluded")).toMatchObject({
      stage: 1,
      status: "eliminated",
      reason: "exclude_preset",
    });
    expect(bySpec.get("prov-b/hard-full")).toMatchObject({
      stage: 2,
      status: "eliminated",
      reason: "hard_concurrency_limit",
    });
    expect(bySpec.get("prov-a/same-fam")).toMatchObject({
      stage: 3,
      status: "eliminated",
      reason: "same_family_or_provider",
    });
    expect(bySpec.get("prov-c/lighter")).toMatchObject({
      stage: 4,
      status: "selected",
      reason: "selected",
    });
    expect(bySpec.get("prov-d/tier-down")).toMatchObject({
      stage: 4,
      status: "standby",
      reason: "lower_tier_preserved",
    });

    failover.dispose();
  });

  it("matches exact provider/model in excludeProviders without eliminating healthy sibling models, while bare provider excludes the entire provider", async () => {
    const settings: HostModelRoutingSettings = {
      ...cloneDefaultHostModelRoutingSettings(),
      catalog: {
        "prov-a/m1": makeCatalogEntry({ family: "fam-a", tiers: ["standard"] }),
        "prov-a/m2": makeCatalogEntry({ family: "fam-a", tiers: ["standard"] }),
        "prov-b/m3": makeCatalogEntry({ family: "fam-b", tiers: ["standard"] }),
      },
      tierModels: {
        fast: [],
        standard: ["prov-a/m1", "prov-a/m2", "prov-b/m3"],
        plan: [],
        review: [],
        max: [],
      },
    };
    settings.presets.impl = {
      ...settings.presets.impl!,
      loadBalanceMode: "priority",
    };

    const router = new ModelRouter({ getHostModelRoutingSettings: () => settings });
    const bot = makeBotDefinition({ id: "excl-bot", ownerMemberId: "alex" });
    const paseo = makeSnapshotPaseo([
      { provider: "prov-a", models: [{ id: "m1" }, { id: "m2" }] },
      { provider: "prov-b", models: [{ id: "m3" }] },
    ]);

    // Exact model spec excludes only prov-a/m1, keeps healthy sibling prov-a/m2
    const exactRes = await router.resolve({
      bot,
      paseo,
      profile: "impl",
      excludeProviders: ["prov-a/m1"],
    });
    expect(exactRes.ok).toBe(true);
    if (exactRes.ok) {
      expect(exactRes.decision.actualProvider).toBe("prov-a/m2");
    }

    // Bare provider excludes both prov-a/m1 and prov-a/m2 -> falls through to prov-b/m3
    const bareRes = await router.resolve({
      bot,
      paseo,
      profile: "impl",
      excludeProviders: ["prov-a"],
    });
    expect(bareRes.ok).toBe(true);
    if (bareRes.ok) {
      expect(bareRes.decision.actualProvider).toBe("prov-b/m3");
    }
  });

  it("enforces thinkingOptionId inheritance priority: explicit > fallbackChain item > preset > catalog > snapshot default", async () => {
    const thinkingOptions = [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium", isDefault: true },
      { id: "high", label: "High" },
      { id: "xhigh", label: "XHigh" },
    ];
    const paseo = makeSnapshotPaseo([
      {
        provider: "prov-a",
        models: [
          { id: "m1", thinkingOptions, defaultThinkingOptionId: "medium" },
          { id: "m2", thinkingOptions, defaultThinkingOptionId: "medium" },
        ],
      },
    ]);
    const bot = makeBotDefinition({ id: "think-bot", ownerMemberId: "alex" });

    // Case 5: snapshot default ("medium") when nothing else sets thinkingOptionId
    const s5 = cloneDefaultHostModelRoutingSettings();
    s5.catalog = { "prov-a/m1": makeCatalogEntry({ tiers: ["standard"] }) };
    s5.tierModels.standard = ["prov-a/m1"];
    s5.presets.impl = { ...s5.presets.impl!, loadBalanceMode: "priority" };
    const r5 = await new ModelRouter({ getHostModelRoutingSettings: () => s5 }).resolve({
      bot,
      paseo,
      profile: "impl",
    });
    expect(r5.ok && r5.decision.thinkingOptionId).toBe("medium");

    // Case 4: catalog thinkingOptionId ("low") overrides snapshot default ("medium")
    const s4 = cloneDefaultHostModelRoutingSettings();
    s4.catalog = {
      "prov-a/m1": makeCatalogEntry({ tiers: ["standard"], thinkingOptionId: "low" }),
    };
    s4.tierModels.standard = ["prov-a/m1"];
    s4.presets.impl = { ...s4.presets.impl!, loadBalanceMode: "priority" };
    const r4 = await new ModelRouter({ getHostModelRoutingSettings: () => s4 }).resolve({
      bot,
      paseo,
      profile: "impl",
    });
    expect(r4.ok && r4.decision.thinkingOptionId).toBe("low");

    // Case 3 (Decision 2B): catalog thinkingOptionId ("low") overrides preset ("high")
    const s3 = cloneDefaultHostModelRoutingSettings();
    s3.catalog = {
      "prov-a/m1": makeCatalogEntry({ tiers: ["standard"], thinkingOptionId: "low" }),
    };
    s3.tierModels.standard = ["prov-a/m1"];
    s3.presets.impl = {
      ...s3.presets.impl!,
      loadBalanceMode: "priority",
      thinkingOptionId: "high",
    };
    const r3 = await new ModelRouter({ getHostModelRoutingSettings: () => s3 }).resolve({
      bot,
      paseo,
      profile: "impl",
    });
    expect(r3.ok && r3.decision.thinkingOptionId).toBe("low");

    // Case 2: fallbackChain item thinkingOptionId ("xhigh") overrides preset ("high")
    const s2 = cloneDefaultHostModelRoutingSettings();
    s2.catalog = {
      "prov-a/m2": makeCatalogEntry({ tiers: ["fast"], thinkingOptionId: "low" }),
    };
    s2.presets.impl = {
      ...s2.presets.impl!,
      loadBalanceMode: "priority",
      thinkingOptionId: "high",
      fallbackChain: [{ provider: "prov-a/m2", strategy: "peer_first", thinkingOptionId: "xhigh" }],
    };
    const r2 = await new ModelRouter({ getHostModelRoutingSettings: () => s2 }).resolve({
      bot,
      paseo,
      profile: "impl",
    });
    expect(r2.ok && r2.decision.thinkingOptionId).toBe("xhigh");

    // Case 1: explicitThinkingOptionId ("low") overrides fallbackChain item ("xhigh")
    const r1 = await new ModelRouter({ getHostModelRoutingSettings: () => s2 }).resolve({
      bot,
      paseo,
      profile: "impl",
      explicitThinkingOptionId: "low",
    });
    expect(r1.ok && r1.decision.thinkingOptionId).toBe("low");
  });

  it("keeps resolvePreview completely side-effect-free while evaluating unsaved draftSettings against live concurrency & circuit state", async () => {
    const persisted = cloneDefaultHostModelRoutingSettings();
    persisted.catalog = {
      "prov-a/m1": makeCatalogEntry({ family: "fam-a", tiers: ["standard"] }),
    };
    persisted.tierModels.standard = ["prov-a/m1"];

    const cb = new ProviderCircuitBreaker({ getSettings: () => persisted.circuitBreaker });
    cb.recordFailure("prov-a/m1", { kind: "quota", errorMessage: "rate limit" });
    const failover = new RoutingFailoverManager({
      circuitBreaker: cb,
      getCatalog: () => persisted.catalog,
    });
    failover.acquireConcurrencySlot("live-1", "prov-b/m2");

    const router = new ModelRouter({
      getHostModelRoutingSettings: () => persisted,
      circuitBreaker: cb,
      routingFailover: failover,
    });
    const bot = makeBotDefinition({ id: "preview-bot", ownerMemberId: "alex" });
    const paseo = makeSnapshotPaseo([
      { provider: "prov-a", models: [{ id: "m1" }] },
      { provider: "prov-b", models: [{ id: "m2" }] },
      { provider: "prov-c", models: [{ id: "m3" }] },
    ]);

    const draft = cloneDefaultHostModelRoutingSettings();
    draft.catalog = {
      "prov-a/m1": makeCatalogEntry({ family: "fam-a", tiers: ["standard"] }),
      "prov-b/m2": makeCatalogEntry({
        family: "fam-b",
        tiers: ["standard"],
        softConcurrencyLimit: 1,
        hardConcurrencyLimit: 3,
      }),
      "prov-c/m3": makeCatalogEntry({
        family: "fam-c",
        tiers: ["standard"],
        softConcurrencyLimit: 2,
        hardConcurrencyLimit: 3,
      }),
    };
    draft.tierModels.standard = ["prov-a/m1", "prov-b/m2", "prov-c/m3"];
    draft.presets.impl = { ...draft.presets.impl!, loadBalanceMode: "overflow" };

    const beforeConcurrency = failover.getConcurrencySnapshot();
    const preview = await router.resolvePreview({
      bot,
      paseo,
      draftSettings: draft,
      profile: "impl",
    });

    expect(preview.ok).toBe(true);
    // prov-a/m1 is circuit-open in live CB, prov-b/m2 is soft-saturated (1/1) in live failover -> overflows to prov-c/m3
    expect(preview.decision?.actualProvider).toBe("prov-c/m3");
    expect(preview.decision?.reason).toContain("concurrency_overflow:prov-b/m2->prov-c/m3");
    expect(preview.trace.find((t) => t.spec === "prov-a/m1")).toMatchObject({
      stage: 2,
      status: "eliminated",
      reason: "circuit_open",
      circuitOpen: true,
    });

    // Zero side effects verified: live concurrency, circuit states, and persisted settings untouched
    expect(failover.getConcurrencySnapshot()).toEqual(beforeConcurrency);
    expect(persisted.tierModels.standard).toEqual(["prov-a/m1"]);
    expect(router.getActiveRouting("live-1")).toBeNull();

    failover.dispose();
  });

  it("ensures pool.inspect and preview RPC Zod schemas remain JSON-Schema compatible", () => {
    expect(() => z.toJSONSchema(teamCollabModelRoutingPoolInspectRpc.input)).not.toThrow();
    expect(() => z.toJSONSchema(teamCollabModelRoutingPoolInspectRpc.output)).not.toThrow();
    expect(() => z.toJSONSchema(teamCollabModelRoutingPreviewRpc.input)).not.toThrow();
    expect(() => z.toJSONSchema(teamCollabModelRoutingPreviewRpc.output)).not.toThrow();
  });

  it("matches exact model-spec concurrency limits before bare provider keys and routes pi/custom/glm-5.4 overflow straight to glm-acp-agent/glm-5.4", async () => {
    expect(
      resolveProviderHardLimitFromMap("pi/custom/glm-5.4", { "pi/custom/glm-5.4": 2, pi: 5 }),
    ).toBe(2);
    expect(resolveProviderHardLimitFromMap("PI/Custom/GLM-5.4", { "pi/custom/glm-5.4": 2 })).toBe(
      2,
    );
    expect(resolveProviderHardLimitFromMap("pi/custom/glm-5.4", { pi: 2 })).toBe(2);
    expect(resolveProviderHardLimitFromMap("pi/other-model", { "pi/custom/glm-5.4": 2 })).toBe(
      null,
    );

    const paseo = makeSnapshotPaseo([
      { provider: "pi", models: [{ id: "custom/glm-5.4" }, { id: "other-model" }] },
      { provider: "glm-acp-agent", models: [{ id: "glm-5.4" }] },
      { provider: "antigravity", models: [{ id: "gemini-4-neon" }] },
    ]);
    const bot = makeBotDefinition({ id: "glm-overflow-bot", ownerMemberId: "alex" });

    const limitCases: Array<Record<string, number>> = [{ "pi/custom/glm-5.4": 2 }, { pi: 2 }];
    for (const limits of limitCases) {
      const settings: HostModelRoutingSettings = cloneDefaultHostModelRoutingSettings();
      settings.providerConcurrencyLimits = limits;
      settings.presets.review = {
        ...settings.presets.review!,
        primary: "pi/custom/glm-5.4",
        fallbackChain: [
          { provider: "glm-acp-agent/glm-5.4", strategy: "peer_first" },
          { provider: "antigravity/gemini-4-neon", strategy: "peer_first" },
        ],
      };

      const failover = new RoutingFailoverManager({
        getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
      });
      const router = new ModelRouter({
        getHostModelRoutingSettings: () => settings,
        routingFailover: failover,
      });

      expect(failover.acquireConcurrencySlot("ag-pi-1", "pi/custom/glm-5.4")).toBe(true);
      expect(failover.acquireConcurrencySlot("ag-pi-2", "pi/custom/glm-5.4")).toBe(true);

      // Stage 2 immediately eliminates pi/custom/glm-5.4 and routes directly to glm-acp-agent/glm-5.4 (never neon)
      const startedAt = Date.now();
      const preview = await router.resolvePreview({
        bot,
        paseo,
        draftSettings: settings,
        profile: "review",
        producerProvider: "codex/gpt-5",
      });
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(preview.ok).toBe(true);
      expect(preview.decision?.actualProvider).toBe("glm-acp-agent/glm-5.4");
      expect(preview.trace.find((t) => t.spec === "pi/custom/glm-5.4")).toMatchObject({
        stage: 2,
        status: "eliminated",
        reason: "hard_concurrency_limit",
      });

      // Exact model-spec limit does not block pi/other-model; bare provider limit does
      const otherSnap = failover.getCandidateConcurrency("pi/other-model");
      expect(otherSnap.hardLimited).toBe("pi" in limits);

      failover.dispose();
    }
  });

  it("re-selects glm-acp-agent/glm-5.4 immediately when acquireConcurrencySlot loses a race on pi/custom/glm-5.4", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "tc-glm-race-"));
    try {
      const botStore = new BotStore({ dataDir: tmpDir });
      const memoryStore = new BotMemoryStore(botStore);
      const usageLedger = new UsageLedger({ dataDir: tmpDir });

      const settings = cloneDefaultHostModelRoutingSettings();
      settings.providerConcurrencyLimits = { "pi/custom/glm-5.4": 2 };
      settings.presets.review = {
        ...settings.presets.review!,
        primary: "pi/custom/glm-5.4",
        fallbackChain: [
          { provider: "glm-acp-agent/glm-5.4", strategy: "peer_first" },
          { provider: "antigravity/gemini-4-neon", strategy: "peer_first" },
        ],
      };

      const failover = new RoutingFailoverManager({
        getProviderConcurrencyLimits: () => settings.providerConcurrencyLimits,
      });
      const router = new ModelRouter({
        getHostModelRoutingSettings: () => settings,
        routingFailover: failover,
      });
      const bot = botStore.upsertBot(
        makeBotDefinition({ id: "glm-race-bot", ownerMemberId: "alex" }),
      );

      // Simulate race: 1 slot taken before resolve(), 2nd slot acquired right before acquireConcurrencySlot()
      failover.acquireConcurrencySlot("ag-race-1", "pi/custom/glm-5.4");
      const origAcquire = failover.acquireConcurrencySlot.bind(failover);
      let racedOnce = false;
      failover.acquireConcurrencySlot = (agentId, providerSpec, options) => {
        if (!racedOnce && providerSpec === "pi/custom/glm-5.4") {
          racedOnce = true;
          origAcquire("ag-race-2", "pi/custom/glm-5.4");
        }
        return origAcquire(agentId, providerSpec, options);
      };

      const createdProviders: string[] = [];
      const paseo = {
        ...makeSnapshotPaseo([
          { provider: "pi", models: [{ id: "custom/glm-5.4" }] },
          { provider: "glm-acp-agent", models: [{ id: "glm-5.4" }] },
          { provider: "antigravity", models: [{ id: "gemini-4-neon" }] },
        ]),
        workspaces: {
          ref: () => ({
            refresh: async () => ({ id: "ws_1", metadata: {} }),
            current: () => ({ id: "ws_1", metadata: {} }),
            agents: {
              create: async (opts: { config?: { provider?: string } }) => {
                createdProviders.push(opts.config?.provider ?? "");
                return { id: `ag_created_${createdProviders.length}` };
              },
            },
          }),
        },
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: null }),
            current: () => null,
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => ({}),
          }),
        },
      };

      const tools = createBotBuiltinTools({
        bot,
        hostId: "host-1",
        botStore,
        memoryStore,
        usageLedger,
        modelRouter: router,
        routingFailover: failover,
        getHostModelRoutingSettings: () => settings,
      });
      const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
      const res = await dispatchTool.execute(
        {
          action: "create",
          workspaceId: "ws_1",
          prompt: "Review PR",
          profile: "review",
          producerProvider: "codex/gpt-5",
          confirmed: true,
        },
        {
          agent: { id: "ag_coordinator" },
          paseo,
          signal: new AbortController().signal,
        } as unknown as Parameters<typeof dispatchTool.execute>[1],
      );

      expect(res.isError).toBeUndefined();
      expect(racedOnce).toBe(true);
      expect(createdProviders).toEqual(["glm-acp-agent/glm-5.4"]);

      failover.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not skip L2 tierModels fallback when preset.primary is set and unavailable or hard-limited", async () => {
    const settings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "prov-a/m1": makeCatalogEntry({ family: "alpha", tiers: ["standard"] }),
      "prov-b/m2": makeCatalogEntry({ family: "beta", tiers: ["standard"] }),
    };
    settings.tierModels.standard = ["prov-a/m1", "prov-b/m2"];
    settings.presets.impl = {
      ...settings.presets.impl!,
      primary: "prov-a/m1",
      loadBalanceMode: "priority",
      fallbackChain: [{ provider: "prov-c/tier-down", strategy: "tier_down" }],
    };
    const failover = new RoutingFailoverManager({ getCatalog: () => settings.catalog });
    failover.getCircuitBreaker().recordFailure("prov-a/m1", { kind: "timeout" });
    failover.getCircuitBreaker().recordFailure("prov-a/m1", { kind: "timeout" });

    const router = new ModelRouter({
      getHostModelRoutingSettings: () => settings,
      routingFailover: failover,
    });
    const res = await router.resolvePreview({
      bot: makeBotDefinition({ id: "b-primary", ownerMemberId: "alex" }),
      paseo: makeSnapshotPaseo([
        { provider: "prov-a", models: [{ id: "m1" }] },
        { provider: "prov-b", models: [{ id: "m2" }] },
        { provider: "prov-c", models: [{ id: "tier-down" }] },
      ]),
      profile: "impl",
    });

    expect(res.ok).toBe(true);
    expect(res.decision?.actualProvider).toBe("prov-b/m2");
    expect(res.trace.find((t) => t.spec === "prov-a/m1")).toMatchObject({
      status: "eliminated",
      stage: 2,
      reason: "circuit_open",
    });
    failover.dispose();
  });

  it("enforces strict readonly capability guard against prompt_only providers and preserves native read-only modes", async () => {
    const bot = makeBotDefinition({
      id: "ro-guard-bot",
      ownerMemberId: "alex",
      provider: "prov-auto",
      model: "m1",
    });
    const makeModesPaseo = (
      list: Array<{
        provider: string;
        models: Array<{ id: string }>;
        modes: Array<{ id: string; isUnattended?: boolean; isReadonly?: boolean }>;
      }>,
    ) => ({
      providers: {
        snapshot: async () => ({
          entries: list.map((p) => ({
            provider: p.provider,
            enabled: true,
            status: "ready",
            models: p.models,
            modes: p.modes,
          })),
        }),
      },
    });

    const settings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "prov-auto/m1": makeCatalogEntry({ family: "fam-a", tiers: ["review"] }),
      "prov-ro/m2": makeCatalogEntry({ family: "fam-b", tiers: ["review"] }),
    };
    settings.tierModels.review = ["prov-auto/m1", "prov-ro/m2"];
    settings.readonlyGuardMode = "strict";

    const router = new ModelRouter({ getHostModelRoutingSettings: () => settings });
    const mixedPaseo = makeModesPaseo([
      {
        provider: "prov-auto",
        models: [{ id: "m1" }],
        modes: [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }],
      },
      {
        provider: "prov-ro",
        models: [{ id: "m2" }],
        modes: [
          { id: "read-only", isUnattended: true, isReadonly: true },
          { id: "full-access", isUnattended: true },
        ],
      },
    ]);

    // Strict mode eliminates prompt_only prov-auto/m1 and locks native read-only mode on prov-ro/m2
    const mixedRes = await router.resolvePreview({
      bot,
      paseo: mixedPaseo,
      profile: "review",
      readonly: true,
    });
    expect(mixedRes.ok).toBe(true);
    expect(mixedRes.decision?.actualProvider).toBe("prov-ro/m2");
    expect(mixedRes.decision?.modeId).toBe("read-only");
    expect(mixedRes.trace.find((t) => t.spec === "prov-auto/m1")).toMatchObject({
      status: "eliminated",
      stage: 1,
      reason: "readonly_unsupported",
    });

    // When only prompt_only candidates exist, strict mode returns readonly_unsupported
    const onlyAutoSettings = cloneDefaultHostModelRoutingSettings();
    onlyAutoSettings.catalog = {
      "prov-auto/m1": makeCatalogEntry({ family: "fam-a", tiers: ["review"] }),
    };
    onlyAutoSettings.tierModels.review = ["prov-auto/m1"];
    onlyAutoSettings.readonlyGuardMode = "strict";
    const blockedRes = await new ModelRouter({
      getHostModelRoutingSettings: () => onlyAutoSettings,
    }).resolvePreview({
      bot,
      paseo: makeModesPaseo([
        {
          provider: "prov-auto",
          models: [{ id: "m1" }],
          modes: [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }],
        },
      ]),
      profile: "review",
      readonly: true,
    });
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.failureReason).toBe("readonly_unsupported");

    // Explicit warn mode allows fallback with audit tag
    const warnSettings = { ...onlyAutoSettings, readonlyGuardMode: "warn" as const };
    const warnRes = await new ModelRouter({
      getHostModelRoutingSettings: () => warnSettings,
    }).resolvePreview({
      bot,
      paseo: makeModesPaseo([
        {
          provider: "prov-auto",
          models: [{ id: "m1" }],
          modes: [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }],
        },
      ]),
      profile: "review",
      readonly: true,
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.decision?.reason).toContain("readonly_warn:prov-auto/m1");

    // Explicit providerReadonlySupport override wins over snapshot modes
    const overrideSettings = {
      ...onlyAutoSettings,
      providerReadonlySupport: { "prov-auto": "tool_strip_enforced" as const },
    };
    const overrideRes = await new ModelRouter({
      getHostModelRoutingSettings: () => overrideSettings,
    }).resolvePreview({
      bot,
      paseo: makeModesPaseo([
        {
          provider: "prov-auto",
          models: [{ id: "m1" }],
          modes: [{ id: "auto" }, { id: "auto-review" }, { id: "full-access" }],
        },
      ]),
      profile: "review",
      readonly: true,
    });
    expect(overrideRes.ok).toBe(true);
    expect(overrideRes.decision?.actualProvider).toBe("prov-auto/m1");
  });

  it("matches L3 scenarios deterministically (explicit > recipe@vN > tag), merges caps/readonly/heterogeneous, and orders thinkingOptionId per Decision 2B", async () => {
    const bot = makeBotDefinition({ id: "scenario-bot", ownerMemberId: "alex" });
    const settings = cloneDefaultHostModelRoutingSettings();
    settings.catalog = {
      "prov-a/general": makeCatalogEntry({
        family: "fam-a",
        tiers: ["standard"],
        caps: { tools: true, coding: true },
        thinkingOptionId: "low",
      }),
      "prov-b/vision-fast": makeCatalogEntry({
        family: "fam-b",
        tiers: ["standard"],
        caps: { tools: true, vision: true, computerUse: true },
        thinkingOptionId: "low",
      }),
      "prov-c/copywriter": makeCatalogEntry({
        family: "fam-c",
        tiers: ["standard"],
        caps: { tools: true, chineseCopy: true },
        thinkingOptionId: "low",
      }),
    };
    settings.tierModels.standard = ["prov-a/general", "prov-b/vision-fast", "prov-c/copywriter"];
    settings.presets.impl = {
      ...settings.presets.impl!,
      thinkingOptionId: "high",
      readonly: false,
    };
    settings.scenarios = {
      "ui-visual-qa": {
        id: "ui-visual-qa",
        enabled: true,
        matchRecipes: ["cto-ui-visual-qa"],
        matchTags: ["visual"],
        preferredModels: ["prov-b/vision-fast"],
        requiredCaps: ["vision", "computerUse"],
        readonly: true,
        thinkingOptionId: "medium",
      },
      "b2b-content-ops": {
        id: "b2b-content-ops",
        enabled: true,
        matchRecipes: ["cmo-b2b-copy"],
        matchTags: ["copy"],
        preferredModels: ["prov-c/copywriter"],
        requiredCaps: ["chineseCopy"],
      },
    };

    const router = new ModelRouter({ getHostModelRoutingSettings: () => settings });
    const paseo = makeSnapshotPaseo([
      {
        provider: "prov-a",
        models: [
          {
            id: "general",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
      {
        provider: "prov-b",
        models: [
          {
            id: "vision-fast",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "XHigh" },
            ],
          },
        ],
      },
      { provider: "prov-c", models: [{ id: "copywriter" }] },
    ]);

    // 1. Recipe match strips @vN suffix, prepends preferredModels with source="scenario", merges caps & readonly, and scenario thinking beats catalog/preset
    const recipeRes = await router.resolvePreview({
      bot,
      paseo,
      profile: "impl",
      recipeId: "cto-ui-visual-qa@v2",
    });
    expect(recipeRes.ok).toBe(true);
    expect(recipeRes.decision?.actualProvider).toBe("prov-b/vision-fast");
    expect(recipeRes.decision?.readonly).toBe(true);
    expect(recipeRes.decision?.thinkingOptionId).toBe("medium");
    expect(recipeRes.decision?.reason).toContain("scenario:ui-visual-qa");
    expect(recipeRes.trace.find((t) => t.spec === "prov-b/vision-fast")?.source).toBe("scenario");
    expect(recipeRes.trace.find((t) => t.spec === "prov-a/general")).toMatchObject({
      status: "eliminated",
      stage: 1,
      reason: "missing_caps",
    });

    // 2. Explicit thinkingOptionId overrides scenario thinkingOptionId
    const explicitThinkRes = await router.resolvePreview({
      bot,
      paseo,
      profile: "impl",
      recipeId: "cto-ui-visual-qa@v2",
      explicitThinkingOptionId: "xhigh",
    });
    expect(explicitThinkRes.ok).toBe(true);
    expect(explicitThinkRes.decision?.thinkingOptionId).toBe("xhigh");

    // 3. Explicit scenario overrides recipe match
    const explicitScenarioRes = await router.resolvePreview({
      bot,
      paseo,
      profile: "impl",
      scenario: "b2b-content-ops",
      recipeId: "cto-ui-visual-qa@v2",
    });
    expect(explicitScenarioRes.ok).toBe(true);
    expect(explicitScenarioRes.decision?.actualProvider).toBe("prov-c/copywriter");
    expect(explicitScenarioRes.decision?.reason).toContain("scenario:b2b-content-ops");

    // 4. Tag match when no explicit scenario or matching recipe
    const tagRes = await router.resolvePreview({
      bot,
      paseo,
      profile: "impl",
      labels: { tags: "frontend, copy" },
    });
    expect(tagRes.ok).toBe(true);
    expect(tagRes.decision?.actualProvider).toBe("prov-c/copywriter");
    expect(tagRes.decision?.reason).toContain("scenario:b2b-content-ops");

    // 5. Unknown explicit scenario falls back cleanly to L2 tierModels without throwing
    const unknownRes = await router.resolvePreview({
      bot,
      paseo,
      profile: "impl",
      scenario: "does-not-exist",
    });
    expect(unknownRes.ok).toBe(true);
    expect(unknownRes.decision?.actualProvider).toBe("prov-a/general");
    expect(unknownRes.decision?.reason).toContain("scenario_unknown:does-not-exist");
  });

  it("blocks mixed-mode readonly coercion (bypass A), omits undefined mode fallback on readonly (bypass B), and marks out-of-tier preset.primary as sameTier=false", async () => {
    const bot = makeBotDefinition({ id: "round2-bot", ownerMemberId: "alex" });

    // Bypass A (unit): evaluateUnattendedChildModeGuard never coerces readonly dispatch to writable unattended mode
    const guardRes = evaluateUnattendedChildModeGuard({
      writePolicy: "safe-auto",
      guardAction: "coerce",
      requestedModeId: "default",
      readonly: true,
      capabilities: {
        defaultModeId: "default",
        modes: [
          { id: "default", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
      },
    });
    expect(guardRes.outcome).toBe("block");
    expect(guardRes.reason).toBe("readonly_requires_readonly_mode");

    // allowInteractiveOverride / guardAction="off" / writePolicy="confirm" are NOT falsely blocked
    const overrideAllowRes = evaluateUnattendedChildModeGuard({
      writePolicy: "safe-auto",
      guardAction: "coerce",
      requestedModeId: "default",
      allowInteractiveOverride: true,
      readonly: true,
      capabilities: {
        defaultModeId: "default",
        modes: [
          { id: "default", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
      },
    });
    expect(overrideAllowRes).toMatchObject({
      outcome: "pass",
      reason: "allow_interactive_override",
    });

    const offGuardRes = evaluateUnattendedChildModeGuard({
      writePolicy: "safe-auto",
      guardAction: "off",
      requestedModeId: "default",
      readonly: true,
      capabilities: {
        defaultModeId: "default",
        modes: [
          { id: "default", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
      },
    });
    expect(offGuardRes).toMatchObject({ outcome: "pass", reason: "guard_off" });

    const confirmRes = evaluateUnattendedChildModeGuard({
      writePolicy: "confirm",
      guardAction: "coerce",
      requestedModeId: "default",
      readonly: true,
      capabilities: {
        defaultModeId: "default",
        modes: [
          { id: "default", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
      },
    });
    expect(confirmRes.outcome).toBe("warn");

    // Bypass A (Stage 1): mixed-mode provider without native readonly mode is rejected as readonly_unsupported
    const mixedSettings = cloneDefaultHostModelRoutingSettings();
    mixedSettings.catalog = {
      "prov-mixed/m1": makeCatalogEntry({ family: "fam-m", tiers: ["review"] }),
      "prov-ro/m2": makeCatalogEntry({ family: "fam-r", tiers: ["review"] }),
    };
    mixedSettings.tierModels.review = ["prov-mixed/m1", "prov-ro/m2"];
    const mixedPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            {
              provider: "prov-mixed",
              enabled: true,
              status: "ready",
              defaultModeId: "default",
              models: [{ id: "m1" }],
              modes: [
                { id: "default", isUnattended: false },
                { id: "full-access", isUnattended: true },
              ],
            },
            {
              provider: "prov-ro",
              enabled: true,
              status: "ready",
              models: [{ id: "m2" }],
              modes: [
                { id: "read-only", isUnattended: true, isReadonly: true },
                { id: "full-access", isUnattended: true },
              ],
            },
          ],
        }),
      },
    };
    const mixedRoute = await new ModelRouter({
      getHostModelRoutingSettings: () => mixedSettings,
    }).resolvePreview({
      bot,
      paseo: mixedPaseo,
      profile: "review",
      readonly: true,
    });
    expect(mixedRoute.ok).toBe(true);
    expect(mixedRoute.decision?.actualProvider).toBe("prov-ro/m2");
    expect(mixedRoute.trace.find((t) => t.spec === "prov-mixed/m1")).toMatchObject({
      status: "eliminated",
      stage: 1,
      reason: "readonly_unsupported",
    });

    // Bypass B: adaptProviderParams omits undefined fallback from modeCandidates when enforcing readonly mode
    const adapted = adaptProviderParams({
      providerSpec: "prov-ro/m2",
      requestedModeId: null,
      writePolicy: "safe-auto",
      unattendedGuardAction: "coerce",
      readonly: true,
      catalog: [],
      modeCapabilities: {
        defaultModeId: "full-access",
        modes: [
          { id: "read-only", isUnattended: true, isReadonly: true },
          { id: "plan", isUnattended: false },
          { id: "full-access", isUnattended: true },
        ],
      },
    });
    expect(adapted.modeCandidates).toEqual(["read-only", "plan"]);
    expect(adapted.modeCandidates).not.toContain(undefined);

    // MEDIUM-1: cross-tier L3 scenario override marks old lower-tier preset.primary as sameTier=false
    const crossTierSettings = cloneDefaultHostModelRoutingSettings();
    crossTierSettings.catalog = {
      "prov-std/primary": makeCatalogEntry({ family: "alpha", tiers: ["standard"] }),
      "prov-rev/native": makeCatalogEntry({ family: "beta", tiers: ["review"] }),
    };
    crossTierSettings.tierModels = {
      fast: [],
      standard: ["prov-std/primary"],
      plan: [],
      review: ["prov-rev/native"],
      max: [],
    };
    crossTierSettings.presets.impl = {
      ...crossTierSettings.presets.impl!,
      primary: "prov-std/primary",
      tier: "standard",
    };
    crossTierSettings.scenarios = {
      "cross-review": {
        id: "cross-review",
        enabled: true,
        matchRecipes: [],
        matchTags: [],
        tier: "review",
        preferredModels: [],
        requiredCaps: [],
      },
    };
    const crossTierRes = await new ModelRouter({
      getHostModelRoutingSettings: () => crossTierSettings,
    }).resolvePreview({
      bot,
      paseo: makeSnapshotPaseo([
        { provider: "prov-std", models: [{ id: "primary" }] },
        { provider: "prov-rev", models: [{ id: "native" }] },
      ]),
      profile: "impl",
      scenario: "cross-review",
    });
    expect(crossTierRes.ok).toBe(true);
    expect(crossTierRes.decision?.actualProvider).toBe("prov-rev/native");
    const oldPrimaryTrace = crossTierRes.trace.find((t) => t.spec === "prov-std/primary");
    expect(oldPrimaryTrace?.sameTier).toBe(false);
  });
});
