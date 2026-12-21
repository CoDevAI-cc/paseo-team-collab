import { describe, expect, it, vi } from "vitest";
import {
  archiveWorkspaceWithOptions,
  buildMergedPrDismissKey,
  classifyBatchArchiveCandidate,
  evaluateAuthoritativeMergeTransition,
  extractWorkspaceArchiveWarnings,
  filterMergedPrPromptsByNotificationFilter,
  reconcileAuthoritativeMergeTransitions,
  selectIdleOverDaysKeys,
  selectSafeCleanMergedKeys,
  summarizeBatchArchiveSelection,
  verifyWorkspaceArchiveResult,
  type MergedPullRequestPromptCandidate,
  type TrackedPullRequestBaseline,
} from "../shared/batch-archive.js";
import {
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  type ClientNotificationFilter,
} from "../shared/contracts.js";
import type { WorkspaceChangeRequestSummary } from "../shared/forge-links.js";
import { makeWorkspaceKey, type SidebarWorkspaceItem } from "../shared/sidebar-model.js";

function makeAuthoritativePr(
  overrides: Partial<WorkspaceChangeRequestSummary> = {},
): WorkspaceChangeRequestSummary {
  return {
    forgeKind: "gitea",
    number: 88,
    url: "http://gitea.local:3000/acme/paseo/pulls/88",
    title: "Add workspace organizer",
    state: "open",
    checksStatus: "success",
    reviewDecision: "approved",
    hasConflict: false,
    isAuthoritative: true,
    ...overrides,
  };
}

function makeItem(
  overrides: Partial<SidebarWorkspaceItem> & { hostId?: string; workspaceId: string },
): SidebarWorkspaceItem {
  const hostId = overrides.hostId ?? "m4";
  const workspaceId = overrides.workspaceId;
  return {
    key: overrides.key ?? makeWorkspaceKey(hostId, workspaceId),
    hostId,
    workspaceId,
    hostName: "Mac M4",
    teamCollabEnabledOnHost: overrides.teamCollabEnabledOnHost ?? true,
    title: overrides.title ?? workspaceId,
    projectId: "proj_1",
    projectName: "Paseo",
    branch: overrides.branch ?? "feat/organizer",
    cwd: `/worktrees/${workspaceId}`,
    projectKind: overrides.projectKind ?? "git",
    isWorktree: overrides.isWorktree ?? true,
    gitStateKnown: overrides.gitStateKnown ?? true,
    gitDirty: overrides.gitDirty ?? false,
    gitAhead: overrides.gitAhead ?? 0,
    gitBehind: overrides.gitBehind ?? 0,
    owner:
      overrides.owner !== undefined
        ? overrides.owner
        : {
            id: "jerry",
            name: "Jerry",
            email: "jerry@team.local",
            kind: "member",
            assignedAt: "2026-11-28T09:00:00.000Z",
          },
    guard: overrides.guard ?? null,
    usage: overrides.usage ?? null,
    triage: overrides.triage ?? null,
    agentStatus: overrides.agentStatus ?? "idle",
    runningAgentCount: overrides.runningAgentCount ?? 0,
    labels: overrides.labels ?? [],
    createdAtMs: 1_700_000_000_000,
    lastActivityAtMs: overrides.lastActivityAtMs ?? 1_700_000_000_000,
    pinned: overrides.pinned ?? false,
    changeRequest:
      overrides.changeRequest !== undefined
        ? overrides.changeRequest
        : makeAuthoritativePr({ state: "merged" }),
  };
}

