import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { StyleSheet, Text } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import zhMessages from "../client/locales/zh-CN.json";
import type { BotRuntimeSummary } from "../shared/contracts.js";
import { makeWorkspaceKey, type SidebarWorkspaceItem } from "../shared/sidebar-model.js";
import { collectNativeViolations, collectTextContent } from "./helpers/rnw-test-utils.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeLocale: "en" | "zh-CN" = "en";

function lookupMsg(key: string, params?: Record<string, string | number>): string {
  const dict = activeLocale === "zh-CN" ? zhMessages : enMessages;
  const parts = key.split(".");
  let cursor: unknown = dict;
  for (const part of parts) {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  let out = typeof cursor === "string" ? cursor : key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{{${k}}}`, String(v));
    }
  }
  return out;
}

const stableT = (key: string, params?: Record<string, string | number>) => lookupMsg(key, params);
const stableToast = { show: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() };
const stableHosts: Array<{ serverId: string; status: string; label: string }> = [
  { serverId: "m4", status: "online", label: "m4" },
];
const stableComposer = {
  context: "agent" as const,
  agent: { id: "ag_1", metadata: {} as Record<string, unknown> },
  setMetadata: vi.fn(async () => {}),
  insertText: vi.fn(),
  focus: vi.fn(async () => {}),
};
const stableComposers = [stableComposer];
const mockRosterFn = vi.fn(async () => ({
  members: [
    {
      id: "alice",
      name: "Alice Chen",
      email: "alice@acme.local",
      enabled: true,
      gitProvider: "gitea" as const,
      credentials: {
        hasToken: true,
        tokenPreview: "••••1234",
        hasSshKey: true,
        sshKeyPathPreview: "~/.ssh/id_alice",
        platformCredentials: [
          {
            id: "cred_1",
            provider: "gitea" as const,
            serverUrl: "https://git.acme.local",
            username: "alice",
            hasToken: true,
            tokenPreview: "••••1234",
            hasSshKey: true,
            sshKeyPathPreview: "~/.ssh/id_alice",
          },
        ],
      },
    },
  ],
  policies: { blockUnclaimedGitCommitPush: true },
  discoveredAccounts: [],
}));
const mockSidebarSnapFn = vi.fn(async () => ({ handoffs: [] }));
const mockNoopRpc = vi.fn(async () => ({ ok: true }));
const stableWorkspaceSnap = {
  kind: "worktree",
  branch: "feat/touch-wave2",
  rawOwner: {
    id: "alice",
    name: "Alice Chen",
    email: "alice@acme.local",
    kind: "member",
    assignedAt: "2026-12-01T00:00:00.000Z",
  },
  rawPendingTeam: null,
  rawSound: { muted: true },
};
const mockPrLinkItems: SidebarWorkspaceItem[] = [
  {
    key: makeWorkspaceKey("m4", "ws_pr_1"),
    hostId: "m4",
    workspaceId: "ws_pr_1",
    hostName: "m4",
    teamCollabEnabledOnHost: true,
    title: "Checkout PR Workspace",
    projectKind: "git",
    projectName: "storefront",
    branch: "feat/checkout",
    isWorktree: true,
    gitStateKnown: true,
    gitDirty: false,
    gitAhead: 0,
    gitBehind: 0,
    owner: {
      id: "alice",
      name: "Alice Chen",
      email: "alice@acme.local",
      kind: "member",
      assignedAt: "2026-12-01T00:00:00.000Z",
    },
    agentStatus: "idle",
    runningAgentCount: 0,
    labels: ["fe"],
    changeRequest: {
      forgeKind: "gitea",
      number: 42,
      title: "Fix checkout button",
      state: "open",
      url: "https://git.acme.local/acme/storefront/pulls/42",
      hasConflict: false,
      checksStatus: "success",
      reviewDecision: "approved",
      isAuthoritative: true,
    },
    linkedIssues: [
      {
        kind: "issue",
        number: 108,
        label: "#108",
        url: "https://git.acme.local/acme/storefront/issues/108",
      },
    ],
    servicePorts: [
      {
        scriptName: "dev",
        port: 5173,
        status: "healthy",
        proxyUrl: "https://preview.acme.local:5173",
      },
    ],
    createdAtMs: 1_700_000_000_000,
    lastActivityAtMs: 1_700_000_000_000,
    pinned: false,
  },
];
const stableAggregatedState = {
  items: mockPrLinkItems,
  connectedHostCount: 1,
  labelColorsByHost: new Map(),
};

const stableSettingsState = [{ status: "missing" as const }, vi.fn()];

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (config: unknown) => config,
  getPaseoClient: () => null,
  openExternalUrl: vi.fn(async () => {}),
  useSettings: () => stableSettingsState,
  useHosts: () => stableHosts,
  useComposer: () => stableComposer,
  useComposers: () => stableComposers,
  useWorkspace: () => stableWorkspaceSnap,
  useRpc: (contract: { name?: string }) => {
    if (contract?.name?.includes("roster.status")) return mockRosterFn;
    if (contract?.name?.includes("sidebar.snapshot")) return mockSidebarSnapFn;
    return mockNoopRpc;
  },
  useTranslation: () => ({ t: stableT, locale: activeLocale }),
}));

vi.mock("../client/remote-workspaces.js", () => ({
  useAggregatedSidebarWorkspaces: () => stableAggregatedState,
  saveCrossHostWorkspaceSoundOverride: vi.fn(async () => {}),
  useWorkspaceSoundOverride: () => ({ muted: true }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  const Modal = ({
    open,
    visible,
    children,
  }: {
    open?: boolean;
    visible?: boolean;
    children?: React.ReactNode;
  }) => (open || visible ? ReactMod.createElement(RnMod.View, null, children) : null);
  Modal.Content = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement(RnMod.View, null, children);
  return {
    Icon: ({ name }: { name: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name}` }),
    Loading: () => ReactMod.createElement(RnMod.View, { testID: "loading" }),
    Modal,
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => stableToast,
  };
});

