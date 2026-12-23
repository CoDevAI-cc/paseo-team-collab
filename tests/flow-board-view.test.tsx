import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostNavigationActions, PluginHostProps } from "@getpaseo/plugin/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import enMessages from "../client/locales/en.json";
import {
  buildFlowBoardColumns,
  buildWorkspaceAgentRoleTrack,
  type FlowBoardAgentInput,
} from "../shared/flow-board-model.js";
import { makeWorkspaceKey, type SidebarWorkspaceItem } from "../shared/sidebar-model.js";
import type { TeamMemberProfile } from "../shared/contracts.js";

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
  useRpc: () => vi.fn(async () => ({})),
  useSettings: undefined,
  useTranslation: () => ({
    t: (key: string, params?: Record<string, string | number>) => lookupLocaleMessage(key, params),
    locale: "en",
  }),
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const RnMod = await import("react-native");
  return {
    Icon: ({ name }: { name: string }) =>
      ReactMod.createElement(RnMod.View, { accessibilityLabel: `icon:${name}` }),
    Modal: Object.assign(
      ({
        open,
        visible,
        title,
        children,
      }: {
        open?: boolean;
        visible?: boolean;
        title?: string;
        children?: React.ReactNode;
      }) =>
        (open ?? visible)
          ? ReactMod.createElement(
              RnMod.View,
              { testID: "mock-modal", accessibilityLabel: title },
              children,
            )
          : null,
      {
        Content: ({ children, ...rest }: { children?: React.ReactNode }) =>
          ReactMod.createElement(RnMod.View, rest, children),
      },
    ),
    ScrollView: ({ children, ...rest }: { children?: React.ReactNode }) =>
      ReactMod.createElement(RnMod.View, rest, children),
    TextInput: (props: Record<string, unknown>) => ReactMod.createElement("MockTextInput", props),
    useToast: () => toastMocks,
  };
});

import { StyleSheet } from "react-native";
import {
  buildFlowBoardCardsFromSidebarData,
  canFlowBoardCardQuickReturn,
  FlowBoardView,
  resolveCardReturnTarget,
  type FlowBoardCardViewItem,
} from "../client/flow-board-view.js";
import { registerTeamCollabHost, resetTeamCollabHostRegistry } from "../client/host-registry.js";