describe("shared/batch-archive — lazy authoritative PR merge baseline & batch archive safety guardrails", () => {
  it("silently baselines historical merged PRs on pagination/reconnect and prompts ONLY on live authoritative open/draft -> merged transitions", () => {
    const baselineMap = new Map<string, TrackedPullRequestBaseline>();
    const keyPage2Merged = makeWorkspaceKey("m4", "ws_page2_historical");
    const keyLivePr = makeWorkspaceKey("m4", "ws_live_88");

    // 1. Page 2 historical workspace arrives already merged -> silent baseline, NO prompt!
    const page2Eval = evaluateAuthoritativeMergeTransition(
      baselineMap,
      keyPage2Merged,
      makeAuthoritativePr({
        number: 12,
        url: "http://gitea.local:3000/acme/paseo/pulls/12",
        state: "merged",
      }),
      null,
    );
    expect(page2Eval.shouldPrompt).toBe(false);
    expect(page2Eval.nextBaseline).toEqual({
      url: "http://gitea.local:3000/acme/paseo/pulls/12",
      state: "merged",
    });
    baselineMap.set(keyPage2Merged, page2Eval.nextBaseline!);

    // 2. Non-authoritative fallback (reconnect window) does NOT overwrite or clear baseline!
    const liveOpenEval = evaluateAuthoritativeMergeTransition(
      baselineMap,
      keyLivePr,
      makeAuthoritativePr({ state: "draft" }),
      null,
    );
    expect(liveOpenEval.shouldPrompt).toBe(false);
    baselineMap.set(keyLivePr, liveOpenEval.nextBaseline!);

    const nonAuthFallbackEval = evaluateAuthoritativeMergeTransition(
      baselineMap,
      keyLivePr,
      makeAuthoritativePr({ isAuthoritative: false, state: "unknown" }),
      null,
    );
    expect(nonAuthFallbackEval.shouldPrompt).toBe(false);
    expect(nonAuthFallbackEval.nextBaseline).toEqual({
      url: "http://gitea.local:3000/acme/paseo/pulls/88",
      state: "draft",
    });

    // 3. Same URL transitions draft -> merged online -> triggers prompt!
    const mergedEval = evaluateAuthoritativeMergeTransition(
      baselineMap,
      keyLivePr,
      makeAuthoritativePr({ state: "merged" }),
      null,
    );
    expect(mergedEval.shouldPrompt).toBe(true);
    expect(mergedEval.dismissKey).toBe(
      buildMergedPrDismissKey(keyLivePr, "http://gitea.local:3000/acme/paseo/pulls/88"),
    );

    // 4. Dismissed key suppresses prompt
    const dismissedEval = evaluateAuthoritativeMergeTransition(
      baselineMap,
      keyLivePr,
      makeAuthoritativePr({ state: "merged" }),
      new Set([mergedEval.dismissKey!]),
    );
    expect(dismissedEval.shouldPrompt).toBe(false);

    // 5. Switching to a DIFFERENT PR URL that is already merged baselines silently without prompting
    const differentPrEval = evaluateAuthoritativeMergeTransition(
      baselineMap,
      keyLivePr,
      makeAuthoritativePr({
        number: 99,
        url: "http://gitea.local:3000/acme/paseo/pulls/99",
        state: "merged",
      }),
      null,
    );
    expect(differentPrEval.shouldPrompt).toBe(false);

    // 6. Batch reconciler preserves offline host baselines across reconnects
    const batch = reconcileAuthoritativeMergeTransitions(
      baselineMap,
      [
        makeItem({
          workspaceId: "ws_live_88",
          changeRequest: makeAuthoritativePr({ state: "merged" }),
        }),
      ],
      null,
    );
    expect(batch.promptCandidates.map((c) => c.item.workspaceId)).toEqual(["ws_live_88"]);
    // Offline/unlisted keyPage2Merged remains in nextMap so reconnect won't re-alert
    expect(batch.nextMap.has(keyPage2Merged)).toBe(true);
  });

  it("classifies running workspaces as forbidden, @mine clean hydrated merged worktrees as safe_clean_merged, and flags all 7 risk reasons accurately", () => {
    const safeItem = makeItem({ workspaceId: "ws_safe_1" });
    expect(classifyBatchArchiveCandidate(safeItem, "jerry")).toEqual({
      tier: "safe_clean_merged",
      riskReasons: [],
    });

    // Without actingMemberId, NEVER auto-classified as safe_clean_merged
    expect(classifyBatchArchiveCandidate(safeItem, null)).toEqual({
      tier: "risky_manual",
      riskReasons: ["teammate_owned"],
    });

    // Main running AND delegated subagent running are both strictly forbidden
    const mainRunning = makeItem({
      workspaceId: "ws_running",
      agentStatus: "running",
      runningAgentCount: 1,
    });
    expect(classifyBatchArchiveCandidate(mainRunning, "jerry").tier).toBe("forbidden");

    const delegatedRunning = makeItem({
      workspaceId: "ws_delegated",
      agentStatus: "idle",
      runningAgentCount: 0,
      triage: {
        permissionCount: 0,
        questionCount: 0,
        errorCount: 0,
        liveIssueCount: 0,
        unreadCount: 0,
        delegatedRunningCount: 2,
        totalActionableCount: 0,
        topUrgencyBadge: null,
        cacheWarmth: null,
        handoff: null,
        budgetStatus: null,
      },
    });
    expect(classifyBatchArchiveCandidate(delegatedRunning, "jerry").tier).toBe("forbidden");

    // Non-authoritative PR fallback must NOT pass as merged
    const fallbackPrItem = makeItem({
      workspaceId: "ws_fallback_pr",
      changeRequest: makeAuthoritativePr({ state: "merged", isAuthoritative: false }),
    });
    expect(classifyBatchArchiveCandidate(fallbackPrItem, "jerry")).toEqual({
      tier: "risky_manual",
      riskReasons: ["unmerged_or_no_pr"],
    });

    // Unhydrated gitRuntime (gitStateKnown: false), dirty, ahead > 0, unclaimed, shared_git_checkout
    const multiRiskGit = makeItem({
      workspaceId: "ws_risky_all",
      owner: null,
      teamCollabEnabledOnHost: true,
      gitStateKnown: false,
      gitDirty: true,
      gitAhead: 3,
      projectKind: "git",
      isWorktree: false,
      changeRequest: null,
    });
    expect(classifyBatchArchiveCandidate(multiRiskGit, "jerry")).toEqual({
      tier: "risky_manual",
      riskReasons: [
        "unknown_git_state",
        "dirty_worktree",
        "unpushed_commits",
        "unclaimed_workspace",
        "unmerged_or_no_pr",
        "shared_git_checkout",
      ],
    });

    // Non-git directory workspace does NOT trigger shared_git_checkout even when isWorktree === false
    const nonGitDir = makeItem({
      workspaceId: "ws_dir",
      projectKind: "directory",
      isWorktree: false,
    });
    expect(
      classifyBatchArchiveCandidate(nonGitDir, "jerry").riskReasons.includes("shared_git_checkout"),
    ).toBe(false);
    expect(classifyBatchArchiveCandidate(nonGitDir, "jerry").tier).toBe("safe_clean_merged");
  });

  it("preselects only @mine safe_clean_merged keys, hard-filters running items on summary, and verifies archive() return payloads", () => {
    const wsSafe = makeItem({ workspaceId: "ws_safe" });
    const wsRunning = makeItem({
      workspaceId: "ws_running",
      agentStatus: "running",
      runningAgentCount: 1,
    });
    const wsUnknownGit = makeItem({
      workspaceId: "ws_unhydrated",
      gitStateKnown: false,
    });
    const wsTeammate = makeItem({
      workspaceId: "ws_alice",
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@team.local",
        kind: "member",
        assignedAt: "2026-11-28T09:00:00.000Z",
      },
    });

    const allItems = [wsSafe, wsRunning, wsUnknownGit, wsTeammate];

    // Quick preselect picks ONLY @jerry's hydrated clean merged non-running workspace
    expect(selectSafeCleanMergedKeys(allItems, "jerry")).toEqual([wsSafe.key]);

    // If user manually selected wsUnknownGit AND wsRunning raced into running before submit:
    const summary = summarizeBatchArchiveSelection(
      allItems,
      [wsSafe.key, wsRunning.key, wsUnknownGit.key],
      "jerry",
    );
    expect(summary.forbiddenItems.map((i) => i.workspaceId)).toEqual(["ws_running"]);
    expect(summary.executableItems.map((i) => i.workspaceId)).toEqual(["ws_safe", "ws_unhydrated"]);
    expect(summary.requiresRiskConfirmation).toBe(true);
    expect(summary.riskyItems).toEqual([
      { item: wsUnknownGit, riskReasons: ["unknown_git_state"] },
    ]);

    // Daemon archive() response verification
    expect(
      verifyWorkspaceArchiveResult({ error: null, archivedAt: "2026-11-28T12:00:00.000Z" }),
    ).toEqual({
      ok: true,
      archivedAt: "2026-11-28T12:00:00.000Z",
    });
    expect(
      verifyWorkspaceArchiveResult({
        error: { code: "dirty_worktree", message: "Uncommitted changes present" },
        archivedAt: null,
      }),
    ).toEqual({
      ok: false,
      error: "Uncommitted changes present",
    });
    expect(verifyWorkspaceArchiveResult({ error: null, archivedAt: null }).ok).toBe(false);
  });

  it("selects idle workspaces older than N days while protecting pinned, active, running, needs_input, and open/draft PRs", () => {
    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const tenDaysAgo = nowMs - 10 * 86_400_000;
    const twoDaysAgo = nowMs - 2 * 86_400_000;

    const oldSafe = makeItem({ workspaceId: "ws_old_safe", lastActivityAtMs: tenDaysAgo });
    const oldPinned = makeItem({
      workspaceId: "ws_old_pinned",
      lastActivityAtMs: tenDaysAgo,
      pinned: true,
    });
    const oldActive = makeItem({ workspaceId: "ws_old_active", lastActivityAtMs: tenDaysAgo });
    const oldNeedsInput = makeItem({
      workspaceId: "ws_old_input",
      lastActivityAtMs: tenDaysAgo,
      agentStatus: "needs_input",
    });
    const oldOpenPr = makeItem({
      workspaceId: "ws_old_open_pr",
      lastActivityAtMs: tenDaysAgo,
      changeRequest: makeAuthoritativePr({ state: "open" }),
    });
    const recentSafe = makeItem({ workspaceId: "ws_recent_safe", lastActivityAtMs: twoDaysAgo });

    const keys = selectIdleOverDaysKeys(
      [oldSafe, oldPinned, oldActive, oldNeedsInput, oldOpenPr, recentSafe],
      "jerry",
      { days: 7, nowMs, activeWorkspaceKey: oldActive.key },
    );

    expect(keys).toEqual([oldSafe.key]);
  });

  it("filters merged PR archive prompts by per-host device notification filter", () => {
    const makeCandidate = (
      hostId: string,
      workspaceId: string,
      owner: SidebarWorkspaceItem["owner"],
    ): MergedPullRequestPromptCandidate => {
      const cr = makeAuthoritativePr({ state: "merged" });
      return {
        item: makeItem({ hostId, workspaceId, owner, changeRequest: cr }),
        changeRequest: cr,
        dismissKey: `${hostId}:${workspaceId}#${cr.url}`,
      };
    };

    const jerryOwned = makeCandidate("host-a", "ws_jerry", {
      id: "jerry",
      name: "Jerry",
      email: "jerry@acme.test",
      kind: "member",
      assignedAt: "2026-01-01T00:00:00.000Z",
    });
    const aliceOwned = makeCandidate("host-a", "ws_alice", {
      id: "alice",
      name: "Alice",
      email: "alice@acme.test",
      kind: "member",
      assignedAt: "2026-01-01T00:00:00.000Z",
    });
    const unclaimed = makeCandidate("host-a", "ws_unclaimed", null);
    const botOwned = makeCandidate("host-a", "ws_bot", {
      id: "system-bot",
      name: "System Bot",
      email: "bot@acme.test",
      kind: "bot",
      assignedAt: "2026-01-01T00:00:00.000Z",
    });
    const hostBBob = makeCandidate("host-b", "ws_bob", {
      id: "bob",
      name: "Bob",
      email: "bob@acme.test",
      kind: "member",
      assignedAt: "2026-01-01T00:00:00.000Z",
    });
    const hostCPending = makeCandidate("host-c", "ws_pending", {
      id: "carol",
      name: "Carol",
      email: "carol@acme.test",
      kind: "member",
      assignedAt: "2026-01-01T00:00:00.000Z",
    });

    const candidates = [jerryOwned, aliceOwned, unclaimed, botOwned, hostBBob, hostCPending];

    // Selected mode on host-a, all mode on host-b, unresolved on host-c (suppressed until loaded)
    const filters = new Map<string, ClientNotificationFilter>([
      [
        "host-a",
        {
          ...DEFAULT_CLIENT_NOTIFICATION_FILTER,
          mode: "selected",
          ownerIds: ["jerry"],
          includeUnclaimed: false,
          includeSystemBot: false,
        },
      ],
      ["host-b", DEFAULT_CLIENT_NOTIFICATION_FILTER],
    ]);

    expect(
      filterMergedPrPromptsByNotificationFilter(candidates, filters).map((c) => c.item.workspaceId),
    ).toEqual(["ws_jerry", "ws_bob"]);

    // Include unclaimed + system-bot when enabled
    filters.set("host-a", {
      ...DEFAULT_CLIENT_NOTIFICATION_FILTER,
      mode: "selected",
      ownerIds: ["jerry"],
      includeUnclaimed: true,
      includeSystemBot: true,
    });
    expect(
      filterMergedPrPromptsByNotificationFilter(candidates, filters).map((c) => c.item.workspaceId),
    ).toEqual(["ws_jerry", "ws_unclaimed", "ws_bot", "ws_bob"]);
  });

  it("extracts soft-block archive warnings with code fallback and forwards options cleanly via archiveWorkspaceWithOptions", async () => {
    expect(
      verifyWorkspaceArchiveResult({
        archivedAt: null,
        error: null,
        warnings: [{ message: "Workspace has uncommitted changes" }],
      }),
    ).toEqual({
      ok: false,
      error: "Workspace has uncommitted changes",
      warnings: ["Workspace has uncommitted changes"],
    });

    expect(
      extractWorkspaceArchiveWarnings({
        warnings: [
          { message: "  Unpushed commits  ", code: "unpushed" },
          { message: "   ", code: "dirty_worktree" },
          { message: 123, code: "  hook_blocked " },
          { message: "", code: "  " },
          null as unknown as { message?: unknown },
        ],
      }),
    ).toEqual(["Unpushed commits", "dirty_worktree", "hook_blocked"]);

    expect(
      verifyWorkspaceArchiveResult({
        archivedAt: null,
        error: null,
        warnings: [{ message: "First warning" }, { code: "second_code" }],
      }),
    ).toEqual({
      ok: false,
      error: "First warning; second_code",
      warnings: ["First warning", "second_code"],
    });

    const directArchive = vi.fn(async (_id: string, _opts?: { force?: boolean }) => ({
      archivedAt: "2026-12-21T00:00:00.000Z",
    }));
    const directResWithOpts = await archiveWorkspaceWithOptions(
      { archive: directArchive },
      "ws_1",
      { force: true },
    );
    expect(directResWithOpts).toEqual({ archivedAt: "2026-12-21T00:00:00.000Z" });
    expect(directArchive.mock.calls[0]).toEqual(["ws_1", { force: true }]);

    directArchive.mockClear();
    await archiveWorkspaceWithOptions({ archive: directArchive }, "ws_1");
    expect(directArchive.mock.calls[0]).toEqual(["ws_1"]);
    expect(directArchive.mock.calls[0]).toHaveLength(1);

    const refArchive = vi.fn(async (_opts?: { force?: boolean }) => ({
      archivedAt: "2026-12-21T00:00:01.000Z",
    }));
    const refApi = { ref: (_id: string) => ({ archive: refArchive }) };
    const refRes = await archiveWorkspaceWithOptions(refApi, "ws_2", { force: true });
    expect(refRes).toEqual({ archivedAt: "2026-12-21T00:00:01.000Z" });
    expect(refArchive.mock.calls[0]).toEqual([{ force: true }]);

    refArchive.mockClear();
    await archiveWorkspaceWithOptions(refApi, "ws_2");
    expect(refArchive.mock.calls[0]).toEqual([]);

    expect(await archiveWorkspaceWithOptions(null, "ws_3")).toBeUndefined();
    expect(await archiveWorkspaceWithOptions({}, "ws_3")).toBeUndefined();
  });
});