import { AgentBotComposerItem } from "../client/agent-bot-composer.js";
import { AgentBotsPanel } from "../client/agent-bots-panel.js";
import { BatchArchiveBar } from "../client/batch-archive-bar.js";
import { BotInboxSheet } from "../client/bot-inbox-sheet.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";
import {
  clearPendingOwnerPopoverIosNavTimerForTests,
  WorkspaceOwnerPopover,
} from "../client/owner-popover.js";
import { PrLinksScreen } from "../client/pr-links-screen.js";

const TEST_THEME = {
  colors: {
    surface0: "#0f1115",
    surface1: "#161922",
    surface2: "#1f2430",
    surface3: "#2a3140",
    foreground: "#f2f4f8",
    foregroundMuted: "#9aa4b2",
    border: "#2e3545",
    accent: "#22c55e",
    accentForeground: "#0f1115",
    primary: "#3b82f6",
    primaryForeground: "#0f1115",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

function findUnique(root: ReactTestInstance, testID: string): ReactTestInstance {
  const hits = root.findAll(
    (n) => n.props?.testID === testID && n.parent?.props?.testID !== testID,
  );
  if (hits.length !== 1) {
    throw new Error(`Expected 1 node with testID="${testID}", found ${hits.length}`);
  }
  return hits[0]!;
}

function resolveStyle(node: ReactTestInstance): Record<string, unknown> | undefined {
  const rawStyle = node.props?.style;
  const resolved = typeof rawStyle === "function" ? rawStyle({ pressed: false }) : rawStyle;
  return StyleSheet.flatten(resolved) as Record<string, unknown> | undefined;
}

function effectiveHitBox(node: ReactTestInstance): { width: number; height: number } {
  const st = resolveStyle(node) as
    | { width?: number; minWidth?: number; height?: number; minHeight?: number }
    | undefined;
  const hitSlop = node.props?.hitSlop;
  const top = typeof hitSlop === "number" ? hitSlop : (hitSlop?.top ?? 0);
  const bottom = typeof hitSlop === "number" ? hitSlop : (hitSlop?.bottom ?? 0);
  const left = typeof hitSlop === "number" ? hitSlop : (hitSlop?.left ?? 0);
  const right = typeof hitSlop === "number" ? hitSlop : (hitSlop?.right ?? 0);
  const baseW = Number(st?.width ?? st?.minWidth ?? 0);
  const baseH = Number(st?.height ?? st?.minHeight ?? 0);
  return { width: baseW + left + right, height: baseH + top + bottom };
}

function makeBotSummary(id: string, name: string): BotRuntimeSummary {
  return {
    bot: {
      id,
      name,
      shortName: id,
      description: `${name} helper`,
      scope: "team",
      avatar: { kind: "lucide", iconName: "Bot", color: "indigo" },
      defaultAttachmentRole: "collaborator",
      autoAttachToAgents: "off",
      visibility: "visible",
    },
    hostId: "m4",
    avatarDataUri: null,
    status: "idle",
    unreadCount: 0,
    activeThreadCount: 1,
    threads: [],
  } as unknown as BotRuntimeSummary;
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 15));
}

