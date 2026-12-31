// @vitest-environment node
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PluginButton, PluginClientContext, PluginText } from "@getpaseo/plugin/client";

vi.mock("@getpaseo/plugin/client", () => {
  const noop = () => {};
  const noopAsync = async () => {};
  return {
    defineTranslations: <T>(config: T) => ({
      ...config,
      message: (key: string, params?: Record<string, unknown>) => ({ key, params }),
    }),
    getPaseoClient: () => null,
    openExternalUrl: noopAsync,
    useAgents: () => [],
    useComposer: () => null,
    useComposers: () => [],
    useHosts: () => [],
    useNewWorkspace: () => null,
    useProject: () => null,
    useProjects: () => [],
    useRpc: () => noopAsync,
    useSettings: () => [{}, noop],
    useTranslation: () => ({ t: (k: string) => k, locale: "en" }),
    useWorkspace: () => null,
    useWorkspaces: () => [],
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const stub = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement("div", null, children);
  return {
    AgentChat: stub,
    Icon: stub,
    Loading: stub,
    Modal: Object.assign(stub, { Content: stub }),
    ScrollView: stub,
    Select: stub,
    SettingsAction: stub,
    SettingsCard: stub,
    SettingsRow: stub,
    SettingsSection: stub,
    SettingsSelect: stub,
    SettingsSwitch: stub,
    SidebarRow: stub,
    TextInput: stub,
    WorkspaceRowBadge: stub,
    copyText: async () => {},
    useToast: () => ({ show: () => {}, success: () => {}, error: () => {}, info: () => {} }),
  };
});

import contributeClient from "../index.client.js";
import { resetDelegationFooterRegistryForTests } from "../client/delegation-footer-registry.js";
import {
  DEFAULT_LOCAL_HOST_WAIT_MS,
  cacheBotName,
  clearCachedBotNames,
  getCachedBotName,
  getTeamCollabHostEntry,
  publishSharedBotSummaries,
  resetTeamCollabHostRegistry,
  subscribeBotTasksChanged,
  subscribeTeamBotsChanged,
} from "../client/host-registry.js";
import {
  TEAM_BOT_GRAPH_SCREEN_ID,
  TEAM_BOT_LEARNING_SCREEN_ID,
  TEAM_BOT_TASKS_SCREEN_ID,
  TEAM_BOT_WORKBENCH_SCREEN_ID,
  TEAM_HANDOFF_FILE_PANEL_ID,
  TEAM_HANDOFF_PANEL_ID,
  TEAM_LINKS_SCREEN_ID,
  TEAM_SETTINGS_SCREEN_ID,
  TEAM_USAGE_SCREEN_ID,
} from "../client/messages.js";
import { TASKS_HEADER_BUTTON_ID } from "../client/tasks-header-badge.js";
import { resetSidebarPreferencesForTests, updateSidebarPreferences } from "../client/web.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_AGENT_BOTS_PANEL_ID,
  TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND,
  TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION,
  TEAM_COLLAB_BOT_TASK_TIMELINE_KIND,
  TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
  teamCollabBotsDelegationFooterEventsSubscription,
  teamCollabBotsDelegationFooterStateRpc,
  teamCollabBotsListRpc,
  teamCollabBotsTasksEventsSubscription,
  teamCollabSidebarSnapshotRpc,
} from "../shared/contracts.js";
import {
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
  TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
  TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
} from "../shared/delegation-card-model.js";
import { makeBotRuntimeSummary } from "./helpers/bot-fixtures.js";
import { SAMPLE_BOT_SUMMARY } from "./helpers/rnw-test-utils.js";
import {
  PASEO_CONTRIBUTION_ID_RE,
  assertPaseoBareId,
  assertPaseoButtonId,
  assertPaseoContributionId,
  createStrictPluginClientContext,
  type StrictPluginClientContext,
} from "./helpers/strict-plugin-client-context.js";

type NotificationOpenHandler = Parameters<
  NonNullable<PluginClientContext["onNotificationOpen"]>
>[0];

function createTeamCollabRpcMock(extraHandler?: (contract: { name?: string }) => unknown) {
  return vi.fn(async (contract: { name?: string }) => {
    if (contract.name === teamCollabSidebarSnapshotRpc.name) {
      return {
        hostId: "srv_test",
        members: [],
        policies: {
          enforceWorktreeOnCreate: DEFAULT_TEAM_COLLAB_SETTINGS.enforceWorktreeOnCreate,
          blockUnclaimedGitCommitPush: DEFAULT_TEAM_COLLAB_SETTINGS.blockUnclaimedGitCommitPush,
          allowSharedLocalCheckoutCommit:
            DEFAULT_TEAM_COLLAB_SETTINGS.allowSharedLocalCheckoutCommit,
          retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
        },
        memberToday: [],
        workspaceUsage: [],
        workspaceGuards: [],
        labelColors: [],
        savedViews: [],
      };
    }
    const extra = extraHandler?.(contract);
    if (extra !== undefined) {
      return extra;
    }
    if (contract.name?.startsWith("settings.")) {
      return { status: "missing" };
    }
    return {};
  });
}

const StubComponent: ComponentType<any> = () => null;
const ValidButton: PluginButton<PluginText> = {
  title: "Valid button",
  icon: "Bot",
  behavior: {
    kind: "action",
    onPress: () => {},
  },
};

const EXPECTED_COMMAND_CENTER_IDS = [
  "team-collab-open-usage",
  "team-collab-open-board",
  "team-collab-open-audit",
  "team-collab-open-handoff",
  "team-collab-find-links",
  "team-collab-open-settings",
  "team-collab-sound-toggle-mute",
  "team-collab-sound-dnd-30m",
  "team-collab-sound-dnd-1h",
  "team-collab-sound-dnd-clear",
  "team-collab-sound-open-settings",
  "team-collab-naming-workspace",
  "team-collab-naming-agent",
  "team-collab-naming-open-settings",
  "team-collab-open-bots",
  "team-collab-open-bot-graph",
  "team-collab-open-bot-tasks",
  "team-collab-open-bot-learning",
];

const INVALID_CONTRIBUTION_IDS = [
  "team-collab.bots.learning",
  "foo.bar",
  "UpperCase",
  "has_underscore",
  "",
  "1starts-with-digit",
];