const MOCK_THEME = {
  colors: {
    surface0: "#0f1115",
    surface1: "#161922",
    surface2: "#1f2430",
    surface3: "#2a3140",
    foreground: "#f2f4f8",
    foregroundMuted: "#9aa4b2",
    border: "#2e3545",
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

const MOBILE_LAYOUT: PluginHostProps["layout"] = {
  compact: true,
  platform: "ios",
  width: 390,
  height: 844,
} as PluginHostProps["layout"];

const ROSTER: TeamMemberProfile[] = [
  { id: "alice", name: "Alice", email: "alice@team.local", enabled: true, teams: ["fe"] },
  { id: "bob", name: "Bob", email: "bob@team.local", enabled: true, teams: ["qa"] },
  { id: "carol", name: "Carol", email: "carol@team.local", enabled: true, teams: ["be"] },
];

function makeSampleCards(): FlowBoardCardViewItem[] {
  const harnessTrack = buildWorkspaceAgentRoleTrack([
    {
      agentId: "ag_arch",
      status: "idle",
      lastActivityAt: "2026-11-29T08:00:00.000Z",
      agentHarnessRole: "architect",
      agentHarnessPhase: "plan",
      agentHarnessTier: "lead",
    },
    {
      agentId: "ag_be",
      status: "running",
      lastActivityAt: "2026-11-29T08:15:00.000Z",
      agentHarnessRole: "backend",
      agentHarnessPhase: "implement",
      agentHarnessTier: "worker",
    },
    {
      agentId: "ag_be_sub_1",
      parentAgentId: "ag_be",
      status: "running",
      lastActivityAt: "2026-11-29T08:15:30.000Z",
    },
    {
      agentId: "ag_be_sub_2",
      parentAgentId: "ag_be",
      status: "running",
      lastActivityAt: "2026-11-29T08:15:40.000Z",
    },
  ]);

  const basicTrack = buildWorkspaceAgentRoleTrack([
    {
      agentId: "ag_plain",
      status: "idle",
      lastActivityAt: "2026-11-29T08:10:00.000Z",
    },
  ]);

  return [
    {
      key: makeWorkspaceKey("srv_a", "ws_qa"),
      hostId: "srv_a",
      hostName: "Mac Studio",
      workspaceId: "ws_qa",
      title: "Payment Verification",
      projectName: "paseo",
      branch: "feat/payment-qa",
      stage: "in_review",
      owner: null,
      pendingTeam: {
        teamId: "qa",
        handoffId: "ho_1",
        status: "handed_off",
        fromOwnerId: "alice",
        fromOwnerName: "Alice",
        fromTeamId: "fe",
        assignedAt: "2026-11-29T08:12:00.000Z",
      },
      handoffStatus: "handed_off",
      openAnnotationCount: 2,
      openActionRequiredCount: 0,
      fromTeamId: "fe",
      lastActivityAtMs: 1_732_867_920_000,
      roleTrack: harnessTrack,
      primaryAgentId: "ag_be",
      previousOwnerId: "alice",
      previousOwnerName: "Alice",
    },
    {
      key: makeWorkspaceKey("srv_b", "ws_be"),
      hostId: "srv_b",
      hostName: "Linux GPU",
      workspaceId: "ws_be",
      title: "Token Ledger Optimization",
      projectName: "paseo",
      branch: "perf/ledger",
      stage: "active",
      owner: {
        id: "carol",
        name: "Carol",
        email: "carol@team.local",
        kind: "member",
        assignedAt: "2026-11-29T07:00:00.000Z",
      },
      pendingTeam: null,
      handoffStatus: "claimed",
      openAnnotationCount: 0,
      openActionRequiredCount: 0,
      fromTeamId: null,
      lastActivityAtMs: 1_732_867_800_000,
      roleTrack: basicTrack,
      primaryAgentId: "ag_plain",
    },
    {
      key: makeWorkspaceKey("srv_a", "ws_rework"),
      hostId: "srv_a",
      hostName: "Mac Studio",
      workspaceId: "ws_rework",
      title: "OAuth Callback Fix",
      projectName: "paseo",
      branch: "fix/oauth",
      stage: "changes_requested",
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@team.local",
        kind: "member",
        assignedAt: "2026-11-29T08:20:00.000Z",
      },
      pendingTeam: null,
      handoffStatus: "changes_requested",
      openAnnotationCount: 1,
      openActionRequiredCount: 1,
      fromTeamId: "qa",
      lastActivityAtMs: 1_732_868_100_000,
      roleTrack: basicTrack,
      primaryAgentId: "ag_plain",
      previousOwnerId: "bob",
      previousOwnerName: "Bob",
    },
  ];
}

function collectText(node: ReactTestInstance): string {
  const pieces: string[] = [];
  const visit = (cur: ReactTestInstance | string) => {
    if (typeof cur === "string") {
      pieces.push(cur);
      return;
    }
    for (const child of cur.children) {
      visit(child);
    }
  };
  visit(node);
  return pieces.join(" ");
}

function findPressableByText(root: ReactTestInstance, substring: string): ReactTestInstance {
  const candidates = root.findAll(
    (inst) =>
      typeof inst.props?.onPress === "function" &&
      (collectText(inst).includes(substring) ||
        String(inst.props?.accessibilityLabel ?? "").includes(substring)),
  );
  if (candidates.length === 0) {
    throw new Error(`No Pressable found containing "${substring}"`);
  }
  return candidates[0];
}

describe("flow-board-view aggregation and FlowBoardView interactions", () => {
  const origConsoleError = console.error;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;

  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      const first = typeof args[0] === "string" ? args[0] : "";
      if (first.includes("react-test-renderer is deprecated")) {
        return;
      }
      origConsoleError(...args);
    });
  });

  afterEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    errorSpy.mockRestore();
  });

  it("builds FlowBoardCard items from sidebar items & raw agent snapshots and resolves return targets", () => {
    const item: SidebarWorkspaceItem = {
      key: makeWorkspaceKey("srv_a", "ws_1"),
      hostId: "srv_a",
      hostName: "Mac Studio",
      workspaceId: "ws_1",
      teamCollabEnabledOnHost: true,
      title: "API Refactor",
      projectName: "paseo",
      branch: "feat/api",
      isWorktree: true,
      owner: null,
      pendingTeam: {
        teamId: "qa",
        handoffId: "ho_10",
        status: "handed_off",
        fromOwnerId: "alice",
        fromOwnerName: "Alice",
        fromTeamId: "be",
        assignedAt: "2026-11-29T08:00:00.000Z",
      },
      handoffStatus: "handed_off",
      openAnnotationCount: 1,
      openActionRequiredCount: 0,
      agentStatus: "running",
      runningAgentCount: 1,
      labels: [],
      createdAtMs: 1000,
      lastActivityAtMs: 2000,
      pinned: false,
    };

    const rawAgents = new Map<string, readonly FlowBoardAgentInput[]>([
      [
        item.key,
        [
          {
            agentId: "ag_arch_closed",
            status: "closed",
            createdAt: "2026-11-29T07:00:00.000Z",
            lastActivityAt: "2026-11-29T07:30:00.000Z",
            metadata: {
              agentHarness: {
                role: "architect",
                phase: "plan",
                currentTier: "lead",
              },
            },
          },
          {
            agentId: "ag_1",
            status: "running",
            createdAt: "2026-11-29T07:35:00.000Z",
            lastActivityAt: "2026-11-29T08:00:00.000Z",
            metadata: {
              agentHarness: {
                role: "backend",
                phase: "implement",
                currentTier: "worker",
              },
            },
          },
          {
            agentId: "ag_1_sub",
            parentAgentId: "ag_1",
            status: "running",
          },
        ],
      ],
    ]);

    const cards = buildFlowBoardCardsFromSidebarData({
      items: [item],
      rawAgentsByWorkspaceKey: rawAgents,
    });
    expect(cards).toHaveLength(1);
    expect(cards[0].stage).toBe("pool");
    expect(cards[0].roleTrack?.hasHarnessMetadata).toBe(true);
    expect(cards[0].roleTrack?.nodes.map((n) => n.role)).toEqual(["architect", "backend"]);
    expect(cards[0].roleTrack?.nodes[0].status).toBe("done");
    expect(cards[0].roleTrack?.nodes[1].status).toBe("running");
    expect(cards[0].roleTrack?.activeSubagentCount).toBe(1);
    // Primary agent prefers live running main session over closed historical architect
    expect(cards[0].primaryAgentId).toBe("ag_1");
    expect(resolveCardReturnTarget(cards[0])).toEqual({
      targetKind: "member",
      targetMemberId: "alice",
      targetTeamId: null,
      displayLabel: "Alice (@alice)",
    });
  });

  it("switches between stage and team columns, renders harness vs basic tracks, and triggers in-place actions on desktop", async () => {
    const claimed: string[] = [];
    const openedHandoffs: Array<{ hostId: string; workspaceId: string }> = [];
    const returned: Array<{ workspaceId: string; note: string | null }> = [];
    const openedAgents: string[] = [];

    const navigation: PluginHostNavigationActions = {
      openAgent: vi.fn((agentId: string) => {
        openedAgents.push(agentId);
      }),
      openWorkspace: vi.fn(),
      openScreen: vi.fn(),
    } as unknown as PluginHostNavigationActions;

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(FlowBoardView, {
          actingMemberId: "bob",
          actingMemberTeams: ["qa"],
          showHostBadge: true,
          navigation,
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          cardsOverride: makeSampleCards(),
          rosterMembersOverride: ROSTER,
          onClaimCard: async (card) => {
            claimed.push(card.workspaceId);
          },
          onOpenHandoff: (hostId, workspaceId) => {
            openedHandoffs.push({ hostId, workspaceId });
          },
          onReturnCard: async (card, note) => {
            returned.push({ workspaceId: card.workspaceId, note });
          },
        }),
      );
    });

    const stageText = collectText(renderer.root);
    // Stage column headers
    expect(stageText).toContain("Pending pool");
    expect(stageText).toContain("Active");
    expect(stageText).toContain("In review");
    expect(stageText).toContain("Changes requested");
    expect(stageText).toContain("PR ready");
    // Harness role track + active subagents on ws_qa
    expect(stageText).toContain("architect");
    expect(stageText).toContain("backend");
    expect(stageText).toContain("+2 sub");
    // Graceful basic status fallback on ws_be (no harness metadata)
    expect(stageText).toContain("Idle · 1 session(s)");

    // In-place actions: Claim, Handoff panel, Quick return, Open Agent
    await act(async () => {
      await findPressableByText(renderer.root, "Claim").props.onPress();
    });
    expect(claimed).toEqual(["ws_qa"]);

    await act(async () => {
      findPressableByText(renderer.root, "Annotate / Hand off").props.onPress();
    });
    expect(openedHandoffs).toEqual([{ hostId: "srv_b", workspaceId: "ws_be" }]);

    // Open Agent is tucked inside the compact overflow menu (1 primary + 1 secondary slot rule)
    const wsQaOverflow = renderer.root.find(
      (inst) => inst.props?.testID === "flow-card-overflow-ws_qa",
    );
    await act(async () => {
      wsQaOverflow.props.onPress();
    });
    await act(async () => {
      renderer.root
        .find((inst) => inst.props?.testID === "flow-card-overflow-item-ws_qa-open_agent")
        .props.onPress();
    });
    expect(openedAgents.length).toBeGreaterThan(0);

    // Quick Return on ws_qa (where Claim + Handoff occupy 1+1) is also inside overflow menu
    await act(async () => {
      wsQaOverflow.props.onPress();
    });
    await act(async () => {
      renderer.root
        .find((inst) => inst.props?.testID === "flow-card-overflow-item-ws_qa-return")
        .props.onPress();
    });
    const noteInputs = renderer.root.findAll((node) => String(node.type) === "MockTextInput");
    expect(noteInputs.length).toBeGreaterThan(0);
    await act(async () => {
      noteInputs[0].props.onChangeText("Missing edge-case assertion");
    });
    await act(async () => {
      await findPressableByText(renderer.root, "Confirm return").props.onPress();
    });
    expect(returned).toEqual([{ workspaceId: "ws_qa", note: "Missing edge-case assertion" }]);

    // Switch column mode to "By team"
    await act(async () => {
      findPressableByText(renderer.root, "By team").props.onPress();
    });
    const teamText = collectText(renderer.root);
    expect(teamText).toContain("@team:qa");
    expect(teamText).toContain("@team:be");
    expect(teamText).toContain("@team:fe");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("renders mobile compact column pills with counts and switches single-column cards without cross-column drag", async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(FlowBoardView, {
          actingMemberId: "bob",
          actingMemberTeams: ["qa"],
          showHostBadge: false,
          theme: MOCK_THEME,
          layout: MOBILE_LAYOUT,
          cardsOverride: makeSampleCards(),
          rosterMembersOverride: ROSTER,
        }),
      );
    });

    // Initial compact selection picks first non-empty column ("active" -> Token Ledger Optimization)
    const initialText = collectText(renderer.root);
    expect(initialText).toContain("Token Ledger Optimization");
    expect(initialText).not.toContain("Payment Verification");

    // Tap "In review" compact pill -> switches active single column to Payment Verification
    await act(async () => {
      findPressableByText(renderer.root, "In review").props.onPress();
    });

    const afterSwitchText = collectText(renderer.root);
    expect(afterSwitchText).toContain("Payment Verification");
    expect(afterSwitchText).not.toContain("Token Ledger Optimization");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("handles quick return conflict without clearing draft or faking success, and passes expectedHandoffId: null when claiming without pendingTeam", async () => {
    resetTeamCollabHostRegistry();
    const claimExpectedIds: Array<string | null | undefined> = [];
    const onRefresh = vi.fn();

    const reg = registerTeamCollabHost({
      hostId: "srv_a",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: async () => ({
        hostId: "srv_a",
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
      claimHandoff: async (input) => {
        claimExpectedIds.push(input.expectedHandoffId);
        return {
          workspaceId: input.workspaceId,
          claimed: true,
          event: null,
          owner: {
            id: input.memberId,
            name: "Bob",
            email: "bob@team.local",
            kind: "member",
            assignedAt: "2026-11-29T09:00:00.000Z",
          },
          pendingTeam: null,
          brief: null,
          gitConfigured: true,
          isWorktree: true,
          mirrorSynced: true,
          mirrorPath: ".paseo/HANDOFF.md",
          conflict: null,
        };
      },
      createHandoff: async (input) => ({
        workspaceId: input.workspaceId,
        ok: false,
        event: null,
        owner: null,
        pendingTeam: null,
        brief: null,
        gitConfigured: true,
        isWorktree: true,
        mirrorSynced: false,
        mirrorPath: null,
        blockedByRunningAgents: [],
        conflict: {
          reason: "handoff_changed",
          currentHandoffId: "ho_newer",
          currentOwner: null,
          currentPendingTeam: null,
          message: "RAW_ENGLISH_CONFLICT",
        },
      }),
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    const cards = makeSampleCards();
    // Unclaimed card with historical handoffId but pendingTeam === null
    const historyUnclaimedCard: FlowBoardCardViewItem = {
      ...cards[0],
      key: makeWorkspaceKey("srv_a", "ws_hist_unclaimed"),
      workspaceId: "ws_hist_unclaimed",
      title: "Historical Unclaimed",
      stage: "pool",
      owner: null,
      pendingTeam: null,
      handoffId: "ho_historical_99",
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(FlowBoardView, {
            actingMemberId: "bob",
            actingMemberTeams: ["qa"],
            showHostBadge: false,
            theme: MOCK_THEME,
            layout: DESKTOP_LAYOUT,
            cardsOverride: [historyUnclaimedCard, cards[0]],
            rosterMembersOverride: ROSTER,
            onRefresh,
          }),
        );
      });

      // 1. Claiming historyUnclaimedCard (pendingTeam === null) sends expectedHandoffId: null
      const claimButtons = renderer.root.findAll(
        (inst) => typeof inst.props?.onPress === "function" && collectText(inst).trim() === "Claim",
      );
      expect(claimButtons.length).toBeGreaterThanOrEqual(1);
      await act(async () => {
        await claimButtons[0].props.onPress();
      });
      expect(claimExpectedIds).toEqual([null]);

      // 2. Quick return on cards[0] (via overflow since Claim + Handoff take 1+1) hits conflict -> shows localized warning, retains draft, refreshes
      await act(async () => {
        renderer.root
          .find((inst) => inst.props?.testID === "flow-card-overflow-ws_qa")
          .props.onPress();
      });
      await act(async () => {
        renderer.root
          .find((inst) => inst.props?.testID === "flow-card-overflow-item-ws_qa-return")
          .props.onPress();
      });
      const noteInputs = renderer.root.findAll((node) => String(node.type) === "MockTextInput");
      await act(async () => {
        noteInputs[0].props.onChangeText("Keep this draft on conflict");
      });
      toastMocks.show.mockClear();
      onRefresh.mockClear();

      await act(async () => {
        await findPressableByText(renderer.root, "Confirm return").props.onPress();
      });

      expect(toastMocks.show).toHaveBeenCalledWith(
        expect.stringContaining("updated by another member"),
        expect.objectContaining({ variant: "warning" }),
      );
      expect(toastMocks.show).not.toHaveBeenCalledWith(
        expect.stringContaining("RAW_ENGLISH_CONFLICT"),
        expect.anything(),
      );
      expect(onRefresh).toHaveBeenCalledTimes(1);
      // Draft remains open with user's text preserved
      const inputsAfter = renderer.root.findAll((node) => String(node.type) === "MockTextInput");
      expect(inputsAfter.length).toBe(1);
      expect(inputsAfter[0].props.value).toBe("Keep this draft on conflict");

      await act(async () => {
        renderer.unmount();
      });
    } finally {
      reg.dispose();
      resetTeamCollabHostRegistry();
    }
  });

  it("propagates lineageId/migratedTo, shows Moved badge, disables Claim/Return, and opens target host workspace", async () => {
    const cards = buildFlowBoardCardsFromSidebarData({
      items: [
        {
          key: makeWorkspaceKey("srv_local", "ws_migrated"),
          workspaceId: "ws_migrated",
          projectId: "proj_app",
          projectName: "paseo",
          hostId: "srv_local",
          hostName: "Local Mac",
          teamCollabEnabledOnHost: true,
          title: "Migrated Workspace",
          branch: "feat/cross-handoff",
          isWorktree: true,
          owner: null,
          pendingTeam: {
            handoffId: "ho_migrated",
            teamId: "qa",
            status: "handed_off",
            assignedAt: "2026-11-30T04:00:00.000Z",
            fromOwnerId: "alice",
            fromOwnerName: "Alice",
            fromTeamId: "backend",
          },
          agentStatus: "idle",
          runningAgentCount: 0,
          labels: [],
          createdAtMs: 1_700_000_000_000,
          lastActivityAtMs: 1_700_000_000_000,
          pinned: false,
          lineageId: "lin_cross_1",
          migratedTo: {
            targetHostId: "srv_nuc",
            targetHostLabel: "Linux NUC",
            targetWorkspaceId: "ws_target_99",
            targetBranch: "feat/cross-handoff",
            targetCommitSha: "deadbeef1234",
            lineageId: "lin_cross_1",
            transferId: "xfer_1",
            migratedAt: "2026-11-30T04:00:00.000Z",
          },
        },
      ],
      rawAgentsByWorkspaceKey: new Map(),
      triageItems: null,
    });

    expect(cards).toHaveLength(1);
    expect(cards[0].lineageId).toBe("lin_cross_1");
    expect(cards[0].migratedTo?.targetHostLabel).toBe("Linux NUC");

    const openWorkspace = vi.fn();
    const navigation: PluginHostNavigationActions = {
      openAgent: () => {},
      openWorkspace,
    };

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(FlowBoardView, {
          actingMemberId: "bob",
          actingMemberTeams: ["qa"],
          showHostBadge: true,
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          cardsOverride: cards,
          rosterMembersOverride: ROSTER,
          navigation,
        }),
      );
    });

    const text = collectText(renderer.root);
    expect(text).toContain("Moved to Linux NUC");
    expect(text).toContain("Open on Linux NUC");

    const claimButtons = renderer.root.findAll(
      (inst) => typeof inst.props?.onPress === "function" && collectText(inst).trim() === "Claim",
    );
    const returnButtons = renderer.root.findAll(
      (inst) => typeof inst.props?.onPress === "function" && collectText(inst).trim() === "Return",
    );
    expect(claimButtons).toHaveLength(0);
    expect(returnButtons).toHaveLength(0);

    const openTargetBtn = findPressableByText(renderer.root, "Open on Linux NUC");
    await act(async () => {
      await openTargetBtn.props.onPress();
    });
    expect(openWorkspace).toHaveBeenCalledWith({
      workspaceId: "ws_target_99",
      serverId: "srv_nuc",
      focusHost: true,
    });

    await act(async () => {
      renderer.unmount();
    });
  });

  it("does not show Unclaimed badge or route migrated-out workspaces without pendingTeam into team:unclaimed", async () => {
    const migratedNoPendingCards = buildFlowBoardCardsFromSidebarData({
      items: [
        {
          key: makeWorkspaceKey("srv_local", "ws_migrated_no_pending"),
          workspaceId: "ws_migrated_no_pending",
          projectId: "proj_app",
          projectName: "paseo",
          hostId: "srv_local",
          hostName: "Local Mac",
          teamCollabEnabledOnHost: true,
          title: "Migrated Source Only",
          branch: "feat/migrated-source",
          isWorktree: true,
          owner: null,
          pendingTeam: null,
          agentStatus: "idle",
          runningAgentCount: 0,
          labels: [],
          createdAtMs: 1_700_000_000_000,
          lastActivityAtMs: 1_700_000_000_000,
          pinned: false,
          lineageId: "lin_migrated_2",
          migratedTo: {
            targetHostId: "srv_nuc",
            targetHostLabel: "Linux NUC",
            targetWorkspaceId: "ws_target_100",
            targetBranch: "feat/migrated-source",
            targetCommitSha: "deadbeef5678",
            lineageId: "lin_migrated_2",
            transferId: "xfer_2",
            migratedAt: "2026-11-30T04:00:00.000Z",
          },
        },
      ],
      rawAgentsByWorkspaceKey: new Map(),
      triageItems: null,
    });

    const teamColumns = buildFlowBoardColumns(migratedNoPendingCards, "team", ROSTER);
    expect(teamColumns.some((col) => col.id === "team:unclaimed")).toBe(false);

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(FlowBoardView, {
          actingMemberId: "bob",
          actingMemberTeams: ["qa"],
          showHostBadge: true,
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          cardsOverride: migratedNoPendingCards,
          rosterMembersOverride: ROSTER,
        }),
      );
    });

    const text = collectText(renderer.root);
    expect(text).toContain("Moved to Linux NUC");
    expect(text).not.toContain("Unclaimed");

    await act(async () => {
      renderer.unmount();
    });
  });

  it("uses elastic desktop columns, 6px inline status dots without left rail, and hides quick return on pool/merged/pr_ready", async () => {
    const cards = makeSampleCards();
    const target = resolveCardReturnTarget(cards[0]!);
    expect(canFlowBoardCardQuickReturn({ ...cards[0]!, stage: "in_review" }, target)).toBe(true);
    expect(canFlowBoardCardQuickReturn({ ...cards[0]!, stage: "changes_requested" }, target)).toBe(
      true,
    );
    expect(
      canFlowBoardCardQuickReturn(
        { ...cards[0]!, stage: "pool", openActionRequiredCount: 0 },
        target,
      ),
    ).toBe(false);
    expect(
      canFlowBoardCardQuickReturn(
        { ...cards[0]!, stage: "pr_ready", prState: "merged", openActionRequiredCount: 0 },
        target,
      ),
    ).toBe(false);
    expect(
      canFlowBoardCardQuickReturn(
        { ...cards[0]!, stage: "pr_ready", prState: "open", openActionRequiredCount: 0 },
        target,
      ),
    ).toBe(false);

    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(FlowBoardView, {
          actingMemberId: "bob",
          actingMemberTeams: ["qa"],
          showHostBadge: true,
          theme: MOCK_THEME,
          layout: DESKTOP_LAYOUT,
          cardsOverride: cards,
          rosterMembersOverride: ROSTER,
        }),
      );
    });

    const nonEmptyColStyle = StyleSheet.flatten(
      renderer.root.find((inst) => inst.props?.testID === "flow-board-col-stage:active").props
        .style,
    ) as { flex?: number; minWidth?: number; maxWidth?: number };
    const emptyColStyle = StyleSheet.flatten(
      renderer.root.find((inst) => inst.props?.testID === "flow-board-col-stage:pool").props.style,
    ) as { flex?: number; minWidth?: number; maxWidth?: number };

    expect(nonEmptyColStyle.flex).toBe(1);
    expect(nonEmptyColStyle.minWidth).toBe(260);
    expect(nonEmptyColStyle.maxWidth).toBe(340);
    expect(emptyColStyle.flex).toBe(0.65);
    expect(emptyColStyle.minWidth).toBeLessThan(nonEmptyColStyle.minWidth!);

    const dotStyle = StyleSheet.flatten(
      renderer.root.find((inst) => inst.props?.testID === "flow-card-status-dot-ws_qa").props.style,
    ) as { width?: number; height?: number; borderRadius?: number };
    expect(dotStyle).toMatchObject({ width: 6, height: 6, borderRadius: 3 });

    // No absolute 3px left rail remains inside cards
    const cardShell = renderer.root.find((inst) => inst.props?.testID === "flow-card-ws_qa");
    const absoluteRails = cardShell.findAll((inst) => {
      const flat = StyleSheet.flatten(inst.props?.style) as
        | { position?: string; width?: number }
        | undefined;
      return flat?.position === "absolute" && flat?.width === 3;
    });
    expect(absoluteRails).toHaveLength(0);

    await act(async () => {
      renderer.unmount();
    });
  });
});