describe("Embedded touch targets & readability (Area 5b)", () => {
  beforeEach(() => {
    clearPendingOwnerPopoverIosNavTimerForTests();
    activeLocale = "en";
    resetTeamCollabHostRegistry();
    vi.clearAllMocks();
    stableComposer.agent.metadata = {};
  });

  afterEach(() => {
    clearPendingOwnerPopoverIosNavTimerForTests();
  });

  it("maps BotInboxSheet act.status through i18n, tucks reorder into overflow menu, and enforces 44x44 pin/menu targets", async () => {
    activeLocale = "zh-CN";
    const onMoveBot = vi.fn();
    const onOpenMenu = vi.fn();
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      listBots: async () => ({ hostId: "m4", bots: [] }),
      getBotInbox: async () => ({
        hostId: "m4",
        needsInput: [],
        pendingEvolution: [],
        activities: [
          {
            id: "act_1",
            botId: "ops-1",
            botName: "Ops Bot",
            kind: "delegation",
            status: "skipped_quiet_hours",
            summary: "Quiet hours deferral",
            at: "2026-12-20T10:00:00.000Z",
            threadId: "thr_1",
            triggerRunId: null,
          },
        ],
      }),
    });

    const opsSummary = makeBotSummary("ops-1", "Ops Bot");
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BotInboxSheet
          open
          onOpenChange={() => {}}
          theme={TEST_THEME}
          actorMemberId="alice"
          summaries={[opsSummary]}
          pinnedBotKeys={[]}
          botOrder={[]}
          activeBot={null}
          scopeFilter="all"
          onChangeScopeFilter={() => {}}
          alertSignature=""
          onOpenTarget={() => {}}
          onTogglePin={() => {}}
          onMoveBot={onMoveBot}
          onOpenMenu={onOpenMenu}
          onCreateBot={() => {}}
        />,
      );
      await flush();
    });

    const text = collectTextContent(tree.root).join(" ");
    expect(text).toContain(zhMessages.botGraph.triggerStatusSkippedQuietHours);
    expect(text).not.toContain("skipped_quiet_hours");

    const pinBtn = findUnique(tree.root, "bot-inbox-pin-ops-1");
    const menuBtn = findUnique(tree.root, "bot-inbox-menu-ops-1");
    expect(effectiveHitBox(pinBtn).width).toBeGreaterThanOrEqual(44);
    expect(effectiveHitBox(pinBtn).height).toBeGreaterThanOrEqual(44);
    expect(effectiveHitBox(menuBtn).width).toBeGreaterThanOrEqual(44);
    expect(effectiveHitBox(menuBtn).height).toBeGreaterThanOrEqual(44);

    // Reorder actions are hidden before opening overflow menu
    expect(tree.root.findAllByProps({ testID: "bot-inbox-overflow-ops-1" })).toHaveLength(0);
    await act(async () => {
      menuBtn.props.onPress();
    });
    const overflow = findUnique(tree.root, "bot-inbox-overflow-ops-1");
    const moveUp = overflow.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel ===
          zhMessages.bots.inboxMoveEarlierA11y.replace("{{name}}", "Ops Bot"),
    )[0]!;
    await act(async () => {
      moveUp.props.onPress();
    });
    expect(onMoveBot).toHaveBeenCalledWith(opsSummary, -1);

    await act(async () => {
      menuBtn.props.onPress();
    });
    const overflow2 = findUnique(tree.root, "bot-inbox-overflow-ops-1");
    const moveDown = overflow2.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel ===
          zhMessages.bots.inboxMoveLaterA11y.replace("{{name}}", "Ops Bot"),
    )[0]!;
    await act(async () => {
      moveDown.props.onPress();
    });
    expect(onMoveBot).toHaveBeenCalledWith(opsSummary, 1);

    await act(async () => tree.unmount());
    reg.dispose();
  });

  it("enforces 44px mobile search/clear targets and i18n accessibilityLabel in PrLinksScreen (EN & zh-CN)", async () => {
    for (const loc of ["en", "zh-CN"] as const) {
      activeLocale = loc;
      const expectedPrLabel = (
        loc === "zh-CN"
          ? zhMessages.prLinks.openExternalLabel
          : enMessages.prLinks.openExternalLabel
      ).replace("{{target}}", "#42");
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <PrLinksScreen
            theme={TEST_THEME}
            layout={{ compact: true, platform: "ios" }}
            host={{ id: "m4", label: "m4" }}
            params={{}}
          />,
        );
      });
      const shell = findUnique(tree.root, "pr-links-search-shell");
      expect(StyleSheet.flatten(shell.props.style)?.minHeight).toBe(44);

      const input = tree.root.findByType("MockTextInput" as never);
      await act(async () => {
        input.props.onChangeText("#42");
      });
      const clearBtn = findUnique(tree.root, "pr-links-clear-search");
      expect(effectiveHitBox(clearBtn).width).toBeGreaterThanOrEqual(44);
      expect(effectiveHitBox(clearBtn).height).toBeGreaterThanOrEqual(44);

      const prChip = tree.root.findAll((n) => n.props?.accessibilityLabel === expectedPrLabel);
      expect(prChip.length).toBeGreaterThanOrEqual(1);
      await act(async () => tree.unmount());
    }
  });

  it("renders 12px borderless tinted risk pills and tucked quick-select menu in BatchArchiveBar", async () => {
    const dirtyItem: SidebarWorkspaceItem = {
      ...mockPrLinkItems[0]!,
      key: makeWorkspaceKey("m4", "ws_dirty_1"),
      workspaceId: "ws_dirty_1",
      title: "Dirty Checkout",
      gitDirty: true,
    };
    const items = [dirtyItem];
    const itemsByKey = new Map([[dirtyItem.key, dirtyItem]]);
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <BatchArchiveBar
          items={items}
          itemsByKey={itemsByKey}
          selectedKeys={new Set([dirtyItem.key])}
          actingMemberId="alice"
          compactLayout
          mono="monospace"
          theme={TEST_THEME}
          onChangeSelectedKeys={() => {}}
          onExitBatchMode={() => {}}
        />,
      );
    });

    // Quick-select options are tucked behind the trigger
    expect(tree.root.findAllByProps({ testID: "batch-archive-quick-select-menu" })).toHaveLength(0);
    const trigger = findUnique(tree.root, "batch-archive-quick-select-trigger");
    expect(effectiveHitBox(trigger).height).toBeGreaterThanOrEqual(44);
    await act(async () => {
      trigger.props.onPress();
    });
    const menu = findUnique(tree.root, "batch-archive-quick-select-menu");
    expect(collectTextContent(menu).join(" ")).toContain(
      enMessages.batchArchive.selectSafeMergedAction,
    );

    // Open archive confirmation to verify risk pill styling
    const archiveBtn = tree.root.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel ===
          enMessages.batchArchive.archiveCountAction.replace("{{count}}", "1"),
    )[0]!;
    await act(async () => {
      archiveBtn.props.onPress();
    });
    const pill = findUnique(tree.root, `batch-archive-risk-pill-${dirtyItem.key}-dirty_worktree`);
    const pillStyle = StyleSheet.flatten(pill.props.style);
    expect(pillStyle?.borderWidth).toBe(0);
    expect(String(pillStyle?.backgroundColor ?? "")).toMatch(/^rgba\(/);
    const pillText = pill.findByType(Text);
    expect(StyleSheet.flatten(pillText.props.style)?.fontSize).toBe(12);
    await act(async () => tree.unmount());
  });

  it("consolidates owner credentials into one summary line and enforces 44px mobile sound controls", async () => {
    let tree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        <WorkspaceOwnerPopover
          context="workspace"
          workspaceId="ws_pr_1"
          theme={TEST_THEME}
          layout={{ compact: true, platform: "ios" }}
          host={{ id: "m4", label: "m4" }}
          close={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenUsage={vi.fn()}
        />,
      );
      await flush();
    });

    const summary = findUnique(tree.root, "owner-credentials-summary");
    const summaryText = collectTextContent(summary).join("");
    expect(summaryText).toContain(" · ");

    const unmuteBtn = tree.root.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel === enMessages.popover.soundUnmuteAction,
    )[0]!;
    const resetBtn = tree.root.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel === enMessages.popover.soundResetAction,
    )[0]!;
    expect(resolveStyle(unmuteBtn)?.minHeight).toBe(44);
    expect(resolveStyle(unmuteBtn)?.minWidth).toBe(44);
    expect(resolveStyle(resetBtn)?.minHeight).toBe(44);
    expect(resolveStyle(resetBtn)?.minWidth).toBe(44);

    const packSelect = findUnique(tree.root, "owner-sound-pack-select-minimal");
    const packPreview = findUnique(tree.root, "owner-sound-pack-preview-minimal");
    expect(resolveStyle(packSelect)?.minHeight).toBe(44);
    expect(resolveStyle(packSelect)?.minWidth).toBe(44);
    expect(resolveStyle(packPreview)?.minHeight).toBe(44);
    expect(resolveStyle(packPreview)?.minWidth).toBe(44);

    await act(async () => tree.unmount());
  });

  it("collapses compact AgentBotComposerItem and AgentBotsPanel actions into 1 primary + More menu with 44px touch targets", async () => {
    const opsSummary = makeBotSummary("ops-1", "Ops Bot");
    const reg = registerTeamCollabHost({
      hostId: "m4",
      assignWorkspace: vi.fn(),
      fetchSnapshot: vi.fn(),
      openUsageScreen: vi.fn(),
      openSettingsScreen: vi.fn(),
      listBots: async () => ({ hostId: "m4", bots: [opsSummary] }),
      getAgentBots: async () => ({
        hostId: "m4",
        agentId: "ag_1",
        ownerClaimed: true,
        attachedBotIds: ["ops-1"],
        attachedBotRoles: { "ops-1": "collaborator" },
        attachedBots: [opsSummary],
        availableBots: [opsSummary],
        delegations: [],
        pendingReload: false,
      }),
      setAgentBots: async () => ({
        ok: true,
        hostId: "m4",
        agentId: "ag_1",
        attachedBotIds: ["ops-1"],
        attachedBotRoles: { "ops-1": "collaborator" },
        attachedBots: [opsSummary],
        reloadStatus: "reloaded",
      }),
    });

    // 1. AgentBotComposerItem compact
    let composerTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      composerTree = TestRenderer.create(
        <AgentBotComposerItem
          theme={TEST_THEME}
          host={{ id: "m4", label: "m4" }}
          layout={{ compact: true, platform: "ios" }}
        />,
      );
    });
    expect(collectNativeViolations(composerTree.root)).toEqual([]);
    const triggerBtn = composerTree.root.findAll(
      (n) =>
        typeof n.props?.onPress === "function" &&
        n.props?.accessibilityLabel === enMessages.bots.composerBtnA11y,
    )[0]!;
    expect(effectiveHitBox(triggerBtn).height).toBeGreaterThanOrEqual(44);

    await act(async () => {
      triggerBtn.props.onPress();
      await flush();
    });
    expect(
      composerTree.root.findAllByProps({ testID: "composer-bot-menu-items-ops-1" }),
    ).toHaveLength(0);
    const composerMore = findUnique(composerTree.root, "composer-bot-menu-ops-1");
    expect(effectiveHitBox(composerMore).width).toBeGreaterThanOrEqual(44);
    expect(effectiveHitBox(composerMore).height).toBeGreaterThanOrEqual(44);
    await act(async () => {
      composerMore.props.onPress();
    });
    expect(findUnique(composerTree.root, "composer-bot-menu-items-ops-1")).toBeDefined();
    await act(async () => composerTree.unmount());

    // 2. AgentBotsPanel compact
    let panelTree!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      panelTree = TestRenderer.create(
        <AgentBotsPanel
          theme={TEST_THEME}
          host={{ id: "m4", label: "m4" }}
          layout={{ compact: true, platform: "ios" }}
          params={{ agentId: "ag_1" }}
          context="agent"
          agentId="ag_1"
          workspaceId="ws_1"
          revision={1}
          tab={{ setModified: vi.fn(), state: undefined, setState: vi.fn() }}
        />,
      );
      await flush();
    });
    expect(collectNativeViolations(panelTree.root)).toEqual([]);
    expect(panelTree.root.findAllByProps({ testID: "agent-bot-menu-ops-1" })).toHaveLength(0);
    const panelMore = findUnique(panelTree.root, "agent-bot-more-ops-1");
    expect(effectiveHitBox(panelMore).width).toBeGreaterThanOrEqual(44);
    expect(effectiveHitBox(panelMore).height).toBeGreaterThanOrEqual(44);
    await act(async () => {
      panelMore.props.onPress();
    });
    expect(findUnique(panelTree.root, "agent-bot-menu-ops-1")).toBeDefined();
    await act(async () => panelTree.unmount());

    reg.dispose();
  });

  it("keeps WorkspaceOwnerPopover iOS navigation timer alive across unmount and deduplicates rapid taps", async () => {
    vi.useFakeTimers();
    const closeSpy = vi.fn();
    const openUsageSpy = vi.fn();
    const openSettingsSpy = vi.fn();

    try {
      // 1. Deferred callback survives immediate host unmount after close()
      let tree!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        tree = TestRenderer.create(
          <WorkspaceOwnerPopover
            context="workspace"
            workspaceId="ws_pr_1"
            theme={TEST_THEME}
            layout={{ compact: true, platform: "ios" }}
            host={{ id: "m4", label: "m4" }}
            close={closeSpy}
            onOpenSettings={openSettingsSpy}
            onOpenUsage={openUsageSpy}
          />,
        );
        await Promise.resolve();
      });

      const usageBtn = tree.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === enMessages.popover.openUsageAction,
      )[0]!;
      act(() => {
        usageBtn.props.onPress();
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);
      act(() => {
        tree.unmount();
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(openUsageSpy).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(openUsageSpy).toHaveBeenCalledTimes(1);

      openUsageSpy.mockClear();

      // 2. Second tap within 250ms cancels the first and runs only the latest callback
      await act(async () => {
        tree = TestRenderer.create(
          <WorkspaceOwnerPopover
            context="workspace"
            workspaceId="ws_pr_1"
            theme={TEST_THEME}
            layout={{ compact: true, platform: "ios" }}
            host={{ id: "m4", label: "m4" }}
            close={closeSpy}
            onOpenSettings={openSettingsSpy}
            onOpenUsage={openUsageSpy}
          />,
        );
        await Promise.resolve();
      });
      const usageBtn2 = tree.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === enMessages.popover.openUsageAction,
      )[0]!;
      act(() => {
        usageBtn2.props.onPress();
      });
      act(() => {
        tree.unmount();
      });
      act(() => {
        vi.advanceTimersByTime(100);
      });

      await act(async () => {
        tree = TestRenderer.create(
          <WorkspaceOwnerPopover
            context="workspace"
            workspaceId="ws_pr_1"
            theme={TEST_THEME}
            layout={{ compact: true, platform: "ios" }}
            host={{ id: "m4", label: "m4" }}
            close={closeSpy}
            onOpenSettings={openSettingsSpy}
            onOpenUsage={openUsageSpy}
          />,
        );
        await Promise.resolve();
      });
      const settingsBtn = tree.root.findAll(
        (n) =>
          typeof n.props?.onPress === "function" &&
          n.props?.accessibilityLabel === enMessages.popover.openSettingsAction,
      )[0]!;
      act(() => {
        settingsBtn.props.onPress();
      });
      act(() => {
        tree.unmount();
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(openUsageSpy).not.toHaveBeenCalled();
      expect(openSettingsSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearPendingOwnerPopoverIosNavTimerForTests();
      vi.useRealTimers();
    }
  });
});
