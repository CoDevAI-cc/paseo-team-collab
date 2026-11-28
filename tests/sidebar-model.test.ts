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
  computeMemberTriageCounts,
  computeQuickFilterCounts,
  computeSecondaryAlertCount,
  groupSidebarItems,
  isWorkspaceRunning,
  makeWorkspaceKey,
  matchesQuickFilter,
  matchesSidebarSearch,
  parseWorkspaceKey,
  requiresTeammateRunningConfirmation,
  resolveWorkspaceRunningState,
  resolveWorkspaceTopUrgencyBadge,
  sortSidebarItems,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";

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
    pinned: overrides.pinned ?? false,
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

  it("supports project, status (running -> needs_input -> error -> idle), and flat grouping modes", () => {
    const items: SidebarWorkspaceItem[] = [
      makeItem({ workspaceId: "ws_idle", projectName: null, agentStatus: "idle" }),
      makeItem({ workspaceId: "ws_err", projectName: "Core", agentStatus: "error" }),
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
      "status:running",
      "status:needs_input",
      "status:error",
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
    expect(flat[0].items).toHaveLength(4);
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
});
