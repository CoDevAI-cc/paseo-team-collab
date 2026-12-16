import React, { act } from "react";
import {
  Image,
  Platform,
  Pressable,
  ScrollView as RNScrollView,
  StyleSheet,
  Switch,
} from "react-native";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { findSvgIconProblem } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as previewHost from "../preview/host.js";

const toastMocks = {
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
};

type PreviewHostModule = typeof import("../preview/host.js");
const hostModuleBox = vi.hoisted(() => ({ current: null as PreviewHostModule | null }));
hostModuleBox.current = previewHost;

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
const hostsOverrideBox = vi.hoisted(() => ({
  current: null as ReadonlyArray<{ serverId: string; label: string }> | null,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(config: T) => config,
  getPaseoClient: (hostId?: string) => hostModuleBox.current?.getPaseoClient(hostId) ?? null,
  useComposer: () => composerMockBox.current,
  useComposers: () => (composerMockBox.current ? [composerMockBox.current] : []),
  useHosts: () => {
    const baseHosts = hostModuleBox.current?.useHosts() ?? [];
    return hostsOverrideBox.current ?? baseHosts;
  },
  useSettings: (definition: Parameters<PreviewHostModule["useSettings"]>[0]) =>
    hostModuleBox.current!.useSettings(definition),
  useTranslation: () => ({
    t: (key: string) => key,
    locale: "en",
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name, icon }: { name?: string; icon?: string | { svg?: string } }) =>
      ReactMod.createElement(RnMod.View, {
        accessibilityLabel: `icon:${typeof icon === "string" ? icon : (name ?? "svg")}`,
      }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    Modal: Object.assign(
      ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
        open ? ReactMod.createElement(RnMod.View, { testID: "modal" }, children) : null,
      {
        Content: ({ children }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, null, children),
      },
    ),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => toastMocks,
    AgentChat: ({ agentId }: { agentId: string }) =>
      ReactMod.createElement(RnMod.View, { testID: `agent-chat:${agentId}` }),
  };
});

import { AgentTextAssist } from "../client/agent-text-assist.js";
import { BOT_PRESET_SVGS, BotAvatar } from "../client/bot-avatars.js";
import { BotDock } from "../client/bot-dock.js";
import { BotEditorModal } from "../client/bot-editor-modal.js";
import { BotInspectorPanels } from "../client/bot-inspector-panels.js";
import { BotSkillsTriggersPanels } from "../client/bot-skills-triggers-panels.js";
import { BotWorkbenchScreen } from "../client/bot-workbench-screen.js";
import {
  notifyTeamBotsChanged,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import { resetSidebarPreferencesForTests, updateSidebarPreferences } from "../client/web.js";
import { messages } from "../client/messages.js";
import enMessages from "../client/locales/en.json";
import zhCNMessages from "../client/locales/zh-CN.json";
import {
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  type BotRuntimeSummary,
  type BotThreadSummary,
} from "../shared/contracts.js";

const ORIGINAL_PLATFORM_OS = Platform.OS;
const HAS_ORIGINAL_WINDOW = "window" in globalThis;
const ORIGINAL_WINDOW = (globalThis as { window?: unknown }).window;

const WEB_ONLY_STYLE_KEYS = new Set([
  "cursor",
  "outline",
  "outlineStyle",
  "outlineWidth",
  "outlineColor",
  "userSelect",
  "boxShadow",
  "whiteSpace",
  "wordBreak",
  "overflowX",
  "overflowY",
  "transition",
]);

function setPlatformOs(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, "OS", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: os,
  });
}

function parentHasStyleKey(parent: ReactTestInstance | null, key: string): boolean {
  if (!parent) return false;
  const raw = (parent.props as { style?: unknown } | undefined)?.style;
  if (!raw || typeof raw === "function") return false;
  const flat = StyleSheet.flatten(raw as never) as Record<string, unknown> | undefined;
  return Boolean(flat && key in flat && flat[key] !== undefined);
}

