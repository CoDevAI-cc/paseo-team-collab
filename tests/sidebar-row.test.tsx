import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import { WorkspaceHandoffBriefSchema } from "../shared/contracts.js";
import { DEFAULT_SIDEBAR_CUSTOM_FIELDS } from "../shared/settings.js";
import {
  makeWorkspaceKey,
  type SidebarGroupBy,
  type SidebarSortBy,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function lookupLocaleMessage(key: string, params?: Record<string, string | number>): string {
  const parts = key.split(".");
  let cursor: unknown = enMessages;
  for (const part of parts) {
    if (cursor && typeof cursor === "object" && part in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  let text = typeof cursor === "string" ? cursor : key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{{${k}}}`, String(v));
    }
  }
  return text;
}

const toastMocks = {
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
};

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (config: unknown) => config,
  getPaseoClient: () => null,
  openExternalUrl: vi.fn(async () => {}),
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => lookupLocaleMessage(key, params),
    locale: "en",
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    copyText: vi.fn(async () => {}),
    Icon: ({ name }: { name: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name}` }),
    Modal: ({ visible, children }: { visible: boolean; children?: React.ReactNode }) =>
      visible ? ReactMod.createElement(RnMod.View, null, children) : null,
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => toastMocks,
  };
});

import {
  computeFloatingMenuPlacement,
  computeRowOverlayPlacement,
  createRowMenuPortalStore,
  SidebarWorkspaceRow,
} from "../client/sidebar-row.js";

const MOCK_THEME = {
  colors: {
    surface0: "#0f1115",
    surface1: "#161922",
    surface2: "#1f2430",
    surface3: "#2a3140",
    foreground: "#f2f4f8",
    foregroundMuted: "#9aa4b2",
    border: "#2e3545",
    accent: "#22c55e",
    accentForeground: "#ffffff",
    primary: "#3b82f6",
    primaryForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

const DESKTOP_LAYOUT: PluginHostProps["layout"] = {
  compact: false,
  platform: "web",
  width: 1440,
  height: 900,
} as PluginHostProps["layout"];

function makeRowItem(overrides: Partial<SidebarWorkspaceItem> = {}): SidebarWorkspaceItem {
  const workspaceId = overrides.workspaceId ?? "ws_1";
  const hostId = overrides.hostId ?? "m4";
  return {
    key: makeWorkspaceKey(hostId, workspaceId),
    hostId,
    workspaceId,
    hostName: "m4",
    teamCollabEnabledOnHost: true,
    title: "Demo Workspace",
    projectKind: "git",
    isWorktree: true,
    gitStateKnown: true,
    gitDirty: false,
    gitAhead: 0,
    gitBehind: 0,
    owner: {
      id: "jerry",
      name: "Jerry",
      email: "jerry@team.local",
      kind: "member",
      assignedAt: "2026-12-01T00:00:00.000Z",
    },
    agentStatus: "idle",
    runningAgentCount: 0,
    labels: ["WT"],
    createdAtMs: 1_700_000_000_000,
    lastActivityAtMs: 1_700_000_000_000,
    pinned: false,
    ...overrides,
  };
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((entry) => flattenStyle(entry)));
  }
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

function renderRow(
  item: SidebarWorkspaceItem,
  active = false,
  sortBy?: SidebarSortBy,
  extra?: {
    groupBy?: SidebarGroupBy;
    densityMode?: "compact" | "standard" | "custom";
  },
): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      React.createElement(SidebarWorkspaceRow, {
        item,
        groupBy: extra?.groupBy,
        densityMode: extra?.densityMode,
        sortBy,
        active,
        isMenuOpen: false,
        actingMemberId: "jerry",
        hostMembers: [],
        showHostBadge: false,
        titleLines: 1,
        dragEnabled: false,
        nowMs: 1_700_000_010_000,
        theme: MOCK_THEME,
        layout: DESKTOP_LAYOUT,
        onToggleMenu: () => {},
        onOpenWorkspace: () => {},
        onOpenSettings: () => {},
      }),
    );
  });
  return renderer;
}

