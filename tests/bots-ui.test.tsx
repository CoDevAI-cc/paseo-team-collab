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
import { Platform, ScrollView as RNScrollView, StyleSheet } from "react-native";
import { findSvgIconProblem } from "@getpaseo/plugin";

const composerMockBox = vi.hoisted(() => ({
  current: {
    context: "agent" as "agent" | "draft" | "new-workspace",
    prompt: "",
    agent: {
      id: "ag_1",
      metadata: {} as Record<string, unknown>,
    },
    setMetadata: vi.fn(async (_patch: Record<string, unknown>) => {}),
    insertText: vi.fn((_text: string) => {}),
    focus: vi.fn(async () => {}),
  },
}));

vi.mock("@getpaseo/plugin/client", async () => {
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiClientMock({ hostModuleBox, composerMockBox });
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const utils = await import("./helpers/rnw-test-utils.js");
  return utils.createBotUiComponentsMock(ReactMod, RnMod, toastMocks);
});

import { BOT_PRESET_SVGS, BotAvatar } from "../client/bot-avatars.js";
import { BotDock, computeCompactVisibleBotCount } from "../client/bot-dock.js";
import { BotEditorModal } from "../client/bot-editor-modal.js";
import { BotGeneralSettingsPanel } from "../client/bot-general-settings-panel.js";
import { BotInboxSheet } from "../client/bot-inbox-sheet.js";
import { BotInspectorPanels } from "../client/bot-inspector-panels.js";
import { BotSkillsTriggersPanels } from "../client/bot-skills-triggers-panels.js";
import { BotWorkbenchScreen } from "../client/bot-workbench-screen.js";
import {
  getActiveTeamCollabBot,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
  setActiveTeamCollabBot,
  type BotWorkbenchInspectorTab,
} from "../client/host-registry.js";
import {
  getSidebarPreferences,
  resetSidebarPreferencesForTests,
  updateSidebarPreferences,
} from "../client/web.js";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import type { BotRuntimeSummary } from "../shared/contracts.js";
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