function getIgnoredRnwInternalKeys(node: ReactTestInstance): ReadonlySet<string> {
  const ignored = new Set<string>();
  const p1 = node.parent;
  const p2 = p1?.parent ?? null;
  const p3 = p2?.parent ?? null;
  if (
    (p1?.type === Pressable && !parentHasStyleKey(p1, "cursor")) ||
    (p2?.type === Pressable && !parentHasStyleKey(p2, "cursor"))
  ) {
    ignored.add("cursor");
  }
  const findAncestorByType = (targetType: unknown): ReactTestInstance | null => {
    if (p1?.type === targetType) return p1;
    if (p2?.type === targetType) return p2;
    if (p3?.type === targetType) return p3;
    return null;
  };
  const switchAncestor = findAncestorByType(Switch);
  if (switchAncestor) {
    if (!parentHasStyleKey(switchAncestor, "cursor")) ignored.add("cursor");
    if (!parentHasStyleKey(switchAncestor, "userSelect")) ignored.add("userSelect");
    if (!parentHasStyleKey(switchAncestor, "boxShadow")) ignored.add("boxShadow");
  }
  const imageAncestor = findAncestorByType(Image);
  if (imageAncestor && !parentHasStyleKey(imageAncestor, "boxShadow")) {
    ignored.add("boxShadow");
  }
  const scrollAncestor = findAncestorByType(RNScrollView);
  if (scrollAncestor) {
    if (!parentHasStyleKey(scrollAncestor, "overflowX")) ignored.add("overflowX");
    if (!parentHasStyleKey(scrollAncestor, "overflowY")) ignored.add("overflowY");
  }
  return ignored;
}

function collectNativeViolations(root: ReactTestInstance): string[] {
  const issues: string[] = [];
  const visit = (node: ReactTestInstance, pathLabel: string) => {
    const styleProp = node.props?.style;
    if (styleProp !== undefined) {
      const ignored = getIgnoredRnwInternalKeys(node);
      const flat = StyleSheet.flatten(styleProp) as Record<string, unknown> | undefined;
      if (flat && typeof flat === "object") {
        if ("zIndex" in flat && flat.zIndex !== undefined && typeof flat.zIndex !== "number") {
          issues.push(`${pathLabel}: invalid zIndex=${String(flat.zIndex)}`);
        }
        if (flat.position === "sticky" || flat.position === "fixed") {
          issues.push(`${pathLabel}: invalid position=${String(flat.position)}`);
        }
        for (const key of Object.keys(flat)) {
          if (WEB_ONLY_STYLE_KEYS.has(key) && !ignored.has(key) && flat[key] !== undefined) {
            issues.push(`${pathLabel}: web-only style ${key}`);
          }
        }
      }
    }
    for (let i = 0; i < node.children.length; i += 1) {
      const child = node.children[i];
      if (child && typeof child !== "string") {
        visit(child, `${pathLabel}>${String(child.type)}`);
      }
    }
  };
  visit(root, "root");
  return issues;
}

const TEST_THEME: PluginHostProps["theme"] = {
  isDark: true,
  colors: {
    surface0: "#111318",
    surface1: "#191c24",
    surface2: "#242934",
    border: "#2f3644",
    foreground: "#eef1f6",
    foregroundMuted: "#98a2b3",
    accent: "#5e6ad2",
    statusSuccess: "#3fb950",
    statusWarning: "#d29922",
    statusDanger: "#f85149",
  },
} as unknown as PluginHostProps["theme"];

