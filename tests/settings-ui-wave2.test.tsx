import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { StyleSheet } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import { DEFAULT_HOST_NAMING_SETTINGS } from "../shared/contracts.js";

const localeState = vi.hoisted(() => ({ current: "en" as "en" | "zh-CN" }));

function lookupMessage(key: string, params?: Record<string, string | number>): string {
  const dict = localeState.current === "zh-CN" ? zhCNMessages : enMessages;
  const parts = key.split(".");
  let cursor: unknown = dict;
  for (const part of parts) {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  let text = typeof cursor === "string" ? cursor : key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{{${k}}}`, String(v));
    }
  }
  return text;
}

const stableRpcFn = vi.fn(async () => ({
  members: [],
  totalModels: 0,
  supported: false,
  daemonProviders: [],
  availableModels: [],
  projects: [],
}));
const stableSaveFn = vi.fn(async () => true);
const stableToast = { show: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() };
const stableSettingsState = {
  status: "ready" as const,
  values: {
    enforceWorktreeOnCreate: true,
    blockUnclaimedGitCommitPush: true,
    allowSharedLocalCheckoutCommit: false,
    retentionDays: 90,
    auditRetentionDays: 180,
    dailyMemberBudgetUsd: 0,
    dailyWorkspaceBudgetUsd: 0,
    botThreadTaskAutoArchiveHours: 24,
    modelsDevEnabled: false,
    modelsDevEndpointUrl: "https://models.dev/api.json",
    modelsDevPriceOverrides: [],
    naming: DEFAULT_HOST_NAMING_SETTINGS,
    soundAlerts: {
      shortTaskMaxMs: 15_000,
      shortTaskMode: "subtle",
      longTaskMinMs: 120_000,
      memberConfigs: {},
      rules: [],
    },
  },
  revision: "1",
  saving: false,
  saveError: null,
  save: stableSaveFn,
};

const stableTranslateFn = (key: string, params?: Record<string, string | number>) =>
  lookupMessage(key, params);

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: () => null,
  useRpc: () => stableRpcFn,
  useSettings: () => stableSettingsState,
  useTranslation: () => ({
    t: stableTranslateFn,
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
    SettingsAction: ({
      label,
      actionLabel,
      onPress,
    }: {
      label: string;
      actionLabel?: string;
      onPress(): void;
    }) =>
      ReactMod.createElement(
        RnMod.Pressable,
        { onPress },
        ReactMod.createElement(RnMod.Text, null, actionLabel ?? label),
      ),
    SettingsCard: ({ children }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, { testID: "settings-card" }, children),
    SettingsRow: ({ label, children }: { label: string; children?: React.ReactNode }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID: "desktop-settings-row" },
        ReactMod.createElement(RnMod.Text, null, label),
        children ?? null,
      ),
    SettingsSection: ({ title, children }: { title: string; children?: React.ReactNode }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID: "settings-section" },
        ReactMod.createElement(RnMod.Text, null, title),
        children,
      ),
    SettingsSelect: ({
      label,
      options,
      value,
      testID,
    }: {
      label: string;
      options: readonly { label: string; value: string }[];
      value: string;
      testID?: string;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID: testID ?? "desktop-settings-select" },
        ReactMod.createElement(
          RnMod.Text,
          null,
          `${label}:${options.find((o) => o.value === value)?.label ?? value}`,
        ),
      ),
    SettingsSwitch: ({ label }: { label: string }) =>
      ReactMod.createElement(RnMod.Text, null, label),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => stableToast,
  };
});

import { NamingSettingsSection } from "../client/naming-settings-section.js";
import { ResponsiveSettingsSelect } from "../client/settings-layout-primitives.js";
import { TeamCollabSettingsScreen } from "../client/settings-screen.js";

const TEST_THEME = {
  colors: {
    surface0: "#0f1115",
    surface1: "#161922",
    surface2: "#1f2430",
    surface3: "#2a3140",
    foreground: "#f2f4f8",
    foregroundMuted: "#9aa4b2",
    border: "#2e3545",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
} as unknown as PluginTheme;

const DESKTOP_LAYOUT: PluginHostProps["layout"] = {
  compact: false,
  platform: "web",
} as PluginHostProps["layout"];

const MOBILE_LAYOUT: PluginHostProps["layout"] = {
  compact: true,
  platform: "ios",
} as PluginHostProps["layout"];

function collectText(node: TestRenderer.ReactTestInstance): string {
  return node.children.map((c) => (typeof c === "string" ? c : collectText(c))).join(" ");
}

describe("Settings Wave 2 responsive layout & copy", () => {
  it("centers desktop settings at maxWidth 840 with 24px section spacing", async () => {
    localeState.current = "en";
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(TeamCollabSettingsScreen, {
          theme: TEST_THEME,
          layout: DESKTOP_LAYOUT,
          host: { id: "local", label: "local" },
          onOpenUsage: () => {},
        }),
      );
    });
    const container = tree.root.find((n) => n.props?.testID === "settings-screen-container");
    const st = StyleSheet.flatten(container.props.style);
    expect(st).toMatchObject({
      width: "100%",
      maxWidth: 840,
      alignSelf: "center",
      gap: 24,
    });
    await act(async () => tree.unmount());
  });

  it("stacks SegmentedTabs and Select rows vertically on compact mobile layout", async () => {
    localeState.current = "zh-CN";
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(NamingSettingsSection, {
          theme: TEST_THEME,
          layout: MOBILE_LAYOUT,
          hostNamingSettings: DEFAULT_HOST_NAMING_SETTINGS,
          hostEditable: true,
          hostSaving: false,
          syncableNamingHosts: [],
          onSaveHostNamingSettings: async () => true,
        }),
      );
    });
    const modelRow = tree.root.find(
      (n) => n.props?.testID === "naming-model-select" && n.props?.style !== undefined,
    );
    const rowStyle = StyleSheet.flatten(modelRow.props.style);
    expect(rowStyle?.flexDirection).toBe("column");
    expect(collectText(modelRow)).toContain("继承默认模型");
    await act(async () => tree.unmount());
  });

  it("uses concise shortened default-model label copy in both EN and zh-CN", async () => {
    expect(enMessages.naming.modelInheritDaemon).toBe("Inherit default model");
    expect(zhCNMessages.naming.modelInheritDaemon).toBe("继承默认模型");
    localeState.current = "en";
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(NamingSettingsSection, {
          theme: TEST_THEME,
          layout: DESKTOP_LAYOUT,
          hostNamingSettings: DEFAULT_HOST_NAMING_SETTINGS,
          hostEditable: true,
          hostSaving: false,
          syncableNamingHosts: [],
          onSaveHostNamingSettings: async () => true,
        }),
      );
    });
    const modelSelect = tree.root.find((n) => n.props?.testID === "naming-model-select");
    expect(collectText(modelSelect)).toContain("Inherit default model");
    await act(async () => tree.unmount());
  });

  it("expands ResponsiveSettingsSelect inline in compact mode without rendering a nested Modal", async () => {
    localeState.current = "en";
    const onValueChange = vi.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(ResponsiveSettingsSelect, {
          label: "Retention window",
          value: "30",
          options: [
            { label: "30 days", value: "30" },
            { label: "90 days", value: "90" },
            { label: "180 days", value: "180" },
          ],
          compact: true,
          theme: TEST_THEME,
          testID: "test-compact-select",
          onValueChange,
        }),
      );
    });

    expect(tree.root.findAllByProps({ testID: "mock-modal" })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: "test-compact-select-options" })).toHaveLength(0);

    const trigger = tree.root.find(
      (n) =>
        n.props?.testID === "test-compact-select-trigger" && typeof n.props?.onPress === "function",
    );
    expect(trigger.props.accessibilityState).toMatchObject({ expanded: false });

    await act(async () => {
      trigger.props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: "mock-modal" })).toHaveLength(0);
    expect(trigger.props.accessibilityState).toMatchObject({ expanded: true });

    const optionsPanel = tree.root.find(
      (n) => n.props?.testID === "test-compact-select-options" && n.props?.style !== undefined,
    );
    expect(optionsPanel).toBeDefined();
    const opt90 = optionsPanel.find(
      (n) =>
        n.props?.testID === "test-compact-select-option-90" &&
        typeof n.props?.onPress === "function",
    );
    const optStyleFn = opt90.props.style;
    const optStyle = StyleSheet.flatten(
      typeof optStyleFn === "function" ? optStyleFn({ pressed: false }) : optStyleFn,
    );
    expect(optStyle?.minHeight).toBeGreaterThanOrEqual(44);

    // Selecting an option emits the new value and collapses the inline panel
    await act(async () => {
      opt90.props.onPress();
    });
    expect(onValueChange).toHaveBeenCalledWith("90");
    expect(tree.root.findAllByProps({ testID: "test-compact-select-options" })).toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: "mock-modal" })).toHaveLength(0);

    // Re-open then tap trigger again to collapse without emitting onValueChange
    onValueChange.mockClear();
    await act(async () => {
      trigger.props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: "test-compact-select-options" })).toHaveLength(1);
    await act(async () => {
      trigger.props.onPress();
    });
    expect(tree.root.findAllByProps({ testID: "test-compact-select-options" })).toHaveLength(0);
    expect(onValueChange).not.toHaveBeenCalled();

    await act(async () => tree.unmount());
  });

  it("expands naming-model-select inline inside NamingSettingsSection on compact mobile with 0 Modals", async () => {
    localeState.current = "zh-CN";
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(NamingSettingsSection, {
          theme: TEST_THEME,
          layout: MOBILE_LAYOUT,
          hostNamingSettings: DEFAULT_HOST_NAMING_SETTINGS,
          hostEditable: true,
          hostSaving: false,
          syncableNamingHosts: [],
          onSaveHostNamingSettings: async () => true,
        }),
      );
    });
    const trigger = tree.root.find(
      (n) =>
        n.props?.testID === "naming-model-select-trigger" && typeof n.props?.onPress === "function",
    );
    await act(async () => {
      trigger.props.onPress();
    });
    expect(
      tree.root.findAllByProps({ testID: "naming-model-select-options" }).length,
    ).toBeGreaterThanOrEqual(1);
    expect(tree.root.findAllByProps({ testID: "mock-modal" })).toHaveLength(0);
    await act(async () => tree.unmount());
  });
});
