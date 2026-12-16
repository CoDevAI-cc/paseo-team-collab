import { describe, expect, it, vi } from "vitest";
import {
  buildBotModelSubmitPayload,
  detectBotThreadModelDrift,
  extractProviderSnapshotEntries,
  filterProviderModels,
  findProviderModelOption,
  formatBotModelSummary,
  mapAvailableProvidersToCatalog,
  mapProviderSnapshotToCatalog,
  normalizeProviderModelOptions,
  readProviderCatalogFromApi,
  resolveHostSwitchModelState,
  resolveNextThinkingOptionId,
  resolveProviderSelectionTransition,
  type BotProviderCatalogEntry,
  type RawHostProviderSnapshot,
} from "../shared/bot-model-picker.js";
import { splitBotProviderSpec } from "../shared/bots.js";

const SAMPLE_CATALOG: readonly BotProviderCatalogEntry[] = [
  {
    provider: "antigravity",
    label: "Antigravity",
    available: true,
    shownModels: ["gemini-4-hydrogen", "gemini-4-carbon"],
    models: ["gemini-3-pro", "claude-sonnet-5-5", "gemini-4-carbon", "gemini-4-hydrogen"],
    modelOptions: [
      { id: "gemini-3-pro", label: "Gemini 3 Pro", legacy: true },
      { id: "hidden-internal", label: "Hidden Internal", isSelectable: false },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      {
        id: "gemini-4-carbon",
        label: "Gemini 4 Carbon",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
        ],
        defaultThinkingOptionId: "high",
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra" },
        ],
      },
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        isDefault: true,
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
      { id: "gemini-4-neon", label: "Duplicate Should Be Ignored" },
    ],
  },
  {
    provider: "opencode",
    label: "OpenCode",
    available: true,
    models: ["opencode/deepseek-v4.1-flash-free", "custom/gemini-pro"],
    modelOptions: [
      {
        id: "opencode/deepseek-v4.1-flash-free",
        label: "DeepSeek V4.1 Flash",
        description: "Fast reasoning OpenCode tier",
        thinkingOptions: [
          { id: "low", label: "low" },
          { id: "high", label: "high" },
        ],
      },
      {
        id: "custom/gemini-pro",
        label: "Gemini-Pro",
      },
    ],
  },
  {
    provider: "claude",
    label: "Claude",
    available: false,
    models: ["claude-sonnet-4-5"],
  },
];

