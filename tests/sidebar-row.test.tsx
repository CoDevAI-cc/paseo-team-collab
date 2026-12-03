import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import { WorkspaceHandoffBriefSchema } from "../shared/contracts.js";
import { makeWorkspaceKey, type SidebarWorkspaceItem } from "../shared/sidebar-model.js";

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

import { SidebarWorkspaceRow } from "../client/sidebar-row.js";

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

function renderRow(item: SidebarWorkspaceItem, active = false): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      React.createElement(SidebarWorkspaceRow, {
        item,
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
});