const SAMPLE_BOT_SUMMARY: BotRuntimeSummary = {
  bot: {
    id: "conductor-1",
    name: "Release Conductor",
    shortName: "Conductor",
    templateId: "conductor",
    avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
    scope: "team",
    ownerMemberId: "jerry",
    teamSlug: "core",
    maintainerMemberIds: [],
    primaryAgentId: "ag_bot_1",
    memoryPolicy: {
      mode: "hybrid",
      externalMcpIds: ["mem0"],
      autoExtractMemory: false,
      coreMemoryMaxBytes: 8192,
    },
    mcpBindings: [{ templateId: "mem0", enabled: true }],
    enabledHostSkillIds: [],
    enabledBuiltinToolGroups: ["orchestration"],
    webhooks: [],
    schedules: [],
    eventSubscriptions: [],
    guardrails: {
      dailyBudgetUsd: 5,
      maxAutoRunsPerHour: 12,
      eventCooldownSec: 120,
      writePolicy: "confirm",
      allowedProjectKeys: [],
      pausedByGuardrail: false,
    },
    planGateEnabled: true,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  },
  hostId: "m4",
  avatarDataUri: null,
  status: "running",
  unreadCount: 2,
  activeThreadCount: 1,
  threads: [
    {
      threadId: "thr_1",
      botId: "conductor-1",
      agentId: "ag_bot_1",
      title: "Release Conductor · Team",
      isPrimary: true,
      createdByMemberId: "jerry",
      createdAt: "2026-12-15T00:00:00.000Z",
      lastActivityAt: "2026-12-15T00:00:00.000Z",
    },
  ],
  canEdit: true,
};

