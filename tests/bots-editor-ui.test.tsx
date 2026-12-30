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
import { Platform, Pressable, StyleSheet } from "react-native";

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
import { BotInspectorPanels } from "../client/bot-inspector-panels.js";
import { BotWorkbenchScreen } from "../client/bot-workbench-screen.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { resetSidebarPreferencesForTests } from "../client/web.js";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import {
  getBotCreateStarterPreset,
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  type BotRuntimeSummary,
} from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  collectTextContent,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();
const ORIGINAL_PLATFORM_OS = PLATFORM_WINDOW_SNAPSHOT.platformOs;

describe("BotEditorModal UI safety & provider/model catalog", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    vi.restoreAllMocks();
  });

  it("renders host provider quick-pick chips and BotWorkbenchScreen identity fallback safely on iOS native", async () => {
    setPlatformOs("ios");
    (globalThis as { window?: unknown }).window = {
      Image: class MockDomImage {
        src = "";
      },
    };
    resetSidebarPreferencesForTests();

    const getBotCalls: Array<{ botId: string; actorMemberId?: string | null }> = [];
    const updateBotCalls: Array<Record<string, unknown>> = [];
    let readBrainCallCount = 0;

    const reg = registerTeamCollabHost({
      hostId: "m4",
      latestSnapshot: {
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
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      },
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
      createBot: async () => ({ ok: true, summary: SAMPLE_BOT_SUMMARY }),
      updateBot: async (input) => {
        updateBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      listProviders: async () => [
        { provider: "antigravity", models: ["gemini-4-hydrogen"], available: true },
        { provider: "opencode", models: [], available: true },
      ],
      listMcpRegistry: async () => ({
        templates: [
          {
            id: "mem0",
            name: "Mem0",
            role: "memory",
            transport: "stdio",
            command: "npx",
            args: ["-y", "@mem0/mcp"],
            env: {},
            headers: {},
            secretRefs: {},
            enabled: true,
          },
        ],
        configuredSecretKeys: [],
      }),
      getBot: async (input) => {
        getBotCalls.push(input);
        if (!input.actorMemberId) {
          throw new Error("Permission denied: member cannot access bot 'conductor-1'");
        }
        return { found: true, summary: SAMPLE_BOT_SUMMARY };
      },
      readBotBrain: async () => {
        readBrainCallCount += 1;
        return {
          bot: SAMPLE_BOT_SUMMARY.bot,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "- Memory",
          coreMemoryBytes: 8,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: SAMPLE_BOT_SUMMARY.threads,
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        };
      },
    });

    let renderer!: TestRenderer.ReactTestRenderer;

    // 1. BotEditorModal renders host provider quick-pick chips safely on iOS native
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
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const collectText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectText(child)))
        .join("");

    expect(collectNativeViolations(renderer.root)).toEqual([]);
    const customBtn = renderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.modelModeCustom"));
    expect(customBtn).toBeDefined();
    await act(async () => {
      customBtn!.props.onPress();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    const modalText = JSON.stringify(renderer.toJSON());
    expect(modalText).toContain("gemini-4-hydrogen");
    await act(async () => renderer.unmount());

    // 2. BotWorkbenchScreen honors params.actorMemberId cleanly
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotWorkbenchScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: false, platform: "ios" },
          params: { hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" },
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    expect(getBotCalls[0]).toEqual({ botId: "conductor-1", actorMemberId: "jerry" });
    expect(readBrainCallCount).toBe(1);
    await act(async () => renderer.unmount());

    // 3. When actorMemberId is missing and getBot rejects with Permission denied, readBotBrain is skipped and identity selector renders
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotWorkbenchScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: false, platform: "ios" },
          params: { hostId: "m4", botId: "conductor-1" },
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    expect(readBrainCallCount).toBe(1);

    const jerryBtn = renderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("@jerry"));
    expect(jerryBtn).toBeDefined();

    await act(async () => {
      jerryBtn!.props.onPress();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(readBrainCallCount).toBe(2);
    await act(async () => renderer.unmount());

    // 4. BotGeneralSettingsPanel combines split provider/model, omits Memory/MCP fields, and clears model on update
    const editingSummary: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        provider: "antigravity",
        model: "gemini-4-hydrogen",
      },
    };
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotGeneralSettingsPanel, {
          theme: TEST_THEME,
          actorMemberId: "jerry",
          summary: editingSummary,
          canEdit: true,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const editPanelText = collectText(renderer.root);
    expect(editPanelText).not.toContain("Mem0 (bots.mcpRoleMemory)");
    expect(editPanelText).not.toContain("bots.memorySection");
    expect(editPanelText).toContain("gemini-4-hydrogen");

    const autoModeBtn = renderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.modelModeAuto"));
    expect(autoModeBtn).toBeDefined();
    await act(async () => {
      autoModeBtn!.props.onPress();
    });
    const saveBtn = renderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.saveAction"));
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.props.onPress();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(updateBotCalls[0]).toEqual(
      expect.objectContaining({
        botId: "conductor-1",
        provider: null,
        model: null,
        thinkingOptionId: null,
      }),
    );
    expect(updateBotCalls[0]).not.toHaveProperty("memoryPolicy");
    expect(updateBotCalls[0]).not.toHaveProperty("mcpBindings");
    await act(async () => renderer.unmount());

    reg.dispose();
  });

  it("supports MCP Bearer auto-bind, restart rollover hint, template edit secret preservation, and provider/model splitting safely on iOS native", async () => {
    setPlatformOs("ios");
    (globalThis as { window?: unknown }).window = {
      Image: class MockDomImage {
        src = "";
      },
    };
    resetSidebarPreferencesForTests();

    const collectText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectText(child)))
        .join("");

    const upsertCalls: Array<Record<string, unknown>> = [];
    const updateCalls: Array<Record<string, unknown>> = [];
    const createCalls: Array<Record<string, unknown>> = [];
    const testCalls: Array<Record<string, unknown>> = [];
    let rolloverCalls = 0;
    let nextTestResult: {
      ok: boolean;
      transport: "stdio" | "http" | "sse";
      statusCode: number | null;
      latencyMs: number;
      serverName: string | null;
      protocolVersion: string | null;
      toolCount: number | null;
      toolNames: string[];
      error: string | null;
    } = {
      ok: true,
      transport: "http",
      statusCode: 200,
      latencyMs: 38,
      serverName: "Legacy Telemetry MCP",
      protocolVersion: "2025-03-26",
      toolCount: 2,
      toolNames: ["get_ops_telemetry_summary", "list_ops_traces"],
      error: null,
    };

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
      listProviders: async () => [
        {
          provider: "antigravity",
          label: "Antigravity",
          available: true,
          models: ["gemini-4-hydrogen"],
        },
      ],
      createBot: async (input) => {
        createCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      updateBot: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      upsertMcpTemplate: async (input) => {
        upsertCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          templates: [input.template],
          configuredSecretKeys: Object.values(input.template.secretRefs),
        };
      },
      testMcpTemplate: async (input) => {
        testCalls.push(input as unknown as Record<string, unknown>);
        return nextTestResult;
      },
    });

    const existingLegacyTpl = {
      id: "legacy-mcp",
      name: "Legacy MCP",
      transport: "http" as const,
      args: [],
      url: "https://legacy.example/mcp",
      env: {},
      headers: {},
      secretRefs: { Bearer: "mcp:legacy-mcp:Bearer" },
      role: "general" as const,
      enabled: true,
    };

    let mcpRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      mcpRenderer = TestRenderer.create(
        React.createElement(BotInspectorPanels, {
          activeTab: "mcp",
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: SAMPLE_BOT_SUMMARY.bot,
          actorMemberId: "jerry",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "- Memory",
          coreMemoryBytes: 8,
          memoryDocs: [],
          mcpTemplates: [existingLegacyTpl],
          configuredSecretKeys: ["mcp:legacy-mcp:Bearer"],
          onRefreshBrain: async () => {},
          onRolloverThread: () => {
            rolloverCalls += 1;
          },
        }),
      );
    });
    expect(collectNativeViolations(mcpRenderer.root)).toEqual([]);

    // 1. Add new HTTP Bearer MCP template with auto-bind enabled by default
    await act(async () => {
      mcpRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).trim() === "http")!
        .props.onPress();
    });
    const setInput = (placeholder: string, val: string) => {
      const input = mcpRenderer.root.findAll((n) => n.props?.placeholder === placeholder).at(0)!;
      input.props.onChangeText(val);
    };
    await act(async () => {
      setInput("bots.mcpIdPlaceholder", "m26-ts");
      setInput("bots.mcpNamePlaceholder", "m26-ts");
      setInput("bots.mcpUrlPlaceholder", "https://m26-ts.example/api/mcp");
      setInput("bots.mcpBearerValPlaceholder", "raw-secret-tok");
    });
    await act(async () => {
      await mcpRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.mcpAddAction"))!
        .props.onPress();
    });

    expect(upsertCalls[0]).toEqual({
      template: expect.objectContaining({
        id: "m26-ts",
        transport: "http",
        url: "https://m26-ts.example/api/mcp",
        secretRefs: { Authorization: "mcp:m26-ts:Authorization" },
      }),
      secretValues: { "mcp:m26-ts:Authorization": "Bearer raw-secret-tok" },
    });
    expect(updateCalls[0]).toEqual(
      expect.objectContaining({
        botId: "conductor-1",
        mcpBindings: [
          { templateId: "mem0", enabled: true },
          { templateId: "m26-ts", enabled: true },
        ],
      }),
    );

    // 2. Restart rollover notice renders and clicking action triggers onRolloverThread
    expect(collectText(mcpRenderer.root)).toContain("bots.mcpRestartNotice");
    const legacyMcpSwitch = mcpRenderer.root.find(
      (n) => n.props?.testID === "bot-mcp-binding-switch-legacy-mcp",
    );
    expect(legacyMcpSwitch.props.value).toBe(false);
    expect(collectText(mcpRenderer.root)).not.toMatch(/\b(ON|OFF)\b/);
    await act(async () => {
      await legacyMcpSwitch.props.onValueChange(true);
    });
    expect(updateCalls[updateCalls.length - 1]).toEqual(
      expect.objectContaining({
        botId: "conductor-1",
        mcpBindings: expect.arrayContaining([{ templateId: "legacy-mcp", enabled: true }]),
      }),
    );
    await act(async () => {
      await mcpRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.mcpRolloverNowAction"))!
        .props.onPress();
    });
    expect(rolloverCalls).toBe(1);

    // 2b. Clicking MCP Test button runs testMcpTemplate RPC and renders inline status + tool list safely on iOS
    await act(async () => {
      await mcpRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).trim() === "bots.mcpTestAction")!
        .props.onPress();
    });
    expect(testCalls).toEqual([{ templateId: "legacy-mcp" }]);
    expect(collectText(mcpRenderer.root)).toContain("bots.mcpTestResultOkTools");
    expect(collectText(mcpRenderer.root)).toContain("get_ops_telemetry_summary, list_ops_traces");
    expect(collectNativeViolations(mcpRenderer.root)).toEqual([]);

    nextTestResult = {
      ok: false,
      transport: "http",
      statusCode: 401,
      latencyMs: 19,
      serverName: null,
      protocolVersion: null,
      toolCount: null,
      toolNames: [],
      error: "HTTP 401: unauthorized",
    };
    await act(async () => {
      await mcpRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).trim() === "bots.mcpTestAction")!
        .props.onPress();
    });
    expect(collectText(mcpRenderer.root)).toContain("HTTP 401: unauthorized");

    // Verify i18next double-brace placeholders exist in both locales (no single-brace {server}/{count}/{ms})
    for (const dict of [enMessages, zhCNMessages]) {
      expect(dict.bots.mcpTestResultOk).toContain("{{server}}");
      expect(dict.bots.mcpTestResultOk).toContain("{{ms}}");
      expect(dict.bots.mcpTestResultOkTools).toContain("{{server}}");
      expect(dict.bots.mcpTestResultOkTools).toContain("{{count}}");
      expect(dict.bots.mcpTestResultOkTools).toContain("{{ms}}");
      expect(dict.bots.toastMcpTestOk).toContain("{{ms}}");
      expect(dict.bots.toastMcpTestOkTools).toContain("{{count}}");
      expect(dict.bots.toastMcpTestOkTools).toContain("{{ms}}");
    }

    // 3. Edit existing template leaving secret blank preserves stored secretRefs; check Pencil accessibilityLabel
    const editBtn = mcpRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => n.findAll((c) => c.props?.accessibilityLabel === "icon:Pencil").length > 0)!;
    expect(editBtn.props.accessibilityLabel).toBe("bots.mcpEditTitle");
    await act(async () => {
      editBtn.props.onPress();
    });
    expect(collectText(mcpRenderer.root)).toContain("bots.mcpEditTitle");
    await act(async () => {
      setInput("bots.mcpNamePlaceholder", "Legacy MCP Renamed");
    });
    await act(async () => {
      await mcpRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.mcpUpdateAction"))!
        .props.onPress();
    });
    expect(upsertCalls[1]).toEqual({
      template: expect.objectContaining({
        id: "legacy-mcp",
        name: "Legacy MCP Renamed",
        secretRefs: { Bearer: "mcp:legacy-mcp:Bearer" },
      }),
    });

    // Editing a bound template from role="memory" -> "general" syncs externalMcpIds via updateBot
    await act(async () => mcpRenderer.unmount());
    const memoryTpl = {
      id: "mem0",
      name: "Mem0 Cloud",
      transport: "http" as const,
      args: [],
      url: "https://mem0.example/mcp",
      env: {},
      headers: {},
      secretRefs: { Authorization: "mcp:mem0:Authorization" },
      role: "memory" as const,
      enabled: true,
    };
    await act(async () => {
      mcpRenderer = TestRenderer.create(
        React.createElement(BotInspectorPanels, {
          activeTab: "mcp",
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: {
            ...SAMPLE_BOT_SUMMARY.bot,
            mcpBindings: [{ templateId: "mem0", enabled: true }],
            memoryPolicy: {
              ...SAMPLE_BOT_SUMMARY.bot.memoryPolicy,
              externalMcpIds: ["mem0"],
            },
          },
          actorMemberId: "jerry",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "- Memory",
          coreMemoryBytes: 8,
          memoryDocs: [],
          mcpTemplates: [memoryTpl],
          configuredSecretKeys: ["mcp:mem0:Authorization"],
          onRefreshBrain: async () => {},
          onRolloverThread: () => {},
        }),
      );
    });
    const memEditBtn = mcpRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => n.findAll((c) => c.props?.accessibilityLabel === "icon:Pencil").length > 0)!;
    await act(async () => {
      memEditBtn.props.onPress();
    });
    await act(async () => {
      mcpRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.mcpRoleGeneral"))!
        .props.onPress();
    });
    await act(async () => {
      await mcpRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.mcpUpdateAction"))!
        .props.onPress();
    });
    expect(updateCalls.at(-1)).toEqual(
      expect.objectContaining({
        botId: "conductor-1",
        memoryPolicy: expect.objectContaining({
          externalMcpIds: [],
        }),
      }),
    );
    await act(async () => mcpRenderer.unmount());

    // 4. BotEditorModal selects structured provider & model on create without composite slash-joining
    let editorRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      editorRenderer = TestRenderer.create(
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
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    await act(async () => {
      editorRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.modelModeCustom"))!
        .props.onPress();
    });
    const nameInput = editorRenderer.root.findAll(
      (n) => String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
    )[0];
    expect(nameInput).toBeDefined();
    await act(async () => {
      nameInput!.props.onChangeText("Smoke Model Bot");
    });
    await act(async () => {
      editorRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("gemini-4-hydrogen"))!
        .props.onPress();
    });
    await act(async () => {
      await editorRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.createAction"))!
        .props.onPress();
    });
    expect(createCalls[0]).toEqual(
      expect.objectContaining({
        provider: "antigravity",
        model: "gemini-4-hydrogen",
      }),
    );

    await act(async () => editorRenderer.unmount());
    reg.dispose();
  });

  it("renders 3-level BotEditorModal model picker, search, legacy pinning, slash IDs, on-demand race cancellation, next-thread toast, Workbench badge, and BotDock caller cleanly on iOS native", async () => {
    setPlatformOs("ios");
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();

    const collectText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectText(child)))
        .join(" ");

    const findPressable = (root: ReactTestInstance, matcher: string | RegExp) =>
      root
        .findAll((node) => typeof node.props?.onPress === "function")
        .find((node) => {
          const text = collectText(node);
          return typeof matcher === "string" ? text.includes(matcher) : matcher.test(text);
        });

    const createCalls: Array<Record<string, unknown>> = [];
    const updateCalls: Array<Record<string, unknown>> = [];
    let resolveSlowPi!: (models: Array<{ id: string; label?: string }>) => void;
    let piAttempt = 0;

    const richProvidersM4 = [
      {
        provider: "antigravity",
        label: "Antigravity",
        available: true,
        models: [
          "gemini-4-neon",
          "gemini-4-hydrogen",
          "gemini-4-carbon",
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "orchestrator-argon",
          "gemini-3-pro",
        ],
        modelOptions: [
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            isDefault: true,
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra" },
            ],
            defaultThinkingOptionId: "high",
          },
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen",
            thinkingOptions: [
              { id: "low", label: "Low" },
              { id: "xhigh", label: "Extra" },
            ],
          },
          { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
          { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
          { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
          { id: "orchestrator-argon", label: "Orchestrator Argon" },
          { id: "gemini-3-pro", label: "Gemini 3 Pro", legacy: true },
        ],
      },
      {
        provider: "opencode",
        label: "OpenCode",
        available: true,
        models: ["opencode/deepseek-v4.1-flash-free", "custom/gemini-pro"],
        modelOptions: [
          { id: "opencode/deepseek-v4.1-flash-free", label: "DeepSeek V4.1 Flash" },
          { id: "custom/gemini-pro", label: "Gemini-Pro" },
        ],
      },
      {
        provider: "pi",
        label: "Pi",
        available: true,
        models: [],
        modelOptions: [],
      },
      {
        provider: "claude",
        label: "Claude",
        available: false,
        models: ["claude-sonnet-4-5"],
        modelOptions: [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }],
      },
    ];

    const regM4 = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        availableTeams: [],
        workspaces: {},
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
        summary: {
          memberCount: 0,
          ownedWorkspaceCount: 0,
          unclaimedWorkspaceCount: 0,
          missingIdentityWorkspaceCount: 0,
          flaggedDriftCount: 0,
          pendingTeamWorkspaceCount: 0,
          staleHandoffCount: 0,
        },
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listProviders: async () => richProvidersM4,
      refreshProviders: async () => richProvidersM4,
      listProviderModels: async (provider) => {
        if (provider === "pi") {
          piAttempt += 1;
          if (piAttempt === 1) {
            return new Promise((resolve) => {
              resolveSlowPi = resolve;
            });
          }
          if (piAttempt === 2) {
            throw new Error("Pi discovery timeout");
          }
          return [{ id: "custom/pi-pro", label: "Pi Pro" }];
        }
        return [];
      },
      listBots: async () => ({
        hostId: "m4",
        bots: [SAMPLE_BOT_SUMMARY],
      }),
      getBot: async () => ({ found: true, summary: SAMPLE_BOT_SUMMARY }),
      readBotBrain: async () => ({
        bot: {
          ...SAMPLE_BOT_SUMMARY.bot,
          provider: "antigravity",
          model: "gemini-4-neon",
          thinkingOptionId: "xhigh",
        },
        hostId: "m4",
        canEdit: true,
        threads: [],
        archivedThreads: [],
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "- Memory",
        coreMemoryBytes: 8,
        memoryDocs: [],
        skills: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        recentRuns: [],
        evolutionProposals: [],
        guardrailStatus: undefined,
        availableHostSkills: [],
      }),
      createBot: async (input) => {
        createCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      updateBot: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });

    const regEzDev1 = registerTeamCollabHost({
      hostId: "ez-dev1",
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
      listProviders: async () => [
        {
          provider: "glm-acp-agent",
          label: "GLM Agent",
          available: true,
          models: ["glm-5.3-flash"],
          modelOptions: [{ id: "glm-5.3-flash", label: "GLM 5.3 Flash", isDefault: true }],
        },
      ],
      createBot: async (input) => {
        createCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });

    try {
      // 1. 3-level flow + search > 6 + legacy fold + thinking depth + nested ScrollView + iOS safety
      let editor!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        editor = TestRenderer.create(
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
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectNativeViolations(editor.root)).toEqual([]);

      await act(async () => {
        findPressable(editor.root, "bots.modelModeCustom")!.props.onPress();
      });
      expect(collectNativeViolations(editor.root)).toEqual([]);

      // Search box appears because Antigravity has 7 models (> 6), and legacy gemini-3-pro is hidden until toggled
      expect(
        editor.root.findAll(
          (n) =>
            String(n.type) === "MockTextInput" &&
            n.props?.placeholder === "bots.modelSearchPlaceholder",
        ).length,
      ).toBe(1);
      expect(collectText(editor.root)).not.toContain("Gemini 3 Pro");

      await act(async () => {
        findPressable(editor.root, "bots.modelLegacyShow")!.props.onPress();
      });
      expect(collectText(editor.root)).toContain("Gemini 3 Pro");

      // Pick Extra thinking option on Gemini 4 Neon and switch to model without thinking -> resets thinking
      await act(async () => {
        findPressable(editor.root, "Extra")!.props.onPress();
      });
      await act(async () => {
        findPressable(editor.root, "Claude Sonnet 5.5")!.props.onPress();
      });
      expect(findPressable(editor.root, "Extra")).toBeUndefined();

      // Switch back to Gemini 4 Neon and pick Extra thinking, then create Bot
      await act(async () => {
        findPressable(editor.root, "Gemini 4 Neon")!.props.onPress();
      });
      await act(async () => {
        findPressable(editor.root, "Extra")!.props.onPress();
      });
      const firstNameInput = editor.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
      )[0];
      expect(firstNameInput).toBeDefined();
      await act(async () => {
        firstNameInput!.props.onChangeText("Model Picker Bot");
      });
      await act(async () => {
        await findPressable(editor.root, "bots.createAction")!.props.onPress();
      });
      expect(createCalls.at(-1)).toEqual(
        expect.objectContaining({
          provider: "antigravity",
          model: "gemini-4-neon",
          thinkingOptionId: "xhigh",
        }),
      );

      // 2. Stale on-demand listProviderModels cancellation + retry + slash model ID preservation
      await act(async () => {
        findPressable(editor.root, /^Pi$/)!.props.onPress();
      });
      expect(collectText(editor.root)).toContain("bots.modelLoadingModels");
      // Quickly switch to OpenCode before slow Pi responds; late Pi resolve must not clobber OpenCode
      await act(async () => {
        findPressable(editor.root, /^OpenCode$/)!.props.onPress();
      });
      await act(async () => {
        resolveSlowPi([{ id: "stale/pi-model", label: "Stale Pi Model" }]);
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(collectText(editor.root)).not.toContain("Stale Pi Model");
      expect(collectText(editor.root)).toContain("custom/gemini-pro");

      await act(async () => {
        findPressable(editor.root, "Gemini-Pro")!.props.onPress();
      });
      await act(async () => {
        await findPressable(editor.root, "bots.createAction")!.props.onPress();
      });
      expect(createCalls.at(-1)).toEqual(
        expect.objectContaining({
          provider: "opencode",
          model: "custom/gemini-pro",
        }),
      );
      expect(createCalls.at(-1)?.thinkingOptionId).toBeUndefined();

      // Switch back to Pi (attempt 2 throws -> Retry -> attempt 3 succeeds)
      await act(async () => {
        findPressable(editor.root, /^Pi$/)!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(collectText(editor.root)).toContain("bots.modelLoadError");
      await act(async () => {
        findPressable(editor.root, "bots.modelRetryLoad")!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(collectText(editor.root)).toContain("Pi Pro");

      // Host switch in Create mode clears mismatched selections on target host
      await act(async () => {
        findPressable(editor.root, "ez-dev1")!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectText(editor.root)).toContain("GLM Agent");
      expect(collectText(editor.root)).not.toContain("Pi Pro");

      // Switch back to m4 and open collapsible manual custom model input
      await act(async () => {
        findPressable(editor.root, /^m4$/)!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await act(async () => {
        findPressable(editor.root, "bots.modelManualToggleShow")!.props.onPress();
      });
      const manualInputs = editor.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" &&
          n.props?.placeholder === "bots.modelManualIdPlaceholder",
      );
      expect(manualInputs.length).toBe(1);
      await act(async () => {
        manualInputs[0]!.props.onChangeText("custom/manual-slash-model");
      });
      await act(async () => {
        findPressable(editor.root, /^OpenCode$/)!.props.onPress();
      });
      await act(async () => {
        const manualIdAgain = editor.root.findAll(
          (n) =>
            String(n.type) === "MockTextInput" &&
            n.props?.placeholder === "bots.modelManualIdPlaceholder",
        )[0]!;
        manualIdAgain.props.onChangeText("custom/manual-slash-model");
      });
      await act(async () => {
        await findPressable(editor.root, "bots.createAction")!.props.onPress();
      });
      expect(createCalls.at(-1)).toEqual(
        expect.objectContaining({
          provider: "opencode",
          model: "custom/manual-slash-model",
        }),
      );
      await act(async () => editor.unmount());

      // 3. Editing Bot: preserves unavailable provider/model with warning badge, pins configured legacy model, and shows next-thread toast on change
      const unavailableEditing: BotRuntimeSummary = {
        ...SAMPLE_BOT_SUMMARY,
        hostId: "m4",
        bot: {
          ...SAMPLE_BOT_SUMMARY.bot,
          provider: "claude",
          model: "claude-unknown-legacy",
          thinkingOptionId: "high",
        },
      };
      await act(async () => {
        editor = TestRenderer.create(
          React.createElement(BotGeneralSettingsPanel, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            summary: unavailableEditing,
            canEdit: true,
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectText(editor.root)).toContain("bots.modelConfiguredUnavailable");

      // Switch to explicit Antigravity + Gemini 4 Hydrogen -> triggers toastUpdatedModelNextThread
      await act(async () => {
        findPressable(editor.root, "Antigravity")!.props.onPress();
      });
      await act(async () => {
        await findPressable(editor.root, "bots.saveAction")!.props.onPress();
      });
      expect(updateCalls.at(-1)).toEqual(
        expect.objectContaining({
          provider: "antigravity",
          model: "gemini-4-neon",
          thinkingOptionId: null,
        }),
      );
      expect(toastMocks.show).toHaveBeenCalledWith("bots.toastUpdatedModelNextThread", {
        variant: "success",
      });
      await act(async () => editor.unmount());

      // Configured legacy model stays visible immediately when editing
      const legacyEditing: BotRuntimeSummary = {
        ...SAMPLE_BOT_SUMMARY,
        hostId: "m4",
        bot: {
          ...SAMPLE_BOT_SUMMARY.bot,
          provider: "antigravity",
          model: "gemini-3-pro",
        },
      };
      await act(async () => {
        editor = TestRenderer.create(
          React.createElement(BotGeneralSettingsPanel, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            summary: legacyEditing,
            canEdit: true,
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectText(editor.root)).toContain("Gemini 3 Pro");

      // Switching an edited bot onto an on_demand provider auto-selects its fetched default model
      await act(async () => {
        findPressable(editor.root, /^Pi$/)!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await act(async () => {
        await findPressable(editor.root, "bots.saveAction")!.props.onPress();
      });
      expect(updateCalls.at(-1)).toEqual(
        expect.objectContaining({
          provider: "pi",
          model: "custom/pi-pro",
          thinkingOptionId: null,
        }),
      );
      await act(async () => editor.unmount());

      // 4. BotWorkbenchScreen compact header opens overview modal with model badge & Edit button; desktop header renders clickable model badge directly
      let wbRenderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: true, platform: "ios" },
            params: { hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" },
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(collectNativeViolations(wbRenderer.root)).toEqual([]);
      const avatarOverviewBtn = wbRenderer.root.find(
        (n) =>
          n.props?.testID === "bot-workbench-compact-avatar-btn" &&
          typeof n.props?.onPress === "function",
      );
      await act(async () => {
        avatarOverviewBtn.props.onPress();
      });
      expect(collectText(wbRenderer.root)).toContain("bots.workbenchModelBadgeLabel");
      const editFromOverviewBtn = wbRenderer.root.find(
        (n) =>
          n.props?.testID === "bot-workbench-overview-edit-btn" &&
          typeof n.props?.onPress === "function",
      );
      await act(async () => {
        editFromOverviewBtn.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(collectText(wbRenderer.root)).toContain("bots.modelModeCustom");
      await act(async () => wbRenderer.unmount());

      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "ios" },
            params: { hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" },
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const badgeBtn = wbRenderer.root.find(
        (n) =>
          n.type === Pressable &&
          n.props?.testID === "bot-workbench-model-pill" &&
          typeof n.props?.onPress === "function",
      );
      expect(badgeBtn).toBeDefined();
      expect(badgeBtn.props.accessibilityLabel).toBe("bots.workbenchModelBadgeLabel");
      expect(collectText(badgeBtn)).not.toContain("bots.workbenchModelBadgeLabel");
      await act(async () => {
        badgeBtn.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(collectText(wbRenderer.root)).toContain("bots.modelModeCustom");
      await act(async () => wbRenderer.unmount());

      // Read-only BotWorkbenchScreen renders model badge non-clickable
      const readOnlyReg = registerTeamCollabHost({
        hostId: "m4-ro",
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
        listProviders: async () => richProvidersM4,
        getBot: async () => ({ found: true, summary: SAMPLE_BOT_SUMMARY }),
        readBotBrain: async () => ({
          bot: {
            ...SAMPLE_BOT_SUMMARY.bot,
            provider: "antigravity",
            model: "gemini-4-neon",
          },
          hostId: "m4-ro",
          canEdit: false,
          threads: [],
          archivedThreads: [],
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "- Memory",
          coreMemoryBytes: 8,
          memoryDocs: [],
          skills: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          recentRuns: [],
          evolutionProposals: [],
          guardrailStatus: undefined,
          availableHostSkills: [],
        }),
      });
      try {
        await act(async () => {
          wbRenderer = TestRenderer.create(
            React.createElement(BotWorkbenchScreen, {
              theme: TEST_THEME,
              host: { id: "m4-ro", label: "m4-ro" },
              layout: { compact: false, platform: "ios" },
              params: { hostId: "m4-ro", botId: "conductor-1", actorMemberId: "jerry" },
            }),
          );
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
        const readOnlyBadge = wbRenderer.root.find(
          (n) => n.props?.testID === "bot-workbench-model-pill",
        );
        expect(readOnlyBadge.type).not.toBe(Pressable);
        expect(readOnlyBadge.props.accessibilityLabel).toBe("bots.workbenchModelBadgeLabel");
        expect(collectText(readOnlyBadge)).not.toContain("bots.workbenchModelBadgeLabel");
        await act(async () => wbRenderer.unmount());
      } finally {
        readOnlyReg.dispose();
      }

      // BotDock caller still mounts BotEditorModal cleanly
      let dockRenderer!: TestRenderer.ReactTestRenderer;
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
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectNativeViolations(dockRenderer.root)).toEqual([]);
      await act(async () => dockRenderer.unmount());
    } finally {
      regM4.dispose();
      regEzDev1.dispose();
    }
  }, 15_000);

  it("renders differentiated create-mode tool groups, unchecked recommended events, planGateEnabled toggle, and updated System Bot Chinese labels", async () => {
    Platform.OS = "ios";
    resetTeamCollabHostRegistry();
    const createBotCalls: Array<Record<string, unknown>> = [];
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        availableTeams: [],
        workspaces: {},
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
        summary: {
          memberCount: 0,
          ownedWorkspaceCount: 0,
          unclaimedWorkspaceCount: 0,
          missingIdentityWorkspaceCount: 0,
          flaggedDriftCount: 0,
          pendingTeamWorkspaceCount: 0,
          staleHandoffCount: 0,
        },
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listMcpRegistry: async () => ({ templates: [], configuredSecretKeys: [] }),
      createBot: async (input) => {
        createBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });

    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join(" ");
    const findBtn = (root: ReactTestInstance, label: string) =>
      root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes(label));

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
            initialTemplateId: "conductor",
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
      const json = JSON.stringify(renderer!.toJSON());
      expect(json).toContain("bots.toolGroupsLabel");
      expect(json).toContain("bots.recommendedEventsLabel");
      expect(json).toContain("bots.planGateLabel");

      // Submitting without checking any recommended events leaves eventSubscriptions omitted (unchecked by default)
      const createBtn = findBtn(renderer!.root, "bots.createAction");
      expect(createBtn).toBeDefined();
      await act(async () => {
        await createBtn!.props.onPress();
      });
      expect(createBotCalls[0]).toEqual(
        expect.objectContaining({
          templateId: "conductor",
          enabledBuiltinToolGroups: ["orchestration", "notify"],
          planGateEnabled: true,
        }),
      );
      expect(createBotCalls[0]?.eventSubscriptions).toBeUndefined();

      // Opting in to a recommended event preset submits that subscription
      const handoffPresetBtn = findBtn(renderer!.root, "handoff.created");
      expect(handoffPresetBtn).toBeDefined();
      await act(async () => {
        handoffPresetBtn!.props.onPress();
      });
      await act(async () => {
        await createBtn!.props.onPress();
      });
      expect(createBotCalls[1]?.eventSubscriptions).toEqual([
        expect.objectContaining({
          eventKind: "handoff.created",
          enabled: true,
        }),
      ]);

      // Chinese System Bot display strings updated while IDs/English defaults remain unchanged
      expect(SYSTEM_BOT_MEMBER_ID).toBe("system-bot");
      expect(SYSTEM_BOT_DEFAULT_NAME).toBe("System Bot");
      expect(zhCNMessages.settings.notifyIncludeBotLabel).toContain("自动化归属 (System Bot)");
      expect(zhCNMessages.popover.assignSystemBot).toContain("自动化归属 (System Bot)");
      expect(zhCNMessages.sidebarView.groupBot).toBe("自动化归属 (System Bot)");
      expect(zhCNMessages.sound.memberSystemBot).toBe("自动化归属 (System Bot)");
      expect(enMessages.sound.memberSystemBot).toBe("System Bot");
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("handles BotEditorModal catalog refresh errors and empty catalogs cleanly without resetting open form state on background host updates", async () => {
    Platform.OS = "ios";
    resetTeamCollabHostRegistry();
    let refreshAttempt = 0;

    const regM4 = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        availableTeams: [],
        workspaces: {},
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
        summary: {
          memberCount: 0,
          ownedWorkspaceCount: 0,
          unclaimedWorkspaceCount: 0,
          missingIdentityWorkspaceCount: 0,
          flaggedDriftCount: 0,
          pendingTeamWorkspaceCount: 0,
          staleHandoffCount: 0,
        },
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listMcpRegistry: async () => ({ templates: [], configuredSecretKeys: [] }),
      createBot: async () => ({ ok: true, summary: SAMPLE_BOT_SUMMARY }),
      listProviders: async () => [
        {
          provider: "antigravity",
          label: "Antigravity",
          available: true,
          models: ["gemini-4-neon"],
          modelOptions: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }],
        },
      ],
      refreshProviders: async () => {
        refreshAttempt += 1;
        if (refreshAttempt === 1) {
          throw new Error("Daemon timeout");
        }
        if (refreshAttempt === 2) {
          return [];
        }
        return [
          {
            provider: "antigravity",
            label: "Antigravity",
            available: true,
            models: ["gemini-4-neon"],
            modelOptions: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true }],
          },
          {
            provider: "opencode",
            label: "OpenCode",
            available: true,
            models: ["opencode/deepseek-v4.1-flash-free"],
            modelOptions: [
              { id: "opencode/deepseek-v4.1-flash-free", label: "DeepSeek V4.1 Flash" },
            ],
          },
        ];
      },
    });

    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join(" ");
    const findBtn = (root: ReactTestInstance, label: string) =>
      root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes(label));

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    const extraRegistrations: Array<{ dispose(): void }> = [];
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
            initialTemplateId: "conductor",
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      // Switch to custom mode and pick Antigravity + custom bot name
      await act(async () => {
        findBtn(renderer!.root, "bots.modelModeCustom")!.props.onPress();
      });
      const nameInput = renderer!.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
      )[0];
      expect(nameInput).toBeDefined();
      await act(async () => {
        nameInput!.props.onChangeText("Custom Bot Unwiped");
      });
      expect(collectLocalText(renderer!.root)).toContain("Gemini 4 Neon");

      // Background host list change while modal is open must NOT wipe modelMode or typed name
      await act(async () => {
        extraRegistrations.push(
          registerTeamCollabHost({
            hostId: "ez-dev2",
            assignWorkspace: async (workspaceId) => ({
              workspaceId,
              owner: null,
              gitConfigured: false,
              isWorktree: false,
            }),
            fetchSnapshot: async () => {
              throw new Error("unused");
            },
            openUsageScreen: () => {},
            openSettingsScreen: () => {},
          }),
        );
      });
      const postHostUpdateText = collectLocalText(renderer!.root);
      expect(postHostUpdateText).toContain("Gemini 4 Neon");
      expect(
        renderer!.root.findAll(
          (n) =>
            String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
        )[0]?.props.value,
      ).toBe("Custom Bot Unwiped");

      // Refresh attempt 1 (rejects): exits Refreshing state, surfaces error banner, preserves Antigravity
      await act(async () => {
        await findBtn(renderer!.root, "bots.modelRefreshCatalog")!.props.onPress();
      });
      let refreshedText = collectLocalText(renderer!.root);
      expect(refreshedText).toContain("bots.modelRefreshCatalog");
      expect(refreshedText).not.toContain("bots.modelRefreshingCatalog");
      expect(refreshedText).toContain("bots.modelCatalogRefreshFailed");
      expect(refreshedText).toContain("Antigravity");

      // Refresh attempt 2 (returns []): surfaces modelCatalogEmpty while preserving existing catalog
      await act(async () => {
        await findBtn(renderer!.root, "bots.modelRefreshCatalog")!.props.onPress();
      });
      refreshedText = collectLocalText(renderer!.root);
      expect(refreshedText).toContain("bots.modelCatalogEmpty");
      expect(refreshedText).toContain("Antigravity");

      // Refresh attempt 3 (returns non-empty catalog): clears error banner and adds OpenCode
      await act(async () => {
        await findBtn(renderer!.root, "bots.modelRefreshCatalog")!.props.onPress();
      });
      refreshedText = collectLocalText(renderer!.root);
      expect(refreshedText).not.toContain("bots.modelCatalogEmpty");
      expect(refreshedText).not.toContain("bots.modelCatalogRefreshFailed");
      expect(refreshedText).toContain("OpenCode");
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      for (const extra of extraRegistrations) {
        extra.dispose();
      }
      regM4.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("expands AGENTS.md editor section in create mode and sends fieldKind bot_agents to optimizeText", async () => {
    Platform.OS = "ios";
    resetTeamCollabHostRegistry();
    const optimizeCalls: Array<Record<string, unknown>> = [];
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listProviders: async () => [],
      createBot: async () => ({ ok: true, summary: SAMPLE_BOT_SUMMARY }),
      optimizeText: async (input) => {
        optimizeCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          optimizedText: "# Optimized AGENTS\n- Always run check:agent",
          summary: "Added verification gate",
          providerUsed: "claude",
          error: null,
        };
      },
    });

    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join(" ");
    const findAllBtns = (root: ReactTestInstance, label: string) =>
      root
        .findAll((n) => n.type === Pressable && typeof n.props?.onPress === "function")
        .filter((n) => collectLocalText(n).includes(label));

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
            initialTemplateId: "conductor",
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      // Initially AGENTS.md section is collapsed
      expect(collectLocalText(renderer!.root)).toContain("bots.editorAgentsSectionToggle");
      expect(
        renderer!.root.findAll(
          (n) => String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.agentsLabel",
        ),
      ).toHaveLength(0);

      // Expand AGENTS.md section
      const toggleBtn = findAllBtns(renderer!.root, "bots.editorAgentsSectionToggle")[0];
      expect(toggleBtn).toBeDefined();
      await act(async () => {
        toggleBtn!.props.onPress();
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
      expect(
        renderer!.root.findAll(
          (n) => String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.agentsLabel",
        ),
      ).toHaveLength(1);

      // Expand the newly visible AGENTS AgentTextAssist and trigger AI optimize
      const optimizeBtns = findAllBtns(renderer!.root, "bots.aiOptimizeAction");
      expect(optimizeBtns.length).toBeGreaterThanOrEqual(2);
      await act(async () => {
        optimizeBtns[optimizeBtns.length - 1]!.props.onPress();
      });
      const runBtns = findAllBtns(renderer!.root, "bots.aiOptimizeRun");
      expect(runBtns.length).toBeGreaterThan(0);
      await act(async () => {
        await runBtns[runBtns.length - 1]!.props.onPress();
      });

      expect(optimizeCalls[optimizeCalls.length - 1]).toEqual(
        expect.objectContaining({
          fieldKind: "bot_agents",
        }),
      );
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("submits hidden=true from BotEditorModal and disables hidden toggle for primary personal bots", async () => {
    setPlatformOs("web");
    resetSidebarPreferencesForTests();
    const createCalls: Array<Record<string, unknown>> = [];
    const updateCalls: Array<Record<string, unknown>> = [];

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
      listProviders: async () => [],
      listMcpRegistry: async () => ({ templates: [], configuredSecretKeys: [] }),
      listBots: async () => ({ hostId: "m4", bots: [] }),
      createBot: async (input) => {
        createCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          summary: {
            ...SAMPLE_BOT_SUMMARY,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              id: "created-bg",
              name: input.name,
              hidden: Boolean(input.hidden),
            },
          },
        };
      },
      updateBot: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          summary: {
            ...SAMPLE_BOT_SUMMARY,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              hidden: Boolean(input.hidden),
            },
          },
        };
      },
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      // 1. Create flow: turn on hidden mode and submit
      await act(async () => {
        renderer = TestRenderer.create(
          <BotEditorModal
            open
            onOpenChange={() => {}}
            theme={TEST_THEME}
            actorMemberId="jerry"
            defaultHostId="m4"
            initialTemplateId="ops"
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });

      const hiddenOnBtn = renderer!.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-editor-hidden-on",
      )[0]!;
      await act(async () => {
        hiddenOnBtn.props.onPress();
      });

      const createBtn = renderer!.root.findAll(
        (n) =>
          n.type === Pressable && collectTextContent(n).join(" ").includes("bots.createAction"),
      )[0]!;
      await act(async () => {
        await createBtn.props.onPress();
      });
      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]?.hidden).toBe(true);

      // 2. Enabling primary personal bot hides Background mode and resets hidden to false
      const primaryOnBtn = renderer!.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-editor-primary-on",
      )[0]!;
      await act(async () => {
        primaryOnBtn.props.onPress();
      });
      expect(
        renderer!.root.findAll(
          (n) => n.type === Pressable && n.props?.testID === "bot-editor-hidden-on",
        ),
      ).toHaveLength(0);
      expect(JSON.stringify(renderer!.toJSON())).toContain("bots.primaryCannotHideHint");

      await act(async () => {
        await createBtn.props.onPress();
      });
      expect(createCalls).toHaveLength(2);
      expect(createCalls[1]?.isPrimaryPersonalBot).toBe(true);
      expect(createCalls[1]?.hidden).toBe(false);

      // 3. Edit mode on existing primary bot hides Background mode and submits hidden=false
      await act(async () => renderer!.unmount());
      renderer = null;
      const primarySummary: BotRuntimeSummary = {
        ...SAMPLE_BOT_SUMMARY,
        bot: {
          ...SAMPLE_BOT_SUMMARY.bot,
          id: "primary-bot",
          scope: "personal",
          isPrimaryPersonalBot: true,
          hidden: false,
        },
      };
      await act(async () => {
        renderer = TestRenderer.create(
          <BotGeneralSettingsPanel
            theme={TEST_THEME}
            actorMemberId="jerry"
            summary={primarySummary}
            canEdit
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(
        renderer!.root.findAll(
          (n) => n.type === Pressable && n.props?.testID === "bot-editor-hidden-on",
        ),
      ).toHaveLength(0);
      expect(JSON.stringify(renderer!.toJSON())).toContain("bots.primaryCannotHideHint");

      const saveBtn = renderer!.root.findAll(
        (n) => n.type === Pressable && collectTextContent(n).join(" ").includes("bots.saveAction"),
      )[0]!;
      await act(async () => {
        await saveBtn.props.onPress();
      });
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]?.hidden).toBe(false);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("generates SOUL and AGENTS drafts concurrently from one-line input in create mode, handles partial failure, and hides in edit mode", async () => {
    setPlatformOs("ios");
    toastMocks.error.mockClear();
    const optimizeCalls: Array<Record<string, unknown>> = [];
    const createCalls: Array<Record<string, unknown>> = [];
    let shouldFailAgents = false;
    let deferredResolve:
      | ((val: {
          ok: boolean;
          optimizedText: string;
          summary: string;
          providerUsed: string;
          error: string | null;
        }) => void)
      | null = null;
    let deferNext = false;

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listProviders: async () => [],
      createBot: async (input) => {
        createCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      optimizeText: async (input) => {
        optimizeCalls.push(input as unknown as Record<string, unknown>);
        if (deferNext) {
          return await new Promise((resolve) => {
            deferredResolve = resolve;
          });
        }
        if (input.fieldKind === "bot_soul") {
          return {
            ok: true,
            optimizedText: "# SOUL Draft\nReview TypeScript PRs concisely.",
            summary: "Drafted SOUL",
            providerUsed: "claude",
            error: null,
          };
        }
        if (shouldFailAgents) {
          return {
            ok: false,
            optimizedText: "",
            summary: "",
            providerUsed: "claude",
            error: "provider timeout",
          };
        }
        return {
          ok: true,
          optimizedText: "# AGENTS Draft\n1. Check concurrency races.\n2. Run typecheck.",
          summary: "Drafted AGENTS",
          providerUsed: "claude",
          error: null,
        };
      },
    });

    const getByTestId = (root: ReactTestInstance, testID: string) =>
      root.findAll((n) => n.props?.testID === testID && n.parent?.props?.testID !== testID);
    const getInputByPlaceholder = (root: ReactTestInstance, placeholder: string) =>
      root.findAll(
        (n) => String(n.type) === "MockTextInput" && n.props?.placeholder === placeholder,
      )[0];

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      // 1. Happy path: concurrent optimizeText calls write both Markdowns, show AI Draft badges, expand AGENTS, and never auto-create
      await act(async () => {
        renderer = TestRenderer.create(
          <BotEditorModal
            open
            onOpenChange={() => {}}
            theme={TEST_THEME}
            actorMemberId="jerry"
            defaultHostId="m4"
            initialTemplateId="conductor"
          />,
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      const oneLineInput = getByTestId(renderer!.root, "bot-editor-one-line-input")[0]!;
      const generateBtn = getByTestId(renderer!.root, "bot-editor-one-line-generate")[0]!;
      expect(generateBtn.props.disabled).toBe(true);

      const instruction = "Review TypeScript PRs for race conditions and security bugs";
      await act(async () => {
        oneLineInput.props.onChangeText(instruction);
      });
      await act(async () => {
        await getByTestId(renderer!.root, "bot-editor-one-line-generate")[0]!.props.onPress();
      });

      expect(optimizeCalls).toHaveLength(2);
      expect(optimizeCalls[0]).toEqual(
        expect.objectContaining({
          fieldKind: "bot_soul",
          currentText: "",
          instruction,
          actorMemberId: "jerry",
          contextHints: expect.objectContaining({
            templateId: "conductor",
            scope: "personal",
          }),
        }),
      );
      expect(optimizeCalls[1]).toEqual(
        expect.objectContaining({
          fieldKind: "bot_agents",
          currentText: "",
          instruction,
          actorMemberId: "jerry",
          contextHints: expect.objectContaining({
            templateId: "conductor",
            scope: "personal",
          }),
        }),
      );
      expect(getInputByPlaceholder(renderer!.root, "bots.soulLabel")?.props.value).toBe(
        "# SOUL Draft\nReview TypeScript PRs concisely.",
      );
      expect(getInputByPlaceholder(renderer!.root, "bots.agentsLabel")?.props.value).toBe(
        "# AGENTS Draft\n1. Check concurrency races.\n2. Run typecheck.",
      );
      expect(getByTestId(renderer!.root, "bot-editor-soul-ai-draft-badge")).toHaveLength(1);
      expect(getByTestId(renderer!.root, "bot-editor-agents-ai-draft-badge")).toHaveLength(1);
      expect(collectTextContent(renderer!.root).join(" ")).toContain("bots.oneLineAiDraftBadge");
      expect(collectTextContent(renderer!.root).join(" ")).toContain("bots.aiOptimizeAction");
      expect(createCalls).toHaveLength(0);
      expect(toastMocks.error).not.toHaveBeenCalled();
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      // 2. Partial failure: SOUL updates with badge, AGENTS preserves existing draft without badge, toast reports failure
      await act(async () => renderer!.unmount());
      renderer = null;
      optimizeCalls.length = 0;
      shouldFailAgents = true;
      toastMocks.error.mockClear();

      await act(async () => {
        renderer = TestRenderer.create(
          <BotEditorModal
            open
            onOpenChange={() => {}}
            theme={TEST_THEME}
            actorMemberId="jerry"
            defaultHostId="m4"
            initialTemplateId="ops"
          />,
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        getByTestId(renderer!.root, "bot-editor-one-line-input")[0]!.props.onChangeText(
          "Ops incident responder",
        );
      });
      await act(async () => {
        await getByTestId(renderer!.root, "bot-editor-one-line-generate")[0]!.props.onPress();
      });

      expect(optimizeCalls).toHaveLength(2);
      expect(getInputByPlaceholder(renderer!.root, "bots.soulLabel")?.props.value).toBe(
        "# SOUL Draft\nReview TypeScript PRs concisely.",
      );
      expect(getByTestId(renderer!.root, "bot-editor-soul-ai-draft-badge")).toHaveLength(1);
      expect(getByTestId(renderer!.root, "bot-editor-agents-ai-draft-badge")).toHaveLength(0);
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(String(toastMocks.error.mock.calls[0]?.[0])).toContain(
        "bots.oneLineCreateAgentsFailed",
      );

      // 3. Stale response guard: closing modal before pending optimize resolves ignores late update & toast
      deferNext = true;
      toastMocks.error.mockClear();
      await act(async () => {
        getByTestId(renderer!.root, "bot-editor-one-line-input")[0]!.props.onChangeText(
          "Stale request",
        );
      });
      let pendingGen!: Promise<void>;
      await act(async () => {
        pendingGen = getByTestId(
          renderer!.root,
          "bot-editor-one-line-generate",
        )[0]!.props.onPress();
      });
      await act(async () => {
        renderer!.update(
          <BotEditorModal
            open={false}
            onOpenChange={() => {}}
            theme={TEST_THEME}
            actorMemberId="jerry"
            defaultHostId="m4"
            initialTemplateId="ops"
          />,
        );
      });
      await act(async () => {
        deferredResolve?.({
          ok: false,
          optimizedText: "",
          summary: "",
          providerUsed: "claude",
          error: "late failure",
        });
        await pendingGen;
      });
      expect(toastMocks.error).not.toHaveBeenCalled();

      // 4. General Settings edit panel does not render create-only one-line create input
      await act(async () => renderer!.unmount());
      renderer = null;
      await act(async () => {
        renderer = TestRenderer.create(
          <BotGeneralSettingsPanel
            theme={TEST_THEME}
            actorMemberId="jerry"
            summary={SAMPLE_BOT_SUMMARY}
            canEdit
          />,
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(getByTestId(renderer!.root, "bot-editor-one-line-input")).toHaveLength(0);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("ignores stale one-line generation results after switching starter preset and resets spinner state", async () => {
    setPlatformOs("ios");
    toastMocks.error.mockClear();
    const deferredResolvers: Array<{
      fieldKind: string;
      resolve: (val: {
        ok: boolean;
        optimizedText: string;
        summary: string;
        providerUsed: string;
        error: string | null;
      }) => void;
    }> = [];

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listProviders: async () => [],
      createBot: async () => ({ ok: true, summary: SAMPLE_BOT_SUMMARY }),
      optimizeText: async (input) =>
        await new Promise((resolve) => {
          deferredResolvers.push({ fieldKind: input.fieldKind, resolve });
        }),
    });

    const getByTestId = (root: ReactTestInstance, testID: string) =>
      root.findAll((n) => n.props?.testID === testID && n.parent?.props?.testID !== testID);
    const getInputByPlaceholder = (root: ReactTestInstance, placeholder: string) =>
      root.findAll(
        (n) => String(n.type) === "MockTextInput" && n.props?.placeholder === placeholder,
      )[0];

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotEditorModal
            open
            onOpenChange={() => {}}
            theme={TEST_THEME}
            actorMemberId="jerry"
            defaultHostId="m4"
            initialTemplateId="conductor"
          />,
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      // Enter one-line prompt and start generation (leave both optimizeText promises pending)
      await act(async () => {
        getByTestId(renderer!.root, "bot-editor-one-line-input")[0]!.props.onChangeText(
          "Conductor assistant for release triage",
        );
      });
      let pendingGen!: Promise<void>;
      await act(async () => {
        pendingGen = getByTestId(
          renderer!.root,
          "bot-editor-one-line-generate",
        )[0]!.props.onPress();
      });

      expect(deferredResolvers).toHaveLength(2);
      const busyBtn = getByTestId(renderer!.root, "bot-editor-one-line-generate")[0]!;
      expect(busyBtn.props.disabled).toBe(true);
      expect(collectTextContent(busyBtn).join(" ")).toContain("bots.oneLineCreateRunning");

      // Switch starter preset while generation is still in flight
      const opsPresetBtn = getByTestId(renderer!.root, "bot-editor-starter-ops")[0]!;
      await act(async () => {
        opsPresetBtn.props.onPress();
      });

      const resetBtn = getByTestId(renderer!.root, "bot-editor-one-line-generate")[0]!;
      expect(resetBtn.props.disabled).toBe(false);
      expect(collectTextContent(resetBtn).join(" ")).toContain("bots.oneLineCreateAction");
      expect(collectTextContent(resetBtn).join(" ")).not.toContain("bots.oneLineCreateRunning");

      // Resolve both stale requests (one ok, one error) after preset switch
      await act(async () => {
        for (const entry of deferredResolvers) {
          if (entry.fieldKind === "bot_soul") {
            entry.resolve({
              ok: true,
              optimizedText: "# Stale Soul\nShould never overwrite ops preset.",
              summary: "Stale soul",
              providerUsed: "claude",
              error: null,
            });
          } else {
            entry.resolve({
              ok: false,
              optimizedText: "",
              summary: "",
              providerUsed: "claude",
              error: "late timeout",
            });
          }
        }
        await pendingGen;
      });

      const opsPreset = getBotCreateStarterPreset("ops")!;
      expect(getInputByPlaceholder(renderer!.root, "bots.soulLabel")?.props.value).toBe(
        opsPreset.defaultSoulMarkdown,
      );

      // Expand AGENTS.md editor to confirm default ops preset content was preserved
      const toggleAgentsBtn = renderer!.root.findAll(
        (n) =>
          n.type === Pressable &&
          collectTextContent(n).join(" ").includes("bots.editorAgentsSectionToggle"),
      )[0]!;
      await act(async () => {
        toggleAgentsBtn.props.onPress();
      });
      expect(getInputByPlaceholder(renderer!.root, "bots.agentsLabel")?.props.value).toBe(
        opsPreset.defaultAgentsMarkdown,
      );

      expect(getByTestId(renderer!.root, "bot-editor-soul-ai-draft-badge")).toHaveLength(0);
      expect(getByTestId(renderer!.root, "bot-editor-agents-ai-draft-badge")).toHaveLength(0);
      expect(toastMocks.error).not.toHaveBeenCalled();

      const finalBtn = getByTestId(renderer!.root, "bot-editor-one-line-generate")[0]!;
      expect(finalBtn.props.disabled).toBe(false);
      expect(collectTextContent(finalBtn).join(" ")).toContain("bots.oneLineCreateAction");
      expect(collectTextContent(finalBtn).join(" ")).not.toContain("bots.oneLineCreateRunning");
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("renders periodic-learning opt-in checkbox unchecked by default in create mode, submits flag when checked, and hides it in edit mode", async () => {
    setPlatformOs("ios");
    const createCalls: Array<Record<string, unknown>> = [];

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listProviders: async () => [],
      createBot: async (input) => {
        createCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });

    const getByTestId = (root: ReactTestInstance, testID: string) =>
      root.findAll((n) => n.props?.testID === testID && n.parent?.props?.testID !== testID);
    const findCreateBtn = (root: ReactTestInstance) =>
      root.findAll(
        (n) =>
          n.type === Pressable && collectTextContent(n).join(" ").includes("bots.createAction"),
      )[0];

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotEditorModal
            open
            onOpenChange={() => {}}
            theme={TEST_THEME}
            actorMemberId="jerry"
            defaultHostId="m4"
            initialTemplateId="custom"
          />,
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      const nameInput = renderer!.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.namePlaceholder",
      )[0];
      expect(nameInput).toBeDefined();
      await act(async () => {
        nameInput!.props.onChangeText("Learning Toggle Bot");
      });

      const checkbox = getByTestId(renderer!.root, "bot-editor-periodic-learning-toggle")[0];
      expect(checkbox).toBeDefined();
      expect(checkbox!.props.accessibilityState).toEqual({ checked: false });
      expect(collectTextContent(checkbox!).join(" ")).toContain(
        "bots.enablePeriodicLearningCheckbox",
      );
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      await act(async () => {
        await findCreateBtn(renderer!.root)!.props.onPress();
      });
      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]!.enablePeriodicLearning).toBeUndefined();

      await act(async () => {
        checkbox!.props.onPress();
      });
      const checkedBox = getByTestId(renderer!.root, "bot-editor-periodic-learning-toggle")[0]!;
      expect(checkedBox.props.accessibilityState).toEqual({ checked: true });

      await act(async () => {
        await findCreateBtn(renderer!.root)!.props.onPress();
      });
      expect(createCalls).toHaveLength(2);
      expect(createCalls[1]!.enablePeriodicLearning).toBe(true);

      await act(async () => renderer!.unmount());
      renderer = null;

      await act(async () => {
        renderer = TestRenderer.create(
          <BotGeneralSettingsPanel
            theme={TEST_THEME}
            actorMemberId="jerry"
            summary={SAMPLE_BOT_SUMMARY}
            canEdit
          />,
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(getByTestId(renderer!.root, "bot-editor-periodic-learning-toggle")).toHaveLength(0);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("aligns delegate multi-select chips horizontally and restricts outlineStyle:none to web", async () => {
    const delegatePeer: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: { ...SAMPLE_BOT_SUMMARY.bot, id: "peer-qa-bot", name: "QA Peer", scope: "team" },
    };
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
      listBots: async () => ({ hostId: "m4", bots: [SAMPLE_BOT_SUMMARY, delegatePeer] }),
      listProviders: async () => [],
      updateBot: async () => ({ ok: true, summary: SAMPLE_BOT_SUMMARY }),
    });

    const getByTestId = (root: ReactTestInstance, id: string) =>
      root.findAll((n) => n.type === Pressable && n.props?.testID === id);

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      setPlatformOs("web");
      await act(async () => {
        renderer = TestRenderer.create(
          <BotGeneralSettingsPanel
            theme={TEST_THEME}
            actorMemberId="jerry"
            summary={SAMPLE_BOT_SUMMARY}
            canEdit
          />,
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      const webChip = getByTestId(renderer!.root, "bot-editor-delegate-peer-qa-bot")[0]!;
      const webStyle = StyleSheet.flatten(webChip.props.style) as Record<string, unknown>;
      expect(webStyle).toMatchObject({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        outlineStyle: "none",
      });
      await act(async () => renderer!.unmount());
      renderer = null;

      setPlatformOs("ios");
      await act(async () => {
        renderer = TestRenderer.create(
          <BotGeneralSettingsPanel
            theme={TEST_THEME}
            actorMemberId="jerry"
            summary={SAMPLE_BOT_SUMMARY}
            canEdit
          />,
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      const iosChip = getByTestId(renderer!.root, "bot-editor-delegate-peer-qa-bot")[0]!;
      const iosStyle = StyleSheet.flatten(iosChip.props.style) as Record<string, unknown>;
      expect(iosStyle).toMatchObject({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
      });
      expect(iosStyle.outlineStyle).toBeUndefined();
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("renders visible field labels, sticky footer, equal color swatch dots, section labels, collaborator plan gate hint, allowlist mode toggle, and frameless unavailable providers link", async () => {
    setPlatformOs("ios");
    const peerBot: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: { ...SAMPLE_BOT_SUMMARY.bot, id: "peer-1", name: "Peer One", scope: "team" },
    };
    const reg = registerTeamCollabHost({
      hostId: "m4",
      latestSnapshot: {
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
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 30,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      },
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
      listBots: async () => ({ hostId: "m4", bots: [peerBot] }),
      listProviders: async () => [
        { provider: "claude", available: true, models: ["sonnet"] },
        { provider: "ollama", available: false, models: [] },
      ],
      createBot: async () => ({ ok: true, summary: SAMPLE_BOT_SUMMARY }),
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotEditorModal
            open
            onOpenChange={() => {}}
            theme={TEST_THEME}
            actorMemberId="jerry"
            defaultHostId="m4"
            initialTemplateId="custom"
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });

      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      // Sticky footer with scrollable={false} Modal.Content + inner ScrollView
      expect(renderer!.root.findAll((n) => n.props?.scrollable === false).length).toBeGreaterThan(
        0,
      );
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-scroll-body").length,
      ).toBeGreaterThan(0);
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-sticky-footer").length,
      ).toBeGreaterThan(0);

      // Visible labels & accessibilityLabel on name and short-name inputs
      const allText = collectTextContent(renderer!.root).join(" ");
      expect(allText).toContain("bots.nameLabel");
      expect(allText).toContain("bots.shortNameLabel");
      const nameInput = renderer!.root.findAll(
        (n) => n.props?.testID === "bot-editor-name-input",
      )[0]!;
      const shortNameInput = renderer!.root.findAll(
        (n) => n.props?.testID === "bot-editor-short-name-input",
      )[0]!;
      expect(nameInput.props.accessibilityLabel).toBe("bots.nameLabel");
      expect(shortNameInput.props.accessibilityLabel).toBe("bots.shortNameLabel");

      // Subheadings for scope & host selector (and team when scope=team)
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-scope-label").length,
      ).toBeGreaterThan(0);
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-host-label").length,
      ).toBeGreaterThan(0);

      // All 10 color swatch inner dots share identical 20x20 dimensions; selected ring uses foreground border
      const dots = renderer!.root.findAll(
        (n) =>
          typeof n.props?.testID === "string" &&
          n.props.testID.startsWith("bot-editor-color-dot-") &&
          n.parent?.props?.testID !== n.props.testID,
      );
      expect(dots).toHaveLength(10);
      for (const dot of dots) {
        const flat = StyleSheet.flatten(dot.props.style) as { width?: number; height?: number };
        expect(flat.width).toBe(20);
        expect(flat.height).toBe(20);
      }
      const selectedRing = renderer!.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-editor-color-indigo",
      )[0]!;
      expect(
        (StyleSheet.flatten(selectedRing.props.style) as { borderColor?: string }).borderColor,
      ).toBe(TEST_THEME.colors.foreground);

      // Primary personal bot appears ABOVE Background mode
      const jsonStr = JSON.stringify(renderer!.toJSON());
      expect(jsonStr.indexOf("bot-editor-primary-section")).toBeLessThan(
        jsonStr.indexOf("bot-editor-hidden-section"),
      );

      // Collaborator plan gate downgrade hint shows, hidden when switched to approver
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-plan-gate-collaborator-hint")
          .length,
      ).toBeGreaterThan(0);
      const approverBtn = renderer!.root.findAll(
        (n) =>
          n.type === Pressable && collectTextContent(n).join(" ").includes("bots.roleApprover"),
      )[0]!;
      await act(async () => {
        approverBtn.props.onPress();
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-plan-gate-collaborator-hint"),
      ).toHaveLength(0);

      // Primary personal bot exposes explicit All vs Specific allowlist toggle
      const primaryOn = renderer!.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-editor-primary-on",
      )[0]!;
      await act(async () => {
        primaryOn.props.onPress();
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-delegate-mode-all").length,
      ).toBeGreaterThan(0);
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-delegate-peer-1"),
      ).toHaveLength(0);
      const specificBtn = renderer!.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-editor-delegate-mode-specific",
      )[0]!;
      await act(async () => {
        specificBtn.props.onPress();
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-delegate-peer-1").length,
      ).toBeGreaterThan(0);
      const allBtn = renderer!.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-editor-delegate-mode-all",
      )[0]!;
      await act(async () => {
        allBtn.props.onPress();
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-delegate-peer-1"),
      ).toHaveLength(0);

      // Switch to team scope to verify shared team subheading
      const teamScopeBtn = renderer!.root.findAll(
        (n) => n.type === Pressable && collectTextContent(n).join(" ").includes("bots.scopeTeam"),
      )[0]!;
      await act(async () => {
        teamScopeBtn.props.onPress();
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-editor-team-label").length,
      ).toBeGreaterThan(0);

      // Unavailable providers toggle is a frameless text link
      const customModeBtn = renderer!.root.findAll(
        (n) =>
          n.type === Pressable && collectTextContent(n).join(" ").includes("bots.modelModeCustom"),
      )[0]!;
      await act(async () => {
        customModeBtn.props.onPress();
      });
      const unavailToggle = renderer!.root.findAll(
        (n) =>
          n.type === Pressable && n.props?.testID === "bot-editor-unavailable-providers-toggle",
      )[0]!;
      const unavailStyle = StyleSheet.flatten(unavailToggle.props.style) as {
        borderWidth?: number;
        backgroundColor?: string;
      };
      expect(unavailStyle.borderWidth).toBe(0);
      expect(unavailStyle.backgroundColor).toBe("transparent");
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });
});
