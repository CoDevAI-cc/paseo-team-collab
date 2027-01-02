import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BotEventKindSchema,
  BotGraphTopologyBotNodeSchema,
  BotGuardrailsSchema,
  DEFAULT_BOT_GUARDRAILS,
  computeThreadAutoArchiveAt,
  DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  DEFAULT_BOT_WORKBENCH_UI_PREFERENCES,
  DEFAULT_DECISION_PROXY_POLICY,
  isBotWithinQuietHours,
  DEFAULT_DEVICE_SOUND_PREFERENCES,
  DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
  DEFAULT_HOST_NAMING_SETTINGS,
  DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  DEFAULT_ROUTING_PRESETS,
  DEFAULT_HOST_SOUND_ALERT_SETTINGS,
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_DEVICE_PREFERENCES,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  DEFAULT_TEAM_BOTS_SETTINGS,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  DEFAULT_TEAM_MCP_REGISTRY_SETTINGS,
  deriveBotTaskThreadLifecycleState,
  HostModelRoutingSettingsSchema,
  isThreadTaskCooldownElapsed,
  MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  resolveCatalogEntryTiers,
  resolveEffectiveTaskAutoArchiveHours,
  resolveOrderedTierModels,
  RoutingCatalogEntrySchema,
  RoutingPresetSchema,
  SidebarCustomFieldsSchema,
  SidebarDevicePreferencesSchema,
  SidebarFieldPlacementsSchema,
  sidebarDevicePreferencesSettings,
  teamBotsSettings,
  teamCollabMemberUpsertRpc,
  teamCollabSettings,
  teamMcpRegistrySettings,
  TeamCollabSettingsSchema,
  TeamMemberProfileSchema,
} from "../shared/contracts.js";

