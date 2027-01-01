import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { Switch as RnSwitch } from "react-native";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import * as previewHost from "../preview/host.js";
import { SHOWCASE_HOST_MODEL_ROUTING_SETTINGS } from "../preview/showcase.js";
import {
  cloneDefaultHostModelRoutingSettings,
  type BotRuntimeSummary,
  type HostModelRoutingSettings,
} from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  findByTestIdUnique,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

const localeState = vi.hoisted(() => ({ current: "en" as "en" | "zh-CN" }));
const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

const hostSettingsOverrideBox = vi.hoisted(() => ({
  current: null as HostModelRoutingSettings | null,
}));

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
  lookupLocale(
    (localeState.current === "zh-CN" ? zhCNMessages : enMessages) as Record<string, unknown>,
    key,
    params,
  );

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: (hostId?: string) => hostModuleBox.current?.getPaseoClient(hostId) ?? null,
  useHosts: () => hostModuleBox.current?.useHosts() ?? [],
  useRpc: (contract: { name: string }) =>
    hostModuleBox.current?.useRpc(contract) ?? (async () => ({})),
  useSettings: (definition: Parameters<PreviewHostModule["useSettings"]>[0]) => {
    const base = hostModuleBox.current!.useSettings(definition);
    if (
      hostSettingsOverrideBox.current &&
      definition.id === "team-collab" &&
      base.status === "ready"
    ) {
      return {
        ...base,
        values: {
          ...(base.values as Record<string, unknown>),
          modelRouting: hostSettingsOverrideBox.current,
        },
      };
    }
    return base;
  },
  useTranslation: () => ({
    t: stableT,
    locale: localeState.current,
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name?: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name ?? ""}` }),
    Modal: Object.assign(
      ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "mock-modal" }, children) : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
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
    copyText: vi.fn(async () => {}),
    useToast: () => toastMocks,
  };
});

import { AuditView } from "../client/audit-view.js";
import { BotEditorModal } from "../client/bot-editor-modal.js";
import { BotGeneralSettingsPanel } from "../client/bot-general-settings-panel.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { ModelRoutingSettingsSection } from "../client/model-routing-settings-section.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const DESKTOP_LAYOUT: PluginHostProps["layout"] = {
  compact: false,
  platform: "web",
} as PluginHostProps["layout"];

const MOBILE_IOS_LAYOUT: PluginHostProps["layout"] = {
  compact: true,
  platform: "ios",
} as PluginHostProps["layout"];

function findBtnByText(root: ReactTestInstance, label: string): ReactTestInstance | undefined {
  return root.findAll(
    (node) =>
      typeof node.props?.onPress === "function" &&
      collectTextContent(node).join(" ").includes(label),
  )[0];
}

function findSwitchByTestId(root: ReactTestInstance, testID: string): ReactTestInstance {
  const matches = root.findAll(
    (node) =>
      node.type === RnSwitch &&
      node.props?.testID === testID &&
      typeof node.props?.onValueChange === "function",
  );
  if (matches.length !== 1) {
    throw new Error(`Expected 1 Switch with testID="${testID}", got ${matches.length}`);
  }
  return matches[0]!;
}

function getAllText(root: ReactTestInstance): string {
  return collectTextContent(root).join(" ");
}

const ALL_11_ROUTING_ACTIONS = [
  { action: "bot.routing.selected", en: "Routing selected", zh: "已选路由" },
  { action: "bot.routing.fallback", en: "Routing fallback", zh: "路由降级" },
  { action: "bot.routing.switched", en: "Routing switched", zh: "路由切换" },
  { action: "bot.routing.step_down", en: "Plan step-down", zh: "计划后降档" },
  { action: "bot.routing.step_down_skipped", en: "Step-down skipped", zh: "跳过降档" },
  { action: "bot.routing.step_down_failed", en: "Step-down failed", zh: "降档失败" },
  { action: "bot.routing.escalated", en: "Auto-escalated", zh: "自动升档" },
  { action: "bot.routing.escalation_blocked", en: "Escalation blocked", zh: "升档被拦截" },
  { action: "bot.routing.advisor_failed", en: "Advisor failed", zh: "诊断失败" },
  { action: "bot.dispatch.leaf_blocked", en: "Leaf dispatch blocked", zh: "叶节点拦截" },
  { action: "bot.dispatch.readonly_blocked", en: "Read-only blocked", zh: "只读拦截" },
] as const;

describe("ModelRoutingSettingsSection", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    hostSettingsOverrideBox.current = null;
    localeState.current = "en";
    vi.clearAllMocks();
  });

  it("renders collapsed by default with summary badges and expands via toggle", async () => {
    const initial = structuredClone(SHOWCASE_HOST_MODEL_ROUTING_SETTINGS);
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={initial}
          hostEditable
          hostSaving={false}
          onSaveHostModelRoutingSettings={async () => true}
        />,
      );
    });

    const summaryText = getAllText(findByTestIdUnique(tree.root, "model-routing-summary-badges"));
    expect(summaryText).toContain("Enabled");
    expect(summaryText).toContain("8 presets");
    expect(summaryText).toContain("Breaker 2 fails / 300s");
    expect(tree.root.findAllByProps({ testID: "model-routing-expanded-body" })).toHaveLength(0);

    const toggle = findByTestIdUnique(tree.root, "settings-model-routing-toggle");
    await act(async () => {
      toggle.props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: "model-routing-expanded-body" })).toHaveLength(1);
    expect(getAllText(findByTestIdUnique(tree.root, "model-routing-repo-config-info"))).toContain(
      "<repo>/.paseo/team-collab.json",
    );

    await act(async () => tree.unmount());
  });

  it("edits preset flags, fallbackChain, triggers, circuit breaker, escalation, and saves valid payload", async () => {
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
        />,
      );
    });

    // Switch to review preset and inspect RO / Hetero / Leaf badges
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-preset-tab-review").props.onPress();
    });
    const badgesText = getAllText(findByTestIdUnique(tree.root, "model-routing-preset-badges"));
    expect(badgesText).toContain("RO");
    expect(badgesText).toContain("Hetero");
    expect(badgesText).toContain("Leaf");

    // Edit primary, add fallback candidate, toggle longContext cap, change tier_down
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-preset-primary-input").props.onChangeText(
        "opencode/deepseek-v4.1-flash-free",
      );
      findByTestIdUnique(tree.root, "model-routing-preset-cap-longContext").props.onPress();
      findByTestIdUnique(tree.root, "model-routing-fallback-add").props.onPress();
    });
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-fallback-provider-2").props.onChangeText(
        "glm-acp-agent/glm-5.3-flash",
      );
      findByTestIdUnique(tree.root, "model-routing-fallback-strategy-2-tier_down").props.onPress();
      findByTestIdUnique(tree.root, "model-routing-fallback-thinking-2").props.onChangeText("low");
      findByTestIdUnique(tree.root, "model-routing-preset-timeout-input").props.onChangeText("95");
    });

    // Edit global switch, trigger rules, circuit breaker & escalation
    await act(async () => {
      findSwitchByTestId(tree.root, "model-routing-hetero-degrade-switch").props.onValueChange(
        false,
      );
      tree.root
        .findAll(
          (n) =>
            n.props?.testID === "model-routing-trigger-scheduled-tier" &&
            typeof n.props?.onPress === "function",
        )[0]!
        .props.onPress();
      findByTestIdUnique(tree.root, "model-routing-cb-failure-threshold-input").props.onChangeText(
        "3",
      );
      findByTestIdUnique(tree.root, "model-routing-cb-cooldown-input").props.onChangeText("600");
      findByTestIdUnique(tree.root, "model-routing-cb-quota-cooldown-input").props.onChangeText(
        "2400",
      );
      findByTestIdUnique(tree.root, "model-routing-esc-max-steps-input").props.onChangeText("2");
      findByTestIdUnique(tree.root, "model-routing-esc-failure-streak-input").props.onChangeText(
        "4",
      );
      findByTestIdUnique(tree.root, "model-routing-esc-loop-mode-takeover").props.onPress();
      findByTestIdUnique(tree.root, "model-routing-esc-outer-mode-advisor").props.onPress();
    });

    await act(async () => {
      await findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]![0];
    expect(saved.allowHeterogeneousDegradation).toBe(false);
    const expectedCatalog = Object.fromEntries(
      Object.entries(initial.catalog).map(([spec, entry]) => {
        const clean: Record<string, unknown> = {
          ...entry,
          tiers: entry.tiers ?? (entry.tier ? [entry.tier] : ["standard"]),
        };
        delete clean.tier;
        if (Array.isArray(entry.excludePresets) && entry.excludePresets.length === 0) {
          delete clean.excludePresets;
        }
        return [spec, clean];
      }),
    );
    expect(saved.catalog).toEqual(expectedCatalog);
    expect(saved.triggerRules.scheduledTier).toBe("standard");
    expect(saved.circuitBreaker).toEqual({
      failureThreshold: 3,
      cooldownSec: 600,
      quotaMaxCooldownSec: 2400,
    });
    expect(saved.escalation).toEqual({
      maxAutoStepsPerTask: 2,
      failureStreakThreshold: 4,
      loopDefaultMode: "takeover",
      outerFailureDefaultMode: "advisor",
    });
    expect(saved.presets.review?.firstByteTimeoutSec).toBe(95);
    expect(saved.presets.review?.requiredCaps).toContain("longContext");
    expect(saved.presets.review?.fallbackChain[2]).toEqual({
      provider: "glm-acp-agent/glm-5.3-flash",
      strategy: "tier_down",
      thinkingOptionId: "low",
    });

    await act(async () => tree.unmount());
  });

  it("blocks saving illegal numeric bounds and empty fallback provider", async () => {
    const initial = cloneDefaultHostModelRoutingSettings();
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
        />,
      );
    });

    const cases: Array<{ testID: string; value: string; expectedSubstring: string }> = [
      {
        testID: "model-routing-preset-timeout-input",
        value: "4",
        expectedSubstring: "5 and 600",
      },
      {
        testID: "model-routing-preset-timeout-input",
        value: "601",
        expectedSubstring: "5 and 600",
      },
      {
        testID: "model-routing-cb-failure-threshold-input",
        value: "25",
        expectedSubstring: "1 and 20",
      },
      {
        testID: "model-routing-cb-cooldown-input",
        value: "5",
        expectedSubstring: "10 and 86400",
      },
      {
        testID: "model-routing-cb-quota-cooldown-input",
        value: "30",
        expectedSubstring: "60 and 86400",
      },
      {
        testID: "model-routing-esc-max-steps-input",
        value: "11",
        expectedSubstring: "0 and 10",
      },
    ];

    for (const c of cases) {
      await act(async () => {
        findByTestIdUnique(tree.root, c.testID).props.onChangeText(c.value);
      });
      await act(async () => {
        await findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
      });
      expect(onSave).not.toHaveBeenCalled();
      const errNode = findByTestIdUnique(tree.root, "model-routing-validation-error");
      expect(getAllText(errNode)).toContain(c.expectedSubstring);
      // Reset offending input back to valid default
      await act(async () => {
        if (c.testID === "model-routing-preset-timeout-input") {
          findByTestIdUnique(tree.root, c.testID).props.onChangeText("60");
        } else if (c.testID === "model-routing-cb-failure-threshold-input") {
          findByTestIdUnique(tree.root, c.testID).props.onChangeText("2");
        } else if (c.testID === "model-routing-cb-cooldown-input") {
          findByTestIdUnique(tree.root, c.testID).props.onChangeText("300");
        } else if (c.testID === "model-routing-cb-quota-cooldown-input") {
          findByTestIdUnique(tree.root, c.testID).props.onChangeText("1800");
        } else if (c.testID === "model-routing-esc-max-steps-input") {
          findByTestIdUnique(tree.root, c.testID).props.onChangeText("1");
        }
      });
    }

    // Empty fallback provider also blocked
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-fallback-add").props.onPress();
    });
    await act(async () => {
      await findByTestIdUnique(tree.root, "model-routing-save-btn").props.onPress();
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(getAllText(findByTestIdUnique(tree.root, "model-routing-validation-error"))).toContain(
      "provider",
    );

    await act(async () => tree.unmount());
  });

  it("hides save button and disables inputs when hostEditable is false, and preserves dirty drafts on remote refresh", async () => {
    const initial = cloneDefaultHostModelRoutingSettings();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={initial}
          hostEditable={false}
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
        />,
      );
    });
    expect(tree.root.findAllByProps({ testID: "model-routing-readonly-notice" })).toHaveLength(1);
    expect(tree.root.findAllByProps({ testID: "model-routing-save-btn" })).toHaveLength(0);
    expect(findSwitchByTestId(tree.root, "model-routing-enabled-switch").props.disabled).toBe(true);
    expect(findByTestIdUnique(tree.root, "model-routing-preset-primary-input").props.editable).toBe(
      false,
    );

    // Remount editable to verify prevRemoteRef draft protection
    await act(async () => {
      tree.update(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={initial}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
        />,
      );
    });
    await act(async () => {
      findByTestIdUnique(tree.root, "model-routing-cb-failure-threshold-input").props.onChangeText(
        "7",
      );
    });
    const refreshedRemote: HostModelRoutingSettings = {
      ...initial,
      circuitBreaker: { ...initial.circuitBreaker, failureThreshold: 5 },
    };
    await act(async () => {
      tree.update(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={DESKTOP_LAYOUT}
          hostModelRoutingSettings={refreshedRemote}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
        />,
      );
    });
    expect(
      findByTestIdUnique(tree.root, "model-routing-cb-failure-threshold-input").props.value,
    ).toBe("7");

    await act(async () => tree.unmount());
  });

  it("renders cleanly without native style violations on iOS", async () => {
    setPlatformOs("ios");
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <ModelRoutingSettingsSection
          theme={TEST_BOT_THEME}
          layout={MOBILE_IOS_LAYOUT}
          hostModelRoutingSettings={SHOWCASE_HOST_MODEL_ROUTING_SETTINGS}
          hostEditable
          hostSaving={false}
          defaultExpanded
          onSaveHostModelRoutingSettings={async () => true}
        />,
      );
    });
    expect(collectNativeViolations(tree.root)).toEqual([]);
    await act(async () => tree.unmount());
  });

  it("contains no Hermes-unsafe for-loops with callbacks in model-routing-settings-section.tsx", () => {
    const src = readFileSync(
      path.join(repoRoot, "client/model-routing-settings-section.tsx"),
      "utf8",
    );
    expect(src).not.toMatch(/\bfor\s+(?:await\s+)?\(/);
  });
});

describe("BotEditorModal routingPolicy editor & badges", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    hostSettingsOverrideBox.current = null;
    localeState.current = "en";
    vi.clearAllMocks();
  });

  function setupBotHost() {
    const createBotCalls: Array<Record<string, unknown>> = [];
    const updateBotCalls: Array<Record<string, unknown>> = [];
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      createBot: async (input) => {
        createBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      updateBot: async (input) => {
        updateBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      listProviders: async () => [],
      listMcpRegistry: async () => ({ templates: [], configuredSecretKeys: [] }),
    });
    return { createBotCalls, updateBotCalls, reg };
  }

  it("omits routingPolicy on create when inherit-all and passes structured policy when configured", async () => {
    const { createBotCalls, reg } = setupBotHost();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          defaultHostId="m4"
          hostModelRoutingSettings={SHOWCASE_HOST_MODEL_ROUTING_SETTINGS}
        />,
      );
    });
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-editor-name-input").props.onChangeText("Router Bot");
    });
    await act(async () => {
      findBtnByText(tree.root, "Create & open")!.props.onPress();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(createBotCalls).toHaveLength(1);
    expect(createBotCalls[0]?.routingPolicy).toBeUndefined();

    // Select review preset + allow relay + disable escalation -> badges reflect RO & Hetero Degrade OK
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-editor-routing-preset-review").props.onPress();
      findByTestIdUnique(tree.root, "bot-editor-routing-escalation-disabled").props.onPress();
      findByTestIdUnique(tree.root, "bot-editor-routing-relay-enabled").props.onPress();
      findByTestIdUnique(tree.root, "bot-editor-routing-rollover-enabled").props.onPress();
    });
    const badges = getAllText(findByTestIdUnique(tree.root, "bot-editor-routing-badges"));
    expect(badges).toContain("Read-only");
    expect(badges).toContain("Heterogeneous · Degrade OK");

    await act(async () => {
      findByTestIdUnique(tree.root, "bot-editor-name-input").props.onChangeText("Router Bot");
    });
    await act(async () => {
      findBtnByText(tree.root, "Create & open")!.props.onPress();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(createBotCalls).toHaveLength(2);
    expect(createBotCalls[1]?.routingPolicy).toEqual({
      defaultPresetId: "review",
      escalationEnabled: false,
      allowCrossProviderRelay: true,
      autoRolloverPrimaryThreads: true,
    });

    await act(async () => tree.unmount());
    reg.dispose();
  });

  it("shows strict heterogeneous badge, preserves presetOverrides on edit, protects drafts by sessionKey, and clears with explicit null on reset", async () => {
    const { updateBotCalls, reg } = setupBotHost();
    const strictHostRouting: HostModelRoutingSettings = {
      ...structuredClone(SHOWCASE_HOST_MODEL_ROUTING_SETTINGS),
      allowHeterogeneousDegradation: false,
    };
    const editingBot: BotRuntimeSummary = {
      ...structuredClone(SAMPLE_BOT_SUMMARY),
      bot: {
        ...structuredClone(SAMPLE_BOT_SUMMARY.bot),
        routingPolicy: {
          defaultPresetId: "review",
          escalationEnabled: true,
          presetOverrides: {
            review: { firstByteTimeoutSec: 95 },
          },
        },
      },
    };

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={editingBot}
          canEdit
          hostModelRoutingSettings={strictHostRouting}
        />,
      );
    });

    const badgesText = getAllText(findByTestIdUnique(tree.root, "bot-editor-routing-badges"));
    expect(badgesText).toContain("Read-only");
    expect(badgesText).toContain("Strict Heterogeneous");
    expect(badgesText).toContain("1 preset override(s) preserved");

    // Draft survives background editingSummary refresh with same sessionKey
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-editor-routing-preset-scout").props.onPress();
    });
    const backgroundRefreshed: BotRuntimeSummary = {
      ...editingBot,
      bot: {
        ...editingBot.bot,
        updatedAt: "2026-12-23T01:00:00.000Z",
        routingPolicy: { defaultPresetId: "plan" },
      },
    };
    await act(async () => {
      tree.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={backgroundRefreshed}
          canEdit
          hostModelRoutingSettings={strictHostRouting}
        />,
      );
    });
    const afterRefreshBadges = getAllText(
      findByTestIdUnique(tree.root, "bot-editor-routing-badges"),
    );
    expect(afterRefreshBadges).toContain("Read-only");
    expect(afterRefreshBadges).not.toContain("Strict Heterogeneous");

    // Saving preserves original presetOverrides losslessly
    await act(async () => {
      findBtnByText(tree.root, "Save")!.props.onPress();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(updateBotCalls).toHaveLength(1);
    expect(updateBotCalls[0]?.routingPolicy).toEqual({
      defaultPresetId: "scout",
      escalationEnabled: true,
      presetOverrides: {
        review: { firstByteTimeoutSec: 95 },
      },
    });

    // Clicking reset clears everything and sends explicit null
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-editor-routing-reset").props.onPress();
    });
    await act(async () => {
      findBtnByText(tree.root, "Save")!.props.onPress();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(updateBotCalls).toHaveLength(2);
    expect(updateBotCalls[1]?.routingPolicy).toBeNull();

    await act(async () => tree.unmount());
    reg.dispose();
  });
});

describe("AuditView model routing and dispatch guard action labels", () => {
  afterEach(() => {
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    localeState.current = "en";
    vi.clearAllMocks();
  });

  it("renders all 11 routing and dispatch guard actions with localized labels and raw action IDs in en and zh-CN", async () => {
    const events = ALL_11_ROUTING_ACTIONS.map((entry, idx) => ({
      auditId: `aud-rt-${idx + 1}`,
      timestamp: "2026-12-23T05:00:00.000Z",
      date: "2026-12-23",
      category: "policy_guard" as const,
      action: entry.action,
      riskLevel: "medium" as const,
      actorSource: "policy_guard" as const,
      actorId: "qa-triage",
      actorName: "QA Triage",
      deviceReaderId: null,
      targetOwnerId: "alice",
      targetOwnerName: "Alice Chen",
      workspaceId: "ws-apple-pay",
      agentId: "ag-pay-verify",
      requestId: null,
      isCrossMember: false,
      isPersistent: false,
      summary: `Summary for ${entry.action}`,
      detail: null,
    }));

    const teamHosts = [
      {
        hostId: "mac-studio-01",
        latestSnapshot: null,
        assignWorkspace: async (workspaceId: string) => ({
          workspaceId,
          owner: null,
          gitConfigured: true,
          isWorktree: true,
        }),
        fetchSnapshot: async () => {
          throw new Error("unused");
        },
        openUsageScreen: () => {},
        openSettingsScreen: () => {},
        fetchAuditEvents: async () => ({
          events,
          totalCount: events.length,
          hasMore: false,
          countsByRisk: { high: 0, medium: events.length, info: 0 },
        }),
      },
    ];
    const hostLabels = new Map([["mac-studio-01", "Mac Studio"]]);

    for (const loc of ["en", "zh-CN"] as const) {
      localeState.current = loc;
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <AuditView
            teamHosts={teamHosts}
            hostLabels={hostLabels}
            selectedHostId="mac-studio-01"
            currentHostId="mac-studio-01"
            showHostBadge={false}
            memberOptions={[]}
            refreshTick={0}
            theme={TEST_BOT_THEME}
            layout={DESKTOP_LAYOUT}
          />,
        );
      });
      const text = getAllText(tree.root);
      ALL_11_ROUTING_ACTIONS.forEach((entry) => {
        expect(text).toContain(entry.action);
        expect(text).toContain(loc === "zh-CN" ? entry.zh : entry.en);
      });
      await act(async () => tree.unmount());
    }
  });
});
