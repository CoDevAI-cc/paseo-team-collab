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
import { Keyboard, Platform, Pressable, StyleSheet } from "react-native";

const hostsOverrideBox = vi.hoisted(() => ({
  current: null as ReadonlyArray<{ serverId: string; label: string }> | null,
}));

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox, hostsOverrideBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
});

import { AgentTextAssist } from "../client/agent-text-assist.js";
import { enableBotPeriodicLearning } from "../client/bot-evolution-proposals.js";
import { BotInspectorPanels } from "../client/bot-inspector-panels.js";
import { BotSkillsTriggersPanels } from "../client/bot-skills-triggers-panels.js";
import {
  BotWorkbenchScreen,
  DESKTOP_OVERLAY_INSPECTOR_MAX_WIDTH,
} from "../client/bot-workbench-screen.js";
import {
  notifyBotTasksChanged,
  notifyTeamBotsChanged,
  openHostBotWorkbench,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import { getSharedNavHistory } from "../client/sidebar-history.js";
import {
  getSidebarPreferences,
  makeBotWorkbenchThreadDraftKey,
  resetSidebarPreferencesForTests,
  updateBotWorkbenchDraft,
  updateSidebarPreferences,
} from "../client/web.js";
import enLocale from "../client/locales/en.json";
import zhCNLocale from "../client/locales/zh-CN.json";
import { messages } from "../client/messages.js";
import {
  BOT_LEARNING_PROMPT_VERSION,
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  BOT_WORKBENCH_DRAFT_MAX_ENTRIES,
  BotEvolutionTargetSchema,
  classifyMemoryRelPath,
  normalizeBotInspectorTab,
  resolveEvolutionInspectorTab,
  type BotRuntimeSummary,
  type BotThreadSummary,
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

describe("BotWorkbenchScreen & AgentTextAssist UI safety", () => {
  afterEach(() => {
    hostsOverrideBox.current = null;
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    vi.restoreAllMocks();
  });

  it("renders AgentTextAssist, soft-archived thread controls, and pending evolution Accept/Reject safely on iOS native", async () => {
    setPlatformOs("ios");
    (globalThis as { window?: unknown }).window = {
      Image: class MockDomImage {
        src = "";
      },
    };
    resetSidebarPreferencesForTests();

    const updateThreadCalls: Array<Record<string, unknown>> = [];
    const resolveEvolutionCalls: Array<Record<string, unknown>> = [];
    const optimizeCalls: Array<Record<string, unknown>> = [];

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
      openBotWorkbench: () => {},
      getBot: async () => ({
        found: true,
        summary: SAMPLE_BOT_SUMMARY,
      }),
      updateBotThread: async (input) => {
        updateThreadCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          thread: SAMPLE_BOT_SUMMARY.threads[0]!,
          activeThreads: SAMPLE_BOT_SUMMARY.threads,
          archivedThreads: [],
        };
      },
      resolveBotEvolution: async (input) => {
        resolveEvolutionCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          proposal: {
            proposalId: input.proposalId,
            botId: input.botId,
            target: "soul",
            skillId: null,
            title: "Run typecheck first",
            rationale: "Prevent type errors",
            proposedMarkdown: "# Evolved",
            status: input.decision === "accept" ? "accepted" : "rejected",
            decisionNote: null,
            decidedByMemberId: input.actorMemberId,
            createdAt: "2026-12-15T00:00:00.000Z",
            decidedAt: "2026-12-15T01:00:00.000Z",
          },
          proposals: [],
        };
      },
      readBotBrain: async () => ({
        bot: SAMPLE_BOT_SUMMARY.bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "- Never skip pack:check",
        coreMemoryBytes: 24,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: [
          {
            threadId: "thr_active",
            botId: "conductor-1",
            agentId: "ag_active",
            title: "Active Topic",
            isPrimary: true,
            createdByMemberId: "jerry",
            createdAt: "2026-12-15T00:00:00.000Z",
            lastActivityAt: "2026-12-15T01:00:00.000Z",
          },
        ],
        archivedThreads: [
          {
            threadId: "thr_old",
            botId: "conductor-1",
            agentId: "ag_old",
            title: "Old Soft Archived",
            isPrimary: false,
            createdByMemberId: "jerry",
            createdAt: "2026-12-14T00:00:00.000Z",
            lastActivityAt: "2026-12-14T01:00:00.000Z",
            archivedAt: "2026-12-14T02:00:00.000Z",
            archivedReason: "user",
          },
        ],
        evolutionProposals: [
          {
            proposalId: "evo_1",
            botId: "conductor-1",
            target: "soul",
            skillId: null,
            title: "Run typecheck first",
            rationale: "Prevent type errors",
            proposedMarkdown: "# Evolved Soul",
            status: "pending",
            decisionNote: null,
            decidedByMemberId: null,
            createdAt: "2026-12-15T01:00:00.000Z",
            decidedAt: null,
          },
        ],
        skills: [],
        recentRuns: [],
      }),
    });

    const collectText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectText(child)))
        .join("");

    // 1. AgentTextAssist optimize -> preview -> apply -> undo flow (iOS native safe)
    let currentAssistText = "Initial draft body";
    let assistRenderer!: TestRenderer.ReactTestRenderer;
    const renderAssist = () =>
      React.createElement(AgentTextAssist, {
        theme: TEST_THEME,
        fieldKind: "handoff_note",
        value: currentAssistText,
        onApply: (nextText: string) => {
          currentAssistText = nextText;
        },
        onOptimize: async (input) => {
          optimizeCalls.push(input as unknown as Record<string, unknown>);
          return {
            ok: true,
            optimizedText: "Polished handoff summary",
            summary: "Added concrete verification steps",
            providerUsed: "antigravity/gemini-4-hydrogen",
            error: null,
          };
        },
        actorMemberId: "jerry",
        label: "Handoff Note",
      });

    await act(async () => {
      assistRenderer = TestRenderer.create(renderAssist());
    });
    expect(collectNativeViolations(assistRenderer.root)).toEqual([]);

    const expandBtn = assistRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.aiOptimizeAction"));
    expect(expandBtn).toBeDefined();
    await act(async () => {
      expandBtn!.props.onPress();
    });

    const presetBtn = assistRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.aiPresetPolish"));
    expect(presetBtn).toBeDefined();
    await act(async () => {
      await presetBtn!.props.onPress();
    });
    expect(optimizeCalls).toHaveLength(1);
    expect(collectText(assistRenderer.root)).toContain("Polished handoff summary");

    const applyBtn = assistRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.aiOptimizeApply"));
    expect(applyBtn).toBeDefined();
    await act(async () => {
      applyBtn!.props.onPress();
    });
    expect(currentAssistText).toBe("Polished handoff summary");

    await act(async () => {
      assistRenderer.update(renderAssist());
    });
    const undoBtn = assistRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.aiOptimizeUndo"));
    expect(undoBtn).toBeDefined();
    await act(async () => {
      undoBtn!.props.onPress();
    });
    expect(currentAssistText).toBe("Initial draft body");
    await act(async () => assistRenderer.unmount());

    // 2. BotWorkbenchScreen hides archived threads from top bar, restores via drawer, and resolves Soul evolution proposals
    let screenRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      screenRenderer = TestRenderer.create(
        React.createElement(BotWorkbenchScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: true, platform: "ios" },
          params: { hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" },
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(collectNativeViolations(screenRenderer.root)).toEqual([]);

    const topBarText = collectText(screenRenderer.root);
    expect(topBarText).toContain("Active Topic");
    expect(topBarText).not.toContain("Old Soft Archived");

    const threadActionsBtn = screenRenderer.root.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel === "bots.threadActionsMenu",
    )[0];
    expect(threadActionsBtn).toBeDefined();
    await act(async () => {
      threadActionsBtn!.props.onPress();
    });
    expect(collectNativeViolations(screenRenderer.root)).toEqual([]);

    const archivedPillBtn = screenRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.archivedThreadsAction"));
    expect(archivedPillBtn).toBeDefined();
    await act(async () => {
      archivedPillBtn!.props.onPress();
    });
    expect(collectText(screenRenderer.root)).toContain("Old Soft Archived");

    const restoreBtn = screenRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.restoreThreadAction"));
    expect(restoreBtn).toBeDefined();
    await act(async () => {
      await restoreBtn!.props.onPress();
    });
    expect(updateThreadCalls[0]).toEqual(
      expect.objectContaining({
        botId: "conductor-1",
        threadId: "thr_old",
        archived: false,
      }),
    );

    const settingsBtn = screenRenderer.root.find(
      (n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-settings-btn",
    );
    expect(
      screenRenderer.root.findAll(
        (n) => n.props?.testID === "bot-workbench-mobile-settings-evolution-dot",
      ),
    ).toHaveLength(1);
    expect(
      screenRenderer.root.findAll((n) => n.props?.testID === "bot-workbench-mobile-tab-more"),
    ).toHaveLength(0);
    await act(async () => {
      settingsBtn.props.onPress();
    });
    expect(
      screenRenderer.root.findAll((n) => n.props?.testID === "bot-workbench-settings-view").length,
    ).toBe(1);

    const soulTabBtn = screenRenderer.root.find(
      (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-nav-setup",
    );
    await act(async () => {
      soulTabBtn.props.onPress();
    });
    expect(collectNativeViolations(screenRenderer.root)).toEqual([]);
    expect(collectText(screenRenderer.root)).toContain("Run typecheck first");

    const acceptBtn = screenRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.evolutionAcceptAction"));
    expect(acceptBtn).toBeDefined();
    await act(async () => {
      await acceptBtn!.props.onPress();
    });
    expect(resolveEvolutionCalls[0]).toEqual(
      expect.objectContaining({
        botId: "conductor-1",
        proposalId: "evo_1",
        decision: "accept",
      }),
    );

    await act(async () => screenRenderer.unmount());
    reg.dispose();

    // 3. AgentTextAssist resets state & discards stale async responses when resetKey/context changes
    let resolveSlow!: (res: {
      ok: boolean;
      optimizedText: string;
      summary: string;
      providerUsed: string | null;
      error: string | null;
    }) => void;
    let raceRenderer!: TestRenderer.ReactTestRenderer;
    const renderRace = (resetKey: number) =>
      React.createElement(AgentTextAssist, {
        theme: TEST_THEME,
        fieldKind: "bot_soul",
        value: "Body",
        onApply: () => {},
        onOptimize: () =>
          new Promise<{
            ok: boolean;
            optimizedText: string;
            summary: string;
            providerUsed: string | null;
            error: string | null;
          }>((resolve) => {
            resolveSlow = resolve;
          }),
        actorMemberId: "jerry",
        resetKey,
      });

    await act(async () => {
      raceRenderer = TestRenderer.create(renderRace(1));
    });
    const openBtn = raceRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.aiOptimizeAction"));
    await act(async () => {
      openBtn!.props.onPress();
    });
    const runChip = raceRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.aiPresetPolish"));
    await act(async () => {
      void runChip!.props.onPress();
    });
    // Switch context before slow promise resolves
    await act(async () => {
      raceRenderer.update(renderRace(2));
    });
    await act(async () => {
      resolveSlow({
        ok: true,
        optimizedText: "STALE_RESULT_SHOULD_IGNORE",
        summary: "Stale summary",
        providerUsed: "claude",
        error: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(collectText(raceRenderer.root)).not.toContain("STALE_RESULT_SHOULD_IGNORE");
    await act(async () => raceRenderer.unmount());
  });

  it("keeps AgentChat mounted without flashing Loading on background snapshot updates or silent refreshes", async () => {
    setPlatformOs("ios");
    (globalThis as { window?: unknown }).window = {
      Image: class MockDomImage {
        src = "";
      },
    };
    resetSidebarPreferencesForTests();

    let getBotCount = 0;
    let readBrainCount = 0;
    let deferredGetBot: ((res: { found: boolean; summary: BotRuntimeSummary }) => void) | null =
      null;
    let deferNextGetBot = false;

    const baseSnapshot = {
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
    };

    const reg = registerTeamCollabHost({
      hostId: "m4",
      latestSnapshot: baseSnapshot,
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => baseSnapshot,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBot: async () => {
        getBotCount += 1;
        if (deferNextGetBot) {
          return new Promise<{ found: boolean; summary: BotRuntimeSummary }>((resolve) => {
            deferredGetBot = resolve;
          });
        }
        return { found: true, summary: SAMPLE_BOT_SUMMARY };
      },
      readBotBrain: async () => {
        readBrainCount += 1;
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

    expect(getBotCount).toBe(1);
    expect(readBrainCount).toBe(1);
    expect(renderer.root.findAll((n) => n.props?.testID === "loading")).toEqual([]);
    expect(renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_1")).toHaveLength(1);

    // 1. Background host snapshot update creates a new frozen hostEntry reference, but must NOT reload or show Loading
    await act(async () => {
      reg.setLatestSnapshot({
        ...baseSnapshot,
        members: [
          ...baseSnapshot.members,
          {
            id: "alice",
            name: "Alice",
            email: "alice@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(getBotCount).toBe(1);
    expect(readBrainCount).toBe(1);
    expect(renderer.root.findAll((n) => n.props?.testID === "loading")).toEqual([]);
    expect(renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_1")).toHaveLength(1);

    // 2. External notifyTeamBotsChanged triggers debounced silent refresh WITHOUT unmounting AgentChat or showing Loading
    try {
      deferNextGetBot = true;
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      expect(getBotCount).toBe(2);
      expect(renderer.root.findAll((n) => n.props?.testID === "loading")).toEqual([]);
      expect(renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_1")).toHaveLength(
        1,
      );

      await act(async () => {
        deferredGetBot?.({ found: true, summary: SAMPLE_BOT_SUMMARY });
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(readBrainCount).toBe(2);
      expect(renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_1")).toHaveLength(
        1,
      );
    } finally {
      await act(async () => renderer.unmount());
      reg.dispose();
    }
  });

  it("supports Apply & Save, dirty-draft protection, budget/rollover workbench controls, create-thread lock, 3-tier writePolicy, and recommended host skills on iOS native", async () => {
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

    // 1. AgentTextAssist "Apply & Save" calls onApplyAndSave and preserves 1-step Undo
    const applyAndSaveCalls: string[] = [];
    const onApplyCalls: string[] = [];
    let assistValue = "Original Soul";
    let assistRenderer!: TestRenderer.ReactTestRenderer;
    const renderAssist = () =>
      React.createElement(AgentTextAssist, {
        theme: TEST_THEME,
        fieldKind: "bot_soul",
        value: assistValue,
        onApply: (nextText: string) => {
          onApplyCalls.push(nextText);
          assistValue = nextText;
        },
        onApplyAndSave: async (nextText: string) => {
          applyAndSaveCalls.push(nextText);
          assistValue = nextText;
        },
        onOptimize: async () => ({
          ok: true,
          optimizedText: "Saved Concise Soul",
          summary: "Condensed",
          providerUsed: "antigravity/gemini-4-hydrogen",
          error: null,
        }),
        actorMemberId: "jerry",
      });

    await act(async () => {
      assistRenderer = TestRenderer.create(renderAssist());
    });
    await act(async () => {
      assistRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.aiOptimizeAction"))!
        .props.onPress();
    });
    await act(async () => {
      await assistRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.aiPresetPolish"))!
        .props.onPress();
    });
    await act(async () => {
      await assistRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.aiOptimizeApplyAndSave"))!
        .props.onPress();
    });
    expect(applyAndSaveCalls).toEqual(["Saved Concise Soul"]);
    await act(async () => {
      assistRenderer.update(renderAssist());
    });
    await act(async () => {
      assistRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.aiOptimizeUndo"))!
        .props.onPress();
    });
    expect(onApplyCalls).toEqual(["Original Soul"]);
    await act(async () => assistRenderer.unmount());

    // 2. Host registry for Inspector, Skills/Triggers, and Workbench checks
    const updateBotPayloads: Array<Record<string, unknown>> = [];
    const createThreadPayloads: Array<Record<string, unknown>> = [];
    let resolveCreateThread!: (res: {
      ok: boolean;
      thread: (typeof SAMPLE_BOT_SUMMARY.threads)[0];
    }) => void;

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
      openBotWorkbench: () => {},
      getBot: async () => ({ found: true, summary: SAMPLE_BOT_SUMMARY }),
      updateBot: async (input) => {
        updateBotPayloads.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      createBotThread: async (input) => {
        createThreadPayloads.push(input as unknown as Record<string, unknown>);
        if (input.rolloverFromThreadId) {
          return {
            ok: true,
            thread: {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              threadId: "thr_rolled",
              title: "Rolled Over",
            },
          };
        }
        return new Promise((resolve) => {
          resolveCreateThread = resolve;
        });
      },
      readBotBrain: async () => ({
        bot: SAMPLE_BOT_SUMMARY.bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Server Soul",
        coreMemoryMarkdown: "- Server Memory",
        coreMemoryBytes: 15,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: SAMPLE_BOT_SUMMARY.threads,
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        guardrailStatus: {
          dailySpentUsd: 4.1,
          dailyBudgetUsd: 5,
          autoRunsLastHour: 2,
          maxAutoRunsPerHour: 12,
          pausedByGuardrail: true,
          pauseReason: "Daily budget exceeded",
        },
        recentRuns: [],
      }),
    });

    // 3. BotInspectorPanels preserves dirty soulDraft when props refresh and renders unsaved badge
    let inspectorRenderer!: TestRenderer.ReactTestRenderer;
    const renderInspector = (soulFromServer: string) =>
      React.createElement(BotInspectorPanels, {
        activeTab: "soul",
        theme: TEST_THEME,
        hostEntry: reg.entry,
        bot: SAMPLE_BOT_SUMMARY.bot,
        actorMemberId: "jerry",
        canEdit: true,
        soulMarkdown: soulFromServer,
        coreMemoryMarkdown: "- Core",
        coreMemoryBytes: 6,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        onRefreshBrain: async () => {},
      });

    await act(async () => {
      inspectorRenderer = TestRenderer.create(renderInspector("# Server V1"));
    });
    const soulInput = inspectorRenderer.root.findAll((n) => n.props?.multiline === true).at(0)!;
    await act(async () => {
      soulInput.props.onChangeText("# Unsaved User Edit");
    });
    expect(collectText(inspectorRenderer.root)).toContain("bots.unsavedChangesBadge");

    await act(async () => {
      inspectorRenderer.update(renderInspector("# Server V2"));
    });
    const refreshedSoulInput = inspectorRenderer.root
      .findAll((n) => n.props?.multiline === true)
      .at(0)!;
    expect(refreshedSoulInput.props.value).toBe("# Unsaved User Edit");
    await act(async () => inspectorRenderer.unmount());

    // 4. BotSkillsTriggersPanels renders 3 writePolicy chips & enables missing recommended host skills in 1 click
    let skillsRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      skillsRenderer = TestRenderer.create(
        React.createElement(BotSkillsTriggersPanels, {
          activeTab: "skills",
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: { ...SAMPLE_BOT_SUMMARY.bot, templateId: "ops", enabledHostSkillIds: [] },
          actorMemberId: "jerry",
          canEdit: true,
          skills: [
            {
              id: "gitea",
              name: "Gitea",
              description: "Issues & PRs",
              filePath: "/skills/gitea/SKILL.md",
              source: "host",
              enabled: false,
            },
            {
              id: "zzz-other",
              name: "ZZZ Other",
              description: "Other",
              filePath: "/skills/zzz-other/SKILL.md",
              source: "host",
              enabled: false,
            },
          ],
          configuredSecretKeys: [],
          recentRuns: [],
          onRefreshBrain: async () => {},
        }),
      );
    });
    expect(collectNativeViolations(skillsRenderer.root)).toEqual([]);
    const skillsText = collectText(skillsRenderer.root);
    expect(skillsText).toContain("bots.recommendedBadge");
    expect(skillsText).toContain("bots.enableRecommendedSkillsAction");
    expect(skillsText).not.toContain("OFF");
    expect(skillsText).not.toContain("ON");
    const hostSkillSwitch = skillsRenderer.root.find(
      (n) => n.props?.testID === "bot-host-skill-switch-gitea",
    );
    expect(hostSkillSwitch.props.value).toBe(false);
    await act(async () => {
      hostSkillSwitch.props.onValueChange(true);
    });
    expect(updateBotPayloads[0]).toEqual(
      expect.objectContaining({
        enabledHostSkillIds: ["gitea"],
      }),
    );
    updateBotPayloads.length = 0;
    await act(async () => {
      await skillsRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.enableRecommendedSkillsAction"))!
        .props.onPress();
    });
    expect(updateBotPayloads[0]).toEqual(
      expect.objectContaining({
        enabledHostSkillIds: ["gitea"],
      }),
    );

    await act(async () => {
      skillsRenderer.update(
        React.createElement(BotSkillsTriggersPanels, {
          activeTab: "triggers",
          theme: TEST_THEME,
          hostEntry: reg.entry,
          bot: {
            ...SAMPLE_BOT_SUMMARY.bot,
            guardrails: { ...SAMPLE_BOT_SUMMARY.bot.guardrails, writePolicy: "safe-auto" },
          },
          actorMemberId: "jerry",
          canEdit: true,
          skills: [],
          configuredSecretKeys: [],
          recentRuns: [],
          onRefreshBrain: async () => {},
        }),
      );
    });
    expect(collectNativeViolations(skillsRenderer.root)).toEqual([]);
    const triggersText = collectText(skillsRenderer.root);
    expect(
      skillsRenderer.root.find((n) => n.props?.testID === "bot-guardrails-write-policy-heading"),
    ).toBeDefined();
    expect(triggersText).toContain("bots.writePolicyHeading");
    expect(triggersText).toContain("bots.writePolicyConfirm");
    expect(triggersText).toContain("bots.writePolicySafeAuto");
    expect(triggersText).toContain("bots.writePolicyAuto");
    expect(triggersText).toContain("bots.writePolicySyncHint");
    expect(triggersText).toContain("bots.scheduleThreadDedicated");
    await act(async () => skillsRenderer.unmount());

    // 5. BotWorkbenchScreen shows budget pill, paused-auto banner, rollover in More menu, and locks double create-thread
    let wbRenderer!: TestRenderer.ReactTestRenderer;
    let wbMounted = false;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "ios" },
            params: { hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" },
          }),
        );
        wbMounted = true;
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(collectNativeViolations(wbRenderer.root)).toEqual([]);
      const wbText = collectText(wbRenderer.root);
      expect(wbText).toContain("bots.budgetPillLabel");
      expect(wbText).toContain("bots.pausedAutoOnlyBanner");

      const moreActionsBtn = wbRenderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "bots.threadActionsMenu",
      )[0];
      expect(moreActionsBtn).toBeDefined();
      await act(async () => {
        moreActionsBtn!.props.onPress();
      });
      expect(collectText(wbRenderer.root)).toContain("bots.rolloverThreadAction");

      const openNewThreadBtn = wbRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.newThreadAction"))!;
      await act(async () => {
        openNewThreadBtn.props.onPress();
      });
      const submitCreateBtn = wbRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.createThreadAction"))!;
      await act(async () => {
        void submitCreateBtn.props.onPress();
      });
      // While in flight, button is disabled and shows creating state
      expect(collectText(wbRenderer.root)).toContain("bots.creatingThreadAction");
      const lockedBtn = wbRenderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.creatingThreadAction"))!;
      expect(lockedBtn.props.disabled).toBe(true);

      await act(async () => {
        resolveCreateThread({
          ok: true,
          thread: { ...SAMPLE_BOT_SUMMARY.threads[0]!, threadId: "thr_2", title: "Thread 2" },
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(createThreadPayloads).toHaveLength(1);
    } finally {
      if (wbMounted) {
        await act(async () => wbRenderer.unmount());
      }
      reg.dispose();
    }
  });

  it("renders compact mobile Workbench in a single 44pt control bar with overview modal, grouped more menu, single drift ribbon, and zh-Hans-CN locale aliases", async () => {
    setPlatformOs("ios");
    hostsOverrideBox.current = [{ serverId: "srv_xZ0OKidiIshH", label: "m4" }];
    const createThreadCalls: Array<Record<string, unknown>> = [];
    const updateThreadCalls: Array<Record<string, unknown>> = [];
    let currentThreads: BotThreadSummary[] = [
      {
        threadId: "thr_cto_main",
        botId: "cto-91cc85",
        agentId: "ag_cto_main",
        title: "产品CTO",
        isPrimary: true,
        createdByMemberId: "jerry",
        createdAt: "2026-12-15T10:00:00.000Z",
        lastActivityAt: "2026-12-15T10:00:00.000Z",
        liveStatus: "idle" as const,
        liveProvider: "opencode",
        liveModel: "opencode/subq-savant-1.4-free",
        liveModeId: "default",
        unread: false,
        pendingPermissions: 0,
        waitingOnCount: 0,
      },
      {
        threadId: "thr_del_1",
        botId: "cto-91cc85",
        agentId: "ag_del_1",
        title: "Delegate · 诊断网站 UI/UX 问题",
        isPrimary: false,
        createdByMemberId: "jerry",
        createdAt: "2026-12-15T10:01:00.000Z",
        lastActivityAt: "2026-12-15T10:01:00.000Z",
        liveStatus: "unread" as const,
        liveProvider: "antigravity",
        liveModel: "gemini-4-neon",
        liveModeId: "full-access",
        unread: true,
        pendingPermissions: 0,
        waitingOnCount: 0,
      },
      {
        threadId: "thr_del_2",
        botId: "cto-91cc85",
        agentId: "ag_del_2",
        title: "Delegate · 清理 Gitea 分支",
        isPrimary: false,
        createdByMemberId: "jerry",
        createdAt: "2026-12-15T10:02:00.000Z",
        lastActivityAt: "2026-12-15T10:02:00.000Z",
        liveStatus: "idle" as const,
        liveProvider: "antigravity",
        liveModel: "gemini-4-neon",
        liveModeId: "build",
        liveAvailableModeIds: ["build", "plan"],
        unread: false,
        pendingPermissions: 0,
        waitingOnCount: 0,
      },
    ];

    let rejectModeSyncOnce = false;

    const summaryBot: BotRuntimeSummary["bot"] = {
      ...SAMPLE_BOT_SUMMARY.bot,
      id: "cto-91cc85",
      name: "产品CTO",
      shortName: "CTO",
      scope: "personal",
      teamSlug: null,
      primaryAgentId: "ag_cto_main",
      provider: "antigravity",
      model: "gemini-4-neon",
      guardrails: {
        ...SAMPLE_BOT_SUMMARY.bot.guardrails,
        dailyBudgetUsd: 5,
        writePolicy: "safe-auto",
        pausedByGuardrail: false,
      },
    };

    const buildSummary = (): BotRuntimeSummary => ({
      bot: summaryBot,
      hostId: "srv_xZ0OKidiIshH",
      avatarDataUri: null,
      status: "idle",
      unreadCount: 1,
      activeThreadCount: currentThreads.length,
      unreadThreadCount: 1,
      needsInputCount: 0,
      delegatedRunningCount: 0,
      pendingEvolutionCount: 0,
      canEdit: true,
      threads: currentThreads,
    });

    const reg = registerTeamCollabHost({
      hostId: "srv_xZ0OKidiIshH",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "srv_xZ0OKidiIshH",
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listProviders: async () => [
        {
          provider: "antigravity",
          label: "Antigravity",
          available: true,
          models: ["gemini-4-neon"],
          modelOptions: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
        },
        {
          provider: "opencode",
          label: "OpenCode",
          available: true,
          models: ["opencode/subq-savant-1.4-free"],
          modelOptions: [{ id: "opencode/subq-savant-1.4-free", label: "SubQ Savant 1.4 Free" }],
        },
      ],
      listBots: async () => ({ hostId: "srv_xZ0OKidiIshH", bots: [buildSummary()] }),
      getBot: async () => ({
        found: true,
        summary: buildSummary(),
      }),
      createBot: async () => ({ ok: true, summary: buildSummary() }),
      readBotBrain: async () => ({
        bot: summaryBot,
        hostId: "srv_xZ0OKidiIshH",
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "# Memory",
        coreMemoryBytes: 8,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        skills: [],
        availableHostSkills: [],
        recentRuns: [],
        threads: currentThreads,
        archivedThreads: [],
        evolutionProposals: [],
        guardrailStatus: {
          dailySpentUsd: 1.34,
          dailyBudgetUsd: 5,
          autoRunsLastHour: 0,
          maxAutoRunsPerHour: 12,
          pausedByGuardrail: false,
          pauseReason: null,
        },
      }),
      createBotThread: async (input) => {
        createThreadCalls.push(input as unknown as Record<string, unknown>);
        const nextThread = {
          threadId: "thr_cto_v2",
          botId: "cto-91cc85",
          agentId: "ag_cto_v2",
          title: "产品CTO (2)",
          isPrimary: true,
          createdByMemberId: "jerry",
          createdAt: "2026-12-15T11:00:00.000Z",
          lastActivityAt: "2026-12-15T11:00:00.000Z",
          liveStatus: "idle" as const,
          liveProvider: "antigravity",
          liveModel: "gemini-4-neon",
          unread: false,
          pendingPermissions: 0,
          waitingOnCount: 0,
        };
        currentThreads = [...currentThreads.slice(1), nextThread];
        return { ok: true, thread: nextThread };
      },
      updateBotThread: async (input) => {
        updateThreadCalls.push(input as unknown as Record<string, unknown>);
        if (input.syncWritePolicyMode) {
          if (rejectModeSyncOnce) {
            rejectModeSyncOnce = false;
            throw new Error("Live permission mode switching is unavailable on this host");
          }
          currentThreads = currentThreads.map((thr) =>
            thr.threadId === input.threadId ? { ...thr, liveModeId: "auto" } : thr,
          );
        }
        return {
          ok: true,
          thread:
            currentThreads.find((thr) => thr.threadId === input.threadId) ?? currentThreads[0]!,
          activeThreads: currentThreads,
          archivedThreads: [],
        };
      },
      markBotRead: async () => ({ ok: true, summary: buildSummary() }),
    });

    const collectText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectText(child)))
        .join("");

    let wbRenderer!: TestRenderer.ReactTestRenderer;
    let mounted = false;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "srv_xZ0OKidiIshH", label: "m4" },
            layout: { compact: true, platform: "ios" },
            params: {
              hostId: "srv_xZ0OKidiIshH",
              botId: "cto-91cc85",
              threadId: "thr_cto_main",
              actorMemberId: "jerry",
            },
          }),
        );
        mounted = true;
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);

      const renderedText = collectText(wbRenderer!.root);
      // 1. Single-row 44pt compact control bar replaces duplicated header identity; host & budget live in avatar overview modal
      const controlBar = wbRenderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-compact-control-bar",
      );
      expect(
        (StyleSheet.flatten(controlBar.props.style as never) as Record<string, unknown>)?.height,
      ).toBe(44);
      const avatarBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-compact-avatar-btn",
      );
      expect(
        wbRenderer!.root.findAll(
          (n) => n.props?.testID === "bot-workbench-compact-avatar-status-dot",
        ).length,
      ).toBe(1);
      await act(async () => {
        avatarBtn.props.onPress();
      });
      const overviewModal = wbRenderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-overview-modal",
      );
      const overviewText = collectText(overviewModal);
      expect(overviewText).toContain("m4");
      expect(overviewText).not.toContain("srv_xZ0OKidiIshH");
      expect(overviewText).toContain("bots.budgetDailyPillLabel");
      expect(overviewText).toContain("bots.workbenchModelBadgeLabel");
      const overviewModalRoot = wbRenderer!.root.findAll(
        (n) => n.props?.title === "产品CTO" && n.props?.open === true,
      )[0];
      expect(overviewModalRoot).toBeDefined();
      await act(async () => {
        overviewModalRoot!.props.onOpenChange(false);
      });

      // 2. Center slot has Current Thread Picker trigger showing active thread & count; ThreadPicker groups all 3 threads cleanly
      expect(renderedText).toContain("产品CTO");
      expect(renderedText).toContain("(3)");

      const openPickerAndExpandDelegation = async () => {
        const triggerBtn = wbRenderer!.root.findAll(
          (n) =>
            typeof n.props?.onPress === "function" &&
            typeof n.props?.accessibilityLabel === "string" &&
            n.props.accessibilityLabel.startsWith("bots.threadPickerTriggerA11y"),
        )[0];
        expect(triggerBtn).toBeDefined();
        await act(async () => {
          triggerBtn!.props.onPress();
        });
        const delToggleBtn = wbRenderer!.root
          .findAll((n) => typeof n.props?.onPress === "function")
          .find((n) => collectText(n).includes("bots.threadPickerGroupDelegation"));
        if (
          delToggleBtn &&
          !collectText(wbRenderer!.root).includes("Delegate · 诊断网站 UI/UX 问题")
        ) {
          await act(async () => {
            delToggleBtn.props.onPress();
          });
        }
      };

      await openPickerAndExpandDelegation();
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      const pickerOpenText = collectText(wbRenderer!.root);
      expect(pickerOpenText).toContain("Delegate · 诊断网站 UI/UX 问题");
      expect(pickerOpenText).toContain("Delegate · 清理 Gitea 分支");

      // 3. Right slot has pinned 36x36 '+' and '⋯' buttons (never hidden in compact mode)
      const plusBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-compact-new-thread-btn",
      );
      const moreBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-compact-more-btn",
      );
      expect(
        (StyleSheet.flatten(plusBtn.props.style as never) as Record<string, unknown>)?.height,
      ).toBe(36);
      expect(
        (StyleSheet.flatten(moreBtn.props.style as never) as Record<string, unknown>)?.height,
      ).toBe(36);

      // 4. Only 1 Context Ribbon (Model Drift, secondary outline style); stricter mode drift surfaces as a dot on '⋯' and action inside menu
      expect(renderedText).toContain("bots.threadModelDriftCompactBanner");
      expect(renderedText).not.toContain("bots.threadModeDriftBanner");
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-compact-more-drift-dot")
          .length,
      ).toBe(1);
      const switchDriftBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-model-drift-switch-btn",
      );
      const switchDriftStyle = StyleSheet.flatten(switchDriftBtn.props.style as never) as Record<
        string,
        unknown
      >;
      expect(switchDriftStyle.backgroundColor).toBe(TEST_THEME.colors.surface0);
      expect(switchDriftStyle.borderColor).toBe(TEST_THEME.colors.border);

      const openMoreMenu = async () => {
        await act(async () => {
          moreBtn.props.onPress();
        });
      };

      // Open '⋯' menu and verify pure thread actions (no duplicated bot edit/runtime items)
      await openMoreMenu();
      const menuTextBeforeSync = collectText(wbRenderer!.root);
      expect(menuTextBeforeSync).toContain("bots.threadActionsSectionCurrent");
      expect(menuTextBeforeSync).not.toContain("bots.compactEditBotAction");
      expect(menuTextBeforeSync).not.toContain("bots.compactBudgetRuntimeAction");
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-menu-edit-bot-action"),
      ).toHaveLength(0);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-menu-runtime-action"),
      ).toHaveLength(0);
      const syncModeBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-menu-mode-drift-action",
      );

      // Failed sync surfaces error toast and keeps drift dot visible instead of faking success
      rejectModeSyncOnce = true;
      toastMocks.error.mockClear();
      toastMocks.show.mockClear();
      await act(async () => {
        await syncModeBtn.props.onPress();
      });
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(toastMocks.show).not.toHaveBeenCalledWith(
        "bots.toastThreadModeSynced",
        expect.anything(),
      );
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-compact-more-drift-dot")
          .length,
      ).toBe(1);

      // Successful sync clears drift dot and shows success toast
      await openMoreMenu();
      const syncModeBtnRetry = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-menu-mode-drift-action",
      );
      await act(async () => {
        await syncModeBtnRetry.props.onPress();
      });
      expect(updateThreadCalls[1]).toEqual(
        expect.objectContaining({
          botId: "cto-91cc85",
          threadId: "thr_cto_main",
          actorMemberId: "jerry",
          syncWritePolicyMode: true,
        }),
      );
      expect(toastMocks.show).toHaveBeenCalledWith("bots.toastThreadModeSynced", {
        variant: "success",
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-compact-more-drift-dot")
          .length,
      ).toBe(0);

      // Switching to Delegate thread 2 with OpenCode ceiling (liveModeId="build", liveAvailableModeIds=["build","plan"])
      // does not false-trigger mode drift dot even under auto/safe-auto policy
      const openCodeCeilBtn = wbRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "Delegate · 清理 Gitea 分支",
      )[0];
      expect(openCodeCeilBtn).toBeDefined();
      await act(async () => {
        openCodeCeilBtn!.props.onPress();
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-compact-more-drift-dot")
          .length,
      ).toBe(0);

      // Switching to Delegate thread whose live model matches bot default & liveModeId is more permissive (full-access) hides ribbon & dot
      await openPickerAndExpandDelegation();
      const delegateBtn = wbRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "Delegate · 诊断网站 UI/UX 问题",
      )[0];
      expect(delegateBtn).toBeDefined();
      await act(async () => {
        delegateBtn!.props.onPress();
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-model-drift-ribbon")
          .length,
      ).toBe(0);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-compact-more-drift-dot")
          .length,
      ).toBe(0);

      // Switch back to main drifted thread and trigger 1-tap rollover via secondary Switch button
      await openPickerAndExpandDelegation();
      const mainThreadBtn = wbRenderer!.root.findAll(
        (n) => typeof n.props?.onPress === "function" && n.props?.accessibilityLabel === "产品CTO",
      )[0];
      expect(mainThreadBtn).toBeDefined();
      await act(async () => {
        mainThreadBtn!.props.onPress();
      });
      const driftRolloverBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-model-drift-switch-btn",
      );
      await act(async () => {
        await driftRolloverBtn.props.onPress();
      });
      expect(createThreadCalls[0]).toEqual(
        expect.objectContaining({
          botId: "cto-91cc85",
          rolloverFromThreadId: "thr_cto_main",
        }),
      );

      // 5. Thread Actions menu opens touch-safe actions and transitions to Rename modal cleanly
      await openMoreMenu();
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      const menuText = collectText(wbRenderer!.root);
      expect(
        wbRenderer!.root.findAll(
          (n) => n.props?.title === "bots.threadActionsTitle" && n.props?.open === true,
        ).length,
      ).toBeGreaterThan(0);
      expect(menuText).toContain("bots.renameThreadAction");
      expect(menuText).toContain("bots.rolloverThreadAction");
      expect(menuText).toContain("bots.archiveThreadAction");
      const renameRow = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.renameThreadAction"));
      await act(async () => {
        renameRow!.props.onPress();
      });
      expect(
        wbRenderer!.root.findAll(
          (n) => n.props?.title === "bots.renameThreadTitle" && n.props?.open === true,
        ).length,
      ).toBeGreaterThan(0);
      expect(collectText(wbRenderer!.root)).toContain("bots.renameThreadSave");
      expect(updateThreadCalls).toHaveLength(2);

      // 6. Chinese BCP-47 canonical locale keys for iOS (zh-Hans-CN -> zhCN)
      const resourceKeys = Object.keys(messages.resources);
      expect(resourceKeys).toEqual(
        expect.arrayContaining(["en", "zh", "zh-CN", "zh-Hans", "zh-Hans-CN"]),
      );
      for (const localeKey of resourceKeys) {
        expect(Intl.getCanonicalLocales(localeKey)[0]).toBe(localeKey);
      }
    } finally {
      if (mounted) {
        await act(async () => wbRenderer.unmount());
      }
      hostsOverrideBox.current = null;
      reg.dispose();
    }
  });

  it("normalizes legacy inspector tabs, classifies memory paths, and renders Setup/Knowledge/Memory Phase 1 controls safely on iOS native", async () => {
    setPlatformOs("ios");
    resetSidebarPreferencesForTests();

    // 1. Pure tab/path classification helpers
    expect(normalizeBotInspectorTab("soul")).toBe("setup");
    expect(normalizeBotInspectorTab("mcp")).toBe("capabilities");
    expect(normalizeBotInspectorTab("skills")).toBe("capabilities");
    expect(normalizeBotInspectorTab("triggers")).toBe("runtime");
    expect(normalizeBotInspectorTab("tasks")).toBe("tasks");
    expect(normalizeBotInspectorTab("setup")).toBe("setup");
    expect(normalizeBotInspectorTab("knowledge")).toBe("knowledge");
    expect(normalizeBotInspectorTab("memory")).toBe("memory");
    expect(normalizeBotInspectorTab("capabilities")).toBe("capabilities");
    expect(normalizeBotInspectorTab("runtime")).toBe("runtime");
    expect(normalizeBotInspectorTab("unknown")).toBeNull();
    expect(normalizeBotInspectorTab(undefined)).toBeNull();

    const expectedTabByTarget = {
      soul: "setup",
      agents: "setup",
      user_override: "setup",
      private_skill: "capabilities",
      knowledge: "knowledge",
    } as const;
    for (const target of BotEvolutionTargetSchema.options) {
      expect(resolveEvolutionInspectorTab(target)).toBe(expectedTabByTarget[target]);
    }
    expect(Object.keys(expectedTabByTarget).sort()).toEqual(
      [...BotEvolutionTargetSchema.options].sort(),
    );

    expect(classifyMemoryRelPath("MEMORY.md")).toEqual({ scope: "core", ownerMemberId: null });
    expect(classifyMemoryRelPath("memory/daily/2026-12-17.md")).toEqual({
      scope: "daily",
      ownerMemberId: null,
    });
    expect(classifyMemoryRelPath("memory/topics/ops.md")).toEqual({
      scope: "topic",
      ownerMemberId: null,
    });
    expect(classifyMemoryRelPath("memory/private/jerry/pref.md")).toEqual({
      scope: "private",
      ownerMemberId: "jerry",
    });

    const saveProfileCalls: Array<Record<string, unknown>> = [];
    const saveKnowledgeCalls: Array<Record<string, unknown>> = [];
    const foldMemoryCalls: Array<Record<string, unknown>> = [];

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
      openBotWorkbench: () => {},
      getBot: async () => ({
        found: true,
        summary: SAMPLE_BOT_SUMMARY,
      }),
      readBotBrain: async () => ({
        bot: SAMPLE_BOT_SUMMARY.bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Soul",
        agentsMarkdown: "# Default AGENTS",
        agentsIsDefault: true,
        userMarkdown: "",
        inheritedProfileScope: "team",
        inheritedProfileId: "core",
        inheritedProfileMarkdown: "Shared team profile.",
        coreMemoryMarkdown: "- Never skip verify",
        coreMemoryBytes: 19,
        memoryDocs: [
          {
            relPath: "memory/daily/2026-12-17.md",
            bytes: 30,
            updatedAt: "2026-12-17T01:00:00.000Z",
            scope: "daily",
            ownerMemberId: null,
          },
        ],
        knowledgeDocs: [
          {
            scope: "host",
            relPath: "knowledge/host-sop.md",
            title: "Host SOP",
            whenToUse: "When checking daemon status",
            bytes: 64,
            updatedAt: "2026-12-17T00:00:00.000Z",
          },
        ],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: SAMPLE_BOT_SUMMARY.threads,
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
      saveBotProfile: async (input) => {
        saveProfileCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          scope: input.scope,
          targetId: input.targetId,
          markdown: input.markdown,
          updatedAt: "2026-12-17T02:00:00.000Z",
        };
      },
      saveBotKnowledge: async (input) => {
        saveKnowledgeCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          doc: {
            scope: input.scope,
            relPath: input.relPath,
            title: "Runbook",
            whenToUse: "",
            bytes: input.content.length,
            updatedAt: "2026-12-17T02:00:00.000Z",
          },
          knowledgeDocs: [],
        };
      },
      foldBotMemory: async (input) => {
        foldMemoryCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          foldedFiles: ["memory/daily/2026-12-17.md"],
          appendedLines: 1,
          coreMemoryBytes: 42,
          coreMemoryMarkdown: "- Never skip verify\n- [2026-12-17] Note",
          memoryDocs: [],
        };
      },
    });

    const collectText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectText(child)))
        .join("");

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      // 2. Legacy params.inspectorTab="triggers" routes to runtime tab cleanly
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "ios" },
            params: {
              hostId: "m4",
              botId: "conductor-1",
              inspectorTab: "triggers",
              actorMemberId: "jerry",
            },
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      expect(collectText(wbRenderer!.root)).toContain("bots.schedulesTitle");

      // Legacy params.inspectorTab="mcp" routes to capabilities tab
      await act(async () => {
        wbRenderer!.update(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "ios" },
            params: {
              hostId: "m4",
              botId: "conductor-1",
              inspectorTab: "mcp",
              actorMemberId: "jerry",
            },
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      expect(collectText(wbRenderer!.root)).toContain("bots.mcpRegistryTitle");
      expect(collectText(wbRenderer!.root)).toContain("bots.mcpRoleKnowledge");
      expect(collectText(wbRenderer!.root)).toContain("bots.privateSkillsTitle");

      // 3. Switch to Setup tab -> AGENTS segment & Profile segment (saveBotProfile)
      const setupBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.tabSetup"));
      expect(setupBtn).toBeDefined();
      await act(async () => {
        setupBtn!.props.onPress();
      });

      const agentsSeg = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.setupSegAgents"));
      expect(agentsSeg).toBeDefined();
      await act(async () => {
        agentsSeg!.props.onPress();
      });
      expect(collectText(wbRenderer!.root)).toContain("bots.agentsDefaultHint");
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);

      const profileSeg = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.setupSegProfile"));
      expect(profileSeg).toBeDefined();
      await act(async () => {
        profileSeg!.props.onPress();
      });
      expect(collectText(wbRenderer!.root)).toContain("bots.saveSharedProfileAction");
      const saveProfileBtnClean = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-inspector-save-shared-profile",
      );
      expect(saveProfileBtnClean.props.disabled).toBe(true);
      const profileInputs = wbRenderer!.root.findAll(
        (n) => typeof n.props?.onChangeText === "function" && n.props?.multiline === true,
      );
      await act(async () => {
        profileInputs[0]!.props.onChangeText("# Shared team profile updated");
      });
      const saveProfileBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-inspector-save-shared-profile",
      );
      expect(saveProfileBtn.props.disabled).toBe(false);
      await act(async () => {
        await saveProfileBtn.props.onPress();
      });
      expect(saveProfileCalls[0]).toEqual(
        expect.objectContaining({
          scope: "team",
          targetId: "core",
          actorMemberId: "jerry",
          markdown: "# Shared team profile updated",
        }),
      );

      // 4. Switch to Knowledge tab -> inspect doc & saveBotKnowledge
      const knowledgeTabBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.tabKnowledge"));
      expect(knowledgeTabBtn).toBeDefined();
      await act(async () => {
        knowledgeTabBtn!.props.onPress();
      });
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      expect(collectText(wbRenderer!.root)).toContain("Host SOP");

      const pathInput = wbRenderer!.root.find(
        (n) => n.props?.placeholder === "bots.knowledgePathPlaceholder",
      );
      const bodyInput = wbRenderer!.root.find(
        (n) => n.props?.placeholder === "bots.knowledgeContentPlaceholder",
      );
      await act(async () => {
        pathInput.props.onChangeText("knowledge/release-check.md");
        bodyInput.props.onChangeText("# Release Check\nVerify build.");
      });
      const saveKnowledgeBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.knowledgeSaveAction"));
      await act(async () => {
        await saveKnowledgeBtn!.props.onPress();
      });
      expect(saveKnowledgeCalls[0]).toEqual(
        expect.objectContaining({
          botId: "conductor-1",
          scope: "bot",
          relPath: "knowledge/release-check.md",
          actorMemberId: "jerry",
        }),
      );

      // 5. Switch to Memory tab -> trigger foldBotMemory
      const memoryTabBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.tabMemory"));
      expect(memoryTabBtn).toBeDefined();
      await act(async () => {
        memoryTabBtn!.props.onPress();
      });
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      const foldBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.memoryFoldAction"));
      expect(foldBtn).toBeDefined();
      await act(async () => {
        await foldBtn!.props.onPress();
      });
      expect(foldMemoryCalls[0]).toEqual(
        expect.objectContaining({
          botId: "conductor-1",
          actorMemberId: "jerry",
          days: 7,
          archiveFoldedDaily: true,
        }),
      );
    } finally {
      if (wbRenderer) {
        await act(async () => wbRenderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("restores persisted lastThread over Primary, falls back to Primary when missing/archived, honors explicit threadId, persists LRU-50 draft/inspectorTab/splitWidth, omits redundant composer controls, and supports native agent entry", async () => {
    setPlatformOs("ios");
    const sendMessageCalls: Array<Record<string, unknown>> = [];
    const openAgentCalls: Array<{ agentId: string; serverId?: string }> = [];

    const thr1: BotThreadSummary = {
      threadId: "thr_primary",
      botId: "conductor-1",
      agentId: "ag_bot_1",
      title: "Primary",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: "2026-12-17T00:00:00.000Z",
      lastActivityAt: "2026-12-17T01:00:00.000Z",
    };
    const thr2: BotThreadSummary = {
      threadId: "thr_work",
      botId: "conductor-1",
      agentId: "ag_bot_2",
      title: "Work Thread",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: "2026-12-17T00:10:00.000Z",
      lastActivityAt: "2026-12-17T02:00:00.000Z",
    };
    const thrUnread: BotThreadSummary = {
      threadId: "thr_unread",
      botId: "conductor-1",
      agentId: "ag_bot_3",
      title: "Unread Thread",
      isPrimary: false,
      kind: "human",
      unread: true,
      liveStatus: "unread",
      createdByMemberId: "jerry",
      createdAt: "2026-12-17T00:20:00.000Z",
      lastActivityAt: "2026-12-17T03:00:00.000Z",
    };

    let currentThreads: BotThreadSummary[] = [thr1, thr2, thrUnread];
    const buildSummary = (): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        provider: "claude",
        model: "claude-sonnet-4-5",
      },
      threads: currentThreads,
      activeThreadCount: currentThreads.length,
    });

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async () => ({
        workspaceId: "ws_1",
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listProviders: async () => [
        {
          provider: "claude",
          label: "Claude",
          available: true,
          models: ["claude-sonnet-4-5", "claude-opus-4-5"],
          modelOptions: [
            { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
            { id: "claude-opus-4-5", label: "Claude Opus 4.5" },
          ],
        },
      ],
      getBot: async () => ({ found: true, summary: buildSummary() }),
      readBotBrain: async () => {
        const s = buildSummary();
        return {
          hostId: "m4",
          bot: s.bot,
          canEdit: true,
          soulMarkdown: "# Soul",
          agentsMarkdown: "# Agents",
          agentsIsDefault: true,
          userMarkdown: "",
          inheritedProfileScope: null,
          inheritedProfileId: null,
          inheritedProfileMarkdown: undefined,
          knowledgeDocs: [],
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          skills: [],
          evolutionProposals: [],
          threads: s.threads,
          archivedThreads: [],
          recentRuns: [],
          guardrailStatus: {
            dailyBudgetUsd: 5,
            dailySpentUsd: 0.4,
            autoRunsLastHour: 0,
            maxAutoRunsPerHour: 12,
            pausedByGuardrail: false,
            pauseReason: null,
          },
        };
      },
      sendBotMessage: async (input) => {
        sendMessageCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, threadId: input.threadId ?? "thr_work", agentId: "ag_bot_2" };
      },
    });

    // Seed persisted lastThreadByBot to thr_work (even though thr_primary is Primary and thr_unread is unread!)
    updateSidebarPreferences({
      botWorkbenchInspectorOpen: true,
      botWorkbenchUi: {
        lastThreadByBot: { "m4:conductor-1": "thr_work" },
        draftByThread: {
          [makeBotWorkbenchThreadDraftKey("m4", "conductor-1", "thr_work")]: "persisted draft",
        },
        inspectorTabByBot: {},
        splitWidth: 1200,
      },
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      const mountWorkbench = async (threadIdParam?: string) => {
        let inst!: TestRenderer.ReactTestRenderer;
        await act(async () => {
          inst = TestRenderer.create(
            <BotWorkbenchScreen
              theme={TEST_THEME}
              layout={{ compact: false, width: 1280, height: 800, platform: "ios" } as never}
              host={{ id: "m4", label: "m4" } as never}
              params={{
                hostId: "m4",
                botId: "conductor-1",
                actorMemberId: "jerry",
                ...(threadIdParam ? { threadId: threadIdParam } : {}),
              }}
              navigation={{
                openWorkspace: () => {},
                openAgent: (target) => openAgentCalls.push(target),
              }}
            />,
          );
          await new Promise((r) => setTimeout(r, 25));
        });
        return inst;
      };

      // Explicit requestedThreadId overrides persisted lastThreadByBot (thr_work -> thr_primary)
      renderer = await mountWorkbench("thr_primary");
      const primaryInput = renderer.root.find(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.composerPlaceholder",
      );
      expect(primaryInput.props.value).toBe("");
      expect(
        renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_1").length,
      ).toBeGreaterThan(0);
      await act(async () => renderer!.unmount());
      renderer = null;

      // Restore lastThreadByBot back to thr_work after explicit open above, and verify stale/deleted falls back to Primary
      updateSidebarPreferences({
        botWorkbenchUi: {
          ...getSidebarPreferences().botWorkbenchUi,
          lastThreadByBot: { "m4:conductor-1": "thr_deleted_stale" },
        },
      });
      renderer = await mountWorkbench();
      expect(
        renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_1").length,
      ).toBeGreaterThan(0);
      expect(renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_2")).toHaveLength(
        0,
      );
      const fallbackComposer = renderer.root.find(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.composerPlaceholder",
      );
      expect(fallbackComposer.props.value).toBe("");
      const fallbackPicker = renderer.root.find(
        (n) =>
          typeof n.props?.onPress === "function" &&
          typeof n.props?.accessibilityLabel === "string" &&
          n.props.accessibilityLabel.startsWith("bots.threadPickerTriggerA11y"),
      );
      const visitText = (x: ReactTestInstance | string): string =>
        typeof x === "string" ? x : x.children.map(visitText).join("");
      expect(visitText(fallbackPicker)).toContain("Primary");
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:conductor-1"]).toBe(
        "thr_primary",
      );
      await act(async () => renderer!.unmount());
      renderer = null;

      // Re-seed lastThreadByBot to thr_work -> fresh mount without threadId restores thr_work (over Primary and thr_unread)
      updateSidebarPreferences({
        botWorkbenchUi: {
          ...getSidebarPreferences().botWorkbenchUi,
          lastThreadByBot: { "m4:conductor-1": "thr_work" },
        },
      });
      renderer = await mountWorkbench();

      // A + B: restored thr_work and its draft (did NOT jump to thr_unread)
      const textInput = renderer.root.find(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.composerPlaceholder",
      );
      expect(textInput.props.value).toBe("persisted draft");

      // Edit draft -> close -> reopen -> still present
      await act(async () => {
        textInput.props.onChangeText("updated draft before close");
      });
      // C: open unified Settings View, select Memory (persists inspectorTabByBot), then return to Chat
      const settingsBtn = renderer.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-btn",
      );
      await act(async () => {
        settingsBtn.props.onPress();
      });
      const memoryNav = renderer.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-nav-memory",
      );
      await act(async () => {
        memoryNav.props.onPress();
      });
      const backBtn = renderer.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-back-btn",
      );
      await act(async () => {
        backBtn.props.onPress();
      });
      // D: trigger split layout width persistence
      const splitContainer = renderer.root.findAll(
        (n) => typeof n.props?.onLayout === "function",
      )[0];
      await act(async () => {
        splitContainer!.props.onLayout({ nativeEvent: { layout: { width: 960, height: 760 } } });
      });

      await act(async () => renderer!.unmount());
      renderer = null;

      // Reopen workbench -> verify lastThread, draft, inspectorTab, and splitWidth persisted
      renderer = await mountWorkbench();
      const reopenedInput = renderer.root.find(
        (n) =>
          String(n.type) === "MockTextInput" && n.props?.placeholder === "bots.composerPlaceholder",
      );
      expect(reopenedInput.props.value).toBe("updated draft before close");
      expect(getSidebarPreferences().botWorkbenchUi.inspectorTabByBot["m4:conductor-1"]).toBe(
        "memory",
      );
      expect(getSidebarPreferences().botWorkbenchUi.splitWidth).toBe(960);

      // B: send message clears draft in state and persisted preferences
      const sendBtn = renderer.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => {
          const visit = (x: ReactTestInstance | string): string =>
            typeof x === "string" ? x : x.children.map(visit).join("");
          return visit(n).includes("bots.sendAction");
        });
      await act(async () => {
        await sendBtn!.props.onPress();
      });
      expect(sendMessageCalls[0]?.threadId).toBe("thr_work");
      expect(
        getSidebarPreferences().botWorkbenchUi.draftByThread[
          makeBotWorkbenchThreadDraftKey("m4", "conductor-1", "thr_work")
        ],
      ).toBeUndefined();

      // Redundant workbench composer control bar is omitted
      expect(
        renderer.root.findAll((n) => n.props?.testID === "bot-composer-controls"),
      ).toHaveLength(0);

      // P1.5: open native panel entry inside threadActionsOpen menu
      const moreBtn = renderer.root.find(
        (n) =>
          n.props?.accessibilityLabel === "bots.threadActionsMenu" &&
          n.parent?.props?.accessibilityLabel !== "bots.threadActionsMenu",
      );
      await act(async () => {
        moreBtn.props.onPress();
      });
      const openNativeBtn = renderer.root.find(
        (n) =>
          n.props?.testID === "bot-workbench-open-native-action" &&
          n.parent?.props?.testID !== "bot-workbench-open-native-action",
      );
      await act(async () => {
        openNativeBtn.props.onPress();
      });
      expect(openAgentCalls).toEqual([{ agentId: "ag_bot_2", serverId: "m4" }]);

      // LRU draft cap <= 50
      for (let i = 0; i < BOT_WORKBENCH_DRAFT_MAX_ENTRIES + 5; i += 1) {
        updateBotWorkbenchDraft(`m4:conductor-1:thr_${i}`, `draft-${i}`);
      }
      const drafts = getSidebarPreferences().botWorkbenchUi.draftByThread;
      expect(Object.keys(drafts)).toHaveLength(BOT_WORKBENCH_DRAFT_MAX_ENTRIES);
      expect(drafts["m4:conductor-1:thr_0"]).toBeUndefined();
      expect(drafts[`m4:conductor-1:thr_${BOT_WORKBENCH_DRAFT_MAX_ENTRIES + 4}`]).toBe(
        `draft-${BOT_WORKBENCH_DRAFT_MAX_ENTRIES + 4}`,
      );
      expect(collectNativeViolations(renderer.root)).toEqual([]);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("exposes topbar Set Primary action strictly for editable active human threads and syncs state immediately", async () => {
    setPlatformOs("ios");
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();

    const updateCalls: Array<Record<string, unknown>> = [];
    let canEdit = true;
    let threads: BotThreadSummary[] = [
      {
        threadId: "thr_primary",
        botId: "conductor-1",
        agentId: "ag_bot_1",
        title: "Primary Thread",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:00:00.000Z",
        lastActivityAt: "2026-12-17T01:00:00.000Z",
      },
      {
        threadId: "thr_work",
        botId: "conductor-1",
        agentId: "ag_bot_2",
        title: "Work Thread",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:10:00.000Z",
        lastActivityAt: "2026-12-17T02:00:00.000Z",
      },
      {
        threadId: "thr_del",
        botId: "conductor-1",
        agentId: "ag_bot_3",
        title: "Delegate · Audit",
        isPrimary: false,
        kind: "delegation",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:20:00.000Z",
        lastActivityAt: "2026-12-17T03:00:00.000Z",
      },
    ];
    let primaryAgentId: string | null = "ag_bot_1";

    const buildSummary = (): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        primaryAgentId,
      },
      canEdit,
      threads,
      activeThreadCount: threads.length,
    });

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async () => ({
        workspaceId: "ws_1",
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: () => {},
      getBot: async () => ({ found: true, summary: buildSummary() }),
      readBotBrain: async () => {
        const s = buildSummary();
        return {
          hostId: "m4",
          bot: s.bot,
          canEdit,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          skills: [],
          evolutionProposals: [],
          threads: s.threads,
          archivedThreads: [],
          recentRuns: [],
        };
      },
      updateBotThread: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        if (input.setPrimary !== undefined) {
          threads = threads.map((thr) => ({
            ...thr,
            isPrimary: input.setPrimary ? thr.threadId === input.threadId : false,
          }));
          const nextPrimary = threads.find((thr) => thr.threadId === input.threadId)!;
          primaryAgentId = input.setPrimary ? nextPrimary.agentId : null;
        }
        const updated = threads.find((thr) => thr.threadId === input.threadId)!;
        return { ok: true, thread: updated, activeThreads: threads, archivedThreads: [] };
      },
      markBotRead: async () => ({ ok: true, summary: buildSummary() }),
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      const mountWithThread = async (threadId: string) => {
        if (renderer) {
          await act(async () => renderer!.unmount());
          renderer = null;
        }
        await act(async () => {
          renderer = TestRenderer.create(
            <BotWorkbenchScreen
              theme={TEST_THEME}
              layout={{ compact: false, width: 1280, height: 800, platform: "ios" } as never}
              host={{ id: "m4", label: "m4" } as never}
              params={{
                hostId: "m4",
                botId: "conductor-1",
                threadId,
                actorMemberId: "jerry",
              }}
            />,
          );
          await new Promise((r) => setTimeout(r, 25));
        });
      };

      const openThreadActions = async () => {
        const moreBtn = renderer!.root.find(
          (n) =>
            n.props?.accessibilityLabel === "bots.threadActionsMenu" &&
            n.parent?.props?.accessibilityLabel !== "bots.threadActionsMenu",
        );
        await act(async () => {
          moreBtn.props.onPress();
        });
      };

      // 1. Non-primary human thread with canEdit=true -> enabled Set Primary -> sets primary & syncs lastThreadByBot
      await mountWithThread("thr_work");
      await openThreadActions();
      const setPrimaryBtn = renderer!.root.find(
        (n) =>
          n.props?.testID === "bot-workbench-set-primary-action" &&
          n.parent?.props?.testID !== "bot-workbench-set-primary-action",
      );
      expect(setPrimaryBtn.props.disabled).toBe(false);
      await act(async () => {
        await setPrimaryBtn.props.onPress();
      });
      expect(updateCalls).toContainEqual(
        expect.objectContaining({
          botId: "conductor-1",
          threadId: "thr_work",
          actorMemberId: "jerry",
          setPrimary: true,
        }),
      );
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:conductor-1"]).toBe(
        "thr_work",
      );
      expect(toastMocks.show).toHaveBeenCalledWith("bots.toastThreadPrimarySet", {
        variant: "success",
      });

      // 2. Active thread is now Primary -> action renders enabled as Unset Primary and clears primary on press
      await openThreadActions();
      const unsetBtn = renderer!.root.find(
        (n) =>
          n.props?.testID === "bot-workbench-set-primary-action" &&
          n.parent?.props?.testID !== "bot-workbench-set-primary-action",
      );
      expect(unsetBtn.props.disabled).toBe(false);
      await act(async () => {
        await unsetBtn.props.onPress();
      });
      expect(updateCalls).toContainEqual(
        expect.objectContaining({
          botId: "conductor-1",
          threadId: "thr_work",
          actorMemberId: "jerry",
          setPrimary: false,
        }),
      );
      expect(toastMocks.show).toHaveBeenCalledWith("bots.toastThreadPrimaryUnset", {
        variant: "success",
      });
      expect(primaryAgentId).toBeNull();
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      // 3. Non-human (delegation) thread -> Set Primary action visible and enabled
      await mountWithThread("thr_del");
      await openThreadActions();
      const delSetPrimaryBtn = renderer!.root.find(
        (n) =>
          n.props?.testID === "bot-workbench-set-primary-action" &&
          n.parent?.props?.testID !== "bot-workbench-set-primary-action",
      );
      expect(delSetPrimaryBtn.props.disabled).toBe(false);

      // 4. Read-only user (canEdit=false) on non-primary human thread -> Set Primary action hidden
      canEdit = false;
      await mountWithThread("thr_primary");
      await openThreadActions();
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-workbench-set-primary-action"),
      ).toHaveLength(0);
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("supports expanding long evolution proposals, differentiating profileTarget hints, and upgrading legacy learning prompts", async () => {
    setPlatformOs("ios");
    resetTeamCollabHostRegistry();
    const optimizeCalls: Array<Record<string, unknown>> = [];
    const updateBotCalls: Array<Record<string, unknown>> = [];

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      optimizeText: async (input) => {
        optimizeCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          optimizedText: "# Refined",
          summary: "Done",
          providerUsed: "claude",
          error: null,
        };
      },
      updateBot: async (input) => {
        updateBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });

    const legacyV2Prompt = [
      "Run a focused periodic learning cycle for bot 'Conductor' (conductor-1).",
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions.",
      "5. If you discover a repeatable SOP worth turning into a skill OR a rule improvement for AGENTS.md / SOUL.md / knowledge/ (and it does not conflict with memory/anti-preferences.md), submit it with bot_propose_evolution for user approval instead of editing protected files directly.",
    ].join("\n");

    const botWithLegacySched = {
      ...SAMPLE_BOT_SUMMARY.bot,
      scope: "personal" as const,
      memoryPolicy: {
        ...SAMPLE_BOT_SUMMARY.bot.memoryPolicy,
        mode: "local" as const,
        autoExtractMemory: false,
      },
      schedules: [
        {
          id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
          name: "Nightly Digest",
          kind: "cron" as const,
          intervalMinutes: 1440,
          cronExpr: "15 22 * * 1-5",
          quietHoursStart: "01:00",
          quietHoursEnd: "07:00",
          threadMode: "primary" as const,
          enabled: false,
          prompt: legacyV2Prompt,
        },
      ],
    };

    const longMarkdown = [
      "# Evolved Soul",
      "- Rule 1: Keep diffs focused.",
      "- Rule 2: Verify lint and typecheck.",
      "- Rule 3: Preserve user formatting.",
      "- Rule 4: Respect sandbox limits.",
      "- Rule 5: Never skip pack:check before tagging.",
      "- Rule 6: Report exact verification counts.",
    ].join("\n");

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
          React.createElement(BotInspectorPanels, {
            activeTab: "setup",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot: botWithLegacySched,
            actorMemberId: "jerry",
            canEdit: true,
            soulMarkdown: "# Soul",
            agentsMarkdown: "# Agents",
            userMarkdown: "# User Override",
            inheritedProfileScope: "member",
            inheritedProfileId: "jerry",
            inheritedProfileMarkdown: "# Shared Member Profile",
            coreMemoryMarkdown: "- Core",
            coreMemoryBytes: 6,
            memoryDocs: [],
            mcpTemplates: [],
            configuredSecretKeys: [],
            evolutionProposals: [
              {
                proposalId: "evo_long_1",
                botId: botWithLegacySched.id,
                target: "soul",
                skillId: null,
                title: "Comprehensive Soul Update",
                rationale: "Long markdown visibility",
                proposedMarkdown: longMarkdown,
                status: "pending",
                decisionNote: null,
                decidedByMemberId: null,
                createdAt: "2026-12-18T00:00:00.000Z",
                decidedAt: null,
              },
              {
                proposalId: "evo_user_1",
                botId: botWithLegacySched.id,
                target: "user_override",
                skillId: null,
                title: "Bot-Specific Output Format",
                rationale: "Applies only to this bot, not shared member profile.",
                proposedMarkdown: "# USER Override\nAlways output a 3-line summary first.",
                status: "pending",
                decisionNote: null,
                decidedByMemberId: null,
                createdAt: "2026-12-21T00:00:00.000Z",
                decidedAt: null,
              },
            ],
            onRefreshBrain: async () => {},
          }),
        );
      });

      expect(collectNativeViolations(renderer!.root)).toEqual([]);
      expect(collectLocalText(renderer!.root)).toContain("bots.evolutionExpandAction");
      await act(async () => {
        findAllBtns(renderer!.root, "bots.evolutionExpandAction")[0]!.props.onPress();
      });
      expect(collectLocalText(renderer!.root)).toContain("bots.evolutionCollapseAction");

      // Switch to Profile sub-tab -> verify user_override count badge + proposal card + shared vs bot USER.md optimizer
      expect(collectLocalText(renderer!.root)).toContain("bots.setupSegProfile (1)");
      await act(async () => {
        findAllBtns(renderer!.root, "bots.setupSegProfile")[0]!.props.onPress();
      });
      expect(collectLocalText(renderer!.root)).toContain("bots.evolutionTargetUserOverride");
      expect(collectLocalText(renderer!.root)).toContain("Bot-Specific Output Format");
      const profileOptBtns = findAllBtns(renderer!.root, "bots.aiOptimizeAction");
      expect(profileOptBtns).toHaveLength(2);
      await act(async () => {
        profileOptBtns[0]!.props.onPress();
        profileOptBtns[1]!.props.onPress();
      });
      const runBtns = findAllBtns(renderer!.root, "bots.aiOptimizeRun");
      expect(runBtns).toHaveLength(2);
      await act(async () => {
        await runBtns[0]!.props.onPress();
        await runBtns[1]!.props.onPress();
      });
      expect(optimizeCalls[0]?.contextHints).toEqual(
        expect.objectContaining({ profileTarget: "shared_member", profileId: "jerry" }),
      );
      expect(optimizeCalls[1]?.contextHints).toEqual(
        expect.objectContaining({ profileTarget: "bot_user_override" }),
      );

      // Re-render on memory tab -> legacy learning prompt hint + one-click upgrade
      await act(async () => {
        renderer!.update(
          React.createElement(BotInspectorPanels, {
            activeTab: "memory",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot: botWithLegacySched,
            actorMemberId: "jerry",
            canEdit: true,
            soulMarkdown: "# Soul",
            coreMemoryMarkdown: "- Core",
            coreMemoryBytes: 6,
            memoryDocs: [],
            mcpTemplates: [],
            configuredSecretKeys: [],
            onRefreshBrain: async () => {},
          }),
        );
      });
      expect(collectLocalText(renderer!.root)).toContain("bots.learningLegacyPromptHint");
      const upgradeBtn = findAllBtns(renderer!.root, "bots.learningRefreshPromptAction")[0];
      expect(upgradeBtn).toBeDefined();
      await act(async () => {
        await upgradeBtn!.props.onPress();
      });
      expect(updateBotCalls).toHaveLength(1);
      expect(updateBotCalls[0]!.memoryPolicy).toBeUndefined();
      const updatedSchedules = (updateBotCalls[0]!.schedules ?? []) as Array<{
        id: string;
        enabled: boolean;
        cronExpr?: string;
        quietHoursStart?: string;
        threadMode?: string;
        prompt: string;
      }>;
      const upgraded = updatedSchedules.find((s) => s.id === BOT_PERIODIC_LEARNING_SCHEDULE_ID)!;
      expect(upgraded.enabled).toBe(false);
      expect(upgraded.cronExpr).toBe("15 22 * * 1-5");
      expect(upgraded.quietHoursStart).toBe("01:00");
      expect(upgraded.threadMode).toBe("primary");
      expect(upgraded.prompt).toContain(
        `periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`,
      );

      // Re-enabling a custom-prompt schedule preserves the custom prompt in-place
      await enableBotPeriodicLearning({
        bot: {
          ...botWithLegacySched,
          schedules: [
            {
              ...botWithLegacySched.schedules[0]!,
              prompt: "Custom user learning prompt",
            },
          ],
        },
        actorMemberId: "jerry",
        hostEntry: reg.entry,
        locale: "en",
      });
      expect(updateBotCalls).toHaveLength(2);
      const reEnabled = (
        updateBotCalls[1]!.schedules as Array<{ enabled: boolean; prompt: string }>
      )[0]!;
      expect(reEnabled.enabled).toBe(true);
      expect(reEnabled.prompt).toBe("Custom user learning prompt");
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
    }
  });

  it("drops out-of-order handleSetPrimaryThread responses and stale 6s poll / markBotRead snapshots", async () => {
    setPlatformOs("ios");
    vi.useFakeTimers();
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();

    const deferred = <T,>() => {
      let resolve!: (val: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const initialThreads: BotThreadSummary[] = [
      {
        threadId: "thr_p1",
        botId: "conductor-1",
        agentId: "ag_1",
        title: "Primary One",
        isPrimary: true,
        kind: "human",
        unread: true,
        liveStatus: "unread",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:00:00.000Z",
        lastActivityAt: "2026-12-17T01:00:00.000Z",
      },
      {
        threadId: "thr_p2",
        botId: "conductor-1",
        agentId: "ag_2",
        title: "Topic Two",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:10:00.000Z",
        lastActivityAt: "2026-12-17T02:00:00.000Z",
      },
      {
        threadId: "thr_p3",
        botId: "conductor-1",
        agentId: "ag_3",
        title: "Topic Three",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:20:00.000Z",
        lastActivityAt: "2026-12-17T03:00:00.000Z",
      },
    ];

    let serverThreads = initialThreads.map((t) => ({ ...t }));
    let getBotCallCount = 0;
    const pollDef = deferred<{ found: boolean; summary: BotRuntimeSummary | null }>();
    const markReadDef = deferred<{ ok: boolean; summary: BotRuntimeSummary }>();
    const setPrimaryP2Def = deferred<{
      ok: boolean;
      thread: BotThreadSummary;
      activeThreads: BotThreadSummary[];
      archivedThreads: BotThreadSummary[];
    }>();
    const setPrimaryP3Def = deferred<{
      ok: boolean;
      thread: BotThreadSummary;
      activeThreads: BotThreadSummary[];
      archivedThreads: BotThreadSummary[];
    }>();

    const makeSummary = (threadsList: BotThreadSummary[]): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        primaryAgentId: threadsList.find((t) => t.isPrimary)?.agentId ?? "ag_1",
      },
      threads: threadsList,
      activeThreadCount: threadsList.length,
    });

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async () => ({
        workspaceId: "ws_1",
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBot: async () => {
        getBotCallCount += 1;
        // Call #1: initial mount; Call #2: 6s background poll held pending; Call #3+: loadData after setPrimary
        if (getBotCallCount === 2) {
          return pollDef.promise;
        }
        return { found: true, summary: makeSummary(serverThreads) };
      },
      readBotBrain: async () => {
        const s = makeSummary(serverThreads);
        return {
          hostId: "m4",
          bot: s.bot,
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          skills: [],
          evolutionProposals: [],
          threads: s.threads,
          archivedThreads: [],
          recentRuns: [],
        };
      },
      markBotRead: async () => markReadDef.promise,
      updateBotThread: async (input) => {
        if (input.threadId === "thr_p2") {
          return setPrimaryP2Def.promise;
        }
        return setPrimaryP3Def.promise;
      },
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "ios" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" }}
          />,
        );
        await vi.advanceTimersByTimeAsync(50);
      });

      // Advance 10_000ms so the background getBot poll (#2) AND initial markBotRead are both in-flight BEFORE setPrimary
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(getBotCallCount).toBe(2);

      const findUnique = (id: string) =>
        renderer!.root.findAll((n) => n.props?.testID === id && n.parent?.props?.testID !== id)[0];

      const pickerTrigger = renderer!.root.find(
        (n) =>
          typeof n.props?.onPress === "function" &&
          typeof n.props?.accessibilityLabel === "string" &&
          n.props.accessibilityLabel.startsWith("bots.threadPickerTriggerA11y"),
      );
      await act(async () => {
        pickerTrigger.props.onPress();
      });

      // Start #1: Set Primary -> thr_p2 (held pending)
      await act(async () => {
        findUnique("thread-row-more-thr_p2")!.props.onPress();
      });
      await act(async () => {
        void findUnique("thread-set-primary-thr_p2")!.props.onPress();
      });

      // Start #2 before #1 resolves: Set Primary -> thr_p3 (higher threadMutationSeqRef)
      await act(async () => {
        findUnique("thread-row-more-thr_p3")!.props.onPress();
      });
      await act(async () => {
        void findUnique("thread-set-primary-thr_p3")!.props.onPress();
      });

      // Resolve #2 FIRST (server final state has thr_p3 Primary)
      const p3List = initialThreads.map((t) => ({ ...t, isPrimary: t.threadId === "thr_p3" }));
      serverThreads = p3List;
      await act(async () => {
        setPrimaryP3Def.resolve({
          ok: true,
          thread: p3List[2]!,
          activeThreads: p3List,
          archivedThreads: [],
        });
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:conductor-1"]).toBe(
        "thr_p3",
      );

      // Now resolve #1 LATE with stale thr_p2 Primary -> MUST be discarded!
      const p2List = initialThreads.map((t) => ({ ...t, isPrimary: t.threadId === "thr_p2" }));
      await act(async () => {
        setPrimaryP2Def.resolve({
          ok: true,
          thread: p2List[1]!,
          activeThreads: p2List,
          archivedThreads: [],
        });
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:conductor-1"]).toBe(
        "thr_p3",
      );

      // Now resolve BOTH stale 6s poll AND stale markBotRead with initial thr_p1 Primary -> MUST be dropped by summaryEpochRef!
      const staleP1Summary = makeSummary(initialThreads);
      await act(async () => {
        pollDef.resolve({ found: true, summary: staleP1Summary });
        markReadDef.resolve({ ok: true, summary: staleP1Summary });
        await vi.advanceTimersByTimeAsync(20);
      });

      // Check UI state in ThreadPicker: thr_p3 MUST still be Primary (enabled with Unset label), thr_p1 & thr_p2 must NOT be Primary
      await act(async () => {
        findUnique("thread-row-more-thr_p3")!.props.onPress();
      });
      const p3Btn = findUnique("thread-set-primary-thr_p3");
      expect(p3Btn?.props.disabled).toBe(false);
      expect(collectTextContent(p3Btn!).join("")).toContain("bots.threadUnsetPrimaryAction");
      await act(async () => {
        findUnique("thread-row-more-thr_p1")!.props.onPress();
      });
      const p1Btn = findUnique("thread-set-primary-thr_p1");
      expect(p1Btn?.props.disabled).toBe(false);
      expect(collectTextContent(p1Btn!).join("")).toContain("bots.threadSetPrimaryAction");
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      vi.useRealTimers();
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("keeps prev selected thread on same-targetKey refresh and resets to new Bot Primary on botId switch", async () => {
    setPlatformOs("ios");
    const threadsByBot: Record<string, BotThreadSummary[]> = {
      "bot-a": [
        {
          threadId: "thr_a1",
          botId: "bot-a",
          agentId: "ag_a1",
          title: "Bot A Primary",
          isPrimary: true,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: "2026-12-17T00:00:00.000Z",
          lastActivityAt: "2026-12-17T01:00:00.000Z",
        },
        {
          threadId: "thr_a2",
          botId: "bot-a",
          agentId: "ag_a2",
          title: "Bot A Secondary",
          isPrimary: false,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: "2026-12-17T00:10:00.000Z",
          lastActivityAt: "2026-12-17T02:00:00.000Z",
        },
      ],
      "bot-b": [
        {
          threadId: "thr_b1",
          botId: "bot-b",
          agentId: "ag_b1",
          title: "Bot B Primary",
          isPrimary: true,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: "2026-12-17T00:00:00.000Z",
          lastActivityAt: "2026-12-17T01:00:00.000Z",
        },
        {
          threadId: "thr_b2",
          botId: "bot-b",
          agentId: "ag_b2",
          title: "Bot B Secondary",
          isPrimary: false,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: "2026-12-17T00:10:00.000Z",
          lastActivityAt: "2026-12-17T02:00:00.000Z",
        },
      ],
    };

    const makeBotSummary = (botId: string): BotRuntimeSummary => {
      const threads = threadsByBot[botId]!;
      return {
        ...SAMPLE_BOT_SUMMARY,
        bot: {
          ...SAMPLE_BOT_SUMMARY.bot,
          id: botId,
          name: botId === "bot-a" ? "Bot A" : "Bot B",
          primaryAgentId: threads[0]!.agentId,
        },
        threads,
        activeThreadCount: threads.length,
      };
    };

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async () => ({
        workspaceId: "ws_1",
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "m4",
        members: [],
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBot: async ({ botId }) => ({ found: true, summary: makeBotSummary(botId) }),
      readBotBrain: async ({ botId }) => {
        const s = makeBotSummary(botId);
        return {
          hostId: "m4",
          bot: s.bot,
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          skills: [],
          evolutionProposals: [],
          threads: s.threads,
          archivedThreads: [],
          recentRuns: [],
        };
      },
    });

    // Save lastThreadByBot for bot-b so we verify botId switch restores bot-b's saved thread without leaking bot-a's thread
    updateSidebarPreferences({
      botWorkbenchUi: {
        lastThreadByBot: { "m4:bot-b": "thr_b2" },
        draftByThread: {},
        inspectorTabByBot: {},
        splitWidth: 1200,
      },
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "ios" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: "bot-a", actorMemberId: "jerry" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_a1").length,
      ).toBeGreaterThan(0);

      // Select secondary thread thr_a2 on bot-a via ThreadPicker
      const pickerTrigger = renderer!.root.find(
        (n) =>
          typeof n.props?.onPress === "function" &&
          typeof n.props?.accessibilityLabel === "string" &&
          n.props.accessibilityLabel.startsWith("bots.threadPickerTriggerA11y"),
      );
      await act(async () => {
        pickerTrigger.props.onPress();
      });
      const rowA2 = renderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "Bot A Secondary",
      )[0]!;
      await act(async () => {
        rowA2.props.onPress();
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_a2").length,
      ).toBeGreaterThan(0);

      // Same-targetKey refresh via notifyTeamBotsChanged() MUST preserve prev (ag_a2)
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((r) => setTimeout(r, 240));
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_a2").length,
      ).toBeGreaterThan(0);

      // Switch botId to bot-b -> restores bot-b's saved thr_b2 (ag_b2), NOT keeping bot-a's thr_a2
      await act(async () => {
        renderer!.update(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "ios" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: "bot-b", actorMemberId: "jerry" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_b2").length,
      ).toBeGreaterThan(0);
      expect(renderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_a2")).toHaveLength(0);
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:bot-a"]).toBe("thr_a2");
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:bot-b"]).toBe("thr_b2");
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("hides raw tsk_ task IDs in BotWorkbenchScreen default Tasks inspector panel", async () => {
    setPlatformOs("ios");
    resetSidebarPreferencesForTests();
    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });

    const reg = registerTeamCollabHost({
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
        policies: {
          enforceWorktreeOnCreate: true,
          blockUnclaimedGitCommitPush: true,
          allowSharedLocalCheckoutCommit: false,
          retentionDays: 90,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: () => {},
      getBot: async () => ({ found: true, summary: SAMPLE_BOT_SUMMARY }),
      readBotBrain: async () => ({
        hostId: "m4",
        bot: SAMPLE_BOT_SUMMARY.bot,
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "",
        coreMemoryBytes: 0,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        skills: [],
        evolutionProposals: [],
        threads: SAMPLE_BOT_SUMMARY.threads,
        archivedThreads: [],
        recentRuns: [],
      }),
      listBotTasks: async () => ({
        hostId: "m4",
        tasks: [
          {
            taskId: "tsk_hidden_wb_1",
            rootTaskId: "tsk_hidden_wb_1",
            parentTaskId: null,
            title: "Ship clean task card",
            summary: "No machine IDs on screen",
            status: "pending",
            priority: "normal",
            ownerBotId: SAMPLE_BOT_SUMMARY.bot.id,
            ownerBotName: SAMPLE_BOT_SUMMARY.bot.name,
            requesterKind: "member",
            requesterId: "jerry",
            sourceThreadId: "thr_1",
            sourceAgentId: "ag_bot_1",
            sourceScheduleId: null,
            sourceTriggerRunId: null,
            openspecRef: null,
            blockedReason: null,
            acceptanceCriteria: [],
            autoCreated: false,
            autoCreateSource: null,
            startedAt: null,
            completedAt: null,
            createdAt: "2026-12-18T08:00:00.000Z",
            updatedAt: "2026-12-18T09:00:00.000Z",
            dependsOn: [],
            unmetDependencies: [],
            links: [],
            deliverables: [],
            executionSummary: {
              activeCount: 0,
              terminalCount: 0,
              failedCount: 0,
              lastTerminalAt: null,
              links: [],
            },
            driftState: "none",
            driftReason: null,
          },
        ],
        counts: {
          total: 1,
          active: 1,
          pending: 1,
          inProgress: 0,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 0,
          pendingConfirm: 0,
          waitingPermission: 0,
        },
        nextCursor: null,
      }),
    });

    const collectText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectText(child)))
        .join(" ");

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "ios" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: "conductor-1", actorMemberId: "jerry" }}
            navigation={{ openWorkspace: () => {}, openAgent: () => {} } as never}
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      const panel = renderer!.root.find((n) => n.props?.testID === "bot-tasks-panel");
      const text = collectText(panel);
      expect(text).toContain("Ship clean task card");
      expect(text).not.toContain("tsk_hidden_wb_1");
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("preserves existing schedule timezone when overwriting a schedule with the same id in BotSkillsTriggersPanels", async () => {
    resetTeamCollabHostRegistry();
    const updateBotCalls: Array<Record<string, unknown>> = [];
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      updateBot: async (input) => {
        updateBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });
    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join(" ");
    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotSkillsTriggersPanels, {
            activeTab: "triggers",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              schedules: [
                {
                  id: "weekly-audit",
                  name: "Weekly Audit",
                  kind: "cron",
                  intervalMinutes: 1440,
                  cronExpr: "0 9 * * 1",
                  timezone: "Asia/Shanghai",
                  prompt: "Old prompt",
                  threadMode: "dedicated",
                  enabled: true,
                },
              ],
            },
            actorMemberId: "jerry",
            canEdit: true,
            skills: [],
            configuredSecretKeys: [],
            recentRuns: [],
            onRefreshBrain: async () => {},
          }),
        );
      });

      const findInputByPlaceholder = (placeholder: string) =>
        renderer!.root.find(
          (n) => typeof n.props?.onChangeText === "function" && n.props.placeholder === placeholder,
        );

      await act(async () => {
        findInputByPlaceholder("bots.scheduleIdPlaceholder").props.onChangeText("weekly-audit");
        findInputByPlaceholder("bots.scheduleNamePlaceholder").props.onChangeText(
          "Weekly Audit Updated",
        );
        findInputByPlaceholder("bots.schedulePromptPlaceholder").props.onChangeText("New prompt");
      });

      const saveBtn = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("bots.addScheduleAction"));
      expect(saveBtn).toBeDefined();
      await act(async () => {
        await saveBtn!.props.onPress();
      });

      expect(updateBotCalls).toHaveLength(1);
      const savedSchedules = updateBotCalls[0]!.schedules as Array<{
        id: string;
        name: string;
        timezone?: string;
        prompt: string;
      }>;
      expect(savedSchedules).toEqual([
        expect.objectContaining({
          id: "weekly-audit",
          name: "Weekly Audit Updated",
          timezone: "Asia/Shanghai",
          prompt: "New prompt",
        }),
      ]);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
    }
  });

  it("renders schedule notify summary and submits selected notifyMemberIds and notifySeverity in BotSkillsTriggersPanels", async () => {
    resetTeamCollabHostRegistry();
    const updateBotCalls: Array<Record<string, unknown>> = [];
    const snapshot = {
      hostId: "m4",
      members: [
        {
          id: "jerry",
          name: "Jerry",
          email: "jerry@acme.example",
          teams: ["core"],
          enabled: true,
        },
        {
          id: "alice",
          name: "Alice",
          email: "alice@acme.example",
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
    };
    const reg = registerTeamCollabHost({
      hostId: "m4",
      latestSnapshot: snapshot,
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => snapshot,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      updateBot: async (input) => {
        updateBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });
    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join(" ");
    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotSkillsTriggersPanels, {
            activeTab: "triggers",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              schedules: [
                {
                  id: "morning-patrol",
                  name: "Morning Patrol",
                  kind: "cron",
                  intervalMinutes: 60,
                  cronExpr: "0 9 * * 1-5",
                  prompt: "Patrol status",
                  threadMode: "dedicated",
                  notifyMemberIds: ["jerry"],
                  notifySeverity: "warning",
                  enabled: true,
                },
              ],
            },
            actorMemberId: "jerry",
            canEdit: true,
            skills: [],
            configuredSecretKeys: [],
            recentRuns: [],
            onRefreshBrain: async () => {},
          }),
        );
      });

      expect(collectNativeViolations(renderer!.root)).toEqual([]);
      expect(collectLocalText(renderer!.root)).toContain("bots.scheduleNotifySummary");

      const findBtn = (label: string) =>
        renderer!.root
          .findAll((n) => n.type === Pressable && typeof n.props?.onPress === "function")
          .find((n) => collectLocalText(n).includes(label));
      const findInputByPlaceholder = (placeholder: string) =>
        renderer!.root.find(
          (n) => typeof n.props?.onChangeText === "function" && n.props.placeholder === placeholder,
        );

      await act(async () => {
        findBtn("Jerry (@jerry)")!.props.onPress();
        findBtn("Alice (@alice)")!.props.onPress();
        findBtn("bots.scheduleNotifySeverityUrgent")!.props.onPress();
      });

      // Same bot.id refresh preserves in-progress notify draft
      await act(async () => {
        renderer!.update(
          React.createElement(BotSkillsTriggersPanels, {
            activeTab: "triggers",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              updatedAt: "2026-12-20T01:00:00.000Z",
              schedules: [
                {
                  id: "morning-patrol",
                  name: "Morning Patrol",
                  kind: "cron",
                  intervalMinutes: 60,
                  cronExpr: "0 9 * * 1-5",
                  prompt: "Patrol status",
                  threadMode: "dedicated",
                  notifyMemberIds: ["jerry"],
                  notifySeverity: "warning",
                  enabled: true,
                },
              ],
            },
            actorMemberId: "jerry",
            canEdit: true,
            skills: [],
            configuredSecretKeys: [],
            recentRuns: [],
            onRefreshBrain: async () => {},
          }),
        );
      });

      expect(findBtn("Jerry (@jerry)")!.props.accessibilityState?.selected).toBe(true);
      expect(findBtn("Alice (@alice)")!.props.accessibilityState?.selected).toBe(true);
      expect(findBtn("bots.scheduleNotifySeverityUrgent")!.props.accessibilityState?.selected).toBe(
        true,
      );

      await act(async () => {
        findInputByPlaceholder("bots.scheduleIdPlaceholder").props.onChangeText("alert-patrol");
        findInputByPlaceholder("bots.scheduleNamePlaceholder").props.onChangeText("Alert Patrol");
        findInputByPlaceholder("bots.schedulePromptPlaceholder").props.onChangeText("Check alerts");
      });

      await act(async () => {
        await findBtn("bots.addScheduleAction")!.props.onPress();
      });

      expect(updateBotCalls).toHaveLength(1);
      const savedSchedules = updateBotCalls[0]!.schedules as Array<{
        id: string;
        notifyMemberIds?: string[];
        notifySeverity?: string;
      }>;
      const added = savedSchedules.find((s) => s.id === "alert-patrol");
      expect(added).toEqual(
        expect.objectContaining({
          id: "alert-patrol",
          notifyMemberIds: ["jerry", "alice"],
          notifySeverity: "urgent",
        }),
      );

      // Switching to a different bot.id resets notify draft
      await act(async () => {
        findBtn("Jerry (@jerry)")!.props.onPress();
        findBtn("bots.scheduleNotifySeverityWarning")!.props.onPress();
      });
      expect(findBtn("Jerry (@jerry)")!.props.accessibilityState?.selected).toBe(true);
      expect(
        findBtn("bots.scheduleNotifySeverityWarning")!.props.accessibilityState?.selected,
      ).toBe(true);

      await act(async () => {
        renderer!.update(
          React.createElement(BotSkillsTriggersPanels, {
            activeTab: "triggers",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              id: "other-bot",
              name: "Other Bot",
              schedules: [],
            },
            actorMemberId: "jerry",
            canEdit: true,
            skills: [],
            configuredSecretKeys: [],
            recentRuns: [],
            onRefreshBrain: async () => {},
          }),
        );
      });
      expect(findBtn("Jerry (@jerry)")!.props.accessibilityState?.selected).toBe(false);
      expect(
        findBtn("bots.scheduleNotifySeverityWarning")!.props.accessibilityState?.selected,
      ).toBe(false);
      expect(findBtn("bots.scheduleNotifySeverityInfo")!.props.accessibilityState?.selected).toBe(
        true,
      );
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
    }
  });

  it("renders linked tasks strip, subtasks-active pill, ready-to-archive banner actions, tasks_completed badge, auto-reopen switchback, and Guardrails auto-archive chips", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    updateSidebarPreferences({ defaultMemberId: "jerry", botWorkbenchInspectorOpen: true });

    const ts = "2026-12-18T10:00:00.000Z";
    const bot = {
      ...SAMPLE_BOT_SUMMARY.bot,
      id: "bot-lc-1",
      name: "LifecycleBot",
      primaryAgentId: "ag_lc_ready",
      guardrails: {
        ...SAMPLE_BOT_SUMMARY.bot.guardrails,
        taskAutoArchiveHours: null,
      },
    };
    const updateThreadCalls: Array<Record<string, unknown>> = [];
    const updateBotCalls: Array<Record<string, unknown>> = [];
    let isArchivedReopened = false;

    const makeThreads = () => {
      const active: Array<Record<string, unknown>> = [
        {
          threadId: "thr_lc_ready",
          botId: bot.id,
          agentId: "ag_lc_ready",
          title: "Cutover",
          isPrimary: false,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: ts,
          lastActivityAt: ts,
          taskSummary: {
            totalCount: 5,
            activeCount: 0,
            terminalCount: 5,
            allTasksTerminal: true,
            readyToArchive: true,
            cooldownBaseAt: ts,
            cooldownHours: 24,
            autoArchiveAt: new Date(Date.now() + 2 * 3_600_000 + 15 * 60_000).toISOString(),
            autoArchivePausedReason: null,
            directTasks: [1, 2, 3, 4, 5].map((i) => ({
              taskId: `tsk_lc_${i}`,
              title: `Task ${i}`,
              status: "done" as const,
              ownerBotId: bot.id,
              isDirect: true,
            })),
          },
        },
        {
          threadId: "thr_lc_sub",
          botId: bot.id,
          agentId: "ag_lc_sub",
          title: "Subtask Active",
          isPrimary: true,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: ts,
          lastActivityAt: ts,
          taskSummary: {
            totalCount: 2,
            activeCount: 1,
            terminalCount: 1,
            allTasksTerminal: false,
            readyToArchive: false,
            cooldownBaseAt: null,
            cooldownHours: 24,
            autoArchiveAt: null,
            autoArchivePausedReason: null,
            directTasks: [
              {
                taskId: "tsk_lc_root_done",
                title: "Parent Done",
                status: "done" as const,
                ownerBotId: bot.id,
                isDirect: true,
              },
            ],
          },
        },
      ];
      const archived: Array<Record<string, unknown>> = [
        {
          threadId: "thr_lc_arch",
          botId: bot.id,
          agentId: "ag_lc_arch",
          title: "Auto Completed",
          isPrimary: false,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: ts,
          lastActivityAt: ts,
          archivedAt: ts,
          archivedReason: "tasks_completed",
        },
      ];
      if (isArchivedReopened) {
        const reopened = archived.shift()!;
        active.push({ ...reopened, archivedAt: null, archivedReason: null });
      }
      return { active, archived };
    };

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async () => ({ ok: true, workspaceId: "ws", owner: null }) as never,
      fetchSnapshot: async () => ({}) as never,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBot: async () => {
        const { active } = makeThreads();
        return {
          found: true,
          summary: {
            ...SAMPLE_BOT_SUMMARY,
            bot,
            threads: active,
            canEdit: true,
          },
        } as never;
      },
      readBotBrain: async () => {
        const { active, archived } = makeThreads();
        return {
          bot,
          hostId: "m4",
          avatarDataUri: null,
          soulMarkdown: "",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          skills: [],
          evolutionProposals: [],
          recentRuns: [],
          threads: active,
          archivedThreads: archived,
          canEdit: true,
        } as never;
      },
      updateBotThread: async (input) => {
        updateThreadCalls.push(input as unknown as Record<string, unknown>);
        const { active, archived } = makeThreads();
        return {
          ok: true,
          thread: active[0],
          activeThreads: active,
          archivedThreads: archived,
        } as never;
      },
      updateBot: async (input) => {
        updateBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, bot } as never;
      },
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
        nextCursor: null,
      }),
    });

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "web" },
            params: {
              hostId: "m4",
              botId: bot.id,
              threadId: "thr_lc_ready",
              actorMemberId: "jerry",
            },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
      });

      const hasTestId = (id: string) =>
        wbRenderer!.root.findAll((n) => n.props?.testID === id).length > 0;
      const pressTestId = async (id: string) => {
        const node = wbRenderer!.root.findAll(
          (n) => n.props?.testID === id && typeof n.props?.onPress === "function",
        )[0]!;
        await act(async () => {
          await node.props.onPress();
        });
      };

      // Linked tasks strip caps at 4 + overflow chip
      expect(hasTestId("bot-workbench-linked-tasks-strip")).toBe(true);
      expect(hasTestId("bot-workbench-linked-task-tsk_lc_1")).toBe(true);
      expect(hasTestId("bot-workbench-linked-task-tsk_lc_5")).toBe(false);
      expect(hasTestId("bot-workbench-linked-tasks-overflow")).toBe(true);

      // Ready-to-archive banner with archive now & pin to keep actions
      expect(hasTestId("bot-workbench-ready-to-archive-banner")).toBe(true);
      await pressTestId("bot-workbench-archive-now-btn");
      await pressTestId("bot-workbench-pin-keep-btn");
      expect(
        updateThreadCalls.some((c) => c.threadId === "thr_lc_ready" && c.archived === true),
      ).toBe(true);
      expect(
        updateThreadCalls.some((c) => c.threadId === "thr_lc_ready" && c.pinned === true),
      ).toBe(true);

      // Switch to thread with terminal direct task but active subtask -> shows neutral pill
      await act(async () => wbRenderer!.unmount());
      wbRenderer = null;
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "web" },
            params: { hostId: "m4", botId: bot.id, threadId: "thr_lc_sub", actorMemberId: "jerry" },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(hasTestId("bot-workbench-subtasks-active-pill")).toBe(true);

      // Opening requestedThreadId that is soft-archived enters preview mode with tasks_completed badge
      await act(async () => wbRenderer!.unmount());
      wbRenderer = null;
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "web" },
            params: {
              hostId: "m4",
              botId: bot.id,
              threadId: "thr_lc_arch",
              actorMemberId: "jerry",
            },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      const textBefore = JSON.stringify(wbRenderer!.toJSON());
      expect(textBefore).toContain("bots.threadTasksCompletedBadge");
      expect(textBefore).toContain("bots.restoreThreadAction");

      // Subsequent refresh where thread moved back into active threads exits archived preview automatically
      isArchivedReopened = true;
      await act(async () => {
        notifyBotTasksChanged();
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      const textAfter = JSON.stringify(wbRenderer!.toJSON());
      expect(textAfter).not.toContain("bots.threadTasksCompletedBadge");

      // Guardrails card chip test via BotSkillsTriggersPanels
      let panelRenderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        panelRenderer = TestRenderer.create(
          React.createElement(BotSkillsTriggersPanels, {
            activeTab: "triggers",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot,
            actorMemberId: "jerry",
            canEdit: true,
            skills: [],
            configuredSecretKeys: [],
            recentRuns: [],
            onRefreshBrain: async () => {},
          }),
        );
      });
      await act(async () => {
        const chip = panelRenderer.root.findAll(
          (n) =>
            n.props?.testID === "bot-guardrail-auto-archive-72" &&
            typeof n.props?.onPress === "function",
        )[0]!;
        chip.props.onPress();
      });
      const textOf = (node: ReactTestInstance): string =>
        node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
      await act(async () => {
        await panelRenderer.root
          .findAll((n) => n.type === Pressable && n.props?.accessibilityRole === "button")
          .find((n) => textOf(n).includes("bots.saveGuardrailsAction"))!
          .props.onPress();
      });
      expect(
        (updateBotCalls[0]?.guardrails as { taskAutoArchiveHours?: number | null })
          ?.taskAutoArchiveHours,
      ).toBe(72);
      await act(async () => panelRenderer.unmount());
    } finally {
      if (wbRenderer) {
        await act(async () => wbRenderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("M3: polling summary clears stale taskSummary and missing pending switch threadId does not hijack later refreshes", async () => {
    const ts = "2026-12-20T00:00:00.000Z";
    const bot = SAMPLE_BOT_SUMMARY.bot;
    let pollClearedSummary = false;
    let addSecondThread = false;
    let wbRenderer!: TestRenderer.ReactTestRenderer;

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
      openBotWorkbench: () => {},
      getBot: async () => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          threads: [
            {
              threadId: "thr_m3_main",
              botId: bot.id,
              agentId: "ag_m3_main",
              title: "M3 Main",
              isPrimary: true,
              kind: "human",
              createdByMemberId: "jerry",
              createdAt: ts,
              lastActivityAt: ts,
              ...(pollClearedSummary
                ? {}
                : {
                    taskSummary: {
                      totalCount: 1,
                      activeCount: 0,
                      terminalCount: 1,
                      allTasksTerminal: true,
                      readyToArchive: false,
                      cooldownBaseAt: ts,
                      cooldownHours: 24,
                      autoArchiveAt: null,
                      autoArchivePausedReason: null,
                      directTasks: [
                        {
                          taskId: "tsk_m3_stale",
                          title: "Stale Linked Task",
                          status: "done" as const,
                          ownerBotId: bot.id,
                          isDirect: true,
                        },
                      ],
                    },
                  }),
            },
          ],
        },
      }),
      readBotBrain: async () => ({
        bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "",
        agentsMarkdown: "",
        userMarkdown: "",
        coreMemoryMarkdown: "",
        coreMemoryBytes: 0,
        memoryDocs: [],
        knowledgeDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: [
          {
            threadId: "thr_m3_main",
            botId: bot.id,
            agentId: "ag_m3_main",
            title: "M3 Main",
            isPrimary: true,
            kind: "human",
            createdByMemberId: "jerry",
            createdAt: ts,
            lastActivityAt: ts,
            taskSummary: {
              totalCount: 1,
              activeCount: 0,
              terminalCount: 1,
              allTasksTerminal: true,
              readyToArchive: false,
              cooldownBaseAt: ts,
              cooldownHours: 24,
              autoArchiveAt: null,
              autoArchivePausedReason: null,
              directTasks: [
                {
                  taskId: "tsk_m3_stale",
                  title: "Stale Linked Task",
                  status: "done" as const,
                  ownerBotId: bot.id,
                  isDirect: true,
                },
              ],
            },
          },
          ...(addSecondThread
            ? [
                {
                  threadId: "thr_m3_missing",
                  botId: bot.id,
                  agentId: "ag_m3_missing",
                  title: "Recreated Thread",
                  isPrimary: false,
                  kind: "human" as const,
                  createdByMemberId: "jerry",
                  createdAt: ts,
                  lastActivityAt: ts,
                },
              ]
            : []),
        ],
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
      listBotTasks: async () => ({
        hostId: "m4",
        tasks: [
          {
            taskId: "tsk_m3_jump",
            rootTaskId: "tsk_m3_jump",
            parentTaskId: null,
            title: "Jump To Missing",
            summary: "",
            status: "in_progress",
            priority: "normal",
            ownerBotId: bot.id,
            ownerBotName: bot.name,
            requesterKind: "member",
            requesterId: "jerry",
            sourceThreadId: "thr_m3_missing",
            sourceThread: {
              threadId: "thr_m3_missing",
              botId: bot.id,
              title: "Missing Thread",
              kind: "human",
              isPrimary: false,
              pinned: false,
              lifecycleState: "active",
              archivedAt: null,
              archivedReason: null,
              autoArchiveAt: null,
              relation: "source",
            },
            linkedThreads: [
              {
                threadId: "thr_m3_missing",
                botId: bot.id,
                title: "Missing Thread",
                kind: "human",
                isPrimary: false,
                pinned: false,
                lifecycleState: "active",
                archivedAt: null,
                archivedReason: null,
                autoArchiveAt: null,
                relation: "source",
              },
            ],
            sourceAgentId: null,
            sourceScheduleId: null,
            sourceTriggerRunId: null,
            openspecRef: null,
            blockedReason: null,
            acceptanceCriteria: [],
            autoCreated: false,
            autoCreateSource: null,
            startedAt: null,
            completedAt: null,
            createdAt: ts,
            updatedAt: ts,
            dependsOn: [],
            unmetDependencies: [],
            links: [],
            deliverables: [],
            executionSummary: {
              activeCount: 0,
              terminalCount: 0,
              failedCount: 0,
              lastTerminalAt: null,
              links: [],
            },
            driftState: "none",
            driftReason: null,
          },
        ],
        counts: {
          total: 1,
          active: 1,
          pending: 1,
          inProgress: 0,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 0,
          pendingConfirm: 0,
          waitingPermission: 0,
        },
        nextCursor: null,
      }),
    });

    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "web" },
            params: { hostId: "m4", botId: bot.id, actorMemberId: "jerry", inspectorTab: "tasks" },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(JSON.stringify(wbRenderer.toJSON())).toContain("Stale Linked Task");

      // Polling getBot returns summary.threads without taskSummary -> clears stale Linked tasks strip
      pollClearedSummary = true;
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      expect(JSON.stringify(wbRenderer.toJSON())).not.toContain("Stale Linked Task");

      // Switch Tasks panel to All Threads since tsk_m3_jump belongs to thr_m3_missing
      const allThreadsBtn = wbRenderer.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-tasks-thread-scope-all",
      );
      await act(async () => {
        allThreadsBtn.props.onPress();
      });

      // Clicking missing thread fails cleanly and clears pendingSwitchThreadIdRef so later refresh does NOT hijack selection
      expect(
        wbRenderer.root.findAll((n) => n.props?.testID === "bot-task-linked-thread-tsk_m3_jump"),
      ).toHaveLength(0);
      const openMissingBtn = wbRenderer.root.findAll(
        (n) =>
          n.type === Pressable && n.props?.testID === "bot-tasks-thread-group-open-thr_m3_missing",
      )[0]!;
      await act(async () => {
        openMissingBtn.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      addSecondThread = true;
      await act(async () => {
        notifyBotTasksChanged();
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      // Active thread header must remain M3 Main (not hijacked to Recreated Thread)
      const triggerBtn = wbRenderer.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-thread-picker-trigger",
      )[0];
      if (triggerBtn) {
        expect(JSON.stringify(triggerBtn.children)).toContain("M3 Main");
        expect(JSON.stringify(triggerBtn.children)).not.toContain("Recreated Thread");
      } else {
        expect(JSON.stringify(wbRenderer.toJSON())).not.toContain("Recreated Thread");
      }
    } finally {
      if (wbRenderer) {
        await act(async () => wbRenderer.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("shows hidden bot banner in BotWorkbenchScreen, unhides via updateBot(hidden=false), and hides action for read-only viewers", async () => {
    resetSidebarPreferencesForTests();
    let currentBotHidden = true;
    const updateCalls: Array<Record<string, unknown>> = [];
    const makeSummary = (hidden: boolean, canEdit: boolean): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      canEdit,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "bg-wb-bot",
        name: "BG Workbench Bot",
        scope: "team",
        hidden,
      },
    });
    let canEditMode = true;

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
      openBotWorkbench: () => {},
      getBot: async () => ({ found: true, summary: makeSummary(currentBotHidden, canEditMode) }),
      readBotBrain: async () => ({
        bot: makeSummary(currentBotHidden, canEditMode).bot,
        hostId: "m4",
        canEdit: canEditMode,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "",
        coreMemoryBytes: 0,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: SAMPLE_BOT_SUMMARY.threads,
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
      updateBot: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        if (input.hidden !== undefined) {
          currentBotHidden = Boolean(input.hidden);
        }
        return { ok: true, summary: makeSummary(currentBotHidden, canEditMode) };
      },
    });

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: "bg-wb-bot", actorMemberId: "jerry" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-hidden-banner").length,
      ).toBeGreaterThan(0);
      const unhideBtn = wbRenderer!.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-unhide-btn",
      )[0]!;
      await act(async () => {
        await unhideBtn.props.onPress();
      });

      expect(updateCalls).toEqual([{ botId: "bg-wb-bot", actorMemberId: "jerry", hidden: false }]);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-hidden-banner"),
      ).toHaveLength(0);

      // Read-only viewer sees banner WITHOUT unhide button
      await act(async () => wbRenderer!.unmount());
      wbRenderer = null;
      currentBotHidden = true;
      canEditMode = false;
      await act(async () => {
        wbRenderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: "bg-wb-bot", actorMemberId: "alice" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-hidden-banner").length,
      ).toBeGreaterThan(0);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-unhide-btn"),
      ).toHaveLength(0);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("resets unhiding state when switching bots and ignores stale unhide completion", async () => {
    setPlatformOs("web");
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();

    const hiddenState: Record<string, boolean> = {
      "bg-bot-a": true,
      "bg-bot-b": true,
    };
    const makeSummary = (id: string, hidden: boolean): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      hostId: "m4",
      canEdit: true,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id,
        name: id === "bg-bot-a" ? "BG Bot A" : "BG Bot B",
        shortName: id === "bg-bot-a" ? "BGA" : "BGB",
        scope: "team",
        hidden,
      },
    });

    type DeferredUpdate = {
      promise: Promise<{ ok: boolean; summary: BotRuntimeSummary }>;
      resolve: (val: { ok: boolean; summary: BotRuntimeSummary }) => void;
    };
    const createDeferred = (): DeferredUpdate => {
      let resolve!: (val: { ok: boolean; summary: BotRuntimeSummary }) => void;
      const promise = new Promise<{ ok: boolean; summary: BotRuntimeSummary }>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };
    const deferredByBot: Record<string, DeferredUpdate> = {
      "bg-bot-a": createDeferred(),
      "bg-bot-b": createDeferred(),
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
      getBot: async (input) => ({
        found: true,
        summary: makeSummary(input.botId, Boolean(hiddenState[input.botId])),
      }),
      readBotBrain: async (input) => ({
        hostId: "m4",
        bot: makeSummary(input.botId, Boolean(hiddenState[input.botId])).bot,
        canEdit: true,
        soulMarkdown: "",
        agentsMarkdown: "",
        coreMemoryMarkdown: "",
        coreMemoryBytes: 0,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: SAMPLE_BOT_SUMMARY.threads,
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
      updateBot: async (input) => deferredByBot[input.botId]!.promise,
    });

    const getUnhideBtn = (root: TestRenderer.ReactTestInstance) =>
      root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-unhide-btn",
      )[0];

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: "bg-bot-a", actorMemberId: "jerry" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // Start unhiding Bot A and keep request pending
      const unhideBtnA = getUnhideBtn(wbRenderer!.root)!;
      expect(Boolean(unhideBtnA.props.disabled)).toBe(false);
      await act(async () => {
        void unhideBtnA.props.onPress();
      });
      expect(getUnhideBtn(wbRenderer!.root)!.props.disabled).toBe(true);

      // Switch to Bot B while Bot A's unhide request is still in flight
      await act(async () => {
        wbRenderer!.update(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: "bg-bot-b", actorMemberId: "jerry" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // Bot B's unhide button must be immediately enabled
      const unhideBtnB = getUnhideBtn(wbRenderer!.root)!;
      expect(Boolean(unhideBtnB.props.disabled)).toBe(false);

      // Trigger Bot B's unhide request (pending -> disabled), then settle stale Bot A request
      await act(async () => {
        void unhideBtnB.props.onPress();
      });
      expect(getUnhideBtn(wbRenderer!.root)!.props.disabled).toBe(true);

      hiddenState["bg-bot-a"] = false;
      await act(async () => {
        deferredByBot["bg-bot-a"]!.resolve({
          ok: true,
          summary: makeSummary("bg-bot-a", false),
        });
        await new Promise((r) => setTimeout(r, 20));
      });

      // Stale Bot A resolution must NOT affect Bot B's loading state or hidden banner
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-hidden-banner").length,
      ).toBeGreaterThan(0);
      expect(getUnhideBtn(wbRenderer!.root)!.props.disabled).toBe(true);

      // Resolving Bot B clears its hidden banner cleanly
      hiddenState["bg-bot-b"] = false;
      await act(async () => {
        deferredByBot["bg-bot-b"]!.resolve({
          ok: true,
          summary: makeSummary("bg-bot-b", false),
        });
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-hidden-banner"),
      ).toHaveLength(0);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("syncs unified activeTaskCount across inspector toggle and tabs, enforces 820px split threshold, and keeps outlineStyle web-only", async () => {
    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join("");

    const botA = { ...SAMPLE_BOT_SUMMARY.bot, id: "sync-bot-a", name: "Sync A" };
    const botB = { ...SAMPLE_BOT_SUMMARY.bot, id: "sync-bot-b", name: "Sync B" };
    const makeSummary = (bot: typeof botA, activeTaskCount: number) => ({
      ...SAMPLE_BOT_SUMMARY,
      bot,
      activeTaskCount,
      threads: [
        {
          ...SAMPLE_BOT_SUMMARY.threads[0]!,
          botId: bot.id,
          threadId: `thr_${bot.id}`,
        },
      ],
    });
    const makeBrain = (bot: typeof botA) => ({
      bot,
      hostId: "m4",
      canEdit: true,
      soulMarkdown: "# Soul",
      coreMemoryMarkdown: "",
      coreMemoryBytes: 0,
      memoryDocs: [],
      mcpTemplates: [],
      configuredSecretKeys: [],
      threads: makeSummary(bot, 0).threads,
      archivedThreads: [],
      evolutionProposals: [],
      skills: [],
      recentRuns: [],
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
      getBot: async ({ botId }) => ({
        found: true,
        summary: botId === botA.id ? makeSummary(botA, 3) : makeSummary(botB, 0),
      }),
      readBotBrain: async ({ botId }) =>
        (botId === botA.id ? makeBrain(botA) : makeBrain(botB)) as never,
      listBotTasks: async (input) => {
        const targetBotId = input?.botId;
        return {
          hostId: "m4",
          tasks: [],
          counts: {
            total: targetBotId === botA.id ? 5 : 0,
            active: targetBotId === botA.id ? 3 : 0,
            pending: 0,
            inProgress: targetBotId === botA.id ? 3 : 0,
            waiting: 0,
            blocked: 0,
            done: 0,
            cancelled: 0,
            driftAlert: 0,
            pendingConfirm: 0,
            waitingPermission: 0,
            receivedActive: targetBotId === botA.id ? 3 : 0,
            outboundActive: targetBotId === botA.id ? 5 : 0,
          },
          nextCursor: null,
        };
      },
    });

    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    const origOs = Platform.OS;
    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      expect(DESKTOP_OVERLAY_INSPECTOR_MAX_WIDTH).toBe(820);
      Object.defineProperty(Platform, "OS", { configurable: true, writable: true, value: "web" });

      await act(async () => {
        wbRenderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: botA.id, actorMemberId: "jerry", inspectorTab: "tasks" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const toggleA = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle",
      );
      const drawerHeaderA = wbRenderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-tasks-drawer-header",
      );
      expect(collectLocalText(toggleA)).toContain("bots.tabTasks (3)");
      expect(collectLocalText(drawerHeaderA)).toContain("bots.tabTasks (3)");
      expect(
        (StyleSheet.flatten(toggleA.props.style) as Record<string, unknown>).outlineStyle,
      ).toBe("none");

      const countCloseBtns = () =>
        wbRenderer!.root.findAll(
          (n) =>
            typeof n.props?.onPress === "function" &&
            n.props?.accessibilityLabel === "bots.tasksDrawerCloseA11y" &&
            n.parent?.props?.accessibilityLabel !== "bots.tasksDrawerCloseA11y",
        );
      const splitContainer = wbRenderer!.root.findAll(
        (n) => typeof n.props?.onLayout === "function",
      )[0]!;
      await act(async () => {
        splitContainer.props.onLayout({ nativeEvent: { layout: { width: 820, height: 760 } } });
      });
      expect(countCloseBtns().length).toBe(1);
      await act(async () => {
        splitContainer.props.onLayout({ nativeEvent: { layout: { width: 819, height: 760 } } });
      });
      expect(countCloseBtns().length).toBe(2);

      // Switching to bot B resets liveActiveTaskCount and shows pure Tasks label when count is 0
      Object.defineProperty(Platform, "OS", { configurable: true, writable: true, value: "ios" });
      await act(async () => {
        wbRenderer!.update(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "ios" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: botB.id, actorMemberId: "jerry", inspectorTab: "tasks" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      const toggleB = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle",
      );
      const drawerHeaderB = wbRenderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-tasks-drawer-header",
      );
      expect(collectLocalText(toggleB)).toContain("bots.tabTasks");
      expect(collectLocalText(toggleB)).not.toContain("bots.tabTasks (");
      expect(collectLocalText(drawerHeaderB)).toContain("bots.tabTasks");
      expect(collectLocalText(drawerHeaderB)).not.toContain("bots.tabTasks (");
      expect(
        (StyleSheet.flatten(toggleB.props.style) as Record<string, unknown>).outlineStyle,
      ).toBeUndefined();
    } finally {
      Object.defineProperty(Platform, "OS", { configurable: true, writable: true, value: origOs });
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("clears stale liveActiveTaskCount when BotTasksPanel is unmounted and fresh summary arrives via reload, poll, or markBotRead", async () => {
    vi.useFakeTimers();
    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join("");

    const bot = { ...SAMPLE_BOT_SUMMARY.bot, id: "stale-count-bot", name: "Stale Count Bot" };
    let currentSummaryActiveCount = 3;
    let currentUnread = false;
    let markReadReturnActiveCount = 0;
    const markReadCalls: number[] = [];

    const makeSummary = (activeTaskCount: number, unread: boolean) => ({
      ...SAMPLE_BOT_SUMMARY,
      bot,
      activeTaskCount,
      unreadCount: unread ? 1 : 0,
      status: unread ? ("unread" as const) : ("idle" as const),
      threads: [
        {
          ...SAMPLE_BOT_SUMMARY.threads[0]!,
          botId: bot.id,
          threadId: "thr_stale_main",
          unread,
          liveStatus: unread ? ("unread" as const) : ("idle" as const),
          lastTurnCompletedAt: unread ? "2026-12-22T12:00:00.000Z" : "2026-12-22T11:00:00.000Z",
        },
      ],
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
      openBotWorkbench: () => {},
      getBot: async () => ({
        found: true,
        summary: makeSummary(currentSummaryActiveCount, currentUnread),
      }),
      readBotBrain: async () =>
        ({
          bot,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: makeSummary(currentSummaryActiveCount, currentUnread).threads,
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }) as never,
      markBotRead: async () => {
        markReadCalls.push(1);
        currentUnread = false;
        currentSummaryActiveCount = markReadReturnActiveCount;
        return { ok: true, summary: makeSummary(markReadReturnActiveCount, false) };
      },
      listBotTasks: async () => ({
        hostId: "m4",
        tasks: [],
        counts: {
          total: 5,
          active: 3,
          pending: 0,
          inProgress: 3,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 0,
          pendingConfirm: 0,
          waitingPermission: 0,
          receivedActive: 3,
          outboundActive: 5,
        },
        nextCursor: null,
      }),
    });

    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    const flushAsync = async (ms = 50) => {
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ms);
        await Promise.resolve();
      });
    };

    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: bot.id, actorMemberId: "jerry", inspectorTab: "tasks" }}
          />,
        );
      });
      await flushAsync();

      const getToggleText = () =>
        collectLocalText(
          wbRenderer!.root.find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle",
          ),
        );
      expect(getToggleText()).toContain("bots.tabTasks (3)");

      // Close Inspector -> BotTasksPanel unmounts; before reload, keep Tasks (3) without jarring jump
      await act(async () => {
        wbRenderer!.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle")
          .props.onPress();
      });
      expect(wbRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-panel")).toHaveLength(
        0,
      );
      expect(getToggleText()).toContain("bots.tabTasks (3)");

      // Reload via notifyBotTasksChanged with activeTaskCount: 0 -> clears stale liveActiveTaskCount
      currentSummaryActiveCount = 0;
      await act(async () => {
        notifyBotTasksChanged();
      });
      await flushAsync(240);
      expect(getToggleText()).toContain("bots.tabTasks");
      expect(getToggleText()).not.toContain("bots.tabTasks (");

      // Reload with activeTaskCount: 3, then re-open Tasks drawer -> syncs back to Tasks (3)
      currentSummaryActiveCount = 3;
      await act(async () => {
        notifyBotTasksChanged();
      });
      await flushAsync(240);
      await act(async () => {
        wbRenderer!.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle")
          .props.onPress();
      });
      await flushAsync();
      expect(getToggleText()).toContain("bots.tabTasks (3)");

      // Open Settings View (BotTasksPanel unmounts), then return to Chat and close Tasks drawer so BotTasksPanel stays unmounted
      await act(async () => {
        wbRenderer!.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-btn")
          .props.onPress();
      });
      await flushAsync();
      expect(wbRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-panel")).toHaveLength(
        0,
      );
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-back-btn",
          )
          .props.onPress();
      });
      await flushAsync();
      await act(async () => {
        wbRenderer!.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle")
          .props.onPress();
      });
      await flushAsync();
      expect(wbRenderer!.root.findAll((n) => n.props?.testID === "bot-tasks-panel")).toHaveLength(
        0,
      );

      // 6s poll with unchanged count=3 keeps Tasks (3)
      await flushAsync(6_000);
      expect(getToggleText()).toContain("bots.tabTasks (3)");

      // 6s poll with changed count=1 clears stale liveActiveTaskCount -> shows Tasks (1)
      currentSummaryActiveCount = 1;
      await flushAsync(6_000);
      expect(getToggleText()).toContain("bots.tabTasks (1)");

      // Re-open Tasks drawer to re-sync Tasks (3), then close drawer -> unread poll triggers markBotRead returning count=0
      currentSummaryActiveCount = 3;
      await act(async () => {
        wbRenderer!.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle")
          .props.onPress();
      });
      await flushAsync();
      expect(getToggleText()).toContain("bots.tabTasks (3)");
      await act(async () => {
        wbRenderer!.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle")
          .props.onPress();
      });
      await flushAsync();

      currentSummaryActiveCount = 1;
      currentUnread = true;
      markReadReturnActiveCount = 0;
      await flushAsync(10_000);
      await flushAsync();
      expect(markReadCalls.length).toBeGreaterThanOrEqual(1);
      expect(getToggleText()).toContain("bots.tabTasks");
      expect(getToggleText()).not.toContain("bots.tabTasks (");
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      vi.useRealTimers();
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("enforces compact Context Ribbon priority, model drift dismissal memory, primary/sub tab centering, and soft keyboard collapse", async () => {
    setPlatformOs("ios");
    resetSidebarPreferencesForTests();
    expect(enLocale.bots.threadModelDriftSwitchCompact).toBe("Switch");
    expect(zhCNLocale.bots.threadModelDriftSwitchCompact).toBe("切新话题");

    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join("");

    let currentScope: "personal" | "team" = "team";
    let currentHidden = false;
    let currentPaused = false;
    let currentConfiguredModel = "gemini-4-neon";
    let currentActiveThreadId = "thr_pri_drift";
    let currentTaskSummary: BotThreadSummary["taskSummary"] = undefined;
    let currentArchivedThreads: BotThreadSummary[] = [];
    const activeThreadsBase = (): BotThreadSummary[] => [
      {
        threadId: "thr_pri_drift",
        botId: "mobile-chrome-bot",
        agentId: "ag_mc_1",
        title: "Drift A",
        isPrimary: true,
        createdByMemberId: "jerry",
        createdAt: "2026-12-22T00:00:00.000Z",
        lastActivityAt: "2026-12-22T00:00:00.000Z",
        liveStatus: "idle",
        liveProvider: "opencode",
        liveModel: "opencode/subq-savant-1.4-free",
        taskSummary: currentTaskSummary,
      },
      {
        threadId: "thr_pri_drift_2",
        botId: "mobile-chrome-bot",
        agentId: "ag_mc_2",
        title: "Drift B",
        isPrimary: false,
        createdByMemberId: "jerry",
        createdAt: "2026-12-22T00:01:00.000Z",
        lastActivityAt: "2026-12-22T00:01:00.000Z",
        liveStatus: "idle",
        liveProvider: "opencode",
        liveModel: "opencode/subq-savant-1.4-free",
      },
    ];

    const buildBot = () => ({
      ...SAMPLE_BOT_SUMMARY.bot,
      id: "mobile-chrome-bot",
      name: "Mobile Chrome Bot",
      scope: currentScope,
      hidden: currentHidden,
      provider: "antigravity",
      model: currentConfiguredModel,
      guardrails: {
        ...SAMPLE_BOT_SUMMARY.bot.guardrails,
        dailyBudgetUsd: 5,
        pausedByGuardrail: currentPaused,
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
      listProviders: async () => [
        {
          provider: "antigravity",
          label: "Antigravity",
          available: true,
          models: ["gemini-4-neon", "gemini-4-hydrogen"],
          modelOptions: [
            { id: "gemini-4-neon", label: "Gemini 4 Neon" },
            { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
          ],
        },
        {
          provider: "opencode",
          label: "OpenCode",
          available: true,
          models: ["opencode/subq-savant-1.4-free"],
          modelOptions: [{ id: "opencode/subq-savant-1.4-free", label: "SubQ Savant" }],
        },
      ],
      getBot: async () => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          bot: buildBot(),
          activeTaskCount: 3,
          driftAlertTaskCount: 1,
          threads: activeThreadsBase(),
        },
      }),
      readBotBrain: async () =>
        ({
          bot: buildBot(),
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: activeThreadsBase(),
          archivedThreads: currentArchivedThreads,
          evolutionProposals: [
            {
              proposalId: "evo_s1",
              botId: "mobile-chrome-bot",
              target: "soul",
              skillId: null,
              title: "S1",
              rationale: "R",
              proposedMarkdown: "# S1",
              status: "pending",
              decisionNote: null,
              decidedByMemberId: null,
              createdAt: "2026-12-22T00:00:00.000Z",
              decidedAt: null,
            },
            {
              proposalId: "evo_k1",
              botId: "mobile-chrome-bot",
              target: "knowledge",
              skillId: null,
              title: "K1",
              rationale: "R",
              proposedMarkdown: "# K1",
              status: "pending",
              decisionNote: null,
              decidedByMemberId: null,
              createdAt: "2026-12-22T00:00:00.000Z",
              decidedAt: null,
            },
          ],
          skills: [],
          recentRuns: [],
          guardrailStatus: {
            dailySpentUsd: 0.75,
            dailyBudgetUsd: 5,
            autoRunsLastHour: 0,
            maxAutoRunsPerHour: 10,
            pausedByGuardrail: currentPaused,
            pauseReason: currentPaused ? "budget" : null,
          },
        }) as never,
      listBotTasks: async () => ({
        hostId: "m4",
        tasks: [],
        counts: {
          total: 3,
          active: 3,
          pending: 0,
          inProgress: 3,
          waiting: 0,
          blocked: 0,
          done: 0,
          cancelled: 0,
          driftAlert: 1,
          pendingConfirm: 0,
          waitingPermission: 0,
          receivedActive: 3,
          outboundActive: 0,
        },
        nextCursor: null,
      }),
    });

    const kbListeners = new Map<string, Array<(event?: unknown) => void>>();
    const addListenerSpy = vi
      .spyOn(Keyboard, "addListener")
      .mockImplementation((eventName, handler) => {
        const cb = handler as (event?: unknown) => void;
        const list = kbListeners.get(eventName) ?? [];
        list.push(cb);
        kbListeners.set(eventName, list);
        return {
          remove: () => {
            const cur = kbListeners.get(eventName) ?? [];
            kbListeners.set(
              eventName,
              cur.filter((fn) => fn !== cb),
            );
          },
        } as never;
      });

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    const mountOrRefresh = async (
      threadId = currentActiveThreadId,
      platform: "ios" | "web" = "ios",
    ) => {
      currentActiveThreadId = threadId;
      const el = (
        <BotWorkbenchScreen
          theme={TEST_THEME}
          host={{ id: "m4", label: "m4" } as never}
          layout={{ compact: true, platform, width: 390, height: 844 } as never}
          params={{
            hostId: "m4",
            botId: "mobile-chrome-bot",
            threadId,
            actorMemberId: "jerry",
          }}
        />
      );
      const nodeMock = () => ({
        setAttribute: vi.fn(),
        removeAttribute: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        scrollLeft: 0,
        scrollTop: 0,
      });
      if (!wbRenderer) {
        await act(async () => {
          wbRenderer = TestRenderer.create(el, { createNodeMock: nodeMock });
          await new Promise((r) => setTimeout(r, 30));
        });
      } else {
        await act(async () => {
          wbRenderer!.update(el);
          notifyTeamBotsChanged();
          await new Promise((r) => setTimeout(r, 240));
        });
      }
    };

    const hasTestId = (id: string) =>
      wbRenderer!.root.findAll((n) => n.props?.testID === id).length > 0;

    try {
      // A. Team attribution hint is moved into avatar overview modal, NOT rendered as top banner; Model Drift shows as sole ribbon
      await mountOrRefresh("thr_pri_drift", "ios");
      expect(collectLocalText(wbRenderer!.root)).not.toContain("bots.teamAttributionHint");
      expect(hasTestId("bot-workbench-model-drift-ribbon")).toBe(true);
      expect(hasTestId("bot-workbench-compact-more-drift-dot")).toBe(false);

      // Verify team attribution hint inside overview modal
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-compact-avatar-btn",
          )
          .props.onPress();
      });
      expect(hasTestId("bot-workbench-overview-team-hint")).toBe(true);
      await act(async () => {
        wbRenderer!.root
          .findAll((n) => n.props?.title === "Mobile Chrome Bot" && n.props?.open === true)[0]!
          .props.onOpenChange(false);
      });

      // B. Dismiss Model Drift per (threadId + configuredSummary); switching to another drifted thread still shows ribbon;
      // returning to dismissed thread stays hidden; changing configured model makes it reappear
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) =>
              n.type === Pressable && n.props?.testID === "bot-workbench-model-drift-dismiss-btn",
          )
          .props.onPress();
      });
      expect(hasTestId("bot-workbench-model-drift-ribbon")).toBe(false);
      expect(hasTestId("bot-workbench-compact-more-drift-dot")).toBe(false);

      await mountOrRefresh("thr_pri_drift_2", "ios");
      expect(hasTestId("bot-workbench-model-drift-ribbon")).toBe(true);

      await mountOrRefresh("thr_pri_drift", "ios");
      expect(hasTestId("bot-workbench-model-drift-ribbon")).toBe(false);

      currentConfiguredModel = "gemini-4-hydrogen";
      await mountOrRefresh("thr_pri_drift", "ios");
      expect(hasTestId("bot-workbench-model-drift-ribbon")).toBe(true);

      // C. Linked tasks (Priority 3) replaces Model Drift ribbon and surfaces drift dot on '⋯'; uses List icon instead of text label
      currentTaskSummary = {
        totalCount: 1,
        activeCount: 1,
        terminalCount: 0,
        allTasksTerminal: false,
        readyToArchive: false,
        cooldownBaseAt: null,
        cooldownHours: 24,
        autoArchiveAt: null,
        autoArchivePausedReason: null,
        directTasks: [
          {
            taskId: "tsk_mob_1",
            title: "Mobile task",
            status: "in_progress",
            ownerBotId: "mobile-chrome-bot",
            isDirect: true,
          },
        ],
      };
      await mountOrRefresh("thr_pri_drift", "ios");
      expect(hasTestId("bot-workbench-linked-tasks-strip")).toBe(true);
      expect(hasTestId("bot-workbench-model-drift-ribbon")).toBe(false);
      expect(hasTestId("bot-workbench-compact-more-drift-dot")).toBe(true);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.accessibilityLabel === "icon:List").length,
      ).toBeGreaterThan(0);
      expect(collectLocalText(wbRenderer!.root)).not.toContain("bots.threadLinkedTasksLabel");

      // D. Ready-to-archive (Priority 2) hides linkedTasksStrip & Model Drift
      currentTaskSummary = {
        ...currentTaskSummary,
        activeCount: 0,
        terminalCount: 1,
        allTasksTerminal: true,
        readyToArchive: true,
        autoArchiveAt: "2026-12-23T00:00:00.000Z",
      };
      await mountOrRefresh("thr_pri_drift", "ios");
      expect(hasTestId("bot-workbench-ready-to-archive-banner")).toBe(true);
      expect(hasTestId("bot-workbench-linked-tasks-strip")).toBe(false);
      expect(hasTestId("bot-workbench-model-drift-ribbon")).toBe(false);
      expect(hasTestId("bot-workbench-archive-now-btn")).toBe(true);
      expect(hasTestId("bot-workbench-pin-keep-btn")).toBe(true);

      // E. Blocking (Priority 1) overrides Ready-to-archive (hidden -> paused -> archived)
      currentHidden = true;
      await mountOrRefresh("thr_pri_drift", "ios");
      expect(hasTestId("bot-workbench-hidden-banner")).toBe(true);
      expect(hasTestId("bot-workbench-ready-to-archive-banner")).toBe(false);

      currentPaused = true;
      await mountOrRefresh("thr_pri_drift", "ios");
      expect(collectLocalText(wbRenderer!.root)).toContain("bots.pausedAutoOnlyCompactBanner");
      expect(hasTestId("bot-workbench-hidden-banner")).toBe(false);

      currentArchivedThreads = [
        {
          threadId: "thr_pri_arch",
          botId: "mobile-chrome-bot",
          agentId: "ag_mc_arch",
          title: "Archived Thread",
          isPrimary: false,
          createdByMemberId: "jerry",
          createdAt: "2026-12-20T00:00:00.000Z",
          lastActivityAt: "2026-12-20T00:00:00.000Z",
          archivedAt: "2026-12-21T00:00:00.000Z",
          archivedReason: "user",
        },
      ];
      await mountOrRefresh("thr_pri_arch", "ios");
      expect(collectLocalText(wbRenderer!.root)).toContain("bots.threadArchivedBanner");
      expect(hasTestId("bot-workbench-ready-to-archive-banner")).toBe(false);

      // F. Keyboard show hides primary tabs & context ribbon while keeping 44pt control bar; hide restores
      expect(hasTestId("bot-workbench-mobile-primary-tabs")).toBe(true);
      expect(hasTestId("bot-workbench-compact-context-ribbon")).toBe(true);
      await act(async () => {
        (kbListeners.get("keyboardDidShow") ?? []).forEach((fn) => fn());
      });
      expect(hasTestId("bot-workbench-compact-control-bar")).toBe(true);
      expect(hasTestId("bot-workbench-mobile-primary-tabs")).toBe(false);
      expect(hasTestId("bot-workbench-compact-context-ribbon")).toBe(false);
      await act(async () => {
        (kbListeners.get("keyboardDidHide") ?? []).forEach((fn) => fn());
      });
      expect(hasTestId("bot-workbench-mobile-primary-tabs")).toBe(true);
      expect(hasTestId("bot-workbench-compact-context-ribbon")).toBe(true);

      // G. Compact top bar keeps Chat | Tasks (3) + gear icon with pending evolution dot (no More tab)
      expect(
        collectLocalText(
          wbRenderer!.root.find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-tab-tasks",
          ),
        ),
      ).toContain("bots.tabTasks (3)");
      expect(hasTestId("bot-workbench-mobile-tasks-drift-dot")).toBe(true);
      expect(hasTestId("bot-workbench-mobile-tab-more")).toBe(false);
      expect(hasTestId("bot-workbench-mobile-settings-btn")).toBe(true);
      expect(hasTestId("bot-workbench-mobile-settings-evolution-dot")).toBe(true);

      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-settings-btn",
          )
          .props.onPress();
      });
      expect(hasTestId("bot-workbench-settings-view")).toBe(true);
      expect(hasTestId("bot-workbench-settings-mobile-nav")).toBe(true);
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-nav-runtime",
          )
          .props.onPress();
      });
      expect(
        wbRenderer!.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-nav-runtime",
        ).props.accessibilityState,
      ).toEqual({ selected: true });
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-back-btn",
          )
          .props.onPress();
      });
      expect(hasTestId("bot-workbench-mobile-primary-tabs")).toBe(true);

      // H. platform: "web" does not subscribe Keyboard.addListener
      addListenerSpy.mockClear();
      await mountOrRefresh("thr_pri_drift", "web");
      expect(addListenerSpy).not.toHaveBeenCalled();

      // I. Missing Keyboard.addListener degrades safely without throwing
      addListenerSpy.mockRestore();
      const origAddListener = Keyboard.addListener;
      Object.defineProperty(Keyboard, "addListener", {
        configurable: true,
        writable: true,
        value: undefined,
      });
      try {
        await mountOrRefresh("thr_pri_drift", "ios");
        expect(hasTestId("bot-workbench-compact-control-bar")).toBe(true);
      } finally {
        Object.defineProperty(Keyboard, "addListener", {
          configurable: true,
          writable: true,
          value: origAddListener,
        });
      }
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("preserves unsaved SOUL/AGENTS/MEMORY drafts per bot across tab switches, drawer close/reopen, and bot switches while disabling clean Save", async () => {
    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join("");
    const botA = { ...SAMPLE_BOT_SUMMARY.bot, id: "draft-bot-a", name: "Draft A" };
    const botB = { ...SAMPLE_BOT_SUMMARY.bot, id: "draft-bot-b", name: "Draft B" };
    let soulA = "# Soul A";
    let agentsA = "# Agents A";
    let coreA = "# Memory A";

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
      getBot: async ({ botId }) => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          bot: botId === botA.id ? botA : botB,
          threads: [
            {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              botId,
              threadId: `thr_${botId}`,
            },
          ],
        },
      }),
      readBotBrain: async ({ botId }) =>
        ({
          bot: botId === botA.id ? botA : botB,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: botId === botA.id ? soulA : "# Soul B",
          agentsMarkdown: botId === botA.id ? agentsA : "# Agents B",
          coreMemoryMarkdown: botId === botA.id ? coreA : "# Memory B",
          coreMemoryBytes: 8,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: [
            {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              botId,
              threadId: `thr_${botId}`,
            },
          ],
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }) as never,
      saveBotBrain: async (input) => {
        if (input.botId === botA.id) {
          if (typeof input.soulMarkdown === "string") soulA = input.soulMarkdown;
          if (typeof input.agentsMarkdown === "string") agentsA = input.agentsMarkdown;
          if (typeof input.coreMemoryMarkdown === "string") coreA = input.coreMemoryMarkdown;
        }
        return { ok: true } as never;
      },
    });

    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: botA.id, actorMemberId: "jerry", inspectorTab: "setup" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      const getSaveBtn = (id: string) =>
        wbRenderer!.root.find((n) => n.type === Pressable && n.props?.testID === id);
      const getMultiline = () =>
        wbRenderer!.root.findAll(
          (n) => typeof n.props?.onChangeText === "function" && n.props?.multiline === true,
        )[0]!;

      // Clean SOUL.md Save is disabled
      expect(getSaveBtn("bot-inspector-save-soul").props.disabled).toBe(true);
      await act(async () => {
        getMultiline().props.onChangeText("# Soul A DIRTY");
      });
      expect(getSaveBtn("bot-inspector-save-soul").props.disabled).toBe(false);

      // Edit AGENTS.md
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) =>
              typeof n.props?.onPress === "function" &&
              collectLocalText(n).includes("bots.setupSegAgents"),
          )
          .props.onPress();
      });
      expect(getSaveBtn("bot-inspector-save-agents").props.disabled).toBe(true);
      await act(async () => {
        getMultiline().props.onChangeText("# Agents A DIRTY");
      });
      expect(getSaveBtn("bot-inspector-save-agents").props.disabled).toBe(false);

      // Edit MEMORY.md
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-nav-memory",
          )
          .props.onPress();
      });
      expect(getSaveBtn("bot-inspector-save-memory").props.disabled).toBe(true);
      await act(async () => {
        getMultiline().props.onChangeText("# Memory A DIRTY");
      });
      expect(getSaveBtn("bot-inspector-save-memory").props.disabled).toBe(false);

      // Return to Chat and reopen Settings View -> MEMORY draft preserved
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-back-btn",
          )
          .props.onPress();
      });
      await act(async () => {
        wbRenderer!.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-btn")
          .props.onPress();
      });
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-nav-memory",
          )
          .props.onPress();
      });
      expect(getMultiline().props.value).toBe("# Memory A DIRTY");

      // Switch to Bot B -> isolated, shows Bot B's clean state
      await act(async () => {
        wbRenderer!.update(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: botB.id, actorMemberId: "jerry", inspectorTab: "setup" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(getMultiline().props.value).toBe("# Soul B");
      expect(getSaveBtn("bot-inspector-save-soul").props.disabled).toBe(true);

      // Switch back to Bot A -> SOUL, AGENTS, MEMORY drafts all intact!
      await act(async () => {
        wbRenderer!.update(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: botA.id, actorMemberId: "jerry", inspectorTab: "setup" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(getMultiline().props.value).toBe("# Soul A DIRTY");
      await act(async () => {
        await getSaveBtn("bot-inspector-save-soul").props.onPress();
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(soulA).toBe("# Soul A DIRTY");
      expect(getSaveBtn("bot-inspector-save-soul").props.disabled).toBe(true);

      await act(async () => {
        wbRenderer!.root
          .find(
            (n) =>
              typeof n.props?.onPress === "function" &&
              collectLocalText(n).includes("bots.setupSegAgents"),
          )
          .props.onPress();
      });
      expect(getMultiline().props.value).toBe("# Agents A DIRTY");

      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-settings-nav-memory",
          )
          .props.onPress();
      });
      expect(getMultiline().props.value).toBe("# Memory A DIRTY");
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("does not clear Bot B dirty SOUL.md draft or lock Bot B Save when Bot A save resolves after switching bots", async () => {
    const botA = { ...SAMPLE_BOT_SUMMARY.bot, id: "race-bot-a", name: "Race A" };
    const botB = { ...SAMPLE_BOT_SUMMARY.bot, id: "race-bot-b", name: "Race B" };
    let soulA = "# Soul A";
    const soulB = "# Soul B";
    let resolveSaveA!: (value: { ok: true }) => void;
    const saveADeferred = new Promise<{ ok: true }>((resolve) => {
      resolveSaveA = resolve;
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
      getBot: async ({ botId }) => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          bot: botId === botA.id ? botA : botB,
          threads: [
            {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              botId,
              threadId: `thr_${botId}`,
            },
          ],
        },
      }),
      readBotBrain: async ({ botId }) =>
        ({
          bot: botId === botA.id ? botA : botB,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: botId === botA.id ? soulA : soulB,
          agentsMarkdown: "",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: [
            {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              botId,
              threadId: `thr_${botId}`,
            },
          ],
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }) as never,
      saveBotBrain: async (input) => {
        if (input.botId === botA.id) {
          const result = await saveADeferred;
          if (typeof input.soulMarkdown === "string") soulA = input.soulMarkdown;
          return result as never;
        }
        return { ok: true } as never;
      },
    });

    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      const renderBot = async (botId: string) => {
        await act(async () => {
          const node = (
            <BotWorkbenchScreen
              theme={TEST_THEME}
              layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
              host={{ id: "m4", label: "m4" } as never}
              params={{ hostId: "m4", botId, actorMemberId: "jerry", inspectorTab: "setup" }}
            />
          );
          if (wbRenderer) {
            wbRenderer.update(node);
          } else {
            wbRenderer = TestRenderer.create(node);
          }
          await new Promise((r) => setTimeout(r, 40));
        });
      };
      const getSaveBtn = () =>
        wbRenderer!.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-inspector-save-soul",
        );
      const getMultiline = () =>
        wbRenderer!.root.findAll(
          (n) => typeof n.props?.onChangeText === "function" && n.props?.multiline === true,
        )[0]!;

      // Create dirty draft on Bot B first
      await renderBot(botB.id);
      await act(async () => {
        getMultiline().props.onChangeText("# Soul B DIRTY");
      });
      expect(getSaveBtn().props.disabled).toBe(false);

      // Switch to Bot A, edit SOUL.md, and trigger save (remains pending)
      await renderBot(botA.id);
      await act(async () => {
        getMultiline().props.onChangeText("# Soul A SAVED");
      });
      let savePromise!: Promise<unknown>;
      await act(async () => {
        savePromise = getSaveBtn().props.onPress() as Promise<unknown>;
        await Promise.resolve();
      });

      // Switch to Bot B while Bot A save is still pending: B must NOT be locked
      await renderBot(botB.id);
      expect(getMultiline().props.value).toBe("# Soul B DIRTY");
      expect(getSaveBtn().props.disabled).toBe(false);

      // Resolve Bot A save: Bot B dirty draft must stay intact and Save stays enabled
      await act(async () => {
        resolveSaveA({ ok: true });
        await savePromise;
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(getMultiline().props.value).toBe("# Soul B DIRTY");
      expect(getSaveBtn().props.disabled).toBe(false);

      // Switch back to Bot A: committed draft is cleared and persisted value shows
      await renderBot(botA.id);
      expect(soulA).toBe("# Soul A SAVED");
      expect(getMultiline().props.value).toBe("# Soul A SAVED");
      expect(getSaveBtn().props.disabled).toBe(true);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("does not clear Bot B dirty MEMORY.md draft when Bot A foldBotMemory resolves after switching bots", async () => {
    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join("");
    const botA = { ...SAMPLE_BOT_SUMMARY.bot, id: "fold-bot-a", name: "Fold A" };
    const botB = { ...SAMPLE_BOT_SUMMARY.bot, id: "fold-bot-b", name: "Fold B" };
    let resolveFoldA!: (value: { foldedFiles: string[]; appendedLines: number }) => void;
    const foldADeferred = new Promise<{ foldedFiles: string[]; appendedLines: number }>(
      (resolve) => {
        resolveFoldA = resolve;
      },
    );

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
      getBot: async ({ botId }) => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          bot: botId === botA.id ? botA : botB,
          threads: [
            {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              botId,
              threadId: `thr_${botId}`,
            },
          ],
        },
      }),
      readBotBrain: async ({ botId }) =>
        ({
          bot: botId === botA.id ? botA : botB,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "",
          agentsMarkdown: "",
          coreMemoryMarkdown: botId === botA.id ? "# Mem A" : "# Mem B",
          coreMemoryBytes: 7,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: [
            {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              botId,
              threadId: `thr_${botId}`,
            },
          ],
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }) as never,
      foldBotMemory: async () => (await foldADeferred) as never,
    });

    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      const renderBot = async (botId: string) => {
        await act(async () => {
          const node = (
            <BotWorkbenchScreen
              theme={TEST_THEME}
              layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
              host={{ id: "m4", label: "m4" } as never}
              params={{ hostId: "m4", botId, actorMemberId: "jerry", inspectorTab: "memory" }}
            />
          );
          if (wbRenderer) {
            wbRenderer.update(node);
          } else {
            wbRenderer = TestRenderer.create(node);
          }
          await new Promise((r) => setTimeout(r, 40));
        });
      };
      const getMemoryInput = () =>
        wbRenderer!.root.findAll(
          (n) => typeof n.props?.onChangeText === "function" && n.props?.multiline === true,
        )[0]!;
      const getSaveMemBtn = () =>
        wbRenderer!.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-inspector-save-memory",
        );

      await renderBot(botB.id);
      await act(async () => {
        getMemoryInput().props.onChangeText("# Mem B DIRTY");
      });
      expect(getSaveMemBtn().props.disabled).toBe(false);

      await renderBot(botA.id);
      const foldBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && collectLocalText(n).includes("bots.memoryFoldAction"),
      );
      await act(async () => {
        foldBtn.props.onPress();
        await Promise.resolve();
      });

      await renderBot(botB.id);
      expect(getMemoryInput().props.value).toBe("# Mem B DIRTY");
      expect(getSaveMemBtn().props.disabled).toBe(false);

      await act(async () => {
        resolveFoldA({ foldedFiles: ["daily/2026-12-22.md"], appendedLines: 2 });
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(getMemoryInput().props.value).toBe("# Mem B DIRTY");
      expect(getSaveMemBtn().props.disabled).toBe(false);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("preserves newer same-bot SOUL.md edits made while an earlier save is still pending", async () => {
    const botA = { ...SAMPLE_BOT_SUMMARY.bot, id: "inflight-bot-a", name: "Inflight A" };
    let soulA = "# Soul A init";
    let resolveV1!: (value: { ok: true }) => void;
    const v1Deferred = new Promise<{ ok: true }>((resolve) => {
      resolveV1 = resolve;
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
      getBot: async ({ botId }) => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          bot: botA,
          threads: [
            {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              botId,
              threadId: `thr_${botId}`,
            },
          ],
        },
      }),
      readBotBrain: async ({ botId }) =>
        ({
          bot: botA,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: soulA,
          agentsMarkdown: "",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: [
            {
              ...SAMPLE_BOT_SUMMARY.threads[0]!,
              botId,
              threadId: `thr_${botId}`,
            },
          ],
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }) as never,
      saveBotBrain: async (input) => {
        const result = await v1Deferred;
        if (typeof input.soulMarkdown === "string") soulA = input.soulMarkdown;
        return result as never;
      },
    });

    updateSidebarPreferences({ botWorkbenchInspectorOpen: true });
    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: false, width: 1280, height: 800, platform: "web" } as never}
            host={{ id: "m4", label: "m4" } as never}
            params={{ hostId: "m4", botId: botA.id, actorMemberId: "jerry", inspectorTab: "setup" }}
          />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });
      const getSaveBtn = () =>
        wbRenderer!.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-inspector-save-soul",
        );
      const getMultiline = () =>
        wbRenderer!.root.findAll(
          (n) => typeof n.props?.onChangeText === "function" && n.props?.multiline === true,
        )[0]!;

      await act(async () => {
        getMultiline().props.onChangeText("# Soul A v1");
      });
      let savePromise!: Promise<unknown>;
      await act(async () => {
        savePromise = getSaveBtn().props.onPress() as Promise<unknown>;
        await Promise.resolve();
      });

      // Edit to v2 while v1 save is still pending
      await act(async () => {
        getMultiline().props.onChangeText("# Soul A v2");
      });
      expect(getMultiline().props.value).toBe("# Soul A v2");

      // Resolve v1 save: v2 draft must be preserved and Save remains enabled
      await act(async () => {
        resolveV1({ ok: true });
        await savePromise;
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(soulA).toBe("# Soul A v1");
      expect(getMultiline().props.value).toBe("# Soul A v2");
      expect(getSaveBtn().props.disabled).toBe(false);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("hides compact mode-drift dot and no-ops sync handler when canEdit is false", async () => {
    setPlatformOs("ios");
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();

    let canEditMode = false;
    let currentLiveModel = "gemini-4-neon";
    let currentTaskSummary: BotThreadSummary["taskSummary"] = undefined;
    const updateThreadCalls: Array<Record<string, unknown>> = [];

    const buildBot = () => ({
      ...SAMPLE_BOT_SUMMARY.bot,
      id: "ro-mode-drift-bot",
      name: "Read Only Drift Bot",
      provider: "antigravity",
      model: "gemini-4-neon",
      guardrails: {
        ...SAMPLE_BOT_SUMMARY.bot.guardrails,
        writePolicy: "auto" as const,
      },
    });

    const buildThread = () => ({
      ...SAMPLE_BOT_SUMMARY.threads[0]!,
      botId: "ro-mode-drift-bot",
      threadId: "thr_ro_mode",
      title: "Main Thread",
      liveProvider: "antigravity",
      liveModel: currentLiveModel,
      liveModeId: "default",
      liveAvailableModeIds: ["default", "full-access"],
      ...(currentTaskSummary ? { taskSummary: currentTaskSummary } : {}),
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
      listProviders: async () => [
        {
          provider: "antigravity",
          label: "Antigravity",
          available: true,
          models: ["gemini-4-neon", "gemini-4-hydrogen"],
          modelOptions: [
            { id: "gemini-4-neon", label: "Gemini 4 Neon" },
            { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
          ],
        },
      ],
      getBot: async () => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          bot: buildBot(),
          canEdit: canEditMode,
          threads: [buildThread()],
        },
      }),
      readBotBrain: async () =>
        ({
          bot: buildBot(),
          hostId: "m4",
          canEdit: canEditMode,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: [buildThread()],
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        }) as never,
      updateBotThread: async (input) => {
        updateThreadCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          thread: buildThread(),
          activeThreads: [buildThread()],
          archivedThreads: [],
        };
      },
    });

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    const mountOrRefresh = async () => {
      const el = (
        <BotWorkbenchScreen
          theme={TEST_THEME}
          layout={{ compact: true, width: 390, height: 844, platform: "ios" } as never}
          host={{ id: "m4", label: "m4" } as never}
          params={{
            hostId: "m4",
            botId: "ro-mode-drift-bot",
            threadId: "thr_ro_mode",
            actorMemberId: "viewer",
          }}
        />
      );
      if (!wbRenderer) {
        await act(async () => {
          wbRenderer = TestRenderer.create(el);
          await new Promise((r) => setTimeout(r, 40));
        });
      } else {
        await act(async () => {
          wbRenderer!.update(el);
          notifyTeamBotsChanged();
          await new Promise((r) => setTimeout(r, 240));
        });
      }
    };

    const countTestId = (id: string) =>
      wbRenderer!.root.findAll((n) => n.props?.testID === id).length;

    const openMoreMenu = async () => {
      const moreBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-compact-more-btn",
      );
      await act(async () => {
        moreBtn.props.onPress();
      });
    };

    try {
      // 1. Read-only viewer with stricter mode drift only: dot & menu sync action are hidden
      await mountOrRefresh();
      expect(countTestId("bot-workbench-compact-more-drift-dot")).toBe(0);
      await openMoreMenu();
      expect(countTestId("bot-workbench-menu-mode-drift-action")).toBe(0);
      expect(updateThreadCalls).toHaveLength(0);

      // 2. Capture sync callback while canEdit=true, revoke canEdit, invoke stale callback -> no-op
      canEditMode = true;
      await mountOrRefresh();
      expect(countTestId("bot-workbench-compact-more-drift-dot")).toBe(1);
      await openMoreMenu();
      const syncBtn = wbRenderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-menu-mode-drift-action",
      );
      const staleOnPress = syncBtn.props.onPress as () => Promise<void> | void;

      canEditMode = false;
      await mountOrRefresh();
      expect(countTestId("bot-workbench-compact-more-drift-dot")).toBe(0);

      toastMocks.show.mockClear();
      toastMocks.error.mockClear();
      await act(async () => {
        await staleOnPress();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(updateThreadCalls).toHaveLength(0);
      expect(toastMocks.show).not.toHaveBeenCalledWith(
        "bots.toastThreadModeSynced",
        expect.anything(),
      );
      expect(toastMocks.error).not.toHaveBeenCalled();

      // 3. Read-only viewer still sees dot for undismissed model drift hidden behind linked tasks ribbon
      currentLiveModel = "gemini-4-hydrogen";
      currentTaskSummary = {
        totalCount: 1,
        activeCount: 1,
        terminalCount: 0,
        allTasksTerminal: false,
        readyToArchive: false,
        cooldownBaseAt: null,
        cooldownHours: 24,
        autoArchiveAt: null,
        autoArchivePausedReason: null,
        directTasks: [
          {
            taskId: "tsk_ro_1",
            title: "RO task",
            status: "in_progress",
            ownerBotId: "ro-mode-drift-bot",
            isDirect: true,
          },
        ],
      };
      await mountOrRefresh();
      expect(countTestId("bot-workbench-linked-tasks-strip")).toBeGreaterThan(0);
      expect(countTestId("bot-workbench-compact-more-drift-dot")).toBe(1);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("handles keep-alive thread jumps (T1 -> manual T2 -> refreshSeq stays T2 -> re-jump T1, uncached new thread, archived thread) and closes settings/tasks tab", async () => {
    setPlatformOs("ios");
    resetSidebarPreferencesForTests();
    const ts = "2026-12-24T10:00:00.000Z";
    const bot = { ...SAMPLE_BOT_SUMMARY.bot, id: "jump-wb-bot", name: "Jump WB Bot" };
    const t1: BotThreadSummary = {
      threadId: "thr_wb_t1",
      botId: bot.id,
      agentId: "ag_wb_t1",
      title: "Thread T1",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    const t2: BotThreadSummary = {
      threadId: "thr_wb_t2",
      botId: bot.id,
      agentId: "ag_wb_t2",
      title: "Thread T2",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    const tNew: BotThreadSummary = {
      threadId: "thr_wb_new",
      botId: bot.id,
      agentId: "ag_wb_new",
      title: "Uncached New Thread",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    const tArch: BotThreadSummary = {
      threadId: "thr_wb_arch",
      botId: bot.id,
      agentId: "ag_wb_arch",
      title: "Archived Task Thread",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
      archivedAt: ts,
      archivedReason: "user",
    };

    let includeNewThread = false;
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: () => {},
      getBot: async () => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          bot,
          threads: includeNewThread ? [t1, t2, tNew] : [t1, t2],
        },
      }),
      readBotBrain: async () => ({
        bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "",
        coreMemoryBytes: 0,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: includeNewThread ? [t1, t2, tNew] : [t1, t2],
        archivedThreads: [tArch],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
    });

    const initialParams = {
      hostId: "m4",
      botId: bot.id,
      threadId: "thr_wb_t1",
      actorMemberId: "jerry",
    };

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      // 1. Mount at T1
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: true, platform: "ios" },
            params: initialParams,
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_wb_t1").length,
      ).toBeGreaterThan(0);

      // 2. User manually switches to T2 via ThreadPicker
      const pickerTrigger = wbRenderer!.root.find(
        (n) =>
          typeof n.props?.onPress === "function" &&
          typeof n.props?.accessibilityLabel === "string" &&
          n.props.accessibilityLabel.startsWith("bots.threadPickerTriggerA11y"),
      );
      await act(async () => {
        pickerTrigger.props.onPress();
      });
      const t2Row = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => {
          const visit = (x: ReactTestInstance | string): string =>
            typeof x === "string" ? x : x.children.map(visit).join("");
          return visit(n).includes("Thread T2");
        })!;
      await act(async () => {
        t2Row.props.onPress();
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_wb_t2").length,
      ).toBeGreaterThan(0);

      // 3. Scenario (e): Background refreshSeq poll must NOT snap T2 back to initialParams.threadId (T1)
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((r) => setTimeout(r, 240));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_wb_t2").length,
      ).toBeGreaterThan(0);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_wb_t1"),
      ).toHaveLength(0);

      // Open compact tasks tab AND settings to verify re-navigating with threadId restores chat & closes settings
      await act(async () => {
        wbRenderer!.root
          .find((n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-tab-tasks")
          .props.onPress();
      });
      expect(
        wbRenderer!.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-tab-tasks",
        ).props.accessibilityState?.selected,
      ).toBe(true);
      await act(async () => {
        wbRenderer!.root
          .find(
            (n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-settings-btn",
          )
          .props.onPress();
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-settings-view"),
      ).toHaveLength(1);

      // 4. Scenario (c) / H1: Re-navigate to T1 via openHostBotWorkbench while passing the EXACT SAME params object reference (simulating Paseo Host content memoization)
      await act(async () => {
        openHostBotWorkbench(initialParams);
        wbRenderer!.update(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: true, platform: "ios" },
            params: initialParams,
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-settings-view"),
      ).toHaveLength(0);
      expect(
        wbRenderer!.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-tab-chat",
        ).props.accessibilityState?.selected,
      ).toBe(true);
      expect(
        wbRenderer!.root.find(
          (n) => n.type === Pressable && n.props?.testID === "bot-workbench-mobile-tab-tasks",
        ).props.accessibilityState?.selected,
      ).toBe(false);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_wb_t1").length,
      ).toBeGreaterThan(0);

      // 5. Scenario (b): Uncached new thread jump skips isSameLoadedTarget && prev short-circuit and selects thr_wb_new
      includeNewThread = true;
      await act(async () => {
        wbRenderer!.update(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: true, platform: "ios" },
            params: { hostId: "m4", botId: bot.id, threadId: "thr_wb_new", actorMemberId: "jerry" },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_wb_new").length,
      ).toBeGreaterThan(0);

      // 6. Scenario (a): Archived thread jump switches to archived thread preview
      await act(async () => {
        wbRenderer!.update(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: true, platform: "ios" },
            params: {
              hostId: "m4",
              botId: bot.id,
              threadId: "thr_wb_arch",
              actorMemberId: "jerry",
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_wb_arch").length,
      ).toBeGreaterThan(0);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("shows explicit connecting/offline state in BotWorkbenchScreen without silently falling back to another host", async () => {
    setPlatformOs("web");
    const localBrainSpy = vi.fn();
    const reg = registerTeamCollabHost({
      hostId: "local-m4",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      openBotWorkbench: () => {},
      getBot: async () => ({ found: false, summary: null }),
      readBotBrain: async () => {
        localBrainSpy();
        throw new Error("should not call local host for remote hostId");
      },
    });

    hostsOverrideBox.current = [
      { serverId: "remote-node", label: "Remote Node", status: "connecting" } as never,
    ];

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "local-m4", label: "Local" },
            layout: { compact: false, platform: "web" },
            params: { hostId: "remote-node", botId: "remote-bot", actorMemberId: "jerry" },
          }),
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(localBrainSpy).not.toHaveBeenCalled();
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-host-connecting"),
      ).toHaveLength(1);

      hostsOverrideBox.current = [
        { serverId: "remote-node", label: "Remote Node", status: "offline" } as never,
      ];
      await act(async () => {
        wbRenderer!.update(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "local-m4", label: "Local" },
            layout: { compact: false, platform: "web" },
            params: { hostId: "remote-node", botId: "remote-bot", actorMemberId: "jerry" },
          }),
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(localBrainSpy).not.toHaveBeenCalled();
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-host-offline"),
      ).toHaveLength(1);

      // L1: status === "online" without hostEntry (plugin missing on remote host) must NOT spin infinitely as connecting
      hostsOverrideBox.current = [
        { serverId: "remote-node", label: "Remote Node", status: "online" } as never,
      ];
      await act(async () => {
        wbRenderer!.update(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "local-m4", label: "Local" },
            layout: { compact: false, platform: "web" },
            params: { hostId: "remote-node", botId: "remote-bot", actorMemberId: "jerry" },
          }),
        );
        await new Promise((r) => setTimeout(r, 25));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-host-connecting"),
      ).toHaveLength(0);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-host-offline"),
      ).toHaveLength(1);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
    }
  });

  it("M1: keeps manual thread selection across refreshSeq polls when requestedThreadId does not exist, while still auto-jumping when an uncached thread arrives later", async () => {
    setPlatformOs("web");
    resetSidebarPreferencesForTests();
    const ts = "2026-12-24T10:00:00.000Z";
    const bot = { ...SAMPLE_BOT_SUMMARY.bot, id: "m1-wb-bot", name: "M1 WB Bot" };
    const t1: BotThreadSummary = {
      threadId: "thr_m1_t1",
      botId: bot.id,
      agentId: "ag_m1_t1",
      title: "M1 Primary",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    const t2: BotThreadSummary = {
      threadId: "thr_m1_t2",
      botId: bot.id,
      agentId: "ag_m1_t2",
      title: "M1 Secondary",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    const tArriving: BotThreadSummary = {
      threadId: "thr_m1_arriving",
      botId: bot.id,
      agentId: "ag_m1_arriving",
      title: "M1 Delayed Thread",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };

    let includeArrivingThread = false;
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBot: async () => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          bot,
          threads: includeArrivingThread ? [t1, t2, tArriving] : [t1, t2],
        },
      }),
      readBotBrain: async () => ({
        bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "",
        coreMemoryBytes: 0,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: includeArrivingThread ? [t1, t2, tArriving] : [t1, t2],
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
    });

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      // 1. Mount with nonexistent requestedThreadId -> falls back to primary (t1)
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "web" },
            params: {
              hostId: "m4",
              botId: bot.id,
              threadId: "thr_never_exists",
              actorMemberId: "jerry",
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_m1_t1").length,
      ).toBeGreaterThan(0);

      // User manually switches to t2
      const pickerTrigger = wbRenderer!.root.find(
        (n) =>
          typeof n.props?.onPress === "function" &&
          typeof n.props?.accessibilityLabel === "string" &&
          n.props.accessibilityLabel.startsWith("bots.threadPickerTriggerA11y"),
      );
      await act(async () => {
        pickerTrigger.props.onPress();
      });
      const t2Row = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => {
          const visit = (x: ReactTestInstance | string): string =>
            typeof x === "string" ? x : x.children.map(visit).join("");
          return visit(n).includes("M1 Secondary");
        })!;
      await act(async () => {
        t2Row.props.onPress();
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_m1_t2").length,
      ).toBeGreaterThan(0);

      // Subsequent refreshSeq polls must NOT snap t2 back to t1 even though thr_never_exists is still unconsumed
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((r) => setTimeout(r, 240));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_m1_t2").length,
      ).toBeGreaterThan(0);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_m1_t1"),
      ).toHaveLength(0);

      // 2. Navigate to uncached thr_m1_arriving before readBotBrain includes it, then deliver it on next poll
      await act(async () => {
        wbRenderer!.update(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "web" },
            params: {
              hostId: "m4",
              botId: bot.id,
              threadId: "thr_m1_arriving",
              actorMemberId: "jerry",
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      // Not present yet -> stays on t2 cleanly
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_m1_t2").length,
      ).toBeGreaterThan(0);

      // Next refreshSeq poll delivers thr_m1_arriving -> automatically jumps to it
      includeArrivingThread = true;
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((r) => setTimeout(r, 240));
      });
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "agent-chat:ag_m1_arriving").length,
      ).toBeGreaterThan(0);
    } finally {
      if (wbRenderer) await act(async () => wbRenderer!.unmount());
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
    }
  });

  it("coalesces dual bot/task subscription pulses into one trailing refresh and clears timer on unmount", async () => {
    setPlatformOs("ios");
    vi.useFakeTimers();
    let getBotCalls = 0;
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
      getBot: async () => {
        getBotCalls += 1;
        return { found: true, summary: SAMPLE_BOT_SUMMARY };
      },
      readBotBrain: async () => ({
        bot: SAMPLE_BOT_SUMMARY.bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "",
        coreMemoryBytes: 0,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: SAMPLE_BOT_SUMMARY.threads,
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: true, platform: "ios" }}
            host={{ id: "m4", label: "m4" }}
            params={{ hostId: "m4", botId: SAMPLE_BOT_SUMMARY.bot.id, actorMemberId: "jerry" }}
          />,
        );
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(getBotCalls).toBe(1);

      // 10 paired pulses across both subscriptions -> single refresh at 200ms
      await act(async () => {
        Array.from({ length: 10 }).forEach(() => {
          notifyBotTasksChanged();
          notifyTeamBotsChanged();
        });
        await vi.advanceTimersByTimeAsync(199);
      });
      expect(getBotCalls).toBe(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      });
      expect(getBotCalls).toBe(2);

      // Unmount cancels pending debounced refresh
      await act(async () => {
        notifyBotTasksChanged();
        notifyTeamBotsChanged();
        await vi.advanceTimersByTimeAsync(100);
      });
      await act(async () => {
        renderer?.unmount();
        renderer = null;
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(getBotCalls).toBe(2);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      vi.useRealTimers();
      reg.dispose();
    }
  });

  it("flushes sustained bot/task pulses at maxWait=1000ms and leaves no timer after unmount", async () => {
    setPlatformOs("ios");
    vi.useFakeTimers();
    let getBotCalls = 0;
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
      getBot: async () => {
        getBotCalls += 1;
        return { found: true, summary: SAMPLE_BOT_SUMMARY };
      },
      readBotBrain: async () => ({
        bot: SAMPLE_BOT_SUMMARY.bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "",
        coreMemoryBytes: 0,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        threads: SAMPLE_BOT_SUMMARY.threads,
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotWorkbenchScreen
            theme={TEST_THEME}
            layout={{ compact: true, platform: "ios" }}
            host={{ id: "m4", label: "m4" }}
            params={{ hostId: "m4", botId: SAMPLE_BOT_SUMMARY.bot.id, actorMemberId: "jerry" }}
          />,
        );
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(getBotCalls).toBe(1);

      await act(async () => {
        await Array.from({ length: 12 }).reduce<Promise<void>>(async (prev, _item, idx) => {
          await prev;
          notifyBotTasksChanged();
          notifyTeamBotsChanged();
          if (idx < 11) {
            await vi.advanceTimersByTimeAsync(100);
          }
        }, Promise.resolve());
      });
      expect(getBotCalls).toBeGreaterThanOrEqual(2);
      const countAfterStorm = getBotCalls;

      await act(async () => {
        renderer?.unmount();
        renderer = null;
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(getBotCalls).toBe(countAfterStorm);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      vi.useRealTimers();
      reg.dispose();
    }
  });

  it("hides nav source pill, drops Model prefix on clickable pill, adapts header breakpoints, and merges status strip across 4 states", async () => {
    setPlatformOs("web");
    resetSidebarPreferencesForTests();
    const navHistory = getSharedNavHistory();
    navHistory.clear();
    navHistory.visit({
      kind: "bot-thread",
      key: "bot:m4:other-bot:thr-prev",
      hostId: "m4",
      botId: "other-bot",
      botName: "Ops",
      threadId: "thr-prev",
      title: "Previous thread",
    });
    navHistory.visit({
      kind: "bot-thread",
      key: "bot:m4:hdr-redesign-bot:thr_hdr_1",
      hostId: "m4",
      botId: "hdr-redesign-bot",
      botName: "COO",
      threadId: "thr_hdr_1",
      title: "Header thread",
    });

    const bot = {
      ...SAMPLE_BOT_SUMMARY.bot,
      id: "hdr-redesign-bot",
      name: "COO",
      provider: "antigravity",
      model: "gemini-4-neon",
    };
    const updateThreadCalls: Array<Record<string, unknown>> = [];
    let currentTaskSummary: BotThreadSummary["taskSummary"] = null;

    const makeThread = (): BotThreadSummary => ({
      threadId: "thr_hdr_1",
      botId: bot.id,
      agentId: "ag_hdr_1",
      title: "Header thread",
      kind: "human",
      isPrimary: false,
      pinnedAt: null,
      createdByMemberId: "jerry",
      createdAt: "2026-12-20T00:00:00.000Z",
      lastActivityAt: "2026-12-20T00:00:00.000Z",
      taskSummary: currentTaskSummary,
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
      listProviders: async () => [
        {
          provider: "antigravity",
          label: "Antigravity",
          available: true,
          models: ["gemini-4-neon"],
          modelOptions: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
        },
      ],
      getBot: async () => ({
        found: true,
        summary: {
          ...SAMPLE_BOT_SUMMARY,
          hostId: "m4",
          bot,
          threads: [makeThread()],
          activeThreadCount: 1,
          canEdit: true,
        },
      }),
      readBotBrain: async () =>
        ({
          bot,
          hostId: "m4",
          avatarDataUri: null,
          soulMarkdown: "",
          coreMemoryMarkdown: "",
          coreMemoryBytes: 0,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          skills: [],
          evolutionProposals: [],
          recentRuns: [],
          threads: [makeThread()],
          archivedThreads: [],
          canEdit: true,
        }) as never,
      updateBotThread: async (input) => {
        updateThreadCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          thread: makeThread(),
          activeThreads: [makeThread()],
          archivedThreads: [],
        } as never;
      },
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
        nextCursor: null,
      }),
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    const mount = async (width: number, compact = false) => {
      if (renderer) {
        await act(async () => renderer!.unmount());
        renderer = null;
      }
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact, platform: compact ? "ios" : "web", width } as never,
            params: {
              hostId: "m4",
              botId: bot.id,
              threadId: "thr_hdr_1",
              actorMemberId: "jerry",
            },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    };

    const hasId = (id: string) => renderer!.root.findAll((n) => n.props?.testID === id).length > 0;
    const pressId = async (id: string) => {
      const node = renderer!.root.find(
        (n) => n.props?.testID === id && typeof n.props?.onPress === "function",
      );
      await act(async () => {
        await node.props.onPress();
      });
    };

    try {
      // 1. Empty state: strip hidden, source pill hidden, model pill drops prefix & stays clickable
      currentTaskSummary = null;
      await mount(1440);
      expect(hasId("bot-workbench-nav-source-pill")).toBe(false);
      expect(hasId("bot-workbench-status-strip")).toBe(false);
      expect(hasId("bot-workbench-linked-tasks-strip")).toBe(false);
      expect(hasId("bot-workbench-ready-to-archive-banner")).toBe(false);

      const headerBarWide = renderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-header-bar",
      );
      const wideHeaderStyle = StyleSheet.flatten(headerBarWide.props.style as never) as Record<
        string,
        unknown
      >;
      expect(wideHeaderStyle.flexWrap).toBe("nowrap");
      const identityWide = renderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-header-identity",
      );
      const identityWideStyle = StyleSheet.flatten(identityWide.props.style as never) as Record<
        string,
        unknown
      >;
      expect(identityWideStyle.flexDirection).toBe("row");

      const modelPill = renderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-model-pill",
      );
      expect(modelPill.props.accessibilityLabel).toBe("bots.workbenchModelBadgeLabel");
      const pillText = collectTextContent(modelPill).join("");
      expect(pillText).not.toContain("bots.workbenchModelBadgeLabel");
      expect(pillText).toMatch(/Gemini 4 Neon|gemini-4-neon/);

      // 2. Narrow vs desktop breakpoint boundary (1179 wraps, 1180 stays single-bar 2-line identity)
      await mount(1179);
      expect(hasId("bot-workbench-nav-source-pill")).toBe(false);
      const headerBarNarrow = renderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-header-bar",
      );
      const narrowHeaderStyle = StyleSheet.flatten(headerBarNarrow.props.style as never) as Record<
        string,
        unknown
      >;
      expect(narrowHeaderStyle.flexWrap).toBe("wrap");

      await mount(1180);
      const headerBar1180 = renderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-header-bar",
      );
      const header1180Style = StyleSheet.flatten(headerBar1180.props.style as never) as Record<
        string,
        unknown
      >;
      expect(header1180Style.flexWrap).toBe("nowrap");
      const identity1180 = renderer!.root.find(
        (n) => n.props?.testID === "bot-workbench-header-identity",
      );
      const identity1180Style = StyleSheet.flatten(identity1180.props.style as never) as Record<
        string,
        unknown
      >;
      expect(identity1180Style.flexDirection).not.toBe("row");

      // 3. Linked-only state: single strip renders only linked tasks side
      currentTaskSummary = {
        totalCount: 2,
        activeCount: 1,
        terminalCount: 1,
        allTasksTerminal: false,
        readyToArchive: false,
        cooldownBaseAt: null,
        cooldownHours: 24,
        autoArchiveAt: null,
        autoArchivePausedReason: null,
        directTasks: [
          {
            taskId: "tsk_hdr_1",
            title: "Verify API schema",
            status: "in_progress",
            ownerBotId: bot.id,
            isDirect: true,
          },
          {
            taskId: "tsk_hdr_2",
            title: "Publish release notes",
            status: "done",
            ownerBotId: bot.id,
            isDirect: true,
          },
        ],
      };
      await mount(1280);
      expect(hasId("bot-workbench-status-strip")).toBe(true);
      expect(hasId("bot-workbench-linked-tasks-strip")).toBe(true);
      expect(hasId("bot-workbench-ready-to-archive-banner")).toBe(false);
      expect(hasId("bot-workbench-tasks-drawer-header")).toBe(false);
      await pressId("bot-workbench-linked-task-tsk_hdr_1");
      expect(hasId("bot-workbench-tasks-drawer-header")).toBe(true);

      // 4. Archiving-only state: single strip renders only archive side
      currentTaskSummary = {
        totalCount: 0,
        activeCount: 0,
        terminalCount: 0,
        allTasksTerminal: true,
        readyToArchive: true,
        cooldownBaseAt: "2026-12-20T00:00:00.000Z",
        cooldownHours: 24,
        autoArchiveAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
        autoArchivePausedReason: null,
        directTasks: [],
      };
      await mount(1280);
      expect(hasId("bot-workbench-status-strip")).toBe(true);
      expect(hasId("bot-workbench-linked-tasks-strip")).toBe(false);
      expect(hasId("bot-workbench-ready-to-archive-banner")).toBe(true);

      // 5. Dual state (both): single strip renders both sides without duplicating container
      currentTaskSummary = {
        totalCount: 5,
        activeCount: 0,
        terminalCount: 5,
        allTasksTerminal: true,
        readyToArchive: true,
        cooldownBaseAt: "2026-12-20T00:00:00.000Z",
        cooldownHours: 24,
        autoArchiveAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
        autoArchivePausedReason: null,
        directTasks: Array.from({ length: 5 }, (_, idx) => ({
          taskId: `tsk_dual_${idx + 1}`,
          title: `Done task ${idx + 1}`,
          status: "done" as const,
          ownerBotId: bot.id,
          isDirect: true,
        })),
      };
      await mount(1280);
      expect(
        renderer!.root.findAll((n) => n.props?.testID === "bot-workbench-status-strip").length,
      ).toBe(1);
      expect(hasId("bot-workbench-linked-tasks-strip")).toBe(true);
      expect(hasId("bot-workbench-ready-to-archive-banner")).toBe(true);
      expect(hasId("bot-workbench-linked-tasks-overflow")).toBe(true);
      // Overflow badge must sit outside horizontal ScrollView so it never clips behind divider
      const overflowBtn = renderer!.root.find(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-linked-tasks-overflow",
      );
      const ancestorHasScroll = (() => {
        let cur = overflowBtn.parent;
        while (cur) {
          if (cur.props?.testID === "bot-workbench-linked-tasks-strip") return false;
          if (cur.props?.horizontal === true) return true;
          cur = cur.parent;
        }
        return true;
      })();
      expect(ancestorHasScroll).toBe(false);
      await pressId("bot-workbench-archive-now-btn");
      await pressId("bot-workbench-pin-keep-btn");
      expect(updateThreadCalls.some((c) => c.archived === true)).toBe(true);
      expect(updateThreadCalls.some((c) => c.pinned === true)).toBe(true);

      // 6. Compact dual state prioritizes archive controls over linked tasks strip
      await mount(390, true);
      expect(hasId("bot-workbench-ready-to-archive-banner")).toBe(true);
      expect(hasId("bot-workbench-archive-now-btn")).toBe(true);
      expect(hasId("bot-workbench-pin-keep-btn")).toBe(true);
      expect(hasId("bot-workbench-linked-tasks-strip")).toBe(false);
    } finally {
      navHistory.clear();
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      reg.dispose();
    }
  });

  it("prevents silent cross-thread fallback during create, restore, deep-link switching, and coalesces concurrent parallel loads", async () => {
    setPlatformOs("ios");
    (globalThis as { window?: unknown }).window = {
      Image: class MockDomImage {
        src = "";
      },
    };
    resetSidebarPreferencesForTests();

    const activeThread: BotThreadSummary = {
      threadId: "thr_active",
      botId: "conductor-1",
      agentId: "ag_active",
      title: "Active Topic",
      isPrimary: false,
      createdByMemberId: "jerry",
      createdAt: "2026-12-31T08:00:00.000Z",
      lastActivityAt: "2026-12-31T08:10:00.000Z",
    };
    const archivedThread: BotThreadSummary = {
      threadId: "thr_archived_1",
      botId: "conductor-1",
      agentId: "ag_archived_1",
      title: "Archived Topic",
      isPrimary: false,
      createdByMemberId: "jerry",
      createdAt: "2026-12-31T07:00:00.000Z",
      lastActivityAt: "2026-12-31T07:10:00.000Z",
      archivedAt: "2026-12-31T07:20:00.000Z",
      archivedReason: "user",
    };
    const createdThread: BotThreadSummary = {
      threadId: "thr_created_1",
      botId: "conductor-1",
      agentId: "ag_created_1",
      title: "Fresh Topic",
      isPrimary: false,
      createdByMemberId: "jerry",
      createdAt: "2026-12-31T08:47:40.000Z",
      lastActivityAt: "2026-12-31T08:47:40.000Z",
    };
    const deepThread: BotThreadSummary = {
      threadId: "thr_deep_1",
      botId: "conductor-1",
      agentId: "ag_deep_1",
      title: "Deep Link Topic",
      isPrimary: false,
      createdByMemberId: "jerry",
      createdAt: "2026-12-31T08:50:00.000Z",
      lastActivityAt: "2026-12-31T08:50:00.000Z",
    };

    let serverActiveThreads: BotThreadSummary[] = [activeThread];
    let serverArchivedThreads: BotThreadSummary[] = [archivedThread];
    let getBotCalls = 0;
    let readBrainCalls = 0;
    let deferBrain = false;
    let deferGetBot = false;
    const pendingBrainResolvers: Array<() => void> = [];
    const pendingGetBotResolvers: Array<() => void> = [];

    const makeSummary = (): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      hostId: "m4",
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "conductor-1",
        scope: "personal",
        ownerMemberId: "jerry",
        primaryAgentId: null,
      },
      threads: serverActiveThreads,
      activeThreadCount: serverActiveThreads.length,
    });

    const makeBrain = () => ({
      bot: makeSummary().bot,
      hostId: "m4",
      canEdit: true,
      soulMarkdown: "# Soul",
      coreMemoryMarkdown: "- Memory",
      coreMemoryBytes: 8,
      memoryDocs: [],
      mcpTemplates: [],
      configuredSecretKeys: [],
      threads: serverActiveThreads,
      archivedThreads: serverArchivedThreads,
      evolutionProposals: [],
      skills: [],
      recentRuns: [],
    });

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
      getBot: async () => {
        getBotCalls += 1;
        if (deferGetBot) {
          await new Promise<void>((resolve) => {
            pendingGetBotResolvers.push(resolve);
          });
        }
        return { found: true, summary: makeSummary() };
      },
      readBotBrain: async () => {
        readBrainCalls += 1;
        if (deferBrain) {
          await new Promise<void>((resolve) => {
            pendingBrainResolvers.push(resolve);
          });
        }
        return makeBrain();
      },
      createBotThread: async () => {
        serverActiveThreads = [createdThread, ...serverActiveThreads];
        return { ok: true, thread: createdThread };
      },
      updateBotThread: async (input) => {
        if (input.archived === false && input.threadId === archivedThread.threadId) {
          const restored: BotThreadSummary = {
            ...archivedThread,
            archivedAt: null,
            archivedReason: null,
          };
          serverArchivedThreads = serverArchivedThreads.filter(
            (t) => t.threadId !== archivedThread.threadId,
          );
          serverActiveThreads = [restored, ...serverActiveThreads];
          return {
            ok: true,
            thread: restored,
            activeThreads: serverActiveThreads,
            archivedThreads: serverArchivedThreads,
          };
        }
        throw new Error("unexpected updateBotThread");
      },
    });

    const flushAll = async () => {
      await act(async () => {
        while (pendingGetBotResolvers.length > 0) {
          pendingGetBotResolvers.shift()!();
        }
        while (pendingBrainResolvers.length > 0) {
          pendingBrainResolvers.shift()!();
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    const renderWorkbench = (threadId?: string) =>
      React.createElement(BotWorkbenchScreen, {
        theme: TEST_THEME,
        host: { id: "m4", label: "m4" },
        layout: { compact: true, platform: "ios" },
        params: {
          hostId: "m4",
          botId: "conductor-1",
          actorMemberId: "jerry",
          ...(threadId ? { threadId } : {}),
        },
      });

    const findChatTestIds = () =>
      renderer.root
        .findAll(
          (n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("agent-chat:"),
        )
        .map((n) => n.props.testID as string);

    const hasSwitchingPlaceholder = () =>
      renderer.root.findAll((n) => n.props?.testID === "bot-workbench-switching-thread").length > 0;

    const findAgentChatKey = (agentId: string): string | null => {
      const node = renderer.root.findAll((n) => n.props?.agentId === agentId)[0] as
        | { _fiber?: { key?: string | null } }
        | undefined;
      return node?._fiber?.key ?? null;
    };

    try {
      // Initial mount issues getBot and readBotBrain in parallel
      deferGetBot = true;
      deferBrain = true;
      await act(async () => {
        renderer = TestRenderer.create(renderWorkbench());
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(getBotCalls).toBe(1);
      expect(readBrainCalls).toBe(1);
      expect(pendingGetBotResolvers).toHaveLength(1);
      expect(pendingBrainResolvers).toHaveLength(1);

      deferGetBot = false;
      deferBrain = false;
      await flushAll();
      expect(findChatTestIds()).toContain("agent-chat:ag_active");
      expect(findAgentChatKey("ag_active")).toBe("ag_active");

      // 1. Create thread with delayed readBotBrain: optimistic update prevents falling back to ag_active
      deferBrain = true;
      const newThreadBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-workbench-compact-new-thread-btn",
      )[0];
      expect(newThreadBtn).toBeDefined();
      await act(async () => {
        newThreadBtn!.props.onPress();
      });
      const createSubmitBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          collectTextContent(n).includes("bots.createThreadAction"),
      )[0];
      expect(createSubmitBtn).toBeDefined();
      await act(async () => {
        createSubmitBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(pendingBrainResolvers.length).toBeGreaterThanOrEqual(1);
      expect(findChatTestIds()).toEqual(["agent-chat:ag_created_1"]);
      expect(findChatTestIds()).not.toContain("agent-chat:ag_active");
      expect(findAgentChatKey("ag_created_1")).toBe("ag_created_1");
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:conductor-1"]).toBe(
        "thr_created_1",
      );

      // Coalesce multiple notifyTeamBotsChanged events into at most 1 follow-up load
      const callsBeforeStorm = readBrainCalls;
      await act(async () => {
        notifyTeamBotsChanged();
        notifyTeamBotsChanged();
        notifyTeamBotsChanged();
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      expect(readBrainCalls).toBe(callsBeforeStorm);
      deferBrain = false;
      await flushAll();
      expect(readBrainCalls).toBe(callsBeforeStorm + 1);

      // 2. Restore archived thread with delayed readBotBrain: optimistic move prevents fallback
      deferBrain = true;
      const moreActionsBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-workbench-compact-more-btn",
      )[0];
      expect(moreActionsBtn).toBeDefined();
      await act(async () => {
        moreActionsBtn!.props.onPress();
      });
      const openArchivedBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          collectTextContent(n).includes("bots.archivedThreadsAction"),
      )[0];
      expect(openArchivedBtn).toBeDefined();
      await act(async () => {
        openArchivedBtn!.props.onPress();
      });
      const restoreBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          collectTextContent(n).includes("bots.restoreThreadAction"),
      )[0];
      expect(restoreBtn).toBeDefined();
      await act(async () => {
        restoreBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(findChatTestIds()).toEqual(["agent-chat:ag_archived_1"]);
      expect(findAgentChatKey("ag_archived_1")).toBe("ag_archived_1");
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:conductor-1"]).toBe(
        "thr_archived_1",
      );
      deferBrain = false;
      await flushAll();

      // 3. Deep-link switch to not-yet-loaded thread while readBotBrain is delayed
      updateSidebarPreferences({
        botWorkbenchUi: {
          ...getSidebarPreferences().botWorkbenchUi,
          lastThreadByBot: { "m4:conductor-1": "thr_created_1" },
        },
      });
      deferBrain = true;
      serverActiveThreads = [deepThread, ...serverActiveThreads];
      await act(async () => {
        renderer.update(renderWorkbench("thr_deep_1"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(hasSwitchingPlaceholder()).toBe(true);
      expect(collectTextContent(renderer.root)).toContain("bots.switchingThreadTitle");
      expect(findChatTestIds()).toEqual([]);
      expect(renderer.root.findAll((n) => n.type === ("MockTextInput" as never))).toHaveLength(0);
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:conductor-1"]).toBe(
        "thr_created_1",
      );

      deferBrain = false;
      await flushAll();
      expect(hasSwitchingPlaceholder()).toBe(false);
      expect(findChatTestIds()).toEqual(["agent-chat:ag_deep_1"]);
      expect(findAgentChatKey("ag_deep_1")).toBe("ag_deep_1");
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot["m4:conductor-1"]).toBe(
        "thr_deep_1",
      );

      // 4. Deep-link switch to nonexistent/deleted thread resolves safely after refresh completes
      await act(async () => {
        renderer.update(renderWorkbench("thr_ghost_deleted"));
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(hasSwitchingPlaceholder()).toBe(false);
      expect(findChatTestIds()).toHaveLength(1);
    } finally {
      deferGetBot = false;
      deferBrain = false;
      while (pendingGetBotResolvers.length > 0) {
        pendingGetBotResolvers.shift()!();
      }
      while (pendingBrainResolvers.length > 0) {
        pendingBrainResolvers.shift()!();
      }
      if (renderer) {
        await act(async () => renderer.unmount());
      }
      reg.dispose();
    }
  });

  it("settles coalesced in-flight deep-link switches to missing threads and lets explicit create-thread consume pending requestedThreadId", async () => {
    setPlatformOs("ios");
    resetSidebarPreferencesForTests();
    const ts = "2026-12-31T10:00:00.000Z";
    const bot = { ...SAMPLE_BOT_SUMMARY.bot, id: "race-r1-bot", name: "Race R1 Bot" };
    const primaryThread: BotThreadSummary = {
      threadId: "thr_r1_primary",
      botId: bot.id,
      agentId: "ag_r1_primary",
      title: "Primary",
      isPrimary: true,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    const oldDeepThread: BotThreadSummary = {
      threadId: "thr_r1_old_deep",
      botId: bot.id,
      agentId: "ag_r1_old_deep",
      title: "Old Deep",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: ts,
      lastActivityAt: ts,
    };
    let createdCounter = 0;
    let serverActiveThreads: BotThreadSummary[] = [primaryThread, oldDeepThread];
    let deferBrain = false;
    let returnNotFoundOnce = false;
    const pendingBrainResolvers: Array<() => void> = [];
    let getBotCalls = 0;
    let readBrainCalls = 0;

    const makeSummary = (): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      bot,
      threads: serverActiveThreads,
      activeThreadCount: serverActiveThreads.length,
    });
    const makeBrain = () => ({
      bot,
      hostId: "m4",
      canEdit: true,
      soulMarkdown: "# Soul",
      coreMemoryMarkdown: "",
      coreMemoryBytes: 0,
      memoryDocs: [],
      mcpTemplates: [],
      configuredSecretKeys: [],
      threads: serverActiveThreads,
      archivedThreads: [],
      evolutionProposals: [],
      skills: [],
      recentRuns: [],
    });

    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (wsId) => ({
        workspaceId: wsId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      getBot: async () => {
        getBotCalls += 1;
        if (returnNotFoundOnce) {
          returnNotFoundOnce = false;
          return { found: false, summary: null };
        }
        return { found: true, summary: makeSummary() };
      },
      readBotBrain: async () => {
        readBrainCalls += 1;
        if (deferBrain) {
          await new Promise<void>((resolve) => {
            pendingBrainResolvers.push(resolve);
          });
        }
        return makeBrain();
      },
      createBotThread: async () => {
        createdCounter += 1;
        const next: BotThreadSummary = {
          threadId: `thr_r1_created_${createdCounter}`,
          botId: bot.id,
          agentId: `ag_r1_created_${createdCounter}`,
          title: `Created ${createdCounter}`,
          isPrimary: false,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: ts,
          lastActivityAt: ts,
        };
        serverActiveThreads = [next, ...serverActiveThreads];
        return { ok: true, thread: next };
      },
    });

    const flushAll = async () => {
      await act(async () => {
        for (let i = 0; i < 4; i += 1) {
          while (pendingBrainResolvers.length > 0) {
            pendingBrainResolvers.shift()!();
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      });
    };

    const collectTextContent = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectTextContent(child)))
        .join(" ");

    let renderer!: TestRenderer.ReactTestRenderer;
    const renderWorkbench = (threadId?: string) =>
      React.createElement(BotWorkbenchScreen, {
        theme: TEST_THEME,
        host: { id: "m4", label: "m4" },
        layout: { compact: true, platform: "ios" },
        params: {
          hostId: "m4",
          botId: bot.id,
          actorMemberId: "jerry",
          ...(threadId ? { threadId } : {}),
        },
      });

    const findChatTestIds = () =>
      renderer.root
        .findAll(
          (n) => typeof n.props?.testID === "string" && n.props.testID.startsWith("agent-chat:"),
        )
        .map((n) => n.props.testID as string);

    const hasSwitchingPlaceholder = () =>
      renderer.root.findAll((n) => n.props?.testID === "bot-workbench-switching-thread").length > 0;

    const clickCreateThread = async () => {
      const newThreadBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-workbench-compact-new-thread-btn",
      )[0];
      expect(newThreadBtn).toBeDefined();
      await act(async () => {
        newThreadBtn!.props.onPress();
      });
      const createSubmitBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          collectTextContent(n).includes("bots.createThreadAction"),
      )[0];
      expect(createSubmitBtn).toBeDefined();
      await act(async () => {
        createSubmitBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    };

    try {
      // Case 1: Initial mount settles, then an in-flight loadData switches to nonexistent requestedThreadId ("thr_ghost") -> coalesced rerun settles placeholder
      await act(async () => {
        renderer = TestRenderer.create(renderWorkbench());
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      expect(readBrainCalls).toBe(1);
      expect(findChatTestIds()).toEqual(["agent-chat:ag_r1_primary"]);

      // Start an in-flight refresh on an existing thread, then switch mid-flight to a nonexistent deep link
      deferBrain = true;
      await act(async () => {
        renderer.update(renderWorkbench("thr_r1_old_deep"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(readBrainCalls).toBe(2);
      await act(async () => {
        renderer.update(renderWorkbench("thr_ghost"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(hasSwitchingPlaceholder()).toBe(true);
      // Release first load (which triggers coalesced second iteration reading live "thr_ghost")
      deferBrain = false;
      await flushAll();
      expect(readBrainCalls).toBe(3);
      expect(hasSwitchingPlaceholder()).toBe(false);
      expect(findChatTestIds()).toEqual(["agent-chat:ag_r1_old_deep"]);

      // Also verify coalesced retry clears loadError after a transient not_found iteration
      returnNotFoundOnce = true;
      deferBrain = true;
      await act(async () => {
        renderer.update(renderWorkbench("thr_r1_old_deep"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      deferBrain = false;
      await flushAll();
      expect(getBotCalls).toBeGreaterThanOrEqual(4);
      expect(hasSwitchingPlaceholder()).toBe(false);
      expect(findChatTestIds()).toEqual(["agent-chat:ag_r1_old_deep"]);

      // Case 2a: Explicit create-thread while nonexistent requestedThreadId is unconsumed & readBotBrain is delayed
      deferBrain = true;
      await act(async () => {
        renderer.update(renderWorkbench("thr_unconsumed_ghost"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(hasSwitchingPlaceholder()).toBe(true);
      await clickCreateThread();
      expect(findChatTestIds()).toEqual(["agent-chat:ag_r1_created_1"]);
      expect(hasSwitchingPlaceholder()).toBe(false);
      deferBrain = false;
      await flushAll();
      expect(hasSwitchingPlaceholder()).toBe(false);
      expect(findChatTestIds()).toEqual(["agent-chat:ag_r1_created_1"]);

      // Case 2b: Explicit create-thread while EXISTING (not-yet-loaded) requestedThreadId is unconsumed & readBotBrain is delayed
      const unloadedDeepThread: BotThreadSummary = {
        threadId: "thr_r1_unloaded_deep",
        botId: bot.id,
        agentId: "ag_r1_unloaded_deep",
        title: "Unloaded Deep",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: ts,
        lastActivityAt: ts,
      };
      serverActiveThreads = [unloadedDeepThread, ...serverActiveThreads];
      deferBrain = true;
      await act(async () => {
        renderer.update(renderWorkbench("thr_r1_unloaded_deep"));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(hasSwitchingPlaceholder()).toBe(true);
      await clickCreateThread();
      expect(findChatTestIds()).toEqual(["agent-chat:ag_r1_created_2"]);
      expect(hasSwitchingPlaceholder()).toBe(false);
      deferBrain = false;
      await flushAll();
      expect(hasSwitchingPlaceholder()).toBe(false);
      expect(findChatTestIds()).toEqual(["agent-chat:ag_r1_created_2"]);
      expect(findChatTestIds()).not.toContain("agent-chat:ag_r1_unloaded_deep");
      // Follow-up refresh poll must not snap back to the old deep-link thread
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      expect(findChatTestIds()).toEqual(["agent-chat:ag_r1_created_2"]);
    } finally {
      deferBrain = false;
      while (pendingBrainResolvers.length > 0) {
        pendingBrainResolvers.shift()!();
      }
      if (renderer) {
        await act(async () => renderer.unmount());
      }
      reg.dispose();
    }
  });
});
