import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Pressable } from "react-native";

const toastMocks = vi.hoisted(() => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

const settingsMockState = vi.hoisted(() => ({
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
    hostAdminMemberIds: [] as string[],
    teamMetadata: {} as Record<
      string,
      { displayName?: string; description?: string; hubGroupId?: number }
    >,
  },
  revision: "1",
  saving: false,
  saveError: null as string | null,
  save: vi.fn(async () => true),
}));

const rosterRpcMock = vi.hoisted(() =>
  vi.fn(async () => ({
    members: [
      {
        id: "alice",
        name: "Alice",
        email: "alice@acme.example",
        enabled: true,
        teams: ["core", "payments"],
        credentials: { hasToken: false, hasSshKey: false, mode: "author_only" },
      },
      {
        id: "bob",
        name: "Bob",
        email: "bob@acme.example",
        enabled: true,
        teams: ["core"],
        credentials: { hasToken: false, hasSshKey: false, mode: "author_only" },
      },
    ],
    policies: {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: 90,
      hostAdminMemberIds: [],
    },
    totalModels: 0,
  })),
);

const stableTranslateFn = (key: string, params?: Record<string, unknown>) =>
  params ? `${key}:${JSON.stringify(params)}` : key;

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: () => null,
  useHosts: () => [],
  useRpc: () => rosterRpcMock,
  useSettings: () => settingsMockState,
  useTranslation: () => ({
    t: stableTranslateFn,
    locale: "en",
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return {
    ...utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks),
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
    SettingsRow: ({
      label,
      hint,
      error,
      children,
    }: {
      label: string;
      hint?: string;
      error?: string | null;
      children?: React.ReactNode;
    }) =>
      ReactMod.createElement(
        RnMod.View,
        null,
        ReactMod.createElement(RnMod.Text, null, label),
        hint ? ReactMod.createElement(RnMod.Text, null, hint) : null,
        error ? ReactMod.createElement(RnMod.Text, null, error) : null,
        children,
      ),
    SettingsSection: ({ title, children }: { title: string; children?: React.ReactNode }) =>
      ReactMod.createElement(
        RnMod.View,
        null,
        ReactMod.createElement(RnMod.Text, null, title),
        children,
      ),
    SettingsSelect: ({ label }: { label: string }) =>
      ReactMod.createElement(RnMod.Text, null, label),
    SettingsSwitch: ({ label }: { label: string }) =>
      ReactMod.createElement(RnMod.Text, null, label),
  };
});

import { BotKnowledgePanel } from "../client/bot-knowledge-panel.js";
import { BotInspectorPanels } from "../client/bot-inspector-panels.js";
import {
  getTeamCollabHostEntry,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import { TeamCollabSettingsScreen } from "../client/settings-screen.js";
import {
  DEFAULT_BOT_KNOWLEDGE_POLICY,
  teamCollabBotsKnowledgeListRpc,
  type BotDefinition,
  type BotKnowledgeDocSummary,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  restorePlatformAndWindow,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((n) => n.props?.testID === testID && typeof n.type !== "string");
}

function findPressableByTestId(root: ReactTestInstance, testID: string): ReactTestInstance[] {
  return root.findAll((n) => n.type === Pressable && n.props?.testID === testID);
}

function collectText(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : collectText(child)))
    .join(" ");
}

function makePersonalBot(overrides: Partial<BotDefinition> = {}): BotDefinition {
  return makeBotDefinition({
    id: "bot-alice-1",
    name: "Alice Assistant",
    scope: "personal",
    ownerMemberId: "alice",
    teamSlug: null,
    knowledgePolicy: {
      ...DEFAULT_BOT_KNOWLEDGE_POLICY,
      teamSlugs: ["core", "stale-dropped"],
    },
    ...overrides,
  });
}

