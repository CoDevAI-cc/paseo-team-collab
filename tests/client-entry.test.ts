// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginClientContext } from "@getpaseo/plugin/client";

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
import {
  getTeamCollabHostEntry,
  publishSharedBotSummaries,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import { TEAM_BOT_WORKBENCH_SCREEN_ID } from "../client/messages.js";
import { TASKS_HEADER_BUTTON_ID } from "../client/tasks-header-badge.js";
import { resetSidebarPreferencesForTests, updateSidebarPreferences } from "../client/web.js";
import { DEFAULT_TEAM_COLLAB_SETTINGS, teamCollabSidebarSnapshotRpc } from "../shared/contracts.js";
import { makeBotRuntimeSummary } from "./helpers/bot-fixtures.js";

type NotificationOpenHandler = Parameters<
  NonNullable<PluginClientContext["onNotificationOpen"]>
>[0];

describe("index.client.tsx entry wiring", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();
  });

  it("decodes wire compactSnapshot in listProviders, bounds slow refreshProviders with warning logs, and routes bot notifications", async () => {
    resetTeamCollabHostRegistry();
    resetSidebarPreferencesForTests();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const capturedNotifHandlers: NotificationOpenHandler[] = [];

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

    const mockClient = {
      rpc: vi.fn(async (contract: { name?: string }) => {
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
        if (contract.name?.startsWith("settings.")) {
          return { status: "missing" };
        }
        return {};
      }),
      openScreen: vi.fn(),
      openSettings: vi.fn(),
      openPanel: vi.fn(),
      onNotificationOpen: vi.fn((handler: NotificationOpenHandler) => {
        capturedNotifHandlers.push(handler);
        return () => {};
      }),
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
    } as unknown as PluginClientContext;

    const cleanup = contributeClient(mockClient);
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
      expect(capturedNotifHandlers).toHaveLength(1);
      const handleOpen = capturedNotifHandlers[0]!;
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

    const handles = new Map<
      string,
      { update: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }
    >();
    const addHeaderButton = vi.fn(
      (contribution: { id: string; workspaceId: string; button: unknown }) => {
        const handle = { update: vi.fn(), remove: vi.fn() };
        handles.set(`${contribution.id}:${contribution.workspaceId}`, handle);
        return handle;
      },
    );

    const mockClient = {
      addHeaderButton,
      rpc: vi.fn(async (contract: { name?: string }) => {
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
        if (contract.name?.startsWith("settings.")) {
          return { status: "missing" };
        }
        return {};
      }),
      openScreen: vi.fn(),
      openSettings: vi.fn(),
      openPanel: vi.fn(),
      paseo: {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [{ id: "ws_alpha", workspaceKind: "worktree" }],
            subscription: { subscribe: () => () => {}, close: async () => {} },
          })),
        },
      },
    } as unknown as PluginClientContext;

    const cleanup = contributeClient(mockClient);
    try {
      await vi.waitFor(() => {
        expect(handles.has("team-collab-owner:ws_alpha")).toBe(true);
      });
      // Default off: tasks header button must not be registered
      expect(handles.has(`${TASKS_HEADER_BUTTON_ID}:ws_alpha`)).toBe(false);

      // Flipping preference on registers icon-only button alongside owner button
      updateSidebarPreferences({ showTasksHeaderButton: true });
      const tasksHandle = handles.get(`${TASKS_HEADER_BUTTON_ID}:ws_alpha`);
      expect(tasksHandle).toBeDefined();
      const tasksCall = addHeaderButton.mock.calls.find((c) => c[0].id === TASKS_HEADER_BUTTON_ID);
      expect(tasksCall).toBeDefined();
      expect("label" in (tasksCall![0].button as Record<string, unknown>)).toBe(false);

      // Updating intervention / drift counts updates title in place without removing or re-adding
      const initialTasksCalls = addHeaderButton.mock.calls.filter(
        (c) => c[0].id === TASKS_HEADER_BUTTON_ID,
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
        addHeaderButton.mock.calls.filter((c) => c[0].id === TASKS_HEADER_BUTTON_ID).length,
      ).toBe(initialTasksCalls);
      expect(tasksHandle!.update).toHaveBeenCalledTimes(1);

      // Flipping preference off removes immediately while keeping owner button intact
      updateSidebarPreferences({ showTasksHeaderButton: false });
      expect(tasksHandle!.remove).toHaveBeenCalledTimes(1);
      expect(handles.get("team-collab-owner:ws_alpha")!.remove).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
    expect(handles.get("team-collab-owner:ws_alpha")!.remove).toHaveBeenCalledTimes(1);
  });
});