describe("index.client.tsx entry wiring", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    resetDelegationFooterRegistryForTests();
  });

  it("decodes wire compactSnapshot in listProviders, bounds slow refreshProviders with warning logs, and routes bot notifications", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const wireSnapshot = {
      entries: [],
      compactSnapshot: {
        thinkingSets: [
          {
            options: [
              { id: "low", label: "Low" },
              { id: "xhigh", label: "Extra High", isDefault: true },
            ],
            defaultOptionId: "xhigh",
          },
        ],
        entries: [
          {
            provider: "antigravity",
            label: "Antigravity",
            status: "ready",
            enabled: true,
            models: [
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                isDefault: true,
                thinkingSet: 0,
              },
            ],
          },
        ],
      },
    };

    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
      paseo: {
        providers: {
          snapshot: vi.fn(async () => wireSnapshot),
          refresh: vi.fn(() => new Promise<never>(() => {})),
          waitForReady: vi.fn(async () => wireSnapshot),
          listAvailable: vi.fn(async () => ({ providers: [] })),
          listModels: vi.fn(async () => ({
            models: [
              {
                id: "gemini-4-neon",
                label: "Gemini 4 Neon",
                isDefault: true,
                thinkingOptions: [{ id: "high", label: "High" }],
              },
            ],
          })),
        },
      },
    });

    const cleanup = contributeClient(harness.client);
    try {
      await vi.waitFor(() => {
        expect(getTeamCollabHostEntry("srv_test")).toBeDefined();
      });

      const entry = getTeamCollabHostEntry("srv_test")!;
      const initialCatalog = await entry.listProviders!();
      expect(initialCatalog.map((c) => c.provider)).toEqual(["antigravity"]);
      expect(initialCatalog[0]?.modelOptions?.[0]?.thinkingOptions?.map((o) => o.id)).toEqual([
        "low",
        "xhigh",
      ]);
      expect(initialCatalog[0]?.modelOptions?.[0]?.defaultThinkingOptionId).toBe("xhigh");

      const models = await entry.listProviderModels!("antigravity");
      expect(models.map((m) => m.id)).toEqual(["gemini-4-neon"]);

      // Slow refresh() must time out cleanly within 5s, log warning, and return expanded wire catalog
      vi.useFakeTimers();
      const refreshPromise = entry.refreshProviders!();
      await vi.advanceTimersByTimeAsync(5_000);
      const refreshed = await refreshPromise;
      expect(refreshed.map((c) => c.provider)).toEqual(["antigravity"]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[TeamCollab]"));
      vi.useRealTimers();

      // Notification open routing (threadId, workspaceId, agentId, unrelated)
      expect(harness.registered.notificationOpenHandlers).toHaveLength(1);
      const handleOpen = harness.registered.notificationOpenHandlers[0]!;
      const openScreenSpy = vi.fn();
      const openWorkspaceSpy = vi.fn();
      const openAgentSpy = vi.fn();
      const navigation = {
        openWorkspace: openWorkspaceSpy,
        openAgent: openAgentSpy,
      } as unknown as Parameters<NotificationOpenHandler>[0]["navigation"];
      const callOpen = (
        notificationId: string,
        data: Parameters<NotificationOpenHandler>[0]["event"]["data"],
      ) =>
        handleOpen({
          event: { type: "opened", notificationId, data },
          openScreen: openScreenSpy,
          navigation,
        } as unknown as Parameters<NotificationOpenHandler>[0]);

      callOpen("n1", {
        kind: "bot_notify",
        botId: "bot_1",
        hostId: "srv_test",
        threadId: "thr_1",
      });
      expect(openScreenSpy).toHaveBeenCalledWith({
        screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
        params: { hostId: "srv_test", botId: "bot_1", threadId: "thr_1" },
      });

      callOpen("n2", {
        kind: "bot_notify",
        botId: "bot_1",
        hostId: "srv_test",
        workspaceId: "ws_1",
      });
      expect(openWorkspaceSpy).toHaveBeenCalledWith({
        workspaceId: "ws_1",
        serverId: "srv_test",
      });

      callOpen("n3", {
        kind: "bot_notify",
        botId: "bot_1",
        hostId: "srv_test",
        agentId: "ag_1",
      });
      expect(openAgentSpy).toHaveBeenCalledWith({
        agentId: "ag_1",
        serverId: "srv_test",
      });

      callOpen("n4", { kind: "other" });
      expect(openScreenSpy).toHaveBeenCalledTimes(1);
      expect(openWorkspaceSpy).toHaveBeenCalledTimes(1);
      expect(openAgentSpy).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
    }
  });

  it("wires showTasksHeaderButton independently alongside team-collab-owner header button", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();

    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
      paseo: {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [{ id: "ws_alpha", workspaceKind: "worktree" }],
            subscription: { subscribe: () => () => {}, close: async () => {} },
          })),
        },
      },
    });

    const cleanup = contributeClient(harness.client);
    let ownerHandle!: ReturnType<typeof harness.registered.headerButtons.get> extends infer E
      ? E extends { handle: infer H }
        ? H
        : never
      : never;
    try {
      await vi.waitFor(() => {
        expect(harness.registered.headerButtons.has("team-collab-owner:ws_alpha")).toBe(true);
      });
      ownerHandle = harness.registered.headerButtons.get("team-collab-owner:ws_alpha")!.handle;

      // Default off: tasks header button must not be registered
      expect(harness.registered.headerButtons.has(`${TASKS_HEADER_BUTTON_ID}:ws_alpha`)).toBe(
        false,
      );

      // Flipping preference on registers icon-only button alongside owner button
      updateSidebarPreferences({ showTasksHeaderButton: true });
      const tasksEntry = harness.registered.headerButtons.get(`${TASKS_HEADER_BUTTON_ID}:ws_alpha`);
      expect(tasksEntry).toBeDefined();
      const tasksHandle = tasksEntry!.handle;
      const tasksCall = harness.spies.addHeaderButton.mock.calls.find(
        (c) => (c[0] as { id: string }).id === TASKS_HEADER_BUTTON_ID,
      );
      expect(tasksCall).toBeDefined();
      expect("label" in (tasksCall![0] as { button: Record<string, unknown> }).button).toBe(false);

      // Updating intervention / drift counts updates title in place without removing or re-adding
      const initialTasksCalls = harness.spies.addHeaderButton.mock.calls.filter(
        (c) => (c[0] as { id: string }).id === TASKS_HEADER_BUTTON_ID,
      ).length;
      publishSharedBotSummaries([
        makeBotRuntimeSummary({
          hostId: "srv_test",
          status: "needs_input",
          needsInputCount: 1,
          driftAlertTaskCount: 2,
          threads: [],
        }),
      ]);
      expect(
        harness.spies.addHeaderButton.mock.calls.filter(
          (c) => (c[0] as { id: string }).id === TASKS_HEADER_BUTTON_ID,
        ).length,
      ).toBe(initialTasksCalls);
      expect(tasksHandle.update).toHaveBeenCalledTimes(1);

      // Flipping preference off removes immediately while keeping owner button intact
      updateSidebarPreferences({ showTasksHeaderButton: false });
      expect(tasksHandle.remove).toHaveBeenCalledTimes(1);
      expect(ownerHandle.remove).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
    expect(ownerHandle.remove).toHaveBeenCalledTimes(1);
  });

  it("excludes hidden bots from /bot slash command and prefers non-hidden bot in open-bots command with all-hidden fallback", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();

    const hiddenBot = {
      ...SAMPLE_BOT_SUMMARY,
      hostId: "srv_test",
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "hidden-bg",
        name: "Hidden BG",
        shortName: "hbg",
        hidden: true,
      },
    };
    const visibleBot = {
      ...SAMPLE_BOT_SUMMARY,
      hostId: "srv_test",
      bot: {
        ...SAMPLE_BOT_SUMMARY.bot,
        id: "visible-fg",
        name: "Visible FG",
        shortName: "vfg",
        hidden: false,
      },
    };
    let rpcBots = [hiddenBot, visibleBot];

    const openScreenSpy = vi.fn();
    const rpcSpy = createTeamCollabRpcMock((contract) => {
      if (contract.name === teamCollabBotsListRpc.name) {
        return { hostId: "srv_test", bots: rpcBots };
      }
      return undefined;
    });

    const harness = createStrictPluginClientContext({
      rpc: rpcSpy,
      openScreen: openScreenSpy,
    });

    const cleanup = contributeClient(harness.client);
    try {
      await vi.waitFor(() => {
        expect(getTeamCollabHostEntry("srv_test")).toBeDefined();
      });

      const botSlash = harness.registered.slashCommands.get("bot")!;
      if (botSlash.context !== "workspace") {
        throw new Error("Expected /bot slash command to use workspace context");
      }
      const openBotsCmd = harness.registered.commandCenterItems.get("team-collab-open-bots")!;
      if (!("onSelect" in openBotsCmd) || openBotsCmd.context !== "global") {
        throw new Error("Expected team-collab-open-bots to be a global command with onSelect");
      }

      // 1. /bot "" opens first visible bot (skips hiddenBot at index 0)
      await botSlash.onSubmit({
        args: "",
        workspace: { id: "ws_1", name: "Demo" },
        rpc: rpcSpy,
      } as unknown as Parameters<typeof botSlash.onSubmit>[0]);
      expect(openScreenSpy).toHaveBeenLastCalledWith({
        screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
        params: { hostId: "srv_test", botId: "visible-fg", botName: "Visible FG" },
      });

      // 2. /bot list also opens first visible bot
      await botSlash.onSubmit({
        args: "list",
        workspace: { id: "ws_1", name: "Demo" },
        rpc: rpcSpy,
      } as unknown as Parameters<typeof botSlash.onSubmit>[0]);
      expect(openScreenSpy).toHaveBeenLastCalledWith({
        screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
        params: { hostId: "srv_test", botId: "visible-fg", botName: "Visible FG" },
      });

      // 3. /bot hbg (query targeting hidden bot) does NOT open hidden bot
      openScreenSpy.mockClear();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await botSlash.onSubmit({
        args: "hbg",
        workspace: { id: "ws_1", name: "Demo" },
        rpc: rpcSpy,
      } as unknown as Parameters<typeof botSlash.onSubmit>[0]);
      expect(openScreenSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("not found"));

      // 4. open-bots command prefers visible-fg over hidden-bg
      const cmdOpenSpy = vi.fn();
      await openBotsCmd.onSelect({ openScreen: cmdOpenSpy } as unknown as Parameters<
        typeof openBotsCmd.onSelect
      >[0]);
      expect(cmdOpenSpy).toHaveBeenCalledWith({
        screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
        params: { hostId: "srv_test", botId: "visible-fg", botName: "Visible FG" },
      });

      // 5. When all bots are hidden, open-bots falls back to first hidden bot
      rpcBots = [hiddenBot];
      cmdOpenSpy.mockClear();
      await openBotsCmd.onSelect({ openScreen: cmdOpenSpy } as unknown as Parameters<
        typeof openBotsCmd.onSelect
      >[0]);
      expect(cmdOpenSpy).toHaveBeenCalledWith({
        screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
        params: { hostId: "srv_test", botId: "hidden-bg", botName: "Hidden BG" },
      });
    } finally {
      cleanup();
    }
  });

  it("resolves dynamic workbench screen title from params.botName, cached bot names, or fallback message", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    clearCachedBotNames();

    const openScreenSpy = vi.fn();
    const rpcSpy = createTeamCollabRpcMock((contract) => {
      if (contract.name === teamCollabBotsListRpc.name) {
        return {
          hostId: "srv_test",
          bots: [
            makeBotRuntimeSummary({
              hostId: "srv_test",
              bot: {
                ...SAMPLE_BOT_SUMMARY.bot,
                id: "bot-alpha",
                name: "Alpha Cached",
              },
            }),
          ],
        };
      }
      return undefined;
    });

    const harness = createStrictPluginClientContext({
      rpc: rpcSpy,
      openScreen: openScreenSpy,
    });

    const cleanup = contributeClient(harness.client);
    try {
      await vi.waitFor(() => {
        expect(getTeamCollabHostEntry("srv_test")).toBeDefined();
      });

      const screen = harness.registered.screens.get(TEAM_BOT_WORKBENCH_SCREEN_ID)!;
      expect(typeof screen.title).toBe("function");
      const titleFn = screen.title as (params: Record<string, string>) => unknown;

      // 1. Default fallback message when neither params.botName nor cache is populated
      expect(titleFn({ hostId: "srv_test", botId: "bot-alpha" })).toEqual({
        key: "bots.workbenchTitle",
        params: undefined,
      });

      // 2. listBots populates cache; titleFn and openBotWorkbench both pick up cached name
      const entry = getTeamCollabHostEntry("srv_test")!;
      await entry.listBots!({});
      expect(getCachedBotName("srv_test", "bot-alpha")).toBe("Alpha Cached");
      expect(titleFn({ hostId: "srv_test", botId: "bot-alpha" })).toBe("Alpha Cached");
      expect(titleFn({ botId: "bot-alpha" })).toBe("Alpha Cached");

      entry.openBotWorkbench!({ hostId: "srv_test", botId: "bot-alpha" });
      expect(openScreenSpy).toHaveBeenLastCalledWith({
        screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
        params: { hostId: "srv_test", botId: "bot-alpha", botName: "Alpha Cached" },
      });

      // 3. Explicit params.botName overrides cache and updates cache via openBotWorkbench
      expect(titleFn({ hostId: "srv_test", botId: "bot-alpha", botName: "Explicit Name" })).toBe(
        "Explicit Name",
      );
      entry.openBotWorkbench!({
        hostId: "srv_test",
        botId: "bot-alpha",
        botName: "  Fresh Bot Name  ",
        inspectorTab: "tasks",
        tasksDirection: "outbound",
        focusTaskId: "tsk_42",
      });
      expect(openScreenSpy).toHaveBeenLastCalledWith({
        screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
        params: {
          hostId: "srv_test",
          botId: "bot-alpha",
          botName: "Fresh Bot Name",
          inspectorTab: "tasks",
          tasksDirection: "outbound",
          focusTaskId: "tsk_42",
        },
      });
      expect(getCachedBotName("srv_test", "bot-alpha")).toBe("Fresh Bot Name");

      // 4. Clearing cache restores fallback title
      clearCachedBotNames();
      cacheBotName("other_host", "bot-beta", "Beta Bot");
      expect(titleFn({ hostId: "srv_test", botId: "bot-beta" })).toBe("Beta Bot");
      expect(titleFn({ hostId: "srv_test", botId: "bot-alpha" })).toEqual({
        key: "bots.workbenchTitle",
        params: undefined,
      });
    } finally {
      cleanup();
    }
  });

  it("registers team-collab-bot-tasks screen, openBotTasks param sanitization, and global command", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();

    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
    });

    const cleanup = contributeClient(harness.client);
    try {
      await vi.waitFor(() => {
        expect(getTeamCollabHostEntry("srv_test")).toBeDefined();
      });

      expect(TEAM_BOT_TASKS_SCREEN_ID).toBe("team-collab-bot-tasks");
      expect(harness.registered.screens.has(TEAM_BOT_TASKS_SCREEN_ID)).toBe(true);

      const tasksCmd = harness.registered.commandCenterItems.get("team-collab-open-bot-tasks");
      expect(tasksCmd).toBeDefined();
      if (!tasksCmd || !("onSelect" in tasksCmd) || tasksCmd.context !== "global") {
        throw new Error("Expected team-collab-open-bot-tasks to be a global command with onSelect");
      }
      expect(tasksCmd.icon).toBe("ListChecks");
      expect(tasksCmd.keywords).toEqual(
        expect.arrayContaining(["bot", "tasks", "queue", "drift", "任务", "全部任务"]),
      );

      const openScreenSpy = vi.fn();
      tasksCmd.onSelect({ openScreen: openScreenSpy } as unknown as Parameters<
        typeof tasksCmd.onSelect
      >[0]);
      expect(openScreenSpy).toHaveBeenCalledWith({
        screenId: TEAM_BOT_TASKS_SCREEN_ID,
        params: { hostId: "srv_test" },
      });
      const calledParams = openScreenSpy.mock.calls[0]?.[0]?.params as
        | Record<string, string>
        | undefined;
      expect(calledParams?.botId).toBeUndefined();

      harness.client.openScreen = openScreenSpy;
      const hostEntry = getTeamCollabHostEntry("srv_test");
      hostEntry?.openBotTasks?.({
        hostId: "  srv_test  ",
        botId: "   ",
        direction: "outbound",
        focusTaskId: " tsk_9 ",
        actorMemberId: "",
      });
      expect(openScreenSpy).toHaveBeenLastCalledWith({
        screenId: TEAM_BOT_TASKS_SCREEN_ID,
        params: {
          hostId: "srv_test",
          direction: "outbound",
          focusTaskId: "tsk_9",
        },
      });

      // Command prefers a host with listBots over an earlier host without listBots
      resetTeamCollabHostRegistry();
      const { registerTeamCollabHost } = await import("../client/host-registry.js");
      const noBotsReg = registerTeamCollabHost({
        hostId: "srv_without_bots",
        assignWorkspace: vi.fn(),
        fetchSnapshot: vi.fn(),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
      });
      const capableReg = registerTeamCollabHost({
        hostId: "srv_with_bots",
        assignWorkspace: vi.fn(),
        fetchSnapshot: vi.fn(),
        openUsageScreen: vi.fn(),
        openSettingsScreen: vi.fn(),
        listBots: async () => ({ hostId: "srv_with_bots", bots: [] }),
      });
      try {
        tasksCmd.onSelect({ openScreen: openScreenSpy } as unknown as Parameters<
          typeof tasksCmd.onSelect
        >[0]);
        expect(openScreenSpy).toHaveBeenLastCalledWith({
          screenId: TEAM_BOT_TASKS_SCREEN_ID,
          params: { hostId: "srv_with_bots" },
        });
      } finally {
        capableReg.dispose();
        noBotsReg.dispose();
      }
    } finally {
      cleanup();
    }
  });

  it("registers team-collab-bot-learning screen and command center entry", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();

    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
    });

    const cleanup = contributeClient(harness.client);
    try {
      await vi.waitFor(() => {
        expect(getTeamCollabHostEntry("srv_test")).toBeDefined();
      });

      expect(TEAM_BOT_LEARNING_SCREEN_ID).toBe("team-collab-bot-learning");
      expect(harness.registered.screens.has(TEAM_BOT_LEARNING_SCREEN_ID)).toBe(true);
      for (const id of [
        ...harness.registered.screens.keys(),
        ...harness.registered.commandCenterItems.keys(),
      ]) {
        expect(id).toMatch(PASEO_CONTRIBUTION_ID_RE);
      }
      const learningCmd = harness.registered.commandCenterItems.get(
        "team-collab-open-bot-learning",
      );
      expect(learningCmd).toBeDefined();
      if (!learningCmd || !("onSelect" in learningCmd) || learningCmd.context !== "global") {
        throw new Error(
          "Expected team-collab-open-bot-learning to be a global command with onSelect",
        );
      }
      expect(learningCmd.keywords).toEqual(
        expect.arrayContaining(["learning", "evolution", "学习", "提案"]),
      );
      const openScreenSpy = vi.fn();
      learningCmd.onSelect({ openScreen: openScreenSpy } as unknown as Parameters<
        typeof learningCmd.onSelect
      >[0]);
      expect(openScreenSpy).toHaveBeenCalledWith({
        screenId: TEAM_BOT_LEARNING_SCREEN_ID,
      });
    } finally {
      cleanup();
    }
  });

  it("debounces rapid teamCollabBotsTasksEventsSubscription pulses to one broadcast and cancels on cleanup", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    vi.useFakeTimers();

    let emitTaskEvent: ((event: { hostId?: string; reason?: string }) => void) | null = null;
    let capturedSignal: AbortSignal | undefined;
    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
      subscribe: ((
        def: unknown,
        _input: unknown,
        listener: unknown,
        options?: { signal?: AbortSignal },
      ) => {
        if (def === teamCollabBotsTasksEventsSubscription) {
          emitTaskEvent = listener as (event: { hostId?: string; reason?: string }) => void;
          capturedSignal = options?.signal;
        }
        return Object.assign(() => {}, {
          ready: Promise.resolve(),
          release: async () => {},
        });
      }) as PluginClientContext["subscribe"],
    });

    const onTasksChanged = vi.fn();
    const onBotsChanged = vi.fn();
    const unsubTasks = subscribeBotTasksChanged(onTasksChanged);
    const unsubBots = subscribeTeamBotsChanged(onBotsChanged);
    const cleanup = contributeClient(harness.client);
    try {
      expect(emitTaskEvent).not.toBeNull();
      expect(capturedSignal?.aborted).toBe(false);

      // 10 consecutive pulses coalesce into 1 trailing broadcast after 200ms; hostId resolves immediately
      Array.from({ length: 10 }).forEach((_, idx) => {
        emitTaskEvent!({ hostId: "srv_pulse", reason: `pulse_${idx}` });
      });
      expect(getTeamCollabHostEntry("srv_pulse")).toBeDefined();
      await vi.advanceTimersByTimeAsync(199);
      expect(onTasksChanged).toHaveBeenCalledTimes(0);
      expect(onBotsChanged).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(onTasksChanged).toHaveBeenCalledTimes(1);
      expect(onBotsChanged).toHaveBeenCalledTimes(1);

      // Cleanup / abort cancels any pending debounced broadcast
      emitTaskEvent!({ hostId: "srv_pulse", reason: "late_pulse" });
      await vi.advanceTimersByTimeAsync(100);
      cleanup();
      expect(capturedSignal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(onTasksChanged).toHaveBeenCalledTimes(1);
      expect(onBotsChanged).toHaveBeenCalledTimes(1);
    } finally {
      unsubTasks();
      unsubBots();
      cleanup();
      vi.useRealTimers();
    }
  });

  it("flushes sustained teamCollabBotsTasksEventsSubscription pulses at maxWait=1000ms and clears timers on cleanup", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    vi.useFakeTimers();

    let emitTaskEvent: ((event: { hostId?: string; reason?: string }) => void) | null = null;
    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
      subscribe: ((def: unknown, _input: unknown, listener: unknown) => {
        if (def === teamCollabBotsTasksEventsSubscription) {
          emitTaskEvent = listener as (event: { hostId?: string; reason?: string }) => void;
        }
        return Object.assign(() => {}, {
          ready: Promise.resolve(),
          release: async () => {},
        });
      }) as PluginClientContext["subscribe"],
    });

    const onTasksChanged = vi.fn();
    const onBotsChanged = vi.fn();
    const unsubTasks = subscribeBotTasksChanged(onTasksChanged);
    const unsubBots = subscribeTeamBotsChanged(onBotsChanged);
    const cleanup = contributeClient(harness.client);
    try {
      // Sustained storm: 1 pulse every 100ms for 1100ms must flush at 1000ms (maxWait)
      await Array.from({ length: 12 }).reduce<Promise<void>>(async (prev, _item, idx) => {
        await prev;
        emitTaskEvent!({ hostId: "srv_storm", reason: `storm_${idx}` });
        if (idx < 11) {
          await vi.advanceTimersByTimeAsync(100);
        }
      }, Promise.resolve());
      expect(onTasksChanged.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(onBotsChanged.mock.calls.length).toBeGreaterThanOrEqual(1);
      const countAfterStorm = onTasksChanged.mock.calls.length;

      cleanup();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(onTasksChanged).toHaveBeenCalledTimes(countAfterStorm);
      expect(onBotsChanged).toHaveBeenCalledTimes(countAfterStorm);
    } finally {
      unsubTasks();
      unsubBots();
      cleanup();
      vi.useRealTimers();
    }
  });

  it("reconnects teamCollabBotsTasksEventsSubscription with bounded backoff, broadcasts catch-up on reconnect, and clears timers on cleanup", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    vi.useFakeTimers();

    const attempts: Array<{
      onClosed?: (closed: { error?: Error }) => void;
      resolveReady: () => void;
      rejectReady: (err: Error) => void;
      unsub: ReturnType<typeof vi.fn>;
    }> = [];
    let callCount = 0;

    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
      subscribe: ((
        def: unknown,
        _input: unknown,
        _listener: unknown,
        options?: { signal?: AbortSignal; onClosed?: (closed: { error?: Error }) => void },
      ) => {
        if (def === teamCollabBotsTasksEventsSubscription) {
          callCount += 1;
          if (callCount === 2) {
            throw new Error("sync subscribe failure");
          }
          let resolveReady!: () => void;
          let rejectReady!: (err: Error) => void;
          const ready = new Promise<void>((res, rej) => {
            resolveReady = res;
            rejectReady = rej;
          });
          const unsub = vi.fn();
          attempts.push({ onClosed: options?.onClosed, resolveReady, rejectReady, unsub });
          return Object.assign(unsub, {
            ready,
            release: async () => {},
          });
        }
        return Object.assign(() => {}, {
          ready: Promise.resolve(),
          release: async () => {},
        });
      }) as PluginClientContext["subscribe"],
    });

    const onTasksChanged = vi.fn();
    const onBotsChanged = vi.fn();
    const unsubTasks = subscribeBotTasksChanged(onTasksChanged);
    const unsubBots = subscribeTeamBotsChanged(onBotsChanged);
    const cleanup = contributeClient(harness.client);
    try {
      expect(attempts).toHaveLength(1);
      attempts[0]!.resolveReady();
      await Promise.resolve();
      // Initial connect must not trigger catch-up notifications
      expect(onTasksChanged).toHaveBeenCalledTimes(0);
      expect(onBotsChanged).toHaveBeenCalledTimes(0);

      // Disconnect triggers reconnect after 1s (attempt #2 throws synchronously -> next after 2s)
      attempts[0]!.onClosed?.({ error: new Error("stream dropped") });
      await vi.advanceTimersByTimeAsync(999);
      expect(callCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(callCount).toBe(2);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(callCount).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(callCount).toBe(3);

      // Attempt #3 rejects ready -> unsubscribes rejected handle and retries after 4s
      attempts[1]!.rejectReady(new Error("refused"));
      await Promise.resolve();
      await Promise.resolve();
      expect(attempts[1]!.unsub).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(callCount).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(callCount).toBe(4);

      // Attempt #4 succeeds -> triggers catch-up notifications immediately
      attempts[2]!.resolveReady();
      await Promise.resolve();
      expect(onTasksChanged).toHaveBeenCalledTimes(1);
      expect(onBotsChanged).toHaveBeenCalledTimes(1);

      // Disconnect and cleanup before reconnect timer fires -> no leaked reconnect
      attempts[2]!.onClosed?.({ error: new Error("teardown drop") });
      cleanup();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(callCount).toBe(4);
    } finally {
      unsubTasks();
      unsubBots();
      cleanup();
      vi.useRealTimers();
    }
  });

  it("resets reconnect backoff and emits catch-up notifications when reconnecting to a subscription without ready promise", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    vi.useFakeTimers();

    const attempts: Array<{
      onClosed?: (closed: { error?: Error }) => void;
      unsub: ReturnType<typeof vi.fn>;
    }> = [];
    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
      subscribe: ((
        def: unknown,
        _input: unknown,
        _listener: unknown,
        options?: { signal?: AbortSignal; onClosed?: (closed: { error?: Error }) => void },
      ) => {
        if (def === teamCollabBotsTasksEventsSubscription) {
          const unsub = vi.fn();
          attempts.push({ onClosed: options?.onClosed, unsub });
          return Object.assign(unsub, {
            release: async () => {},
          });
        }
        return Object.assign(() => {}, {
          ready: Promise.resolve(),
          release: async () => {},
        });
      }) as PluginClientContext["subscribe"],
    });

    const onTasksChanged = vi.fn();
    const onBotsChanged = vi.fn();
    const unsubTasks = subscribeBotTasksChanged(onTasksChanged);
    const unsubBots = subscribeTeamBotsChanged(onBotsChanged);
    const cleanup = contributeClient(harness.client);
    try {
      expect(attempts).toHaveLength(1);
      expect(onTasksChanged).toHaveBeenCalledTimes(0);
      expect(onBotsChanged).toHaveBeenCalledTimes(0);

      // First disconnect -> 1s reconnect -> immediate catch-up (no ready promise)
      attempts[0]!.onClosed?.({ error: new Error("drop 1") });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(attempts).toHaveLength(2);
      expect(onTasksChanged).toHaveBeenCalledTimes(1);
      expect(onBotsChanged).toHaveBeenCalledTimes(1);

      // Second disconnect -> backoff was reset to 1s (not 2s)
      attempts[1]!.onClosed?.({ error: new Error("drop 2") });
      await vi.advanceTimersByTimeAsync(999);
      expect(attempts).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toHaveLength(3);
      expect(onTasksChanged).toHaveBeenCalledTimes(2);
      expect(onBotsChanged).toHaveBeenCalledTimes(2);
    } finally {
      unsubTasks();
      unsubBots();
      cleanup();
      vi.useRealTimers();
    }
  });

  it("registers every index.client.tsx contribution through strict validation and tears down cleanly", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
    vi.useFakeTimers();
    updateSidebarPreferences({ showTasksHeaderButton: true });

    const harness = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
      paseo: {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [{ id: "ws_alpha", workspaceKind: "worktree" }],
            subscription: { subscribe: () => () => {}, close: async () => {} },
          })),
        },
        agents: {
          list: vi.fn(async () => ({
            entries: [{ agent: { id: "ag_alpha", workspaceId: "ws_alpha" } }],
            subscription: { subscribe: () => () => {}, close: async () => {} },
          })),
        },
      },
    });

    const cleanup = contributeClient(harness.client);
    try {
      await vi.advanceTimersByTimeAsync(DEFAULT_LOCAL_HOST_WAIT_MS);

      expect([...harness.registered.sidebarViews.keys()]).toEqual(["team-collab-workspaces"]);
      expect([...harness.registered.newWorkspaceItems.keys()]).toEqual(["team-collab-owner"]);
      expect([...harness.registered.workspaceRowBadgeItems.keys()]).toEqual([
        "team-collab-owner-badge",
      ]);
      expect([...harness.registered.screens.keys()]).toEqual([
        TEAM_USAGE_SCREEN_ID,
        TEAM_LINKS_SCREEN_ID,
        TEAM_BOT_WORKBENCH_SCREEN_ID,
        TEAM_BOT_GRAPH_SCREEN_ID,
        TEAM_BOT_TASKS_SCREEN_ID,
        TEAM_BOT_LEARNING_SCREEN_ID,
      ]);
      expect([...harness.registered.sidebarFooterItems.keys()]).toEqual([
        "team-collab-usage-footer",
      ]);
      expect([...harness.registered.settingsScreens.keys()]).toEqual([TEAM_SETTINGS_SCREEN_ID]);
      expect([...harness.registered.timelineTransformers.keys()]).toEqual([
        TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
      ]);
      expect([...harness.registered.timelineRenderers.keys()]).toEqual([
        `${TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_KIND}/${TEAM_COLLAB_AGENT_CARRYOVER_TIMELINE_VERSION}`,
        `${TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND}/${TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION}`,
        `${TEAM_COLLAB_BOT_TASK_TIMELINE_KIND}/${TEAM_COLLAB_BOT_TASK_TIMELINE_VERSION}`,
        `${TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND}/${TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION}`,
      ]);
      expect([...harness.registered.composerItems.keys()]).toEqual([
        "team-collab-agent-bots-composer",
      ]);
      expect([...harness.registered.agentPanels.keys()]).toEqual([TEAM_COLLAB_AGENT_BOTS_PANEL_ID]);
      expect([...harness.registered.workspacePanels.keys()]).toEqual([TEAM_HANDOFF_PANEL_ID]);
      expect([...harness.registered.filePanels.keys()]).toEqual([TEAM_HANDOFF_FILE_PANEL_ID]);
      expect([...harness.registered.commandCenterItems.keys()]).toEqual(
        EXPECTED_COMMAND_CENTER_IDS,
      );
      expect([...harness.registered.slashCommands.keys()]).toEqual([
        "handoff",
        "iam",
        "sound",
        "autoname",
        "bot",
      ]);
      expect([...harness.registered.headerButtons.keys()]).toEqual([
        "team-collab-owner:ws_alpha",
        `${TASKS_HEADER_BUTTON_ID}:ws_alpha`,
      ]);
      expect([...harness.registered.composerPills.keys()]).toEqual([
        "team-collab-claim:ws_alpha:ag_alpha",
      ]);
      expect(harness.registered.notificationOpenHandlers).toHaveLength(1);
    } finally {
      cleanup();
    }

    expect(harness.registered.sidebarViews.size).toBe(0);
    expect(harness.registered.newWorkspaceItems.size).toBe(0);
    expect(harness.registered.workspaceRowBadgeItems.size).toBe(0);
    expect(harness.registered.screens.size).toBe(0);
    expect(harness.registered.sidebarFooterItems.size).toBe(0);
    expect(harness.registered.settingsScreens.size).toBe(0);
    expect(harness.registered.timelineTransformers.size).toBe(0);
    expect(harness.registered.timelineRenderers.size).toBe(0);
    expect(harness.registered.composerItems.size).toBe(0);
    expect(harness.registered.agentPanels.size).toBe(0);
    expect(harness.registered.workspacePanels.size).toBe(0);
    expect(harness.registered.filePanels.size).toBe(0);
    expect(harness.registered.commandCenterItems.size).toBe(0);
    expect(harness.registered.slashCommands.size).toBe(0);
    expect(harness.registered.headerButtons.size).toBe(0);
    expect(harness.registered.composerPills.size).toBe(0);
    expect(harness.registered.notificationOpenHandlers).toHaveLength(0);
  });
});