describe("Knowledge four-layer scopes PR-3 UI & Settings", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    vi.restoreAllMocks();
    settingsMockState.values.hostAdminMemberIds = [];
    settingsMockState.values.teamMetadata = {};
    settingsMockState.save.mockClear();
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();
  });

  it("renders 4-layer groups in host -> team (slug asc) -> member -> bot order with unique keys and no duplicate warnings", async () => {
    setPlatformOs("ios");
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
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
    });

    const docs: BotKnowledgeDocSummary[] = [
      {
        scope: "bot",
        scopeId: "bot-alice-1",
        relPath: "knowledge/guide.md",
        title: "Bot Guide",
        whenToUse: "",
        bytes: 40,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
      {
        scope: "team",
        scopeId: "payments",
        relPath: "knowledge/guide.md",
        title: "Payments Guide",
        whenToUse: "",
        bytes: 40,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
      {
        scope: "team",
        scopeId: "core",
        relPath: "knowledge/z-last.md",
        title: "Core Z",
        whenToUse: "",
        bytes: 40,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
      {
        scope: "team",
        scopeId: "core",
        relPath: "knowledge/guide.md",
        title: "Core Guide",
        whenToUse: "",
        bytes: 40,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
      {
        scope: "member",
        scopeId: "alice",
        relPath: "knowledge/guide.md",
        title: "Alice Guide",
        whenToUse: "",
        bytes: 40,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
      {
        scope: "host",
        relPath: "knowledge/guide.md",
        title: "Host Guide",
        whenToUse: "",
        bytes: 40,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: false,
      },
    ];

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: makePersonalBot(),
          actorMemberId: "alice",
          canEdit: true,
          knowledgeDocs: docs,
          writableKnowledgeTargets: [{ scope: "bot", scopeId: "bot-alice-1" }],
          ownerTeams: ["core", "payments"],
          mcpTemplates: [],
          evolutionProposals: [],
          onRefreshBrain: async () => {},
          onResolveEvolution: async () => {},
        }),
      );
    });

    expect(collectNativeViolations(renderer.root)).toEqual([]);

    const groupTestIds = renderer.root
      .findAll(
        (n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("knowledge-group-"),
      )
      .map((n) => n.props.testID);
    expect(groupTestIds).toEqual([
      "knowledge-group-host",
      "knowledge-group-team",
      "knowledge-group-member",
      "knowledge-group-bot",
    ]);

    const teamText = collectText(renderer.root.findByProps({ testID: "knowledge-group-team" }));
    const idxCoreGuide = teamText.indexOf("Core Guide");
    const idxCoreZ = teamText.indexOf("Core Z");
    const idxPayments = teamText.indexOf("Payments Guide");
    expect(idxCoreGuide).toBeGreaterThanOrEqual(0);
    expect(idxCoreZ).toBeGreaterThan(idxCoreGuide);
    expect(idxPayments).toBeGreaterThan(idxCoreZ);

    const keyWarnings = consoleErrSpy.mock.calls.filter((call) =>
      String(call[0] ?? "").includes("same key"),
    );
    expect(keyWarnings).toEqual([]);
    await act(async () => renderer.unmount());
  });

  it("enforces document-level canEdit and writableKnowledgeTargets instead of bot-level canEdit and passes scopeId over RPC", async () => {
    setPlatformOs("ios");
    const readCalls: Array<Record<string, unknown>> = [];
    const saveCalls: Array<Record<string, unknown>> = [];
    const deleteCalls: Array<Record<string, unknown>> = [];
    const listCalls: Array<Record<string, unknown>> = [];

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
      listBotKnowledge: async (input) => {
        listCalls.push(input as unknown as Record<string, unknown>);
        return { scope: null, scopeId: null, knowledgeDocs: [] };
      },
      readBotKnowledge: async (input) => {
        readCalls.push(input as unknown as Record<string, unknown>);
        return {
          found: true,
          scope: input.scope,
          scopeId: input.scope === "host" ? null : (input.scopeId ?? null),
          relPath: input.relPath,
          title: "Loaded Doc",
          whenToUse: "",
          content: "# Loaded",
          updatedAt: "2026-12-23T00:00:00.000Z",
        };
      },
      saveBotKnowledge: async (input) => {
        saveCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          doc: {
            scope: input.scope,
            ...(input.scope !== "host" && input.scopeId ? { scopeId: input.scopeId } : {}),
            relPath: input.relPath,
            title: input.relPath,
            whenToUse: "",
            bytes: input.content.length,
            updatedAt: "2026-12-23T00:00:00.000Z",
            canEdit: true,
          },
          knowledgeDocs: [],
        };
      },
      deleteBotKnowledge: async (input) => {
        deleteCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, deleted: true, knowledgeDocs: [] };
      },
    });

    // Case 1: bot-level canEdit=false (viewer), but actor can write host + team:core
    const docs: BotKnowledgeDocSummary[] = [
      {
        scope: "host",
        relPath: "knowledge/host-doc.md",
        title: "Host Doc",
        whenToUse: "",
        bytes: 12,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
      {
        scope: "team",
        scopeId: "core",
        relPath: "knowledge/core-doc.md",
        title: "Core Doc",
        whenToUse: "",
        bytes: 12,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
      {
        scope: "bot",
        scopeId: "team-bot-1",
        relPath: "knowledge/bot-doc.md",
        title: "Bot Doc",
        whenToUse: "",
        bytes: 12,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: false,
      },
    ];

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotInspectorPanels, {
          activeTab: "knowledge",
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: makeBotDefinition({
            id: "team-bot-1",
            scope: "team",
            ownerMemberId: "bob",
            teamSlug: "core",
          }),
          actorMemberId: "alice",
          canEdit: false,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          knowledgeDocs: docs,
          writableKnowledgeTargets: [
            { scope: "host", scopeId: null },
            { scope: "team", scopeId: "core" },
          ],
          mcpTemplates: [],
          configuredSecretKeys: [],
          onRefreshBrain: async () => {},
        }),
      );
    });

    // Host and team delete buttons shown; bot delete button hidden
    expect(
      findPressableByTestId(renderer.root, "knowledge-delete-host::knowledge/host-doc.md"),
    ).toHaveLength(1);
    expect(
      findPressableByTestId(renderer.root, "knowledge-delete-team:core:knowledge/core-doc.md"),
    ).toHaveLength(1);
    expect(
      findPressableByTestId(renderer.root, "knowledge-delete-bot:team-bot-1:knowledge/bot-doc.md"),
    ).toHaveLength(0);

    // Target buttons show host and team:core, NOT bot
    expect(findPressableByTestId(renderer.root, "knowledge-target-host:")).toHaveLength(1);
    expect(findPressableByTestId(renderer.root, "knowledge-target-team:core")).toHaveLength(1);
    expect(findPressableByTestId(renderer.root, "knowledge-target-bot:team-bot-1")).toHaveLength(0);

    // Team bot hides personal-bot member switch and teamSlugs section
    expect(findByTestId(renderer.root, "knowledge-toggle-member")).toHaveLength(0);
    expect(findByTestId(renderer.root, "knowledge-personal-teams-section")).toHaveLength(0);

    // Clicking read-only bot doc loads read-only preview without altering writable target
    const botDocRow = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("Bot Doc"),
    )[0]!;
    await act(async () => {
      await botDocRow.props.onPress();
    });
    expect(readCalls[0]).toEqual(
      expect.objectContaining({
        scope: "bot",
        scopeId: "team-bot-1",
        relPath: "knowledge/bot-doc.md",
      }),
    );
    expect(findByTestId(renderer.root, "knowledge-readonly-preview")).toHaveLength(1);

    // Select team:core target and save
    const teamTargetBtn = findPressableByTestId(renderer.root, "knowledge-target-team:core")[0]!;
    await act(async () => {
      teamTargetBtn.props.onPress();
    });
    const pathInput = renderer.root.findAll(
      (n) =>
        n.props?.placeholder === "bots.knowledgePathPlaceholder" &&
        typeof n.props?.onChangeText === "function",
    )[0]!;
    const contentInput = renderer.root.findAll(
      (n) =>
        n.props?.placeholder === "bots.knowledgeContentPlaceholder" &&
        typeof n.props?.onChangeText === "function",
    )[0]!;
    await act(async () => {
      pathInput.props.onChangeText("knowledge/team-notes.md");
      contentInput.props.onChangeText("# Team Notes");
    });
    const saveBtn = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("bots.knowledgeSaveAction"),
    )[0]!;
    await act(async () => {
      await saveBtn.props.onPress();
    });
    expect(saveCalls[0]).toEqual(
      expect.objectContaining({
        scope: "team",
        scopeId: "core",
        relPath: "knowledge/team-notes.md",
        actorMemberId: "alice",
      }),
    );

    // Delete host doc omits scopeId; delete team doc sends scopeId="core"
    const hostDel = findPressableByTestId(
      renderer.root,
      "knowledge-delete-host::knowledge/host-doc.md",
    )[0]!;
    await act(async () => {
      await hostDel.props.onPress();
    });
    expect(deleteCalls[0]).not.toHaveProperty("scopeId");

    const teamDel = findPressableByTestId(
      renderer.root,
      "knowledge-delete-team:core:knowledge/core-doc.md",
    )[0]!;
    await act(async () => {
      await teamDel.props.onPress();
    });
    expect(deleteCalls[1]).toEqual(
      expect.objectContaining({
        scope: "team",
        scopeId: "core",
        relPath: "knowledge/core-doc.md",
      }),
    );

    // Verify host-registry preserves listBotKnowledge
    await expect(
      getTeamCollabHostEntry("m4")?.listBotKnowledge?.({
        botId: "team-bot-1",
        scope: "team",
        scopeId: "core",
        actorMemberId: "alice",
      }),
    ).resolves.toMatchObject({ knowledgeDocs: [] });
    expect(listCalls[0]).toEqual(expect.objectContaining({ scope: "team", scopeId: "core" }));
    expect(teamCollabBotsKnowledgeListRpc.name).toBe("team_collab.bots.knowledge_list.request");

    await act(async () => renderer.unmount());
  });

  it("restricts personal bot teamSlugs to owner.teams and saves bounded policy", async () => {
    setPlatformOs("ios");
    const saveBrainCalls: Array<Record<string, unknown>> = [];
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
      saveBotBrain: async (input) => {
        saveBrainCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          bot: makePersonalBot(),
          coreMemoryBytes: 0,
          memoryDocs: [],
        };
      },
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: makePersonalBot(),
          actorMemberId: "alice",
          canEdit: true,
          knowledgeDocs: [],
          writableKnowledgeTargets: [{ scope: "bot", scopeId: "bot-alice-1" }],
          ownerTeams: ["core", "payments"],
          mcpTemplates: [],
          evolutionProposals: [],
          onRefreshBrain: async () => {},
          onResolveEvolution: async () => {},
        }),
      );
    });

    expect(findPressableByTestId(renderer.root, "knowledge-team-slug-core")).toHaveLength(1);
    expect(findPressableByTestId(renderer.root, "knowledge-team-slug-payments")).toHaveLength(1);
    expect(findPressableByTestId(renderer.root, "knowledge-team-slug-stale-dropped")).toHaveLength(
      0,
    );

    const paymentsChip = findPressableByTestId(renderer.root, "knowledge-team-slug-payments")[0]!;
    await act(async () => {
      paymentsChip.props.onPress();
    });
    expect(saveBrainCalls[0]).toEqual(
      expect.objectContaining({
        botId: "bot-alice-1",
        knowledgePolicy: expect.objectContaining({
          teamSlugs: ["core", "payments"],
        }),
      }),
    );

    const memberSwitch = renderer.root.findAll(
      (n) =>
        n.props?.testID === "knowledge-toggle-member" &&
        typeof n.props?.onValueChange === "function",
    )[0]!;
    await act(async () => {
      memberSwitch.props.onValueChange(false);
    });
    expect(saveBrainCalls[1]).toEqual(
      expect.objectContaining({
        knowledgePolicy: expect.objectContaining({
          includeMemberKnowledge: false,
        }),
      }),
    );

    await act(async () => renderer.unmount());
  });

  it("manages hostAdminMemberIds and validates teamMetadata.hubGroupId in SettingsScreen without Hub requests", async () => {
    setPlatformOs("web");
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(TeamCollabSettingsScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: false, platform: "web" },
          onOpenUsage: () => {},
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(collectText(renderer.root)).toContain("settings.policyHostAdminsHintAll");

    const aliceChip = findPressableByTestId(renderer.root, "host-admin-chip-alice")[0]!;
    await act(async () => {
      aliceChip.props.onPress();
    });
    expect(settingsMockState.save).toHaveBeenCalledWith(
      expect.objectContaining({ hostAdminMemberIds: ["alice"] }),
      "1",
    );

    // Invalid hubGroupId ("0") shows validation error and does NOT call save
    settingsMockState.save.mockClear();
    const coreHubInput = renderer.root.findAll(
      (n) =>
        n.props?.testID === "team-hub-group-input-core" &&
        typeof n.props?.onChangeText === "function",
    )[0]!;
    const coreHubSave = renderer.root.findAll(
      (n) =>
        n.props?.testID === "team-hub-group-save-core" && typeof n.props?.onPress === "function",
    )[0]!;
    await act(async () => {
      coreHubInput.props.onChangeText("0");
    });
    await act(async () => {
      coreHubSave.props.onPress();
    });
    expect(settingsMockState.save).not.toHaveBeenCalled();
    expect(collectText(renderer.root)).toContain("settings.validationHubGroupIdInvalid");

    // Valid positive integer "42" saves teamMetadata.core.hubGroupId = 42
    await act(async () => {
      coreHubInput.props.onChangeText("42");
    });
    await act(async () => {
      coreHubSave.props.onPress();
    });
    expect(settingsMockState.save).toHaveBeenCalledWith(
      expect.objectContaining({
        teamMetadata: { core: { hubGroupId: 42 } },
      }),
      "1",
    );

    // Clearing hubGroupId removes it cleanly
    settingsMockState.values.teamMetadata = { core: { hubGroupId: 42 } };
    settingsMockState.save.mockClear();
    await act(async () => {
      coreHubInput.props.onChangeText("");
    });
    await act(async () => {
      coreHubSave.props.onPress();
    });
    expect(settingsMockState.save).toHaveBeenCalledWith(
      expect.objectContaining({
        teamMetadata: {},
      }),
      "1",
    );

    await act(async () => renderer.unmount());
  });
});
