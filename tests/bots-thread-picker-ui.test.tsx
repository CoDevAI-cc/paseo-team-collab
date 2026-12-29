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
import { Platform, Pressable } from "react-native";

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

import { ThreadPickerBody } from "../client/thread-picker.js";
import { BotWorkbenchScreen, MAX_TOPBAR_BOT_ACTIONS } from "../client/bot-workbench-screen.js";
import {
  notifyTeamBotsChanged,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import {
  getSidebarPreferences,
  resetSidebarPreferencesForTests,
  updateSidebarPreferences,
} from "../client/web.js";
import type { BotRuntimeSummary, BotThreadSummary } from "../shared/contracts.js";
import {
  capturePlatformAndWindow,
  collectNativeViolations,
  restorePlatformAndWindow,
  SAMPLE_BOT_SUMMARY,
  TEST_BOT_THEME as TEST_THEME,
} from "./helpers/rnw-test-utils.js";

const PLATFORM_WINDOW_SNAPSHOT = capturePlatformAndWindow();
const ORIGINAL_PLATFORM_OS = PLATFORM_WINDOW_SNAPSHOT.platformOs;

describe("ThreadPicker & Inspector Drawer UI safety", () => {
  afterEach(() => {
    restorePlatformAndWindow(PLATFORM_WINDOW_SNAPSHOT);
    resetTeamCollabHostRegistry();
    previewHost.resetPreviewHostState();
    resetSidebarPreferencesForTests();
    vi.restoreAllMocks();
  });

  it("renders ThreadPicker groups/search/batch-archive/pin and persisted collapsible + <820px overlay Inspector safely on iOS native", async () => {
    const collectLocalText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectLocalText(child)))
        .join("");

    Platform.OS = "ios";
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    updateSidebarPreferences({ defaultMemberId: "jerry", botWorkbenchInspectorOpen: false });

    const teamBot: BotRuntimeSummary["bot"] = {
      ...SAMPLE_BOT_SUMMARY.bot,
      id: "bot-picker-1",
      name: "ThreadOps",
      shortName: "TO",
      scope: "team",
      teamSlug: "core",
      ownerMemberId: "jerry",
      maintainerMemberIds: ["alice"],
      primaryAgentId: "ag_pk_main",
      guardrails: {
        ...SAMPLE_BOT_SUMMARY.bot.guardrails,
        dailyBudgetUsd: 5,
      },
    };

    let includeRunningDelegation = false;
    let activeThreads: BotThreadSummary[] = [
      {
        threadId: "thr_h1",
        botId: teamBot.id,
        agentId: "ag_pk_main",
        title: "Main Topic",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-16T08:00:00.000Z",
        lastActivityAt: "2026-12-16T09:00:00.000Z",
        liveStatus: "idle",
        unread: false,
      },
      {
        threadId: "thr_h2",
        botId: teamBot.id,
        agentId: "ag_pk_h2",
        title: "Followup Topic",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "alice",
        createdAt: "2026-12-16T08:10:00.000Z",
        lastActivityAt: "2026-12-16T09:05:00.000Z",
        liveStatus: "unread",
        unread: true,
      },
      {
        threadId: "thr_del_settled",
        botId: teamBot.id,
        agentId: "ag_pk_d1",
        title: "Delegate · Caller · Audit SQLite",
        isPrimary: false,
        kind: "delegation",
        delegationSettledAt: "2026-12-16T08:30:00.000Z",
        createdByMemberId: "jerry",
        createdAt: "2026-12-16T08:15:00.000Z",
        lastActivityAt: "2026-12-16T08:30:00.000Z",
        liveStatus: "idle",
        unread: false,
      },
    ];
    let archivedThreads: BotThreadSummary[] = [
      {
        threadId: "thr_del_stale",
        botId: teamBot.id,
        agentId: "ag_pk_stale",
        title: "Delegate · Old Task",
        isPrimary: false,
        kind: "delegation",
        archivedAt: "2026-12-15T10:00:00.000Z",
        archivedReason: "auto_stale",
        createdByMemberId: "jerry",
        createdAt: "2026-12-01T10:00:00.000Z",
        lastActivityAt: "2026-12-01T10:00:00.000Z",
      },
    ];

    const threadUpdateCalls: Array<Record<string, unknown>> = [];
    const batchArchiveCalls: Array<Record<string, unknown>> = [];

    const buildSummary = (): BotRuntimeSummary => {
      const threads = includeRunningDelegation
        ? activeThreads.map((t) =>
            t.threadId === "thr_del_settled" ? { ...t, liveStatus: "running" as const } : t,
          )
        : activeThreads;
      return {
        bot: teamBot,
        hostId: "m4",
        avatarDataUri: null,
        status: "unread",
        unreadCount: 1,
        activeThreadCount: threads.length,
        unreadThreadCount: 1,
        needsInputCount: 0,
        delegatedRunningCount: includeRunningDelegation ? 1 : 0,
        pendingEvolutionCount: 0,
        canEdit: true,
        threads,
      };
    };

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
      getBot: async () => ({ found: true, summary: buildSummary() }),
      readBotBrain: async () => ({
        bot: teamBot,
        hostId: "m4",
        canEdit: true,
        soulMarkdown: "# Soul",
        coreMemoryMarkdown: "# Core",
        coreMemoryBytes: 6,
        memoryDocs: [],
        mcpTemplates: [],
        configuredSecretKeys: [],
        skills: [],
        recentRuns: [],
        threads: buildSummary().threads,
        archivedThreads,
        evolutionProposals: [],
        guardrailStatus: {
          dailySpentUsd: 0.5,
          dailyBudgetUsd: 5,
          autoRunsLastHour: 0,
          maxAutoRunsPerHour: 12,
          pausedByGuardrail: false,
          pauseReason: null,
        },
      }),
      updateBotThread: async (input) => {
        threadUpdateCalls.push(input as unknown as Record<string, unknown>);
        if (input.pinned !== undefined) {
          activeThreads = activeThreads.map((t) =>
            t.threadId === input.threadId
              ? { ...t, pinnedAt: input.pinned ? "2026-12-16T10:00:00.000Z" : null }
              : t,
          );
        }
        if (input.archived === false) {
          const restored = archivedThreads.find((t) => t.threadId === input.threadId);
          if (restored) {
            archivedThreads = archivedThreads.filter((t) => t.threadId !== input.threadId);
            activeThreads = [
              ...activeThreads,
              { ...restored, archivedAt: null, archivedReason: null },
            ];
          }
        }
        const updated =
          activeThreads.find((t) => t.threadId === input.threadId) ?? activeThreads[0]!;
        return { ok: true, thread: updated, activeThreads, archivedThreads };
      },
      batchArchiveBotThreads: async (input) => {
        batchArchiveCalls.push(input as unknown as Record<string, unknown>);
        const ids =
          input.mode.kind === "ids"
            ? input.mode.threadIds.filter((id) => id !== "thr_h1")
            : activeThreads
                .filter(
                  (t) => !t.isPrimary && t.kind === "delegation" && Boolean(t.delegationSettledAt),
                )
                .map((t) => t.threadId);
        const archivedSet = new Set(ids);
        archivedThreads = [
          ...activeThreads
            .filter((t) => archivedSet.has(t.threadId))
            .map((t) => ({
              ...t,
              archivedAt: "2026-12-16T10:01:00.000Z",
              archivedReason: "user" as const,
            })),
          ...archivedThreads,
        ];
        activeThreads = activeThreads.filter((t) => !archivedSet.has(t.threadId));
        return {
          ok: true,
          archivedThreadIds: ids,
          failed: [],
          activeThreads,
          archivedThreads,
        };
      },
      markBotRead: async () => ({ ok: true, summary: buildSummary() }),
    });

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "ios" },
            params: { hostId: "m4", botId: teamBot.id, threadId: "thr_h1", actorMemberId: "jerry" },
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);

      // 1. Inspector defaults collapsed from device prefs & top bar has <= MAX_TOPBAR_BOT_ACTIONS Bot-level buttons
      expect(MAX_TOPBAR_BOT_ACTIONS).toBe(4);
      expect(getSidebarPreferences().botWorkbenchInspectorOpen).toBe(false);
      expect(collectLocalText(wbRenderer!.root)).not.toContain("bots.tabSetup");
      const botActionsGroup = wbRenderer!.root.findAll(
        (n) => n.props?.testID === "bot-workbench-topbar-bot-actions",
      )[0];
      expect(botActionsGroup).toBeDefined();
      const topBarBotButtons = botActionsGroup!.findAll((n) => n.type === Pressable);
      expect(topBarBotButtons.length).toBe(MAX_TOPBAR_BOT_ACTIONS);
      expect(topBarBotButtons.length).toBeLessThanOrEqual(MAX_TOPBAR_BOT_ACTIONS);

      // 2. Toggle Inspector persists preference, >= 820px stays split and < 820px switches to overlay drawer with backdrop close
      const inspectorBtn = wbRenderer!.root.findAll(
        (n) => n.type === Pressable && n.props?.testID === "bot-workbench-inspector-toggle",
      )[0];
      expect(inspectorBtn).toBeDefined();
      expect(collectLocalText(inspectorBtn!)).toContain("bots.tabTasks");
      expect(
        inspectorBtn!.findAll((n) => n.props?.accessibilityLabel === "icon:PanelRight").length,
      ).toBeGreaterThan(0);
      await act(async () => {
        inspectorBtn!.props.onPress();
      });
      expect(getSidebarPreferences().botWorkbenchInspectorOpen).toBe(true);
      expect(
        wbRenderer!.root.findAll((n) => n.props?.testID === "bot-workbench-tasks-drawer-header")
          .length,
      ).toBeGreaterThan(0);
      expect(collectLocalText(wbRenderer!.root)).not.toContain("bots.tabSetup");
      const countCloseBtns = () =>
        wbRenderer!.root.findAll(
          (n) =>
            typeof n.props?.onPress === "function" &&
            n.props?.accessibilityLabel === "bots.tasksDrawerCloseA11y" &&
            n.parent?.props?.accessibilityLabel !== "bots.tasksDrawerCloseA11y",
        );
      expect(countCloseBtns().length).toBe(1); // Only close button; backdrop not mounted when >= 820px

      const splitContainer = wbRenderer!.root.findAll(
        (n) => typeof n.props?.onLayout === "function",
      )[0];
      expect(splitContainer).toBeDefined();
      await act(async () => {
        splitContainer!.props.onLayout({ nativeEvent: { layout: { width: 900, height: 600 } } });
      });
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      expect(countCloseBtns().length).toBe(1); // 900px remains side-by-side split

      await act(async () => {
        splitContainer!.props.onLayout({ nativeEvent: { layout: { width: 760, height: 600 } } });
      });
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      const overlayControls = countCloseBtns();
      expect(overlayControls.length).toBe(2);
      await act(async () => {
        overlayControls[0]!.props.onPress();
      });
      expect(getSidebarPreferences().botWorkbenchInspectorOpen).toBe(false);

      // 3. Open ThreadPickerModal: Delegated collapsed when idle, search filters, pin & multi-select & settled archive work
      const openPicker = async () => {
        const trigger = wbRenderer!.root.findAll(
          (n) =>
            typeof n.props?.onPress === "function" &&
            typeof n.props?.accessibilityLabel === "string" &&
            n.props.accessibilityLabel.startsWith("bots.threadPickerTriggerA11y"),
        )[0];
        expect(trigger).toBeDefined();
        await act(async () => {
          trigger!.props.onPress();
        });
      };

      await openPicker();
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
      const initialPickerText = collectLocalText(wbRenderer!.root);
      expect(initialPickerText).toContain("bots.threadPickerGroupHuman");
      expect(initialPickerText).toContain("Followup Topic");
      expect(initialPickerText).toContain("@alice");
      expect(initialPickerText).toContain("bots.threadPickerGroupDelegation");
      expect(initialPickerText).not.toContain("Delegate · Caller · Audit SQLite");

      // Expand Delegated group -> shows Settled badge + Archive settled action
      const delToggle = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("bots.threadPickerGroupDelegation"))!;
      await act(async () => {
        delToggle.props.onPress();
      });
      expect(collectLocalText(wbRenderer!.root)).toContain("Delegate · Caller · Audit SQLite");
      expect(collectLocalText(wbRenderer!.root)).toContain("bots.threadSettledBadge");

      // Search filters rows & clearing restores
      const searchInput = wbRenderer!.root.findAll(
        (n) =>
          String(n.type) === "MockTextInput" &&
          n.props?.placeholder === "bots.threadPickerSearchPlaceholder",
      )[0];
      expect(searchInput).toBeDefined();
      await act(async () => {
        searchInput!.props.onChangeText("Followup");
      });
      const getPickerModalText = () =>
        wbRenderer!.root
          .findAll((n) => n.props?.testID === "modal")
          .map((n) => collectLocalText(n))
          .join("");
      const filteredText = getPickerModalText();
      expect(filteredText).toContain("Followup Topic");
      expect(filteredText).not.toContain("Main Topic");
      await act(async () => {
        searchInput!.props.onChangeText("");
      });
      expect(getPickerModalText()).toContain("Main Topic");

      // Pin Followup Topic
      const pinBtns = wbRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "bots.threadPinAction" &&
          n.parent?.props?.accessibilityLabel !== "bots.threadPinAction",
      );
      expect(pinBtns.length).toBeGreaterThanOrEqual(2);
      await act(async () => {
        await pinBtns[1]!.props.onPress();
      });
      expect(threadUpdateCalls).toContainEqual(
        expect.objectContaining({ botId: teamBot.id, threadId: "thr_h2", pinned: true }),
      );

      // Archive all settled delegations
      const archiveSettledBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("bots.threadPickerArchiveSettled"));
      expect(archiveSettledBtn).toBeDefined();
      await act(async () => {
        await archiveSettledBtn!.props.onPress();
      });
      expect(batchArchiveCalls[0]).toEqual(
        expect.objectContaining({
          botId: teamBot.id,
          mode: { kind: "settled" },
          reason: "user",
        }),
      );

      // Multi-select batch archive (primary disabled; secondary selectable)
      const selectToggle = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("bots.threadPickerMultiSelect"));
      expect(selectToggle).toBeDefined();
      await act(async () => {
        selectToggle!.props.onPress();
      });
      const primaryChk = wbRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" && n.props?.accessibilityLabel === "select:thr_h1",
      )[0];
      expect(primaryChk?.props.disabled).toBe(true);
      const secChk = wbRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" && n.props?.accessibilityLabel === "select:thr_h2",
      )[0];
      expect(secChk).toBeDefined();
      await act(async () => {
        secChk!.props.onPress();
      });
      const archiveSelectedBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("bots.threadPickerArchiveSelected"));
      expect(archiveSelectedBtn).toBeDefined();
      await act(async () => {
        await archiveSelectedBtn!.props.onPress();
      });
      expect(batchArchiveCalls[1]).toEqual(
        expect.objectContaining({
          botId: teamBot.id,
          mode: { kind: "ids", threadIds: ["thr_h2"] },
          reason: "user",
        }),
      );

      // 4. Open archived modal from picker footer -> verifies auto_stale badge & Restore
      const openArchivedBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("bots.archivedThreadsAction"));
      expect(openArchivedBtn).toBeDefined();
      await act(async () => {
        openArchivedBtn!.props.onPress();
      });
      expect(collectLocalText(wbRenderer!.root)).toContain("bots.threadAutoStaleBadge");
      const staleRow = wbRenderer!.root
        .findAll(
          (n) =>
            collectLocalText(n).includes("Delegate · Old Task") &&
            collectLocalText(n).includes("bots.threadAutoStaleBadge") &&
            collectLocalText(n).includes("bots.restoreThreadAction"),
        )
        .at(-1);
      expect(staleRow).toBeDefined();
      const restoreStaleBtn = staleRow!
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n) === "bots.restoreThreadAction");
      expect(restoreStaleBtn).toBeDefined();
      await act(async () => {
        await restoreStaleBtn!.props.onPress();
      });
      expect(threadUpdateCalls).toContainEqual(
        expect.objectContaining({
          botId: teamBot.id,
          threadId: "thr_del_stale",
          archived: false,
        }),
      );

      // 5. Re-opening picker when restored delegation is running auto-expands Delegated group
      includeRunningDelegation = true;
      activeThreads = [
        ...activeThreads,
        {
          threadId: "thr_del_live",
          botId: teamBot.id,
          agentId: "ag_pk_live",
          title: "Delegate · Active Worker",
          isPrimary: false,
          kind: "delegation",
          createdByMemberId: "jerry",
          createdAt: "2026-12-16T09:30:00.000Z",
          lastActivityAt: "2026-12-16T09:30:00.000Z",
          liveStatus: "running",
        },
      ];
      await act(async () => {
        notifyTeamBotsChanged();
        await new Promise((resolve) => setTimeout(resolve, 240));
      });
      await openPicker();
      expect(collectLocalText(wbRenderer!.root)).toContain("Delegate · Active Worker");
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
    } finally {
      if (wbRenderer) {
        await act(async () => wbRenderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("supports setting Primary human thread from ThreadPicker more menu, guards unsupported daemon, and enforces canEdit permission on iOS native", async () => {
    const collectLocalText = (node: ReactTestInstance): string =>
      node.children
        .map((child) => (typeof child === "string" ? child : collectLocalText(child)))
        .join("");

    Platform.OS = "ios";
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    updateSidebarPreferences({ defaultMemberId: "jerry", botWorkbenchInspectorOpen: false });
    toastMocks.show.mockClear();
    toastMocks.error.mockClear();

    const bot: BotRuntimeSummary["bot"] = {
      ...SAMPLE_BOT_SUMMARY.bot,
      id: "bot-picker-primary-1",
      name: "PrimaryOps",
      shortName: "PO",
      scope: "team",
      teamSlug: "core",
      ownerMemberId: "jerry",
      maintainerMemberIds: ["alice"],
      primaryAgentId: "ag_p1",
    };

    let canEdit = true;
    let simulateOldDaemon = true;
    let primaryAgentId: string | null = "ag_p1";
    let activeThreads: BotThreadSummary[] = [
      {
        threadId: "thr_p1",
        botId: bot.id,
        agentId: "ag_p1",
        title: "Primary Topic",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: "2026-12-16T08:00:00.000Z",
        lastActivityAt: "2026-12-16T09:00:00.000Z",
        liveStatus: "idle",
      },
      {
        threadId: "thr_p2",
        botId: bot.id,
        agentId: "ag_p2",
        title: "Feature Topic",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "alice",
        createdAt: "2026-12-16T08:10:00.000Z",
        lastActivityAt: "2026-12-16T08:20:00.000Z",
        liveStatus: "idle",
      },
      {
        threadId: "thr_p3",
        botId: bot.id,
        agentId: "ag_p3",
        title: "Pinned Topic",
        isPrimary: false,
        kind: "human",
        pinnedAt: "2026-12-16T08:30:00.000Z",
        createdByMemberId: "jerry",
        createdAt: "2026-12-16T08:15:00.000Z",
        lastActivityAt: "2026-12-16T08:30:00.000Z",
        liveStatus: "idle",
      },
      {
        threadId: "thr_del",
        botId: bot.id,
        agentId: "ag_del",
        title: "Delegate · Task",
        isPrimary: false,
        kind: "delegation",
        createdByMemberId: "jerry",
        createdAt: "2026-12-16T08:25:00.000Z",
        lastActivityAt: "2026-12-16T09:10:00.000Z",
        liveStatus: "idle",
      },
    ];
    const updateCalls: Array<Record<string, unknown>> = [];

    const buildSummary = (): BotRuntimeSummary => ({
      ...SAMPLE_BOT_SUMMARY,
      bot: { ...bot, primaryAgentId },
      hostId: "m4",
      canEdit,
      threads: activeThreads,
      activeThreadCount: activeThreads.length,
    });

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
      getBot: async () => ({ found: true, summary: buildSummary() }),
      readBotBrain: async () => {
        const s = buildSummary();
        return {
          bot: s.bot,
          hostId: "m4",
          canEdit,
          soulMarkdown: "# Soul",
          coreMemoryMarkdown: "# Core",
          coreMemoryBytes: 6,
          memoryDocs: [],
          mcpTemplates: [],
          configuredSecretKeys: [],
          skills: [],
          recentRuns: [],
          threads: s.threads,
          archivedThreads: [],
          evolutionProposals: [],
        };
      },
      updateBotThread: async (input) => {
        updateCalls.push(input as unknown as Record<string, unknown>);
        if (input.setPrimary !== undefined) {
          if (simulateOldDaemon) {
            const unchanged = activeThreads.find((t) => t.threadId === input.threadId)!;
            return { ok: true, thread: unchanged, activeThreads, archivedThreads: [] };
          }
          activeThreads = activeThreads.map((t) => ({
            ...t,
            isPrimary: input.setPrimary ? t.threadId === input.threadId : false,
          }));
          const updated = activeThreads.find((t) => t.threadId === input.threadId)!;
          primaryAgentId = input.setPrimary ? updated.agentId : null;
          return { ok: true, thread: updated, activeThreads, archivedThreads: [] };
        }
        const fallback = activeThreads.find((t) => t.threadId === input.threadId)!;
        return { ok: true, thread: fallback, activeThreads, archivedThreads: [] };
      },
      markBotRead: async () => ({ ok: true, summary: buildSummary() }),
    });

    let wbRenderer: TestRenderer.ReactTestRenderer | null = null;
    try {
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "ios" },
            params: { hostId: "m4", botId: bot.id, actorMemberId: "jerry" },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      const findUniqueTestId = (id: string) =>
        wbRenderer!.root.findAll(
          (n) => n.props?.testID === id && n.parent?.props?.testID !== id,
        )[0];

      const openPicker = async () => {
        const trigger = wbRenderer!.root.findAll(
          (n) =>
            typeof n.props?.onPress === "function" &&
            typeof n.props?.accessibilityLabel === "string" &&
            n.props.accessibilityLabel.startsWith("bots.threadPickerTriggerA11y"),
        )[0]!;
        await act(async () => {
          trigger.props.onPress();
        });
      };

      await openPicker();
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);

      // 1. Primary row more menu -> Unset Primary button visible and enabled
      await act(async () => {
        findUniqueTestId("thread-row-more-thr_p1")!.props.onPress();
      });
      const currentPrimaryAction = findUniqueTestId("thread-set-primary-thr_p1");
      expect(currentPrimaryAction).toBeDefined();
      expect(currentPrimaryAction!.props.disabled).toBe(false);
      expect(collectLocalText(currentPrimaryAction!)).toContain("bots.threadUnsetPrimaryAction");

      // 2. Delegation row more menu -> Set Primary button visible & enabled; expanding collapses previous row
      const delToggle = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectLocalText(n).includes("bots.threadPickerGroupDelegation"))!;
      await act(async () => {
        delToggle.props.onPress();
      });
      await act(async () => {
        findUniqueTestId("thread-row-more-thr_del")!.props.onPress();
      });
      const delPrimaryAction = findUniqueTestId("thread-set-primary-thr_del");
      expect(delPrimaryAction).toBeDefined();
      expect(delPrimaryAction!.props.disabled).toBe(false);
      expect(collectLocalText(delPrimaryAction!)).toContain("bots.threadSetPrimaryAction");
      // Expanding another row collapses previous row's inline strip
      expect(findUniqueTestId("thread-set-primary-thr_p1")).toBeUndefined();

      // 3. Secondary human row more menu -> older daemon guard blocks fake success
      await act(async () => {
        findUniqueTestId("thread-row-more-thr_p2")!.props.onPress();
      });
      const secActionOld = findUniqueTestId("thread-set-primary-thr_p2");
      expect(secActionOld).toBeDefined();
      expect(secActionOld!.props.disabled).toBe(false);
      await act(async () => {
        await secActionOld!.props.onPress();
      });
      expect(toastMocks.error).toHaveBeenCalledWith("bots.threadSetPrimaryUnsupported");
      expect(toastMocks.show).not.toHaveBeenCalledWith("bots.toastThreadPrimarySet", {
        variant: "success",
      });
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot[`m4:${bot.id}`]).toBe("thr_p1");

      // 4. Modern daemon atomic swap -> sets Primary, updates lastThreadByBot, moves row above pinned
      simulateOldDaemon = false;
      await act(async () => {
        findUniqueTestId("thread-row-more-thr_p2")!.props.onPress();
      });
      await act(async () => {
        await findUniqueTestId("thread-set-primary-thr_p2")!.props.onPress();
      });
      expect(updateCalls).toContainEqual(
        expect.objectContaining({
          botId: bot.id,
          threadId: "thr_p2",
          actorMemberId: "jerry",
          setPrimary: true,
        }),
      );
      expect(toastMocks.show).toHaveBeenCalledWith("bots.toastThreadPrimarySet", {
        variant: "success",
      });
      expect(getSidebarPreferences().botWorkbenchUi.lastThreadByBot[`m4:${bot.id}`]).toBe("thr_p2");

      // Re-check row ordering in modal: Primary (Feature Topic) > Pinned (Pinned Topic) > Demoted (Primary Topic)
      const modalText = wbRenderer!.root
        .findAll((n) => n.props?.testID === "modal")
        .map((n) => collectLocalText(n))
        .join("");
      const idxFeature = modalText.indexOf("Feature Topic");
      const idxPinned = modalText.indexOf("Pinned Topic");
      const idxOldPrimary = modalText.indexOf("Primary Topic");
      expect(idxFeature).toBeGreaterThanOrEqual(0);
      expect(idxPinned).toBeGreaterThan(idxFeature);
      expect(idxOldPrimary).toBeGreaterThan(idxPinned);

      // New Primary is enabled (shows Unset); clicking it unsets Primary to 0 primary; delegation can also be set primary while staying in Delegation group
      await act(async () => {
        findUniqueTestId("thread-row-more-thr_p2")!.props.onPress();
      });
      const p2UnsetBtn = findUniqueTestId("thread-set-primary-thr_p2");
      expect(p2UnsetBtn?.props.disabled).toBe(false);
      expect(collectLocalText(p2UnsetBtn!)).toContain("bots.threadUnsetPrimaryAction");
      await act(async () => {
        await p2UnsetBtn!.props.onPress();
      });
      expect(updateCalls).toContainEqual(
        expect.objectContaining({
          botId: bot.id,
          threadId: "thr_p2",
          actorMemberId: "jerry",
          setPrimary: false,
        }),
      );
      expect(toastMocks.show).toHaveBeenCalledWith("bots.toastThreadPrimaryUnset", {
        variant: "success",
      });
      expect(primaryAgentId).toBeNull();

      // Set delegation thread as primary -> stays under Delegation group with primary badge
      await act(async () => {
        findUniqueTestId("thread-row-more-thr_del")!.props.onPress();
      });
      await act(async () => {
        await findUniqueTestId("thread-set-primary-thr_del")!.props.onPress();
      });
      expect(primaryAgentId).toBe("ag_del");
      const modalTextWithDelPrimary = wbRenderer!.root
        .findAll((n) => n.props?.testID === "modal")
        .map((n) => collectLocalText(n))
        .join("");
      const delGroupIdx = modalTextWithDelPrimary.indexOf("bots.threadPickerGroupDelegation");
      const delRowIdx = modalTextWithDelPrimary.indexOf("Delegate · Task");
      expect(delGroupIdx).toBeGreaterThanOrEqual(0);
      expect(delRowIdx).toBeGreaterThan(delGroupIdx);

      await act(async () => {
        findUniqueTestId("thread-row-more-thr_p1")!.props.onPress();
      });
      expect(findUniqueTestId("thread-set-primary-thr_p1")?.props.disabled).toBe(false);
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);

      // 5. Read-only member (canEdit=false) -> hides Set Primary on human rows
      canEdit = false;
      await act(async () => wbRenderer!.unmount());
      wbRenderer = null;
      await act(async () => {
        wbRenderer = TestRenderer.create(
          React.createElement(BotWorkbenchScreen, {
            theme: TEST_THEME,
            host: { id: "m4", label: "m4" },
            layout: { compact: false, platform: "ios" },
            params: { hostId: "m4", botId: bot.id, actorMemberId: "bob" },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      await openPicker();
      await act(async () => {
        findUniqueTestId("thread-row-more-thr_p1")!.props.onPress();
      });
      expect(findUniqueTestId("thread-set-primary-thr_p1")).toBeUndefined();
      expect(findUniqueTestId("thread-rename-thr_p1")).toBeDefined();
      expect(collectNativeViolations(wbRenderer!.root)).toEqual([]);
    } finally {
      if (wbRenderer) {
        await act(async () => wbRenderer!.unmount());
      }
      reg.dispose();
      resetTeamCollabHostRegistry();
      resetSidebarPreferencesForTests();
      Platform.OS = ORIGINAL_PLATFORM_OS;
    }
  });

  it("renders task progress badges (readyToArchive, activeCount, and primary/pinned allTasksTerminal) cleanly on native", async () => {
    Platform.OS = "ios";
    const ts = "2026-12-18T10:00:00.000Z";
    const threads: BotThreadSummary[] = [
      {
        threadId: "thr_pri_done",
        botId: "bot-1",
        agentId: "ag_1",
        title: "Primary Done",
        isPrimary: true,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: ts,
        lastActivityAt: ts,
        taskSummary: {
          totalCount: 2,
          activeCount: 0,
          terminalCount: 2,
          allTasksTerminal: true,
          readyToArchive: false,
          cooldownBaseAt: ts,
          cooldownHours: 24,
          autoArchiveAt: null,
          autoArchivePausedReason: null,
          directTasks: [],
        },
      },
      {
        threadId: "thr_ready",
        botId: "bot-1",
        agentId: "ag_2",
        title: "Ready Thread",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: ts,
        lastActivityAt: ts,
        taskSummary: {
          totalCount: 1,
          activeCount: 0,
          terminalCount: 1,
          allTasksTerminal: true,
          readyToArchive: true,
          cooldownBaseAt: ts,
          cooldownHours: 24,
          autoArchiveAt: "2026-12-19T10:00:00.000Z",
          autoArchivePausedReason: null,
          directTasks: [],
        },
      },
      {
        threadId: "thr_active",
        botId: "bot-1",
        agentId: "ag_3",
        title: "Active Work",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: ts,
        lastActivityAt: ts,
        taskSummary: {
          totalCount: 3,
          activeCount: 2,
          terminalCount: 1,
          allTasksTerminal: false,
          readyToArchive: false,
          cooldownBaseAt: null,
          cooldownHours: 24,
          autoArchiveAt: null,
          autoArchivePausedReason: null,
          directTasks: [],
        },
      },
    ];

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ThreadPickerBody
          theme={TEST_THEME}
          threads={threads}
          archivedCount={0}
          activeThreadId="thr_pri_done"
          viewingArchivedThread={null}
          isTeamBot={false}
          busy={false}
          hasBatchArchive={false}
          onSelectThread={() => {}}
          onCreateThread={() => {}}
          onTogglePin={() => {}}
          onRenameThread={() => {}}
          onArchiveThread={() => {}}
          onBatchArchiveIds={() => {}}
          onBatchArchiveSettled={() => {}}
          onOpenArchived={() => {}}
        />,
      );
    });
    expect(
      renderer.root.findAll((n) => n.props?.testID === "thread-task-done-thr_pri_done"),
    ).toHaveLength(1);
    expect(
      renderer.root.findAll((n) => n.props?.testID === "thread-task-ready-thr_ready"),
    ).toHaveLength(1);
    expect(
      renderer.root.findAll((n) => n.props?.testID === "thread-task-active-thr_active"),
    ).toHaveLength(1);
    expect(collectNativeViolations(renderer.root)).toEqual([]);
    await act(async () => renderer.unmount());
  });
});
