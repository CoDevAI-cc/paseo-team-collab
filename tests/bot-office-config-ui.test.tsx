import { readFileSync } from "node:fs";
import path from "node:path";
import React, { act, useSyncExternalStore } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import * as previewHost from "../preview/host.js";
import {
  DEFAULT_HOST_NAMING_SETTINGS,
  DEFAULT_TEAM_BOTS_OFFICE_SETTINGS,
  type BotRuntimeSummary,
} from "../shared/contracts.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

const botsSettingsSaveMock = vi.hoisted(() => vi.fn(async () => true));
const policySaveMock = vi.hoisted(() => vi.fn(async () => true));
const rpcMock = vi.hoisted(() =>
  vi.fn(async () => ({
    members: [],
    totalModels: 0,
    supported: false,
    daemonProviders: [],
    availableModels: [],
    projects: [],
  })),
);

const settingsBox = vi.hoisted(() => ({
  botsState: {
    status: "ready" as "loading" | "ready",
    revision: "rev-bots-1",
    values: {
      bots: [{ id: "release-conductor", name: "Release Conductor" }],
    } as Record<string, unknown>,
    saving: false,
    saveError: null as string | null,
    save: botsSettingsSaveMock,
    reload: async () => {},
    reset: async () => true,
  },
  policyState: {
    status: "ready" as const,
    revision: "rev-1",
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
      naming: {
        enabled: false,
        titleTemplate: "{{summary}}",
        branchTemplate: "{{type}}/{{slug}}",
        commitTemplate: "{{type}}: {{summary}}",
        provider: "",
        model: "",
        thinkingOptionId: "",
        preferredLanguage: "auto",
        maxTitleLength: 72,
        maxSlugLength: 40,
        stripPrefixes: [],
        branchPrefixByType: {},
      },
      soundAlerts: {
        shortTaskMaxMs: 15_000,
        shortTaskMode: "subtle",
        longTaskMinMs: 120_000,
        memberConfigs: {},
        rules: [],
      },
    } as Record<string, unknown>,
    saving: false,
    saveError: null as string | null,
    save: policySaveMock,
    reload: async () => {},
    reset: async () => true,
  },
}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

const botsListeners = vi.hoisted(() => new Set<() => void>());
const setBotsSnapshot = vi.hoisted(() => (next: typeof settingsBox.botsState) => {
  settingsBox.botsState = next;
  for (const listener of botsListeners) {
    listener();
  }
});
const subscribeBotsSnapshot = vi.hoisted(() => (listener: () => void) => {
  botsListeners.add(listener);
  return () => {
    botsListeners.delete(listener);
  };
});
const translateCalls = vi.hoisted(
  () => [] as Array<{ key: string; params?: Record<string, unknown> }>,
);
const stableTranslate = vi.hoisted(() => (key: string, params?: Record<string, unknown>) => {
  translateCalls.push({ key, params });
  return key;
});
const stableTranslationResult = vi.hoisted(() => ({ t: stableTranslate, locale: "en" }));
const stableHostsResult = vi.hoisted(() => [{ serverId: "mac-studio-01", label: "mac-studio-01" }]);

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  const base = utils.createBotUiClientMock({ hostModuleBox });
  return {
    ...base,
    useHosts: () => stableHostsResult,
    useTranslation: () => stableTranslationResult,
    useRpc: () => rpcMock,
    useSettings: (definition?: { id?: string }) => {
      const botsSnap = useSyncExternalStore(
        subscribeBotsSnapshot,
        () => settingsBox.botsState,
        () => settingsBox.botsState,
      );
      if (definition?.id === "team-bots") {
        return botsSnap;
      }
      return settingsBox.policyState;
    },
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  const base = utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
  return {
    ...base,
    Modal: Object.assign(
      ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "mock-modal" }, children) : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    SettingsSection: ({ title, children }: { title: string; children?: React.ReactNode }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID: "settings-section", accessibilityLabel: title },
        ReactMod.createElement(RnMod.Text, null, title),
        children,
      ),
    SettingsCard: ({ children }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, { testID: "settings-card" }, children),
    SettingsRow: ({ label, children }: { label: string; children?: React.ReactNode }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID: "settings-row", accessibilityLabel: label },
        ReactMod.createElement(RnMod.Text, null, label),
        children,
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
        { onPress, accessibilityLabel: label },
        ReactMod.createElement(RnMod.Text, null, actionLabel ?? label),
      ),
    SettingsSelect: ({ label }: { label: string }) =>
      ReactMod.createElement(
        RnMod.View,
        { testID: `settings-select:${label}`, accessibilityLabel: label },
        ReactMod.createElement(RnMod.Text, null, label),
      ),
    SettingsSwitch: ({
      label,
      hint,
      error,
      value,
      disabled,
      onValueChange,
    }: {
      label: string;
      hint?: string;
      error?: string | null;
      value: boolean;
      disabled?: boolean;
      onValueChange(next: boolean): void;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        {
          testID: `settings-switch:${label}`,
          accessibilityLabel: label,
          accessibilityValue: { text: value ? "on" : "off" },
        },
        ReactMod.createElement(RnMod.Text, null, label),
        hint ? ReactMod.createElement(RnMod.Text, null, hint) : null,
        error
          ? ReactMod.createElement(RnMod.Text, { testID: `settings-switch-error:${label}` }, error)
          : null,
        ReactMod.createElement(RnMod.Pressable, {
          testID: `settings-switch-toggle:${label}`,
          accessibilityRole: "switch",
          accessibilityState: { checked: value, disabled: Boolean(disabled) },
          disabled,
          onPress: () => onValueChange(!value),
        }),
      ),
  };
});