function findStatusRails(root: ReactTestInstance): Array<{ backgroundColor: unknown }> {
  return root
    .findAll((node) => {
      const st = flattenStyle(node.props.style);
      return st.position === "absolute" && st.width === 3 && st.left === 0;
    })
    .map((node) => ({ backgroundColor: flattenStyle(node.props.style).backgroundColor }));
}

function findStatusDots(root: ReactTestInstance): Array<{ backgroundColor: unknown }> {
  return root
    .findAll((node) => {
      const st = flattenStyle(node.props.style);
      return st.width === 6 && st.height === 6 && st.borderRadius === 3;
    })
    .map((node) => ({ backgroundColor: flattenStyle(node.props.style).backgroundColor }));
}

function hasRunningSpinner(root: ReactTestInstance): boolean {
  return (
    root.findAll((node) => node.props.accessibilityLabel === enMessages.sidebarRow.urgencyRunning)
      .length > 0
  );
}

function collectTextContent(root: ReactTestInstance): string[] {
  return root
    .findAll((node) => typeof node.props.children === "string")
    .map((node) => String(node.props.children));
}

describe("SidebarWorkspaceRow status rail and leading indicator priorities", () => {
  const mounted: TestRenderer.ReactTestRenderer[] = [];

  afterEach(() => {
    while (mounted.length > 0) {
      const r = mounted.pop()!;
      act(() => {
        r.unmount();
      });
    }
  });

  it("renders no rail or dot for idle shared_main_checkout while keeping Shared dir badge and running green state visible", () => {
    const idleShared = makeRowItem({
      isWorktree: false,
      labels: ["Local"],
      guard: {
        workspaceId: "ws_1",
        isWorktree: false,
        isSharedMainCheckout: true,
        commitPushBlocked: true,
        blockReason: "shared_main_checkout",
      },
    });
    const idleTree = renderRow(idleShared);
    mounted.push(idleTree);
    expect(findStatusRails(idleTree.root)).toEqual([]);
    expect(findStatusDots(idleTree.root)).toEqual([]);
    expect(hasRunningSpinner(idleTree.root)).toBe(false);
    expect(collectTextContent(idleTree.root)).toContain(enMessages.sidebarRow.sharedDirBadge);

    const runningShared = makeRowItem({
      ...idleShared,
      agentStatus: "running",
      runningAgentCount: 1,
    });
    const runningTree = renderRow(runningShared);
    mounted.push(runningTree);
    expect(findStatusRails(runningTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.accent },
    ]);
    expect(findStatusDots(runningTree.root)).toEqual([]);
    expect(hasRunningSpinner(runningTree.root)).toBe(true);
    expect(collectTextContent(runningTree.root)).toContain(enMessages.sidebarRow.sharedDirBadge);
  });

  it("shows warning rail/dot only when unclaimed_workspace is idle, unselected, and without custom color", () => {
    const idleUnclaimed = makeRowItem({
      owner: null,
      guard: {
        workspaceId: "ws_1",
        isWorktree: true,
        isSharedMainCheckout: false,
        commitPushBlocked: true,
        blockReason: "unclaimed_workspace",
      },
    });
    const idleTree = renderRow(idleUnclaimed);
    mounted.push(idleTree);
    expect(findStatusRails(idleTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusWarning },
    ]);
    expect(findStatusDots(idleTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusWarning },
    ]);

    const activeUnclaimedTree = renderRow(idleUnclaimed, true);
    mounted.push(activeUnclaimedTree);
    expect(findStatusRails(activeUnclaimedTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.accent },
    ]);
    expect(findStatusDots(activeUnclaimedTree.root)).toEqual([]);

    const customColoredUnclaimedTree = renderRow(
      makeRowItem({ ...idleUnclaimed, color: "violet" }),
    );
    mounted.push(customColoredUnclaimedTree);
    const coloredRails = findStatusRails(customColoredUnclaimedTree.root);
    expect(coloredRails).toHaveLength(1);
    expect(coloredRails[0]!.backgroundColor).not.toBe(MOCK_THEME.colors.statusWarning);
    expect(findStatusDots(customColoredUnclaimedTree.root)).toEqual([]);

    const runningUnclaimed = makeRowItem({
      ...idleUnclaimed,
      agentStatus: "running",
      runningAgentCount: 1,
    });
    const runningTree = renderRow(runningUnclaimed);
    mounted.push(runningTree);
    expect(findStatusRails(runningTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.accent },
    ]);
    expect(findStatusDots(runningTree.root)).toEqual([]);
    expect(hasRunningSpinner(runningTree.root)).toBe(true);

    const errorUnclaimedTree = renderRow(makeRowItem({ ...idleUnclaimed, agentStatus: "error" }));
    mounted.push(errorUnclaimedTree);
    expect(findStatusRails(errorUnclaimedTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusDanger },
    ]);
    expect(findStatusDots(errorUnclaimedTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusDanger },
    ]);
  });

  it("keeps danger rail and leading danger dot aligned for changes_requested or openActionRequiredCount independently", () => {
    const changesRequestedOnly = makeRowItem({
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        delegatedRunningCount: 0,
        totalActionableCount: 1,
        topUrgencyBadge: null,
        cacheWarmth: null,
        budgetStatus: null,
        handoff: WorkspaceHandoffBriefSchema.parse({
          workspaceId: "ws_1",
          handoffId: "h_1",
          status: "changes_requested",
          openAnnotationCount: 0,
          openActionRequiredCount: 0,
        }),
      },
    });
    const changesTree = renderRow(changesRequestedOnly);
    mounted.push(changesTree);
    expect(findStatusRails(changesTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusDanger },
    ]);
    expect(findStatusDots(changesTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusDanger },
    ]);

    const actionRequiredOnly = makeRowItem({
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        delegatedRunningCount: 0,
        totalActionableCount: 1,
        topUrgencyBadge: null,
        cacheWarmth: null,
        budgetStatus: null,
        handoff: WorkspaceHandoffBriefSchema.parse({
          workspaceId: "ws_1",
          handoffId: "h_2",
          status: "handed_off",
          openAnnotationCount: 0,
          openActionRequiredCount: 1,
        }),
      },
    });
    const actionTree = renderRow(actionRequiredOnly);
    mounted.push(actionTree);
    expect(findStatusRails(actionTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusDanger },
    ]);
    expect(findStatusDots(actionTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusDanger },
    ]);
  });

  it("shows sky leading dot for idle unread rows without adding a rail, while running takes precedence", () => {
    const unreadIdle = makeRowItem({
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 1,
        delegatedRunningCount: 0,
        totalActionableCount: 1,
        topUrgencyBadge: { kind: "unread", tone: "accent", count: 1 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
    });
    const unreadTree = renderRow(unreadIdle);
    mounted.push(unreadTree);
    expect(findStatusRails(unreadTree.root)).toEqual([]);
    const dots = findStatusDots(unreadTree.root);
    expect(dots).toHaveLength(1);
    expect(typeof dots[0]?.backgroundColor).toBe("string");
    expect(dots[0]?.backgroundColor).not.toBe(MOCK_THEME.colors.statusWarning);
    expect(dots[0]?.backgroundColor).not.toBe(MOCK_THEME.colors.statusDanger);

    const unreadRunning = makeRowItem({
      ...unreadIdle,
      agentStatus: "running",
      runningAgentCount: 1,
    });
    const runningTree = renderRow(unreadRunning);
    mounted.push(runningTree);
    expect(findStatusDots(runningTree.root)).toEqual([]);
    expect(hasRunningSpinner(runningTree.root)).toBe(true);

    const questionWithoutBadge = makeRowItem({
      triage: {
        permissionCount: 0,
        questionCount: 1,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 1,
        delegatedRunningCount: 0,
        totalActionableCount: 2,
        topUrgencyBadge: null,
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
    });
    const questionTree = renderRow(questionWithoutBadge);
    mounted.push(questionTree);
    expect(findStatusRails(questionTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusWarning },
    ]);
    expect(findStatusDots(questionTree.root)).toEqual([
      { backgroundColor: MOCK_THEME.colors.statusWarning },
    ]);

    const runningFixChangesRequested = makeRowItem({
      agentStatus: "running",
      runningAgentCount: 1,
      handoffStatus: "changes_requested",
    });
    const fixTree = renderRow(runningFixChangesRequested);
    mounted.push(fixTree);
    expect(findStatusRails(fixTree.root)).toEqual([{ backgroundColor: MOCK_THEME.colors.accent }]);
    expect(findStatusDots(fixTree.root)).toEqual([]);
    expect(hasRunningSpinner(fixTree.root)).toBe(true);
  });

  it("organizes row menu into quick-action strip, customize submenu, compact copy chips, and reachable archive", () => {
    const item = makeRowItem({
      cwd: "/tmp/repo/wt",
      branch: "feat/menu-ui",
      owner: {
        kind: "member",
        id: "alice",
        name: "Alice",
        email: "alice@example.com",
        assignedAt: "2026-12-01T00:00:00Z",
      },
      changeRequest: {
        number: 1,
        title: "Test PR",
        url: "https://example.com/pr/1",
        state: "open",
        forgeKind: "github",
        checksStatus: "none",
        reviewDecision: "pending",
        hasConflict: false,
        isAuthoritative: true,
      },
    });

    let tree!: TestRenderer.ReactTestRenderer;
    act(() => {
      tree = TestRenderer.create(
        <SidebarWorkspaceRow
          item={item}
          active={true}
          isMenuOpen={true}
          actingMemberId="alice"
          hostMembers={[{ id: "alice", name: "Alice", email: "alice@example.com", enabled: true }]}
          showHostBadge={false}
          titleLines={2}
          dragEnabled={false}
          theme={MOCK_THEME}
          layout={DESKTOP_LAYOUT}
          onToggleMenu={() => {}}
          onOpenWorkspace={() => {}}
          onOpenHandoff={() => {}}
          onOpenSettings={() => {}}
        />,
      );
    });
    mounted.push(tree);

    const menuItems = tree.root.findAll(
      (n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem",
    );
    const labels = menuItems.map(
      (n) => (n.props as { accessibilityLabel?: string }).accessibilityLabel,
    );

    // Quick strip + core actions + compact copy + archive are in main menu
    expect(labels).toContain(enMessages.sidebarRow.menuPin);
    expect(labels).toContain(enMessages.sidebarRow.detailsAction);
    expect(labels).toContain(enMessages.sidebarRow.menuAppearance);
    expect(labels).toContain(enMessages.sidebarRow.menuOpenPr);
    expect(labels).toContain(enMessages.sidebarRow.menuOpenHandoff);
    expect(labels).toContain(enMessages.sidebarRow.menuAssignMember);
    expect(labels).toContain(enMessages.sidebarRow.menuCustomize);
    expect(labels).toContain(enMessages.sidebarRow.menuCopyPath);
    expect(labels).toContain(enMessages.sidebarRow.menuCopyBranch);
    expect(labels).toContain(enMessages.sidebarRow.menuArchive);

    // Secondary customize/release items are moved out of main menu
    expect(labels).not.toContain(enMessages.sidebarRow.menuRename);
    expect(labels).not.toContain(enMessages.sidebarRow.menuRuleRename);
    expect(labels).not.toContain(enMessages.sidebarRow.menuReleaseOwner);

    // Clicking "Customize & edit" opens the customize submenu
    const customizeBtn = menuItems.find(
      (n) =>
        (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
        enMessages.sidebarRow.menuCustomize,
    );
    expect(customizeBtn).toBeDefined();
    act(() => {
      (customizeBtn!.props as { onPress: () => void }).onPress();
    });

    const customizeLabels = tree.root
      .findAll((n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem")
      .map((n) => (n.props as { accessibilityLabel?: string }).accessibilityLabel);
    expect(customizeLabels).toContain(enMessages.sidebarRow.menuBackToActions);
    expect(customizeLabels).toContain(enMessages.sidebarRow.menuRename);
    expect(customizeLabels).toContain(enMessages.sidebarRow.menuRuleRename);
    expect(customizeLabels).toContain(enMessages.sidebarRow.menuAddNote);
    expect(customizeLabels).toContain(enMessages.sidebarRow.menuSound);

    // Back to main, then into "Assign to member" to verify "Release owner" is present
    const backBtn = tree.root
      .findAll((n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem")
      .find(
        (n) =>
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          enMessages.sidebarRow.menuBackToActions,
      );
    act(() => {
      (backBtn!.props as { onPress: () => void }).onPress();
    });

    const assignBtn = tree.root
      .findAll((n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem")
      .find(
        (n) =>
          (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          enMessages.sidebarRow.menuAssignMember,
      );
    act(() => {
      (assignBtn!.props as { onPress: () => void }).onPress();
    });

    const assignLabels = tree.root
      .findAll((n) => (n.props as { accessibilityRole?: string }).accessibilityRole === "menuitem")
      .map((n) => (n.props as { accessibilityLabel?: string }).accessibilityLabel);
    expect(assignLabels).toContain(enMessages.sidebarRow.menuReleaseOwner);
  });

  it("computes floating menu placement and clamps maxHeight to scroll container bounds", () => {
    // Row near the bottom of ScrollView (y=380 inside list bounds y=80..480)
    // spaceBelow = 480 - (380 + 32) - 18 = 50, spaceAbove = 380 - 80 - 18 = 282 -> flips upward
    const nearBottom = computeFloatingMenuPlacement(380, 80, 480);
    expect(nearBottom.openUpward).toBe(true);
    expect(nearBottom.maxHeight).toBe(282);

    // Row near the top of ScrollView (y=120 inside list bounds y=80..480)
    // spaceBelow = 480 - (120 + 32) - 18 = 310, spaceAbove = 120 - 80 - 18 = 22 -> opens downward
    const nearTop = computeFloatingMenuPlacement(120, 80, 480);
    expect(nearTop.openUpward).toBe(false);
    expect(nearTop.maxHeight).toBe(310);

    // Short ScrollView where spaceBelow < 280 and spaceBelow >= spaceAbove -> stays downward, clamped
    const tightBelow = computeFloatingMenuPlacement(200, 80, 440);
    expect(tightBelow.openUpward).toBe(false);
    expect(tightBelow.maxHeight).toBe(190);
  });

  it("displays lastInteractionAtMs relative time in recent sort mode and lastActivityAtMs in other modes", () => {
    const nowMs = 1_700_000_010_000;
    const item = makeRowItem({
      lastActivityAtMs: nowMs - 2 * 60_000, // 2m ago
      lastInteractionAtMs: nowMs - 3 * 3_600_000, // 3h ago
    });

    const recentTree = renderRow(item, false, "recent");
    mounted.push(recentTree);
    expect(collectTextContent(recentTree.root)).toContain("3h");
    expect(collectTextContent(recentTree.root)).not.toContain("2m");

    const nameTree = renderRow(item, false, "name");
    mounted.push(nameTree);
    expect(collectTextContent(nameTree.root)).toContain("2m");
    expect(collectTextContent(nameTree.root)).not.toContain("3h");
  });

  it("renders D3 dispatched-bot badges based on groupBy and densityMode", () => {
    const singleBotItem = makeRowItem({
      botAttribution: {
        primaryBotId: "release-conductor",
        primaryBot: {
          botId: "release-conductor",
          name: "Release Conductor",
          shortName: "Conductor",
          color: "indigo",
          isInitial: true,
          hasActiveAgent: true,
          hasActiveTask: true,
          activeAtMs: 1_700_000_005_000,
          firstSeenAtMs: 1_700_000_000_000,
          lastActivityAtMs: 1_700_000_005_000,
          isDeleted: false,
        },
        otherBots: [],
        allBots: [
          {
            botId: "release-conductor",
            name: "Release Conductor",
            shortName: "Conductor",
            color: "indigo",
            isInitial: true,
            hasActiveAgent: true,
            hasActiveTask: true,
            activeAtMs: 1_700_000_005_000,
            firstSeenAtMs: 1_700_000_000_000,
            lastActivityAtMs: 1_700_000_005_000,
            isDeleted: false,
          },
        ],
        isSystemBotFallback: false,
      },
    });
    const multiBotItem = makeRowItem({
      workspaceId: "ws_multi",
      botAttribution: {
        ...singleBotItem.botAttribution!,
        otherBots: [
          {
            botId: "qa-triage",
            name: "QA Triage",
            shortName: "QA",
            color: "emerald",
            isInitial: false,
            hasActiveAgent: false,
            hasActiveTask: false,
            activeAtMs: 0,
            firstSeenAtMs: 1_700_000_001_000,
            lastActivityAtMs: 1_700_000_002_000,
            isDeleted: false,
          },
        ],
        allBots: [
          singleBotItem.botAttribution!.primaryBot!,
          {
            botId: "qa-triage",
            name: "QA Triage",
            shortName: "QA",
            color: "emerald",
            isInitial: false,
            hasActiveAgent: false,
            hasActiveTask: false,
            activeAtMs: 0,
            firstSeenAtMs: 1_700_000_001_000,
            lastActivityAtMs: 1_700_000_002_000,
            isDeleted: false,
          },
        ],
      },
    });

    // groupBy="bot": hide primary name; omit badge when single bot; show +1 when multi-bot
    const botGroupSingle = renderRow(singleBotItem, false, "recent", {
      groupBy: "bot",
      densityMode: "standard",
    });
    mounted.push(botGroupSingle);
    expect(collectTextContent(botGroupSingle.root)).not.toContain("Conductor");
    expect(collectTextContent(botGroupSingle.root)).not.toContain("+1");

    const botGroupMulti = renderRow(multiBotItem, false, "recent", {
      groupBy: "bot",
      densityMode: "standard",
    });
    mounted.push(botGroupMulti);
    expect(collectTextContent(botGroupMulti.root)).not.toContain("Conductor");
    expect(collectTextContent(botGroupMulti.root)).toContain("+1");

    // groupBy="owner": show shortName (+N if multi-bot) in standard, hide in compact
    const ownerGroupStandard = renderRow(multiBotItem, false, "recent", {
      groupBy: "owner",
      densityMode: "standard",
    });
    mounted.push(ownerGroupStandard);
    expect(collectTextContent(ownerGroupStandard.root)).toContain("Conductor +1");

    const ownerGroupCompact = renderRow(multiBotItem, false, "recent", {
      groupBy: "owner",
      densityMode: "compact",
    });
    mounted.push(ownerGroupCompact);
    expect(collectTextContent(ownerGroupCompact.root)).not.toContain("Conductor");
  });

  it("computes root-relative row overlay placement and publishes/clears via RowMenuPortalStore", () => {
    const downward = computeRowOverlayPlacement({
      rowRect: { x: 8, y: 120, width: 264, height: 48 },
      rootRect: { x: 0, y: 0, width: 280, height: 500 },
      topChromeHeight: 72,
    });
    expect(downward.top).toBe(152);
    expect(downward.bottom).toBeNull();
    expect(downward.right).toBe(16);
    expect(downward.maxHeight).toBe(330);

    const upward = computeRowOverlayPlacement({
      rowRect: { x: 8, y: 420, width: 264, height: 48 },
      rootRect: { x: 0, y: 0, width: 280, height: 500 },
      topChromeHeight: 72,
    });
    expect(upward.top).toBeNull();
    expect(upward.bottom).toBe(84);
    expect(upward.right).toBe(16);

    const portal = createRowMenuPortalStore();
    expect(portal.getSnapshot()).toBeNull();
    portal.publish({ menuKey: "sec:1", node: "menu-node" });
    expect(portal.getSnapshot()?.menuKey).toBe("sec:1");
    portal.clear("sec:other");
    expect(portal.getSnapshot()?.menuKey).toBe("sec:1");
    portal.clear("sec:1");
    expect(portal.getSnapshot()).toBeNull();
  });

  it("ignores stale delayed measureInWindow callbacks after menu close or row unmount, and avoids clear+publish double-emit", () => {
    const item = makeRowItem({ title: "Row Alpha" });
    const portal = createRowMenuPortalStore();
    const events: string[] = [];
    const trackedPortal = {
      subscribe: portal.subscribe.bind(portal),
      getSnapshot: portal.getSnapshot.bind(portal),
      publish(entry: { menuKey: string; node: React.ReactNode }) {
        events.push(`publish:${entry.menuKey}`);
        portal.publish(entry);
      },
      clear(menuKey: string) {
        events.push(`clear:${menuKey}`);
        portal.clear(menuKey);
      },
    };

    let rowNode: {
      measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void;
    } | null = null;
    let pendingRowCb: ((x: number, y: number, w: number, h: number) => void) | null = null;
    const rootContainerRef = {
      current: {
        measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) => {
          cb(0, 0, 280, 500);
        },
      },
    };
    const onToggleMenu = vi.fn();

    const activeRowRef = (node: unknown) => {
      if (node) {
        rowNode = node as typeof rowNode;
      }
    };

    const makeProps = (isMenuOpen: boolean, rowItem = item) => ({
      item: rowItem,
      active: false,
      isMenuOpen,
      actingMemberId: "jerry",
      hostMembers: [],
      showHostBadge: false,
      titleLines: 1 as const,
      dragEnabled: false,
      theme: MOCK_THEME,
      layout: DESKTOP_LAYOUT,
      activeRowRef,
      rootContainerRef,
      topChromeHeight: 72,
      rowMenuPortal: trackedPortal,
      menuKey: "sec:row",
      onToggleMenu,
      onOpenWorkspace: () => {},
      onOpenSettings: () => {},
    });

    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(React.createElement(SidebarWorkspaceRow, makeProps(false)), {
        createNodeMock: () => ({
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
      });
    });
    mounted.push(renderer);

    // 1. Hover row so kebab button appears, inject delayed measureInWindow, press kebab, then close before callback fires
    const rowEnvelope = renderer.root.find(
      (n) => typeof (n.props as { onPointerEnter?: unknown }).onPointerEnter === "function",
    );
    act(() => {
      (rowEnvelope.props as { onPointerEnter: () => void }).onPointerEnter();
    });
    rowNode!.measureInWindow = (cb) => {
      pendingRowCb = cb;
    };
    const kebabBtn = renderer.root.find(
      (n) =>
        (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
        enMessages.sidebarRow.moreActions,
    );
    act(() => {
      (kebabBtn.props as { onPress: () => void }).onPress();
    });
    expect(pendingRowCb).not.toBeNull();
    // Simulate parent opening then immediately closing (e.g. scroll/backdrop dismiss) before async measure returns
    act(() => {
      renderer.update(React.createElement(SidebarWorkspaceRow, makeProps(true)));
    });
    act(() => {
      renderer.update(React.createElement(SidebarWorkspaceRow, makeProps(false)));
    });
    events.length = 0;

    // Late callback arrives with bottom-edge coords that would flip upward: must be ignored
    act(() => {
      pendingRowCb!(8, 420, 264, 48);
    });
    expect(portal.getSnapshot()).toBeNull();
    expect(events).toEqual([]);

    // 2. Portal effect split: opening & updating item while open must NOT emit clear before publish
    act(() => {
      renderer.update(React.createElement(SidebarWorkspaceRow, makeProps(true)));
    });
    expect(events.some((e) => e === "publish:sec:row")).toBe(true);
    expect(events.some((e) => e.startsWith("clear:"))).toBe(false);
    events.length = 0;
    act(() => {
      renderer.update(
        React.createElement(
          SidebarWorkspaceRow,
          makeProps(true, makeRowItem({ title: "Row Beta" })),
        ),
      );
    });
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.every((e) => e === "publish:sec:row")).toBe(true);
    expect(events.some((e) => e.startsWith("clear:"))).toBe(false);

    // 3. Delayed callback arriving after unmount must be ignored cleanly
    pendingRowCb = null;
    rowNode!.measureInWindow = (cb) => {
      pendingRowCb = cb;
    };
    act(() => {
      renderer.update(React.createElement(SidebarWorkspaceRow, makeProps(false)));
    });
    const kebabClosed = renderer.root.findAll(
      (n) =>
        typeof n.type !== "string" &&
        (n.props as { accessibilityLabel?: string }).accessibilityLabel ===
          enMessages.sidebarRow.moreActions,
    )[0]!;
    act(() => {
      (kebabClosed.props as { onPress: () => void }).onPress();
    });
    expect(pendingRowCb).not.toBeNull();
    act(() => {
      renderer.unmount();
    });
    events.length = 0;
    act(() => {
      pendingRowCb!(8, 420, 264, 48);
    });
    expect(events).toEqual([]);
  });

  it("caps visible business labels at 2 with inline +N overflow even when labelLimit is all or 3", () => {
    const item = makeRowItem({
      labels: ["fe", "urgent", "release:v2", "billing"],
    });
    for (const labelLimit of ["all", "3"] as const) {
      let renderer!: TestRenderer.ReactTestRenderer;
      act(() => {
        renderer = TestRenderer.create(
          React.createElement(SidebarWorkspaceRow, {
            item,
            densityMode: "custom",
            customFields: DEFAULT_SIDEBAR_CUSTOM_FIELDS,
            labelLimit,
            active: false,
            isMenuOpen: false,
            actingMemberId: "jerry",
            hostMembers: [],
            showHostBadge: false,
            titleLines: 1,
            dragEnabled: false,
            nowMs: 1_700_000_010_000,
            theme: MOCK_THEME,
            layout: DESKTOP_LAYOUT,
            onToggleMenu: () => {},
            onOpenWorkspace: () => {},
            onOpenSettings: () => {},
          } as Parameters<typeof SidebarWorkspaceRow>[0]),
        );
      });
      const inlineGroups = renderer.root.findAll(
        (n) =>
          n.props?.testID === "sidebar-row-labels-inline" &&
          n.parent?.props?.testID !== "sidebar-row-labels-inline",
      );
      expect(inlineGroups).toHaveLength(1);
      expect(flattenStyle(inlineGroups[0]!.props.style).flexWrap).toBe("nowrap");
      const overflowNodes = inlineGroups[0]!.findAll(
        (n) =>
          n.props?.testID === "sidebar-row-labels-overflow" &&
          n.parent?.props?.testID !== "sidebar-row-labels-overflow",
      );
      expect(overflowNodes).toHaveLength(1);
      const collectText = (node: ReactTestInstance): string =>
        node.children.map((c) => (typeof c === "string" ? c : collectText(c))).join("");
      const inlineText = collectText(inlineGroups[0]!);
      expect(inlineText).toContain("fe");
      expect(inlineText).toContain("urgent");
      expect(inlineText).not.toContain("release:v2");
      expect(inlineText).not.toContain("billing");
      expect(collectText(overflowNodes[0]!)).toBe("+2");
      act(() => renderer.unmount());
    }
  });
});