describe("Team Bots UI safety, SVG avatars, Dock & Workbench", () => {
  afterEach(() => {
    setPlatformOs(ORIGINAL_PLATFORM_OS);
    if (HAS_ORIGINAL_WINDOW) {
      (globalThis as { window?: unknown }).window = ORIGINAL_WINDOW;
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    resetTeamCollabHostRegistry();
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

    // 1. BotAvatar all 4 kinds
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(BotAvatar, {
            avatar: { kind: "preset", presetId: "conductor", color: "indigo" },
            status: "running",
            scope: "team",
            hostId: "m4",
            unreadCount: 2,
            theme: TEST_THEME,
          }),
          React.createElement(BotAvatar, {
            avatar: { kind: "emoji", emoji: "🚀", color: "orange" },
            theme: TEST_THEME,
          }),
          React.createElement(BotAvatar, {
            avatar: { kind: "lucide", iconName: "Bot", color: "teal" },
            theme: TEST_THEME,
          }),
          React.createElement(BotAvatar, {
            avatar: { kind: "image", hasImage: true, color: "violet" },
            avatarDataUri: "data:image/png;base64,AAAA",
            theme: TEST_THEME,
          }),
        ),
      );
    });
    expect(collectNativeViolations(renderer.root)).toEqual([]);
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

    // 4. BotEditorModal edit mode combines split provider/model, localizes memory MCP label, and clears model on update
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
        React.createElement(BotEditorModal, {
          open: true,
          onOpenChange: () => {},
          theme: TEST_THEME,
          actorMemberId: "jerry",
          defaultHostId: "m4",
          editingSummary,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const editModalText = collectText(renderer.root);
    expect(editModalText).toContain("Mem0 (bots.mcpRoleMemory)");
    expect(editModalText).not.toContain(" (Memory)");
    expect(editModalText).toContain("gemini-4-hydrogen");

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
    await act(async () => renderer.unmount());

    reg.dispose();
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

    const soulTabBtn = screenRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => collectText(n).includes("bots.tabSoul"));
    expect(soulTabBtn).toBeDefined();
    await act(async () => {
      soulTabBtn!.props.onPress();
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

    // 2. External notifyTeamBotsChanged triggers silent refresh WITHOUT unmounting AgentChat or showing Loading
    deferNextGetBot = true;
    await act(async () => {
      notifyTeamBotsChanged();
    });
    expect(getBotCount).toBe(2);
    expect(renderer.root.findAll((n) => n.props?.testID === "loading")).toEqual([]);
    expect(renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_1")).toHaveLength(1);

    await act(async () => {
      deferredGetBot?.({ found: true, summary: SAMPLE_BOT_SUMMARY });
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(readBrainCount).toBe(2);
    expect(renderer.root.findAll((n) => n.props?.testID === "agent-chat:ag_bot_1")).toHaveLength(1);

    await act(async () => renderer.unmount());
    reg.dispose();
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
    expect(triggersText).toContain("bots.writePolicyConfirm");
    expect(triggersText).toContain("bots.writePolicySafeAuto");
    expect(triggersText).toContain("bots.writePolicyAuto");
    expect(triggersText).toContain("bots.writePolicySyncHint");
    expect(triggersText).toContain("bots.scheduleThreadDedicated");
    await act(async () => skillsRenderer.unmount());

    // 5. BotWorkbenchScreen shows budget pill, paused-auto banner, rollover button, and locks double create-thread
    let wbRenderer!: TestRenderer.ReactTestRenderer;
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
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(collectNativeViolations(wbRenderer.root)).toEqual([]);
    const wbText = collectText(wbRenderer.root);
    expect(wbText).toContain("bots.budgetPillLabel");
    expect(wbText).toContain("bots.pausedAutoOnlyBanner");
    expect(wbText).toContain("bots.rolloverThreadAction");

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

    await act(async () => wbRenderer.unmount());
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
      { status: "needs_input" as const, unreadCount: 1, expectedText: "?" },
      { status: "waiting_permission" as const, unreadCount: 1, expectedText: "!" },
      { status: "error" as const, unreadCount: 0, expectedText: "!" },
      { status: "unread" as const, unreadCount: 12, expectedText: "9+" },
      { status: "running" as const, unreadCount: 0, expectedText: "" },
    ]) {
      await act(async () => {
        avatarRenderer = TestRenderer.create(
          React.createElement(BotAvatar, {
            avatar: SAMPLE_BOT_SUMMARY.bot.avatar,
            status: testCase.status,
            unreadCount: testCase.unreadCount,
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
      await act(async () => avatarRenderer.unmount());
    }

    // 3. BotDock expanded & collapsed status indicators + clicking urgent thread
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
    expect(expandedText).toContain("bots.statusNeedsInput");
    expect(expandedText).toContain("bots.statusDelegated");
    expect(expandedText).not.toContain("bots.statusIdle");

    const liaisonBtn = dockRenderer.root
      .findAll((n) => typeof n.props?.onPress === "function")
      .find((n) => n.props?.accessibilityLabel === "Smart Liaison")!;
    expect(liaisonBtn.props.accessibilityHint).toBe("bots.statusNeedsInput");
    await act(async () => {
      liaisonBtn.props.onPress();
    });
    expect(openedTargets[0]).toEqual(
      expect.objectContaining({
        hostId: "m4",
        botId: "liaison-1",
        threadId: "thr_urgent",
      }),
    );

    // Collapsed mode keeps status indicators (?, running dot) visible
    await act(async () => {
      updateSidebarPreferences({ botDockCollapsed: true });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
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

      // 4. BotEditorModal renders autoAttachToAgents 3-chip selector and saves selected mode
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
            editingSummary: SAMPLE_BOT_SUMMARY,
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
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
            editingSummary: unavailableEditing,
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
          React.createElement(BotEditorModal, {
            open: true,
            onOpenChange: () => {},
            theme: TEST_THEME,
            actorMemberId: "jerry",
            defaultHostId: "m4",
            editingSummary: legacyEditing,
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

      // 4. BotWorkbenchScreen header renders readable model badge (clickable only when canEdit) + BotDock caller smoke test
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
      const badgeBtn = findPressable(wbRenderer.root, "bots.workbenchModelBadgeLabel");
      expect(badgeBtn).toBeDefined();
      await act(async () => {
        badgeBtn!.props.onPress();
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
        expect(collectText(wbRenderer.root)).toContain("bots.workbenchModelBadgeLabel");
        expect(findPressable(wbRenderer.root, "bots.workbenchModelBadgeLabel")).toBeUndefined();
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
  });

  it("renders compact mobile Workbench in 2 rows without thread clipping, resolves host name, shows drift banner, and registers zh-Hans-CN locale aliases", async () => {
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
      // 1. Readable host display name resolved via useHosts(), not raw srv_... ID
      expect(renderedText).toContain("m4");
      expect(renderedText).not.toContain("srv_xZ0OKidiIshH");

      // 2. All 3 active threads render in dedicated Row 2 ScrollView without maxWidth: 280 clamping contentContainerStyle
      expect(renderedText).toContain("产品CTO");
      expect(renderedText).toContain("Delegate · 诊断网站 UI/UX 问题");
      expect(renderedText).toContain("Delegate · 清理 Gitea 分支");
      const threadScrollContent = wbRenderer!.root
        .findAll(
          (n) =>
            n.props?.horizontal === true &&
            Array.isArray(n.children) &&
            collectText(n).includes("Delegate · 诊断网站 UI/UX 问题"),
        )
        .map(
          (n) =>
            StyleSheet.flatten(n.props.contentContainerStyle as never) as Record<string, unknown>,
        )[0];
      expect(threadScrollContent?.maxWidth).toBeUndefined();

      // 3. Row 2 has pinned '+' (newThreadAction) and '⋯' (threadActionsMenu) with >= 32pt height
      const plusBtn = wbRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "bots.newThreadAction",
      )[0];
      const moreBtn = wbRenderer!.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === "bots.threadActionsMenu",
      )[0];
      expect(plusBtn).toBeDefined();
      expect(moreBtn).toBeDefined();
      expect(
        (StyleSheet.flatten(moreBtn!.props.style as never) as Record<string, unknown>)?.minHeight,
      ).toBeGreaterThanOrEqual(32);

      // 4. Drift banner detects live opencode/subq-savant-1.4-free vs bot default antigravity/gemini-4-neon
      // and stricter mode banner detects liveModeId="default" vs writePolicy="safe-auto"
      expect(renderedText).toContain("bots.threadModelDriftBanner");
      expect(renderedText).toContain("bots.threadModeDriftBanner");
      const applyDriftBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.threadModelDriftApply"));
      expect(applyDriftBtn).toBeDefined();

      const syncModeBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.threadModeDriftSync"));
      expect(syncModeBtn).toBeDefined();

      // Failed sync surfaces error toast and keeps drift banner visible instead of faking success
      rejectModeSyncOnce = true;
      toastMocks.error.mockClear();
      toastMocks.show.mockClear();
      await act(async () => {
        await syncModeBtn!.props.onPress();
      });
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(toastMocks.show).not.toHaveBeenCalledWith(
        "bots.toastThreadModeSynced",
        expect.anything(),
      );
      expect(collectText(wbRenderer!.root)).toContain("bots.threadModeDriftBanner");

      // Successful sync clears drift banner and shows success toast
      await act(async () => {
        await syncModeBtn!.props.onPress();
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
      expect(collectText(wbRenderer!.root)).not.toContain("bots.threadModeDriftBanner");

      // Switching to Delegate thread 2 with OpenCode ceiling (liveModeId="build", liveAvailableModeIds=["build","plan"])
      // does not false-trigger mode drift banner even under auto/safe-auto policy
      const openCodeCeilBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n) === "Delegate · 清理 Gitea 分支");
      expect(openCodeCeilBtn).toBeDefined();
      await act(async () => {
        openCodeCeilBtn!.props.onPress();
      });
      expect(collectText(wbRenderer!.root)).not.toContain("bots.threadModeDriftBanner");

      // Switching to Delegate thread whose live model matches bot default & liveModeId is more permissive (full-access) hides both banners
      const delegateBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n) === "Delegate · 诊断网站 UI/UX 问题");
      expect(delegateBtn).toBeDefined();
      await act(async () => {
        delegateBtn!.props.onPress();
      });
      expect(collectText(wbRenderer!.root)).not.toContain("bots.threadModelDriftBanner");
      expect(collectText(wbRenderer!.root)).not.toContain("bots.threadModeDriftBanner");

      // Switch back to main drifted thread and trigger 1-tap rollover
      const mainThreadBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n) === "产品CTO");
      await act(async () => {
        mainThreadBtn!.props.onPress();
      });
      const driftRolloverBtn = wbRenderer!.root
        .findAll((n) => typeof n.props?.onPress === "function")
        .find((n) => collectText(n).includes("bots.threadModelDriftApply"));
      await act(async () => {
        await driftRolloverBtn!.props.onPress();
      });
      expect(createThreadCalls[0]).toEqual(
        expect.objectContaining({
          botId: "cto-91cc85",
          rolloverFromThreadId: "thr_cto_main",
        }),
      );

      // 5. Thread Actions menu opens touch-safe actions and transitions to Rename modal cleanly
      await act(async () => {
        moreBtn!.props.onPress();
      });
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
});
