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

const DEFAULT_ROSTER_RESPONSE = vi.hoisted(() => ({
  members: [
    {
      id: "alice",
      name: "Alice",
      email: "alice@acme.example",
      enabled: true,
      teams: ["core", "payments"],
      credentials: { hasToken: false, hasSshKey: false, mode: "author_only" as const },
    },
    {
      id: "bob",
      name: "Bob",
      email: "bob@acme.example",
      enabled: true,
      teams: ["core"],
      credentials: { hasToken: false, hasSshKey: false, mode: "author_only" as const },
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
}));

const rosterRpcMock = vi.hoisted(() => vi.fn(async () => DEFAULT_ROSTER_RESPONSE));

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
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { TeamCollabSettingsScreen } from "../client/settings-screen.js";
import {
  DEFAULT_BOT_KNOWLEDGE_POLICY,
  type BotDefinition,
  type BotKnowledgeDocSummary,
} from "../shared/contracts.js";
import {
  makeBotDefinition,
  makeEvolutionProposal,
  makeHubBinding,
} from "./helpers/bot-fixtures.js";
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
    rosterRpcMock.mockImplementation(async () => DEFAULT_ROSTER_RESPONSE);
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

    // Clearing hubGroupId removes it cleanly (simulate host settings subscription push before clearing)
    settingsMockState.values.teamMetadata = { core: { hubGroupId: 42 } };
    await act(async () => {
      renderer.update(
        React.createElement(TeamCollabSettingsScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: false, platform: "web" },
          onOpenUsage: () => {},
        }),
      );
    });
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

  it("HIGH-1: discards stale read/write responses on concurrent doc clicks and bot switches", async () => {
    setPlatformOs("ios");
    type ReadDocResult = {
      found: boolean;
      scope: "host" | "team" | "member" | "bot";
      scopeId: string | null;
      relPath: string;
      title: string;
      whenToUse: string;
      content: string;
      updatedAt: string | null;
    };
    let resolveReadA!: (val: ReadDocResult) => void;
    let resolveReadB!: (val: ReadDocResult) => void;
    let callIdx = 0;
    const readBotKnowledgeMock = vi.fn(async (): Promise<ReadDocResult> => {
      callIdx += 1;
      if (callIdx === 1) {
        return await new Promise<ReadDocResult>((resolve) => {
          resolveReadA = resolve;
        });
      }
      return await new Promise<ReadDocResult>((resolve) => {
        resolveReadB = resolve;
      });
    });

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
      readBotKnowledge: readBotKnowledgeMock,
    });

    const docsA: BotKnowledgeDocSummary[] = [
      {
        scope: "bot",
        scopeId: "bot-alice-1",
        relPath: "knowledge/doc-a.md",
        title: "Doc A",
        whenToUse: "",
        bytes: 10,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
      {
        scope: "bot",
        scopeId: "bot-alice-1",
        relPath: "knowledge/doc-b.md",
        title: "Doc B",
        whenToUse: "",
        bytes: 10,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
      },
    ];

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: makePersonalBot({ id: "bot-alice-1" }),
          actorMemberId: "alice",
          canEdit: true,
          knowledgeDocs: docsA,
          writableKnowledgeTargets: [{ scope: "bot", scopeId: "bot-alice-1" }],
          ownerTeams: ["core"],
          mcpTemplates: [],
          evolutionProposals: [],
          onRefreshBrain: async () => {},
          onResolveEvolution: async () => {},
        }),
      );
    });

    const docABtn = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("Doc A"),
    )[0]!;
    const docBBtn = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("Doc B"),
    )[0]!;

    // Trigger read A (in-flight), verify doc buttons become disabled while busy
    let promiseA!: Promise<void>;
    await act(async () => {
      promiseA = docABtn.props.onPress() as Promise<void>;
    });
    const docBBtnWhileBusy = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("Doc B"),
    )[0]!;
    expect(docBBtnWhileBusy.props.disabled).toBe(true);

    // Even if a second read is invoked programmatically before A settles, B supersedes A
    let promiseB!: Promise<void>;
    await act(async () => {
      promiseB = docBBtn.props.onPress() as Promise<void>;
    });

    await act(async () => {
      resolveReadB({
        found: true,
        scope: "bot",
        scopeId: "bot-alice-1",
        relPath: "knowledge/doc-b.md",
        title: "Doc B",
        whenToUse: "",
        content: "# Content B",
        updatedAt: "2026-12-23T00:00:00.000Z",
      });
      await promiseB;
    });

    // Now stale read A resolves; must NOT overwrite Doc B's path/content
    await act(async () => {
      resolveReadA({
        found: true,
        scope: "bot",
        scopeId: "bot-alice-1",
        relPath: "knowledge/doc-a.md",
        title: "Doc A",
        whenToUse: "",
        content: "# Stale Content A",
        updatedAt: "2026-12-23T00:00:00.000Z",
      });
      await promiseA;
    });

    const pathInputAfterConcurrent = renderer.root.findAll(
      (n) =>
        n.props?.placeholder === "bots.knowledgePathPlaceholder" &&
        typeof n.props?.value === "string",
    )[0]!;
    const contentInputAfterConcurrent = renderer.root.findAll(
      (n) =>
        n.props?.placeholder === "bots.knowledgeContentPlaceholder" &&
        typeof n.props?.value === "string",
    )[0]!;
    expect(pathInputAfterConcurrent.props.value).toBe("knowledge/doc-b.md");
    expect(contentInputAfterConcurrent.props.value).toBe("# Content B");

    // Bot switch race: start read on Bot 1, switch to Bot 2 before it settles
    let rejectStaleBotRead!: (err: Error) => void;
    readBotKnowledgeMock.mockImplementationOnce(
      async (): Promise<ReadDocResult> =>
        await new Promise<ReadDocResult>((_, reject) => {
          rejectStaleBotRead = reject;
        }),
    );

    let bot1ReadPromise!: Promise<void>;
    await act(async () => {
      const btn = renderer.root.findAll(
        (n) => n.type === Pressable && collectText(n).includes("Doc A"),
      )[0]!;
      bot1ReadPromise = btn.props.onPress() as Promise<void>;
    });

    // Switch to Bot 2 while Bot 1 read is still pending
    await act(async () => {
      renderer.update(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: makePersonalBot({ id: "bot-alice-2", name: "Second Bot" }),
          actorMemberId: "alice",
          canEdit: true,
          knowledgeDocs: [],
          writableKnowledgeTargets: [{ scope: "bot", scopeId: "bot-alice-2" }],
          ownerTeams: ["core"],
          mcpTemplates: [],
          evolutionProposals: [],
          onRefreshBrain: async () => {},
          onResolveEvolution: async () => {},
        }),
      );
    });

    // Busy must be reset on bot switch
    const hubChipOnBot2 = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("bots.knowledgeModeHub"),
    )[0]!;
    expect(hubChipOnBot2.props.disabled).toBe(false);

    // Late rejection from Bot 1 must not trigger error toast on Bot 2
    await act(async () => {
      rejectStaleBotRead(new Error("stale bot failure"));
      await bot1ReadPromise;
    });
    expect(toastMocks.error).not.toHaveBeenCalled();

    const pathInputOnBot2 = renderer.root.findAll(
      (n) =>
        n.props?.placeholder === "bots.knowledgePathPlaceholder" &&
        typeof n.props?.value === "string",
    )[0]!;
    expect(pathInputOnBot2.props.value).toBe("");

    await act(async () => renderer.unmount());
  });

  it("MEDIUM-1: rolls back optimistic knowledgePolicy states when saveBotBrain fails", async () => {
    setPlatformOs("ios");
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
      saveBotBrain: async () => {
        throw new Error("disk full");
      },
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: makePersonalBot({
            knowledgePolicy: {
              ...DEFAULT_BOT_KNOWLEDGE_POLICY,
              mode: "hybrid",
              includeHostShared: true,
              includeTeamKnowledge: true,
              includeMemberKnowledge: true,
              teamSlugs: ["core"],
            },
          }),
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

    // 1. Fail mode switch ("hub") -> rolls back to "hybrid"
    const hubModeBtn = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("bots.knowledgeModeHub"),
    )[0]!;
    await act(async () => {
      await hubModeBtn.props.onPress();
    });
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
    const hybridModeBtn = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("bots.knowledgeModeHybrid"),
    )[0]!;
    const hybridTextStyle = hybridModeBtn.findByType((await import("react-native")).Text).props
      .style;
    expect(hybridTextStyle.color).toBe(TEST_THEME.colors.foreground);

    // 2. Fail host/team/member toggles -> roll back to true
    for (const testID of [
      "knowledge-toggle-host",
      "knowledge-toggle-team",
      "knowledge-toggle-member",
    ]) {
      const toggle = renderer.root.findAll(
        (n) => n.props?.testID === testID && typeof n.props?.onValueChange === "function",
      )[0]!;
      await act(async () => {
        await toggle.props.onValueChange(false);
      });
      const toggleAfter = renderer.root.findAll(
        (n) => n.props?.testID === testID && typeof n.props?.value === "boolean",
      )[0]!;
      expect(toggleAfter.props.value).toBe(true);
    }

    // 3. Fail teamSlugs chip toggle ("payments") -> rolls back to unselected
    const paymentsChip = findPressableByTestId(renderer.root, "knowledge-team-slug-payments")[0]!;
    await act(async () => {
      await paymentsChip.props.onPress();
    });
    const paymentsChipAfter = findPressableByTestId(
      renderer.root,
      "knowledge-team-slug-payments",
    )[0]!;
    expect(paymentsChipAfter.props.accessibilityState?.selected).toBe(false);
    expect(toastMocks.error).toHaveBeenCalledTimes(5);

    await act(async () => renderer.unmount());
  });

  it("MEDIUM-2 & LOW-1: preserves other team drafts/errors on teamMetadata sync and enforces 64 host admin limit + enabled count", async () => {
    setPlatformOs("web");
    rosterRpcMock.mockImplementation(async () => ({
      ...DEFAULT_ROSTER_RESPONSE,
      members: [
        DEFAULT_ROSTER_RESPONSE.members[0]!,
        {
          ...DEFAULT_ROSTER_RESPONSE.members[1]!,
          enabled: false,
        },
      ],
    }));
    settingsMockState.values.hostAdminMemberIds = ["alice", "bob"];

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

    // LOW-1 count: alice is enabled, bob is disabled -> count must be 1 (not 2)
    expect(collectText(renderer.root)).toContain(
      'settings.policyHostAdminsHintRestricted:{"count":1}',
    );

    // MEDIUM-2: edit payments draft to invalid "0" and trigger error, then push core teamMetadata update
    const paymentsInput = renderer.root.findAll(
      (n) =>
        n.props?.testID === "team-hub-group-input-payments" &&
        typeof n.props?.onChangeText === "function",
    )[0]!;
    const paymentsSave = renderer.root.findAll(
      (n) =>
        n.props?.testID === "team-hub-group-save-payments" &&
        typeof n.props?.onPress === "function",
    )[0]!;
    await act(async () => {
      paymentsInput.props.onChangeText("0");
    });
    await act(async () => {
      paymentsSave.props.onPress();
    });
    expect(collectText(renderer.root)).toContain("settings.validationHubGroupIdInvalid");

    // Push persisted update for core only
    settingsMockState.values.teamMetadata = { core: { hubGroupId: 77 } };
    await act(async () => {
      renderer.update(
        React.createElement(TeamCollabSettingsScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: false, platform: "web" },
          onOpenUsage: () => {},
        }),
      );
    });

    const coreInputAfter = renderer.root.findAll(
      (n) => n.props?.testID === "team-hub-group-input-core" && typeof n.props?.value === "string",
    )[0]!;
    const paymentsInputAfter = renderer.root.findAll(
      (n) =>
        n.props?.testID === "team-hub-group-input-payments" && typeof n.props?.value === "string",
    )[0]!;
    expect(coreInputAfter.props.value).toBe("77");
    expect(paymentsInputAfter.props.value).toBe("0");
    expect(collectText(renderer.root)).toContain("settings.validationHubGroupIdInvalid");

    // LOW-1: 64-member limit blocks handleToggleHostAdmin and handleAddHostAdmin with dedicated limit message
    settingsMockState.values.hostAdminMemberIds = Array.from(
      { length: 64 },
      (_, idx) => `admin-${idx}`,
    );
    await act(async () => {
      renderer.update(
        React.createElement(TeamCollabSettingsScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: false, platform: "web" },
          onOpenUsage: () => {},
        }),
      );
    });

    settingsMockState.save.mockClear();
    toastMocks.error.mockClear();
    const aliceChipAtLimit = findPressableByTestId(renderer.root, "host-admin-chip-alice")[0]!;
    await act(async () => {
      aliceChipAtLimit.props.onPress();
    });
    expect(settingsMockState.save).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith("settings.validationHostAdminLimit");
    expect(collectText(renderer.root)).toContain("settings.validationHostAdminLimit");

    // handleAddHostAdmin at 64-member limit uses validationHostAdminLimit (not validationHostAdminInvalid)
    const hostAdminInput = renderer.root.findAll(
      (n) => n.props?.testID === "host-admin-input" && typeof n.props?.onChangeText === "function",
    )[0]!;
    await act(async () => {
      hostAdminInput.props.onChangeText("charlie");
    });
    const hostAdminAddBtn = renderer.root.findAll(
      (n) => n.props?.testID === "host-admin-add-btn" && typeof n.props?.onPress === "function",
    )[0]!;
    await act(async () => {
      hostAdminAddBtn.props.onPress();
    });
    expect(settingsMockState.save).not.toHaveBeenCalled();
    expect(collectText(renderer.root)).toContain("settings.validationHostAdminLimit");
    expect(collectText(renderer.root)).not.toContain("settings.validationHostAdminInvalid");

    // Removing an existing selected chip at 64 is still allowed
    const admin0Chip = findPressableByTestId(renderer.root, "host-admin-chip-admin-0")[0]!;
    await act(async () => {
      admin0Chip.props.onPress();
    });
    expect(settingsMockState.save).toHaveBeenCalledWith(
      expect.objectContaining({
        hostAdminMemberIds: expect.not.arrayContaining(["admin-0"]),
      }),
      "1",
    );

    await act(async () => renderer.unmount());
  });

  it("supports moving editable knowledge docs across writable scopes with conflict overwrite confirmation and editor sync", async () => {
    setPlatformOs("web");
    const moveCalls: Array<Record<string, unknown>> = [];
    const onRefreshBrain = vi.fn(async () => {});
    let shouldConflictOnce = true;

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
      readBotKnowledge: async (input) => ({
        found: true,
        scope: input.scope,
        scopeId: input.scope === "host" ? null : (input.scopeId ?? null),
        relPath: input.relPath,
        title: "Architecture",
        whenToUse: "",
        content: "# Architecture\nDetails",
        updatedAt: "2026-12-23T00:00:00.000Z",
      }),
      moveBotKnowledge: async (input) => {
        moveCalls.push(input as unknown as Record<string, unknown>);
        if (shouldConflictOnce && input.overwrite !== true) {
          shouldConflictOnce = false;
          throw new Error("Knowledge target already exists (409 conflict)");
        }
        return {
          ok: true,
          overwritten: input.overwrite === true,
          doc: {
            scope: input.toScope,
            ...(input.toScope !== "host" && input.toScopeId ? { scopeId: input.toScopeId } : {}),
            relPath: input.toRelPath ?? input.fromRelPath,
            title: "Architecture",
            whenToUse: "",
            bytes: 24,
            updatedAt: "2026-12-23T00:00:00.000Z",
            canEdit: true,
          },
          knowledgeDocs: [],
        };
      },
    });

    const docs: BotKnowledgeDocSummary[] = [
      {
        scope: "host",
        relPath: "knowledge/host-ro.md",
        title: "Host ReadOnly",
        whenToUse: "",
        bytes: 12,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: false,
      },
      {
        scope: "bot",
        scopeId: "bot-alice-1",
        relPath: "knowledge/arch.md",
        title: "Architecture",
        whenToUse: "",
        bytes: 24,
        updatedAt: "2026-12-23T00:00:00.000Z",
        canEdit: true,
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
          writableKnowledgeTargets: [
            { scope: "host", scopeId: null },
            { scope: "team", scopeId: "core" },
            { scope: "bot", scopeId: "bot-alice-1" },
          ],
          ownerTeams: ["core"],
          mcpTemplates: [],
          evolutionProposals: [],
          onRefreshBrain,
          onResolveEvolution: async () => {},
        }),
      );
    });

    // Move button hidden for read-only doc, shown for editable doc with other writable targets
    expect(
      findPressableByTestId(renderer.root, "knowledge-move-host::knowledge/host-ro.md"),
    ).toHaveLength(0);
    const moveBtn = findPressableByTestId(
      renderer.root,
      "knowledge-move-bot:bot-alice-1:knowledge/arch.md",
    );
    expect(moveBtn).toHaveLength(1);

    // Load the editable doc into the form editor first so we verify editor target sync on move
    const archRowBtn = renderer.root.findAll(
      (n) => n.type === Pressable && collectText(n).includes("Architecture"),
    )[0]!;
    await act(async () => {
      await archRowBtn.props.onPress();
    });

    // Open inline move panel
    await act(async () => {
      moveBtn[0]!.props.onPress();
    });
    expect(findByTestId(renderer.root, "knowledge-move-panel")).toHaveLength(1);

    // Current scope (bot) is excluded; host and team:core are listed
    expect(findPressableByTestId(renderer.root, "knowledge-move-target-host:")).toHaveLength(1);
    expect(findPressableByTestId(renderer.root, "knowledge-move-target-team:core")).toHaveLength(1);
    expect(
      findPressableByTestId(renderer.root, "knowledge-move-target-bot:bot-alice-1"),
    ).toHaveLength(0);

    // Select team:core and change path
    const teamTargetBtn = findPressableByTestId(
      renderer.root,
      "knowledge-move-target-team:core",
    )[0]!;
    await act(async () => {
      teamTargetBtn.props.onPress();
    });
    const movePathInput = renderer.root.findAll(
      (n) =>
        n.props?.testID === "knowledge-move-path-input" &&
        typeof n.props?.onChangeText === "function",
    )[0]!;
    await act(async () => {
      movePathInput.props.onChangeText("knowledge/core-arch.md");
    });

    // Confirm move -> hits 409 conflict -> prompts for overwrite without closing panel
    const confirmBtn = findPressableByTestId(renderer.root, "knowledge-move-confirm")[0]!;
    await act(async () => {
      await confirmBtn.props.onPress();
    });
    expect(moveCalls).toHaveLength(1);
    expect(moveCalls[0]).toMatchObject({
      botId: "bot-alice-1",
      fromScope: "bot",
      fromScopeId: "bot-alice-1",
      fromRelPath: "knowledge/arch.md",
      toScope: "team",
      toScopeId: "core",
      toRelPath: "knowledge/core-arch.md",
      overwrite: false,
      actorMemberId: "alice",
    });
    expect(findByTestId(renderer.root, "knowledge-move-conflict-notice")).toHaveLength(1);
    expect(onRefreshBrain).not.toHaveBeenCalled();

    // Confirm overwrite -> retries with overwrite: true, closes panel, refreshes brain, updates editor target/path
    const overwriteBtn = findPressableByTestId(
      renderer.root,
      "knowledge-move-confirm-overwrite",
    )[0]!;
    await act(async () => {
      await overwriteBtn.props.onPress();
    });
    expect(moveCalls).toHaveLength(2);
    expect(moveCalls[1]).toMatchObject({
      toScope: "team",
      toScopeId: "core",
      toRelPath: "knowledge/core-arch.md",
      overwrite: true,
    });
    expect(findByTestId(renderer.root, "knowledge-move-panel")).toHaveLength(0);
    expect(onRefreshBrain).toHaveBeenCalledTimes(1);
    expect(toastMocks.show).toHaveBeenCalledWith("bots.toastKnowledgeMovedOverwritten", {
      variant: "success",
    });
    const updatedEditorTeamTarget = findPressableByTestId(
      renderer.root,
      "knowledge-target-team:core",
    )[0]!;
    expect(updatedEditorTeamTarget.props.accessibilityState?.selected).toBe(true);

    // When only 1 writable target exists (matching doc's own scope), move button is hidden
    await act(async () => {
      renderer.update(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: makePersonalBot(),
          actorMemberId: "alice",
          canEdit: true,
          knowledgeDocs: [docs[1]!],
          writableKnowledgeTargets: [{ scope: "bot", scopeId: "bot-alice-1" }],
          ownerTeams: ["core"],
          mcpTemplates: [],
          evolutionProposals: [],
          onRefreshBrain,
          onResolveEvolution: async () => {},
        }),
      );
    });
    expect(
      findPressableByTestId(renderer.root, "knowledge-move-bot:bot-alice-1:knowledge/arch.md"),
    ).toHaveLength(0);

    await act(async () => renderer.unmount());
  });

  it("collapses hub-promotable knowledge proposals by default, toggles on press, and resets on bot.id change", async () => {
    setPlatformOs("ios");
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
      promoteHubSkill: vi.fn(),
    });

    const proposal = makeEvolutionProposal({
      proposalId: "evo-know-collapse-1",
      botId: "bot-alice-1",
      target: "knowledge",
      skillId: null,
      targetPath: "knowledge/runbook.md",
      title: "Promote runbook to hub",
      status: "accepted",
    });

    const botA = makePersonalBot({ id: "bot-alice-1", hubBinding: makeHubBinding() });
    const botB = makePersonalBot({ id: "bot-alice-2", hubBinding: makeHubBinding() });

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: botA,
          actorMemberId: "alice",
          canEdit: true,
          knowledgeDocs: [],
          mcpTemplates: [],
          evolutionProposals: [proposal],
          onRefreshBrain: async () => {},
          onResolveEvolution: async () => {},
        }),
      );
    });

    // 1. Collapsed by default
    const section = findByTestId(renderer.root, "hub-promotable-knowledge-section")[0]!;
    expect(section).toBeDefined();
    const toggleInitial = findPressableByTestId(
      renderer.root,
      "hub-promotable-knowledge-toggle",
    )[0]!;
    expect(toggleInitial.props.accessibilityState?.expanded).toBe(false);
    expect(collectText(toggleInitial)).toContain('bots.hubPromotableSectionTitle:{"count":1}');
    expect(
      toggleInitial.findAll((n) => n.props?.accessibilityLabel === "icon:ChevronRight"),
    ).toHaveLength(1);
    expect(
      findPressableByTestId(renderer.root, "evolution-promote-evo-know-collapse-1"),
    ).toHaveLength(0);
    expect(collectText(section)).not.toContain("Promote runbook to hub");

    // 2. Press to expand -> proposal content & promote button visible
    await act(async () => {
      toggleInitial.props.onPress();
    });
    const toggleExpanded = findPressableByTestId(
      renderer.root,
      "hub-promotable-knowledge-toggle",
    )[0]!;
    expect(toggleExpanded.props.accessibilityState?.expanded).toBe(true);
    expect(
      toggleExpanded.findAll((n) => n.props?.accessibilityLabel === "icon:ChevronDown"),
    ).toHaveLength(1);
    expect(
      findPressableByTestId(renderer.root, "evolution-promote-evo-know-collapse-1"),
    ).toHaveLength(1);
    expect(
      collectText(findByTestId(renderer.root, "hub-promotable-knowledge-section")[0]!),
    ).toContain("Promote runbook to hub");

    // 3. Press again to collapse -> proposal content hidden
    await act(async () => {
      toggleExpanded.props.onPress();
    });
    const toggleCollapsedAgain = findPressableByTestId(
      renderer.root,
      "hub-promotable-knowledge-toggle",
    )[0]!;
    expect(toggleCollapsedAgain.props.accessibilityState?.expanded).toBe(false);
    expect(
      findPressableByTestId(renderer.root, "evolution-promote-evo-know-collapse-1"),
    ).toHaveLength(0);
    expect(
      collectText(findByTestId(renderer.root, "hub-promotable-knowledge-section")[0]!),
    ).not.toContain("Promote runbook to hub");

    // 4. Expand, then switch bot.id -> resets to collapsed
    await act(async () => {
      toggleCollapsedAgain.props.onPress();
    });
    expect(
      findPressableByTestId(renderer.root, "evolution-promote-evo-know-collapse-1"),
    ).toHaveLength(1);

    await act(async () => {
      renderer.update(
        React.createElement(BotKnowledgePanel, {
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: botB,
          actorMemberId: "alice",
          canEdit: true,
          knowledgeDocs: [],
          mcpTemplates: [],
          evolutionProposals: [{ ...proposal, botId: botB.id }],
          onRefreshBrain: async () => {},
          onResolveEvolution: async () => {},
        }),
      );
    });
    const toggleAfterBotSwitch = findPressableByTestId(
      renderer.root,
      "hub-promotable-knowledge-toggle",
    )[0]!;
    expect(toggleAfterBotSwitch.props.accessibilityState?.expanded).toBe(false);
    expect(
      findPressableByTestId(renderer.root, "evolution-promote-evo-know-collapse-1"),
    ).toHaveLength(0);
    expect(
      collectText(findByTestId(renderer.root, "hub-promotable-knowledge-section")[0]!),
    ).not.toContain("Promote runbook to hub");

    await act(async () => renderer.unmount());
  });
});
