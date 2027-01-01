import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import {
  buildShowcaseModelRoutingPoolInspect,
  buildShowcaseModelRoutingPreview,
  SHOWCASE_HOST_MODEL_ROUTING_SETTINGS,
} from "../preview/showcase.js";
import { ModelRoutingPreviewBar } from "../client/model-routing-preview-bar.js";
import { toggleCatalogEntryTier } from "../client/model-routing-pool-editor.js";
import { recommendModelPool } from "../server/model-pool-recommender.js";
import {
  cloneDefaultHostModelRoutingSettings,
  HostModelRoutingSettingsSchema,
  type HostModelRoutingSettings,
  type TeamCollabModelRoutingPoolInspectInput,
  type TeamCollabModelRoutingPoolInspectOutput,
  type TeamCollabModelRoutingPreviewInput,
  type TeamCollabModelRoutingPreviewOutput,
} from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  findByTestIdUnique,
  restorePlatformAndWindow,
  setPlatformOs,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function lookupLocale(
  dict: Record<string, unknown>,
  key: string,
  params?: Record<string, string | number>,
): string {
  const parts = key.split(".");
  let cursor: unknown = dict;
  parts.forEach((part) => {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      cursor = key;
    }
  });
  let text = typeof cursor === "string" ? cursor : key;
  if (params) {
    Object.entries(params).forEach(([k, v]) => {
      text = text.replaceAll(`{{${k}}}`, String(v));
    });
  }
  return text;
}