describe("shared/bot-model-picker helpers", () => {
  it("normalizes, filters isSelectable=false, dedupes, and sorts default -> shownModels -> non-legacy -> label", () => {
    const normalized = normalizeProviderModelOptions(SAMPLE_CATALOG[0]);
    expect(normalized.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-hydrogen",
      "gemini-4-carbon",
      "claude-sonnet-5-5",
      "gemini-3-pro",
    ]);

    const minimalFallback = normalizeProviderModelOptions({
      provider: "glm",
      available: true,
      models: ["glm-5.4", "glm-5.3-flash", "glm-5.4"],
    });
    expect(minimalFallback.map((m) => m.id)).toEqual(["glm-5.3-flash", "glm-5.4"]);

    const messyThinking = normalizeProviderModelOptions({
      provider: "custom",
      available: true,
      models: [],
      modelOptions: [
        {
          id: "m1",
          thinkingOptions: [
            { id: "high", label: "   ", description: "  Deep pass  " },
            { id: "none", label: undefined as never, description: "   " },
          ],
        },
      ],
    });
    expect(messyThinking[0]?.thinkingOptions).toEqual([
      { id: "high", label: "high", description: "Deep pass" },
      { id: "none", label: "none" },
    ]);
  });

  it("filters legacy models by default while pinning selected legacy model and supporting cross-legacy search", () => {
    const defaultView = filterProviderModels({
      entry: SAMPLE_CATALOG[0],
      selectedModelId: "gemini-4-hydrogen",
      searchQuery: "",
      showLegacy: false,
    });
    expect(defaultView.totalCount).toBe(5);
    expect(defaultView.hiddenLegacyCount).toBe(1);
    expect(defaultView.visible.map((m) => m.id)).not.toContain("gemini-3-pro");

    // Selected legacy model stays visible even when showLegacy is false
    const pinnedLegacy = filterProviderModels({
      entry: SAMPLE_CATALOG[0],
      selectedModelId: "gemini-3-pro",
      searchQuery: "",
      showLegacy: false,
    });
    expect(pinnedLegacy.selectedIsLegacy).toBe(true);
    expect(pinnedLegacy.hiddenLegacyCount).toBe(0);
    expect(pinnedLegacy.visible.map((m) => m.id)).toContain("gemini-3-pro");

    // Non-empty search searches id, label, and description including legacy models
    const legacySearch = filterProviderModels({
      entry: SAMPLE_CATALOG[0],
      searchQuery: "3 pro",
      showLegacy: false,
    });
    expect(legacySearch.visible.map((m) => m.id)).toEqual(["gemini-3-pro"]);

    const customMissing = filterProviderModels({
      entry: SAMPLE_CATALOG[0],
      selectedModelId: "experimental/custom-x",
    });
    expect(customMissing.hasSelectedCustomModel).toBe(true);
  });

  it("validates thinking options, handles provider transitions, and resolves host switches without dropping editing configs", () => {
    expect(
      resolveNextThinkingOptionId({
        nextProvider: "antigravity",
        nextModel: "gemini-4-hydrogen",
        currentThinkingOptionId: "xhigh",
        catalog: SAMPLE_CATALOG,
      }),
    ).toBe("xhigh");

    // Incompatible thinking level clears cleanly
    expect(
      resolveNextThinkingOptionId({
        nextProvider: "antigravity",
        nextModel: "claude-sonnet-5-5",
        currentThinkingOptionId: "xhigh",
        catalog: SAMPLE_CATALOG,
      }),
    ).toBeNull();

    const switchedProvider = resolveProviderSelectionTransition({
      prevProvider: "antigravity",
      prevModel: "gemini-4-hydrogen",
      prevThinkingOptionId: "xhigh",
      nextProvider: "opencode",
      catalog: SAMPLE_CATALOG,
    });
    expect(switchedProvider).toEqual({
      provider: "opencode",
      model: "opencode/deepseek-v4.1-flash-free",
      thinkingOptionId: null,
    });

    // Editing preserves unavailable provider/model; Create clears mismatched choices across host switch
    expect(
      resolveHostSwitchModelState({
        isEditing: true,
        provider: "claude",
        model: "claude-sonnet-4-5",
        thinkingOptionId: "high",
        nextCatalog: SAMPLE_CATALOG,
      }),
    ).toEqual({
      provider: "claude",
      model: "claude-sonnet-4-5",
      thinkingOptionId: "high",
    });

    expect(
      resolveHostSwitchModelState({
        isEditing: false,
        provider: "claude",
        model: "claude-sonnet-4-5",
        thinkingOptionId: "high",
        nextCatalog: SAMPLE_CATALOG,
      }),
    ).toEqual({
      provider: null,
      model: null,
      thinkingOptionId: null,
    });

    expect(
      resolveHostSwitchModelState({
        isEditing: false,
        provider: "antigravity",
        model: "nonexistent-model",
        thinkingOptionId: "xhigh",
        nextCatalog: SAMPLE_CATALOG,
      }),
    ).toEqual({
      provider: "antigravity",
      model: null,
      thinkingOptionId: null,
    });
  });

  it("preserves slash-containing model IDs, formats readable labels, and prevents orphan payloads", () => {
    expect(splitBotProviderSpec("opencode", "opencode/deepseek-v4.1-flash-free")).toEqual({
      provider: "opencode",
      model: "opencode/deepseek-v4.1-flash-free",
    });
    expect(splitBotProviderSpec("opencode/custom/gemini-pro")).toEqual({
      provider: "opencode",
      model: "custom/gemini-pro",
    });

    expect(
      buildBotModelSubmitPayload({
        mode: "custom",
        provider: "opencode",
        model: "custom/gemini-pro",
        thinkingOptionId: "",
        isEditing: true,
      }),
    ).toEqual({
      provider: "opencode",
      model: "custom/gemini-pro",
      thinkingOptionId: null,
    });

    // Prevents orphan model/thinking when provider is empty or auto mode is selected
    expect(
      buildBotModelSubmitPayload({
        mode: "custom",
        provider: "",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        isEditing: false,
      }),
    ).toEqual({});

    expect(
      buildBotModelSubmitPayload({
        mode: "auto",
        provider: "antigravity",
        model: "gemini-4-neon",
        thinkingOptionId: "high",
        isEditing: true,
      }),
    ).toEqual({
      provider: null,
      model: null,
      thinkingOptionId: null,
    });

    expect(
      formatBotModelSummary({
        provider: null,
        catalog: SAMPLE_CATALOG,
        defaultLabel: "Host default",
      }),
    ).toBe("Host default");
    expect(
      formatBotModelSummary({
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        thinkingOptionId: "xhigh",
        catalog: SAMPLE_CATALOG,
      }),
    ).toBe("Antigravity · Gemini 4 Hydrogen (Extra)");
    expect(
      formatBotModelSummary({
        provider: "glm_acp_agent",
        model: "glm-5.4",
        thinkingOptionId: "very_high",
        catalog: [],
      }),
    ).toBe("Glm Acp Agent · glm-5.4 (Very High)");

    expect(
      findProviderModelOption(SAMPLE_CATALOG, "opencode", "opencode/deepseek-v4.1-flash-free")?.id,
    ).toBe("opencode/deepseek-v4.1-flash-free");
  });

  it("detects live thread model drift cleanly across auto, custom, slash IDs, provider-less, and thinking options", () => {
    const ctoCatalog: readonly BotProviderCatalogEntry[] = [
      {
        provider: "antigravity",
        label: "Antigravity",
        available: true,
        models: ["gemini-4-neon"],
        modelOptions: [
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
        ],
      },
      {
        provider: "opencode",
        label: "OpenCode",
        available: true,
        models: ["opencode/subq-savant-1.4-free"],
        modelOptions: [
          {
            id: "opencode/subq-savant-1.4-free",
            label: "SubQ Savant 1.4 Free",
          },
        ],
      },
    ];

    // 1. Bot configured on Host default ("auto") never drifts even if thread runs a resolved model
    expect(
      detectBotThreadModelDrift({
        configuredProvider: null,
        configuredModel: null,
        liveProvider: "opencode",
        liveModel: "opencode/subq-savant-1.4-free",
        catalog: ctoCatalog,
        defaultLabel: "Host default",
      }),
    ).toEqual({
      drifted: false,
      configuredSummary: null,
      liveSummary: null,
    });

    // 2. Missing live telemetry never false-triggers
    expect(
      detectBotThreadModelDrift({
        configuredProvider: "antigravity",
        configuredModel: "gemini-4-neon",
        liveProvider: null,
        liveModel: null,
        catalog: ctoCatalog,
      }),
    ).toEqual({
      drifted: false,
      configuredSummary: null,
      liveSummary: null,
    });

    // 3. Matching provider + slash model ID (both split and legacy composite spec)
    expect(
      detectBotThreadModelDrift({
        configuredProvider: "opencode/opencode/subq-savant-1.4-free",
        liveProvider: "opencode",
        liveModel: "opencode/subq-savant-1.4-free",
        catalog: ctoCatalog,
      }).drifted,
    ).toBe(false);

    // 4. Configured antigravity/gemini-4-neon vs live opencode/subq-savant-1.4-free -> drift
    expect(
      detectBotThreadModelDrift({
        configuredProvider: "antigravity",
        configuredModel: "gemini-4-neon",
        configuredThinkingOptionId: "xhigh",
        liveProvider: "opencode",
        liveModel: "opencode/subq-savant-1.4-free",
        liveThinkingOptionId: null,
        catalog: ctoCatalog,
      }),
    ).toEqual({
      drifted: true,
      configuredSummary: "Antigravity · Gemini 4 Neon (Extra High)",
      liveSummary: "OpenCode · SubQ Savant 1.4 Free",
    });

    // 5. Provider-less live model uses model string/label directly instead of falling back to "Host default"
    expect(
      detectBotThreadModelDrift({
        configuredProvider: "antigravity",
        configuredModel: "gemini-4-neon",
        liveProvider: null,
        liveModel: "subq-savant-1.4-free",
        catalog: ctoCatalog,
        defaultLabel: "Host default",
      }),
    ).toEqual({
      drifted: true,
      configuredSummary: "Antigravity · Gemini 4 Neon",
      liveSummary: "subq-savant-1.4-free",
    });

    // 6. Thinking depth mismatch drifts only when live thinking depth is reported and differs
    expect(
      detectBotThreadModelDrift({
        configuredProvider: "antigravity",
        configuredModel: "gemini-4-neon",
        configuredThinkingOptionId: "xhigh",
        liveProvider: "antigravity",
        liveModel: "gemini-4-neon",
        liveThinkingOptionId: "medium",
        catalog: ctoCatalog,
      }),
    ).toEqual({
      drifted: true,
      configuredSummary: "Antigravity · Gemini 4 Neon (Extra High)",
      liveSummary: "Antigravity · Gemini 4 Neon (Medium)",
    });

    expect(
      detectBotThreadModelDrift({
        configuredProvider: "antigravity",
        configuredModel: "gemini-4-neon",
        configuredThinkingOptionId: "xhigh",
        liveProvider: "antigravity",
        liveModel: "gemini-4-neon",
        liveThinkingOptionId: null,
        catalog: ctoCatalog,
      }).drifted,
    ).toBe(false);
  });

  it("decodes wire compactSnapshot with thinkingSets, bounds refresh/waitForReady timeouts, and falls back to listAvailable", async () => {
    const wireSnapshot: RawHostProviderSnapshot = {
      entries: [],
      compactSnapshot: {
        thinkingSets: [
          {
            options: [
              { id: "low", label: "Low" },
              { id: "xhigh", label: "Extra High", isDefault: true },
            ],
            defaultOptionId: "xhigh",
          },
        ],
        entries: [
          {
            provider: "antigravity",
            label: "Antigravity",
            status: "ready",
            enabled: true,
            models: [
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                isDefault: true,
                thinkingSet: 0,
              },
            ],
          },
          {
            provider: "codex",
            label: "Codex",
            status: "unavailable",
            enabled: false,
            models: [],
          },
        ],
      },
    };

    const extracted = extractProviderSnapshotEntries(wireSnapshot);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]?.models?.[0]?.thinkingOptions).toEqual([
      { id: "low", label: "Low" },
      { id: "xhigh", label: "Extra High", isDefault: true },
    ]);
    expect(extracted[0]?.models?.[0]?.defaultThinkingOptionId).toBe("xhigh");

    const catalog = mapProviderSnapshotToCatalog(wireSnapshot);
    expect(catalog.map((c) => ({ provider: c.provider, available: c.available }))).toEqual([
      { provider: "antigravity", available: true },
      { provider: "codex", available: false },
    ]);
    expect(catalog[0]?.modelOptions?.[0]?.thinkingOptions?.map((o) => o.id)).toEqual([
      "low",
      "xhigh",
    ]);
    expect(catalog[0]?.modelOptions?.[0]?.defaultThinkingOptionId).toBe("xhigh");

    expect(
      mapAvailableProvidersToCatalog([
        { provider: "antigravity", available: true },
        { provider: "claude", available: false, error: "CLI missing" },
      ]),
    ).toEqual([
      { provider: "antigravity", available: true, modelOptions: [], models: [] },
      {
        provider: "claude",
        available: false,
        error: "CLI missing",
        modelOptions: [],
        models: [],
      },
    ]);

    vi.useFakeTimers();
    try {
      // Never-resolving refresh() must time out cleanly and read wire compactSnapshot
      const slowRefreshPromise = readProviderCatalogFromApi(
        {
          refresh: () => new Promise(() => {}),
          snapshot: async () => wireSnapshot,
        },
        { refresh: true, refreshTimeoutMs: 5_000 },
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const refreshedCatalog = await slowRefreshPromise;
      expect(refreshedCatalog.map((c) => c.provider)).toEqual(["antigravity", "codex"]);

      // Never-resolving waitForReady() must settle cleanly within waitForReadyTimeoutMs
      const slowWaitPromise = readProviderCatalogFromApi(
        {
          refresh: async () => ({ acknowledged: true }),
          snapshot: async () => ({
            entries: [{ provider: "pi", status: "loading", enabled: true, models: [] }],
          }),
          waitForReady: () => new Promise(() => {}),
        },
        { refresh: true, waitForReadyTimeoutMs: 3_500 },
      );
      await vi.advanceTimersByTimeAsync(3_500);
      const waitCatalog = await slowWaitPromise;
      expect(waitCatalog.map((c) => c.provider)).toEqual(["pi"]);
    } finally {
      vi.useRealTimers();
    }

    // Empty or rejecting snapshot() falls back to listAvailable()
    const fallbackFromEmpty = await readProviderCatalogFromApi({
      snapshot: async () => ({ entries: [] }),
      listAvailable: async () => ({
        providers: [{ provider: "antigravity", available: true }],
      }),
    });
    expect(fallbackFromEmpty.map((c) => c.provider)).toEqual(["antigravity"]);

    const fallbackFromError = await readProviderCatalogFromApi({
      snapshot: async () => {
        throw new Error("socket closed");
      },
      listAvailable: async () => ({
        providers: [{ provider: "glm-acp-agent", available: true }],
      }),
    });
    expect(fallbackFromError.map((c) => c.provider)).toEqual(["glm-acp-agent"]);
  });
});
