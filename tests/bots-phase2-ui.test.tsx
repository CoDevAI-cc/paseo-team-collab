import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as previewHost from "../preview/host.js";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
});

import { BotDock } from "../client/bot-dock.js";
import { BotEditorModal } from "../client/bot-editor-modal.js";
import { BotGeneralSettingsPanel } from "../client/bot-general-settings-panel.js";
import {
  getTeamCollabHostEntry,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import {
  publishPrimaryBotPreference,
  resetMemberPrefsSyncForTests,
} from "../client/member-prefs-sync.js";
import {
  getSidebarPreferences,
  resetSidebarPreferencesForTests,
  updateSidebarPreferences,
} from "../client/web.js";
import type { BotRuntimeSummary } from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectTextContent,
  findByTestIdUnique,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();
const ORIGINAL_LOCAL_STORAGE = (globalThis as { localStorage?: unknown }).localStorage;

function makeSummary(
  overrides: Omit<Partial<BotRuntimeSummary>, "bot"> & {
    bot?: Partial<BotRuntimeSummary["bot"]>;
  },
): BotRuntimeSummary {
  const base = structuredClone(SAMPLE_BOT_SUMMARY);
  return {
    ...base,
    ...overrides,
    bot: {
      ...base.bot,
      ...overrides.bot,
    },
  };
}

describe("Team Bots Phase 2 UI: Primary Bot Dock & Delegation Editor", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    if (ORIGINAL_LOCAL_STORAGE === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage?: unknown }).localStorage = ORIGINAL_LOCAL_STORAGE;
    }
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetMemberPrefsSyncForTests();
    resetSidebarPreferencesForTests();
    toastMocks.show.mockReset();
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
    toastMocks.info.mockReset();
    vi.restoreAllMocks();
  });

  it("preserves ensurePrimaryBot through freezeHostEntry, renders deterministic Sparkles badge, and warns on failed cross-host demotion", async () => {
    setPlatformOs("web");
    const storageMap = new Map<string, string>();
    storageMap.set(
      "@paseo:daemon-registry",
      JSON.stringify({
        hosts: [{ serverId: "m4", connections: [{ url: "ws://127.0.0.1:6767" }] }],
      }),
    );
    const mockStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    };
    (globalThis as { localStorage?: unknown }).localStorage = mockStorage;
    (globalThis as { window?: unknown }).window = {
      localStorage: mockStorage,
    };

    const m4PersonalPrimary = makeSummary({
      hostId: "m4",
      bot: {
        id: "m4-personal",
        name: "Local Chief",
        scope: "personal",
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: true,
      },
    });
    const m4PersonalSecondary = makeSummary({
      hostId: "m4",
      bot: {
        id: "m4-alt",
        name: "Alt Assistant",
        scope: "personal",
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: false,
      },
    });
    const remoteDuplicatePrimary = makeSummary({
      hostId: "ez-dev1",
      bot: {
        id: "dev1-personal",
        name: "Remote Primary",
        scope: "personal",
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: true,
      },
    });

    const ensureCalls: Array<Record<string, unknown>> = [];
    const regM4 = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "m4", bots: [m4PersonalPrimary, m4PersonalSecondary] }),
      ensurePrimaryBot: async (input) => {
        ensureCalls.push(input);
        return { ok: true, created: false, summary: m4PersonalSecondary };
      },
      updateBot: async (input) => ({
        ok: true,
        summary: makeSummary({
          hostId: "m4",
          bot: { id: input.botId, isPrimaryPersonalBot: input.isPrimaryPersonalBot },
        }),
      }),
    });

    // Verify freezeHostEntry keeps ensurePrimaryBot intact
    expect(typeof getTeamCollabHostEntry("m4")?.ensurePrimaryBot).toBe("function");

    const regRemote = registerTeamCollabHost({
      hostId: "ez-dev1",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "ez-dev1",
        members: [],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "ez-dev1", bots: [remoteDuplicatePrimary] }),
      updateBot: async () => {
        throw new Error("ez-dev1 offline");
      },
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotDock, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            isCompactOrTouch: false,
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      // Deterministic tie-breaker: local m4-personal renders the single primary Sparkles badge, not dev1-personal
      expect(findByTestIdUnique(renderer!.root, "bot-primary-badge-m4-personal")).toBeTruthy();
      expect(
        renderer!.root.findAll(
          (n: ReactTestInstance) => n.props?.testID === "bot-primary-badge-dev1-personal",
        ),
      ).toHaveLength(0);

      // Open m4-alt tile menu & claim it as primary -> demotes ez-dev1 primary (fails -> warning toast!)
      const altTile = renderer!.root.find(
        (n: ReactTestInstance) =>
          n.props?.accessibilityRole === "button" &&
          n.props?.accessibilityLabel === "Alt Assistant",
      );
      await act(async () => {
        altTile.props.onLongPress();
      });
      const claimBtn = findByTestIdUnique(renderer!.root, "bot-menu-set-primary-m4-alt");
      await act(async () => {
        await claimBtn.props.onPress();
      });

      expect(ensureCalls).toEqual([
        { actorMemberId: "jerry", claimBotId: "m4-alt", createIfMissing: false },
      ]);
      expect(toastMocks.show).toHaveBeenCalledWith(
        "bots.primaryCrossHostDemoteWarn",
        expect.objectContaining({ variant: "warning" }),
      );
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      regM4.dispose();
      regRemote.dispose();
    }
  });

  it("BotEditorModal filters allowedDelegateBotIds when switching to team scope and submits primary/allowlist fields", async () => {
    setPlatformOs("web");
    (globalThis as { window?: unknown }).window = {};

    const createCalls: Array<Record<string, unknown>> = [];
    const personalPeer = makeSummary({
      hostId: "m4",
      bot: {
        id: "peer-personal",
        name: "Personal Peer",
        scope: "personal",
        ownerMemberId: "jerry",
      },
    });
    const teamPeer = makeSummary({
      hostId: "m4",
      bot: { id: "peer-team", name: "Team Ops", scope: "team", ownerMemberId: "jerry" },
    });

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "m4", bots: [personalPeer, teamPeer] }),
      createBot: async (input) => {
        createCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          summary: makeSummary({ hostId: "m4", bot: { id: "new-bot", name: input.name } }),
        };
      },
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      // Under initial "personal" scope: primary toggle & both peer-personal + peer-team visible
      expect(findByTestIdUnique(renderer!.root, "bot-editor-primary-on")).toBeTruthy();
      expect(findByTestIdUnique(renderer!.root, "bot-editor-delegate-peer-personal")).toBeTruthy();
      expect(findByTestIdUnique(renderer!.root, "bot-editor-delegate-peer-team")).toBeTruthy();

      // Type custom name, select both downstream peers & toggle primary ON
      const createNameInput = renderer!.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
      )[0];
      expect(createNameInput).toBeDefined();
      await act(async () => {
        createNameInput!.props.onChangeText("Team Filter Bot");
        findByTestIdUnique(renderer!.root, "bot-editor-primary-on").props.onPress();
        findByTestIdUnique(renderer!.root, "bot-editor-delegate-peer-personal").props.onPress();
        findByTestIdUnique(renderer!.root, "bot-editor-delegate-peer-team").props.onPress();
      });

      // Switch scope to "team" -> primary toggle disappears & personal peer is excluded
      const teamScopeBtn = renderer!.root
        .findAll((n: ReactTestInstance) => n.props?.accessibilityRole === "button")
        .find((n) => collectTextContent(n).join(" ").includes("bots.scopeTeam"));
      expect(teamScopeBtn).toBeDefined();
      await act(async () => {
        teamScopeBtn!.props.onPress();
      });

      expect(
        renderer!.root.findAll(
          (n: ReactTestInstance) => n.props?.testID === "bot-editor-primary-on",
        ),
      ).toHaveLength(0);
      expect(
        renderer!.root.findAll(
          (n: ReactTestInstance) => n.props?.testID === "bot-editor-delegate-peer-personal",
        ),
      ).toHaveLength(0);
      expect(findByTestIdUnique(renderer!.root, "bot-editor-delegate-peer-team")).toBeTruthy();

      // Submit -> isPrimaryPersonalBot=false and only peer-team remains in allowedDelegateBotIds
      const submitBtn = renderer!.root
        .findAll((n: ReactTestInstance) => n.props?.accessibilityRole === "button")
        .find((n) => collectTextContent(n).join(" ").includes("bots.createAction"));
      expect(submitBtn).toBeDefined();
      await act(async () => {
        await submitBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]!.scope).toBe("team");
      expect(createCalls[0]!.isPrimaryPersonalBot).toBe(false);
      expect(createCalls[0]!.allowedDelegateBotIds).toEqual(["peer-team"]);
    } finally {
      await act(async () => {
        renderer?.unmount();
      });
      reg.dispose();
    }
  });

  it("supports empty-dock primary creation with concurrency guard, Editor cross-host demotion warning, and clears sameHostBots across host switches", async () => {
    setPlatformOs("web");
    (globalThis as { window?: unknown }).window = {};

    let resolveEnsure!: (val: {
      ok: boolean;
      created: boolean;
      summary: BotRuntimeSummary | null;
    }) => void;
    const ensureSpy = vi.fn(
      () =>
        new Promise<{ ok: boolean; created: boolean; summary: BotRuntimeSummary | null }>((r) => {
          resolveEnsure = r;
        }),
    );

    const regEmpty = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "m4", bots: [] }),
      ensurePrimaryBot: ensureSpy,
    });

    let dockRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        dockRenderer = TestRenderer.create(
          React.createElement(BotDock, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            isCompactOrTouch: false,
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      const emptyCreateBtn = findByTestIdUnique(dockRenderer!.root, "bot-dock-create-primary-btn");
      await act(async () => {
        emptyCreateBtn.props.onPress();
        emptyCreateBtn.props.onPress();
      });
      expect(ensureSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveEnsure({ ok: true, created: true, summary: null });
        await Promise.resolve();
      });
    } finally {
      await act(async () => {
        dockRenderer?.unmount();
      });
      regEmpty.dispose();
    }

    // Editor cross-host demotion on primary toggle & stale host bot list reset
    const remotePrimary = makeSummary({
      hostId: "ez-dev1",
      bot: {
        id: "dev1-chief",
        name: "Dev1 Chief",
        scope: "personal",
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: true,
      },
    });
    const hostAPeer = makeSummary({
      hostId: "m4",
      bot: { id: "host-a-peer", name: "Host A Peer", scope: "team", ownerMemberId: "jerry" },
    });
    const hostBPeer = makeSummary({
      hostId: "ez-dev2",
      bot: { id: "host-b-peer", name: "Host B Peer", scope: "team", ownerMemberId: "jerry" },
    });

    const regA = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "m4", bots: [hostAPeer] }),
      createBot: async (input) => ({
        ok: true,
        summary: makeSummary({ hostId: "m4", bot: { id: "created-p", name: input.name } }),
      }),
    });
    const regRemote = registerTeamCollabHost({
      hostId: "ez-dev1",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "ez-dev1",
        members: [],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "ez-dev1", bots: [remotePrimary] }),
      updateBot: async () => {
        throw new Error("remote offline");
      },
    });
    let resolveHostB!: (v: { hostId: string; bots: BotRuntimeSummary[] }) => void;
    let hostBListCalls = 0;
    const regB = registerTeamCollabHost({
      hostId: "ez-dev2",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "ez-dev2",
        members: [],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: () => {
        hostBListCalls += 1;
        if (hostBListCalls === 1) {
          return new Promise((r) => {
            resolveHostB = r;
          });
        }
        return Promise.resolve({ hostId: "ez-dev2", bots: [hostBPeer] });
      },
      createBot: async (input) => ({
        ok: true,
        summary: makeSummary({ hostId: "ez-dev2", bot: { id: "created-b", name: input.name } }),
      }),
    });

    let edRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        edRenderer = TestRenderer.create(
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(findByTestIdUnique(edRenderer!.root, "bot-editor-delegate-host-a-peer")).toBeTruthy();

      // Close then re-open pointing at ez-dev2 while listBots is pending -> host-a-peer must NOT linger
      await act(async () => {
        edRenderer!.update(
          React.createElement(BotEditorModal, {
            open: false,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
          }),
        );
      });
      await act(async () => {
        edRenderer!.update(
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "ez-dev2",
          }),
        );
      });
      expect(
        edRenderer!.root.findAll(
          (n: ReactTestInstance) => n.props?.testID === "bot-editor-delegate-host-a-peer",
        ),
      ).toHaveLength(0);
      await act(async () => {
        resolveHostB({ hostId: "ez-dev2", bots: [hostBPeer] });
        await Promise.resolve();
      });
      expect(findByTestIdUnique(edRenderer!.root, "bot-editor-delegate-host-b-peer")).toBeTruthy();

      // Now reopen on m4, enable primary toggle, submit -> cross-host demotion warning fires
      await act(async () => {
        edRenderer!.update(
          React.createElement(BotEditorModal, {
            open: false,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
          }),
        );
      });
      await act(async () => {
        edRenderer!.update(
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const m4NameInput = edRenderer!.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
      )[0];
      expect(m4NameInput).toBeDefined();
      await act(async () => {
        m4NameInput!.props.onChangeText("M4 Primary Bot");
        findByTestIdUnique(edRenderer!.root, "bot-editor-primary-on").props.onPress();
      });
      const submitBtn = edRenderer!.root
        .findAll((n: ReactTestInstance) => n.props?.accessibilityRole === "button")
        .find((n) => collectTextContent(n).join(" ").includes("bots.createAction"));
      await act(async () => {
        await submitBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(toastMocks.show).toHaveBeenCalledWith(
        "bots.primaryCrossHostDemoteWarn",
        expect.objectContaining({ variant: "warning" }),
      );
    } finally {
      await act(async () => {
        edRenderer?.unmount();
      });
      regA.dispose();
      regRemote.dispose();
      regB.dispose();
    }
  });

  it("anchors Primary Bot at slot 0 ahead of pinned bots, preserves legacy badge, locks primary controls cleanly, and syncs modern hosts without redundant updateBot", async () => {
    setPlatformOs("web");
    const storageMap = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    };
    (globalThis as { localStorage?: unknown }).localStorage = mockStorage;
    (globalThis as { window?: unknown }).window = {
      localStorage: mockStorage,
    };

    const m4Primary = makeSummary({
      hostId: "m4",
      bot: {
        id: "bot-chief",
        name: "Chief Bot",
        scope: "personal",
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: true,
        createdAt: "2026-12-17T03:00:00.000Z",
      },
    });
    const m4PinA = makeSummary({
      hostId: "m4",
      bot: {
        id: "bot-a",
        name: "Bot A",
        scope: "personal",
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: false,
        createdAt: "2026-12-17T01:00:00.000Z",
      },
    });
    const m4PinB = makeSummary({
      hostId: "m4",
      bot: {
        id: "bot-b",
        name: "Bot B",
        scope: "personal",
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: false,
        createdAt: "2026-12-17T02:00:00.000Z",
      },
    });
    const remotePeer = makeSummary({
      hostId: "ez-dev1",
      bot: {
        id: "remote-worker",
        name: "Remote Worker",
        scope: "personal",
        ownerMemberId: "jerry",
        isPrimaryPersonalBot: false,
      },
    });

    // Legacy device prefs: primaryBotKey=null & primaryBotUpdatedAt=null, plus bot-a & bot-b pinned (chief NOT pinned)
    updateSidebarPreferences(
      {
        defaultMemberId: "jerry",
        pinnedBotKeys: ["m4:bot-a", "m4:bot-b"],
        botOrder: ["m4:bot-a", "m4:bot-b"],
        primaryBotKey: null,
        primaryBotUpdatedAt: null,
      },
      { skipAutoStamp: true, skipMemberSyncNotify: true },
    );

    const dev1SaveMemberPrefs = vi.fn(async (prefs: Record<string, unknown>) => ({
      prefs,
    }));
    const dev1UpdateBot = vi.fn(
      async (input: { botId: string; isPrimaryPersonalBot?: boolean }) => ({
        ok: true,
        summary: makeSummary({
          hostId: "ez-dev1",
          bot: { id: input.botId, isPrimaryPersonalBot: input.isPrimaryPersonalBot },
        }),
      }),
    );

    const regM4 = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "m4", bots: [m4PinA, m4PinB, m4Primary] }),
      ensurePrimaryBot: async (input) => ({
        ok: true,
        created: false,
        summary: input.claimBotId === "bot-a" ? m4PinA : m4Primary,
      }),
      saveMemberPrefs: async (prefs) => ({ prefs }),
    });
    const regDev1 = registerTeamCollabHost({
      hostId: "ez-dev1",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "ez-dev1",
        members: [],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "ez-dev1", bots: [remotePeer] }),
      saveMemberPrefs: dev1SaveMemberPrefs as never,
      updateBot: dev1UpdateBot as never,
    });

    let dockRenderer: TestRenderer.ReactTestRenderer | null = null;
    let modalRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        dockRenderer = TestRenderer.create(
          React.createElement(BotDock, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            isCompactOrTouch: false,
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      // CTO Trap A: Legacy prefs still render Chief Bot primary badge at slot 0 ahead of pinned bots
      const tilesRow = findByTestIdUnique(dockRenderer!.root, "bot-dock-tiles-row");
      const renderedLabels = tilesRow.findAll(
        (n: ReactTestInstance) =>
          n.props?.accessibilityRole === "button" &&
          typeof n.props?.accessibilityLabel === "string" &&
          ["Chief Bot", "Bot A", "Bot B"].includes(n.props.accessibilityLabel),
      );
      expect(renderedLabels[0]!.props.accessibilityLabel).toBe("Chief Bot");
      expect(findByTestIdUnique(dockRenderer!.root, "bot-primary-badge-bot-chief")).toBeTruthy();

      // Primary context menu hides pin/move buttons
      await act(async () => {
        renderedLabels[0]!.props.onLongPress();
      });
      expect(
        dockRenderer!.root.findAll(
          (n: ReactTestInstance) =>
            n.props?.testID === "bot-menu-pin-bot-chief" ||
            n.props?.testID === "bot-menu-move-left-bot-chief" ||
            n.props?.testID === "bot-menu-move-right-bot-chief",
        ),
      ).toHaveLength(0);

      // Move Bot B left (swap with Bot A) -> because reorderableSortedKeys excludes Primary, BOTH Bot A and Bot B remain pinned!
      const botBTile = dockRenderer!.root.find(
        (n: ReactTestInstance) =>
          n.props?.accessibilityRole === "button" && n.props?.accessibilityLabel === "Bot B",
      );
      await act(async () => {
        botBTile.props.onLongPress();
      });
      const moveLeftB = findByTestIdUnique(dockRenderer!.root, "bot-menu-move-left-bot-b");
      await act(async () => {
        moveLeftB.props.onPress();
      });
      expect(getSidebarPreferences().pinnedBotKeys).toEqual(["m4:bot-b", "m4:bot-a"]);

      // Promote Bot A as primary -> modern host ez-dev1 reconciles via saveMemberPrefs with zero redundant updateBot
      await act(async () => {
        dockRenderer!.root
          .find(
            (n: ReactTestInstance) =>
              n.props?.accessibilityRole === "button" && n.props?.accessibilityLabel === "Bot A",
          )
          .props.onLongPress();
      });
      const claimABtn = findByTestIdUnique(dockRenderer!.root, "bot-menu-set-primary-bot-a");
      await act(async () => {
        await claimABtn.props.onPress();
      });
      expect(dev1SaveMemberPrefs).toHaveBeenCalled();
      expect(dev1UpdateBot).not.toHaveBeenCalled();
      expect(getSidebarPreferences().primaryBotKey).toBe("m4:bot-a");

      // Reviewer #1 non-clobber guard: demoting or deleting a stale leftover remote primary MUST NOT clear m4:bot-a
      const tsClearedAttempt = await publishPrimaryBotPreference("jerry", null, undefined, {
        clearOnlyIfMatchesKey: "ez-dev1:legacy-stale",
      });
      expect(tsClearedAttempt.reconciled).toBeNull();
      expect(getSidebarPreferences().primaryBotKey).toBe("m4:bot-a");

      // BotEditorModal: shows delegateAllowlistPrimaryHint when personal+primary is enabled
      await act(async () => {
        modalRenderer = TestRenderer.create(
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(
        collectTextContent(
          findByTestIdUnique(modalRenderer!.root, "bot-editor-delegate-hint"),
        ).join(" "),
      ).toContain("bots.delegateAllowlistHint");
      await act(async () => {
        findByTestIdUnique(modalRenderer!.root, "bot-editor-primary-on").props.onPress();
      });
      expect(
        collectTextContent(
          findByTestIdUnique(modalRenderer!.root, "bot-editor-delegate-hint"),
        ).join(" "),
      ).toContain("bots.delegateAllowlistPrimaryHint");
    } finally {
      await act(async () => {
        dockRenderer?.unmount();
        modalRenderer?.unmount();
      });
      regM4.dispose();
      regDev1.dispose();
    }
  });

  it("defaults BotEditorModal create to blank custom, submits reviewer starter pack with agentsMarkdown+ops/notify+templateId=custom, decouples preset SVG picker in edit mode, and hides messenger in empty BotDock", async () => {
    setPlatformOs("web");
    const storageMap = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    };
    (globalThis as { localStorage?: unknown }).localStorage = mockStorage;
    (globalThis as { window?: unknown }).window = {
      localStorage: mockStorage,
    };

    const createPayloads: Array<Record<string, unknown>> = [];
    const updatePayloads: Array<Record<string, unknown>> = [];

    const regM4 = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: true,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        workspaces: [],
        handoffs: [],
        savedViews: [],
        memberPrefs: [],
        labelColors: [],
        policies: {
          enforceWorktreeOnCreate: false,
          blockUnclaimedGitCommitPush: false,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "m4", bots: [] }),
      createBot: async (input) => {
        createPayloads.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          summary: makeSummary({ hostId: "m4", bot: { id: "new-rev", name: input.name } }),
        };
      },
      updateBot: async (input) => {
        updatePayloads.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          summary: makeSummary({ hostId: "m4", bot: { id: input.botId, avatar: input.avatar } }),
        };
      },
    });

    let dockRenderer: TestRenderer.ReactTestRenderer | null = null;
    let createRenderer: TestRenderer.ReactTestRenderer | null = null;
    let editRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      // 1. Empty BotDock renders reviewer, ops, conductor starter pills and NEVER messenger
      await act(async () => {
        dockRenderer = TestRenderer.create(
          React.createElement(BotDock, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            isCompactOrTouch: false,
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(findByTestIdUnique(dockRenderer!.root, "bot-dock-starter-reviewer")).toBeTruthy();
      expect(findByTestIdUnique(dockRenderer!.root, "bot-dock-starter-ops")).toBeTruthy();
      expect(findByTestIdUnique(dockRenderer!.root, "bot-dock-starter-conductor")).toBeTruthy();
      expect(
        dockRenderer!.root.findAll(
          (n: ReactTestInstance) =>
            n.props?.testID === "bot-dock-starter-messenger" ||
            collectTextContent(n).includes("bots.templateMessenger"),
        ),
      ).toHaveLength(0);

      // 2. Create mode defaults to blank custom, preserves user-typed name across starter-pack switch, and submits reviewer wire payload
      await act(async () => {
        createRenderer = TestRenderer.create(
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(findByTestIdUnique(createRenderer!.root, "bot-editor-starter-presets")).toBeTruthy();
      expect(
        findByTestIdUnique(createRenderer!.root, "bot-editor-starter-custom").props
          .accessibilityState?.selected,
      ).toBe(true);

      const nameInput = createRenderer!.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
      )[0];
      expect(nameInput?.props.value).toBe("");
      await act(async () => {
        nameInput!.props.onChangeText("架构把关");
      });

      await act(async () => {
        findByTestIdUnique(createRenderer!.root, "bot-editor-starter-reviewer").props.onPress();
      });
      const updatedNameInput = createRenderer!.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
      )[0];
      expect(updatedNameInput?.props.value).toBe("架构把关");

      const createSubmitBtn = createRenderer!.root
        .findAll((n: ReactTestInstance) => n.props?.accessibilityRole === "button")
        .find((n) => collectTextContent(n).join(" ").includes("bots.createAction"));
      await act(async () => {
        await createSubmitBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      expect(createPayloads).toHaveLength(1);
      expect(createPayloads[0]).toEqual(
        expect.objectContaining({
          name: "架构把关",
          templateId: "custom",
          defaultAttachmentRole: "approver",
          planGateEnabled: true,
          enabledBuiltinToolGroups: ["ops", "notify"],
        }),
      );
      expect(typeof createPayloads[0]?.soulMarkdown).toBe("string");
      expect(String(createPayloads[0]?.soulMarkdown ?? "").length).toBeGreaterThan(20);
      expect(typeof createPayloads[0]?.agentsMarkdown).toBe("string");
      expect(String(createPayloads[0]?.agentsMarkdown ?? "").length).toBeGreaterThan(20);

      // 3. Edit mode removes starter-pack section & appearance hint, while exposing decoupled 3-SVG avatar preset picker including messenger
      const existingBot = makeSummary({
        hostId: "m4",
        bot: {
          id: "edit-target",
          name: "Existing CTO",
          templateId: "custom",
          avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
        },
      });
      await act(async () => {
        editRenderer = TestRenderer.create(
          React.createElement(BotGeneralSettingsPanel, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            summary: existingBot,
            canEdit: true,
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(
        editRenderer!.root.findAll(
          (n: ReactTestInstance) => n.props?.testID === "bot-editor-starter-presets",
        ),
      ).toHaveLength(0);
      expect(collectTextContent(editRenderer!.root).join(" ")).not.toContain(
        "bots.editTemplateAppearanceOnlyHint",
      );

      expect(
        findByTestIdUnique(editRenderer!.root, "bot-editor-avatar-preset-conductor"),
      ).toBeTruthy();
      expect(findByTestIdUnique(editRenderer!.root, "bot-editor-avatar-preset-ops")).toBeTruthy();
      const messengerGlyphBtn = findByTestIdUnique(
        editRenderer!.root,
        "bot-editor-avatar-preset-messenger",
      );
      await act(async () => {
        messengerGlyphBtn.props.onPress();
      });

      const editSaveBtn = editRenderer!.root
        .findAll((n: ReactTestInstance) => n.props?.accessibilityRole === "button")
        .find((n) => collectTextContent(n).join(" ").includes("bots.saveAction"));
      await act(async () => {
        await editSaveBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      expect(updatePayloads).toHaveLength(1);
      expect(updatePayloads[0]?.avatar).toEqual({
        kind: "preset",
        presetId: "messenger",
        color: "indigo",
      });
    } finally {
      await act(async () => {
        dockRenderer?.unmount();
        createRenderer?.unmount();
        editRenderer?.unmount();
      });
      regM4.dispose();
    }
  });
});