describe("persisted settings schemas & evolution guards", () => {
  it("defines host and device settings at v1 and parses {} into defaults", () => {
    expect(teamCollabSettings.id).toBe("team-collab");
    expect(teamCollabSettings.scope).toBe("host");
    expect(teamCollabSettings.version).toBe(1);
    expect(teamCollabSettings.schema.parse({})).toEqual(DEFAULT_TEAM_COLLAB_SETTINGS);

    expect(sidebarDevicePreferencesSettings.id).toBe("sidebar-device-prefs");
    expect(sidebarDevicePreferencesSettings.scope).toBe("device");
    expect(sidebarDevicePreferencesSettings.version).toBe(1);

    const parsedDevice = sidebarDevicePreferencesSettings.schema.parse({});
    const { defaultMemberId: _omitted, ...expectedDeviceDefaults } =
      DEFAULT_SIDEBAR_DEVICE_PREFERENCES;
    expect(parsedDevice).toEqual(expectedDeviceDefaults);
    expect(parsedDevice.defaultMemberId).toBeUndefined();
  });

  it("falls back per-field on unknown future enum values while preserving valid sibling fields", () => {
    const parsed = SidebarDevicePreferencesSchema.parse({
      defaultMemberId: "alice",
      groupBy: "future-axis",
      sortBy: "custom",
      titleLines: 7,
      densityMode: "ultra",
      labelLimit: "99",
      stickyHeaders: false,
      pinnedKeys: ["host-a:ws-1"],
      collapsedGroups: ["owner:alice"],
      useBracketHistoryShortcuts: true,
      densityModeUserSet: true,
      openTopWorkspaceOn: "future-click-mode",
      collapsedByDefault: "not-a-bool",
    });

    expect(parsed).toEqual({
      defaultMemberId: "alice",
      groupBy: "owner",
      sortBy: "recent",
      sortDirection: "asc",
      titleLines: 1,
      densityMode: "standard",
      labelLimit: "2",
      sectionRowLimit: 6,
      sectionAgeLimitDays: 0,
      stickyHeaders: false,
      collapsedByDefault: false,
      openTopWorkspaceOn: "off",
      pinnedKeys: ["host-a:ws-1"],
      pinnedOrder: [],
      manualOrder: false,
      workspaceOrder: {},
      sectionOrder: {},
      collapsedGroups: ["owner:alice"],
      useBracketHistoryShortcuts: true,
      densityModeUserSet: true,
      customFields: DEFAULT_SIDEBAR_CUSTOM_FIELDS,
      textSize: "standard",
      rowHeight: "standard",
      indentation: "standard",
      fieldPlacements: DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
      soundPrefs: DEFAULT_DEVICE_SOUND_PREFERENCES,
      botDockCollapsed: false,
      botDockDismissed: false,
      botDockScopeFilter: "all",
      botWorkbenchInspectorOpen: false,
      botWorkbenchUi: DEFAULT_BOT_WORKBENCH_UI_PREFERENCES,
      pinnedBotKeys: [],
      botOrder: [],
      botDockUpdatedAt: null,
      workspaceOrderUpdatedAt: null,
      primaryBotKey: null,
      primaryBotUpdatedAt: null,
      syncedPrefsMemberId: null,
      offlineMemberPrefsStash: {},
      botGraphShowHistory30d: false,
      botGraphLastRootTaskIdsByHost: {},
      showTasksHeaderButton: false,
      languageOverride: "auto",
    });

    const parsedTier1 = SidebarDevicePreferencesSchema.parse({
      openTopWorkspaceOn: "single",
      collapsedByDefault: true,
    });
    expect(parsedTier1.openTopWorkspaceOn).toBe("single");
    expect(parsedTier1.collapsedByDefault).toBe(true);

    const parsedLabelGroup = SidebarDevicePreferencesSchema.parse({
      groupBy: "label",
      sectionAgeLimitDays: 30,
    });
    expect(parsedLabelGroup.groupBy).toBe("label");
    expect(parsedLabelGroup.sectionAgeLimitDays).toBe(30);

    const parsedBotGroup = SidebarDevicePreferencesSchema.parse({
      groupBy: "bot",
    });
    expect(parsedBotGroup.groupBy).toBe("bot");
    expect(sidebarDevicePreferencesSettings.version).toBe(1);

    const parsedInvalidAge = SidebarDevicePreferencesSchema.parse({
      sectionAgeLimitDays: 999,
    });
    expect(parsedInvalidAge.sectionAgeLimitDays).toBe(0);

    const parsedInvalidDockScope = SidebarDevicePreferencesSchema.parse({
      botDockScopeFilter: "invalid-scope",
    });
    expect(parsedInvalidDockScope.botDockScopeFilter).toBe("all");
    expect(
      SidebarDevicePreferencesSchema.parse({ botDockScopeFilter: "team" }).botDockScopeFilter,
    ).toBe("team");

    const parsedInvalidInspectorOpen = SidebarDevicePreferencesSchema.parse({
      botWorkbenchInspectorOpen: "yes",
    });
    expect(parsedInvalidInspectorOpen.botWorkbenchInspectorOpen).toBe(false);
    expect(
      SidebarDevicePreferencesSchema.parse({ botWorkbenchInspectorOpen: true })
        .botWorkbenchInspectorOpen,
    ).toBe(true);

    expect(SidebarDevicePreferencesSchema.parse({ languageOverride: "fr" }).languageOverride).toBe(
      "auto",
    );
    expect(
      SidebarDevicePreferencesSchema.parse({ languageOverride: "zh-CN" }).languageOverride,
    ).toBe("zh-CN");
    expect(SidebarDevicePreferencesSchema.parse({ languageOverride: "en" }).languageOverride).toBe(
      "en",
    );

    const parsedInvalidWorkbenchUi = SidebarDevicePreferencesSchema.parse({
      botWorkbenchUi: {
        lastThreadByBot: { "m4:bot-1": "thr_1" },
        draftByThread: { "m4:bot-1:thr_1": "hello" },
        inspectorTabByBot: { "m4:bot-1": "invalid-tab", "m4:bot-2": "memory" },
        splitWidth: 100,
      },
    });
    expect(parsedInvalidWorkbenchUi.botWorkbenchUi).toEqual({
      lastThreadByBot: { "m4:bot-1": "thr_1" },
      draftByThread: { "m4:bot-1:thr_1": "hello" },
      inspectorTabByBot: {},
      splitWidth: 1200,
      showHiddenBots: false,
    });

    const parsedValidWorkbenchUi = SidebarDevicePreferencesSchema.parse({
      botWorkbenchUi: {
        lastThreadByBot: { "m4:bot-1": "thr_1" },
        draftByThread: { "m4:bot-1:thr_1": "hello" },
        inspectorTabByBot: { "m4:bot-1": "tasks", "m4:bot-2": "memory" },
        splitWidth: 960,
      },
    });
    expect(parsedValidWorkbenchUi.botWorkbenchUi).toEqual({
      lastThreadByBot: { "m4:bot-1": "thr_1" },
      draftByThread: { "m4:bot-1:thr_1": "hello" },
      inspectorTabByBot: { "m4:bot-1": "tasks", "m4:bot-2": "memory" },
      splitWidth: 960,
      showHiddenBots: false,
    });
  });

  it("falls back per-field on invalid scalar, array, and nested customFields values while preserving valid siblings", () => {
    const parsedHost = TeamCollabSettingsSchema.parse({
      members: [
        {
          id: "alice",
          name: "Alice",
          email: "alice@acme.example",
        },
      ],
      enforceWorktreeOnCreate: false,
      blockUnclaimedGitCommitPush: "invalid-bool",
      allowSharedLocalCheckoutCommit: true,
      retentionDays: -1,
      auditRetentionDays: "bad",
      dailyMemberBudgetUsd: "NaN",
      dailyWorkspaceBudgetUsd: 42.5,
    });

    expect(parsedHost).toEqual({
      members: [
        {
          id: "alice",
          name: "Alice",
          email: "alice@acme.example",
          teams: [],
          enabled: true,
        },
      ],
      enforceWorktreeOnCreate: false,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: true,
      retentionDays: 90,
      hubRetentionDays: 30,
      requireHubAckBeforePrune: false,
      hubTelemetrySyncEnabled: false,
      auditRetentionDays: 180,
      dailyMemberBudgetUsd: 0,
      dailyWorkspaceBudgetUsd: 42.5,
      decisionProxy: DEFAULT_DECISION_PROXY_POLICY,
      botThreadTaskAutoArchiveHours: 24,
      soundAlerts: DEFAULT_HOST_SOUND_ALERT_SETTINGS,
      naming: DEFAULT_HOST_NAMING_SETTINGS,
      modelsDevEnabled: true,
      modelsDevEndpointUrl: "https://models.dev/api.json",
      modelsDevPriceOverrides: [],
      modelRouting: DEFAULT_HOST_MODEL_ROUTING_SETTINGS,
      hostAdminMemberIds: [],
      teamMetadata: {},
      prActivityWatchEnabled: false,
      topologySyncPaseoUrl: "",
    });

    const parsedHostBadMembers = TeamCollabSettingsSchema.parse({
      members: "not-an-array",
      retentionDays: 30,
      modelsDevEndpointUrl: "ftp://not-http.example",
      modelsDevPriceOverrides: [
        { pattern: "gpt-5*", inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
        { pattern: "", inputPerMillionUsd: -1, outputPerMillionUsd: "bad" },
      ],
    });
    expect(parsedHostBadMembers.members).toEqual([]);
    expect(parsedHostBadMembers.retentionDays).toBe(30);
    expect(parsedHostBadMembers.modelsDevEndpointUrl).toBe("https://models.dev/api.json");
    expect(parsedHostBadMembers.modelsDevPriceOverrides).toEqual([]);

    const parsedHostFutureMemberProvider = TeamCollabSettingsSchema.parse({
      members: [
        {
          id: "bob",
          name: "Bob",
          email: "bob@acme.example",
          gitProvider: "future-forge",
          enabled: "yes",
        },
      ],
    });
    expect(parsedHostFutureMemberProvider.members).toEqual([
      {
        id: "bob",
        name: "Bob",
        email: "bob@acme.example",
        teams: [],
        gitProvider: undefined,
        enabled: true,
      },
    ]);

    const parsedDevice = SidebarDevicePreferencesSchema.parse({
      defaultMemberId: 123,
      groupBy: "project",
      stickyHeaders: "yes",
      pinnedKeys: "not-an-array",
      collapsedGroups: 42,
      customFields: {
        showProjectBranch: "bad",
        showNote: true,
      },
    });

    expect(parsedDevice).toEqual({
      defaultMemberId: null,
      groupBy: "project",
      sortBy: "recent",
      sortDirection: "asc",
      titleLines: 1,
      pinnedKeys: [],
      pinnedOrder: [],
      manualOrder: false,
      workspaceOrder: {},
      sectionOrder: {},
      collapsedGroups: [],
      stickyHeaders: true,
      collapsedByDefault: false,
      openTopWorkspaceOn: "off",
      useBracketHistoryShortcuts: false,
      densityMode: "standard",
      densityModeUserSet: false,
      labelLimit: "2",
      sectionRowLimit: 6,
      sectionAgeLimitDays: 0,
      customFields: {
        ...DEFAULT_SIDEBAR_CUSTOM_FIELDS,
        showProjectBranch: true,
        showNote: true,
      },
      textSize: "standard",
      rowHeight: "standard",
      indentation: "standard",
      fieldPlacements: DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
      soundPrefs: DEFAULT_DEVICE_SOUND_PREFERENCES,
      botDockCollapsed: false,
      botDockDismissed: false,
      botDockScopeFilter: "all",
      botWorkbenchInspectorOpen: false,
      botWorkbenchUi: DEFAULT_BOT_WORKBENCH_UI_PREFERENCES,
      pinnedBotKeys: [],
      botOrder: [],
      botDockUpdatedAt: null,
      workspaceOrderUpdatedAt: null,
      primaryBotKey: null,
      primaryBotUpdatedAt: null,
      syncedPrefsMemberId: null,
      offlineMemberPrefsStash: {},
      botGraphShowHistory30d: false,
      botGraphLastRootTaskIdsByHost: {},
      showTasksHeaderButton: false,
      languageOverride: "auto",
    });

    const parsedFallbackGraph = SidebarDevicePreferencesSchema.parse({
      botGraphShowHistory30d: "invalid",
    });
    expect(parsedFallbackGraph.botGraphShowHistory30d).toBe(false);
    const parsedEnabledGraph = SidebarDevicePreferencesSchema.parse({
      botGraphShowHistory30d: true,
    });
    expect(parsedEnabledGraph.botGraphShowHistory30d).toBe(true);
    const parsedDisabledGraph = SidebarDevicePreferencesSchema.parse({
      botGraphShowHistory30d: false,
    });
    expect(parsedDisabledGraph.botGraphShowHistory30d).toBe(false);

    expect(
      SidebarDevicePreferencesSchema.parse({
        botGraphLastRootTaskIdsByHost: { "host-1": ["r1", "r2", "r3"] },
      }).botGraphLastRootTaskIdsByHost,
    ).toEqual({ "host-1": ["r1", "r2", "r3"] });
    expect(
      SidebarDevicePreferencesSchema.parse({
        botGraphLastRootTaskIdsByHost: {
          "host-1": ["r1", "r2", "r3", "r4", "r5", "r6", "r7"],
        },
      }).botGraphLastRootTaskIdsByHost,
    ).toEqual({});
    expect(
      SidebarDevicePreferencesSchema.parse({
        botGraphLastRootTaskIdsByHost: "invalid",
      }).botGraphLastRootTaskIdsByHost,
    ).toEqual({});

    expect(SidebarDevicePreferencesSchema.parse({}).showTasksHeaderButton).toBe(false);
    expect(
      SidebarDevicePreferencesSchema.parse({ showTasksHeaderButton: "yes" }).showTasksHeaderButton,
    ).toBe(false);
    expect(
      SidebarDevicePreferencesSchema.parse({ showTasksHeaderButton: true }).showTasksHeaderButton,
    ).toBe(true);

    // Completely non-object customFields falls back cleanly to defaults
    const parsedNonObjectCustomFields = SidebarDevicePreferencesSchema.parse({
      sortBy: "name",
      customFields: "not-an-object",
    });
    expect(parsedNonObjectCustomFields.sortBy).toBe("name");
    expect(parsedNonObjectCustomFields.customFields).toEqual(DEFAULT_SIDEBAR_CUSTOM_FIELDS);

    // Direct SidebarCustomFieldsSchema also falls back per field
    expect(SidebarCustomFieldsSchema.parse({ showProjectBranch: "bad", showNote: true })).toEqual({
      ...DEFAULT_SIDEBAR_CUSTOM_FIELDS,
      showProjectBranch: true,
      showNote: true,
    });
  });

  it("parses partial v1 documents missing newer optional/defaulted fields", () => {
    const partialHost = TeamCollabSettingsSchema.parse({
      enforceWorktreeOnCreate: false,
      retentionDays: 14,
    });
    expect(partialHost).toEqual({
      ...DEFAULT_TEAM_COLLAB_SETTINGS,
      enforceWorktreeOnCreate: false,
      retentionDays: 14,
    });

    const partialDevice = SidebarDevicePreferencesSchema.parse({
      groupBy: "host",
      pinnedKeys: ["m4:ws_1"],
    });
    expect(partialDevice).toMatchObject({
      groupBy: "host",
      sortBy: "recent",
      titleLines: 1,
      pinnedKeys: ["m4:ws_1"],
      collapsedGroups: [],
      stickyHeaders: true,
      useBracketHistoryShortcuts: false,
      densityMode: "standard",
      densityModeUserSet: false,
      labelLimit: "2",
      customFields: DEFAULT_SIDEBAR_CUSTOM_FIELDS,
      soundPrefs: DEFAULT_DEVICE_SOUND_PREFERENCES,
      botDockUpdatedAt: null,
      workspaceOrderUpdatedAt: null,
      primaryBotKey: null,
      primaryBotUpdatedAt: null,
      syncedPrefsMemberId: null,
      offlineMemberPrefsStash: {},
      botGraphLastRootTaskIdsByHost: {},
      showTasksHeaderButton: false,
      languageOverride: "auto",
    });
    expect(partialDevice.defaultMemberId).toBeUndefined();
  });

  it("falls back per-field on unknown/corrupted soundAlerts and soundPrefs while preserving valid siblings", () => {
    const parsedHost = TeamCollabSettingsSchema.parse({
      retentionDays: 60,
      soundAlerts: {
        shortTaskMaxMs: -50,
        shortTaskMode: "future-mode",
        longTaskMinMs: 240_000,
        memberConfigs: {
          alice: {
            packId: "future-pack",
            eventTones: { "task.completed": "marimba.task.completed" },
          },
        },
        rules: [
          {
            id: "r1",
            name: "Prod rule",
            enabled: true,
            projects: ["paseo"],
            eventScope: "future-scope",
            action: "future-action",
          },
        ],
      },
    });

    expect(parsedHost.retentionDays).toBe(60);
    expect(parsedHost.soundAlerts).toEqual({
      shortTaskMaxMs: 30_000,
      shortTaskMode: "subtle",
      longTaskMinMs: 240_000,
      memberConfigs: {
        alice: {
          packId: null,
          eventTones: { "task.completed": "marimba.task.completed" },
        },
      },
      rules: [
        {
          id: "r1",
          name: "Prod rule",
          enabled: true,
          projects: ["paseo"],
          labels: [],
          roles: [],
          keywords: [],
          minDurationMs: null,
          maxDurationMs: null,
          eventScope: "all",
          action: "tone",
          toneId: undefined,
          packId: undefined,
        },
      ],
    });

    const parsedDevice = SidebarDevicePreferencesSchema.parse({
      sortBy: "name",
      soundPrefs: {
        enabled: false,
        volume: 2.5,
        muted: "bad",
        dndUntil: "bad-ts",
        voiceMode: "future-voice",
        focusPolicy: "future-focus",
        subagentPolicy: "future-subagent",
        cooldownMs: -1,
        scopeMode: "custom",
        customScope: {
          mode: "selected",
          ownerIds: ["alice"],
          includeUnclaimed: "bad",
          includeSystemBot: true,
        },
      },
    });

    expect(parsedDevice.sortBy).toBe("name");
    expect(parsedDevice.soundPrefs).toEqual({
      enabled: false,
      volume: 0.7,
      muted: false,
      dndUntil: null,
      voiceMode: "self",
      focusPolicy: "inactive_workspace",
      subagentPolicy: "waiting_only",
      cooldownMs: 2000,
      scopeMode: "custom",
      customScope: {
        mode: "selected",
        ownerIds: ["alice"],
        includeUnclaimed: false,
        includeSystemBot: true,
      },
    });
  });

  it("keeps TeamMemberProfileSchema strict for member validation and RPC input", () => {
    expect(
      TeamMemberProfileSchema.safeParse({
        id: "alice",
        name: "Alice",
        email: "not-an-email",
      }).success,
    ).toBe(false);

    expect(
      TeamMemberProfileSchema.safeParse({
        id: "INVALID ID!",
        name: "Alice",
        email: "alice@acme.example",
      }).success,
    ).toBe(false);

    expect(
      teamCollabMemberUpsertRpc.input.safeParse({
        member: {
          id: "BadId",
          name: "Alice",
          email: "bad",
        },
      }).success,
    ).toBe(false);
  });

  it("produces valid JSON Schema for both persisted settings schemas", () => {
    const teamJsonSchema = z.toJSONSchema(teamCollabSettings.schema);
    expect(teamJsonSchema).toMatchObject({
      type: "object",
      properties: expect.objectContaining({
        members: expect.any(Object),
        retentionDays: expect.any(Object),
        auditRetentionDays: expect.any(Object),
        dailyMemberBudgetUsd: expect.any(Object),
        dailyWorkspaceBudgetUsd: expect.any(Object),
      }),
    });

    const deviceJsonSchema = z.toJSONSchema(sidebarDevicePreferencesSettings.schema);
    expect(deviceJsonSchema).toMatchObject({
      type: "object",
      properties: expect.objectContaining({
        groupBy: expect.any(Object),
        sortBy: expect.any(Object),
        titleLines: expect.any(Object),
        pinnedOrder: expect.any(Object),
        manualOrder: expect.any(Object),
        workspaceOrder: expect.any(Object),
        densityMode: expect.any(Object),
        labelLimit: expect.any(Object),
        customFields: expect.any(Object),
        textSize: expect.any(Object),
        rowHeight: expect.any(Object),
        indentation: expect.any(Object),
        fieldPlacements: expect.any(Object),
        languageOverride: expect.any(Object),
      }),
    });
  });

  it("falls back cleanly on invalid tier-2 ordering, density axes, and fieldPlacements", () => {
    const parsed = SidebarDevicePreferencesSchema.parse({
      pinnedOrder: [123, "m4:ws_1"],
      manualOrder: "yes",
      workspaceOrder: {
        "project:alpha": ["m4:ws_1", "m4:ws_2"],
        "project:bad": "not-an-array",
      },
      sectionOrder: {
        status: ["status:idle", "status:running"],
        host: "not-an-array",
      },
      textSize: "gigantic",
      rowHeight: "ultra",
      indentation: "narrow",
      fieldPlacements: {
        projectBranch: "invalid-line",
        host: "line2",
        note: "line3",
      },
    });

    expect(parsed.pinnedOrder).toEqual([]);
    expect(parsed.manualOrder).toBe(false);
    expect(parsed.workspaceOrder).toEqual({
      "project:alpha": ["m4:ws_1", "m4:ws_2"],
      "project:bad": [],
    });
    expect(parsed.sectionOrder).toEqual({
      status: ["status:idle", "status:running"],
      host: [],
    });
    expect(SidebarDevicePreferencesSchema.parse({ sectionOrder: "bad" }).sectionOrder).toEqual({});
    expect(SidebarDevicePreferencesSchema.parse({ workspaceOrder: "bad" }).workspaceOrder).toEqual(
      {},
    );
    expect(parsed.textSize).toBe("standard");
    expect(parsed.rowHeight).toBe("standard");
    expect(parsed.indentation).toBe("standard");
    expect(parsed.fieldPlacements).toEqual({
      ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
      host: "line2",
      note: "line3",
    });

    expect(
      SidebarFieldPlacementsSchema.parse({
        owner: "hidden",
        ports: "future",
      }),
    ).toEqual({
      ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
      owner: "hidden",
    });
  });

  it("falls back per-field on unknown/corrupted naming settings while preserving valid siblings", () => {
    const parsed = TeamCollabSettingsSchema.parse({
      retentionDays: 45,
      naming: {
        enabled: true,
        language: "klingon",
        modelOverride: { provider: "codex", model: "gpt-5.4", thinkingOptionId: 123 },
        workspace: {
          enabled: "yes",
          language: "en",
          presetId: "future-preset",
          template: "[{team}] {action}",
          extraInstructions: 999,
        },
        agent: {
          enabled: false,
          inheritWorkspaceRule: true,
          language: "future-lang",
          presetId: "role_action",
          template: "[{role}] {action}",
          includeSubagents: "invalid",
        },
        projectOverrides: [
          {
            id: "proj-1",
            projectId: "proj-1",
            language: "future",
            enabled: false,
            workspace: {
              template: "{issue} {action}",
              language: "auto",
            },
          },
        ],
      },
    });

    expect(parsed.retentionDays).toBe(45);
    expect(parsed.naming.enabled).toBe(true);
    expect(parsed.naming.language).toBe("zh-CN");
    expect(parsed.naming.modelOverride).toEqual({
      provider: "codex",
      model: "gpt-5.4",
      thinkingOptionId: null,
    });
    expect(parsed.naming.workspace).toEqual({
      enabled: true,
      language: "en",
      presetId: "owner_action",
      template: "[{team}] {action}",
      extraInstructions: "",
    });
    expect(parsed.naming.agent).toEqual({
      enabled: false,
      inheritWorkspaceRule: true,
      language: "inherit",
      presetId: "role_action",
      template: "[{role}] {action}",
      extraInstructions: "",
      includeSubagents: false,
    });
    expect(parsed.naming.projectOverrides).toHaveLength(1);
    expect(parsed.naming.projectOverrides[0]).toMatchObject({
      id: "proj-1",
      projectId: "proj-1",
      enabled: false,
      language: "inherit",
      workspace: {
        template: "{issue} {action}",
        language: "auto",
      },
    });
  });

  it("parses teamBotsSettings and teamMcpRegistrySettings with safe per-field fallbacks", () => {
    expect(teamBotsSettings.id).toBe("team-bots");
    expect(teamBotsSettings.scope).toBe("host");
    expect(teamBotsSettings.version).toBe(1);
    expect(teamBotsSettings.schema.parse({})).toEqual(DEFAULT_TEAM_BOTS_SETTINGS);
    expect(teamBotsSettings.schema.parse({ bots: "invalid" })).toEqual(DEFAULT_TEAM_BOTS_SETTINGS);

    expect(teamMcpRegistrySettings.id).toBe("team-mcp-registry");
    expect(teamMcpRegistrySettings.scope).toBe("host");
    expect(teamMcpRegistrySettings.version).toBe(1);
    expect(teamMcpRegistrySettings.schema.parse({})).toEqual(DEFAULT_TEAM_MCP_REGISTRY_SETTINGS);
    expect(teamMcpRegistrySettings.schema.parse({ templates: "invalid" })).toEqual(
      DEFAULT_TEAM_MCP_REGISTRY_SETTINGS,
    );

    const parsedBots = teamBotsSettings.schema.parse({
      bots: [
        {
          id: "release-bot",
          name: "Release Bot",
          ownerMemberId: "jerry",
          templateId: "future-template",
          scope: "team",
          avatar: { kind: "unknown" },
          memoryPolicy: { mode: "hybrid", coreMemoryMaxBytes: -10 },
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
      ],
    });
    expect(parsedBots.bots).toHaveLength(1);
    expect(parsedBots.bots[0]?.templateId).toBe("custom");
    expect(parsedBots.bots[0]?.avatar).toEqual({
      kind: "preset",
      presetId: "conductor",
      color: "indigo",
    });
    expect(parsedBots.bots[0]?.memoryPolicy.mode).toBe("hybrid");
    expect(parsedBots.bots[0]?.memoryPolicy.coreMemoryMaxBytes).toBe(8192);
    expect(parsedBots.bots[0]?.webhooks).toEqual([]);
    expect(parsedBots.bots[0]?.schedules).toEqual([]);
    expect(parsedBots.bots[0]?.eventSubscriptions).toEqual([]);
    expect(parsedBots.bots[0]?.planGateEnabled).toBe(true);
    expect(BotEventKindSchema.safeParse("handoff.claim").success).toBe(true);
    expect(BotEventKindSchema.safeParse("permission.waiting").success).toBe(true);
    expect(
      SidebarDevicePreferencesSchema.parse({
        groupBy: "status",
        sortBy: "name",
      }).sortDirection,
    ).toBe("asc");
    expect(
      SidebarDevicePreferencesSchema.parse({
        sortDirection: "desc",
      }).sortDirection,
    ).toBe("desc");
    expect(
      SidebarDevicePreferencesSchema.parse({
        sortDirection: "random",
      }).sortDirection,
    ).toBe("asc");
  });

  it("parses BotGuardrailsSchema reconcile and quietHours fields with safe fallbacks", () => {
    expect(BotGuardrailsSchema.parse({})).toEqual(DEFAULT_BOT_GUARDRAILS);
    expect(DEFAULT_BOT_GUARDRAILS.taskReconcileGraceMinutes).toBe(10);

    const disabled = BotGuardrailsSchema.parse({ taskReconcileGraceMinutes: 0 });
    expect(disabled.taskReconcileGraceMinutes).toBe(0);

    const bad = BotGuardrailsSchema.parse({
      taskReconcileGraceMinutes: -5,
      quietHoursStart: "25:99",
      quietHoursEnd: "08:00",
    });
    expect(bad.taskReconcileGraceMinutes).toBe(10);
    expect(bad.quietHoursStart).toBeUndefined();
    expect(bad.quietHoursEnd).toBe("08:00");

    const utcLate = new Date("2026-12-14T23:15:00.000Z");
    const utcNoon = new Date("2026-12-14T12:15:00.000Z");
    expect(
      isBotWithinQuietHours(
        {
          guardrails: {
            ...DEFAULT_BOT_GUARDRAILS,
            quietHoursStart: "22:00",
            quietHoursEnd: "08:00",
            quietHoursTimezone: "UTC",
          },
          schedules: [],
        },
        utcLate,
      ),
    ).toBe(true);
    expect(
      isBotWithinQuietHours(
        {
          guardrails: {
            ...DEFAULT_BOT_GUARDRAILS,
            quietHoursStart: "22:00",
            quietHoursEnd: "08:00",
            quietHoursTimezone: "UTC",
          },
          schedules: [],
        },
        utcNoon,
      ),
    ).toBe(false);
    // Falls back to enabled schedule quietHours when bot-level quietHours are unset
    expect(
      isBotWithinQuietHours(
        {
          guardrails: DEFAULT_BOT_GUARDRAILS,
          schedules: [
            {
              id: "sch-q",
              name: "Quiet Sched",
              kind: "interval",
              intervalMinutes: 60,
              prompt: "Sweep",
              threadMode: "dedicated",
              enabled: true,
              quietHoursStart: "22:00",
              quietHoursEnd: "08:00",
              timezone: "UTC",
            },
          ],
        },
        utcLate,
      ),
    ).toBe(true);
  });

  it("supports botThreadTaskAutoArchiveHours at v1 and Bot-level taskAutoArchiveHours override helpers", () => {
    expect(teamCollabSettings.version).toBe(1);
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.botThreadTaskAutoArchiveHours).toBe(24);
    expect(DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS).toBe(24);
    expect(MAX_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS).toBe(720);

    expect(TeamCollabSettingsSchema.parse({}).botThreadTaskAutoArchiveHours).toBe(24);
    expect(
      TeamCollabSettingsSchema.parse({ botThreadTaskAutoArchiveHours: 0 })
        .botThreadTaskAutoArchiveHours,
    ).toBe(0);
    expect(
      TeamCollabSettingsSchema.parse({ botThreadTaskAutoArchiveHours: 720 })
        .botThreadTaskAutoArchiveHours,
    ).toBe(720);
    expect(
      TeamCollabSettingsSchema.parse({ botThreadTaskAutoArchiveHours: -5 })
        .botThreadTaskAutoArchiveHours,
    ).toBe(24);
    expect(
      TeamCollabSettingsSchema.parse({ botThreadTaskAutoArchiveHours: 999 })
        .botThreadTaskAutoArchiveHours,
    ).toBe(24);

    expect(BotGuardrailsSchema.parse({}).taskAutoArchiveHours).toBeUndefined();
    expect(
      BotGuardrailsSchema.parse({ taskAutoArchiveHours: null }).taskAutoArchiveHours,
    ).toBeNull();
    expect(BotGuardrailsSchema.parse({ taskAutoArchiveHours: 0 }).taskAutoArchiveHours).toBe(0);
    expect(BotGuardrailsSchema.parse({ taskAutoArchiveHours: 48 }).taskAutoArchiveHours).toBe(48);

    expect(resolveEffectiveTaskAutoArchiveHours({ taskAutoArchiveHours: undefined }, 12)).toBe(12);
    expect(resolveEffectiveTaskAutoArchiveHours({ taskAutoArchiveHours: null }, 12)).toBe(12);
    expect(resolveEffectiveTaskAutoArchiveHours({ taskAutoArchiveHours: 0 }, 12)).toBe(0);
    expect(resolveEffectiveTaskAutoArchiveHours({ taskAutoArchiveHours: 48 }, 0)).toBe(48);

    const baseIso = "2026-12-18T10:00:00.000Z";
    expect(computeThreadAutoArchiveAt(baseIso, 0)).toBeNull();
    expect(computeThreadAutoArchiveAt(baseIso, 24)).toBe("2026-12-19T10:00:00.000Z");
    expect(isThreadTaskCooldownElapsed(baseIso, 24, Date.parse("2026-12-19T09:59:59.000Z"))).toBe(
      false,
    );
    expect(isThreadTaskCooldownElapsed(baseIso, 24, Date.parse("2026-12-19T10:00:00.000Z"))).toBe(
      true,
    );
    expect(isThreadTaskCooldownElapsed(baseIso, 0, Date.parse("2026-12-25T10:00:00.000Z"))).toBe(
      false,
    );

    const baseThread = {
      threadId: "thr_1",
      title: "Feature A",
      kind: "human" as const,
      isPrimary: false,
      pinnedAt: null,
      archivedAt: null,
    };
    expect(deriveBotTaskThreadLifecycleState({ thread: baseThread, allTasksTerminal: true })).toBe(
      "ready_to_archive",
    );
    expect(
      deriveBotTaskThreadLifecycleState({
        thread: { ...baseThread, isPrimary: true },
        allTasksTerminal: true,
      }),
    ).toBe("active");
    expect(
      deriveBotTaskThreadLifecycleState({
        thread: { ...baseThread, pinnedAt: baseIso },
        allTasksTerminal: true,
      }),
    ).toBe("active");
    expect(
      deriveBotTaskThreadLifecycleState({
        thread: { ...baseThread, kind: "delegation" },
        allTasksTerminal: true,
      }),
    ).toBe("active");
    expect(
      deriveBotTaskThreadLifecycleState({
        thread: { ...baseThread, archivedAt: baseIso },
        allTasksTerminal: true,
      }),
    ).toBe("archived");
  });

  it("defaults legacy bot, device UI, and topology node payloads without hidden/showHiddenBots to false at v1", () => {
    expect(teamBotsSettings.version).toBe(1);
    const parsedLegacyBots = teamBotsSettings.schema.parse({
      bots: [
        {
          id: "legacy-bg-bot",
          name: "Legacy Bot",
          ownerMemberId: "jerry",
          scope: "team",
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
      ],
    });
    expect(parsedLegacyBots.bots[0]?.hidden).toBe(false);

    expect(sidebarDevicePreferencesSettings.version).toBe(1);
    const parsedLegacyDevice = SidebarDevicePreferencesSchema.parse({
      botWorkbenchUi: {
        lastThreadByBot: {},
        draftByThread: {},
        inspectorTabByBot: {},
        splitWidth: 980,
      },
    });
    expect(parsedLegacyDevice.botWorkbenchUi.showHiddenBots).toBe(false);
    expect(parsedLegacyDevice.botWorkbenchUi.splitWidth).toBe(980);

    const parsedShowHidden = SidebarDevicePreferencesSchema.parse({
      botWorkbenchUi: { showHiddenBots: true },
    });
    expect(parsedShowHidden.botWorkbenchUi.showHiddenBots).toBe(true);

    const parsedInvalidShowHidden = SidebarDevicePreferencesSchema.parse({
      botWorkbenchUi: { showHiddenBots: "yes" },
    });
    expect(parsedInvalidShowHidden.botWorkbenchUi.showHiddenBots).toBe(false);

    const parsedLegacyNode = BotGraphTopologyBotNodeSchema.parse({
      nodeKey: "bot:legacy-bg-bot",
      botId: "legacy-bg-bot",
      name: "Legacy Bot",
    });
    expect(parsedLegacyNode.hidden).toBe(false);
  });

  it("defaults office.sharePresenceSummary to true and optional officeRoom/roleLabel to undefined at v1", () => {
    expect(teamBotsSettings.version).toBe(1);
    const parsedLegacy = teamBotsSettings.schema.parse({
      bots: [
        {
          id: "legacy-office-bot",
          name: "Legacy Office Bot",
          ownerMemberId: "member-a",
          scope: "personal",
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
      ],
    });
    expect(parsedLegacy.office).toEqual({ sharePresenceSummary: true });
    expect(parsedLegacy.bots[0]?.officeRoom).toBeUndefined();
    expect(parsedLegacy.bots[0]?.roleLabel).toBeUndefined();

    const parsedDisabled = teamBotsSettings.schema.parse({
      bots: [
        {
          id: "configured-office-bot",
          name: "Configured Office Bot",
          ownerMemberId: "member-a",
          scope: "team",
          officeRoom: "  studio-east  ",
          roleLabel: "  Lead  ",
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
      ],
      office: { sharePresenceSummary: false },
    });
    expect(parsedDisabled.office).toEqual({ sharePresenceSummary: false });
    expect(parsedDisabled.bots[0]?.officeRoom).toBe("studio-east");
    expect(parsedDisabled.bots[0]?.roleLabel).toBe("Lead");

    const parsedInvalid = teamBotsSettings.schema.parse({
      bots: [
        {
          id: "bad-office-bot",
          name: "Bad Office Bot",
          ownerMemberId: "member-a",
          scope: "personal",
          officeRoom: "   ",
          roleLabel: 123,
          createdAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
      ],
      office: { sharePresenceSummary: "nope" },
    });
    expect(parsedInvalid.office).toEqual({ sharePresenceSummary: true });
    expect(parsedInvalid.bots[0]?.officeRoom).toBeUndefined();
    expect(parsedInvalid.bots[0]?.roleLabel).toBeUndefined();
  });

  it("keeps built-in routing skeletons vendor-neutral (8 stages, Decision 1B) while preserving legacy v1 configs verbatim", () => {
    expect(teamCollabSettings.version).toBe(1);
    expect(DEFAULT_HOST_MODEL_ROUTING_SETTINGS.providerConcurrencyLimits).toEqual(
      DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
    );
    expect(DEFAULT_HOST_MODEL_ROUTING_SETTINGS.providerConcurrencyLimits).toEqual({});
    expect(Object.keys(DEFAULT_ROUTING_PRESETS).sort()).toEqual([
      "architect",
      "coordinator",
      "impl",
      "peak",
      "plan",
      "review",
      "scheduled",
      "scout",
    ]);

    for (const preset of Object.values(DEFAULT_ROUTING_PRESETS)) {
      expect(preset.primary).toBeUndefined();
      expect(preset.preferredModels).toBeUndefined();
      expect(preset.fallbackChain).toEqual([]);
      expect(preset.disallowedFallbacks).toBeUndefined();
    }

    // Decision 1B defaults for freshly generated skeletons
    expect(DEFAULT_ROUTING_PRESETS.coordinator?.leaf).toBe(false);
    expect(DEFAULT_ROUTING_PRESETS.coordinator?.loadBalanceMode).toBe("priority");
    expect(DEFAULT_ROUTING_PRESETS.scout?.loadBalanceMode).toBe("least_loaded");
    expect(DEFAULT_ROUTING_PRESETS.scheduled?.loadBalanceMode).toBe("least_loaded");
    expect(DEFAULT_ROUTING_PRESETS.impl?.loadBalanceMode).toBe("overflow");
    expect(DEFAULT_ROUTING_PRESETS.review?.loadBalanceMode).toBe("overflow");
    expect(DEFAULT_ROUTING_PRESETS.review?.firstByteTimeoutSec).toBe(45);
    expect(DEFAULT_ROUTING_PRESETS.review?.softMaxToolCalls).toBe(35);
    expect(DEFAULT_ROUTING_PRESETS.review?.maxToolCalls).toBe(50);
    expect(DEFAULT_ROUTING_PRESETS.review?.incrementalSoftMaxToolCalls).toBe(15);
    expect(DEFAULT_ROUTING_PRESETS.review?.incrementalMaxToolCalls).toBe(25);
    expect(DEFAULT_ROUTING_PRESETS.review?.maxTurns).toBe(40);
    for (const id of ["coordinator", "plan", "architect", "impl", "scout", "scheduled", "peak"]) {
      expect(DEFAULT_ROUTING_PRESETS[id]?.maxTurns).toBeUndefined();
    }
    expect(DEFAULT_ROUTING_PRESETS.plan?.loadBalanceMode).toBe("priority");
    expect(DEFAULT_ROUTING_PRESETS.architect?.loadBalanceMode).toBe("priority");
    expect(DEFAULT_ROUTING_PRESETS.peak?.loadBalanceMode).toBe("priority");

    // Legacy persisted presets missing loadBalanceMode stay "priority" (no surprise behavior change)
    expect(RoutingPresetSchema.parse({ id: "review" }).firstByteTimeoutSec).toBe(45);
    expect(RoutingPresetSchema.parse({ id: "review" }).loadBalanceMode).toBe("priority");
    expect(RoutingPresetSchema.parse({ id: "impl" }).firstByteTimeoutSec).toBe(60);
    expect(RoutingPresetSchema.parse({ id: "impl" }).loadBalanceMode).toBe("priority");
    expect(RoutingPresetSchema.parse({ id: "scout" }).loadBalanceMode).toBe("priority");

    const legacyRouting = HostModelRoutingSettingsSchema.parse({
      presets: {
        review: { id: "review", tier: "review", readonly: true, leaf: true, heterogeneous: true },
      },
      providerConcurrencyLimits: "invalid" as never,
    });
    expect(legacyRouting.presets.review?.firstByteTimeoutSec).toBe(45);
    expect(legacyRouting.presets.review?.softMaxToolCalls).toBe(35);
    expect(legacyRouting.presets.review?.maxToolCalls).toBe(50);
    expect(legacyRouting.presets.review?.incrementalSoftMaxToolCalls).toBe(15);
    expect(legacyRouting.presets.review?.incrementalMaxToolCalls).toBe(25);
    expect(legacyRouting.presets.review?.maxTurns).toBe(40);
    expect(legacyRouting.presets.review?.loadBalanceMode).toBe("priority");
    expect(legacyRouting.providerConcurrencyLimits).toEqual({});

    // Explicit legacy review maxToolCalls: 25 does not backfill softMaxToolCalls > maxToolCalls
    const legacyExplicitCap = RoutingPresetSchema.parse({
      id: "review",
      maxToolCalls: 25,
      softMaxToolCalls: "bad" as never,
      maxTurns: 0 as never,
    });
    expect(legacyExplicitCap.maxToolCalls).toBe(25);
    expect(legacyExplicitCap.softMaxToolCalls).toBeUndefined();
    expect(legacyExplicitCap.incrementalSoftMaxToolCalls).toBe(15);
    expect(legacyExplicitCap.incrementalMaxToolCalls).toBe(25);
    expect(legacyExplicitCap.maxTurns).toBe(40);

    // Existing team-collab.json saved values are preserved verbatim without vendor rewrite
    const legacySaved = HostModelRoutingSettingsSchema.parse({
      catalog: {
        "vendor-a/legacy-model": { family: "alpha", tier: "plan", caps: { tools: true } },
        "vendor-b/multi-model": {
          enabled: true,
          family: "beta",
          tiers: ["standard", "plan", "review", "plan"],
          caps: { tools: true, vision: true },
          softConcurrencyLimit: 2,
          hardConcurrencyLimit: 4,
          excludePresets: ["scout"],
          thinkingOptionId: "high",
          source: "manual",
        },
        "vendor-c/paused-model": {
          enabled: false,
          family: "gamma",
          tiers: ["standard"],
          caps: {},
        },
        "vendor-d/empty-tiers": {
          family: "delta",
          tiers: [],
          caps: {},
        },
      },
      tierModels: {
        standard: ["vendor-b/multi-model", "vendor-c/paused-model"],
        plan: ["vendor-a/legacy-model"],
      },
      providerConcurrencyLimits: { pi: 2 },
      presets: {
        review: {
          id: "review",
          tier: "review",
          preferredModels: ["custom/reviewer-v1"],
          fallbackChain: [{ provider: "custom/reviewer-v2", strategy: "peer_first" }],
          disallowedFallbacks: ["custom/forbidden"],
          readonly: true,
          leaf: true,
          requiredCaps: [],
          heterogeneous: true,
          firstByteTimeoutSec: 60,
        },
      },
    });
    expect(legacySaved.providerConcurrencyLimits).toEqual({ pi: 2 });
    expect(legacySaved.presets.review?.preferredModels).toEqual(["custom/reviewer-v1"]);
    expect(legacySaved.presets.review?.fallbackChain).toEqual([
      { provider: "custom/reviewer-v2", strategy: "peer_first" },
    ]);
    expect(legacySaved.presets.review?.disallowedFallbacks).toEqual(["custom/forbidden"]);
    expect(legacySaved.presets.review?.firstByteTimeoutSec).toBe(60);
    expect(legacySaved.presets.review?.softMaxToolCalls).toBe(35);
    expect(legacySaved.presets.review?.maxToolCalls).toBe(50);
    expect(legacySaved.presets.review?.incrementalSoftMaxToolCalls).toBe(15);
    expect(legacySaved.presets.review?.incrementalMaxToolCalls).toBe(25);
    expect(legacySaved.presets.review?.maxTurns).toBe(40);
    expect(legacySaved.presets.review?.loadBalanceMode).toBe("priority");

    // Multi-tier catalog helpers
    expect(resolveCatalogEntryTiers(legacySaved.catalog["vendor-a/legacy-model"]!)).toEqual([
      "plan",
    ]);
    expect(resolveCatalogEntryTiers(legacySaved.catalog["vendor-b/multi-model"]!)).toEqual([
      "standard",
      "plan",
      "review",
    ]);
    expect(resolveCatalogEntryTiers(legacySaved.catalog["vendor-d/empty-tiers"]!)).toEqual([]);
    expect(resolveCatalogEntryTiers(RoutingCatalogEntrySchema.parse({}))).toEqual(["standard"]);

    expect(resolveOrderedTierModels("standard", legacySaved)).toEqual(["vendor-b/multi-model"]);
    expect(resolveOrderedTierModels("plan", legacySaved)).toEqual([
      "vendor-a/legacy-model",
      "vendor-b/multi-model",
    ]);
    expect(resolveOrderedTierModels("review", legacySaved)).toEqual(["vendor-b/multi-model"]);
    expect(resolveOrderedTierModels("fast", legacySaved)).toEqual([]);

    // JSON Schema generation must succeed without transform/preprocess errors
    expect(() => z.toJSONSchema(teamCollabSettings.schema)).not.toThrow();
  });

  it("supports backward-compatible optional hubUserId on TeamMemberProfileSchema at v1", () => {
    expect(teamCollabSettings.version).toBe(1);

    const legacyMember = TeamMemberProfileSchema.parse({
      id: "alice",
      name: "Alice Chen",
      email: "alice@example.com",
    });
    expect(legacyMember.hubUserId).toBeUndefined();

    const boundMember = TeamMemberProfileSchema.parse({
      id: "alice",
      name: "Alice Chen",
      email: "alice@example.com",
      hubUserId: 108,
    });
    expect(boundMember.hubUserId).toBe(108);

    for (const invalidHubUserId of [0, -5, 1.5, "42", null, NaN]) {
      const parsed = TeamMemberProfileSchema.parse({
        id: "alice",
        name: "Alice Chen",
        email: "alice@example.com",
        hubUserId: invalidHubUserId,
      });
      expect(parsed.hubUserId).toBeUndefined();
    }

    const stored = TeamCollabSettingsSchema.parse({
      members: [
        { id: "alice", name: "Alice", email: "alice@example.com", hubUserId: 42 },
        { id: "bob", name: "Bob", email: "bob@example.com", hubUserId: -1 },
        { id: "carol", name: "Carol", email: "carol@example.com" },
      ],
    });
    expect(stored.members.map((m) => [m.id, m.hubUserId])).toEqual([
      ["alice", 42],
      ["bob", undefined],
      ["carol", undefined],
    ]);
  });
});
