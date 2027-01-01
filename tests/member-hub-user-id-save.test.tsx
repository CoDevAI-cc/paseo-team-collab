import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import {
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  DEFAULT_HOST_NAMING_SETTINGS,
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  teamCollabMemberUpsertRpc,
  teamCollabRosterStatusRpc,
  type RosterMemberStatus,
} from "../shared/contracts.js";
import { SecretStore } from "../server/secret-store.js";

function lookupEn(key: string, params?: Record<string, string | number>): string {
  const parts = key.split(".");
  let cursor: unknown = enMessages;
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

const rpcState = vi.hoisted(() => ({
  rosterHandler: vi.fn<
    (_input: unknown) => Promise<{
      members: RosterMemberStatus[];
      policies: {
        enforceWorktreeOnCreate: boolean;
        blockUnclaimedGitCommitPush: boolean;
        allowSharedLocalCheckoutCommit: boolean;
        retentionDays: number;
        auditRetentionDays: number;
        dailyMemberBudgetUsd: number;
        dailyWorkspaceBudgetUsd: number;
        botThreadTaskAutoArchiveHours: number;
        hostAdminMemberIds: string[];
      };
      discoveredAccounts: unknown[];
      discoveredSshKeys: string[];
      detectedServerHint: null;
      topologySyncDefaultEnabled?: boolean;
    }>
  >(async () => ({
    members: [],
    policies: {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: 90,
      auditRetentionDays: 180,
      dailyMemberBudgetUsd: 0,
      dailyWorkspaceBudgetUsd: 0,
      botThreadTaskAutoArchiveHours: 24,
      hostAdminMemberIds: [],
    },
    discoveredAccounts: [],
    discoveredSshKeys: [],
    detectedServerHint: null,
    topologySyncDefaultEnabled: false,
  })),
  upsertHandler: vi.fn<
    (_input: unknown) => Promise<{ member: RosterMemberStatus | null; success: boolean }>
  >(async () => ({ member: null, success: true })),
  noopHandler: vi.fn(async (_input: unknown) => ({ supported: false })),
  toast: {
    show: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

const stableSettingsState = {
  status: "ready" as const,
  values: {
    members: [],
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
    modelRouting: DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
    soundAlerts: DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  },
  revision: "1",
  saving: false,
  saveError: null,
  save: vi.fn(async () => true),
};

const stableT = (key: string, params?: Record<string, string | number>) => lookupEn(key, params);
const stableHosts: never[] = [];
const stableSetDefaultMemberId = vi.fn();
const stableSidebarPrefs = {};
const stableUpdateSidebarPrefs = vi.fn();

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: () => null,
  useRpc: (contract: { name?: string }) => {
    if (contract?.name === teamCollabRosterStatusRpc.name) {
      return rpcState.rosterHandler;
    }
    if (contract?.name === teamCollabMemberUpsertRpc.name) {
      return rpcState.upsertHandler;
    }
    return rpcState.noopHandler;
  },
  useSettings: () => stableSettingsState,
  useTranslation: () => ({
    t: stableT,
    locale: "en",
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
      ReactMod.createElement(RnMod.View, null, children),
    SettingsRow: ({ label, children }: { label: string; children?: React.ReactNode }) =>
      ReactMod.createElement(
        RnMod.View,
        null,
        ReactMod.createElement(RnMod.Text, null, label),
        children,
      ),
    SettingsSection: ({ title, children }: { title?: string; children?: React.ReactNode }) =>
      ReactMod.createElement(
        RnMod.View,
        null,
        title ? ReactMod.createElement(RnMod.Text, null, title) : null,
        children,
      ),
    SettingsSelect: ({ label }: { label?: string }) =>
      ReactMod.createElement(
        RnMod.View,
        null,
        label ? ReactMod.createElement(RnMod.Text, null, label) : null,
      ),
    SettingsSwitch: ({
      value,
      onValueChange,
    }: {
      value?: boolean;
      onValueChange?(next: boolean): void;
    }) =>
      ReactMod.createElement(RnMod.Pressable, {
        accessibilityRole: "switch",
        accessibilityState: { checked: Boolean(value) },
        onPress: () => onValueChange?.(!value),
      }),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("TextInput", props),
    useToast: () => rpcState.toast,
  };
});

vi.mock("../client/host-registry.js", () => ({
  useTeamCollabHosts: () => stableHosts,
}));

vi.mock("../client/messages.js", () => ({
  useTeamCollabTranslation: () => ({
    t: stableT,
    locale: "en",
  }),
}));

vi.mock("../client/model-routing-settings-section.js", () => ({
  ModelRoutingSettingsSection: () => null,
}));

vi.mock("../client/naming-settings-section.js", () => ({
  NamingSettingsSection: () => null,
}));

vi.mock("../client/sound-settings-section.js", () => ({
  SoundSettingsSection: () => null,
}));

vi.mock("../client/sound-engine.js", () => ({
  setHostNotificationFilterCache: vi.fn(),
  setHostSoundAlertSettingsCache: vi.fn(),
}));

vi.mock("../client/web.js", () => ({
  getDeviceReaderId: () => "device-test",
  useDefaultMemberId: () => ["jerry", stableSetDefaultMemberId],
  useSidebarPreferences: () => [stableSidebarPrefs, stableUpdateSidebarPrefs],
}));

import { TeamCollabSettingsScreen } from "../client/settings-screen.js";

const TEST_THEME: PluginTheme = {
  mode: "dark",
  colors: {
    background: "#0b0d10",
    surface0: "#111419",
    surface1: "#171b22",
    surface2: "#1f242d",
    border: "#2a313d",
    borderMuted: "#222832",
    foreground: "#f4f7fb",
    foregroundMuted: "#98a2b3",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

const TEST_HOST_PROPS = {
  theme: TEST_THEME,
  layout: {
    width: 1024,
    height: 900,
    compact: false,
    platform: "web",
  },
  host: {
    id: "host-local",
    label: "Local",
    connected: true,
    isCurrent: true,
  },
  onOpenUsage: () => {},
} as unknown as PluginSurfaceProps & { onOpenUsage(): void };

function collectText(node: TestRenderer.ReactTestInstance): string {
  const out: string[] = [];
  const visit = (cur: TestRenderer.ReactTestInstance | string) => {
    if (typeof cur === "string") {
      out.push(cur);
      return;
    }
    for (const child of cur.children) {
      visit(child);
    }
  };
  visit(node);
  return out.join(" ");
}

function findButtonByLabel(
  root: TestRenderer.ReactTestInstance,
  label: string,
): TestRenderer.ReactTestInstance {
  const matches = root.findAll(
    (n) =>
      typeof n.props?.onPress === "function" &&
      (n.props.accessibilityLabel === label || n.props.label === label),
  );
  const match = matches[matches.length - 1];
  if (!match) {
    throw new Error(`Button "${label}" not found`);
  }
  return match;
}

describe("member edit modal hubUserId save regression", () => {
  let tmpDir: string;
  let store: SecretStore;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-hub-uid-"));
    const rosterPath = path.join(tmpDir, "roster.json");
    const secretsPath = path.join(tmpDir, "secrets.json");
    fs.writeFileSync(
      rosterPath,
      JSON.stringify(
        {
          version: 1,
          members: [
            {
              id: "jerry",
              name: "jerry",
              email: "jerry@codevai.cc",
              teams: [],
              gitProvider: "gitea",
              gitUsername: "jerry",
              giteaUsername: "jerry",
              githubUsername: "goodideal",
              enabled: true,
            },
          ],
          removedIds: [],
          initialHostSeeded: true,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      secretsPath,
      JSON.stringify(
        {
          version: 1,
          giteaMigrationCompletedAt: "2026-12-24T16:17:28.261Z",
          secrets: {
            jerry: {
              updatedAt: "2026-12-24T16:17:28.261Z",
              gitProvider: "gitea",
              giteaUrl: "https://git.ezcloud.cc",
              githubToken: "ghp_fake_test_token_1234567890",
              platformCredentials: [
                {
                  id: "gitea-git.ezcloud.cc",
                  provider: "gitea",
                  serverUrl: "https://git.ezcloud.cc",
                  username: "jerry",
                },
                {
                  id: "github-github.com",
                  provider: "github",
                  serverUrl: "https://github.com",
                  username: "goodideal",
                  token: "ghp_fake_test_token_1234567890",
                },
              ],
            },
          },
          botSecrets: {},
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    store = new SecretStore({ dataDir: tmpDir, hostTeaConfigPaths: [] });
    rpcState.rosterHandler.mockImplementation(async () => ({
      members: store.getRosterStatuses([]),
      policies: {
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
        auditRetentionDays: 180,
        dailyMemberBudgetUsd: 0,
        dailyWorkspaceBudgetUsd: 0,
        botThreadTaskAutoArchiveHours: 24,
        hostAdminMemberIds: [],
      },
      discoveredAccounts: [],
      discoveredSshKeys: [],
      detectedServerHint: null,
    }));
    rpcState.upsertHandler.mockImplementation(async (rawInput: unknown) => {
      const parsed = teamCollabMemberUpsertRpc.input.parse(rawInput);
      const updated = await store.upsertMemberAsync(parsed.member, parsed.credentials);
      return { member: updated, success: true };
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function mountAndOpenJerryEdit() {
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(React.createElement(TeamCollabSettingsScreen, TEST_HOST_PROPS));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(rpcState.rosterHandler).toHaveBeenCalled();
    const editBtn = findButtonByLabel(tree.root, enMessages.settings.editAction);
    await act(async () => {
      editBtn.props.onPress();
    });
    return tree;
  }

  it("saves hubUserId=3 for migrated metadata-only Gitea member, persists across reload, and clears explicitly", async () => {
    const tree = await mountAndOpenJerryEdit();
    const modal = tree.root.findByProps({ testID: "mock-modal" });
    const hubInput = modal.find(
      (n) =>
        typeof n.props?.onChangeText === "function" &&
        n.props.placeholder === enMessages.settings.fieldHubUserIdPlaceholder,
    );
    expect(hubInput.props.value).toBe("");

    await act(async () => {
      hubInput.props.onChangeText("3");
    });

    const saveBtn = findButtonByLabel(modal, enMessages.settings.saveMemberAction);
    await act(async () => {
      saveBtn.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(rpcState.toast.error).not.toHaveBeenCalled();
    expect(rpcState.upsertHandler).toHaveBeenCalledTimes(1);
    const savedPayload = rpcState.upsertHandler.mock.calls[0]?.[0] as {
      member: { id: string; hubUserId?: number };
    };
    expect(savedPayload.member.id).toBe("jerry");
    expect(savedPayload.member.hubUserId).toBe(3);

    // Modal closes on successful save
    expect(tree.root.findAllByProps({ testID: "mock-modal" })).toHaveLength(0);

    // Fresh SecretStore reload sees hubUserId=3 in roster.json and preserves both platform entries
    const reloaded = new SecretStore({ dataDir: tmpDir, hostTeaConfigPaths: [] });
    const rawRoster = JSON.parse(fs.readFileSync(path.join(tmpDir, "roster.json"), "utf8")) as {
      members: Array<{ id: string; hubUserId?: number }>;
    };
    expect(rawRoster.members.find((m) => m.id === "jerry")?.hubUserId).toBe(3);
    const reloadedJerry = reloaded.getRosterStatuses([]).find((m) => m.id === "jerry");
    expect(reloadedJerry?.hubUserId).toBe(3);
    expect(reloadedJerry?.credentials.platformCredentials.map((c) => c.id)).toEqual([
      "gitea-git.ezcloud.cc",
      "github-github.com",
    ]);
    expect(reloadedJerry?.credentials.hasGithubToken).toBe(true);

    // Reopen edit modal -> hubUserId is hydrated as "3" -> clear explicitly -> persisted without hubUserId
    const editBtnAgain = findButtonByLabel(tree.root, enMessages.settings.editAction);
    await act(async () => {
      editBtnAgain.props.onPress();
    });
    const modalAgain = tree.root.findByProps({ testID: "mock-modal" });
    const hubInputAgain = modalAgain.find(
      (n) =>
        typeof n.props?.onChangeText === "function" &&
        n.props.placeholder === enMessages.settings.fieldHubUserIdPlaceholder,
    );
    expect(hubInputAgain.props.value).toBe("3");

    await act(async () => {
      hubInputAgain.props.onChangeText("");
    });
    const saveBtnAgain = findButtonByLabel(modalAgain, enMessages.settings.saveMemberAction);
    await act(async () => {
      saveBtnAgain.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    const clearedRoster = JSON.parse(fs.readFileSync(path.join(tmpDir, "roster.json"), "utf8")) as {
      members: Array<{ id: string; hubUserId?: number }>;
    };
    const clearedJerryRaw = clearedRoster.members.find((m) => m.id === "jerry");
    expect(clearedJerryRaw?.hubUserId).toBeUndefined();
    expect("hubUserId" in (clearedJerryRaw ?? {})).toBe(false);
    const reloadedAfterClear = new SecretStore({ dataDir: tmpDir, hostTeaConfigPaths: [] });
    expect(reloadedAfterClear.getRosterStatuses([]).find((m) => m.id === "jerry")?.hubUserId).toBe(
      undefined,
    );

    await act(async () => tree.unmount());
  });

  it("shows explicit inline error above actions and toast on validation failure", async () => {
    const tree = await mountAndOpenJerryEdit();
    const modal = tree.root.findByProps({ testID: "mock-modal" });
    const hubInput = modal.find(
      (n) =>
        typeof n.props?.onChangeText === "function" &&
        n.props.placeholder === enMessages.settings.fieldHubUserIdPlaceholder,
    );
    await act(async () => {
      hubInput.props.onChangeText("0");
    });

    const saveBtn = findButtonByLabel(modal, enMessages.settings.saveMemberAction);
    await act(async () => {
      saveBtn.props.onPress();
    });

    expect(rpcState.upsertHandler).not.toHaveBeenCalled();
    const errBanner = modal.findByProps({ testID: "member-modal-error" });
    expect(collectText(errBanner)).toContain(enMessages.settings.validationHubUserIdInvalid);
    expect(rpcState.toast.error).toHaveBeenCalledWith(
      enMessages.settings.validationHubUserIdInvalid,
    );

    // Confirm error banner renders directly before modal actions row
    const modalContent = modal.find(
      (n) =>
        Array.isArray(n.children) &&
        n.children.some((c) => typeof c !== "string" && c.props?.testID === "member-modal-error"),
    );
    const childList = modalContent.children.filter(
      (c): c is TestRenderer.ReactTestInstance => typeof c !== "string",
    );
    const errIdx = childList.findIndex((c) => c.props?.testID === "member-modal-error");
    expect(errIdx).toBe(childList.length - 2);

    await act(async () => tree.unmount());
  });

  it("shows explicit inline error and toast when upsertMember RPC fails", async () => {
    rpcState.upsertHandler.mockRejectedValueOnce(new Error("disk write denied"));
    const tree = await mountAndOpenJerryEdit();
    const modal = tree.root.findByProps({ testID: "mock-modal" });
    const hubInput = modal.find(
      (n) =>
        typeof n.props?.onChangeText === "function" &&
        n.props.placeholder === enMessages.settings.fieldHubUserIdPlaceholder,
    );
    await act(async () => {
      hubInput.props.onChangeText("3");
    });

    const saveBtn = findButtonByLabel(modal, enMessages.settings.saveMemberAction);
    await act(async () => {
      saveBtn.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(rpcState.upsertHandler).toHaveBeenCalledTimes(1);
    // Modal stays open on RPC failure
    expect(tree.root.findAllByProps({ testID: "mock-modal" })).toHaveLength(1);
    const errBanner = modal.findByProps({ testID: "member-modal-error" });
    expect(collectText(errBanner)).toContain("disk write denied");
    expect(rpcState.toast.error).toHaveBeenCalledWith(
      lookupEn("settings.toastSaveFailed", { error: "disk write denied" }),
    );

    await act(async () => tree.unmount());
  });

  it("still rejects non-Gitea credential with empty token and SSH key", async () => {
    const tree = await mountAndOpenJerryEdit();
    const modal = tree.root.findByProps({ testID: "mock-modal" });
    // Only the GitHub token field has a stored secret; toggle clear on it
    const clearBtn = findButtonByLabel(modal, enMessages.settings.clearCredential);
    await act(async () => {
      clearBtn.props.onPress();
    });

    const saveBtn = findButtonByLabel(modal, enMessages.settings.saveMemberAction);
    await act(async () => {
      saveBtn.props.onPress();
    });

    expect(rpcState.upsertHandler).not.toHaveBeenCalled();
    const errBanner = modal.findByProps({ testID: "member-modal-error" });
    expect(collectText(errBanner)).toContain(enMessages.settings.validationCredentialEmpty);
    expect(rpcState.toast.error).toHaveBeenCalledWith(
      enMessages.settings.validationCredentialEmpty,
    );

    await act(async () => tree.unmount());
  });

  it("R1 H2: renders topologySyncEnabled from default when unset and persists explicit false on one click", async () => {
    const prevSave = stableSettingsState.save;
    const prevVal = (stableSettingsState.values as Record<string, unknown>).topologySyncEnabled;
    const saveMock = vi.fn(async () => true);
    stableSettingsState.save = saveMock;

    try {
      // Case 1: unset (undefined) + Hub-attached default true -> switch ON, one click saves explicit false
      delete (stableSettingsState.values as Record<string, unknown>).topologySyncEnabled;
      rpcState.rosterHandler.mockResolvedValueOnce({
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
          auditRetentionDays: 180,
          dailyMemberBudgetUsd: 0,
          dailyWorkspaceBudgetUsd: 0,
          botThreadTaskAutoArchiveHours: 24,
          hostAdminMemberIds: [],
        },
        discoveredAccounts: [],
        discoveredSshKeys: [],
        detectedServerHint: null,
        topologySyncDefaultEnabled: true,
      });

      let tree1!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree1 = TestRenderer.create(React.createElement(TeamCollabSettingsScreen, TEST_HOST_PROPS));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const swOn = tree1.root.findAll(
        (n) =>
          typeof n.props?.onValueChange === "function" &&
          n.props?.label === enMessages.settings.policyTopologySync,
      )[0];
      expect(swOn).toBeDefined();
      expect(swOn!.props.value).toBe(true);
      expect(swOn!.props.hint).toBe(enMessages.settings.policyTopologySyncDefaultOnHint);
      await act(async () => {
        swOn!.props.onValueChange(false);
        await Promise.resolve();
      });
      expect(saveMock).toHaveBeenCalledTimes(1);
      expect((saveMock.mock.calls[0] as unknown[])[0]).toMatchObject({
        topologySyncEnabled: false,
      });
      await act(async () => tree1.unmount());

      // Case 2: explicit false + Hub-attached default true -> switch stays OFF
      (stableSettingsState.values as Record<string, unknown>).topologySyncEnabled = false;
      rpcState.rosterHandler.mockResolvedValueOnce({
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
          auditRetentionDays: 180,
          dailyMemberBudgetUsd: 0,
          dailyWorkspaceBudgetUsd: 0,
          botThreadTaskAutoArchiveHours: 24,
          hostAdminMemberIds: [],
        },
        discoveredAccounts: [],
        discoveredSshKeys: [],
        detectedServerHint: null,
        topologySyncDefaultEnabled: true,
      });

      let tree2!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree2 = TestRenderer.create(React.createElement(TeamCollabSettingsScreen, TEST_HOST_PROPS));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const swOff = tree2.root.findAll(
        (n) =>
          typeof n.props?.onValueChange === "function" &&
          n.props?.label === enMessages.settings.policyTopologySync,
      )[0];
      expect(swOff).toBeDefined();
      expect(swOff!.props.value).toBe(false);
      await act(async () => tree2.unmount());
    } finally {
      stableSettingsState.save = prevSave;
      if (prevVal === undefined) {
        delete (stableSettingsState.values as Record<string, unknown>).topologySyncEnabled;
      } else {
        (stableSettingsState.values as Record<string, unknown>).topologySyncEnabled = prevVal;
      }
    }
  });
});
