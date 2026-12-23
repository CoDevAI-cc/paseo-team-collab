import React, { act } from "react";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer from "react-test-renderer";
import { Pressable, StyleSheet } from "react-native";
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
import { BotWorkbenchScreen } from "../client/bot-workbench-screen.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { resetSidebarPreferencesForTests, updateSidebarPreferences } from "../client/web.js";
import {
  BOT_SETTINGS_SECTIONS,
  normalizeBotInspectorTab,
  resolveBotWorkbenchRoute,
  type BotRuntimeSummary,
} from "../shared/contracts.js";
import { makeBotBrainOutput, makeEvolutionProposal } from "./helpers/bot-fixtures.js";
import {
  capturePlatformAndWindow,
  collectTextContent,
  findAllByTestIdUnique,
  findByTestIdUnique,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  setPlatformOs,
  TEST_BOT_THEME,
} from "./helpers/rnw-test-utils.js";

async function flushUi(ms = 25) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe("Unified 6-section Bot Settings & slimmed Tasks drawer", () => {
  const origEnv = capturePlatformAndWindow();

  afterEach(() => {
    restorePlatformAndWindow(origEnv);
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    previewHost.resetPreviewHostState();
    vi.clearAllMocks();
  });

  it("maps canonical sections and legacy deep-link aliases cleanly", () => {
    expect(BOT_SETTINGS_SECTIONS).toEqual([
      "general",
      "setup",
      "knowledge",
      "memory",
      "capabilities",
      "runtime",
    ]);

    const cases: Array<[string, ReturnType<typeof resolveBotWorkbenchRoute>]> = [
      ["tasks", { kind: "tasks" }],
      ["TASKS", { kind: "tasks" }],
      ["general", { kind: "settings", section: "general" }],
      ["edit", { kind: "settings", section: "general" }],
      ["settings", { kind: "settings", section: "general" }],
      ["setup", { kind: "settings", section: "setup" }],
      ["soul", { kind: "settings", section: "setup" }],
      ["agents", { kind: "settings", section: "setup" }],
      ["profile", { kind: "settings", section: "setup" }],
      ["blueprint", { kind: "settings", section: "setup" }],
      ["evolution", { kind: "settings", section: "setup" }],
      ["proposals", { kind: "settings", section: "setup" }],
      ["knowledge", { kind: "settings", section: "knowledge" }],
      ["memory", { kind: "settings", section: "memory" }],
      ["capabilities", { kind: "settings", section: "capabilities" }],
      ["mcp", { kind: "settings", section: "capabilities" }],
      ["skills", { kind: "settings", section: "capabilities" }],
      ["runtime", { kind: "settings", section: "runtime" }],
      ["triggers", { kind: "settings", section: "runtime" }],
      ["nonexistent-tab", null],
    ];

    cases.forEach(([input, expected]) => {
      expect(resolveBotWorkbenchRoute(input)).toEqual(expected);
      let expectedNormalized: string | null = null;
      if (expected?.kind === "tasks") {
        expectedNormalized = "tasks";
      } else if (expected?.kind === "settings") {
        expectedNormalized = expected.section;
      }
      expect(normalizeBotInspectorTab(input)).toBe(expectedNormalized);
    });
  });

  it("BotGeneralSettingsPanel omits Memory/MCP, preserves draft across refreshes, resets on bot switch, and locks read-only viewers", async () => {
    const updateCalls: Array<Record<string, unknown>> = [];
    const listMcpCalls = vi.fn(async () => ({ templates: [], configuredSecretKeys: [] }));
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
      listBots: async () => ({ hostId: "m4", bots: [SAMPLE_BOT_SUMMARY] }),
      listProviders: async () => [],
      listMcpRegistry: listMcpCalls,
      updateBot: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });

    const botA: BotRuntimeSummary = {
      ...structuredClone(SAMPLE_BOT_SUMMARY),
      bot: {
        ...structuredClone(SAMPLE_BOT_SUMMARY.bot),
        id: "bot-a",
        name: "Alpha Bot",
        shortName: "Alpha",
      },
    };
    const botB: BotRuntimeSummary = {
      ...structuredClone(SAMPLE_BOT_SUMMARY),
      bot: {
        ...structuredClone(SAMPLE_BOT_SUMMARY.bot),
        id: "bot-b",
        name: "Beta Bot",
        shortName: "Beta",
      },
    };

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botA}
          canEdit
        />,
      );
    });
    await flushUi();

    expect(listMcpCalls).not.toHaveBeenCalled();
    const panelText = collectTextContent(tree.root).join(" ");
    expect(panelText).not.toContain("bots.memorySection");
    expect(panelText).not.toContain("bots.memoryModeLocal");
    expect(panelText).not.toContain("bots.mcpRoleMemory");

    // Edit draft survives background summary update with same bot id
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-editor-name-input").props.onChangeText("Alpha Edited");
      findByTestIdUnique(tree.root, "bot-editor-short-name-input").props.onChangeText("");
    });
    await act(async () => {
      tree.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={{ ...botA, bot: { ...botA.bot, name: "Alpha Refreshed" } }}
          canEdit
        />,
      );
    });
    expect(findByTestIdUnique(tree.root, "bot-editor-name-input").props.value).toBe("Alpha Edited");

    // Saving transmits explicit null for cleared shortName and omits memoryPolicy & mcpBindings
    await act(async () => {
      await findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.onPress();
    });
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toMatchObject({
      botId: "bot-a",
      name: "Alpha Edited",
      shortName: null,
    });
    expect(updateCalls[0]).not.toHaveProperty("memoryPolicy");
    expect(updateCalls[0]).not.toHaveProperty("mcpBindings");

    // Switching bot resets draft
    await act(async () => {
      tree.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botB}
          canEdit
        />,
      );
    });
    expect(findByTestIdUnique(tree.root, "bot-editor-name-input").props.value).toBe("Beta Bot");

    // Read-only mode hides save footer, renders notice, disables input
    await act(async () => {
      tree.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botB}
          canEdit={false}
        />,
      );
    });
    expect(findAllByTestIdUnique(tree.root, "bot-general-settings-readonly-notice")).toHaveLength(
      1,
    );
    expect(findAllByTestIdUnique(tree.root, "bot-general-settings-save-btn")).toHaveLength(0);
    expect(findByTestIdUnique(tree.root, "bot-editor-name-input").props.editable).toBe(false);

    await act(async () => tree.unmount());
    reg.dispose();
  });

  it("keeps BotEditorModal strictly scoped to creating new bots", async () => {
    const createCalls: Array<Record<string, unknown>> = [];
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
      createBot: async (input) => {
        createCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotEditorModal
          open
          onOpenChange={() => {}}
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          defaultHostId="m4"
        />,
      );
    });
    await flushUi();

    expect(findAllByTestIdUnique(tree.root, "bot-editor-starter-presets")).toHaveLength(1);
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-editor-name-input").props.onChangeText("Fresh Bot");
    });
    const createBtn = tree.root
      .findAll((n) => n.props?.accessibilityRole === "button")
      .find((n) => collectTextContent(n).join(" ").includes("bots.createAction"));
    expect(createBtn).toBeDefined();
    await act(async () => {
      await createBtn!.props.onPress();
    });
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.name).toBe("Fresh Bot");

    await act(async () => tree.unmount());
    reg.dispose();
  });

  it("renders desktop in-page 6-section settings, deduplicated topbar/menu, slimmed Tasks drawer, and BotDock edit routing", async () => {
    setPlatformOs("web");
    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });

    const workbenchOpens: Array<Record<string, unknown>> = [];
    const proposal = makeEvolutionProposal({
      proposalId: "evo_pend_1",
      target: "soul",
      status: "pending",
    });
    const summary: BotRuntimeSummary = {
      ...structuredClone(SAMPLE_BOT_SUMMARY),
      pendingEvolutionCount: 1,
      activeTaskCount: 2,
      bot: {
        ...structuredClone(SAMPLE_BOT_SUMMARY.bot),
        guardrails: {
          ...structuredClone(SAMPLE_BOT_SUMMARY.bot.guardrails),
          dailyBudgetUsd: 10,
        },
      },
    };
    const brain = makeBotBrainOutput({
      bot: summary.bot,
      canEdit: true,
      evolutionProposals: [proposal],
      guardrailStatus: {
        dailyBudgetUsd: 10,
        dailySpentUsd: 2.5,
        autoRunsLastHour: 0,
        maxAutoRunsPerHour: 10,
        pausedByGuardrail: false,
        pauseReason: null,
      },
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
      listBots: async () => ({ hostId: "m4", bots: [summary] }),
      getBot: async () => ({ found: true, summary }),
      readBotBrain: async () => brain,
      listBotTasks: async () => ({
        hostId: "m4",
        tasks: [],
        counts: {
          total: 0,
          active: 0,
          pending: 0,
          inProgress: 0,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 0,
          pendingConfirm: 0,
          waitingPermission: 0,
        },
      }),
      listProviders: async () => [],
      openBotWorkbench: (params) => {
        workbenchOpens.push(params as unknown as Record<string, unknown>);
      },
    });

    let wbTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      wbTree = TestRenderer.create(
        <BotWorkbenchScreen
          theme={TEST_BOT_THEME}
          layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{ hostId: "m4", botId: summary.bot.id, actorMemberId: "jerry" }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();

    // 1. Desktop Tasks drawer is slimmed (no 6-tab bar, keeps Tasks header + Pop out + Close)
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-tasks-drawer-header")).toHaveLength(1);
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-tasks-popout-btn")).toHaveLength(1);
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-tasks-close-btn")).toHaveLength(1);
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-inspector-tab-setup")).toHaveLength(0);
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-inspector-tab-memory")).toHaveLength(
      0,
    );

    // 2. Topbar gear shows pending evolution dot; '...' menu contains no duplicate edit/runtime entries
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-settings-evolution-dot")).toHaveLength(
      1,
    );
    await act(async () => {
      findByTestIdUnique(wbTree.root, "bot-workbench-more-btn").props.onPress();
    });
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-menu-edit-bot-action")).toHaveLength(
      0,
    );
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-menu-runtime-action")).toHaveLength(0);
    await act(async () => {
      wbTree.root
        .findAll((n) => typeof n.props?.onOpenChange === "function" && n.props?.open === true)[0]
        ?.props.onOpenChange(false);
    });

    // 3. Clicking budget pill jumps directly to in-page Settings -> Runtime (no Modal wrapper)
    await act(async () => {
      findByTestIdUnique(wbTree.root, "bot-workbench-budget-pill").props.onPress();
    });
    await flushUi();
    const settingsView = findByTestIdUnique(wbTree.root, "bot-workbench-settings-view");
    expect(settingsView.findAll((n) => n.props?.testID === "mock-modal")).toHaveLength(0);
    expect(
      findByTestIdUnique(wbTree.root, "bot-workbench-settings-nav-runtime").props
        .accessibilityState,
    ).toEqual({ selected: true });

    // Left rail width is 180px and displays all 6 sections in exact order
    const navRail = findByTestIdUnique(wbTree.root, "bot-workbench-settings-nav");
    expect((StyleSheet.flatten(navRail.props.style) as Record<string, unknown>).width).toBe(180);
    const navIds = navRail
      .findAll(
        (n) =>
          n.type === Pressable &&
          typeof n.props?.testID === "string" &&
          n.props.testID.startsWith("bot-workbench-settings-nav-"),
      )
      .map((n) => n.props.testID as string);
    expect(navIds).toEqual(BOT_SETTINGS_SECTIONS.map((id) => `bot-workbench-settings-nav-${id}`));

    // Clicking Back to Chat closes Settings View
    await act(async () => {
      findByTestIdUnique(wbTree.root, "bot-workbench-settings-back-btn").props.onPress();
    });
    expect(findAllByTestIdUnique(wbTree.root, "bot-workbench-settings-view")).toHaveLength(0);

    // Deep-link legacy alias "edit" opens Settings -> General
    await act(async () => {
      wbTree.update(
        <BotWorkbenchScreen
          theme={TEST_BOT_THEME}
          layout={{ compact: false, platform: "web", width: 1280, height: 820 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{
            hostId: "m4",
            botId: summary.bot.id,
            actorMemberId: "jerry",
            inspectorTab: "edit",
          }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();
    expect(findAllByTestIdUnique(wbTree.root, "bot-general-settings-panel")).toHaveLength(1);
    expect(
      findByTestIdUnique(wbTree.root, "bot-workbench-settings-nav-general").props
        .accessibilityState,
    ).toEqual({ selected: true });

    await act(async () => wbTree.unmount());

    // 4. BotDock "Edit" menu navigates to Workbench with inspectorTab="general"
    let dockTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      dockTree = TestRenderer.create(
        <BotDock theme={TEST_BOT_THEME} actorMemberId="jerry" isCompactOrTouch={false} />,
      );
    });
    await flushUi();
    const botMenuBtn = dockTree.root.find(
      (n) => n.type === Pressable && n.props?.accessibilityLabel === "bots.tileActionsA11y",
    );
    await act(async () => {
      botMenuBtn.props.onPress();
    });
    await act(async () => {
      findByTestIdUnique(dockTree.root, `bot-menu-edit-${summary.bot.id}`).props.onPress();
    });
    expect(workbenchOpens.at(-1)).toMatchObject({
      hostId: "m4",
      botId: summary.bot.id,
      inspectorTab: "general",
    });

    await act(async () => dockTree.unmount());
    reg.dispose();
  });

  it("renders read-only viewers with the gear button enabled and mobile compact bar as Chat | Tasks + gear", async () => {
    setPlatformOs("ios");
    const summary: BotRuntimeSummary = {
      ...structuredClone(SAMPLE_BOT_SUMMARY),
      canEdit: false,
      pendingEvolutionCount: 0,
    };
    const brain = makeBotBrainOutput({
      bot: summary.bot,
      canEdit: false,
      evolutionProposals: [],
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
      listBots: async () => ({ hostId: "m4", bots: [summary] }),
      getBot: async () => ({ found: true, summary }),
      readBotBrain: async () => brain,
      listBotTasks: async () => ({
        hostId: "m4",
        tasks: [],
        counts: {
          total: 0,
          active: 0,
          pending: 0,
          inProgress: 0,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 0,
          pendingConfirm: 0,
          waitingPermission: 0,
        },
      }),
      listProviders: async () => [],
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotWorkbenchScreen
          theme={TEST_BOT_THEME}
          layout={{ compact: true, platform: "ios", width: 390, height: 844 } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{ hostId: "m4", botId: summary.bot.id, actorMemberId: "viewer" }}
          navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
        />,
      );
    });
    await flushUi();

    expect(findAllByTestIdUnique(tree.root, "bot-workbench-mobile-tab-chat")).toHaveLength(1);
    expect(findAllByTestIdUnique(tree.root, "bot-workbench-mobile-tab-tasks")).toHaveLength(1);
    expect(findAllByTestIdUnique(tree.root, "bot-workbench-mobile-settings-btn")).toHaveLength(1);
    expect(findAllByTestIdUnique(tree.root, "bot-workbench-mobile-tab-more")).toHaveLength(0);
    expect(
      findAllByTestIdUnique(tree.root, "bot-workbench-mobile-settings-evolution-dot"),
    ).toHaveLength(0);

    await act(async () => {
      findByTestIdUnique(tree.root, "bot-workbench-mobile-settings-btn").props.onPress();
    });
    await flushUi();
    expect(findAllByTestIdUnique(tree.root, "bot-workbench-settings-mobile-nav")).toHaveLength(1);
    expect(findAllByTestIdUnique(tree.root, "bot-general-settings-readonly-notice")).toHaveLength(
      1,
    );

    await act(async () => tree.unmount());
    reg.dispose();
  });

  it("resets submitting when switching bots mid-save and ignores stale save resolution/rejection", async () => {
    const botA: BotRuntimeSummary = {
      ...structuredClone(SAMPLE_BOT_SUMMARY),
      bot: {
        ...structuredClone(SAMPLE_BOT_SUMMARY.bot),
        id: "bot-a-inflight",
        name: "Alpha Inflight",
      },
    };
    const botB: BotRuntimeSummary = {
      ...structuredClone(SAMPLE_BOT_SUMMARY),
      bot: {
        ...structuredClone(SAMPLE_BOT_SUMMARY.bot),
        id: "bot-b-inflight",
        name: "Beta Fresh",
      },
    };
    const pendingByBot: Record<
      string,
      {
        resolve: (value: { ok: boolean; summary: BotRuntimeSummary }) => void;
        reject: (err: Error) => void;
      }
    > = {};
    const updateCalls: string[] = [];
    const onSaved = vi.fn();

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
      listBots: async () => ({ hostId: "m4", bots: [botA, botB] }),
      listProviders: async () => [],
      updateBot: (input) => {
        updateCalls.push(input.botId);
        return new Promise((resolve, reject) => {
          pendingByBot[input.botId] = { resolve, reject };
        });
      },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botA}
          canEdit
          onSaved={onSaved}
        />,
      );
    });
    await flushUi();

    // Start saving Bot A (leaves promise unresolved -> button disabled)
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.onPress();
    });
    expect(updateCalls).toEqual(["bot-a-inflight"]);
    expect(findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.disabled).toBe(
      true,
    );

    // Switch to Bot B while Bot A save is still pending -> submitting resets, save button enabled
    await act(async () => {
      tree.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botB}
          canEdit
          onSaved={onSaved}
        />,
      );
    });
    expect(findByTestIdUnique(tree.root, "bot-editor-name-input").props.value).toBe("Beta Fresh");
    expect(findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.disabled).toBe(
      false,
    );

    // Stale Bot A rejection does not show error toast or disturb Bot B state
    await act(async () => {
      pendingByBot["bot-a-inflight"]!.reject(new Error("stale network error"));
      await Promise.resolve();
    });
    expect(toastMocks.error).not.toHaveBeenCalled();
    expect(toastMocks.show).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(findByTestIdUnique(tree.root, "bot-editor-name-input").props.value).toBe("Beta Fresh");
    expect(findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.disabled).toBe(
      false,
    );

    // Start Bot B save and resolve it normally; ensure stale resolve on a third switch is also ignored
    await act(async () => {
      findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.onPress();
    });
    expect(updateCalls).toEqual(["bot-a-inflight", "bot-b-inflight"]);
    expect(findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.disabled).toBe(
      true,
    );

    await act(async () => {
      tree.update(
        <BotGeneralSettingsPanel
          theme={TEST_BOT_THEME}
          actorMemberId="jerry"
          summary={botA}
          canEdit
          onSaved={onSaved}
        />,
      );
    });
    expect(findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.disabled).toBe(
      false,
    );

    await act(async () => {
      pendingByBot["bot-b-inflight"]!.resolve({ ok: true, summary: botB });
      await Promise.resolve();
    });
    expect(toastMocks.show).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(findByTestIdUnique(tree.root, "bot-editor-name-input").props.value).toBe(
      "Alpha Inflight",
    );
    expect(findByTestIdUnique(tree.root, "bot-general-settings-save-btn").props.disabled).toBe(
      false,
    );

    await act(async () => tree.unmount());
    reg.dispose();
  });
});