const stableT = (key: string, params?: Record<string, string | number>) =>
  lookupLocale(enMessages as Record<string, unknown>, key, params);

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  useRpc: () => async () => ({}),
  useTranslation: () => ({ t: stableT, locale: "en" }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name ?? ""}` }),
    SettingsCard: ({ children }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, { testID: "settings-card" }, children),
    SettingsRow: ({
      label,
      hint,
      children,
      testID,
    }: {
      label: string;
      hint?: string;
      children?: React.ReactNode;
      testID?: string;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID },
        ReactMod.createElement(RnMod.Text, null, label),
        hint ? ReactMod.createElement(RnMod.Text, null, hint) : null,
        children ?? null,
      ),
    SettingsSection: ({
      title,
      info,
      children,
    }: {
      title: string;
      info?: string;
      children?: React.ReactNode;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID: "settings-section" },
        ReactMod.createElement(RnMod.Text, null, title),
        info ? ReactMod.createElement(RnMod.Text, null, info) : null,
        children,
      ),
    SettingsSelect: ({
      label,
      value,
      options,
      disabled,
      testID,
      onValueChange,
    }: {
      label: string;
      value: string;
      options: readonly { label: string; value: string }[];
      disabled?: boolean;
      testID?: string;
      onValueChange(next: string): void;
    }) =>
      ReactMod.createElement(
        RnMod.Pressable,
        {
          testID,
          disabled,
          onPress: () => {
            if (!disabled && options.length > 0) {
              const idx = options.findIndex((o) => o.value === value);
              const nextOpt = options[(idx + 1) % options.length]!;
              onValueChange(nextOpt.value);
            }
          },
        },
        ReactMod.createElement(RnMod.Text, null, `${label}:${value}`),
      ),
    SettingsSwitch: ({
      label,
      value,
      disabled,
      testID,
      onValueChange,
    }: {
      label: string;
      value: boolean;
      disabled?: boolean;
      testID?: string;
      onValueChange(next: boolean): void;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        { style: { flexDirection: "row", alignItems: "center" } },
        ReactMod.createElement(RnMod.Text, null, label),
        ReactMod.createElement(RnMod.Switch, {
          testID,
          value,
          disabled,
          onValueChange,
        }),
      ),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
  };
});

import { ModelRoutingSettingsSection } from "../client/model-routing-settings-section.js";

const DESKTOP_LAYOUT: PluginHostProps["layout"] = {
  compact: false,
  platform: "web",
} as PluginHostProps["layout"];

const MOBILE_IOS_LAYOUT: PluginHostProps["layout"] = {
  compact: true,
  platform: "ios",
} as PluginHostProps["layout"];

function getAllText(node: TestRenderer.ReactTestInstance): string {
  return collectTextContent(node).join(" ");
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ModelRoutingSettingsSection (3-block productized UI)", () => {
  afterEach(() => {
    vi.useRealTimers();
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    vi.clearAllMocks();
  });

  it("renders all three blocks (preview bar, model pool, tier queues & 8 stages) and only calls refresh:true on explicit Re-detect", async () => {
    const inspectMock = vi.fn(async (_input: TeamCollabModelRoutingPoolInspectInput) =>
      buildShowcaseModelRoutingPoolInspect(),
    );
    const previewMock = vi.fn(async (input: TeamCollabModelRoutingPreviewInput) =>
      buildShowcaseModelRoutingPreview(input),
    );
    const initial = structuredClone(SHOWCASE_HOST_MODEL_ROUTING_SETTINGS);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostId="mac-studio-01"
          hostModelRoutingSettings={initial}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
          inspectPoolOverride={inspectMock}
          previewRoutingOverride={previewMock}
        />,
      );
      await Promise.resolve();
    });

    // Initial expand loads cached inspect with refresh: false ONLY
    expect(inspectMock).toHaveBeenCalledTimes(1);
    expect(inspectMock).toHaveBeenLastCalledWith({ refresh: false });

    // All three blocks present
    expect(tree.root.findAllByProps({ testID: "model-routing-preview-bar" })).toHaveLength(1);
    expect(tree.root.findAllByProps({ testID: "model-routing-pool-section" })).toHaveLength(1);
    expect(
      tree.root.findAllByProps({ testID: "model-routing-orchestration-section" }),
    ).toHaveLength(1);

    // All 8 built-in stage presets including coordinator are rendered
    for (const stage of [
      "coordinator",
      "plan",
      "architect",
      "review",
      "impl",
      "scout",
      "scheduled",
      "peak",
    ]) {
      expect(findByTestIdUnique(tree.root, `model-routing-preset-tab-${stage}`)).toBeDefined();
    }

    // Explicit Re-detect triggers refresh: true
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-pool-redetect-btn").props.onPress();
      await Promise.resolve();
    });
    expect(inspectMock).toHaveBeenCalledTimes(2);
    expect(inspectMock).toHaveBeenLastCalledWith({ refresh: true });

    // Switch Block ② to Tier queues view and reorder a model
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-orchestration-view-tiers").props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: "model-routing-tier-queue-panel" })).toHaveLength(1);
    const firstRowBefore = getAllText(
      findByTestIdUnique(tree.root, "model-routing-tier-queue-row-0"),
    );
    expect(firstRowBefore).toContain("acme-cloud/nova-pro");
    await act(async () => {
      findByTestIdUnique(
        tree.root,
        "model-routing-tier-queue-down-acme-cloud_nova-pro",
      ).props.onPress();
    });
    const firstRowAfter = getAllText(
      findByTestIdUnique(tree.root, "model-routing-tier-queue-row-0"),
    );
    expect(firstRowAfter).toContain("acme-code/atlas-std");

    await act(async () => tree.unmount());
  });

  it("blocks saving when softConcurrencyLimit > hardConcurrencyLimit and allows saving once fixed", async () => {
    const initial = structuredClone(SHOWCASE_HOST_MODEL_ROUTING_SETTINGS);
    const onSave = vi.fn(async (_next: HostModelRoutingSettings) => true);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={initial}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={onSave}
          inspectPoolOverride={async () => buildShowcaseModelRoutingPoolInspect()}
          previewRoutingOverride={async (input) => buildShowcaseModelRoutingPreview(input)}
        />,
      );
      await Promise.resolve();
    });

    const safeSpec = "acme-cloud_nova-pro";
    await act(async () => {
      findByTestIdUnique(tree.root, `model-routing-pool-adv-toggle-${safeSpec}`).props.onPress();
    });

    // Set soft=5, hard=3 -> invalid
    await act(async () => {
      findByTestIdUnique(tree.root, `model-routing-pool-soft-${safeSpec}`).props.onChangeText("5");
      findByTestIdUnique(tree.root, `model-routing-pool-hard-${safeSpec}`).props.onChangeText("3");
    });

    // Inline error appears on card
    expect(
      getAllText(findByTestIdUnique(tree.root, `model-routing-pool-card-${safeSpec}`)),
    ).toContain("Soft limit cannot exceed hard limit");

    // Save is blocked with validation banner
    await act(async () => {
      await findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(getAllText(findByTestIdUnique(tree.root, "model-routing-validation-error"))).toContain(
      "acme-cloud/nova-pro",
    );

    // Fix soft=2 <= hard=3 -> save succeeds
    await act(async () => {
      findByTestIdUnique(tree.root, `model-routing-pool-soft-${safeSpec}`).props.onChangeText("2");
    });
    await act(async () => {
      await findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0].catalog["acme-cloud/nova-pro"]?.softConcurrencyLimit).toBe(2);
    expect(onSave.mock.calls[0]![0].catalog["acme-cloud/nova-pro"]?.hardConcurrencyLimit).toBe(3);

    await act(async () => tree.unmount());
  });

  it("syncs tiers, legacy tier=tiers[0], and tierModels when toggling multi-tier chips on a model card", async () => {
    const initial = cloneDefaultHostModelRoutingSettings();
    initial.catalog = {
      "acme-cloud/nova-pro": {
        enabled: true,
        family: "nova",
        tier: "standard",
        tiers: ["standard"],
        caps: { tools: true },
        excludePresets: [],
        source: "auto",
      },
    };
    initial.tierModels.standard = ["acme-cloud/nova-pro"];

    const onSave = vi.fn(async (_next: HostModelRoutingSettings) => true);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={initial}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={onSave}
          inspectPoolOverride={async () => buildShowcaseModelRoutingPoolInspect()}
          previewRoutingOverride={async (input) => buildShowcaseModelRoutingPreview(input)}
        />,
      );
      await Promise.resolve();
    });

    const safeSpec = "acme-cloud_nova-pro";
    // Check `plan` and `review`, then uncheck `standard` -> tiers becomes ["plan", "review"], tier="plan"
    await act(async () => {
      findByTestIdUnique(tree.root, `model-routing-pool-tier-${safeSpec}-plan`).props.onPress();
      findByTestIdUnique(tree.root, `model-routing-pool-tier-${safeSpec}-review`).props.onPress();
      findByTestIdUnique(tree.root, `model-routing-pool-tier-${safeSpec}-standard`).props.onPress();
    });

    await act(async () => {
      await findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]![0];
    expect(saved.catalog["acme-cloud/nova-pro"]?.tiers).toEqual(["plan", "review"]);
    expect("tier" in (saved.catalog["acme-cloud/nova-pro"] ?? {})).toBe(false);
    expect(saved.catalog["acme-cloud/nova-pro"]?.source).toBe("manual");
    expect(saved.tierModels.standard).not.toContain("acme-cloud/nova-pro");
    expect(saved.tierModels.plan).toContain("acme-cloud/nova-pro");
    expect(saved.tierModels.review).toContain("acme-cloud/nova-pro");

    await act(async () => tree.unmount());
  });

  it("preserves manual entries when clicking Apply recommendations, and overwrites only on explicit rebuild", async () => {
    const initial = cloneDefaultHostModelRoutingSettings();
    initial.catalog = {
      "acme-code/atlas-review": {
        enabled: true,
        family: "custom-atlas",
        tier: "max",
        tiers: ["max"],
        caps: { tools: true },
        softConcurrencyLimit: 1,
        hardConcurrencyLimit: 2,
        excludePresets: ["scout", "impl"],
        source: "manual",
      },
    };
    initial.tierModels.max = ["acme-code/atlas-review"];

    const inspectPayload: TeamCollabModelRoutingPoolInspectOutput =
      buildShowcaseModelRoutingPoolInspect();
    const onSave = vi.fn(async (_next: HostModelRoutingSettings) => true);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={initial}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={onSave}
          inspectPoolOverride={async () => inspectPayload}
          previewRoutingOverride={async (input) => buildShowcaseModelRoutingPreview(input)}
        />,
      );
      await Promise.resolve();
    });

    // Apply recommendations (default safe mode: keeps manual entries)
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-pool-apply-rec-btn").props.onPress();
    });
    await act(async () => {
      await findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const savedKeepManual = onSave.mock.calls[0]![0];
    // Auto models populated
    expect(savedKeepManual.catalog["acme-cloud/nova-max"]?.source).toBe("auto");
    expect(savedKeepManual.catalog["acme-cloud/nova-pro"]?.source).toBe("auto");
    // Manual entry preserved without regenerating deprecated single-value tier
    expect(savedKeepManual.catalog["acme-code/atlas-review"]).toMatchObject({
      family: "custom-atlas",
      tiers: ["max"],
      softConcurrencyLimit: 1,
      hardConcurrencyLimit: 2,
      excludePresets: ["scout", "impl"],
      source: "manual",
    });
    expect("tier" in (savedKeepManual.catalog["acme-code/atlas-review"] ?? {})).toBe(false);
    expect(savedKeepManual.tierModels.max).toContain("acme-code/atlas-review");

    // Explicit rebuild overwrites manual entry when confirmed
    expect(tree.root.findAllByProps({ testID: "model-routing-pool-rebuild-banner" })).toHaveLength(
      1,
    );
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-pool-rebuild-all-btn").props.onPress();
    });
    await act(async () => {
      await findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
    });

    expect(onSave).toHaveBeenCalledTimes(2);
    const savedRebuilt = onSave.mock.calls[1]![0];
    expect(savedRebuilt.catalog["acme-code/atlas-review"]?.source).toBe("auto");
    expect(savedRebuilt.catalog["acme-code/atlas-review"]?.family).toBe("atlas");

    await act(async () => tree.unmount());
  });

  it("debounces live preview by 250ms and drops stale out-of-order preview responses via requestSeqRef", async () => {
    vi.useFakeTimers();

    const deferred1 = createDeferred<TeamCollabModelRoutingPreviewOutput>();
    const deferred2 = createDeferred<TeamCollabModelRoutingPreviewOutput>();
    let callCount = 0;
    const previewMock = vi.fn((_input: TeamCollabModelRoutingPreviewInput) => {
      callCount += 1;
      if (callCount === 1) return deferred1.promise;
      return deferred2.promise;
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={structuredClone(SHOWCASE_HOST_MODEL_ROUTING_SETTINGS)}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
          inspectPoolOverride={async () => buildShowcaseModelRoutingPoolInspect()}
          previewRoutingOverride={previewMock}
        />,
      );
      await Promise.resolve();
    });

    // Rapid changes within 250ms coalesce -> 0 calls before 250ms
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-preview-preset-impl").props.onPress();
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-preview-preset-scout").props.onPress();
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(previewMock).toHaveBeenCalledTimes(0);

    // At +100ms more (250ms after last change) -> first request fires for scout
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(previewMock).toHaveBeenCalledTimes(1);
    expect(previewMock.mock.calls[0]![0].presetId).toBe("scout");

    // While request #1 is still in-flight, switch to peak and let 250ms elapse -> request #2 fires
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-preview-preset-peak").props.onPress();
    });
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(previewMock).toHaveBeenCalledTimes(2);
    expect(previewMock.mock.calls[1]![0].presetId).toBe("peak");

    // Resolve request #2 FIRST (newer)
    await act(async () => {
      deferred2.resolve(
        buildShowcaseModelRoutingPreview({
          draftSettings: SHOWCASE_HOST_MODEL_ROUTING_SETTINGS,
          presetId: "peak",
        }),
      );
      await Promise.resolve();
    });
    expect(getAllText(findByTestIdUnique(tree.root, "model-routing-preview-selected-model"))).toBe(
      "acme-cloud/nova-max",
    );

    // Resolve request #1 AFTER request #2 -> MUST be ignored (no stale overwrite!)
    await act(async () => {
      deferred1.resolve(
        buildShowcaseModelRoutingPreview({
          draftSettings: SHOWCASE_HOST_MODEL_ROUTING_SETTINGS,
          presetId: "scout",
        }),
      );
      await Promise.resolve();
    });
    expect(getAllText(findByTestIdUnique(tree.root, "model-routing-preview-selected-model"))).toBe(
      "acme-cloud/nova-max",
    );

    // Trace list expands cleanly
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-preview-trace-toggle").props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: "model-routing-preview-trace-list" })).toHaveLength(
      1,
    );

    await act(async () => tree.unmount());
  });

  it("enforces zero vendor model placeholders, zero sticky styles, zero Hermes for-loops, and native-safe iOS rendering", async () => {
    const clientSources = [
      "client/model-routing-settings-section.tsx",
      "client/model-routing-pool-editor.tsx",
      "client/model-routing-preview-bar.tsx",
    ];
    const forbiddenVendorPattern =
      /\b(gemini-4|glm-5|deepseek|gpt-5|orchestrator-neon|antigravity\/|opencode\/|pi\/custom)\b/i;

    clientSources.forEach((rel) => {
      const src = readFileSync(path.join(repoRoot, rel), "utf8");
      expect(src, `${rel} must not contain vendor model names`).not.toMatch(forbiddenVendorPattern);
      expect(src, `${rel} must not use position: sticky`).not.toMatch(
        /position\s*:\s*["']sticky["']/,
      );
      expect(src, `${rel} must not contain Hermes-unsafe for-loops`).not.toMatch(
        /\bfor\s+(?:await\s+)?\(/,
      );
    });

    const enModelRoutingText = JSON.stringify(enMessages.modelRouting);
    const zhModelRoutingText = JSON.stringify(zhCNMessages.modelRouting);
    expect(enModelRoutingText).not.toMatch(forbiddenVendorPattern);
    expect(zhModelRoutingText).not.toMatch(forbiddenVendorPattern);

    setPlatformOs("ios");
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={MOBILE_IOS_LAYOUT}
          hostModelRoutingSettings={structuredClone(SHOWCASE_HOST_MODEL_ROUTING_SETTINGS)}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
          inspectPoolOverride={async () => buildShowcaseModelRoutingPoolInspect()}
          previewRoutingOverride={async (input) => buildShowcaseModelRoutingPreview(input)}
        />,
      );
      await Promise.resolve();
    });
    expect(collectNativeViolations(tree.root)).toEqual([]);
    await act(async () => tree.unmount());
  });

  it("blocks preview RPC and displays explicit Zod error when draft fails schema validation", async () => {
    vi.useFakeTimers();
    try {
      const previewRpc = vi.fn(async (input: TeamCollabModelRoutingPreviewInput) =>
        buildShowcaseModelRoutingPreview(input),
      );
      const parseSpy = vi.spyOn(HostModelRoutingSettingsSchema, "safeParse").mockReturnValueOnce({
        success: false,
        error: {
          issues: [
            { code: "custom", path: ["presets", "review", "tier"], message: "Invalid tier" },
          ],
        },
      } as unknown as ReturnType<typeof HostModelRoutingSettingsSchema.safeParse>);

      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <ModelRoutingPreviewBar
            theme={TEST_BOT_THEME}
            layout={DESKTOP_LAYOUT}
            draft={cloneDefaultHostModelRoutingSettings()}
            presetIds={["review", "impl"]}
            poolSpecs={[]}
            poolInspect={null}
            previewRpc={previewRpc}
            active
          />,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(parseSpy).toHaveBeenCalledTimes(1);
      expect(previewRpc).not.toHaveBeenCalled();
      const errNode = findByTestIdUnique(tree.root, "model-routing-preview-error-text");
      expect(getAllText(errNode)).toContain("presets.review.tier");
      expect(getAllText(errNode)).toContain("Invalid tier");
      parseSpy.mockRestore();
      await act(async () => tree.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits empty fallbackChain/excludePresets on save and never regenerates legacy catalog.tier", async () => {
    // 1. recommendModelPool emits tiers[] without single-value tier
    const recommended = recommendModelPool({
      snapshotCatalog: [
        {
          provider: "acme-cloud",
          available: true,
          models: ["nova-pro"],
        },
      ],
    });
    expect(recommended.catalog["acme-cloud/nova-pro"]?.tiers?.length).toBeGreaterThan(0);
    expect("tier" in (recommended.catalog["acme-cloud/nova-pro"] ?? {})).toBe(false);

    // 2. toggleCatalogEntryTier emits tiers[] without single-value tier
    const base = cloneDefaultHostModelRoutingSettings();
    const toggled = toggleCatalogEntryTier(base, "acme-cloud/nova-pro", "fast", {
      recommended: {
        ...recommended.catalog["acme-cloud/nova-pro"]!,
        tier: "standard",
      },
    });
    expect(toggled.catalog["acme-cloud/nova-pro"]?.tiers).toContain("fast");
    expect("tier" in (toggled.catalog["acme-cloud/nova-pro"] ?? {})).toBe(false);

    // 3. UI save omits empty fallbackChain and empty excludePresets, and strips legacy tier
    const initial = cloneDefaultHostModelRoutingSettings();
    initial.catalog = {
      "acme-cloud/nova-pro": {
        enabled: true,
        family: "acme",
        tier: "standard",
        tiers: ["standard"],
        caps: { tools: true },
        excludePresets: [],
      },
    };
    initial.tierModels.standard = ["acme-cloud/nova-pro"];
    const onSave = vi.fn(async (_next: HostModelRoutingSettings) => true);

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={initial}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={onSave}
          inspectPoolOverride={async () => buildShowcaseModelRoutingPoolInspect()}
          previewRoutingOverride={async (input) => buildShowcaseModelRoutingPreview(input)}
        />,
      );
      await Promise.resolve();
    });

    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]![0] as unknown as {
      catalog: Record<string, Record<string, unknown>>;
      presets: Record<string, Record<string, unknown>>;
    };
    expect("tier" in saved.catalog["acme-cloud/nova-pro"]!).toBe(false);
    expect("excludePresets" in saved.catalog["acme-cloud/nova-pro"]!).toBe(false);
    expect(saved.catalog["acme-cloud/nova-pro"]!.tiers).toEqual(["standard"]);
    expect("fallbackChain" in saved.presets.impl!).toBe(false);
    await act(async () => tree.unmount());
  });

  it("blocks preview RPC immediately when firstByteTimeoutSec text is out of range (e.g. '1')", async () => {
    vi.useFakeTimers();
    try {
      const previewRpc = vi.fn(async (input: TeamCollabModelRoutingPreviewInput) =>
        buildShowcaseModelRoutingPreview(input),
      );
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <ModelRoutingSettingsSection
            theme={TEST_BOT_THEME}
            layout={DESKTOP_LAYOUT}
            hostModelRoutingSettings={cloneDefaultHostModelRoutingSettings()}
            hostEditable
            hostSaving={false}
            defaultExpanded
            onSaveHostModelRoutingSettings={async () => true}
            inspectPoolOverride={async () => buildShowcaseModelRoutingPoolInspect()}
            previewRoutingOverride={previewRpc}
          />,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      previewRpc.mockClear();

      await act(async () => {
        findByTestIdUnique(tree.root, "model-routing-preset-timeout-input").props.onChangeText("1");
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(previewRpc).not.toHaveBeenCalled();
      const errNode = findByTestIdUnique(tree.root, "model-routing-preview-error-text");
      expect(getAllText(errNode)).toContain("5");
      await act(async () => tree.unmount());
    } finally {
      vi.useRealTimers();
    }
  });
});