describe("Team Bots UI safety, SVG avatars, Dock & Agent Composer", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    vi.restoreAllMocks();
  });

  it("validates all 3 default SVG character avatars against findSvgIconProblem", () => {
    for (const [id, svg] of Object.entries(BOT_PRESET_SVGS)) {
      expect(findSvgIconProblem(svg), `SVG problem for ${id}`).toBeNull();
    }
  });

  it("renders BotAvatar, BotDock (empty, expanded, folded), BotEditorModal, and BotWorkbenchScreen safely on iOS native", async () => {
    setPlatformOs("ios");
    (globalThis as { window?: unknown }).window = {
      Image: class MockDomImage {
        src = "";
      },
    };
    resetSidebarPreferencesForTests();

    let botsToReturn: BotRuntimeSummary[] = [];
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
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({ hostId: "m4", bots: botsToReturn }),
      getBot: async () => ({ found: true, summary: SAMPLE_BOT_SUMMARY }),
      createBot: async () => ({ ok: true, summary: SAMPLE_BOT_SUMMARY }),
      readBotBrain: async () => ({
        bot: SAMPLE_BOT_SUMMARY.bot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "- Never skip pack:check",
        coreMemoryBytes: 24,
        memoryDocs: [
          { relPath: "memory/notes.md", bytes: 18, updatedAt: "2026-12-15T00:00:00.000Z" },
        ],
        mcpTemplates: [
          {
            id: "mem0",
            name: "Mem0",
            transport: "http",
            url: "https://mem0.example",
            args: [],
            env: {},
            headers: {},
            secretRefs: { Authorization: "mcp:mem0:Authorization" },
            role: "memory",
            enabled: true,
          },
        ],
        configuredSecretKeys: ["mcp:mem0:Authorization"],
        threads: SAMPLE_BOT_SUMMARY.threads,
        archivedThreads: [],
        evolutionProposals: [],
        skills: [],
        recentRuns: [],
      }),
      listMcpRegistry: async () => ({ templates: [], configuredSecretKeys: [] }),
    });

    let renderer!: TestRenderer.ReactTestRenderer;

    // 1. BotAvatar all 4 kinds + semantic ring / badge discipline
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(BotAvatar, {
            avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
            status: "running",
            scope: "team",
            teamBadgeText: "SCOPE_TEAM",
            personalBadgeText: "SCOPE_ME",
            hostId: "m4",
            unreadCount: 2,
            theme: TEST_THEME,
          }),
          React.createElement(BotAvatar, {
            avatar: { kind: "emoji", emoji: "🚀", color: "orange" },
            status: "error",
            hostId: "m4",
            showHostDot: true,
            theme: TEST_THEME,
          }),
          React.createElement(BotAvatar, {
            avatar: { kind: "lucide", iconName: "Bot", color: "teal" },
            status: "unread",
            unreadCount: 1,
            theme: TEST_THEME,
          }),
          React.createElement(BotAvatar, {
            avatar: { kind: "image", hasImage: true, color: "violet" },
            avatarDataUri: "data:image/png;base64,AAAA",
            status: "paused",
            theme: TEST_THEME,
          }),
          React.createElement(BotAvatar, {
            avatar: { kind: "lucide", iconName: "Bot", color: "sky" },
            status: "running",
            pinned: true,
            theme: TEST_THEME,
          }),
        ),
      );
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    const avatarFrames = renderer.root.findAll(
      (n) =>
        n.props?.testID === "bot-avatar-frame" && n.parent?.props?.testID !== "bot-avatar-frame",
    );
    expect(avatarFrames).toHaveLength(5);
    for (const frame of avatarFrames) {
      expect(StyleSheet.flatten(frame.props.style)?.borderColor).toBe(TEST_THEME.colors.border);
      expect(StyleSheet.flatten(frame.props.style)?.borderWidth).toBe(StyleSheet.hairlineWidth);
    }
    expect(StyleSheet.flatten(avatarFrames[3]!.props.style)?.opacity).toBe(0.6);
    // At most 1 primary status indicator: running + unreadCount=2 shows ONLY unread pill; running alone shows dot & suppresses pinned
    const runningDots = renderer.root.findAll(
      (n) =>
        n.props?.testID === "bot-avatar-running-dot" &&
        n.parent?.props?.testID !== "bot-avatar-running-dot",
    );
    expect(runningDots).toHaveLength(1);
    const pinIcons = renderer.root.findAll((n) => n.props?.accessibilityLabel === "icon:Pin");
    expect(pinIcons).toHaveLength(0);
    // Single-host default hides hostDot; explicit showHostDot renders it
    expect(
      renderer.root.findAll(
        (n) =>
          n.props?.testID === "bot-avatar-host-dot" &&
          n.parent?.props?.testID !== "bot-avatar-host-dot",
      ),
    ).toHaveLength(1);
    // Scope pill ("T" / "Me") is removed cleanly
    const collectAvatarText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectAvatarText(c))).join("");
    expect(collectAvatarText(renderer.root)).not.toContain("SCOPE_TEAM");
    expect(collectAvatarText(renderer.root)).not.toContain("SCOPE_ME");
    await act(async () => renderer.unmount());

    // 2. BotDock empty starter strip -> populated expanded -> folded strip
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotDock, {
          theme: TEST_THEME,
          actorMemberId: "jerry",
          isCompactOrTouch: true,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    await act(async () => renderer.unmount());

    botsToReturn = [SAMPLE_BOT_SUMMARY];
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
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    expect(
      renderer.root.findAll(
        (n) =>
          n.props?.accessibilityLabel === "Release Conductor" ||
          n.props?.["aria-label"] === "Release Conductor",
      ).length,
    ).toBeGreaterThan(0);

    await act(async () => {
      updateSidebarPreferences({ botDockCollapsed: true });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    await act(async () => renderer.unmount());

    // 3. BotEditorModal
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
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    await act(async () => renderer.unmount());

    // 4. BotWorkbenchScreen wide & compact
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
    expect(renderer.root.findAllByProps({ testID: "agent-chat:ag_bot_1" }).length).toBeGreaterThan(
      0,
    );
    await act(async () => renderer.unmount());

    // 5. BotWorkbenchScreen compact mobile layout
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(BotWorkbenchScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: true, platform: "ios" },
          params: { hostId: "m4", botId: "conductor-1" },
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    await act(async () => renderer.unmount());

    // 6. BotSkillsTriggersPanels on iOS (skills tab + triggers tab)
    for (const activeTab of ["skills", "triggers"] as const) {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotSkillsTriggersPanels, {
            activeTab,
            theme: TEST_THEME,
            hostEntry: {
              hostId: "m4",
              assignWorkspace: async () => ({
                workspaceId: "ws_1",
                owner: null,
                gitConfigured: false,
                isWorktree: false,
              }),
              fetchSnapshot: async () => ({
                hostId: "m4",
                generatedAt: new Date().toISOString(),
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
              latestSnapshot: null,
            },
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              webhooks: [
                {
                  id: "feishu-1",
                  name: "Release Chat",
                  provider: "feishu",
                  urlSecretKey: "bot:conductor-1:webhook:feishu-1",
                  enabled: true,
                },
              ],
              schedules: [
                {
                  id: "daily-patrol",
                  name: "Morning Sweep",
                  kind: "cron",
                  intervalMinutes: 60,
                  cronExpr: "0 9 * * 1-5",
                  prompt: "Check PRs",
                  enabled: true,
                },
              ],
              eventSubscriptions: [
                {
                  id: "watch-issue",
                  eventKind: "triage.live_issue",
                  promptTemplate: "Check {workspace}",
                  enabled: true,
                },
              ],
            },
            actorMemberId: "jerry",
            canEdit: true,
            skills: [
              {
                id: "release-gate",
                name: "Release Gate",
                description: "Verify release checks",
                source: "host",
                filePath: "/host/SKILL.md",
                enabled: true,
              },
              {
                id: "custom-ops",
                name: "Custom Ops",
                description: "Private ops skill",
                source: "private",
                filePath: "/bot/SKILL.md",
                enabled: true,
              },
            ],
            configuredSecretKeys: ["bot:conductor-1:webhook:feishu-1"],
            guardrailStatus: {
              dailySpentUsd: 1.25,
              dailyBudgetUsd: 5,
              autoRunsLastHour: 2,
              maxAutoRunsPerHour: 12,
              pausedByGuardrail: true,
              pauseReason: "Manual pause test",
            },
            recentRuns: [
              {
                runId: "run_1",
                botId: "conductor-1",
                source: "schedule",
                triggerId: "daily-patrol",
                status: "queued",
                summary: "Queued patrol",
                createdAt: "2026-12-15T09:00:00.000Z",
              },
            ],
            onRefreshBrain: async () => {},
          }),
        );
      });
      expect(collectNativeViolations(renderer.root)).toEqual([]);
      await act(async () => renderer.unmount());
    }

    reg.dispose();
  });

  it("renders 7-state badges in BotAvatar and expanded/collapsed BotDock, routes urgent thread, and marks unread threads read in BotWorkbenchScreen safely on iOS native", async () => {
    setPlatformOs("ios");
    const collectText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectText(child)))
        .join("");

    // 1. i18n bots key parity & double-brace {{var}} check
    const enBots = (enMessages as { bots: Record<string, string> }).bots;
    const zhBots = (zhCNMessages as { bots: Record<string, string> }).bots;
    expect(Object.keys(enBots).sort()).toEqual(Object.keys(zhBots).sort());
    for (const [key, value] of Object.entries(enBots)) {
      if (key === "eventPromptPlaceholder") continue;
      const stripped = value.replace(/\{\{[^}]+\}\}/g, "");
      expect(stripped, `Single-brace placeholder in en.bots.${key}`).not.toMatch(
        /\{[a-zA-Z0-9_]+\}/,
      );
    }
    for (const [key, value] of Object.entries(zhBots)) {
      if (key === "eventPromptPlaceholder") continue;
      const stripped = value.replace(/\{\{[^}]+\}\}/g, "");
      expect(stripped, `Single-brace placeholder in zh-CN.bots.${key}`).not.toMatch(
        /\{[a-zA-Z0-9_]+\}/,
      );
    }

    // 2. BotAvatar renders ?, !, unread count, and running live dot cleanly on iOS
    let avatarRenderer!: TestRenderer.ReactTestRenderer;
    for (const testCase of [
      { status: "needs_input" as const, unreadCount: 1, needsInputCount: 0, expectedText: "?" },
      { status: "running" as const, unreadCount: 1, needsInputCount: 1, expectedText: "?" },
      {
        status: "waiting_permission" as const,
        unreadCount: 1,
        needsInputCount: 0,
        expectedText: "!",
      },
      { status: "error" as const, unreadCount: 0, needsInputCount: 0, expectedText: "!" },
      { status: "unread" as const, unreadCount: 12, needsInputCount: 0, expectedText: "9+" },
      { status: "running" as const, unreadCount: 0, needsInputCount: 0, expectedText: "" },
    ]) {
      await act(async () => {
        avatarRenderer = TestRenderer.create(
          React.createElement(BotAvatar, {
            avatar: SAMPLE_BOT_SUMMARY.bot.avatar,
            status: testCase.status,
            unreadCount: testCase.unreadCount,
            needsInputCount: testCase.needsInputCount,
            scope: "team",
            hostId: "m4",
            theme: TEST_THEME,
          }),
        );
      });
      expect(collectNativeViolations(avatarRenderer.root)).toEqual([]);
      if (testCase.expectedText) {
        expect(collectText(avatarRenderer.root)).toContain(testCase.expectedText);
      }
      if (testCase.status === "running" && testCase.needsInputCount > 0) {
        expect(
          avatarRenderer.root.findAll((n) => n.props?.testID === "bot-avatar-running-dot"),
        ).toHaveLength(0);
      }
      await act(async () => avatarRenderer.unmount());
    }

    // 3. BotDock expanded & collapsed status indicators + D1 primary default (alert pill/Inbox still jumps directly to urgent)
    const urgentSummary: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "liaison-1",
        name: "Smart Liaison",
        shortName: "Liaison",
      },
      status: "needs_input",
      unreadCount: 1,
      needsInputCount: 1,
      unreadThreadCount: 1,
      activeThreadCount: 2,
      threads: [
        {
          ...SAMPLE_BOT_SUMMARY.threads[0]!,
          threadId: "thr_main",
          botId: "liaison-1",
          title: "Main",
          liveStatus: "idle",
          unread: false,
        },
        {
          ...SAMPLE_BOT_SUMMARY.threads[0]!,
          threadId: "thr_urgent",
          botId: "liaison-1",
          agentId: "ag_urgent",
          title: "Deploy Question",
          isPrimary: false,
          liveStatus: "needs_input",
          unread: true,
          lastTurnStopKind: "asks_user",
          lastTurnCompletedAt: "2026-12-15T12:00:00.000Z",
          lastTurnAsksUser: true,
        },
      ],
    };
    const delegatedSummary: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "ops-1",
        name: "Ops Guard",
        shortName: "Ops",
      },
      status: "running",
      unreadCount: 0,
      delegatedRunningCount: 2,
      threads: [
        {
          ...SAMPLE_BOT_SUMMARY.threads[0]!,
          threadId: "thr_ops",
          botId: "ops-1",
          liveStatus: "running",
          unread: false,
          waitingOnCount: 2,
        },
      ],
    };
    const idleSummary: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "idle-1",
        name: "Idle Bot",
        shortName: "Idle",
      },
      status: "idle",
      unreadCount: 0,
      threads: [
        {
          ...SAMPLE_BOT_SUMMARY.threads[0]!,
          threadId: "thr_idle",
          botId: "idle-1",
          liveStatus: "idle",
          unread: false,
        },
      ],
    };

    const markReadCalls: Array<{
      botId: string;
      threadId?: string;
      actorMemberId?: string | null;
    }> = [];
    let brainReadCounter = 0;
    let getBotCounter = 0;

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
      listBots: async () => ({
        hostId: "m4",
        bots: [urgentSummary, delegatedSummary, idleSummary],
      }),
      getBot: async () => {
        getBotCounter += 1;
        return { found: true, summary: urgentSummary };
      },
      readBotBrain: async () => {
        brainReadCounter += 1;
        return {
          bot: urgentSummary.bot,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Liaison",
          coreMemoryMarkdown: "- Memory",
          coreMemoryBytes: 8,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: urgentSummary.threads,
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          recentRuns: [],
        };
      },
      markBotRead: async (input) => {
        markReadCalls.push(input);
        return {
          ok: true,
          summary: {
            ...urgentSummary,
            status: "idle",
            unreadCount: 0,
            needsInputCount: 0,
            unreadThreadCount: 0,
            threads: urgentSummary.threads.map((thr) =>
              thr.threadId === input.threadId ? { ...thr, unread: false, liveStatus: "idle" } : thr,
            ),
          },
        };
      },
    });

    const openedTargets: Array<{ hostId: string; botId: string; threadId?: string }> = [];
    let dockRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      dockRenderer = TestRenderer.create(
        React.createElement(BotDock, {
          theme: TEST_THEME,
          actorMemberId: "jerry",
          isCompactOrTouch: false,
          onOpenBot: (target) => openedTargets.push(target),
        }),
      );
    });
    await act(async () => {
      updateSidebarPreferences({ botDockCollapsed: false });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(collectNativeViolations(dockRenderer.root)).toEqual([]);
    const expandedText = collectText(dockRenderer.root);
    expect(expandedText).toContain("bots.dockStatusNeedsInput");
    expect(expandedText).toContain("bots.dockStatusDelegated");
    expect(expandedText).toContain("bots.statusIdle");

    const liaisonBtn = dockRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => n.props?.accessibilityLabel === "Smart Liaison")!;
    expect(liaisonBtn.props.accessibilityHint).toBe("bots.dockStatusNeedsInput");
    await act(async () => {
      liaisonBtn.props.onPress();
    });
    expect(openedTargets[0]).toEqual(
      expect.objectContaining({
        hostId: "m4",
        botId: "liaison-1",
        threadId: "thr_main",
      }),
    );

    // Collapsed mode keeps status indicators (?, running dot) visible when container width fits
    await act(async () => {
      updateSidebarPreferences({ botDockCollapsed: true });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const collapsedDockRoot = dockRenderer.root.findAll(
      (n) => typeof n.props?.onLayout === "function",
    )[0];
    const collapsedStrip = dockRenderer.root.findAll(
      (n) =>
        n.props?.testID === "bot-dock-compact-chips" && typeof n.props?.onLayout === "function",
    )[0];
    await act(async () => {
      collapsedDockRoot?.props.onLayout({ nativeEvent: { layout: { width: 520, height: 48 } } });
      collapsedStrip?.props.onLayout({ nativeEvent: { layout: { width: 360, height: 28 } } });
    });
    expect(collectNativeViolations(dockRenderer.root)).toEqual([]);
    const collapsedText = collectText(dockRenderer.root);
    expect(collapsedText).toContain("?");
    expect(
      dockRenderer.root.findAll((n) => n.props?.accessibilityLabel === "Smart Liaison").length,
    ).toBeGreaterThan(0);
    await act(async () => dockRenderer.unmount());

    // 4. BotWorkbenchScreen selects requested urgent thread, marks it read once without Loading flash or extra getBot calls
    let wbRenderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      wbRenderer = TestRenderer.create(
        React.createElement(BotWorkbenchScreen, {
          theme: TEST_THEME,
          host: { id: "m4", label: "m4" },
          layout: { compact: false, platform: "ios" },
          params: {
            hostId: "m4",
            botId: "liaison-1",
            threadId: "thr_urgent",
            actorMemberId: "jerry",
          },
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(collectNativeViolations(wbRenderer.root)).toEqual([]);
    expect(markReadCalls).toEqual([
      expect.objectContaining({
        botId: "liaison-1",
        threadId: "thr_urgent",
      }),
    ]);
    expect(getBotCounter).toBe(1);
    expect(brainReadCounter).toBe(1);
    expect(wbRenderer.root.findAll((n) => n.props?.testID === "loading")).toHaveLength(0);
    expect(
      wbRenderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_urgent").length,
    ).toBeGreaterThan(0);

    await act(async () => wbRenderer.unmount());
    reg.dispose();
  });

  it("renders AgentBotComposerItem, AgentBotsPanel, BotEditorModal autoAttachToAgents cleanly on iOS native and keeps i18n parity", async () => {
    setPlatformOs("ios");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { Text: RNText } = await import("react-native");
    const { AgentBotComposerItem } = await import("../client/agent-bot-composer.js");
    const { AgentBotsPanel } = await import("../client/agent-bots-panel.js");
    const {
      TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY,
      TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
      TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY,
      TEAM_COLLAB_BOT_ID_META_KEY,
    } = await import("../shared/contracts.js");

    const setAgentBotsCalls: Array<Record<string, unknown>> = [];
    const workbenchOpens: Array<Record<string, unknown>> = [];
    const updateBotCalls: Array<Record<string, unknown>> = [];

    composerMockBox.current.context = "agent";
    composerMockBox.current.agent.metadata = {};
    composerMockBox.current.setMetadata.mockClear();
    composerMockBox.current.insertText.mockClear();
    composerMockBox.current.focus.mockClear();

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
      listBots: async () => ({
        hostId: "m4",
        bots: [
          SAMPLE_BOT_SUMMARY,
          {
            ...SAMPLE_BOT_SUMMARY,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              id: "cto-legacy",
              name: "Product CTO",
              shortName: "CTO",
              defaultAttachmentRole: "approver" as const,
            },
          },
        ],
      }),
      getAgentBots: async (input) => ({
        hostId: "m4",
        agentId: input.agentId,
        attachedBotIds: ["conductor-1"],
        attachedBotRoles: { "conductor-1": "collaborator" as const },
        attachedBots: [SAMPLE_BOT_SUMMARY],
        availableBots: [SAMPLE_BOT_SUMMARY],
        ownerClaimed: false,
        pendingReload: input.agentId === "ag_1",
        delegations: [
          {
            delegationId: "del_ui_1",
            callerAgentId: "ag_1",
            callerWorkspaceId: "ws_1",
            callerTitle: "Main Agent",
            botId: "conductor-1",
            botName: SAMPLE_BOT_SUMMARY.bot.name,
            botThreadId: "thr_del_1",
            botAgentId: "ag_bot_1",
            actorMemberId: "jerry",
            taskSummary: "Check release PRs",
            intent: "review_plan" as const,
            mode: "auto",
            status: "waiting_permission",
            verdict: "approve" as const,
            resultSummary: "Waiting approval",
            callbackDelivered: false,
            createdAt: "2026-12-16T00:00:00.000Z",
            updatedAt: "2026-12-16T00:00:00.000Z",
            completedAt: null,
          },
        ],
      }),
      setAgentBots: async (input) => {
        setAgentBotsCalls.push(input as unknown as Record<string, unknown>);
        return {
          ok: true,
          hostId: "m4",
          agentId: input.agentId ?? "ag_1",
          attachedBotIds: input.botIds,
          attachedBotRoles: input.botRoles ?? {},
          attachedBots: input.botIds.length > 0 ? [SAMPLE_BOT_SUMMARY] : [],
          reloadStatus: input.forceReload ? "reloaded" : "reloaded",
        };
      },
      updateBot: async (input) => {
        updateBotCalls.push(input as unknown as Record<string, unknown>);
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
      listMcpRegistry: async () => ({ templates: [], configuredSecretKeys: [] }),
      openBotWorkbench: (params) => {
        workbenchOpens.push(params as unknown as Record<string, unknown>);
      },
    });

    const findPressableWithText = (
      root: TestRenderer.ReactTestInstance,
      matcher: string | RegExp,
    ) => {
      const pressables = root.findAll((node) => typeof node.props?.onPress === "function");
      return pressables.find((node) => {
        const texts = node.findAllByType(RNText);
        return texts.some((txtNode) => {
          const content = String(txtNode.props.children ?? "");
          return typeof matcher === "string" ? content.includes(matcher) : matcher.test(content);
        });
      });
    };

    try {
      // 1. AgentBotComposerItem hides completely on Bot sessions
      composerMockBox.current.agent.metadata = { [TEAM_COLLAB_BOT_ID_META_KEY]: "conductor-1" };
      let renderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(AgentBotComposerItem, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
          } as never),
        );
      });
      expect(renderer.toJSON()).toBeNull();
      await act(async () => renderer.unmount());

      // 2. Normal agent shows + Bot -> opens modal -> attach sets syncNonce + mention inserts @
      composerMockBox.current.agent.metadata = {};
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(AgentBotComposerItem, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
          } as never),
        );
      });
      expect(collectNativeViolations(renderer.root)).toEqual([]);
      expect(JSON.stringify(renderer.toJSON())).toContain("bots.composerAddBtn");

      const triggerBtn = findPressableWithText(renderer.root, "bots.composerAddBtn");
      expect(triggerBtn).toBeDefined();
      await act(async () => {
        triggerBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectNativeViolations(renderer.root)).toEqual([]);

      const attachBtn = findPressableWithText(renderer.root, "bots.attachAction");
      expect(attachBtn).toBeDefined();
      await act(async () => {
        await attachBtn!.props.onPress();
      });
      expect(composerMockBox.current.setMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["conductor-1"],
          [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: expect.any(String),
        }),
      );
      expect(setAgentBotsCalls).toHaveLength(1);
      expect(setAgentBotsCalls[0]).toEqual(
        expect.objectContaining({
          botIds: ["conductor-1"],
          syncNonce: expect.any(String),
        }),
      );

      const mentionBtn = findPressableWithText(renderer.root, "bots.mentionAction");
      expect(mentionBtn).toBeDefined();
      await act(async () => {
        await mentionBtn!.props.onPress();
      });
      expect(composerMockBox.current.insertText).toHaveBeenCalledWith(
        expect.stringMatching(/^@.+ /),
      );
      await act(async () => renderer.unmount());

      // Role toggle pill in Composer flips collaborator <-> approver and updates role metadata + botRoles
      composerMockBox.current.agent.metadata = {
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["conductor-1"],
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { "conductor-1": "collaborator" },
      };
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(AgentBotComposerItem, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
          } as never),
        );
      });
      const openRoleBtn = findPressableWithText(renderer.root, "bots.composerCountBtn");
      expect(openRoleBtn).toBeDefined();
      await act(async () => {
        openRoleBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      const roleToggleBtn = findPressableWithText(renderer.root, "bots.roleCollaborator");
      expect(roleToggleBtn).toBeDefined();
      await act(async () => {
        await roleToggleBtn!.props.onPress();
      });
      expect(composerMockBox.current.setMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: { "conductor-1": "approver" },
        }),
      );
      expect(setAgentBotsCalls[setAgentBotsCalls.length - 1]).toEqual(
        expect.objectContaining({
          botRoles: { "conductor-1": "approver" },
        }),
      );
      await act(async () => renderer.unmount());

      // Shows Bots (N) count label when already attached, and preserves legacy defaultAttachmentRole: "approver"
      composerMockBox.current.agent.metadata = {
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: ["cto-legacy"],
      };
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(AgentBotComposerItem, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
          } as never),
        );
      });
      expect(JSON.stringify(renderer.toJSON())).toContain("bots.composerCountBtn");
      const openLegacyBtn = findPressableWithText(renderer.root, "bots.composerCountBtn");
      expect(openLegacyBtn).toBeDefined();
      await act(async () => {
        openLegacyBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      const attachSecondBtn = findPressableWithText(renderer.root, "bots.attachAction");
      expect(attachSecondBtn).toBeDefined();
      await act(async () => {
        await attachSecondBtn!.props.onPress();
      });
      expect(setAgentBotsCalls[setAgentBotsCalls.length - 1]).toEqual(
        expect.objectContaining({
          botIds: ["cto-legacy", "conductor-1"],
          botRoles: { "cto-legacy": "approver", "conductor-1": "collaborator" },
        }),
      );
      await act(async () => renderer.unmount());

      // 3. AgentBotsPanel loads attached bots + delegations, shows unclaimed notice, verdict pills, role toggle, and jumps cleanly
      composerMockBox.current.agent.metadata = {};
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(AgentBotsPanel, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            params: { agentId: "ag_1" },
          } as never),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectNativeViolations(renderer.root)).toEqual([]);
      const panelJson = JSON.stringify(renderer.toJSON());
      expect(panelJson).toContain("Check release PRs");
      expect(panelJson).toContain("bots.delegationStatusWaitingPermission");
      expect(panelJson).toContain("bots.agentPanelUnclaimedHint");
      expect(panelJson).toContain("bots.verdictApprove");
      expect(panelJson).toContain("bots.agentPanelForceReloadAction");

      const panelRoleBtn = findPressableWithText(renderer.root, "bots.roleSetApproverAction");
      expect(panelRoleBtn).toBeDefined();
      await act(async () => {
        await panelRoleBtn!.props.onPress();
      });
      expect(setAgentBotsCalls[setAgentBotsCalls.length - 1]).toEqual(
        expect.objectContaining({
          agentId: "ag_1",
          botRoles: { "conductor-1": "approver" },
        }),
      );

      const respondBtn = findPressableWithText(renderer.root, "bots.delegationRespondAction");
      expect(respondBtn).toBeDefined();
      await act(async () => {
        respondBtn!.props.onPress();
      });
      expect(workbenchOpens[0]).toEqual(
        expect.objectContaining({
          hostId: "m4",
          botId: "conductor-1",
          threadId: "thr_del_1",
        }),
      );

      const detachPanelBtn = findPressableWithText(renderer.root, "bots.detachAction");
      expect(detachPanelBtn).toBeDefined();
      await act(async () => {
        await detachPanelBtn!.props.onPress();
      });
      expect(setAgentBotsCalls[setAgentBotsCalls.length - 1]).toEqual(
        expect.objectContaining({
          agentId: "ag_1",
          botIds: [],
        }),
      );
      await act(async () => {
        renderer.update(
          React.createElement(AgentBotsPanel, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            params: { agentId: "ag_2" },
          } as never),
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(JSON.stringify(renderer.toJSON())).not.toContain("bots.agentPanelForceReloadAction");
      await act(async () => renderer.unmount());

      // 4. BotGeneralSettingsPanel renders autoAttachToAgents 3-chip selector and saves selected mode
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotGeneralSettingsPanel, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            summary: SAMPLE_BOT_SUMMARY,
            canEdit: true,
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectNativeViolations(renderer.root)).toEqual([]);
      const editorJson = JSON.stringify(renderer.toJSON());
      expect(editorJson).toContain("bots.autoAttachOff");
      expect(editorJson).toContain("bots.autoAttachAllowedProjects");
      expect(editorJson).toContain("bots.autoAttachAll");
      expect(editorJson).toContain("bots.defaultRoleLabel");
      expect(editorJson).toContain("bots.roleCollaborator");
      expect(editorJson).toContain("bots.roleApprover");

      const allowedProjectsChip = findPressableWithText(
        renderer.root,
        "bots.autoAttachAllowedProjects",
      );
      expect(allowedProjectsChip).toBeDefined();
      await act(async () => {
        allowedProjectsChip!.props.onPress();
      });

      const approverRoleChip = findPressableWithText(renderer.root, "bots.roleApprover");
      expect(approverRoleChip).toBeDefined();
      await act(async () => {
        approverRoleChip!.props.onPress();
      });

      const pressables = renderer.root.findAll((node) => typeof node.props?.onPress === "function");
      const saveBtn = pressables[pressables.length - 1];
      expect(saveBtn).toBeDefined();
      await act(async () => {
        await saveBtn!.props.onPress();
      });
      expect(updateBotCalls[0]).toEqual(
        expect.objectContaining({
          botId: SAMPLE_BOT_SUMMARY.bot.id,
          autoAttachToAgents: "allowed_projects",
          defaultAttachmentRole: "approver",
        }),
      );
      await act(async () => renderer.unmount());

      // 5. i18n parity for bots.* keys and {{var}} placeholders
      const enRaw = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "client/locales/en.json"), "utf8"),
      ) as Record<string, Record<string, string>>;
      const zhRaw = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "client/locales/zh-CN.json"), "utf8"),
      ) as Record<string, Record<string, string>>;
      const enBots = enRaw.bots ?? {};
      const zhBots = zhRaw.bots ?? {};
      expect(Object.keys(enBots).sort()).toEqual(Object.keys(zhBots).sort());

      const extractPlaceholders = (str: string) =>
        Array.from(str.matchAll(/\{\{(\w+)\}\}/g))
          .map((m) => m[1])
          .sort();
      for (const [key, enVal] of Object.entries(enBots)) {
        const zhVal = zhBots[key]!;
        expect(extractPlaceholders(zhVal)).toEqual(extractPlaceholders(enVal));
        if (key !== "eventPromptPlaceholder") {
          expect(enVal.replace(/\{\{\w+\}\}/g, "")).not.toMatch(/\{[^{}]+\}/);
          expect(zhVal.replace(/\{\{\w+\}\}/g, "")).not.toMatch(/\{[^{}]+\}/);
        }
      }

      // 6. Strict same-host isolation: host "ez-dev1" never falls back to registered host "m4"
      let isoRenderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        isoRenderer = TestRenderer.create(
          React.createElement(AgentBotComposerItem, {
            theme: TEST_THEME,
            host: { id: "ez-dev1", label: "ez-dev1" },
          } as never),
        );
      });
      expect(isoRenderer.toJSON()).toBeNull();
      await act(async () => isoRenderer.unmount());

      await act(async () => {
        isoRenderer = TestRenderer.create(
          React.createElement(AgentBotsPanel, {
            theme: TEST_THEME,
            host: { id: "ez-dev1", label: "ez-dev1" },
            params: { agentId: "ag_1" },
          } as never),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      expect(JSON.stringify(isoRenderer.toJSON())).not.toContain("Check release PRs");
      await act(async () => isoRenderer.unmount());
    } finally {
      reg.dispose();
    }

    // 7. Handles setAgentBots { ok: false, reloadStatus: "not_found" } rollback + clears dirty syncNonce + aborts mention
    const notFoundReg = registerTeamCollabHost({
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
      listBots: async () => ({
        hostId: "m4",
        bots: [SAMPLE_BOT_SUMMARY],
      }),
      setAgentBots: async () => ({
        ok: false,
        hostId: "m4",
        agentId: null,
        attachedBotIds: [],
        attachedBotRoles: {},
        attachedBots: [],
        reloadStatus: "not_found",
      }),
    });

    try {
      composerMockBox.current.context = "agent";
      composerMockBox.current.agent.metadata = {};
      composerMockBox.current.setMetadata.mockClear();
      composerMockBox.current.insertText.mockClear();

      let rollbackRenderer!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        rollbackRenderer = TestRenderer.create(
          React.createElement(AgentBotComposerItem, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
          } as never),
        );
      });
      const openBtn = findPressableWithText(rollbackRenderer.root, "bots.composerAddBtn");
      expect(openBtn).toBeDefined();
      await act(async () => {
        openBtn!.props.onPress();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(
        rollbackRenderer.root.findAll((node) => node.props?.scrollable === false).length,
      ).toBeGreaterThanOrEqual(1);

      const mentionBtn = findPressableWithText(rollbackRenderer.root, "bots.mentionAction");
      expect(mentionBtn).toBeDefined();
      await act(async () => {
        await mentionBtn!.props.onPress();
      });

      expect(composerMockBox.current.insertText).not.toHaveBeenCalled();
      expect(composerMockBox.current.setMetadata).toHaveBeenLastCalledWith({
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: [],
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: null,
        [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: null,
      });
      expect(JSON.stringify(rollbackRenderer.toJSON())).toContain("bots.composerAddBtn");
      await act(async () => rollbackRenderer.unmount());
    } finally {
      notFoundReg.dispose();
    }
  });

  it("renders BotDock active highlight, persisted scopeFilter, pinned move fix, quick-jump menu, +N Live Inbox Sheet routing, and compact 1-line mobile strip safely on iOS native", async () => {
    setPlatformOs("ios");
    resetSidebarPreferencesForTests();
    resetTeamCollabHostRegistry();

    const collectLocalText = (node: ReactTestInstance): string =>
      node.children.map((c) => (typeof c === "string" ? c : collectLocalText(c))).join(" ");

    const makeTestSummary = (
      id: string,
      name: string,
      scope: "personal" | "team",
      status: BotRuntimeSummary["status"],
      extra?: Partial<BotRuntimeSummary>,
    ): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id,
        name,
        shortName: name.slice(0, 6),
        scope,
        ownerMemberId: "jerry",
        createdAt: `2026-12-15T0${id.length}:00:00.000Z`,
      },
      hostId: "m4",
      status,
      unreadCount: extra?.unreadCount ?? 0,
      unreadThreadCount: extra?.unreadThreadCount ?? 0,
      pendingEvolutionCount: extra?.pendingEvolutionCount ?? 0,
      needsInputCount: extra?.needsInputCount ?? 0,
      threads: extra?.threads ?? [
        {
          ...SAMPLE_BOT_SUMMARY.threads[0]!,
          threadId: `thr_${id}_main`,
          botId: id,
          agentId: `ag_${id}_main`,
          title: `${name} Main`,
          liveStatus: status === "waiting_permission" ? "waiting_permission" : "idle",
          unread: false,
        },
      ],
      ...extra,
    });

    const botsList: BotRuntimeSummary[] = [
      makeTestSummary("bot-1", "Conductor Alpha", "team", "idle"),
      makeTestSummary("bot-2", "Ops Beta", "team", "waiting_permission", {
        unreadCount: 1,
        needsInputCount: 1,
        threads: [
          {
            ...SAMPLE_BOT_SUMMARY.threads[0]!,
            threadId: "thr_ops_perm",
            botId: "bot-2",
            agentId: "ag_ops_perm",
            title: "Approve Restart",
            isPrimary: false,
            liveStatus: "waiting_permission",
            unread: true,
          },
        ],
      }),
      makeTestSummary("bot-3", "Liaison Gamma", "personal", "unread", {
        unreadCount: 2,
        unreadThreadCount: 1,
        pendingEvolutionCount: 1,
        threads: [
          {
            ...SAMPLE_BOT_SUMMARY.threads[0]!,
            threadId: "thr_liaison_u",
            botId: "bot-3",
            agentId: "ag_liaison_u",
            title: "Daily Note",
            isPrimary: true,
            liveStatus: "unread",
            unread: true,
          },
        ],
      }),
      makeTestSummary("bot-4", "QA Delta", "personal", "idle"),
      makeTestSummary("bot-5", "Sec Epsilon", "team", "idle"),
      makeTestSummary("bot-6", "Doc Zeta", "team", "idle"),
    ];

    let inboxCalls = 0;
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
      listBots: async () => ({ hostId: "m4", bots: botsList }),
      getBot: async (input) => {
        const found = botsList.find((b) => b.bot.id === input.botId) ?? null;
        return { found: Boolean(found), summary: found };
      },
      readBotBrain: async (input) => {
        const found = botsList.find((b) => b.bot.id === input.botId) ?? botsList[0]!;
        return {
          bot: found.bot,
          hostId: "m4",
          canEdit: true,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "# Core",
          coreMemoryBytes: 6,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          threads: found.threads,
          archivedThreads: [],
          evolutionProposals: [],
          skills: [],
          guardrailStatus: {
            dailySpentUsd: 0,
            dailyBudgetUsd: 5,
            autoRunsLastHour: 0,
            maxAutoRunsPerHour: 12,
            pausedByGuardrail: false,
            pauseReason: null,
          },
          recentRuns: [],
        };
      },
      markBotRead: async (input) => {
        const found = botsList.find((b) => b.bot.id === input.botId) ?? null;
        return { ok: true, summary: found };
      },
      getBotInbox: async () => {
        inboxCalls += 1;
        return {
          hostId: "m4",
          needsInput: [
            {
              botId: "bot-2",
              botName: "Ops Beta",
              threadId: "thr_ops_perm",
              threadTitle: "Approve Restart",
              status: "waiting_permission",
              pendingPermissions: 1,
              lastActivityAt: "2026-12-15T12:00:00.000Z",
            },
          ],
          pendingEvolution: [
            {
              proposalId: "prop_1",
              botId: "bot-3",
              botName: "Liaison Gamma",
              target: "soul",
              skillId: null,
              title: "Update greeting SOP",
              createdAt: "2026-12-15T11:30:00.000Z",
            },
          ],
          activities: [
            {
              id: "act_1",
              botId: "bot-1",
              botName: "Conductor Alpha",
              kind: "delegation",
              status: "completed",
              summary: "Reviewed PR #42",
              at: "2026-12-15T11:00:00.000Z",
              threadId: "thr_bot-1_main",
              triggerRunId: null,
            },
          ],
        };
      },
    });

    const openedTargets: Array<{
      hostId: string;
      botId: string;
      threadId?: string;
      inspectorTab?: BotWorkbenchInspectorTab;
    }> = [];
    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      setActiveTeamCollabBot({ hostId: "m4", botId: "bot-2", threadId: "thr_ops_perm" });

      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotDock, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            isCompactOrTouch: false,
            onOpenBot: (target) => openedTargets.push(target),
          }),
        );
      });
      await act(async () => {
        updateSidebarPreferences({
          botDockCollapsed: false,
          botDockDismissed: false,
          botDockScopeFilter: "all",
          pinnedBotKeys: ["m4:bot-1", "m4:bot-2"],
          botOrder: ["m4:bot-1", "m4:bot-2", "m4:bot-3", "m4:bot-4", "m4:bot-5", "m4:bot-6"],
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      // Trigger explicit 280px sidebar layout -> I1 fits 5 exact slots (4 bots + "+2" ghost tile, zero ScrollView)
      const dockRootWithLayout = renderer!.root.findAll(
        (n) => typeof n.props?.onLayout === "function",
      )[0];
      expect(dockRootWithLayout).toBeDefined();
      await act(async () => {
        dockRootWithLayout!.props.onLayout({
          nativeEvent: { layout: { width: 280, height: 112 } },
        });
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);

      // Zero fontSize <= 9 anywhere in BotDock / BotAvatar tree
      const tooSmallFonts = renderer!.root.findAll((n) => {
        const flat = StyleSheet.flatten(n.props?.style) as { fontSize?: unknown } | undefined;
        return typeof flat?.fontSize === "number" && flat.fontSize <= 9;
      });
      expect(tooSmallFonts).toEqual([]);

      // Noise removal: single host hides hostDot; no scope pill rendered in BotAvatar
      expect(renderer!.root.findAll((n) => n.props?.testID === "bot-avatar-host-dot")).toEqual([]);
      const avatarText = renderer!.root
        .findAll((n) => n.type === BotAvatar)
        .map((n) => collectLocalText(n))
        .join("|");
      expect(avatarText).not.toContain("Me");
      expect(avatarText).not.toContain("T");

      // I1: Adaptive 4-col wrapping grid inside bot-dock-tiles-row (6 bots + inline New tile, width 61 at 280px, height 80, no ScrollView)
      const getHeightTiles = (targetHeight: number) => {
        const row = renderer!.root.findAll((n) => n.props?.testID === "bot-dock-tiles-row")[0]!;
        expect(row.findAll((n) => n.type === RNScrollView)).toEqual([]);
        return row.findAll((n) => {
          if (typeof n.type === "string" || typeof n.props?.style === "function") return false;
          const flat = StyleSheet.flatten(n.props?.style) as
            | { width?: number; height?: number }
            | undefined;
          return flat?.height === targetHeight;
        });
      };
      const tileBoxesNarrow = getHeightTiles(80);
      expect(tileBoxesNarrow).toHaveLength(7);
      for (const box of tileBoxesNarrow) {
        const flatTile = StyleSheet.flatten(box.props.style) as { width?: number; height?: number };
        expect(flatTile.width).toBe(61);
        expect(flatTile.height).toBe(80);
      }

      // Wide sidebar (>= 320px) bumps tile width to 64px while keeping 80px height
      await act(async () => {
        dockRootWithLayout!.props.onLayout({
          nativeEvent: { layout: { width: 320, height: 112 } },
        });
      });
      const tileBoxesWide = getHeightTiles(80);
      expect(tileBoxesWide).toHaveLength(7);
      for (const box of tileBoxesWide) {
        const flatTile = StyleSheet.flatten(box.props.style) as { width?: number; height?: number };
        expect(flatTile.width).toBe(64);
        expect(flatTile.height).toBe(80);
      }
      await act(async () => {
        dockRootWithLayout!.props.onLayout({
          nativeEvent: { layout: { width: 280, height: 112 } },
        });
      });

      // B-Ortho: Active tile (bot-2, waiting_permission) uses surface2 + neutral border + 20x2 bottom accent bar,
      // while its BotAvatar keeps waiting_permission statusWarning borderWidth=2 ring!
      const activeTile = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => n.props?.accessibilityLabel === "Ops Beta");
      expect(activeTile?.props.accessibilityState).toEqual({ selected: true });
      const activeBar = renderer!.root.findAll(
        (n) =>
          n.props?.testID === "bot-tile-active-bar" &&
          n.parent?.props?.testID !== "bot-tile-active-bar",
      );
      expect(activeBar).toHaveLength(1);
      expect(StyleSheet.flatten(activeBar[0]!.props.style)?.backgroundColor).toBe(
        TEST_THEME.colors.accent,
      );
      const opsAvatarFrame = activeTile!.findAll(
        (n) =>
          n.props?.testID === "bot-avatar-frame" && n.parent?.props?.testID !== "bot-avatar-frame",
      )[0]!;
      const opsFrameStyle = StyleSheet.flatten(opsAvatarFrame.props.style);
      expect(opsFrameStyle?.borderColor).toBe(TEST_THEME.colors.border);
      expect(opsFrameStyle?.borderWidth).toBe(StyleSheet.hairlineWidth);

      // Color discipline: all avatar tiles use neutral hairline border; unread bot (bot-3) uses statusDanger text
      const liaisonTile = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => n.props?.accessibilityLabel === "Liaison Gamma")!;
      const liaisonAvatarStyle = StyleSheet.flatten(
        liaisonTile.findAll(
          (n) =>
            n.props?.testID === "bot-avatar-frame" &&
            n.parent?.props?.testID !== "bot-avatar-frame",
        )[0]!.props.style,
      );
      expect(liaisonAvatarStyle?.borderColor).toBe(TEST_THEME.colors.border);
      expect(liaisonAvatarStyle?.borderWidth).toBe(StyleSheet.hairlineWidth);
      const unreadStatusNode = liaisonTile.findAll(
        (n) =>
          n.props?.numberOfLines === 1 &&
          n.parent?.props?.numberOfLines !== 1 &&
          collectLocalText(n) === "bots.statusUnread",
      )[0]!;
      expect(StyleSheet.flatten(unreadStatusNode.props?.style)?.color).toBe(
        TEST_THEME.colors.statusDanger,
      );

      // Independent collapse chevron lives directly in header without opening menu
      const collapseHeaderBtn = renderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "bots.collapseDock" &&
          n.parent?.props?.accessibilityLabel !== "bots.collapseDock",
      )[0];
      expect(collapseHeaderBtn).toBeDefined();

      // Open Actions menu via sibling ⋯ button for pinned bot-2, verify quick-jump thread, and move left inside pinned zone
      const menuBtns = renderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "bots.tileActionsA11y" &&
          n.parent?.props?.accessibilityLabel !== "bots.tileActionsA11y",
      );
      expect(menuBtns.length).toBe(6);
      await act(async () => {
        menuBtns[1]!.props.onPress();
      });
      expect(collectLocalText(renderer!.root)).toContain("Approve Restart");
      const moveLeftBtn = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("bots.menuMoveLeft"));
      expect(moveLeftBtn).toBeDefined();
      await act(async () => {
        moveLeftBtn!.props.onPress();
      });

      // Moving pinned bot-2 left swaps pinned order inside pinned zone and keeps botOrder >= pinnedBotKeys
      const prefsAfterMove = getSidebarPreferences();
      expect(prefsAfterMove.pinnedBotKeys).toEqual(["m4:bot-2", "m4:bot-1"]);
      expect(prefsAfterMove.botOrder.slice(0, 2)).toEqual(["m4:bot-2", "m4:bot-1"]);

      // H1 Header ⋯ options menu sets scopeFilter -> shows clearable filter chip -> resets to "all" -> set "team" again
      const openDockOptionsAndPick = async (filterText: string) => {
        const dockMenuBtn = renderer!.root.findAll(
          (n) =>
            typeof n.type !== "string" &&
            typeof n.props?.onPress === "function" &&
            n.props?.accessibilityLabel === "bots.dockMenuA11y",
        )[0];
        expect(dockMenuBtn).toBeDefined();
        await act(async () => {
          dockMenuBtn!.props.onPress();
        });
        const optionBtn = renderer!.root
          .findAll((n) => typeof n.props?.onPress === "function")
          .find((n) => collectLocalText(n) === filterText);
        expect(optionBtn).toBeDefined();
        await act(async () => {
          optionBtn!.props.onPress();
        });
      };

      await openDockOptionsAndPick("bots.filterTeam");
      expect(getSidebarPreferences().botDockScopeFilter).toBe("team");
      const clearFilterBtn = renderer!.root.findAll(
        (n) =>
          typeof n.type !== "string" &&
          typeof n.props?.onPress === "function" &&
          typeof n.props?.accessibilityLabel === "string" &&
          n.props.accessibilityLabel.startsWith("bots.dockClearFilterA11y"),
      )[0];
      expect(clearFilterBtn).toBeDefined();
      await act(async () => {
        clearFilterBtn!.props.onPress();
      });
      expect(getSidebarPreferences().botDockScopeFilter).toBe("all");
      await openDockOptionsAndPick("bots.filterTeam");
      expect(getSidebarPreferences().botDockScopeFilter).toBe("team");

      // Open Live Inbox Sheet via +N / inbox trigger (on-demand getBotInbox called once)
      expect(inboxCalls).toBe(0);
      const openInboxBtn = renderer!.root.findAll(
        (n) =>
          typeof n.type !== "string" &&
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "bots.openInboxA11y",
      )[0];
      expect(openInboxBtn).toBeDefined();
      await act(async () => {
        openInboxBtn!.props.onPress();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(inboxCalls).toBe(1);
      const inboxText = collectLocalText(renderer!.root);
      expect(inboxText).toContain("Approve Restart");
      expect(inboxText).toContain("Update greeting SOP");
      expect(inboxText).toContain("Reviewed PR #42");

      // Click pending evolution row -> routes directly to inspectorTab="setup"
      const evoBtn = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("Update greeting SOP"));
      expect(evoBtn).toBeDefined();
      await act(async () => {
        evoBtn!.props.onPress();
      });
      expect(openedTargets.at(-1)).toEqual(
        expect.objectContaining({
          hostId: "m4",
          botId: "bot-3",
          inspectorTab: "setup",
        }),
      );

      // Compact / Mobile mode renders 1-line strip without permanent tile ⋯ buttons and supports long-press menu
      await act(async () => {
        renderer!.update(
          React.createElement(BotDock, {
            theme: TEST_THEME,
            actorMemberId: "jerry",
            isCompactOrTouch: true,
            onOpenBot: (target) => openedTargets.push(target),
          }),
        );
      });
      expect(collectNativeViolations(renderer!.root)).toEqual([]);
      expect(collectLocalText(renderer!.root)).toContain("bots.filterTeam");
      expect(
        renderer!.root.findAll((n) => n.props?.accessibilityLabel === "bots.tileActionsA11y"),
      ).toEqual([]);
      const compactBotBtn = renderer!.root
        .findAll((n) => typeof n.props?.onLongPress === "function")
        .find((n) => n.props?.accessibilityLabel === "Ops Beta");
      expect(compactBotBtn).toBeDefined();
      await act(async () => {
        compactBotBtn!.props.onLongPress();
      });
      expect(collectLocalText(renderer!.root)).toContain("bots.menuOpenWorkbench");

      // BotWorkbenchScreen opens requested inspectorTab and updates activeBot store
      let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
      try {
        await act(async () => {
          wbRenderer = TestRenderer.create(
            React.createElement(BotWorkbenchScreen, {
              theme: TEST_THEME,
              host: { id: "m4", label: "m4" },
              layout: { compact: false, platform: "ios" },
              params: {
                hostId: "m4",
                botId: "bot-3",
                inspectorTab: "skills",
                actorMemberId: "jerry",
              },
            }),
          );
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
        expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
        expect(collectLocalText(wbRenderer!.root)).toContain("bots.privateSkillsTitle");
        expect(getActiveTeamCollabBot()).toEqual({
          hostId: "m4",
          botId: "bot-3",
          threadId: "thr_liaison_u",
        });
      } finally {
        if (wbRenderer) {
          await act(async () => {
            updateSidebarPreferences({ botWorkbenchInspectorOpen: false });
          });
          await act(async () => wbRenderer!.unmount());
        }
      }
      expect(getActiveTeamCollabBot()).toBeNull();
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("prioritizes persisted lastThreadByBot over Primary, falls back to Primary then urgent when missing/archived, and honors explicit threadId", async () => {
    setPlatformOs("ios");
    const openedTargets: Array<{ hostId: string; botId: string; threadId?: string }> = [];
    const baseThreads: BotRuntimeSummary["threads"] = [
      {
        threadId: "thr_primary",
        botId: "conductor-1",
        agentId: "ag_bot_1",
        title: "Primary",
        isPrimary: true,
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:00:00.000Z",
        lastActivityAt: "2026-12-17T01:00:00.000Z",
      },
      {
        threadId: "thr_saved",
        botId: "conductor-1",
        agentId: "ag_bot_2",
        title: "Saved",
        isPrimary: false,
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:10:00.000Z",
        lastActivityAt: "2026-12-17T02:00:00.000Z",
      },
      {
        threadId: "thr_unread",
        botId: "conductor-1",
        agentId: "ag_bot_3",
        title: "Unread",
        isPrimary: false,
        unread: true,
        liveStatus: "unread",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:20:00.000Z",
        lastActivityAt: "2026-12-17T03:00:00.000Z",
      },
      {
        threadId: "thr_urgent",
        botId: "conductor-1",
        agentId: "ag_bot_4",
        title: "Urgent",
        isPrimary: false,
        unread: true,
        liveStatus: "needs_input",
        createdByMemberId: "jerry",
        createdAt: "2026-12-17T00:25:00.000Z",
        lastActivityAt: "2026-12-17T02:30:00.000Z",
      },
    ];
    let currentThreads = baseThreads;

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
      listBots: async () => ({
        hostId: "m4",
        bots: [
          {
            ...SAMPLE_BOT_SUMMARY,
            threads: currentThreads,
            activeThreadCount: currentThreads.length,
            unreadCount: 2,
            needsInputCount: 1,
            status: "needs_input",
          },
        ],
      }),
    });

    updateSidebarPreferences({
      botWorkbenchUi: {
        lastThreadByBot: { "m4:conductor-1": "thr_saved" },
        draftByThread: {},
        inspectorTabByBot: {},
        splitWidth: 1200,
      },
    });

    const clickTile = async () => {
      let renderer: TestRenderer.ReactTestRenderer | null = null;
      try {
        await act(async () => {
          renderer = TestRenderer.create(
            <BotDock
              theme={TEST_THEME}
              actorMemberId="jerry"
              isCompactOrTouch={false}
              onOpenBot={(target) => openedTargets.push(target)}
            />,
          );
          await new Promise((r) => setTimeout(r, 25));
        });
        const botTile = renderer!.root.find(
          (n) =>
            n.props?.accessibilityLabel === "Release Conductor" &&
            n.parent?.props?.accessibilityLabel !== "Release Conductor",
        );
        await act(async () => {
          botTile.props.onPress();
        });
      } finally {
        if (renderer) {
          await act(async () => renderer!.unmount());
        }
      }
    };

    try {
      // 1. Valid saved lastThreadByBot wins over Primary and urgent/unread
      await clickTile();
      expect(openedTargets[0]?.threadId).toBe("thr_saved");

      // 2. Deleted/archived lastThreadByBot -> falls back to Primary over unread/urgent
      updateSidebarPreferences({
        botWorkbenchUi: {
          lastThreadByBot: { "m4:conductor-1": "thr_deleted_missing" },
          draftByThread: {},
          inspectorTabByBot: {},
          splitWidth: 1200,
        },
      });
      await clickTile();
      expect(openedTargets[1]?.threadId).toBe("thr_primary");

      // 3. No active Primary and no saved thread -> falls back to urgent (needs_input)
      currentThreads = baseThreads.map((t) => ({ ...t, isPrimary: false }));
      updateSidebarPreferences({
        botWorkbenchUi: {
          lastThreadByBot: {},
          draftByThread: {},
          inspectorTabByBot: {},
          splitWidth: 1200,
        },
      });
      await clickTile();
      expect(openedTargets[2]?.threadId).toBe("thr_urgent");
    } finally {
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("does not elevate persisted lastThreadByBot to explicit threadId on BotDock cold start", async () => {
    setPlatformOs("ios");
    const openedTargets: Array<{ hostId: string; botId: string; threadId?: string }> = [];

    // Loaded summaries only contain conductor-1; cold-bot is not in summaries yet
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
      listBots: async () => ({ hostId: "m4", bots: [SAMPLE_BOT_SUMMARY] }),
      getBotInbox: async () => ({
        hostId: "m4",
        needsInput: [
          {
            botId: "cold-bot",
            botName: "Cold Bot",
            threadId: "thr_explicit_urgent",
            threadTitle: "Urgent Check",
            status: "needs_input",
            pendingPermissions: 0,
            lastActivityAt: "2026-12-18T10:00:00.000Z",
          },
        ],
        pendingEvolution: [
          {
            botId: "cold-bot",
            botName: "Cold Bot",
            proposalId: "evo_cold_1",
            target: "soul",
            skillId: null,
            title: "Refine Soul",
            createdAt: "2026-12-18T10:05:00.000Z",
          },
        ],
        activities: [],
      }),
    });

    updateSidebarPreferences({
      botDockCollapsed: false,
      botWorkbenchUi: {
        lastThreadByBot: { "m4:cold-bot": "thr_stale_saved" },
        draftByThread: {},
        inspectorTabByBot: {},
        splitWidth: 1200,
      },
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotDock
            theme={TEST_THEME}
            actorMemberId="jerry"
            isCompactOrTouch={false}
            onOpenBot={(target) => openedTargets.push(target)}
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });

      const openInboxFromMenu = async () => {
        const menuTrigger = renderer!.root.find(
          (n) =>
            n.props?.accessibilityLabel === "bots.dockMenuA11y" &&
            n.parent?.props?.accessibilityLabel !== "bots.dockMenuA11y",
        );
        await act(async () => {
          menuTrigger.props.onPress();
        });
        const inboxAction = renderer!.root
          .findAll((n) => typeof n.props?.onPress === "function")
          .find((n) => {
            const visit = (x: ReactTestInstance | string): string =>
              typeof x === "string" ? x : x.children.map(visit).join("");
            return visit(n).includes("bots.inboxOpenAllAction");
          })!;
        await act(async () => {
          inboxAction.props.onPress();
          await new Promise((r) => setTimeout(r, 25));
        });
      };

      // 1. Evolution item for unloaded bot opens without threadId -> must NOT pass thr_stale_saved as explicit threadId
      await openInboxFromMenu();
      const evoCard = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => {
          const visit = (x: ReactTestInstance | string): string =>
            typeof x === "string" ? x : x.children.map(visit).join("");
          return visit(n).includes("Cold Bot") && visit(n).includes("Refine Soul");
        })!;
      await act(async () => {
        evoCard.props.onPress();
      });
      expect(openedTargets[0]).toEqual(
        expect.objectContaining({
          hostId: "m4",
          botId: "cold-bot",
          inspectorTab: "setup",
        }),
      );
      expect(openedTargets[0]?.threadId).toBeUndefined();

      // 2. Explicit urgent item preserves explicit threadId even when matchedItem is absent
      await openInboxFromMenu();
      const urgentCard = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => {
          const visit = (x: ReactTestInstance | string): string =>
            typeof x === "string" ? x : x.children.map(visit).join("");
          return visit(n).includes("Cold Bot") && visit(n).includes("Urgent Check");
        })!;
      await act(async () => {
        urgentCard.props.onPress();
      });
      expect(openedTargets[1]).toEqual(
        expect.objectContaining({
          hostId: "m4",
          botId: "cold-bot",
          threadId: "thr_explicit_urgent",
        }),
      );
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("renders BotDock drift alert pill badge safely on iOS when driftAlertTaskCount > 0 (MEDIUM #9)", async () => {
    setPlatformOs("ios");
    const driftBot: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      status: "idle",
      unreadCount: 0,
      driftAlertTaskCount: 2,
      threads: [
        {
          threadId: "thr_primary",
          botId: "conductor-1",
          agentId: "ag_bot_1",
          title: "Main",
          isPrimary: true,
          createdByMemberId: "jerry",
          createdAt: "2026-12-17T00:00:00.000Z",
          lastActivityAt: "2026-12-17T01:00:00.000Z",
        },
      ],
    };
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (ws) => ({
        workspaceId: ws,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({
        hostId: "m4",
        bots: [driftBot],
        memberRoster: [],
      }),
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotDock
            theme={TEST_THEME}
            actorMemberId="jerry"
            isCompactOrTouch={false}
            onOpenBot={() => {}}
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });

      const badge = renderer!.root.find((n) => n.props?.testID === "bot-dock-drift-alert-badge");
      expect(badge).toBeDefined();
      expect(collectTextContent(badge).join(" ")).toContain("2");
      const tooSmallFonts = renderer!.root.findAll((n) => {
        const flat = StyleSheet.flatten(n.props?.style) as { fontSize?: unknown } | undefined;
        return typeof flat?.fontSize === "number" && flat.fontSize <= 9;
      });
      expect(tooSmallFonts).toEqual([]);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("renders primary_fallback badge with tooltip on web and native-safe accessibilityHint on iOS in BotInboxSheet and BotSkillsTriggersPanels", async () => {
    expect(zhCNMessages.bots.deliveryPrimaryFallback).toBe("回落主线程");
    expect(enMessages.bots.deliveryPrimaryFallback).toBe("Fallback · primary thread");

    const fallbackReason = "Provider quota exceeded";
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: async (ws) => ({
        workspaceId: ws,
        owner: null,
        gitConfigured: false,
        isWorktree: false,
      }),
      fetchSnapshot: async () => {
        throw new Error("unused");
      },
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
      listBots: async () => ({
        hostId: "m4",
        bots: [SAMPLE_BOT_SUMMARY],
        memberRoster: [],
      }),
      getBotInbox: async () => ({
        hostId: "m4",
        needsInput: [],
        pendingEvolution: [
          {
            proposalId: "evo_inbox_user_1",
            botId: "conductor-1",
            botName: "Conductor",
            target: "user_override",
            skillId: null,
            title: "Bot-local summary note",
            createdAt: "2026-12-21T00:00:00.000Z",
          },
        ],
        activities: [
          {
            id: "act_fb",
            botId: "conductor-1",
            botName: "Conductor",
            kind: "schedule",
            status: "queued",
            summary: "Queued scheduled run 'Morning Patrol'",
            delivery: "primary_fallback",
            fallbackReason,
            at: "2026-12-20T09:00:00.000Z",
            threadId: null,
            triggerRunId: "run_fb",
          },
          {
            id: "act_ded",
            botId: "conductor-1",
            botName: "Conductor",
            kind: "schedule",
            status: "queued",
            summary: "Queued scheduled run 'Evening Check'",
            delivery: "dedicated",
            at: "2026-12-20T08:00:00.000Z",
            threadId: "thr_sched_1",
            triggerRunId: "run_ded",
          },
        ],
      }),
    });

    const sampleRuns = [
      {
        runId: "run_fb",
        botId: "conductor-1",
        source: "schedule" as const,
        triggerId: "patrol",
        status: "queued" as const,
        summary: "Queued scheduled run 'Morning Patrol'",
        delivery: "primary_fallback" as const,
        fallbackReason,
        createdAt: "2026-12-20T09:00:00.000Z",
      },
      {
        runId: "run_ded",
        botId: "conductor-1",
        source: "schedule" as const,
        triggerId: "evening",
        status: "queued" as const,
        summary: "Queued scheduled run 'Evening Check'",
        delivery: "dedicated" as const,
        createdAt: "2026-12-20T08:00:00.000Z",
      },
    ];

    try {
      for (const os of ["web", "ios"] as const) {
        setPlatformOs(os);
        const setAttrSpy = vi.fn();
        const nodeMock = () => ({
          setAttribute: setAttrSpy,
          removeAttribute: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        });

        let inboxRenderer: TestRenderer.ReactTestRenderer | null = null;
        let triggersRenderer: TestRenderer.ReactTestRenderer | null = null;
        try {
          await act(async () => {
            inboxRenderer = TestRenderer.create(
              <BotInboxSheet
                open
                onOpenChange={() => {}}
                theme={TEST_THEME}
                actorMemberId="jerry"
                summaries={[SAMPLE_BOT_SUMMARY]}
                pinnedBotKeys={[]}
                botOrder={[]}
                activeBot={null}
                scopeFilter="all"
                onChangeScopeFilter={() => {}}
                alertSignature="sig_1"
                onOpenTarget={() => {}}
                onTogglePin={() => {}}
                onMoveBot={() => {}}
                onOpenMenu={() => {}}
                onCreateBot={() => {}}
              />,
              { createNodeMock: nodeMock },
            );
            await new Promise((r) => setTimeout(r, 25));
          });

          const inboxFallbackBadges = inboxRenderer!.root.findAll(
            (n) =>
              n.props?.testID === "bot-inbox-activity-fallback-act_fb" &&
              n.parent?.props?.testID !== "bot-inbox-activity-fallback-act_fb",
          );
          expect(inboxFallbackBadges).toHaveLength(1);
          expect(collectTextContent(inboxRenderer!.root)).toContain(
            "bots.inboxEvolutionTagUserOverride",
          );
          expect(
            inboxRenderer!.root.findAll(
              (n) => n.props?.testID === "bot-inbox-activity-fallback-act_ded",
            ),
          ).toHaveLength(0);
          expect(inboxFallbackBadges[0]!.props.accessibilityHint).toBe(fallbackReason);

          await act(async () => {
            triggersRenderer = TestRenderer.create(
              <BotSkillsTriggersPanels
                activeTab="triggers"
                theme={TEST_THEME}
                hostEntry={reg.entry}
                bot={SAMPLE_BOT_SUMMARY.bot}
                actorMemberId="jerry"
                canEdit
                skills={[]}
                configuredSecretKeys={[]}
                recentRuns={sampleRuns}
                onRefreshBrain={async () => {}}
              />,
              { createNodeMock: nodeMock },
            );
          });

          const runFallbackBadges = triggersRenderer!.root.findAll(
            (n) =>
              n.props?.testID === "bot-run-fallback-badge-run_fb" &&
              n.parent?.props?.testID !== "bot-run-fallback-badge-run_fb",
          );
          expect(runFallbackBadges).toHaveLength(1);
          expect(
            triggersRenderer!.root.findAll(
              (n) => n.props?.testID === "bot-run-fallback-badge-run_ded",
            ),
          ).toHaveLength(0);
          expect(runFallbackBadges[0]!.props.accessibilityHint).toBe(fallbackReason);

          if (os === "web") {
            expect(setAttrSpy).toHaveBeenCalledWith("title", fallbackReason);
          } else {
            expect(setAttrSpy).not.toHaveBeenCalled();
            expect(collectNativeViolations(inboxRenderer!.root)).toEqual([]);
            expect(collectNativeViolations(triggersRenderer!.root)).toEqual([]);
          }
        } finally {
          if (inboxRenderer) {
            await act(async () => inboxRenderer!.unmount());
          }
          if (triggersRenderer) {
            await act(async () => triggersRenderer!.unmount());
          }
        }
      }
    } finally {
      reg.dispose();
    }
  });

  it("hides background bots in BotDock by default while keeping alert counts, persists showHiddenBots toggle, filters Composer, and keeps AgentBotsPanel unfiltered", async () => {
    setPlatformOs("web");
    resetSidebarPreferencesForTests();
    const { AgentBotComposerItem } = await import("../client/agent-bot-composer.js");
    const { AgentBotsPanel } = await import("../client/agent-bots-panel.js");

    const visibleBot: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "vis-conductor",
        name: "Visible Conductor",
        shortName: "Vis",
        scope: "team",
        hidden: false,
      },
      status: "idle",
      unreadCount: 0,
      needsInputCount: 0,
      unreadThreadCount: 0,
      pendingEvolutionCount: 0,
      driftAlertTaskCount: 0,
      threads: [],
    };
    const hiddenBot: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "bg-curator",
        name: "Nightly Curator",
        shortName: "Curator",
        scope: "team",
        hidden: true,
      },
      status: "waiting_permission",
      unreadCount: 2,
      needsInputCount: 1,
      unreadThreadCount: 2,
      pendingEvolutionCount: 1,
      driftAlertTaskCount: 1,
      threads: [],
    };

    const openedTargets: Array<{ hostId: string; botId: string }> = [];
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
      listBots: async () => ({ hostId: "m4", bots: [visibleBot, hiddenBot] }),
      getAgentBots: async (input) => ({
        hostId: "m4",
        agentId: input.agentId,
        attachedBotIds: ["bg-curator"],
        attachedBotRoles: { "bg-curator": "collaborator" },
        attachedBots: [hiddenBot],
        availableBots: [visibleBot, hiddenBot],
        delegations: [],
        ownerClaimed: true,
        pendingReload: false,
      }),
      setAgentBots: async (input) => ({
        ok: true,
        hostId: "m4",
        agentId: input.agentId ?? "ag_human_1",
        attachedBotIds: input.botIds,
        attachedBotRoles: input.botRoles ?? {},
        attachedBots: [hiddenBot],
        reloadStatus: "reloaded",
      }),
    });

    let dockRenderer: TestRenderer.ReactTestRenderer | null = null;
    let composerRenderer: TestRenderer.ReactTestRenderer | null = null;
    let panelRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        dockRenderer = TestRenderer.create(
          <BotDock
            theme={TEST_THEME}
            actorMemberId="jerry"
            isCompactOrTouch={false}
            onOpenBot={(target) => openedTargets.push(target)}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      // Default: hidden bot is excluded from frontstage tiles, while alerts stay counted
      const initialText = collectTextContent(dockRenderer!.root).join(" ").replace(/\s+/g, " ");
      expect(initialText).toContain("Vis");
      expect(initialText).not.toContain("Curator");
      expect(initialText).toContain("! 1");
      expect(initialText).toContain("✦ 1");
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-dock-drift-alert-badge").length,
      ).toBeGreaterThan(0);
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-dock-background-group"),
      ).toHaveLength(0);

      // Open dock menu and enable "Show hidden bots"
      const menuBtn = dockRenderer!.root.findAll(
        (n) => n.props?.accessibilityLabel === "bots.dockMenuA11y",
      )[0]!;
      await act(async () => {
        menuBtn.props.onPress();
      });
      const toggleBtn = dockRenderer!.root.findAll(
        (n) => n.props?.testID === "bot-dock-toggle-hidden-bots",
      )[0]!;
      await act(async () => {
        toggleBtn.props.onPress();
      });

      expect(getSidebarPreferences().botWorkbenchUi.showHiddenBots).toBe(true);
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-dock-background-group").length,
      ).toBeGreaterThan(0);
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-dock-hidden-badge-bg-curator")
          .length,
      ).toBeGreaterThan(0);

      // Collapse and re-expand background group
      const groupToggle = dockRenderer!.root.findAll(
        (n) => n.props?.testID === "bot-dock-background-group-toggle",
      )[0]!;
      await act(async () => {
        groupToggle.props.onPress();
      });
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-dock-background-list"),
      ).toHaveLength(0);
      await act(async () => {
        groupToggle.props.onPress();
      });
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-dock-background-list").length,
      ).toBeGreaterThan(0);

      // Click hidden bot row opens Workbench
      const bgRowBtn = dockRenderer!.root.findAll(
        (n) => n.props?.accessibilityLabel === "Nightly Curator",
      )[0]!;
      await act(async () => {
        bgRowBtn.props.onPress();
      });
      expect(openedTargets[0]).toEqual(
        expect.objectContaining({ hostId: "m4", botId: "bg-curator" }),
      );

      // Remount verifies persisted preference stays true
      await act(async () => dockRenderer!.unmount());
      dockRenderer = null;
      await act(async () => {
        dockRenderer = TestRenderer.create(
          <BotDock theme={TEST_THEME} actorMemberId="jerry" isCompactOrTouch={false} />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-dock-background-group").length,
      ).toBeGreaterThan(0);

      // Composer filters out hidden bots
      composerMockBox.current = {
        ...composerMockBox.current,
        agent: { id: "ag_human_1", metadata: {} },
      };
      await act(async () => {
        composerRenderer = TestRenderer.create(
          <AgentBotComposerItem
            theme={TEST_THEME}
            host={{ id: "m4", label: "m4" } as never}
            layout={{ compact: false, width: 800, height: 600, platform: "web" } as never}
          />,
        );
      });
      const triggerBtn = composerRenderer!.root.findAll(
        (n) => n.props?.accessibilityLabel === "bots.composerBtnA11y",
      )[0]!;
      await act(async () => {
        triggerBtn.props.onPress();
        await new Promise((r) => setTimeout(r, 30));
      });
      const composerText = collectTextContent(composerRenderer!.root).join(" ");
      expect(composerText).toContain("Visible Conductor");
      expect(composerText).not.toContain("Nightly Curator");

      // AgentBotsPanel does NOT filter hidden bots
      await act(async () => {
        panelRenderer = TestRenderer.create(
          React.createElement(AgentBotsPanel, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            params: { agentId: "ag_human_1" },
          } as never),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      const panelText = collectTextContent(panelRenderer!.root).join(" ");
      expect(panelText).toContain("Nightly Curator");
      expect(panelText).toContain("Visible Conductor");
    } finally {
      if (dockRenderer) await act(async () => dockRenderer!.unmount());
      if (composerRenderer) await act(async () => composerRenderer!.unmount());
      if (panelRenderer) await act(async () => panelRenderer!.unmount());
      reg.dispose();
    }
  });

  it("hides reorder actions for background bots and skips hidden neighbors when moving visible bots in all scope", async () => {
    setPlatformOs("web");
    resetSidebarPreferencesForTests();
    updateSidebarPreferences({
      botDockScopeFilter: "all",
      botWorkbenchUi: { showHiddenBots: true },
      pinnedBotKeys: [],
      botOrder: ["host-a:bot-bg", "host-a:bot-a", "host-a:bot-b"],
    });

    const makeBot = (id: string, name: string, hidden: boolean): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      hostId: "host-a",
      canEdit: true,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id,
        name,
        shortName: name,
        scope: "team",
        hidden,
      },
      status: "idle",
      unreadCount: 0,
      needsInputCount: 0,
      unreadThreadCount: 0,
      pendingEvolutionCount: 0,
      driftAlertTaskCount: 0,
      threads: [],
    });

    const botBg = makeBot("bot-bg", "BG", true);
    const botA = makeBot("bot-a", "Alpha", false);
    const botB = makeBot("bot-b", "Beta", false);

    const reg = registerTeamCollabHost({
      hostId: "host-a",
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
      listBots: async () => ({ hostId: "host-a", bots: [botBg, botA, botB] }),
    });

    const findMenuButtons = (root: TestRenderer.ReactTestInstance) =>
      root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "bots.tileActionsA11y" &&
          n.parent?.props?.accessibilityLabel !== "bots.tileActionsA11y",
      );

    let dockRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        dockRenderer = TestRenderer.create(
          <BotDock theme={TEST_THEME} actorMemberId="jerry" isCompactOrTouch={false} />,
        );
        await new Promise((r) => setTimeout(r, 40));
      });

      // (a) Background bot ⋯ menu hides Pin / Move Left / Move Right while keeping Workbench & Edit
      const initialMenuBtns = findMenuButtons(dockRenderer!.root);
      expect(initialMenuBtns).toHaveLength(3); // Alpha, Beta, then BG in background group
      await act(async () => {
        initialMenuBtns[2]!.props.onPress();
      });
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-menu-pin-bot-bg"),
      ).toHaveLength(0);
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-menu-move-left-bot-bg"),
      ).toHaveLength(0);
      expect(
        dockRenderer!.root.findAll((n) => n.props?.testID === "bot-menu-move-right-bot-bg"),
      ).toHaveLength(0);
      const bgMenuText = collectTextContent(dockRenderer!.root).join(" ");
      expect(bgMenuText).toContain("bots.menuOpenWorkbench");
      expect(bgMenuText).toContain("bots.menuEdit");

      // Dismiss BG menu via its modal onOpenChange or opening Alpha menu directly
      await act(async () => {
        findMenuButtons(dockRenderer!.root)[0]!.props.onPress();
      });

      // (b1) With botOrder [bg, a, b], Move Left on Alpha does NOT swap with adjacent hidden BG
      const moveLeftAlpha = dockRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" && n.props?.testID === "bot-menu-move-left-bot-a",
      )[0]!;
      await act(async () => {
        moveLeftAlpha.props.onPress();
      });
      expect(getSidebarPreferences().botOrder).toEqual([
        "host-a:bot-bg",
        "host-a:bot-a",
        "host-a:bot-b",
      ]);

      // Move Left on Beta swaps Beta before Alpha while keeping BG at index 0
      await act(async () => {
        findMenuButtons(dockRenderer!.root)[1]!.props.onPress();
      });
      const moveLeftBeta1 = dockRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" && n.props?.testID === "bot-menu-move-left-bot-b",
      )[0]!;
      await act(async () => {
        moveLeftBeta1.props.onPress();
      });
      expect(getSidebarPreferences().botOrder).toEqual([
        "host-a:bot-bg",
        "host-a:bot-b",
        "host-a:bot-a",
      ]);

      // (b2) With botOrder [a, bg, b], Move Left on Beta skips hidden BG in one click
      await act(async () => {
        updateSidebarPreferences({
          botOrder: ["host-a:bot-a", "host-a:bot-bg", "host-a:bot-b"],
        });
      });
      await act(async () => {
        findMenuButtons(dockRenderer!.root)[1]!.props.onPress();
      });
      const moveLeftBeta2 = dockRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" && n.props?.testID === "bot-menu-move-left-bot-b",
      )[0]!;
      await act(async () => {
        moveLeftBeta2.props.onPress();
      });
      expect(getSidebarPreferences().botOrder).toEqual([
        "host-a:bot-b",
        "host-a:bot-a",
        "host-a:bot-bg",
      ]);
    } finally {
      if (dockRenderer) await act(async () => dockRenderer!.unmount());
      reg.dispose();
    }
  });

  it("renders Event Subscription threadMode selector, defaults to dedicated, and toggles existing subscription mode safely", async () => {
    setPlatformOs("ios");
    const updateBotCalls: Array<{
      eventSubscriptions?: Array<{ id: string; threadMode?: string }>;
    }> = [];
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
      updateBot: async (input) => {
        updateBotCalls.push({
          eventSubscriptions: input.eventSubscriptions?.map((e) => ({
            id: e.id,
            threadMode: e.threadMode,
          })),
        });
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotSkillsTriggersPanels, {
            activeTab: "triggers",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              eventSubscriptions: [
                {
                  id: "watch-issue",
                  eventKind: "triage.live_issue",
                  promptTemplate: "Check {workspace}",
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
      expect(collectNativeViolations(renderer.root)).toEqual([]);
      const toggleBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-event-thread-mode-watch-issue",
      )[0]!;
      expect(toggleBtn).toBeDefined();
      await act(async () => {
        await toggleBtn.props.onPress();
      });
      expect(updateBotCalls[0]?.eventSubscriptions).toEqual([
        { id: "watch-issue", threadMode: "primary" },
      ]);
      const newDedBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-new-event-thread-mode-dedicated",
      )[0];
      const newPriBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-new-event-thread-mode-primary",
      )[0];
      expect(newDedBtn).toBeDefined();
      expect(newPriBtn).toBeDefined();
    } finally {
      if (renderer) await act(async () => renderer.unmount());
      reg.dispose();
    }
  });

  it("renders and saves threadRotation controls for schedules and eventSubscriptions", async () => {
    setPlatformOs("ios");
    const updateBotCalls: Array<{
      schedules?: Array<{
        id: string;
        enabled?: boolean;
        threadRotation?: string;
        threadMode?: string;
        kind?: string;
        quietHoursStart?: string;
        quietHoursEnd?: string;
      }>;
      eventSubscriptions?: Array<{
        id: string;
        enabled?: boolean;
        threadRotation?: string;
      }>;
    }> = [];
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
      updateBot: async (input) => {
        updateBotCalls.push({
          schedules: input.schedules?.map((s) => ({
            id: s.id,
            enabled: s.enabled,
            threadRotation: s.threadRotation,
            threadMode: s.threadMode,
            kind: s.kind,
            quietHoursStart: s.quietHoursStart,
            quietHoursEnd: s.quietHoursEnd,
          })),
          eventSubscriptions: input.eventSubscriptions?.map((e) => ({
            id: e.id,
            enabled: e.enabled,
            threadRotation: e.threadRotation,
          })),
        });
        return { ok: true, summary: SAMPLE_BOT_SUMMARY };
      },
    });
    let renderer!: TestRenderer.ReactTestRenderer;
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
                  id: "daily-patrol",
                  name: "Daily Patrol",
                  kind: "cron",
                  intervalMinutes: 60,
                  cronExpr: "0 9 * * *",
                  quietHoursStart: "23:00",
                  quietHoursEnd: "07:00",
                  prompt: "Inspect status",
                  threadMode: "dedicated",
                  threadRotation: "daily",
                  enabled: false,
                },
              ],
              eventSubscriptions: [
                {
                  id: "watch-ci",
                  eventKind: "turn.pr_created",
                  promptTemplate: "Check {summary}",
                  threadMode: "dedicated",
                  enabled: false,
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
      expect(collectNativeViolations(renderer.root)).toEqual([]);

      // Clicking already-selected rotation chip is a no-op
      const schedDailyRowBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-schedule-thread-rotation-daily-patrol-daily",
      )[0]!;
      const evtNoneRowBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-event-thread-rotation-watch-ci-none",
      )[0]!;
      await act(async () => {
        await schedDailyRowBtn.props.onPress();
        await evtNoneRowBtn.props.onPress();
      });
      expect(updateBotCalls).toHaveLength(0);

      // Row rotation controls update schedule and event subscription directly
      const schedPerRunBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-schedule-thread-rotation-daily-patrol-per_run",
      )[0]!;
      expect(schedPerRunBtn).toBeDefined();
      await act(async () => {
        await schedPerRunBtn.props.onPress();
      });
      expect(updateBotCalls[0]?.schedules).toEqual([
        {
          id: "daily-patrol",
          enabled: false,
          threadRotation: "per_run",
          threadMode: "dedicated",
          kind: "cron",
          quietHoursStart: "23:00",
          quietHoursEnd: "07:00",
        },
      ]);

      const evtDailyBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-event-thread-rotation-watch-ci-daily",
      )[0]!;
      expect(evtDailyBtn).toBeDefined();
      await act(async () => {
        await evtDailyBtn.props.onPress();
      });
      expect(updateBotCalls[1]?.eventSubscriptions).toEqual([
        { id: "watch-ci", enabled: false, threadRotation: "daily" },
      ]);

      // Edit schedule populates form with existing threadRotation ('daily') and preserves enabled: false on submit
      const schedEditBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-schedule-edit-daily-patrol",
      )[0]!;
      await act(async () => {
        schedEditBtn.props.onPress();
      });
      const newSchedDailyChip = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-new-schedule-thread-rotation-daily",
      )[0]!;
      expect(newSchedDailyChip.props.accessibilityState).toEqual({ selected: true });
      const newSchedPerRunChip = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-new-schedule-thread-rotation-per_run",
      )[0]!;
      await act(async () => {
        newSchedPerRunChip.props.onPress();
      });
      const schedSubmitBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.findAll((child) => child.props?.children === "bots.addScheduleAction").length > 0,
      )[0]!;
      expect(schedSubmitBtn).toBeDefined();
      await act(async () => {
        await schedSubmitBtn.props.onPress();
      });
      expect(updateBotCalls[2]?.schedules).toEqual([
        {
          id: "daily-patrol",
          enabled: false,
          threadRotation: "per_run",
          threadMode: "dedicated",
          kind: "cron",
          quietHoursStart: "23:00",
          quietHoursEnd: "07:00",
        },
      ]);
      // Schedule draft fields reset to defaults after save
      const quietStartInput = renderer.root.findAll(
        (n) => n.props?.placeholder === "bots.quietStartPlaceholder",
      )[0]!;
      const quietEndInput = renderer.root.findAll(
        (n) => n.props?.placeholder === "bots.quietEndPlaceholder",
      )[0]!;
      expect(quietStartInput.props.value).toBe("");
      expect(quietEndInput.props.value).toBe("");
      expect(
        renderer.root.findAll((n) => n.props?.placeholder === "bots.scheduleCronPlaceholder"),
      ).toHaveLength(0);
      const newSchedNoneAfterReset = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-new-schedule-thread-rotation-none",
      )[0]!;
      expect(newSchedNoneAfterReset.props.accessibilityState).toEqual({ selected: true });

      // Edit event subscription echoes missing threadRotation as 'none' and preserves enabled: false on submit
      const evtEditBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" && n.props?.testID === "bot-event-edit-watch-ci",
      )[0]!;
      await act(async () => {
        evtEditBtn.props.onPress();
      });
      const newEvtNoneChip = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-new-event-thread-rotation-none",
      )[0]!;
      expect(newEvtNoneChip.props.accessibilityState).toEqual({ selected: true });
      const newEvtDailyChip = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.testID === "bot-new-event-thread-rotation-daily",
      )[0]!;
      await act(async () => {
        newEvtDailyChip.props.onPress();
      });
      const evtSubmitBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.findAll((c) => c.props?.children === "bots.addEventAction").length > 0,
      )[0]!;
      expect(evtSubmitBtn).toBeDefined();
      await act(async () => {
        await evtSubmitBtn.props.onPress();
      });
      expect(updateBotCalls[3]?.eventSubscriptions).toEqual([
        { id: "watch-ci", enabled: false, threadRotation: "daily" },
      ]);
    } finally {
      if (renderer) await act(async () => renderer.unmount());
      reg.dispose();
    }
  });

  it("sends threadMode='dedicated' with periodic-learning triggerId when running learning ad-hoc without an existing schedule", async () => {
    setPlatformOs("ios");
    const triggerCalls: Array<Record<string, unknown>> = [];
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
      triggerBotRun: async (input) => {
        triggerCalls.push({ ...input });
        return {
          ok: true,
          run: {
            runId: "run_learn_1",
            botId: input.botId,
            source: "manual",
            triggerId: input.dedicatedTriggerId ?? "manual",
            status: "queued",
            summary: "Queued",
            delivery: "dedicated",
            createdAt: "2026-12-20T10:00:00.000Z",
          },
        };
      },
    });
    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotInspectorPanels, {
            activeTab: "memory",
            theme: TEST_THEME,
            hostEntry: reg.entry,
            bot: {
              ...SAMPLE_BOT_SUMMARY.bot,
              schedules: [],
            },
            actorMemberId: "jerry",
            canEdit: true,
            soulMarkdown: "",
            coreMemoryMarkdown: "",
            coreMemoryBytes: 0,
            memoryDocs: [],
            mcpTemplates: [],
            configuredSecretKeys: [],
            skills: [],
            onRefreshBrain: async () => {},
          }),
        );
      });
      const runBtn = renderer.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.findAll(
            (c) => Array.isArray(c.children) && c.children.includes("bots.learningRunNowAction"),
          ).length > 0,
      )[0]!;
      expect(runBtn).toBeDefined();
      await act(async () => {
        await runBtn.props.onPress();
      });
      expect(triggerCalls).toHaveLength(1);
      expect(triggerCalls[0]).toEqual(
        expect.objectContaining({
          botId: SAMPLE_BOT_SUMMARY.bot.id,
          actorMemberId: "jerry",
          threadMode: "dedicated",
          dedicatedTriggerId: "periodic-learning",
        }),
      );
      expect(triggerCalls[0]?.scheduleId).toBeUndefined();
      expect(typeof triggerCalls[0]?.dedicatedTitle).toBe("string");
    } finally {
      if (renderer) await act(async () => renderer.unmount());
      reg.dispose();
    }
  });

  it("caps compact BotDock visible bot count dynamically down to floor 1 instead of hardcoding 3", () => {
    const chips = [
      { label: "Conductor", isPrimary: true, hasStatusPill: true },
      { label: "Ops", hasStatusPill: true },
      { label: "QA", hasStatusPill: true },
      { label: "Sec", hasStatusPill: true },
    ];
    expect(
      computeCompactVisibleBotCount({
        chips,
        effectiveWidth: 320,
        measuredStripWidth: 96,
        alertPillCount: 3,
        hasScopeChip: false,
        hasAnyAttention: true,
        hasExpandButton: false,
      }),
    ).toBe(1);
    expect(
      computeCompactVisibleBotCount({
        chips,
        effectiveWidth: 390,
        measuredStripWidth: 165,
        alertPillCount: 3,
        hasScopeChip: false,
        hasAnyAttention: true,
        hasExpandButton: false,
      }),
    ).toBeLessThan(3);
    expect(
      computeCompactVisibleBotCount({
        chips,
        effectiveWidth: 390,
        measuredStripWidth: 600,
        alertPillCount: 0,
        hasScopeChip: false,
        hasAnyAttention: false,
        hasExpandButton: false,
      }),
    ).toBe(4);
  });

  it("passes through explicit archived or uncached threadId in BotDock without filtering via cached matchedItem.threads", async () => {
    setPlatformOs("ios");
    const openedTargets: Array<{ hostId: string; botId: string; threadId?: string }> = [];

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
      listBots: async () => ({ hostId: "m4", bots: [SAMPLE_BOT_SUMMARY] }),
      getBotInbox: async () => ({
        hostId: "m4",
        needsInput: [
          {
            botId: SAMPLE_BOT_SUMMARY.bot.id,
            botName: SAMPLE_BOT_SUMMARY.bot.name,
            threadId: "thr_uncached_or_archived",
            threadTitle: "Uncached New Thread",
            status: "needs_input",
            pendingPermissions: 0,
            lastActivityAt: "2026-12-24T10:00:00.000Z",
          },
        ],
        pendingEvolution: [],
        activities: [],
      }),
    });

    updateSidebarPreferences({
      botDockCollapsed: false,
      botWorkbenchUi: {
        lastThreadByBot: { [`m4:${SAMPLE_BOT_SUMMARY.bot.id}`]: "thr_main" },
        draftByThread: {},
        inspectorTabByBot: {},
        splitWidth: 1200,
      },
    });

    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotDock
            theme={TEST_THEME}
            actorMemberId="jerry"
            isCompactOrTouch={false}
            onOpenBot={(target) => openedTargets.push(target)}
          />,
        );
        await new Promise((r) => setTimeout(r, 25));
      });

      const menuTrigger = renderer!.root.find(
        (n) =>
          n.props?.accessibilityLabel === "bots.dockMenuA11y" &&
          n.parent?.props?.accessibilityLabel !== "bots.dockMenuA11y",
      );
      await act(async () => {
        menuTrigger.props.onPress();
      });
      const inboxAction = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => {
          const visit = (x: ReactTestInstance | string): string =>
            typeof x === "string" ? x : x.children.map(visit).join("");
          return visit(n).includes("bots.inboxOpenAllAction");
        })!;
      await act(async () => {
        inboxAction.props.onPress();
        await new Promise((r) => setTimeout(r, 25));
      });

      const inboxCard = renderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => {
          const visit = (x: ReactTestInstance | string): string =>
            typeof x === "string" ? x : x.children.map(visit).join("");
          return visit(n).includes("Uncached New Thread");
        })!;
      await act(async () => {
        inboxCard.props.onPress();
      });
      expect(openedTargets).toEqual([
        expect.objectContaining({
          hostId: "m4",
          botId: SAMPLE_BOT_SUMMARY.bot.id,
          threadId: "thr_uncached_or_archived",
        }),
      ]);
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });

  it("propagates needsInputCount and suppresses blockedByCalleeCount for running/paused in expanded BotDock", async () => {
    setPlatformOs("ios");
    const runningNeedsInput: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "bot-running-input",
        name: "Running Input Bot",
        shortName: "RunIn",
      },
      status: "running",
      needsInputCount: 1,
      blockedByCalleeCount: 2,
      unreadCount: 0,
      unreadThreadCount: 0,
      threads: [],
    };
    const pausedBlocked: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "bot-paused-blocked",
        name: "Paused Blocked Bot",
        shortName: "PauseBlk",
      },
      status: "paused",
      needsInputCount: 0,
      blockedByCalleeCount: 3,
      unreadCount: 0,
      unreadThreadCount: 0,
      threads: [],
    };
    const idleBlocked: BotRuntimeSummary = {
      ...SAMPLE_BOT_SUMMARY,
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "bot-idle-blocked",
        name: "Idle Blocked Bot",
        shortName: "IdleBlk",
      },
      status: "idle",
      needsInputCount: 0,
      blockedByCalleeCount: 2,
      unreadCount: 0,
      unreadThreadCount: 0,
      threads: [],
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
      listBots: async () => ({
        hostId: "m4",
        bots: [runningNeedsInput, pausedBlocked, idleBlocked],
      }),
      getBotInbox: async () => ({
        hostId: "m4",
        needsInput: [],
        pendingEvolution: [],
        activities: [],
      }),
    });
    let renderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <BotDock
            theme={TEST_THEME}
            actorMemberId="jerry"
            isCompactOrTouch={false}
            onOpenBot={() => {}}
          />,
        );
      });
      await act(async () => {
        updateSidebarPreferences({
          botDockCollapsed: false,
          botDockDismissed: false,
          botDockScopeFilter: "all",
        });
        await new Promise((r) => setTimeout(r, 25));
      });

      const findTile = (label: string) =>
        renderer!.root.findAll(
          (n) =>
            n.props?.accessibilityLabel === label && n.parent?.props?.accessibilityLabel !== label,
        )[0]!;

      const runningTile = findTile("Running Input Bot");
      const pausedTile = findTile("Paused Blocked Bot");
      const idleTile = findTile("Idle Blocked Bot");

      expect(collectTextContent(runningTile).join(" ")).toContain("?");
      expect(collectTextContent(runningTile).join(" ")).not.toContain("2");
      expect(runningTile.findAll((n) => n.props?.testID === "bot-avatar-running-dot")).toHaveLength(
        0,
      );

      expect(collectTextContent(pausedTile).join(" ")).not.toContain("3");
      expect(collectTextContent(pausedTile).join(" ")).toContain("bots.statusPaused");

      expect(collectTextContent(idleTile).join(" ")).toContain("2");
    } finally {
      if (renderer) {
        await act(async () => renderer!.unmount());
      }
      resetSidebarPreferencesForTests();
      reg.dispose();
    }
  });
});