import { BotGeneralSettingsPanel } from "../client/bot-general-settings-panel.js";
import { BotGraphScreen } from "../client/bot-graph-screen.js";
import { TeamCollabSettingsScreen } from "../client/settings-screen.js";
import {
  notifyTeamBotsChanged,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  subscribeTeamBotsChanged,
} from "../client/host-registry.js";
import {
  capturePlatformAndWindow,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

function findByTestId(root: ReactTestInstance, testId: string): ReactTestInstance {
  const hit = root.findAll((node) => node.props?.testID === testId)[0];
  if (!hit) {
    throw new Error(`Could not find testID="${testId}"`);
  }
  return hit;
}

function hasTestId(root: ReactTestInstance, testId: string): boolean {
  return root.findAll((node) => node.props?.testID === testId).length > 0;
}

function makeBotSummary(overrides?: Partial<BotRuntimeSummary["bot"]>): BotRuntimeSummary {
  return {
    ...SAMPLE_BOT_SUMMARY,
    bot: {
      ...SAMPLE_BOT_SUMMARY.bot,
      ...overrides,
    },
  };
}

const TEST_HOST = {
  id: "mac-studio-01",
  label: "mac-studio-01",
};

describe("PR 3-3: virtual office config UI and live linkage", () => {
  const origEnv = capturePlatformAndWindow();

  afterEach(() => {
    restorePlatformAndWindow(origEnv);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    settingsBox.botsState = {
      status: "ready",
      revision: "rev-bots-1",
      saving: false,
      saveError: null,
      values: {
        bots: [{ id: "release-conductor", name: "Release Conductor" }],
      },
      save: botsSettingsSaveMock,
      reload: async () => {},
      reset: async () => true,
    };
    translateCalls.length = 0;
    botsSettingsSaveMock.mockReset();
    botsSettingsSaveMock.mockResolvedValue(true);
    policySaveMock.mockReset();
    policySaveMock.mockResolvedValue(true);
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("saves trimmed officeRoom/roleLabel, supports explicit null clear, validates max lengths, and handles legacy bots", async () => {
    const updateCalls: Array<Record<string, unknown>> = [];
    const notifyListener = vi.fn();
    const unsub = subscribeTeamBotsChanged(notifyListener);

    const legacySummary = makeBotSummary({ officeRoom: undefined, roleLabel: undefined });
    registerTeamCollabHost({
      hostId: "m4",
      latestSnapshot: null,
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
      updateBot: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: legacySummary };
      },
      listBots: async () => ({ hostId: "m4", bots: [legacySummary] }),
      listProviders: async () => [],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={legacySummary}
          canEdit
        />,
      );
    });

    // Legacy bot initializes empty with auto-derive placeholder keys.
    const roomInput = findByTestId(renderer.root, "bot-office-room-input");
    const roleInput = findByTestId(renderer.root, "bot-role-label-input");
    expect(roomInput.props.value).toBe("");
    expect(roleInput.props.value).toBe("");
    expect(roomInput.props.placeholder).toBe("bots.officeRoomPlaceholder");
    expect(roleInput.props.placeholder).toBe("bots.officeRolePlaceholder");
    expect(hasTestId(renderer.root, "bot-office-room-clear-btn")).toBe(false);
    expect(hasTestId(renderer.root, "bot-role-label-clear-btn")).toBe(false);

    // Boundary validation: > 64 chars for officeRoom, > 40 chars for roleLabel disables save.
    await act(async () => {
      findByTestId(renderer.root, "bot-office-room-input").props.onChangeText("a".repeat(65));
      findByTestId(renderer.root, "bot-role-label-input").props.onChangeText("b".repeat(41));
    });
    expect(hasTestId(renderer.root, "bot-office-room-error")).toBe(true);
    expect(hasTestId(renderer.root, "bot-role-label-error")).toBe(true);
    expect(findByTestId(renderer.root, "bot-general-settings-save-btn").props.disabled).toBe(true);

    // Exact boundary values trim cleanly and save.
    await act(async () => {
      findByTestId(renderer.root, "bot-office-room-input").props.onChangeText(
        `  ${"R".repeat(64)}  `,
      );
      findByTestId(renderer.root, "bot-role-label-input").props.onChangeText(
        `  ${"L".repeat(40)}  `,
      );
    });
    expect(hasTestId(renderer.root, "bot-office-room-error")).toBe(false);
    expect(hasTestId(renderer.root, "bot-role-label-error")).toBe(false);
    expect(findByTestId(renderer.root, "bot-general-settings-save-btn").props.disabled).toBe(false);

    await act(async () => {
      findByTestId(renderer.root, "bot-general-settings-save-btn").props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]?.officeRoom).toBe("R".repeat(64));
    expect(updateCalls[0]?.roleLabel).toBe("L".repeat(40));
    expect(notifyListener).toHaveBeenCalledTimes(1);
    expect(toastMocks.show).toHaveBeenCalledWith(
      "bots.toastUpdated",
      expect.objectContaining({ variant: "success" }),
    );

    // Clear via explicit Clear buttons -> sends explicit null to delete backend fields.
    await act(async () => {
      findByTestId(renderer.root, "bot-office-room-clear-btn").props.onPress();
      findByTestId(renderer.root, "bot-role-label-clear-btn").props.onPress();
    });
    expect(findByTestId(renderer.root, "bot-office-room-input").props.value).toBe("");
    expect(findByTestId(renderer.root, "bot-role-label-input").props.value).toBe("");

    await act(async () => {
      findByTestId(renderer.root, "bot-general-settings-save-btn").props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1]?.officeRoom).toBeNull();
    expect(updateCalls[1]?.roleLabel).toBeNull();
    expect(notifyListener).toHaveBeenCalledTimes(2);

    unsub();
    act(() => renderer.unmount());
  });

  it("shows explicit error toast when saving officeRoom/roleLabel fails", async () => {
    const summary = makeBotSummary({ officeRoom: "Core Room", roleLabel: "Lead" });
    registerTeamCollabHost({
      hostId: "m4",
      latestSnapshot: null,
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
      updateBot: async () => {
        throw new Error("boom");
      },
      listBots: async () => ({ hostId: "m4", bots: [summary] }),
      listProviders: async () => [],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={summary}
          canEdit
        />,
      );
    });
    await act(async () => {
      findByTestId(renderer.root, "bot-general-settings-save-btn").props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(toastMocks.error).toHaveBeenCalledWith("bots.toastError");
    act(() => renderer.unmount());
  });

  it("resets officeRoom/roleLabel drafts on bot switch and locks inputs when canEdit is false", async () => {
    const botA = makeBotSummary({ id: "bot-a", officeRoom: "North Wing", roleLabel: "Lead" });
    const botB = makeBotSummary({ id: "bot-b", officeRoom: "South Lab", roleLabel: "QA" });
    registerTeamCollabHost({
      hostId: "m4",
      latestSnapshot: null,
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
      listBots: async () => ({ hostId: "m4", bots: [botA, botB] }),
      listProviders: async () => [],
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botA}
          canEdit
        />,
      );
    });

    await act(async () => {
      findByTestId(renderer.root, "bot-office-room-input").props.onChangeText("Unsaved Room");
      findByTestId(renderer.root, "bot-role-label-input").props.onChangeText("Unsaved Role");
    });

    await act(async () => {
      renderer.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botB}
          canEdit
        />,
      );
    });

    expect(findByTestId(renderer.root, "bot-office-room-input").props.value).toBe("South Lab");
    expect(findByTestId(renderer.root, "bot-role-label-input").props.value).toBe("QA");

    await act(async () => {
      renderer.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botB}
          canEdit={false}
        />,
      );
    });

    expect(hasTestId(renderer.root, "bot-office-room-clear-btn")).toBe(false);
    expect(hasTestId(renderer.root, "bot-role-label-clear-btn")).toBe(false);
    expect(findByTestId(renderer.root, "bot-office-room-input").props.editable).toBe(false);
    expect(findByTestId(renderer.root, "bot-role-label-input").props.editable).toBe(false);

    act(() => renderer.unmount());
  });

  it("defaults office.sharePresenceSummary to true, persists toggle off while preserving bots, and broadcasts refresh", async () => {
    const notifyListener = vi.fn();
    const unsub = subscribeTeamBotsChanged(notifyListener);

    let renderer!: TestRenderer.ReactTestRenderer;
    settingsBox.policyState.values = {
      ...settingsBox.policyState.values,
      naming: DEFAULT_HOST_NAMING_SETTINGS,
    };
    await act(async () => {
      renderer = TestRenderer.create(
        <TeamCollabSettingsScreen
          theme={TEST_BOT_THEME}
          layout={{ compact: false, platform: "web" }}
          host={TEST_HOST}
          navigation={{ push: vi.fn(), pop: vi.fn(), replace: vi.fn() } as never}
          onOpenUsage={vi.fn()}
        />,
      );
    });

    const toggle = findByTestId(
      renderer.root,
      "settings-switch-toggle:settings.policyOfficeSharePresence",
    );
    expect(toggle.props.accessibilityState.checked).toBe(true);

    await act(async () => {
      toggle.props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(botsSettingsSaveMock).toHaveBeenCalledWith(
      {
        bots: [{ id: "release-conductor", name: "Release Conductor" }],
        office: {
          ...DEFAULT_TEAM_BOTS_OFFICE_SETTINGS,
          sharePresenceSummary: false,
        },
      },
      "rev-bots-1",
    );
    expect(notifyListener).toHaveBeenCalledTimes(1);
    expect(toastMocks.show).toHaveBeenCalledWith(
      "settings.toastOfficePresenceSaved",
      expect.objectContaining({ variant: "success" }),
    );

    // Explicit failure feedback when saving privacy toggle fails (first failure starts with saveError: null).
    expect(settingsBox.botsState.saveError).toBeNull();
    botsSettingsSaveMock.mockImplementationOnce(async () => {
      setBotsSnapshot({
        ...settingsBox.botsState,
        saving: false,
        saveError: "write failed",
      });
      return false;
    });
    await act(async () => {
      findByTestId(
        renderer.root,
        "settings-switch-toggle:settings.policyOfficeSharePresence",
      ).props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
    expect(toastMocks.error).toHaveBeenCalledWith("settings.toastSaveFailed");
    expect(
      translateCalls.some(
        (call) => call.key === "settings.toastSaveFailed" && call.params?.error === "write failed",
      ),
    ).toBe(true);
    expect(
      findByTestId(renderer.root, "settings-switch-error:settings.policyOfficeSharePresence").props
        .children,
    ).toBe("write failed");

    // Consecutive failure with saveError still null falls back to unknownError and fires once.
    botsSettingsSaveMock.mockImplementationOnce(async () => {
      setBotsSnapshot({
        ...settingsBox.botsState,
        saving: false,
        saveError: null,
      });
      return false;
    });
    await act(async () => {
      findByTestId(
        renderer.root,
        "settings-switch-toggle:settings.policyOfficeSharePresence",
      ).props.onPress();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(toastMocks.error).toHaveBeenCalledTimes(2);
    expect(
      translateCalls.some(
        (call) =>
          call.key === "settings.toastSaveFailed" && call.params?.error === "settings.unknownError",
      ),
    ).toBe(true);

    unsub();
    act(() => renderer.unmount());
  });

  it("invalidates BotGraphScreen topology cache and refetches on notifyTeamBotsChanged", async () => {
    vi.useFakeTimers();
    const getBotTopology = vi.fn(async () => ({
      hostId: "mac-studio-01",
      hostName: "mac-studio-01",
      mode: "live" as const,
      includeHidden: false,
      generatedAt: "2026-12-31T00:00:00.000Z",
      truncated: {
        tasks: false,
        dispatches: false,
        delegations: false,
        triggerRuns: false,
        taskEvents: false,
      },
      needsReplyBotCount: 0,
      needsReplyThreadCount: 0,
      bots: [],
      members: [],
      workspaceGroups: [],
      edges: [],
      triggers: [],
      rootTaskChoices: [],
      roomPresence: [],
    }));

    registerTeamCollabHost({
      hostId: "mac-studio-01",
      latestSnapshot: null,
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
      getBotTopology,
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <BotGraphScreen
          theme={TEST_BOT_THEME}
          layout={{ compact: false, platform: "web" }}
          host={TEST_HOST}
          params={{ hostId: "mac-studio-01", tab: "topology", viewMode: "office" }}
          navigation={{ push: vi.fn(), pop: vi.fn(), replace: vi.fn() } as never}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(getBotTopology).toHaveBeenCalledTimes(1);

    await act(async () => {
      notifyTeamBotsChanged();
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });

    expect(getBotTopology).toHaveBeenCalledTimes(2);
    act(() => renderer.unmount());
  });

  it("keeps EN/ZH office config i18n keys symmetric, free of forbidden terms, and zero hardcoded copy", () => {
    const botsKeys = [
      "officeSection",
      "officeSectionHint",
      "officeRoomLabel",
      "officeRoomPlaceholder",
      "officeRoleLabel",
      "officeRolePlaceholder",
      "officeClearAction",
      "officeCharCount",
      "officeRoomErrorTooLong",
      "officeRoleErrorTooLong",
    ] as const;
    const settingsKeys = [
      "policyOfficeSharePresence",
      "policyOfficeSharePresenceHint",
      "toastOfficePresenceSaved",
    ] as const;
    const graphKeys = ["officeBadgeApprovalShortOne", "officeBadgeApprovalShort"] as const;

    const cjkRe = /[\u4e00-\u9fff]/;
    const forbiddenZhRe = /\b(Bot|Owner|Agent|P0|P1)\b/;

    for (const key of botsKeys) {
      const enVal = enMessages.bots[key];
      const zhVal = zhCNMessages.bots[key];
      expect(typeof enVal, `en bots.${key}`).toBe("string");
      expect(typeof zhVal, `zh bots.${key}`).toBe("string");
      expect(cjkRe.test(enVal), `en bots.${key} contains CJK`).toBe(false);
      expect(forbiddenZhRe.test(zhVal), `zh bots.${key} contains forbidden term`).toBe(false);
    }
    for (const key of settingsKeys) {
      const enVal = enMessages.settings[key];
      const zhVal = zhCNMessages.settings[key];
      expect(typeof enVal, `en settings.${key}`).toBe("string");
      expect(typeof zhVal, `zh settings.${key}`).toBe("string");
      expect(cjkRe.test(enVal), `en settings.${key} contains CJK`).toBe(false);
      expect(forbiddenZhRe.test(zhVal), `zh settings.${key} contains forbidden term`).toBe(false);
    }
    for (const key of graphKeys) {
      const enVal = enMessages.botGraph[key];
      const zhVal = zhCNMessages.botGraph[key];
      expect(typeof enVal, `en botGraph.${key}`).toBe("string");
      expect(typeof zhVal, `zh botGraph.${key}`).toBe("string");
      expect(cjkRe.test(enVal), `en botGraph.${key} contains CJK`).toBe(false);
      expect(forbiddenZhRe.test(zhVal), `zh botGraph.${key} contains forbidden term`).toBe(false);
    }

    expect(enMessages.botGraph.officeBadgeApprovalShortOne).toBe("{{count}} approval");
    expect(enMessages.botGraph.officeBadgeApprovalShort).toBe("{{count}} approvals");

    // Verify new office section in BotGeneralSettingsPanel has no hardcoded CJK strings.
    const generalSrc = readFileSync(path.resolve("client/bot-general-settings-panel.tsx"), "utf8");
    const officeSlice = generalSrc.slice(
      generalSrc.indexOf('testID="bot-general-office-section"'),
      generalSrc.indexOf('testID="bot-general-settings-footer"'),
    );
    expect(officeSlice.length).toBeGreaterThan(100);
    expect(cjkRe.test(officeSlice)).toBe(false);
  });
});