interface ContributionIdTestCase {
  method: string;
  label: string;
  invoke: (client: StrictPluginClientContext, id: string) => void;
}

const CONTRIBUTION_ID_CASES: readonly ContributionIdTestCase[] = [
  {
    method: "addScreen",
    label: "screen id",
    invoke: (client, id) => {
      client.addScreen({ id, title: "Screen", Component: StubComponent });
    },
  },
  {
    method: "addCommandCenterItem",
    label: "Command Center item id",
    invoke: (client, id) => {
      client.addCommandCenterItem({
        id,
        title: "Command",
        icon: "Bot",
        context: "global",
        onSelect: () => {},
      });
    },
  },
  {
    method: "addSidebarView",
    label: "sidebar view id",
    invoke: (client, id) => {
      client.addSidebarView({ id, title: "Sidebar View", Component: StubComponent });
    },
  },
  {
    method: "addSidebarItem (id)",
    label: "sidebar item id",
    invoke: (client, id) => {
      client.addSidebarItem({ id, title: "Legacy Item", icon: "Bot", surface: "valid-surface" });
    },
  },
  {
    method: "addSidebarItem (surface)",
    label: "sidebar surface id",
    invoke: (client, id) => {
      client.addSidebarItem({ id: "valid-item", title: "Legacy Item", icon: "Bot", surface: id });
    },
  },
  {
    method: "addSidebarHeaderItem",
    label: "sidebar header item id",
    invoke: (client, id) => {
      client.addSidebarHeaderItem({ id, title: "Header Item", Component: StubComponent });
    },
  },
  {
    method: "addSidebarFooterItem",
    label: "sidebar footer item id",
    invoke: (client, id) => {
      client.addSidebarFooterItem({ id, title: "Footer Item", Component: StubComponent });
    },
  },
  {
    method: "addSidebarFooterIcon",
    label: "sidebar footer item id",
    invoke: (client, id) => {
      client.addSidebarFooterIcon({ id, title: "Footer Icon", Component: StubComponent });
    },
  },
  {
    method: "addSettingsScreen",
    label: "settings screen id",
    invoke: (client, id) => {
      client.addSettingsScreen({ id, title: "Settings", icon: "Users", Component: StubComponent });
    },
  },
  {
    method: "addWorkspacePanel",
    label: "workspace panel id",
    invoke: (client, id) => {
      client.addWorkspacePanel({ id, title: "WS Panel", icon: "Bot", Component: StubComponent });
    },
  },
  {
    method: "addAgentPanel",
    label: "workspace panel id",
    invoke: (client, id) => {
      client.addAgentPanel({ id, title: "Agent Panel", icon: "Bot", Component: StubComponent });
    },
  },
  {
    method: "addFilePanel",
    label: "file panel id",
    invoke: (client, id) => {
      client.addFilePanel({
        id,
        title: "File Panel",
        icon: "File",
        files: { extensions: ["md"] },
        Component: StubComponent,
      });
    },
  },
  {
    method: "addComposerItem",
    label: "composer item id",
    invoke: (client, id) => {
      client.addComposerItem({ id, Component: StubComponent });
    },
  },
  {
    method: "addComposerPillItem",
    label: "composer pill item id",
    invoke: (client, id) => {
      client.addComposerPillItem({ id, title: "Pill Item", Component: StubComponent });
    },
  },
  {
    method: "addComposerPill",
    label: "plugin button id",
    invoke: (client, id) => {
      client.addComposerPill({ id, workspaceId: "ws_1", agentId: "ag_1", button: ValidButton });
    },
  },
  {
    method: "addHeaderButton",
    label: "plugin button id",
    invoke: (client, id) => {
      client.addHeaderButton({ id, workspaceId: "ws_1", button: ValidButton });
    },
  },
  {
    method: "addNewWorkspaceItem",
    label: "New workspace item id",
    invoke: (client, id) => {
      client.addNewWorkspaceItem({ id, Component: StubComponent });
    },
  },
  {
    method: "addWorkspaceRowBadgeItem",
    label: "workspace row badge item id",
    invoke: (client, id) => {
      client.addWorkspaceRowBadgeItem({
        id,
        title: "Badge",
        icon: "UserCheck",
        Component: StubComponent,
      });
    },
  },
  {
    method: "addSurface",
    label: "screen id",
    invoke: (client, id) => {
      client.addSurface(id, StubComponent);
    },
  },
  {
    method: "addSlashCommand",
    label: "client slash command name",
    invoke: (client, id) => {
      client.addSlashCommand({
        name: id,
        description: "Desc",
        argumentHint: "arg",
        context: "workspace",
        onSubmit: () => {},
      });
    },
  },
  {
    method: "addAttachmentSource",
    label: "attachment source id",
    invoke: (client, id) => {
      client.addAttachmentSource({
        id,
        title: "Source",
        icon: "Paperclip",
        pickerTitle: "Pick",
        searchPlaceholder: "Search",
        search: { name: "team.collab.search" },
      } as unknown as Parameters<StrictPluginClientContext["addAttachmentSource"]>[0]);
    },
  },
  {
    method: "addTheme",
    label: "theme id",
    invoke: (client, id) => {
      client.addTheme({
        id,
        label: "Theme",
      } as unknown as Parameters<StrictPluginClientContext["addTheme"]>[0]);
    },
  },
  {
    method: "addChatFooterItem",
    label: "chat footer item id",
    invoke: (client, id) => {
      client.addChatFooterItem({ id, Component: StubComponent });
    },
  },
  {
    method: "addTimelineTransformer",
    label: "timeline transformer id",
    invoke: (client, id) => {
      client.addTimelineTransformer({
        id,
        query: { itemType: "user_message" },
        transform: () => undefined,
      });
    },
  },
  {
    method: "addTimelineRenderer",
    label: "timeline renderer kind",
    invoke: (client, id) => {
      client.addTimelineRenderer({
        kind: id,
        version: 1,
        schema: z.object({}),
        Component: StubComponent,
      });
    },
  },
];

