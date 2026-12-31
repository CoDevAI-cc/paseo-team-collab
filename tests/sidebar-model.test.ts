import { describe, expect, it } from "vitest";
import {
  createSystemBotOwnerMetadata,
  MemberTodayBriefSchema,
  SYSTEM_BOT_MEMBER_ID,
  teamCollabSidebarSnapshotRpc,
  WorkspaceBlockReasonSchema,
  WorkspaceGuardStateSchema,
  WorkspaceUsageBriefSchema,
  type BudgetStatusEntry,
  type MemberTodayBrief,
  type TeamMemberProfile,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import {
  applyStoredOrder,
  buildPinnedSection,
  buildProjectGroupTree,
  computeMemberTriageCounts,
  computeQuickFilterCounts,
  computeSecondaryAlertCount,
  computeSidebarFilterSummary,
  computeToggleAllSectionsStoredIds,
  groupSidebarItems,
  isMetaBotVisibleToActor,
  isWorkspaceRunning,
  makeWorkspaceKey,
  matchesQuickFilter,
  matchesSidebarSearch,
  mergeVisibleOrder,
  moveKey,
  parseWorkspaceKey,
  requiresTeammateRunningConfirmation,
  resolveCollapsedSectionSet,
  resolveSectionTopWorkspace,
  resolveSectionUrgency,
  resolveInitialSidebarQuickFilter,
  resolveMemberTeams,
  resolveQuickFilterOnMemberHydration,
  resolveQuickFilterOnPerspectiveChange,
  resolveWorkspaceBotAttribution,
  resolveWorkspaceHandoffSignal,
  resolveWorkspaceRunningState,
  resolveWorkspaceStatusBucket,
  resolveWorkspaceTopUrgencyBadge,
  SIDEBAR_BOT_MANUAL_KEY,
  SIDEBAR_BOT_SYSTEM_KEY,
  sortSidebarItems,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import {
  resolveIdentityForeground,
  resolveSectionLabelPaletteColor,
  type IdentityColorName,
} from "../shared/identity-palette.js";

function makeMemberOwner(
  id: string,
  name: string,
  email = `${id}@team.local`,
): WorkspaceOwnerMetadata {
  return {
    id,
    name,
    email,
    kind: "member",
    assignedAt: "2026-11-27T08:00:00.000Z",
  };
}

function makeItem(
  overrides: Partial<SidebarWorkspaceItem> & { hostId?: string; workspaceId: string },
): SidebarWorkspaceItem {
  const hostId = overrides.hostId ?? "srv_local";
  const workspaceId = overrides.workspaceId;
  return {
    key: overrides.key ?? makeWorkspaceKey(hostId, workspaceId),
    hostId,
    workspaceId,
    hostName: overrides.hostName ?? "Local Mac",
    teamCollabEnabledOnHost: overrides.teamCollabEnabledOnHost ?? true,
    title: overrides.title ?? workspaceId,
    projectId: overrides.projectId !== undefined ? overrides.projectId : "proj_1",
    projectName: overrides.projectName !== undefined ? overrides.projectName : "Paseo",
    branch: overrides.branch !== undefined ? overrides.branch : "feat/sidebar",
    cwd: overrides.cwd !== undefined ? overrides.cwd : `/worktrees/${workspaceId}`,
    isWorktree: overrides.isWorktree ?? true,
    gitDirty: overrides.gitDirty ?? false,
    gitAhead: overrides.gitAhead ?? 0,
    gitBehind: overrides.gitBehind ?? 0,
    owner: overrides.owner !== undefined ? overrides.owner : null,
    guard: overrides.guard ?? null,
    usage: overrides.usage ?? null,
    triage: overrides.triage ?? null,
    agentStatus: overrides.agentStatus ?? "idle",
    runningAgentCount: overrides.runningAgentCount ?? 0,
    agentLabel: overrides.agentLabel ?? null,
    modelLabel: overrides.modelLabel ?? null,
    thinkingLabel: overrides.thinkingLabel ?? null,
    labels: overrides.labels ?? [],
    createdAtMs: overrides.createdAtMs ?? 1_700_000_000_000,
    lastActivityAtMs: overrides.lastActivityAtMs ?? 1_700_000_000_000,
    ...(overrides.lastInteractionAtMs !== undefined
      ? { lastInteractionAtMs: overrides.lastInteractionAtMs }
      : {}),
    pinned: overrides.pinned ?? false,
    ...(overrides.setupStatus !== undefined ? { setupStatus: overrides.setupStatus } : {}),
    ...(overrides.pendingTeam !== undefined ? { pendingTeam: overrides.pendingTeam } : {}),
    ...(overrides.handoffStatus !== undefined ? { handoffStatus: overrides.handoffStatus } : {}),
    ...(overrides.openAnnotationCount !== undefined
      ? { openAnnotationCount: overrides.openAnnotationCount }
      : {}),
    ...(overrides.openActionRequiredCount !== undefined
      ? { openActionRequiredCount: overrides.openActionRequiredCount }
      : {}),
    ...(overrides.botAttribution !== undefined ? { botAttribution: overrides.botAttribution } : {}),
  };
}

describe("sidebar contracts & pure domain model", () => {
  it("validates sidebar wire schemas with pure defaults", () => {
    const usage = WorkspaceUsageBriefSchema.parse({
      workspaceId: "ws_1",
      turns: 4,
      inputTokens: 1200,
      outputTokens: 450,
      totalCostUsd: 0.25,
      todayCostUsd: 0.1,
      lastTurnAt: "2026-11-27T10:00:00.000Z",
    });
    expect(usage.cachedInputTokens).toBe(0);
    expect(usage.commitCount).toBe(0);

    const memberToday = MemberTodayBriefSchema.parse({
      ownerId: "alice",
      turnsToday: 3,
      costTodayUsd: 0.42,
    });
    expect(memberToday.ownerId).toBe("alice");

    expect(WorkspaceBlockReasonSchema.options).toEqual([
      "none",
      "unclaimed_workspace",
      "shared_main_checkout",
    ]);

    const guard = WorkspaceGuardStateSchema.parse({
      workspaceId: "ws_1",
      isWorktree: false,
      isSharedMainCheckout: true,
      commitPushBlocked: true,
      blockReason: "shared_main_checkout",
    });
    expect(guard.commitPushBlocked).toBe(true);

    expect(teamCollabSidebarSnapshotRpc.name).toBe("team_collab.sidebar.snapshot.request");
    expect(teamCollabSidebarSnapshotRpc.input.parse(undefined)).toEqual({});
  });

  it("encodes and parses cross-host workspace keys safely", () => {
    const key = makeWorkspaceKey("srv_prod", "wks_42");
    expect(key).toBe('["srv_prod","wks_42"]');
    expect(parseWorkspaceKey(key)).toEqual({ hostId: "srv_prod", workspaceId: "wks_42" });

    expect(parseWorkspaceKey("not-json")).toBeNull();
    expect(parseWorkspaceKey('["only-one"]')).toBeNull();
    expect(parseWorkspaceKey('["", "wks"]')).toBeNull();
    expect(parseWorkspaceKey("[123, 456]")).toBeNull();
  });

  it("matches multi-token search queries across title, project, branch, cwd, @owner, owner name, and labels", () => {
    const item = makeItem({
      workspaceId: "ws_auth",
      title: "OAuth Token Refresh",
      projectName: "IdentityCore",
      branch: "fix/oauth-race",
      cwd: "/Users/alice/worktrees/oauth-race",
      owner: makeMemberOwner("alice", "Alice Chen"),
      labels: ["urgent", "security-review"],
    });

    expect(matchesSidebarSearch(item, "")).toBe(true);
    expect(matchesSidebarSearch(item, "   ")).toBe(true);
    expect(matchesSidebarSearch(item, "oauth @alice")).toBe(true);
    expect(matchesSidebarSearch(item, "identitycore CHEN urgent")).toBe(true);
    expect(matchesSidebarSearch(item, "fix/oauth-race /users/alice")).toBe(true);
    expect(matchesSidebarSearch(item, "oauth @bob")).toBe(false);
    expect(matchesSidebarSearch(item, "nonexistent")).toBe(false);
  });

  it("evaluates quick filters and computes post-search filter counts accurately", () => {
    const items: SidebarWorkspaceItem[] = [
      makeItem({
        workspaceId: "ws_mine",
        title: "Auth API",
        owner: makeMemberOwner("alice", "Alice"),
        agentStatus: "running",
        runningAgentCount: 1,
      }),
      makeItem({
        workspaceId: "ws_unclaimed_guard",
        title: "Auth Migration",
        owner: null,
        teamCollabEnabledOnHost: true,
        guard: {
          workspaceId: "ws_unclaimed_guard",
          isWorktree: true,
          isSharedMainCheckout: false,
          commitPushBlocked: true,
          blockReason: "unclaimed_workspace",
        },
      }),
      makeItem({
        workspaceId: "ws_external_unclaimed",
        title: "Auth Docs",
        hostId: "srv_ext",
        owner: null,
        teamCollabEnabledOnHost: false,
        agentStatus: "needs_input",
      }),
      makeItem({
        workspaceId: "ws_bot",
        title: "Nightly Lint",
        owner: createSystemBotOwnerMetadata("2026-11-27T01:00:00.000Z"),
        agentStatus: "error",
      }),
    ];

    expect(matchesQuickFilter(items[0], "mine", "alice")).toBe(true);
    expect(matchesQuickFilter(items[0], "mine", null)).toBe(false);
    expect(matchesQuickFilter(items[1], "unclaimed", "alice")).toBe(true);
    // External host without team-collab installed is NOT counted as unclaimed
    expect(matchesQuickFilter(items[2], "unclaimed", "alice")).toBe(false);
    expect(matchesQuickFilter(items[1], "attention", "alice")).toBe(true);
    expect(matchesQuickFilter(items[2], "attention", "alice")).toBe(true);
    expect(matchesQuickFilter(items[3], "attention", "alice")).toBe(true);
    expect(matchesQuickFilter(items[3], "bot", "alice")).toBe(true);

    const allCounts = computeQuickFilterCounts(items, "", "alice");
    expect(allCounts).toEqual({
      all: 4,
      mine: 1,
      unclaimed: 1,
      attention: 3,
      bot: 1,
    });

    const filteredCounts = computeQuickFilterCounts(items, "auth", "alice");
    expect(filteredCounts).toEqual({
      all: 3,
      mine: 1,
      unclaimed: 1,
      attention: 2,
      bot: 0,
    });

    // ws_unclaimed_guard matches both unclaimed and attention; must be deduplicated to 1
    expect(computeSecondaryAlertCount(items, "", "alice")).toBe(3);
    expect(computeSecondaryAlertCount(items, "auth", "alice")).toBe(2);
    expect(computeSecondaryAlertCount(items, "migration", "alice")).toBe(1);
    expect(computeSecondaryAlertCount(items, "nonexistent", "alice")).toBe(0);

    // shared_main_checkout (Shared dir) alone must NOT pollute the attention filter
    const sharedMainItem = makeItem({
      workspaceId: "ws_shared_main",
      title: "Local Main Repo",
      owner: makeMemberOwner("alice", "Alice"),
      isWorktree: false,
      guard: {
        workspaceId: "ws_shared_main",
        isWorktree: false,
        isSharedMainCheckout: true,
        commitPushBlocked: true,
        blockReason: "shared_main_checkout",
      },
    });
    expect(matchesQuickFilter(sharedMainItem, "attention", "alice")).toBe(false);
  });

  it("defaults sidebar quick filter to mine when an acting member is selected and preserves specialty filters on perspective changes", () => {
    expect(resolveInitialSidebarQuickFilter("jerry")).toBe("mine");
    expect(resolveInitialSidebarQuickFilter(null)).toBe("all");

    // Selecting a member while on "all" automatically switches to "mine"
    expect(resolveQuickFilterOnPerspectiveChange("all", "jerry", false)).toBe("mine");
    // Switching to another member while on "all" also switches to "mine"
    expect(resolveQuickFilterOnPerspectiveChange("all", "alice", false)).toBe("mine");
    // Selecting a member while on a specialty filter preserves it unless pendingMineAfterPick is set
    expect(resolveQuickFilterOnPerspectiveChange("unclaimed", "jerry", false)).toBe("unclaimed");
    expect(resolveQuickFilterOnPerspectiveChange("attention", "jerry", false)).toBe("attention");
    expect(resolveQuickFilterOnPerspectiveChange("bot", "jerry", false)).toBe("bot");
    expect(resolveQuickFilterOnPerspectiveChange("unclaimed", "jerry", true)).toBe("mine");
    // Clearing perspective falls back from "mine" to "all", while preserving specialty filters
    expect(resolveQuickFilterOnPerspectiveChange("mine", null, false)).toBe("all");
    expect(resolveQuickFilterOnPerspectiveChange("unclaimed", null, false)).toBe("unclaimed");

    // Async device-settings hydration: null -> memberId switches to "mine" unless user already changed filter
    expect(resolveQuickFilterOnMemberHydration("all", null, "jerry", false)).toBe("mine");
    expect(resolveQuickFilterOnMemberHydration("all", null, "jerry", true)).toBe("all");
    expect(resolveQuickFilterOnMemberHydration("attention", null, "jerry", false)).toBe(
      "attention",
    );
    // Already-hydrated member switching does not override explicit "all" via hydration effect
    expect(resolveQuickFilterOnMemberHydration("all", "jerry", "alice", true)).toBe("all");
    // Clearing member asynchronously falls back from "mine" to "all"
    expect(resolveQuickFilterOnMemberHydration("mine", "jerry", null, true)).toBe("all");
    expect(resolveQuickFilterOnMemberHydration("bot", "jerry", null, true)).toBe("bot");
  });

  it("sorts pinned workspaces first across recent, name, and newest modes with key tie-breaking", () => {
    const a = makeItem({
      workspaceId: "ws_a",
      title: "Bravo",
      createdAtMs: 100,
      lastActivityAtMs: 300,
      pinned: false,
    });
    const b = makeItem({
      workspaceId: "ws_b",
      title: "Charlie",
      createdAtMs: 50,
      lastActivityAtMs: 100,
      pinned: true,
    });
    const c = makeItem({
      workspaceId: "ws_c",
      title: "Alpha",
      createdAtMs: 500,
      lastActivityAtMs: 200,
      pinned: false,
    });

    expect(sortSidebarItems([a, b, c], "recent").map((i) => i.workspaceId)).toEqual([
      "ws_b",
      "ws_a",
      "ws_c",
    ]);
    expect(sortSidebarItems([a, b, c], "name").map((i) => i.workspaceId)).toEqual([
      "ws_b",
      "ws_c",
      "ws_a",
    ]);
    expect(sortSidebarItems([a, b, c], "newest").map((i) => i.workspaceId)).toEqual([
      "ws_b",
      "ws_c",
      "ws_a",
    ]);
  });

  it("groups owner buckets strictly as mine -> unclaimed -> members -> bot -> external_host and merges cross-host member today cost", () => {
    const items: SidebarWorkspaceItem[] = [
      makeItem({
        hostId: "srv_ext",
        workspaceId: "ws_ext",
        teamCollabEnabledOnHost: false,
        owner: null,
        lastActivityAtMs: 900,
      }),
      makeItem({
        hostId: "srv_gpu",
        workspaceId: "ws_bot",
        owner: createSystemBotOwnerMetadata("2026-11-27T02:00:00.000Z"),
        lastActivityAtMs: 800,
      }),
      makeItem({
        hostId: "srv_local",
        workspaceId: "ws_bob_1",
        owner: makeMemberOwner("bob", "Bob Lin"),
        agentStatus: "running",
        runningAgentCount: 1,
        lastActivityAtMs: 500,
      }),
      makeItem({
        hostId: "srv_gpu",
        workspaceId: "ws_bob_2",
        owner: makeMemberOwner("bob", "Bob Lin"),
        agentStatus: "idle",
        lastActivityAtMs: 700,
      }),
      makeItem({
        hostId: "srv_local",
        workspaceId: "ws_charlie",
        owner: makeMemberOwner("charlie", "Charlie Wu"),
        lastActivityAtMs: 600,
      }),
      makeItem({
        hostId: "srv_local",
        workspaceId: "ws_unclaimed",
        teamCollabEnabledOnHost: true,
        owner: null,
        lastActivityAtMs: 400,
      }),
      makeItem({
        hostId: "srv_local",
        workspaceId: "ws_alice",
        owner: makeMemberOwner("alice", "Alice Chen"),
        lastActivityAtMs: 300,
      }),
    ];

    const membersByHost = new Map<string, readonly TeamMemberProfile[]>([
      [
        "srv_local",
        [
          { id: "alice", name: "Alice Chen", email: "alice@team.local", enabled: true },
          { id: "bob", name: "Bob Lin", email: "bob@team.local", enabled: true },
          { id: "charlie", name: "Charlie Wu", email: "charlie@team.local", enabled: true },
        ],
      ],
      ["srv_gpu", [{ id: "bob", name: "Bob Lin", email: "bob@team.local", enabled: true }]],
    ]);

    const memberTodayByHost = new Map<string, ReadonlyMap<string, MemberTodayBrief>>([
      [
        "srv_local",
        new Map<string, MemberTodayBrief>([
          ["alice", { ownerId: "alice", turnsToday: 2, costTodayUsd: 0.45 }],
          ["bob", { ownerId: "bob", turnsToday: 5, costTodayUsd: 1.25 }],
        ]),
      ],
      [
        "srv_gpu",
        new Map<string, MemberTodayBrief>([
          ["bob", { ownerId: "bob", turnsToday: 3, costTodayUsd: 0.75 }],
          [
            SYSTEM_BOT_MEMBER_ID,
            { ownerId: SYSTEM_BOT_MEMBER_ID, turnsToday: 4, costTodayUsd: 0.3 },
          ],
        ]),
      ],
    ]);

    const sections = groupSidebarItems({
      items,
      groupBy: "owner",
      sortBy: "recent",
      actingMemberId: "alice",
      membersByHost,
      memberTodayByHost,
    });

    expect(sections.map((s) => ({ kind: s.kind, ownerId: s.ownerId ?? null }))).toEqual([
      { kind: "mine", ownerId: "alice" },
      { kind: "unclaimed", ownerId: null },
      { kind: "member", ownerId: "bob" },
      { kind: "member", ownerId: "charlie" },
      { kind: "bot", ownerId: SYSTEM_BOT_MEMBER_ID },
      { kind: "external_host", ownerId: null },
    ]);

    const bobSection = sections.find((s) => s.ownerId === "bob")!;
    expect(bobSection.items.map((i) => i.workspaceId)).toEqual(["ws_bob_2", "ws_bob_1"]);
    expect(bobSection.runningCount).toBe(1);
    expect(bobSection.todayCostUsd).toBe(2);
    expect(bobSection.memberProfile?.email).toBe("bob@team.local");

    const mineSection = sections[0];
    expect(mineSection.todayCostUsd).toBe(0.45);

    // Optional includeEmptyMineGroup when mine has 0 matching items
    const withoutMineItems = items.filter((i) => i.owner?.id !== "alice");
    const withEmptyMine = groupSidebarItems({
      items: withoutMineItems,
      groupBy: "owner",
      sortBy: "recent",
      actingMemberId: "alice",
      includeEmptyMineGroup: true,
      membersByHost,
      memberTodayByHost,
    });
    expect(withEmptyMine[0].kind).toBe("mine");
    expect(withEmptyMine[0].items).toEqual([]);
  });

  it("supports project, status (needs_input -> error -> unread -> running -> idle), and flat grouping modes", () => {
    const items: SidebarWorkspaceItem[] = [
      makeItem({ workspaceId: "ws_idle", projectName: null, agentStatus: "idle" }),
      makeItem({ workspaceId: "ws_err", projectName: "Core", agentStatus: "error" }),
      makeItem({
        workspaceId: "ws_unread",
        projectName: "Core",
        agentStatus: "idle",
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
      }),
      makeItem({ workspaceId: "ws_input", projectName: "App", agentStatus: "needs_input" }),
      makeItem({
        workspaceId: "ws_run",
        projectName: "App",
        agentStatus: "running",
        runningAgentCount: 1,
      }),
    ];

    const byProject = groupSidebarItems({
      items,
      groupBy: "project",
      sortBy: "name",
      actingMemberId: null,
    });
    expect(byProject.map((s) => s.title)).toEqual(["App", "Core", "Uncategorized"]);

    const byStatus = groupSidebarItems({
      items,
      groupBy: "status",
      sortBy: "name",
      actingMemberId: null,
    });
    expect(byStatus.map((s) => s.id)).toEqual([
      "status:needs_input",
      "status:error",
      "status:unread",
      "status:running",
      "status:idle",
    ]);

    const flat = groupSidebarItems({
      items,
      groupBy: "none",
      sortBy: "name",
      actingMemberId: null,
    });
    expect(flat).toHaveLength(1);
    expect(flat[0].kind).toBe("flat");
    expect(flat[0].items).toHaveLength(5);
  });

  it("fuses triage, setup, and handoff signals in resolveWorkspaceStatusBucket and excludes blocked running workspaces from runningCount", () => {
    const emptyTriage = {
      permissionCount: 0,
      questionCount: 0,
      errorCount: 0,
      liveIssueCount: 0,
      unreadCount: 0,
      delegatedRunningCount: 0,
      totalActionableCount: 0,
      topUrgencyBadge: null,
      cacheWarmth: null,
      handoff: null,
      budgetStatus: null,
    };

    const questionWhileRunning = makeItem({
      workspaceId: "ws_q",
      agentStatus: "running",
      runningAgentCount: 1,
      triage: { ...emptyTriage, questionCount: 1, runningCount: 1, totalActionableCount: 1 },
    });
    const stuckWhileRunning = makeItem({
      workspaceId: "ws_stuck",
      agentStatus: "running",
      runningAgentCount: 1,
      triage: { ...emptyTriage, liveIssueCount: 1, runningCount: 1, totalActionableCount: 1 },
    });
    const setupBlocked = makeItem({
      workspaceId: "ws_setup_blocked",
      setupStatus: "blocked",
    });
    const setupFailed = makeItem({
      workspaceId: "ws_setup_failed",
      setupStatus: "failed",
    });
    const setupRunning = makeItem({
      workspaceId: "ws_setup_running",
      setupStatus: "running",
    });
    const idleChangesRequested = makeItem({
      workspaceId: "ws_changes_idle",
      handoffStatus: "changes_requested",
    });
    const runningFixChangesRequested = makeItem({
      workspaceId: "ws_changes_fix",
      agentStatus: "running",
      runningAgentCount: 1,
      handoffStatus: "changes_requested",
    });
    const unreadRunning = makeItem({
      workspaceId: "ws_unread_run",
      agentStatus: "running",
      runningAgentCount: 1,
      triage: { ...emptyTriage, unreadCount: 1, runningCount: 1, totalActionableCount: 1 },
    });
    const unclaimedOnly = makeItem({
      workspaceId: "ws_unclaimed_guard",
      owner: null,
      guard: {
        workspaceId: "ws_unclaimed_guard",
        isWorktree: true,
        isSharedMainCheckout: false,
        commitPushBlocked: true,
        blockReason: "unclaimed_workspace",
      },
    });
    const pendingTeamOnly = makeItem({
      workspaceId: "ws_pending_team",
      owner: null,
      pendingTeam: {
        teamId: "qa",
        handoffId: "hf_1",
        status: "handed_off",
        fromOwnerId: "alice",
        fromOwnerName: "Alice",
        fromTeamId: "fe",
        assignedAt: "2026-12-01T00:00:00.000Z",
      },
    });

    expect(resolveWorkspaceStatusBucket(questionWhileRunning)).toBe("needs_input");
    expect(isWorkspaceRunning(questionWhileRunning)).toBe(true);
    expect(resolveWorkspaceStatusBucket(stuckWhileRunning)).toBe("error");
    expect(resolveWorkspaceStatusBucket(setupBlocked)).toBe("needs_input");
    expect(resolveWorkspaceStatusBucket(setupFailed)).toBe("error");
    expect(resolveWorkspaceStatusBucket(setupRunning)).toBe("running");
    expect(resolveWorkspaceStatusBucket(idleChangesRequested)).toBe("error");
    expect(resolveWorkspaceStatusBucket(runningFixChangesRequested)).toBe("running");
    expect(resolveWorkspaceStatusBucket(unreadRunning)).toBe("running");
    expect(resolveWorkspaceStatusBucket(unclaimedOnly)).toBe("idle");
    expect(resolveWorkspaceStatusBucket(pendingTeamOnly)).toBe("idle");

    const sections = groupSidebarItems({
      items: [
        questionWhileRunning,
        stuckWhileRunning,
        setupBlocked,
        setupFailed,
        setupRunning,
        idleChangesRequested,
        runningFixChangesRequested,
        unreadRunning,
        unclaimedOnly,
        pendingTeamOnly,
      ],
      groupBy: "status",
      sortBy: "name",
      actingMemberId: null,
    });

    expect(sections.map((s) => [s.id, s.items.length, s.runningCount])).toEqual([
      ["status:needs_input", 2, 0],
      ["status:error", 3, 0],
      ["status:running", 3, 3],
      ["status:idle", 2, 0],
    ]);

    const flatSections = groupSidebarItems({
      items: [questionWhileRunning, stuckWhileRunning, runningFixChangesRequested],
      groupBy: "none",
      sortBy: "name",
      actingMemberId: null,
    });
    expect(flatSections[0]?.runningCount).toBe(1);
  });

  it("requires confirmation only when acting on a teammate's actively running workspace", () => {
    const aliceRunning = makeItem({
      workspaceId: "ws_alice_run",
      owner: makeMemberOwner("alice", "Alice"),
      agentStatus: "running",
      runningAgentCount: 1,
    });
    const bobRunning = makeItem({
      workspaceId: "ws_bob_run",
      owner: makeMemberOwner("bob", "Bob"),
      agentStatus: "running",
      runningAgentCount: 1,
    });
    const bobIdle = makeItem({
      workspaceId: "ws_bob_idle",
      owner: makeMemberOwner("bob", "Bob"),
      agentStatus: "idle",
      runningAgentCount: 0,
    });
    const botRunning = makeItem({
      workspaceId: "ws_bot_run",
      owner: createSystemBotOwnerMetadata(),
      agentStatus: "running",
      runningAgentCount: 1,
    });

    // Own running workspace -> false
    expect(
      requiresTeammateRunningConfirmation({
        item: aliceRunning,
        actingMemberId: "alice",
        action: "archive",
      }),
    ).toBe(false);

    // Teammate idle workspace -> false
    expect(
      requiresTeammateRunningConfirmation({
        item: bobIdle,
        actingMemberId: "alice",
        action: "transfer",
      }),
    ).toBe(false);

    // Bot running workspace -> false
    expect(
      requiresTeammateRunningConfirmation({
        item: botRunning,
        actingMemberId: "alice",
        action: "release",
      }),
    ).toBe(false);

    // Teammate running workspace -> true across transfer / release / archive
    for (const action of ["transfer", "release", "archive"] as const) {
      expect(
        requiresTeammateRunningConfirmation({
          item: bobRunning,
          actingMemberId: "alice",
          action,
        }),
      ).toBe(true);
    }

    // Unknown acting member (null) touching human running workspace -> true
    expect(
      requiresTeammateRunningConfirmation({
        item: bobRunning,
        actingMemberId: null,
        action: "release",
      }),
    ).toBe(true);
  });

  it("prioritizes workspace row urgency badges strictly as permission > question > stop_error > live_issue > running > delegated_running > unread > cache_warmth", () => {
    const warmCache = {
      agentId: "ag_1",
      provider: "claude",
      ttlMs: 300_000,
      touchedAt: "2026-11-28T10:00:00.000Z",
      expiresAt: "2026-11-28T10:05:00.000Z",
      state: "warm" as const,
      compacted: false,
      estimated: false,
    };

    expect(
      resolveWorkspaceTopUrgencyBadge({
        permissionCount: 1,
        questionCount: 1,
        errorCount: 1,
        liveIssueCount: 1,
        runningCount: 2,
        delegatedRunningCount: 1,
        unreadCount: 1,
        cacheWarmth: warmCache,
      })?.kind,
    ).toBe("permission");

    expect(
      resolveWorkspaceTopUrgencyBadge({
        permissionCount: 0,
        questionCount: 1,
        errorCount: 1,
        liveIssueCount: 1,
        runningCount: 2,
        delegatedRunningCount: 1,
        unreadCount: 1,
        cacheWarmth: warmCache,
      })?.kind,
    ).toBe("question");

    expect(
      resolveWorkspaceTopUrgencyBadge({
        permissionCount: 0,
        questionCount: 0,
        errorCount: 1,
        stopKind: "quota",
        liveIssueCount: 1,
        runningCount: 2,
        delegatedRunningCount: 1,
        unreadCount: 1,
        cacheWarmth: warmCache,
      }),
    ).toMatchObject({ kind: "stop_error", stopKind: "quota", tone: "danger" });

    expect(
      resolveWorkspaceTopUrgencyBadge({
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 1,
        liveIssueKind: "looping",
        runningCount: 2,
        delegatedRunningCount: 1,
        unreadCount: 1,
        cacheWarmth: warmCache,
      }),
    ).toMatchObject({ kind: "live_issue", liveIssueKind: "looping", tone: "danger" });

    expect(
      resolveWorkspaceTopUrgencyBadge({
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        runningCount: 2,
        delegatedRunningCount: 3,
        unreadCount: 2,
        cacheWarmth: warmCache,
      }),
    ).toMatchObject({ kind: "running", count: 2, tone: "accent" });

    expect(
      resolveWorkspaceTopUrgencyBadge({
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        runningCount: 0,
        delegatedRunningCount: 3,
        unreadCount: 2,
        cacheWarmth: warmCache,
      }),
    ).toMatchObject({ kind: "delegated_running", count: 3, tone: "accent" });

    expect(
      resolveWorkspaceTopUrgencyBadge({
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        runningCount: 0,
        delegatedRunningCount: 0,
        unreadCount: 2,
        cacheWarmth: warmCache,
      }),
    ).toMatchObject({ kind: "unread", count: 2, tone: "accent" });

    expect(
      resolveWorkspaceTopUrgencyBadge({
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        runningCount: 0,
        delegatedRunningCount: 0,
        unreadCount: 0,
        cacheWarmth: warmCache,
      }),
    ).toMatchObject({ kind: "cache_warmth" });
  });

  it("treats delegatedRunningCount > 0 as running for section counts and teammate confirmation without polluting attention filter", () => {
    const delegatedBobWs = makeItem({
      workspaceId: "ws_bob_delegated",
      owner: makeMemberOwner("bob", "Bob"),
      agentStatus: "idle",
      runningAgentCount: 0,
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        runningCount: 0,
        delegatedRunningCount: 2,
        totalActionableCount: 0,
        topUrgencyBadge: { kind: "delegated_running", tone: "accent", count: 2 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
    });
    const runningAliceWs = makeItem({
      workspaceId: "ws_alice_running",
      owner: makeMemberOwner("alice", "Alice"),
      agentStatus: "running",
      runningAgentCount: 1,
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        runningCount: 1,
        delegatedRunningCount: 0,
        totalActionableCount: 0,
        topUrgencyBadge: { kind: "running", tone: "accent", count: 1 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
    });

    expect(isWorkspaceRunning(delegatedBobWs)).toBe(true);
    expect(isWorkspaceRunning(runningAliceWs)).toBe(true);
    expect(matchesQuickFilter(delegatedBobWs, "attention", "alice")).toBe(false);
    expect(matchesQuickFilter(runningAliceWs, "attention", "alice")).toBe(false);
    expect(
      requiresTeammateRunningConfirmation({
        item: delegatedBobWs,
        actingMemberId: "alice",
        action: "transfer",
      }),
    ).toBe(true);

    const sections = groupSidebarItems({
      items: [delegatedBobWs, runningAliceWs],
      groupBy: "owner",
      sortBy: "recent",
      actingMemberId: "alice",
    });
    expect(sections.find((s) => s.ownerId === "bob")?.runningCount).toBe(1);
    expect(sections.find((s) => s.ownerId === "alice")?.runningCount).toBe(1);
  });

  it("resolves workspace running state consistently across live main, live subagent-only, remote fallback, legacy fixture, and idle", () => {
    const emptyTriage = {
      permissionCount: 0,
      questionCount: 0,
      errorCount: 0,
      liveIssueCount: 0,
      unreadCount: 0,
      delegatedRunningCount: 0,
      totalActionableCount: 0,
      topUrgencyBadge: null,
      cacheWarmth: null,
      handoff: null,
      budgetStatus: null,
    };

    // 1. Live main running
    const liveMain = makeItem({
      workspaceId: "ws_live_main",
      agentStatus: "running",
      runningAgentCount: 2,
      triage: {
        ...emptyTriage,
        runningCount: 2,
        delegatedRunningCount: 0,
      },
    });
    expect(resolveWorkspaceRunningState(liveMain)).toEqual({
      isMainRunning: true,
      isDelegatedRunning: false,
      isRunning: true,
      runningCount: 2,
      delegatedRunningCount: 0,
    });
    expect(isWorkspaceRunning(liveMain)).toBe(true);

    // 2. Live subagent-only (agentStatus="running", runningAgentCount=2, triage.runningCount=0, delegatedRunningCount=2)
    const liveSubagentOnly = makeItem({
      workspaceId: "ws_live_subagent",
      agentStatus: "running",
      runningAgentCount: 2,
      triage: {
        ...emptyTriage,
        runningCount: 0,
        delegatedRunningCount: 2,
        topUrgencyBadge: { kind: "delegated_running", tone: "accent", count: 2 },
      },
    });
    expect(resolveWorkspaceRunningState(liveSubagentOnly)).toEqual({
      isMainRunning: false,
      isDelegatedRunning: true,
      isRunning: true,
      runningCount: 0,
      delegatedRunningCount: 2,
    });
    expect(isWorkspaceRunning(liveSubagentOnly)).toBe(true);

    // 3. Remote-only fallback (agentStatus="idle", runningAgentCount=0, triage.runningCount=1)
    const remoteFallback = makeItem({
      workspaceId: "ws_remote_fallback",
      agentStatus: "idle",
      runningAgentCount: 0,
      triage: {
        ...emptyTriage,
        runningCount: 1,
        delegatedRunningCount: 0,
        topUrgencyBadge: { kind: "running", tone: "accent", count: 1 },
      },
    });
    expect(resolveWorkspaceRunningState(remoteFallback)).toEqual({
      isMainRunning: true,
      isDelegatedRunning: false,
      isRunning: true,
      runningCount: 1,
      delegatedRunningCount: 0,
    });
    expect(isWorkspaceRunning(remoteFallback)).toBe(true);

    // 4. Legacy fixture (triage: null, agentStatus: "running")
    const legacyRunning = makeItem({
      workspaceId: "ws_legacy",
      agentStatus: "running",
      runningAgentCount: 0,
      triage: null,
    });
    expect(resolveWorkspaceRunningState(legacyRunning)).toEqual({
      isMainRunning: true,
      isDelegatedRunning: false,
      isRunning: true,
      runningCount: 1,
      delegatedRunningCount: 0,
    });
    expect(isWorkspaceRunning(legacyRunning)).toBe(true);

    // 5. Idle
    const idleWs = makeItem({
      workspaceId: "ws_idle",
      agentStatus: "idle",
      runningAgentCount: 0,
      triage: null,
    });
    expect(resolveWorkspaceRunningState(idleWs)).toEqual({
      isMainRunning: false,
      isDelegatedRunning: false,
      isRunning: false,
      runningCount: 0,
      delegatedRunningCount: 0,
    });
    expect(isWorkspaceRunning(idleWs)).toBe(false);
  });

  it("computes perspective triage counts and propagates worst daily budget level onto member group headers", () => {
    const aliceWs = makeItem({
      hostId: "srv_local",
      workspaceId: "ws_alice_unread",
      owner: makeMemberOwner("alice", "Alice"),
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
    const bobWs = makeItem({
      hostId: "srv_gpu",
      workspaceId: "ws_bob_perm",
      owner: makeMemberOwner("bob", "Bob"),
      triage: {
        permissionCount: 1,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        delegatedRunningCount: 0,
        totalActionableCount: 1,
        topUrgencyBadge: { kind: "permission", tone: "warning", count: 1 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
    });

    expect(matchesQuickFilter(aliceWs, "attention", "alice")).toBe(true);
    expect(computeMemberTriageCounts([aliceWs, bobWs], "", "alice")).toEqual({
      actionableMine: 1,
      unreadMine: 1,
      actionableAll: 2,
      unreadAll: 1,
    });

    const memberBudgetByHost = new Map<string, Map<string, BudgetStatusEntry>>([
      [
        "srv_local",
        new Map<string, BudgetStatusEntry>([
          [
            "alice",
            {
              scopeKind: "member",
              scopeId: "alice",
              date: "2026-11-28",
              spentUsd: 16.5,
              limitUsd: 20,
              ratio: 0.825,
              level: "warn_80",
            },
          ],
        ]),
      ],
      [
        "srv_gpu",
        new Map<string, BudgetStatusEntry>([
          [
            "bob",
            {
              scopeKind: "member",
              scopeId: "bob",
              date: "2026-11-28",
              spentUsd: 21.0,
              limitUsd: 20,
              ratio: 1.05,
              level: "limit_100",
            },
          ],
        ]),
      ],
    ]);

    const sections = groupSidebarItems({
      items: [aliceWs, bobWs],
      groupBy: "owner",
      sortBy: "recent",
      actingMemberId: "alice",
      memberBudgetByHost,
    });

    const aliceSec = sections.find((s) => s.ownerId === "alice")!;
    const bobSec = sections.find((s) => s.ownerId === "bob")!;
    expect(aliceSec.budgetStatus?.level).toBe("warn_80");
    expect(aliceSec.unreadCount).toBe(1);
    expect(bobSec.budgetStatus?.level).toBe("limit_100");
    expect(bobSec.actionableCount).toBe(1);
  });

  it("aggregates todayTurns across hosts onto mine, member, and bot sections (including $0 subscription providers)", () => {
    const items: SidebarWorkspaceItem[] = [
      makeItem({
        hostId: "srv_local",
        workspaceId: "ws_alice_sub",
        owner: makeMemberOwner("alice", "Alice"),
      }),
      makeItem({
        hostId: "srv_local",
        workspaceId: "ws_bob_1",
        owner: makeMemberOwner("bob", "Bob"),
      }),
      makeItem({
        hostId: "srv_gpu",
        workspaceId: "ws_bob_2",
        owner: makeMemberOwner("bob", "Bob"),
      }),
      makeItem({
        hostId: "srv_local",
        workspaceId: "ws_idle_member",
        owner: makeMemberOwner("charlie", "Charlie"),
      }),
      makeItem({
        hostId: "srv_gpu",
        workspaceId: "ws_bot_1",
        owner: createSystemBotOwnerMetadata("2026-11-28T01:00:00.000Z"),
      }),
    ];

    const memberTodayByHost = new Map<string, ReadonlyMap<string, MemberTodayBrief>>([
      [
        "srv_local",
        new Map<string, MemberTodayBrief>([
          ["alice", { ownerId: "alice", turnsToday: 6, costTodayUsd: 0 }],
          ["bob", { ownerId: "bob", turnsToday: 3, costTodayUsd: 0 }],
        ]),
      ],
      [
        "srv_gpu",
        new Map<string, MemberTodayBrief>([
          ["bob", { ownerId: "bob", turnsToday: 4, costTodayUsd: 0.5 }],
          [SYSTEM_BOT_MEMBER_ID, { ownerId: SYSTEM_BOT_MEMBER_ID, turnsToday: 2, costTodayUsd: 0 }],
        ]),
      ],
    ]);

    const sections = groupSidebarItems({
      items,
      groupBy: "owner",
      sortBy: "recent",
      actingMemberId: "alice",
      memberTodayByHost,
    });

    const aliceSec = sections.find((s) => s.ownerId === "alice")!;
    const bobSec = sections.find((s) => s.ownerId === "bob")!;
    const charlieSec = sections.find((s) => s.ownerId === "charlie")!;
    const botSec = sections.find((s) => s.kind === "bot")!;

    expect(aliceSec.todayCostUsd).toBe(0);
    expect(aliceSec.todayTurns).toBe(6);
    expect(bobSec.todayCostUsd).toBe(0.5);
    expect(bobSec.todayTurns).toBe(7);
    expect(charlieSec.todayCostUsd).toBe(0);
    expect(charlieSec.todayTurns).toBe(0);
    expect(botSec.todayCostUsd).toBe(0);
    expect(botSec.todayTurns).toBe(2);

    // Without memberTodayByHost, todayTurns stays undefined
    const withoutToday = groupSidebarItems({
      items,
      groupBy: "owner",
      sortBy: "recent",
      actingMemberId: "alice",
    });
    expect(withoutToday.find((s) => s.ownerId === "alice")?.todayTurns).toBeUndefined();
  });

  it("groups pending-team workspaces under @team:<slug>, matches @mine by member teams, and supports @team search and handoff signals", () => {
    const qaPending = makeItem({
      workspaceId: "ws_qa_pool",
      title: "Refund API Verification",
      owner: null,
      pendingTeam: {
        teamId: "qa",
        handoffId: "hf_1",
        status: "changes_requested",
        fromOwnerId: "alice",
        fromOwnerName: "Alice",
        fromTeamId: "be",
        assignedAt: "2026-11-28T10:00:00.000Z",
      },
      handoffStatus: "changes_requested",
      openAnnotationCount: 3,
      openActionRequiredCount: 2,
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
      lastActivityAtMs: 900,
    });
    const fePending = makeItem({
      workspaceId: "ws_fe_pool",
      title: "Checkout Drawer Polish",
      owner: null,
      pendingTeam: {
        teamId: "fe",
        handoffId: "hf_2",
        status: "handed_off",
        fromOwnerId: "alice",
        fromOwnerName: "Alice",
        fromTeamId: "be",
        assignedAt: "2026-11-28T10:05:00.000Z",
      },
      lastActivityAtMs: 800,
    });
    const carolOwned = makeItem({
      workspaceId: "ws_carol",
      title: "E2E Smoke Suite",
      owner: makeMemberOwner("carol", "Carol"),
      lastActivityAtMs: 700,
    });
    const plainUnclaimed = makeItem({
      workspaceId: "ws_plain_unclaimed",
      title: "Orphan Branch",
      owner: null,
      lastActivityAtMs: 600,
    });

    const membersByHost = new Map<string, readonly TeamMemberProfile[]>([
      [
        "srv_local",
        [
          { id: "carol", name: "Carol", email: "carol@team.local", teams: ["QA"], enabled: true },
          { id: "alice", name: "Alice", email: "alice@team.local", teams: ["be"], enabled: true },
        ],
      ],
    ]);

    expect(resolveMemberTeams("carol", membersByHost)).toEqual(["qa"]);
    expect(resolveMemberTeams(null, membersByHost)).toEqual([]);

    // Search matches @team:<slug> and team slug
    expect(matchesSidebarSearch(qaPending, "@team:qa")).toBe(true);
    expect(matchesSidebarSearch(qaPending, "qa refund")).toBe(true);
    expect(matchesSidebarSearch(qaPending, "@team:fe")).toBe(false);

    // @mine hits pending-team workspace when actingMember belongs to that team
    expect(matchesQuickFilter(qaPending, "mine", "carol", ["qa"])).toBe(true);
    expect(matchesQuickFilter(fePending, "mine", "carol", ["qa"])).toBe(false);
    expect(matchesQuickFilter(qaPending, "mine", "carol")).toBe(false);
    expect(matchesQuickFilter(qaPending, "mine", null, ["qa"])).toBe(false);
    // changes_requested / openActionRequiredCount also matches attention
    expect(matchesQuickFilter(qaPending, "attention", "carol", ["qa"])).toBe(true);

    const counts = computeQuickFilterCounts(
      [qaPending, fePending, carolOwned, plainUnclaimed],
      "",
      "carol",
      ["qa"],
    );
    expect(counts.mine).toBe(2); // carolOwned + qaPending
    expect(counts.unclaimed).toBe(3); // qaPending + fePending + plainUnclaimed

    const triageCounts = computeMemberTriageCounts(
      [qaPending, fePending, carolOwned],
      "",
      "carol",
      ["qa"],
    );
    expect(triageCounts).toEqual({
      actionableMine: 1,
      unreadMine: 1,
      actionableAll: 1,
      unreadAll: 1,
    });

    // Owner grouping places @team:<slug> headers after mine (member's own teams first) and before plain unclaimed
    const sections = groupSidebarItems({
      items: [fePending, plainUnclaimed, qaPending, carolOwned],
      groupBy: "owner",
      sortBy: "recent",
      actingMemberId: "carol",
      membersByHost,
    });

    expect(
      sections.map((s) => ({ kind: s.kind, title: s.title, teamId: s.teamId ?? null })),
    ).toEqual([
      { kind: "mine", title: "Carol", teamId: null },
      { kind: "team", title: "@team:qa", teamId: "qa" },
      { kind: "team", title: "@team:fe", teamId: "fe" },
      { kind: "unclaimed", title: "Unclaimed", teamId: null },
    ]);

    // Handoff signal helper reads direct fields or falls back to triage.handoff
    expect(resolveWorkspaceHandoffSignal(qaPending)).toMatchObject({
      pendingTeamId: "qa",
      handoffStatus: "changes_requested",
      openAnnotationCount: 3,
      openActionRequiredCount: 2,
      hasChangesRequested: true,
      hasPendingHandoff: true,
    });

    const briefFallbackItem = makeItem({
      workspaceId: "ws_brief_fallback",
      owner: makeMemberOwner("alice", "Alice"),
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        delegatedRunningCount: 0,
        totalActionableCount: 0,
        topUrgencyBadge: null,
        cacheWarmth: null,
        budgetStatus: null,
        handoff: {
          workspaceId: "ws_brief_fallback",
          previousOwnerId: "carol",
          previousOwnerName: "Carol",
          currentOwnerId: "alice",
          currentOwnerName: "Alice",
          assignedAt: "2026-11-28T11:00:00.000Z",
          branch: "feat/refund",
          isDirty: false,
          dirtyFileCount: 0,
          lastTurnAt: null,
          lastTurnOwnerName: null,
          promptPreview: null,
          resultSummary: null,
          changedFiles: null,
          toolCallCount: 0,
          prUrl: null,
          stopKind: null,
          asksUser: false,
          blockingSummary: null,
          status: "handed_off",
          openAnnotationCount: 2,
          openActionRequiredCount: 1,
        },
      },
    });
    expect(resolveWorkspaceHandoffSignal(briefFallbackItem)).toMatchObject({
      pendingTeamId: null,
      handoffStatus: "handed_off",
      openAnnotationCount: 2,
      openActionRequiredCount: 1,
      hasChangesRequested: false,
      hasPendingHandoff: true,
    });
  });

  it("groups items by normalized label with unlabelled bucket at the end", () => {
    const bugWs = makeItem({
      workspaceId: "ws_bug",
      labels: ["Bug", "  bug  ", "Urgent"],
    });
    const featWs = makeItem({
      workspaceId: "ws_feat",
      labels: ["feature"],
    });
    const plainWs = makeItem({
      workspaceId: "ws_plain",
      labels: ["   "],
    });

    const sections = groupSidebarItems({
      items: [plainWs, featWs, bugWs],
      groupBy: "label",
      sortBy: "recent",
      actingMemberId: null,
    });

    expect(sections.map((s) => s.id)).toEqual([
      "label:bug",
      "label:feature",
      "label:urgent",
      "label:__unlabelled__",
    ]);
    expect(sections[0]?.items.map((i) => i.workspaceId)).toEqual(["ws_bug"]);
    expect(sections[3]?.items.map((i) => i.workspaceId)).toEqual(["ws_plain"]);
  });

  it("resolves section urgency priority: needs_input > error > unread > running > null", () => {
    const idle = makeItem({ workspaceId: "idle", agentStatus: "idle" });
    const readAsksUser = makeItem({
      workspaceId: "read_asks",
      agentStatus: "idle",
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        delegatedRunningCount: 0,
        stopKind: "asks_user",
        totalActionableCount: 0,
        topUrgencyBadge: null,
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
    });
    const running = makeItem({
      workspaceId: "running",
      agentStatus: "running",
      runningAgentCount: 1,
    });
    const unread = makeItem({
      workspaceId: "unread",
      agentStatus: "idle",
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
    const err = makeItem({ workspaceId: "err", agentStatus: "error" });
    const input = makeItem({ workspaceId: "input", agentStatus: "needs_input" });
    const perm = makeItem({ workspaceId: "perm", agentStatus: "waiting_permission" });

    expect(resolveSectionUrgency([idle, readAsksUser])).toBeNull();
    expect(resolveSectionUrgency([idle, running])).toBe("running");
    expect(resolveSectionUrgency([running, unread])).toBe("unread");
    expect(resolveSectionUrgency([unread, err])).toBe("error");
    expect(resolveSectionUrgency([running, unread, err, input])).toBe("needs_input");
    expect(resolveSectionUrgency([running, unread, err, input, perm])).toBe("waiting_permission");

    const groupedByStatus = groupSidebarItems({
      items: [idle, running, unread, err, input, perm],
      groupBy: "status",
      sortBy: "recent",
      actingMemberId: null,
    });
    expect(groupedByStatus.map((sec) => sec.id)).toEqual([
      "status:waiting_permission",
      "status:needs_input",
      "status:error",
      "status:unread",
      "status:running",
      "status:idle",
    ]);
  });

  it("inverts collapsed section set semantics when collapsedByDefault is enabled", () => {
    const sectionIds = ["project:A", "project:B", "project:C"];

    // Standard mode: stored IDs are collapsed
    const normalSet = resolveCollapsedSectionSet(sectionIds, ["project:B"], false);
    expect(Array.from(normalSet)).toEqual(["project:B"]);

    // Inverted mode: stored IDs are manually expanded, unstored sections are collapsed
    const invertedAllCollapsed = resolveCollapsedSectionSet(sectionIds, [], true);
    expect(Array.from(invertedAllCollapsed).sort()).toEqual([
      "project:A",
      "project:B",
      "project:C",
    ]);

    const invertedOneExpanded = resolveCollapsedSectionSet(sectionIds, ["project:B"], true);
    expect(Array.from(invertedOneExpanded).sort()).toEqual(["project:A", "project:C"]);

    // Collapse all / expand all in inverted mode
    expect(
      computeToggleAllSectionsStoredIds({
        sectionIds,
        storedGroupIds: ["project:B", "other:X"],
        collapsedByDefault: true,
        collapseAll: true,
      }),
    ).toEqual(["other:X"]);

    expect(
      computeToggleAllSectionsStoredIds({
        sectionIds,
        storedGroupIds: ["project:B"],
        collapsedByDefault: true,
        collapseAll: false,
      }),
    ).toEqual(["project:B", "project:A", "project:C"]);
  });

  it("resolves top workspace only for project sections and reuses label palette colors across hosts", () => {
    const topWs = makeItem({
      workspaceId: "ws_top",
      projectName: "Paseo",
      lastActivityAtMs: 1_700_000_050_000,
    });
    const otherWs = makeItem({
      workspaceId: "ws_other",
      projectName: "Paseo",
      lastActivityAtMs: 1_700_000_010_000,
    });
    const projectSections = groupSidebarItems({
      items: [topWs, otherWs],
      groupBy: "project",
      sortBy: "recent",
      actingMemberId: null,
    });
    expect(resolveSectionTopWorkspace(projectSections[0]!)?.workspaceId).toBe("ws_top");

    const ownerSections = groupSidebarItems({
      items: [topWs],
      groupBy: "owner",
      sortBy: "recent",
      actingMemberId: null,
    });
    expect(resolveSectionTopWorkspace(ownerSections[0]!)).toBeNull();

    const labelColorsByHost = new Map<string, Map<string, IdentityColorName>>([
      ["srv_a", new Map<string, IdentityColorName>([["priority:p1", "red"]])],
      [
        "srv_b",
        new Map<string, IdentityColorName>([
          ["priority:p1", "sky"],
          ["qa", "amber"],
        ]),
      ],
    ]);

    // Prefers item host palette before falling back to other hosts
    const hitA = resolveSectionLabelPaletteColor({
      labelName: "Priority:P1",
      hostIds: ["srv_a"],
      labelColorsByHost,
      isDark: true,
    });
    expect(hitA?.color).toBe("red");
    expect(hitA?.foreground).toBe(resolveIdentityForeground("red", true));

    const hitFallback = resolveSectionLabelPaletteColor({
      labelName: "qa",
      hostIds: ["srv_a"],
      labelColorsByHost,
      isDark: false,
    });
    expect(hitFallback?.color).toBe("amber");
    expect(hitFallback?.foreground).toBe(resolveIdentityForeground("amber", false));

    expect(
      resolveSectionLabelPaletteColor({
        labelName: "unconfigured-tag",
        hostIds: ["srv_a"],
        labelColorsByHost,
        isDark: true,
      }),
    ).toBeNull();
  });

  it("extracts dedicated Pinned section across all groupBy modes ordered by pinnedOrder", () => {
    const a = makeItem({
      workspaceId: "ws_a",
      pinned: true,
      projectName: "Alpha",
      owner: makeMemberOwner("alice", "Alice"),
      lastActivityAtMs: 1_700_000_010_000,
    });
    const b = makeItem({
      workspaceId: "ws_b",
      pinned: true,
      projectName: "Beta",
      owner: makeMemberOwner("bob", "Bob"),
      lastActivityAtMs: 1_700_000_020_000,
    });
    const c = makeItem({
      workspaceId: "ws_c",
      pinned: false,
      projectName: "Gamma",
      owner: makeMemberOwner("alice", "Alice"),
      lastActivityAtMs: 1_700_000_030_000,
    });

    const modes = ["owner", "bot", "project", "host", "pr", "status", "label", "none"] as const;
    for (const groupBy of modes) {
      const sections = groupSidebarItems({
        items: [a, b, c],
        groupBy,
        sortBy: "recent",
        actingMemberId: null,
        pinnedOrder: [makeWorkspaceKey("srv_local", "ws_a"), makeWorkspaceKey("srv_local", "ws_b")],
      });
      expect(sections[0]?.id).toBe("pinned");
      expect(sections[0]?.kind).toBe("pinned");
      expect(sections[0]?.items.map((i) => i.workspaceId)).toEqual(["ws_a", "ws_b"]);
      const unpinnedIds = sections.slice(1).flatMap((s) => s.items.map((i) => i.workspaceId));
      expect(unpinnedIds).toEqual(["ws_c"]);
    }
  });

  it("supports applyStoredOrder, moveKey, and mergeVisibleOrder preserving filtered-out slots", () => {
    expect(applyStoredOrder(["a", "b", "c", "d"], ["c", "a", "z"])).toEqual(["c", "a", "b", "d"]);
    expect(moveKey(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(moveKey(["a", "b", "c"], "a", "b", "after")).toEqual(["b", "a", "c"]);

    // Hidden item "b" and "d" keep their relative slots around visible ["a", "c", "e"] reordered to ["e", "a", "c"]
    const merged = mergeVisibleOrder(["a", "b", "c", "d", "e"], ["e", "a", "c"]);
    expect(merged).toEqual(["e", "b", "a", "d", "c"]);
  });

  it("applies workspaceOrder per section only when manualOrder is enabled", () => {
    const a = makeItem({
      workspaceId: "ws_a",
      projectId: "proj_1",
      projectName: "Repo",
      lastActivityAtMs: 1_700_000_010_000,
    });
    const b = makeItem({
      workspaceId: "ws_b",
      projectId: "proj_1",
      projectName: "Repo",
      lastActivityAtMs: 1_700_000_030_000,
    });
    const c = makeItem({
      workspaceId: "ws_c",
      projectId: "proj_1",
      projectName: "Repo",
      lastActivityAtMs: 1_700_000_020_000,
    });

    const autoSections = groupSidebarItems({
      items: [a, b, c],
      groupBy: "project",
      sortBy: "recent",
      actingMemberId: null,
      manualOrder: false,
      workspaceOrder: {
        "project:Repo": [
          makeWorkspaceKey("srv_local", "ws_a"),
          makeWorkspaceKey("srv_local", "ws_c"),
        ],
      },
    });
    expect(autoSections[0]?.items.map((i) => i.workspaceId)).toEqual(["ws_b", "ws_c", "ws_a"]);

    const manualSections = groupSidebarItems({
      items: [a, b, c],
      groupBy: "project",
      sortBy: "recent",
      actingMemberId: null,
      manualOrder: true,
      workspaceOrder: {
        "project:Repo": [
          makeWorkspaceKey("srv_local", "ws_a"),
          makeWorkspaceKey("srv_local", "ws_c"),
        ],
      },
    });
    expect(manualSections[0]?.items.map((i) => i.workspaceId)).toEqual(["ws_a", "ws_c", "ws_b"]);
  });

  it("applies sectionOrder per groupBy while keeping pinned section first and appending new sections", () => {
    const runningItem = makeItem({
      workspaceId: "ws_run",
      agentStatus: "running",
      pinned: false,
    });
    const idleItem = makeItem({
      workspaceId: "ws_idle",
      agentStatus: "idle",
      pinned: false,
    });
    const errorItem = makeItem({
      workspaceId: "ws_err",
      agentStatus: "error",
      pinned: false,
    });
    const pinnedItem = makeItem({
      workspaceId: "ws_pin",
      agentStatus: "idle",
      pinned: true,
    });

    const defaultSections = groupSidebarItems({
      items: [runningItem, idleItem, errorItem, pinnedItem],
      groupBy: "status",
      sortBy: "recent",
      actingMemberId: null,
    });
    expect(defaultSections.map((s) => s.id)).toEqual([
      "pinned",
      "status:error",
      "status:running",
      "status:idle",
    ]);

    const reorderedSections = groupSidebarItems({
      items: [runningItem, idleItem, errorItem, pinnedItem],
      groupBy: "status",
      sortBy: "recent",
      actingMemberId: null,
      sectionOrder: {
        status: ["status:idle", "status:running"],
      },
    });
    expect(reorderedSections.map((s) => s.id)).toEqual([
      "pinned",
      "status:idle",
      "status:running",
      "status:error",
    ]);
  });

  it("computeSidebarFilterSummary computes counts, triage, secondary alerts, and filtered items in one pass", () => {
    const aliceMine = makeItem({
      workspaceId: "ws_mine",
      title: "Auth migration",
      owner: makeMemberOwner("alice", "Alice"),
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 2,
        delegatedRunningCount: 0,
        totalActionableCount: 1,
        topUrgencyBadge: { kind: "unread", tone: "accent", count: 2 },
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
    });
    const teamPending = makeItem({
      workspaceId: "ws_team",
      title: "Auth button",
      owner: null,
      pendingTeam: {
        teamId: "qa",
        handoffId: "hf_qa",
        status: "handed_off",
        fromOwnerId: "bob",
        fromOwnerName: "Bob",
        fromTeamId: "fe",
        assignedAt: "2026-11-28T10:00:00.000Z",
      },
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
    const unclaimedClean = makeItem({
      workspaceId: "ws_unclaimed",
      title: "Billing cleanup",
      owner: null,
    });
    const botItem = makeItem({
      workspaceId: "ws_bot",
      title: "Auth nightly bot",
      owner: createSystemBotOwnerMetadata("CI Bot"),
    });

    const allItems = [aliceMine, teamPending, unclaimedClean, botItem];
    const summary = computeSidebarFilterSummary({
      items: allItems,
      searchQuery: "auth",
      quickFilter: "mine",
      actingMemberId: "alice",
      actingMemberTeams: ["qa"],
      matchesExtraFilter: (item) => item.workspaceId !== "ws_bot",
    });

    expect(summary.filterCounts).toEqual(
      computeQuickFilterCounts(allItems, "auth", "alice", ["qa"]),
    );
    expect(summary.memberTriageCounts).toEqual(
      computeMemberTriageCounts(allItems, "auth", "alice", ["qa"]),
    );
    expect(summary.secondaryAlertCount).toBe(
      computeSecondaryAlertCount(allItems, "auth", "alice", ["qa"]),
    );
    expect(summary.filteredItems.map((it) => it.workspaceId)).toEqual(["ws_mine", "ws_team"]);
  });

  it("sorts recent mode by lastInteractionAtMs ahead of lastActivityAtMs and falls back when omitted", () => {
    const backgroundBusy = makeItem({
      workspaceId: "ws_bg_busy",
      lastActivityAtMs: 900,
      lastInteractionAtMs: 200,
    });
    const humanActive = makeItem({
      workspaceId: "ws_human",
      lastActivityAtMs: 300,
      lastInteractionAtMs: 600,
    });
    const legacyFallback = makeItem({
      workspaceId: "ws_legacy",
      lastActivityAtMs: 450,
    });

    expect(
      sortSidebarItems([backgroundBusy, humanActive, legacyFallback], "recent").map(
        (i) => i.workspaceId,
      ),
    ).toEqual(["ws_human", "ws_legacy", "ws_bg_busy"]);
  });

  it("resolves dispatched bot attribution across 4 tiers, tie-breaks deterministically, and enforces privacy", () => {
    const catalog = new Map([
      [
        "bot-a",
        {
          botId: "bot-a",
          name: "Release Conductor",
          shortName: "RC",
          color: "indigo" as const,
          scope: "team" as const,
          ownerMemberId: "alice",
          teamSlug: null,
        },
      ],
      [
        "bot-b",
        {
          botId: "bot-b",
          name: "QA Triage",
          shortName: "QA",
          color: "emerald" as const,
          scope: "team" as const,
          ownerMemberId: "alice",
          teamSlug: null,
        },
      ],
    ]);

    // Active agent overrides initial bot; initial bot moves to otherBots
    const activeOverrides = resolveWorkspaceBotAttribution({
      owner: makeMemberOwner("alice", "Alice"),
      metadataBot: {
        botId: "bot-a",
        botName: "Old Name",
        botScope: "team",
        ownerMemberId: "alice",
        dispatchedAt: "2026-12-01T00:00:00.000Z",
        source: "create_workspace",
      },
      serverBrief: {
        workspaceId: "ws_1",
        participants: [
          {
            botId: "bot-b",
            hasActiveAgent: true,
            activeAgentLastActivityAt: "2026-12-01T05:00:00.000Z",
            hasActiveTask: false,
            activeTaskUpdatedAt: null,
            firstSeenAt: "2026-12-01T04:00:00.000Z",
            lastActivityAt: "2026-12-01T05:00:00.000Z",
            isDeleted: false,
          },
        ],
      },
      botCatalogById: catalog,
      catalogKnown: true,
      actingMemberId: "alice",
    })!;
    expect(activeOverrides.primaryBotId).toBe("bot-b");
    expect(activeOverrides.otherBots.map((b) => [b.botId, b.name, b.isInitial])).toEqual([
      ["bot-a", "Release Conductor", true],
    ]);

    // Equal activeAgentLastActivityAt breaks ties by isInitial -> firstSeenAtMs ASC -> botId ASC
    const tiedActive = resolveWorkspaceBotAttribution({
      owner: makeMemberOwner("alice", "Alice"),
      metadataBot: {
        botId: "bot-a",
        botScope: "team",
        ownerMemberId: "alice",
        dispatchedAt: "2026-12-01T00:00:00.000Z",
        source: "create_workspace",
      },
      serverBrief: {
        workspaceId: "ws_2",
        participants: [
          {
            botId: "bot-b",
            hasActiveAgent: true,
            activeAgentLastActivityAt: "2026-12-01T05:00:00.000Z",
            hasActiveTask: false,
            activeTaskUpdatedAt: null,
            firstSeenAt: "2026-12-01T01:00:00.000Z",
            lastActivityAt: "2026-12-01T05:00:00.000Z",
            isDeleted: false,
          },
          {
            botId: "bot-a",
            hasActiveAgent: true,
            activeAgentLastActivityAt: "2026-12-01T05:00:00.000Z",
            hasActiveTask: false,
            activeTaskUpdatedAt: null,
            firstSeenAt: "2026-12-01T00:00:00.000Z",
            lastActivityAt: "2026-12-01T05:00:00.000Z",
            isDeleted: false,
          },
        ],
      },
      botCatalogById: catalog,
      catalogKnown: true,
      actingMemberId: "alice",
    })!;
    expect(tiedActive.primaryBotId).toBe("bot-a");

    // Active task supersedes inactive initial bot; inactive workspace falls back to initial bot
    const taskWins = resolveWorkspaceBotAttribution({
      owner: makeMemberOwner("alice", "Alice"),
      metadataBot: {
        botId: "bot-a",
        botScope: "team",
        ownerMemberId: "alice",
        dispatchedAt: "2026-12-01T00:00:00.000Z",
        source: "dispatch",
      },
      serverBrief: {
        workspaceId: "ws_3",
        participants: [
          {
            botId: "bot-b",
            hasActiveAgent: false,
            activeAgentLastActivityAt: null,
            hasActiveTask: true,
            activeTaskUpdatedAt: "2026-12-01T06:00:00.000Z",
            firstSeenAt: "2026-12-01T02:00:00.000Z",
            lastActivityAt: "2026-12-01T06:00:00.000Z",
            isDeleted: false,
          },
        ],
      },
      botCatalogById: catalog,
      catalogKnown: true,
      actingMemberId: "bob",
    })!;
    expect(taskWins.primaryBotId).toBe("bot-b");

    const fallbackInitial = resolveWorkspaceBotAttribution({
      owner: makeMemberOwner("alice", "Alice"),
      metadataBot: {
        botId: "bot-a",
        botScope: "team",
        ownerMemberId: "alice",
        dispatchedAt: "2026-12-01T00:00:00.000Z",
        source: "dispatch",
      },
      serverBrief: {
        workspaceId: "ws_4",
        participants: [
          {
            botId: "bot-b",
            hasActiveAgent: false,
            activeAgentLastActivityAt: null,
            hasActiveTask: false,
            activeTaskUpdatedAt: null,
            firstSeenAt: "2026-12-01T02:00:00.000Z",
            lastActivityAt: "2026-12-01T06:00:00.000Z",
            isDeleted: false,
          },
        ],
      },
      botCatalogById: catalog,
      catalogKnown: true,
      actingMemberId: "bob",
    })!;
    expect(fallbackInitial.primaryBotId).toBe("bot-a");

    // Personal bot metadata is hidden from teammates (fail-closed)
    expect(
      resolveWorkspaceBotAttribution({
        owner: makeMemberOwner("alice", "Alice"),
        metadataBot: {
          botId: "alice-secret",
          botName: "Alice Secret",
          botScope: "personal",
          ownerMemberId: "alice",
          dispatchedAt: "2026-12-01T00:00:00.000Z",
          source: "dispatch",
        },
        catalogKnown: true,
        actingMemberId: "bob",
      }),
    ).toBeNull();

    // Legacy metadata lacking botScope fails closed when not in catalog or serverBrief
    expect(
      resolveWorkspaceBotAttribution({
        owner: makeMemberOwner("alice", "Alice"),
        metadataBot: {
          botId: "unknown-legacy",
          dispatchedAt: "2026-12-01T00:00:00.000Z",
          source: "dispatch",
        },
        catalogKnown: true,
        actingMemberId: "bob",
      }),
    ).toBeNull();
  });

  it("groups by dispatched bot without duplicate rows, orders deleted/system/manual tail, unifies quickFilter bot, and indexes bot search tokens", () => {
    const wsActive = makeItem({
      workspaceId: "ws_active",
      owner: makeMemberOwner("alice", "Alice"),
      botAttribution: resolveWorkspaceBotAttribution({
        owner: makeMemberOwner("alice", "Alice"),
        metadataBot: {
          botId: "bot-a",
          botName: "Alpha Bot",
          botShortName: "AB",
          botScope: "team",
          ownerMemberId: "alice",
          dispatchedAt: "2026-12-01T00:00:00.000Z",
          source: "create_workspace",
        },
        serverBrief: {
          workspaceId: "ws_active",
          participants: [
            {
              botId: "bot-b",
              botName: "Beta Bot",
              botShortName: "BB",
              hasActiveAgent: true,
              activeAgentLastActivityAt: "2026-12-01T03:00:00.000Z",
              hasActiveTask: false,
              activeTaskUpdatedAt: null,
              firstSeenAt: "2026-12-01T01:00:00.000Z",
              lastActivityAt: "2026-12-01T03:00:00.000Z",
              isDeleted: false,
            },
          ],
        },
        catalogKnown: false,
        actingMemberId: "alice",
      }),
    });
    const wsDeleted = makeItem({
      workspaceId: "ws_del",
      owner: makeMemberOwner("alice", "Alice"),
      botAttribution: resolveWorkspaceBotAttribution({
        owner: makeMemberOwner("alice", "Alice"),
        serverBrief: {
          workspaceId: "ws_del",
          participants: [
            {
              botId: "bot-old",
              botName: "Old Bot",
              hasActiveAgent: false,
              activeAgentLastActivityAt: null,
              hasActiveTask: false,
              activeTaskUpdatedAt: null,
              firstSeenAt: "2026-11-01T00:00:00.000Z",
              lastActivityAt: "2026-11-01T00:00:00.000Z",
              isDeleted: true,
            },
          ],
        },
        catalogKnown: true,
        actingMemberId: "alice",
      }),
    });
    const wsSys = makeItem({
      workspaceId: "ws_sys",
      owner: {
        id: "system-bot",
        name: "System Bot",
        email: "bot@acme.dev",
        kind: "bot",
        assignedAt: "2026-12-01T00:00:00.000Z",
      },
      botAttribution: {
        primaryBotId: null,
        primaryBot: null,
        otherBots: [],
        allBots: [],
        isSystemBotFallback: true,
      },
    });
    const wsManual = makeItem({
      workspaceId: "ws_manual",
      owner: makeMemberOwner("bob", "Bob"),
      botAttribution: null,
    });

    const sections = groupSidebarItems({
      items: [wsManual, wsSys, wsDeleted, wsActive],
      groupBy: "bot",
      sortBy: "recent",
      actingMemberId: "alice",
    });

    expect(sections.map((s) => s.id)).toEqual([
      "bot:bot-b",
      "bot:bot-old",
      `bot:${SIDEBAR_BOT_SYSTEM_KEY}`,
      `bot:${SIDEBAR_BOT_MANUAL_KEY}`,
    ]);
    expect(sections.map((s) => s.kind)).toEqual([
      "dispatched_bot",
      "dispatched_bot",
      "dispatched_bot",
      "manual_no_bot",
    ]);
    // Every workspace renders strictly once
    expect(sections.flatMap((s) => s.items.map((i) => i.workspaceId))).toHaveLength(4);

    // Unified quickFilter: "bot" includes both dispatched team bot and system-bot
    expect(matchesQuickFilter(wsActive, "bot", "alice")).toBe(true);
    expect(matchesQuickFilter(wsSys, "bot", "alice")).toBe(true);
    expect(matchesQuickFilter(wsManual, "bot", "alice")).toBe(false);

    // Search tokens cover bot:<id>, bot name, and shortName
    expect(matchesSidebarSearch(wsActive, "bot:bot-a")).toBe(true);
    expect(matchesSidebarSearch(wsActive, "alpha")).toBe(true);
    expect(matchesSidebarSearch(wsActive, "bb")).toBe(true);
  });

  it("enforces fail-closed isMetaBotVisibleToActor and authoritative botCatalog gating in resolveWorkspaceBotAttribution (HIGH-1)", () => {
    const missingScopeMeta = {
      botId: "legacy-no-scope",
      botName: "Legacy Bot",
      dispatchedAt: "2026-12-01T08:00:00.000Z",
      source: "dispatch" as const,
    };
    const personalMeta = {
      botId: "alice-personal",
      botName: "Alice Helper",
      botScope: "personal" as const,
      ownerMemberId: "alice",
      dispatchedAt: "2026-12-01T08:00:00.000Z",
      source: "create_workspace" as const,
    };
    const staleTeamMeta = {
      botId: "narrowed-bot",
      botName: "Narrowed Bot",
      botShortName: "Nrw",
      botScope: "team" as const,
      ownerMemberId: "alice",
      teamSlug: "release",
      dispatchedAt: "2026-12-01T08:00:00.000Z",
      source: "create_workspace" as const,
    };
    const openTeamMeta = {
      botId: "open-team-bot",
      botName: "Open Bot",
      botScope: "team" as const,
      ownerMemberId: "alice",
      teamSlug: null,
      dispatchedAt: "2026-12-01T08:00:00.000Z",
      source: "dispatch" as const,
    };

    // Missing botScope always fails closed
    expect(isMetaBotVisibleToActor(missingScopeMeta, "alice", ["release"])).toBe(false);
    expect(isMetaBotVisibleToActor(personalMeta, null, [])).toBe(false);
    expect(isMetaBotVisibleToActor(personalMeta, "bob", ["release"])).toBe(false);
    expect(isMetaBotVisibleToActor(personalMeta, "alice", [])).toBe(true);
    expect(isMetaBotVisibleToActor(staleTeamMeta, "bob", ["infra"])).toBe(false);
    expect(isMetaBotVisibleToActor(staleTeamMeta, "carol", ["release"])).toBe(true);
    expect(isMetaBotVisibleToActor(openTeamMeta, "bob", ["infra"])).toBe(true);

    // team -> personal narrowed bot: stale metadata still claims botScope="team",
    // but authoritative catalogKnown=true omits it -> teammate MUST NOT see it.
    expect(
      resolveWorkspaceBotAttribution({
        owner: null,
        metadataBot: staleTeamMeta,
        serverBrief: null,
        botCatalogById: new Map(),
        catalogKnown: true,
        actingMemberId: "carol",
        actingMemberTeams: ["release"],
      }),
    ).toBeNull();

    // Deleted private bot with stale metadata while catalogKnown=true -> dropped.
    expect(
      resolveWorkspaceBotAttribution({
        owner: null,
        metadataBot: personalMeta,
        serverBrief: null,
        botCatalogById: new Map(),
        catalogKnown: true,
        actingMemberId: "alice",
        actingMemberTeams: ["release"],
      }),
    ).toBeNull();

    // Live visible bot with bot_create_workspace-only (no tasks/serverBrief, present in botCatalog) -> visible.
    const liveOnly = resolveWorkspaceBotAttribution({
      owner: null,
      metadataBot: staleTeamMeta,
      serverBrief: null,
      botCatalogById: new Map([
        [
          "narrowed-bot",
          {
            botId: "narrowed-bot",
            name: "Narrowed Bot",
            shortName: "Nrw",
            scope: "team",
            ownerMemberId: "alice",
            teamSlug: "release",
          },
        ],
      ]),
      catalogKnown: true,
      actingMemberId: "carol",
      actingMemberTeams: ["release"],
    });
    expect(liveOnly?.primaryBotId).toBe("narrowed-bot");

    // Legacy daemon (catalogKnown=false): falls back to fail-closed isMetaBotVisibleToActor.
    expect(
      resolveWorkspaceBotAttribution({
        owner: null,
        metadataBot: staleTeamMeta,
        serverBrief: null,
        botCatalogById: null,
        catalogKnown: false,
        actingMemberId: "carol",
        actingMemberTeams: ["release"],
      })?.primaryBotId,
    ).toBe("narrowed-bot");
    expect(
      resolveWorkspaceBotAttribution({
        owner: null,
        metadataBot: missingScopeMeta,
        serverBrief: null,
        botCatalogById: null,
        catalogKnown: false,
        actingMemberId: "carol",
        actingMemberTeams: ["release"],
      }),
    ).toBeNull();
  });

  it("reverses item order under sortDirection='desc' while keeping sortDirection='asc' identical to default", () => {
    const alice = makeMemberOwner("alice", "Alice");
    const wsA = makeItem({
      workspaceId: "ws_a",
      title: "Alpha",
      projectName: "Repo",
      owner: alice,
      createdAtMs: 1_000,
      lastActivityAtMs: 2_000,
      lastInteractionAtMs: 2_000,
    });
    const wsB = makeItem({
      workspaceId: "ws_b",
      title: "Beta",
      projectName: "Repo",
      owner: alice,
      createdAtMs: 3_000,
      lastActivityAtMs: 5_000,
      lastInteractionAtMs: 5_000,
    });
    const wsC = makeItem({
      workspaceId: "ws_c",
      title: "Gamma",
      projectName: "Repo",
      owner: alice,
      createdAtMs: 2_000,
      lastActivityAtMs: 3_500,
      lastInteractionAtMs: 3_500,
    });
    const items = [wsA, wsB, wsC];

    for (const sortBy of ["recent", "name", "newest"] as const) {
      const defaultOrder = sortSidebarItems(items, sortBy).map((i) => i.workspaceId);
      const ascOrder = sortSidebarItems(items, sortBy, "asc").map((i) => i.workspaceId);
      const descOrder = sortSidebarItems(items, sortBy, "desc").map((i) => i.workspaceId);
      expect(ascOrder).toEqual(defaultOrder);
      expect(descOrder).toEqual([...defaultOrder].reverse());
    }

    const groupedAsc = groupSidebarItems({
      items,
      groupBy: "owner",
      sortBy: "name",
      sortDirection: "asc",
      actingMemberId: "alice",
    });
    const groupedDesc = groupSidebarItems({
      items,
      groupBy: "owner",
      sortBy: "name",
      sortDirection: "desc",
      actingMemberId: "alice",
    });
    expect(groupedAsc[0]?.items.map((i) => i.workspaceId)).toEqual(["ws_a", "ws_b", "ws_c"]);
    expect(groupedDesc[0]?.items.map((i) => i.workspaceId)).toEqual(["ws_c", "ws_b", "ws_a"]);

    const pinnedItems = [
      makeItem({ ...wsA, pinned: true }),
      makeItem({ ...wsB, pinned: true }),
      makeItem({ ...wsC, pinned: true }),
    ];
    expect(
      buildPinnedSection(pinnedItems, "recent", undefined, "asc").pinnedSection?.items.map(
        (i) => i.workspaceId,
      ),
    ).toEqual(["ws_b", "ws_c", "ws_a"]);
    expect(
      buildPinnedSection(pinnedItems, "recent", undefined, "desc").pinnedSection?.items.map(
        (i) => i.workspaceId,
      ),
    ).toEqual(["ws_a", "ws_c", "ws_b"]);

    const treeDesc = buildProjectGroupTree({
      items,
      groupsDoc: { groups: [], membership: {}, projectOrder: [] },
      sortBy: "newest",
      sortDirection: "desc",
    });
    expect(treeDesc.ungroupedProjects[0]?.items.map((i) => i.workspaceId)).toEqual([
      "ws_a",
      "ws_c",
      "ws_b",
    ]);
  });

  it("keeps pinned items ahead of unpinned under sortDirection='desc' and reverses across all groupBy modes and manualOrder fallback", () => {
    const alice = makeMemberOwner("alice", "Alice");
    const pinnedA = makeItem({
      workspaceId: "p_a",
      title: "Pinned Alpha",
      pinned: true,
      owner: alice,
      createdAtMs: 1_000,
      lastActivityAtMs: 1_000,
      lastInteractionAtMs: 1_000,
    });
    const pinnedZ = makeItem({
      workspaceId: "p_z",
      title: "Pinned Zeta",
      pinned: true,
      owner: alice,
      createdAtMs: 2_000,
      lastActivityAtMs: 2_000,
      lastInteractionAtMs: 2_000,
    });
    const unpinnedB = makeItem({
      workspaceId: "u_b",
      title: "Unpinned Beta",
      pinned: false,
      owner: alice,
      createdAtMs: 3_000,
      lastActivityAtMs: 3_000,
      lastInteractionAtMs: 3_000,
    });
    const unpinnedY = makeItem({
      workspaceId: "u_y",
      title: "Unpinned Yonder",
      pinned: false,
      owner: alice,
      createdAtMs: 4_000,
      lastActivityAtMs: 4_000,
      lastInteractionAtMs: 4_000,
    });

    const mixedDesc = sortSidebarItems([unpinnedB, pinnedA, unpinnedY, pinnedZ], "name", "desc");
    expect(mixedDesc.map((i) => i.workspaceId)).toEqual(["p_z", "p_a", "u_y", "u_b"]);

    // groupBy: "none" (flat)
    const flatAsc = groupSidebarItems({
      items: [unpinnedB, unpinnedY],
      groupBy: "none",
      sortBy: "name",
      sortDirection: "asc",
      actingMemberId: "alice",
    });
    const flatDesc = groupSidebarItems({
      items: [unpinnedB, unpinnedY],
      groupBy: "none",
      sortBy: "name",
      sortDirection: "desc",
      actingMemberId: "alice",
    });
    expect(flatAsc[0]?.items.map((i) => i.workspaceId)).toEqual(["u_b", "u_y"]);
    expect(flatDesc[0]?.items.map((i) => i.workspaceId)).toEqual(["u_y", "u_b"]);

    // groupBy: "bot" (dispatched bot, system bot, and manual)
    const bot1 = makeItem({
      workspaceId: "b_1",
      title: "Alpha",
      hostId: "h1",
      labels: ["Bug"],
      agentStatus: "idle",
      owner: alice,
      botAttribution: {
        primaryBotId: "bot-a",
        primaryBot: {
          botId: "bot-a",
          name: "Bot A",
          isInitial: true,
          hasActiveAgent: false,
          hasActiveTask: false,
          activeAtMs: 0,
          firstSeenAtMs: 1_000,
          lastActivityAtMs: 1_000,
        },
        otherBots: [],
        allBots: [],
        isSystemBotFallback: false,
      },
    });
    const bot2 = makeItem({
      ...bot1,
      workspaceId: "b_2",
      title: "Beta",
    });
    const sys1 = makeItem({
      workspaceId: "s_1",
      title: "Sys A",
      owner: createSystemBotOwnerMetadata(),
      botAttribution: {
        primaryBotId: null,
        primaryBot: null,
        otherBots: [],
        allBots: [],
        isSystemBotFallback: true,
      },
    });
    const sys2 = makeItem({
      ...sys1,
      workspaceId: "s_2",
      title: "Sys B",
    });
    const man1 = makeItem({
      workspaceId: "m_1",
      title: "Man A",
      owner: alice,
      botAttribution: null,
    });
    const man2 = makeItem({
      workspaceId: "m_2",
      title: "Man B",
      owner: alice,
      botAttribution: null,
    });

    const botDesc = groupSidebarItems({
      items: [bot1, bot2, sys1, sys2, man1, man2],
      groupBy: "bot",
      sortBy: "name",
      sortDirection: "desc",
      actingMemberId: "alice",
    });
    expect(botDesc.find((s) => s.id === "bot:bot-a")?.items.map((i) => i.workspaceId)).toEqual([
      "b_2",
      "b_1",
    ]);
    expect(
      botDesc
        .find((s) => s.id === `bot:${SIDEBAR_BOT_SYSTEM_KEY}`)
        ?.items.map((i) => i.workspaceId),
    ).toEqual(["s_2", "s_1"]);
    expect(
      botDesc
        .find((s) => s.id === `bot:${SIDEBAR_BOT_MANUAL_KEY}`)
        ?.items.map((i) => i.workspaceId),
    ).toEqual(["m_2", "m_1"]);

    // groupBy: "host", "pr", "status", "label"
    for (const groupBy of ["host", "pr", "status", "label"] as const) {
      const secAsc = groupSidebarItems({
        items: [bot1, bot2],
        groupBy,
        sortBy: "name",
        sortDirection: "asc",
        actingMemberId: "alice",
      });
      const secDesc = groupSidebarItems({
        items: [bot1, bot2],
        groupBy,
        sortBy: "name",
        sortDirection: "desc",
        actingMemberId: "alice",
      });
      expect(secAsc[0]?.items.map((i) => i.workspaceId)).toEqual(["b_1", "b_2"]);
      expect(secDesc[0]?.items.map((i) => i.workspaceId)).toEqual(["b_2", "b_1"]);
    }

    // manualOrder: stored key stays ranked first, remaining items follow sortDirection="desc"
    const ws1 = makeItem({ workspaceId: "ws_1", title: "Alpha", owner: alice });
    const ws2 = makeItem({ workspaceId: "ws_2", title: "Beta", owner: alice });
    const ws3 = makeItem({ workspaceId: "ws_3", title: "Gamma", owner: alice });
    const manualDesc = groupSidebarItems({
      items: [ws1, ws2, ws3],
      groupBy: "none",
      sortBy: "name",
      sortDirection: "desc",
      actingMemberId: "alice",
      manualOrder: true,
      workspaceOrder: { flat: [ws2.key] },
    });
    expect(manualDesc[0]?.items.map((i) => i.workspaceId)).toEqual(["ws_2", "ws_3", "ws_1"]);
  });
});