describe("strict PluginClientContext contribution ID validation", () => {
  it.each(CONTRIBUTION_ID_CASES)(
    "$method rejects dotted, uppercase, underscore, empty, and digit-leading IDs",
    ({ label, invoke }) => {
      const harness = createStrictPluginClientContext();
      for (const badId of INVALID_CONTRIBUTION_IDS) {
        expect(() => invoke(harness.client, badId)).toThrowError(`Invalid ${label}: ${badId}`);
      }
    },
  );

  it("explicitly rejects dotted, uppercase, and underscore IDs on addSidebarView", () => {
    const harness = createStrictPluginClientContext();
    expect(() =>
      harness.client.addSidebarView({
        id: "team-collab.workspaces",
        title: "Workspaces",
        Component: StubComponent,
      }),
    ).toThrowError("Invalid sidebar view id: team-collab.workspaces");
    expect(() =>
      harness.client.addSidebarView({
        id: "TeamCollab",
        title: "Workspaces",
        Component: StubComponent,
      }),
    ).toThrowError("Invalid sidebar view id: TeamCollab");
    expect(() =>
      harness.client.addSidebarView({
        id: "team_collab",
        title: "Workspaces",
        Component: StubComponent,
      }),
    ).toThrowError("Invalid sidebar view id: team_collab");
  });

  it("matches upstream requireBareId semantics on addAction and addKeybinding", () => {
    const harness = createStrictPluginClientContext();
    const removeAction = harness.client.addAction({
      id: "list.next",
      title: "Next",
      context: "global",
    });
    const removeBinding = harness.client.addKeybinding({
      id: "list.next-alt",
      action: "list.next",
      combo: "Cmd+J",
    });
    expect(harness.registered.actions.has("list.next")).toBe(true);
    expect(harness.registered.keybindings.has("list.next-alt")).toBe(true);

    for (const badBareId of ["List.Next", "list_next", ".leading-dot", "a..b", ""]) {
      expect(() =>
        harness.client.addAction({ id: badBareId, title: "Bad", context: "global" }),
      ).toThrowError(`Invalid action id: ${badBareId}`);
      expect(() =>
        harness.client.addKeybinding({ id: badBareId, action: "list.next", combo: "Cmd+K" }),
      ).toThrowError(`Invalid keybinding id: ${badBareId}`);
    }

    removeBinding();
    removeAction();
    expect(harness.registered.actions.size).toBe(0);
    expect(harness.registered.keybindings.size).toBe(0);
  });

  it("rejects duplicate IDs, frees them on cleanup, and validates component types", () => {
    const harness = createStrictPluginClientContext();

    const removeScreen = harness.client.addScreen({
      id: "valid-screen",
      title: "Valid",
      Component: StubComponent,
    });
    expect(() =>
      harness.client.addScreen({
        id: "valid-screen",
        title: "Dup",
        Component: StubComponent,
      }),
    ).toThrowError("Duplicate screen: valid-screen");
    removeScreen();
    expect(() =>
      harness.client.addScreen({
        id: "valid-screen",
        title: "Re-added",
        Component: StubComponent,
      }),
    ).not.toThrow();

    expect(() =>
      harness.client.addScreen({
        id: "valid-id",
        title: "Not a component",
        Component: "nope" as unknown as ComponentType<any>,
      }),
    ).toThrowError("Screen valid-id is not a component");

    expect(() =>
      harness.client.addSidebarView({
        id: "valid-view",
        title: "Not a component",
        Component: {} as unknown as ComponentType<any>,
      }),
    ).toThrowError("Sidebar view valid-view is not a component");

    // Helper functions also enforce host trimming/non-trimming rules directly
    expect(assertPaseoContributionId(" valid-id ", "screen id")).toBe("valid-id");
    expect(() => assertPaseoButtonId(" valid-id ")).toThrowError(
      "Invalid plugin button id:  valid-id ",
    );
    expect(assertPaseoBareId("decision.next", "action id")).toBe("decision.next");
    harness.cleanupAll();
    expect(harness.registered.screens.size).toBe(0);
  });

  it("syncs delegation footer state on initial pull, live subscription events, and reconnect with clean teardown", async () => {
    const subCallbacks: {
      push?: (ev: unknown) => void;
      onClosed?: () => void;
    } = {};
    let subReleased = false;
    let rpcCount = 0;

    const strict = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock((contract) => {
        if (contract.name === teamCollabBotsDelegationFooterStateRpc.name) {
          rpcCount += 1;
          if (rpcCount === 1) {
            return {
              cutoffAtMs: 1_700_000_000, // seconds -> normalized to ms
              delegationIds: ["del_client_1"],
              callIds: ["call_client_1"],
            };
          }
          return {
            cutoffAtMs: 1_700_000_000_000,
            delegationIds: ["del_client_1", "del_client_2", "del_client_3"],
            callIds: ["call_client_1", "call_client_2", "call_client_3"],
          };
        }
        return undefined;
      }),
      subscribe: ((
        contract: { name?: string },
        _input: unknown,
        onEvent: (ev: unknown) => void,
        options?: { onClosed?: () => void },
      ) => {
        if (contract.name === teamCollabBotsDelegationFooterEventsSubscription.name) {
          subCallbacks.push = onEvent;
          subCallbacks.onClosed = options?.onClosed;
          return Object.assign(
            () => {
              subReleased = true;
            },
            {
              ready: Promise.resolve(),
              release: async () => {
                subReleased = true;
              },
            },
          );
        }
        return Object.assign(() => {}, { ready: Promise.resolve() });
      }) as never,
    });

    const cleanup = contributeClient(strict.client);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const transformer1 = strict.registered.timelineTransformers.get(
      TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
    )!;
    expect(transformer1).toBeDefined();

    // Hit via footerDelegationIds => hidden
    expect(
      transformer1.transform({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "call_unlisted",
          name: "team_bot_delegate",
          status: "completed",
          detail: {
            type: "unknown",
            input: { botId: "cto", task: "Test" },
            output: { structuredContent: { delegationId: "del_client_1", botId: "cto" } },
          },
        } as never,
      }),
    ).toEqual({ items: [] });

    // Timestamp-less historical item => rendered in place
    expect(
      transformer1.transform({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "call_hist",
          name: "team_bot_delegate",
          status: "completed",
          detail: {
            type: "unknown",
            input: { botId: "cto", task: "Historical" },
            output: { structuredContent: { delegationId: "del_hist", botId: "cto" } },
          },
        } as never,
      })?.items,
    ).toHaveLength(1);

    // Live event push updates sets and re-registers transformer
    subCallbacks.push?.({
      cutoffAtMs: 1_700_000_000_000,
      delegationIds: ["del_client_1", "del_client_2"],
      callIds: ["call_client_1", "call_client_2"],
    });
    const transformer2 = strict.registered.timelineTransformers.get(
      TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
    )!;
    expect(transformer2).not.toBe(transformer1);
    expect(
      transformer2.transform({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "call_client_2",
          name: "team_bot_delegate",
          status: "completed",
          detail: {
            type: "unknown",
            input: { botId: "cto", task: "Live 2" },
            output: { structuredContent: { delegationId: "del_other", botId: "cto" } },
          },
        } as never,
      }),
    ).toEqual({ items: [] });

    // Stream close triggers reconnect refetch
    subCallbacks.onClosed?.();
    await new Promise((resolve) => setTimeout(resolve, 460));
    expect(rpcCount).toBe(2);
    const transformer3 = strict.registered.timelineTransformers.get(
      TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
    )!;
    expect(
      transformer3.transform({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "call_client_3",
          name: "team_bot_delegate",
          status: "completed",
          detail: {
            type: "unknown",
            input: { botId: "cto", task: "Reconnect 3" },
            output: { structuredContent: { delegationId: "del_other", botId: "cto" } },
          },
        } as never,
      }),
    ).toEqual({ items: [] });

    cleanup();
    expect(subReleased).toBe(true);
    expect(
      strict.registered.timelineTransformers.has(TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID),
    ).toBe(false);
    // Re-adding after cleanup works (confirming transformer ID was freed)
    expect(() =>
      strict.client.addTimelineTransformer({
        id: TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
        query: { itemType: "tool_call" },
        transform: () => undefined,
      }),
    ).not.toThrow();
    strict.cleanupAll();
  });

  it("handles synchronous subscribeFooterEvents callback after initial registration without leaking or colliding transformer handles (MEDIUM-1)", () => {
    const strict = createStrictPluginClientContext({
      rpc: createTeamCollabRpcMock(),
      subscribe: ((
        contract: { name?: string },
        _input: unknown,
        onEvent: (ev: unknown) => void,
      ) => {
        if (contract.name === teamCollabBotsDelegationFooterEventsSubscription.name) {
          // Synchronous emission inside subscribe() during contributeClient()
          onEvent({
            cutoffAtMs: 1_700_000_000_000,
            delegationIds: ["del_sync_init_1"],
            callIds: ["call_sync_init_1"],
          });
        }
        return Object.assign(() => {}, { ready: Promise.resolve() });
      }) as never,
    });

    // Strict context throws on duplicate transformer ID if initial cleanup wasn't run before re-registering
    const cleanup = contributeClient(strict.client);
    expect(strict.spies.addTimelineTransformer).toHaveBeenCalledTimes(2);

    const activeTransformer = strict.registered.timelineTransformers.get(
      TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID,
    )!;
    expect(
      activeTransformer.transform({
        phase: "complete",
        item: {
          type: "tool_call",
          callId: "call_sync_init_1",
          name: "team_bot_delegate",
          status: "completed",
          detail: {
            type: "unknown",
            input: { botId: "cto", task: "Sync init" },
            output: { structuredContent: { delegationId: "del_sync_init_1", botId: "cto" } },
          },
        } as never,
      }),
    ).toEqual({ items: [] });

    cleanup();
    expect(
      strict.registered.timelineTransformers.has(TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID),
    ).toBe(false);
    strict.cleanupAll();
  });
});
