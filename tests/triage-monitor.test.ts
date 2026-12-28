import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.js";
import { CacheWarmthInspector } from "../server/cache-warmth.js";
import { HostSnapshotService } from "../server/host-snapshot-service.js";
import { TriageMonitor } from "../server/triage-monitor.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  teamCollabMemberUpsertRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabTriageMarkReadRpc,
  teamCollabTriageSnapshotRpc,
  teamCollabUsageQueryRpc,
  teamCollabWorkspaceAssignRpc,
  type TeamCollabSettings,
} from "../shared/contracts.js";
import { buildStopIssueKey } from "../shared/turn-classifier.js";

describe("server/triage-monitor & index.server integration", () => {
  let tempRoot: string;
  let dataDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-triage-"));
    dataDir = path.join(tempRoot, "plugin-data", "team-collab");
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("never calls timeline.refetch on closed or unseen agents, detects live loops on witnessed agents, and hibernates after 10m idle", async () => {
    let fakeNowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const refetchCalls = new Map<string, number>();
    const refreshCalls = new Map<string, number>();

    const makeAgentRef = (agent: Record<string, unknown>, timelineEntries: unknown[] = []) => ({
      id: String(agent.id),
      current: () => agent,
      refresh: async () => {
        refreshCalls.set(String(agent.id), (refreshCalls.get(String(agent.id)) ?? 0) + 1);
        return { agent, project: null };
      },
      timeline: {
        refetch: async () => {
          refetchCalls.set(String(agent.id), (refetchCalls.get(String(agent.id)) ?? 0) + 1);
          return { entries: timelineEntries };
        },
      },
    });

    const closedAgent = {
      id: "ag_closed",
      workspaceId: "ws_1",
      parentAgentId: null,
      provider: "claude",
      model: "claude-sonnet-4-5",
      status: "closed",
      title: "Closed task",
      cwd: tempRoot,
      requiresAttention: true,
      attentionReason: "finished",
      lastActivityAt: "2026-11-28T11:50:00.000Z",
      pendingPermissions: [],
      metadata: {},
    };
    const unseenRunning = {
      id: "ag_unseen_running",
      workspaceId: "ws_1",
      parentAgentId: null,
      provider: "claude",
      model: "claude-sonnet-4-5",
      status: "running",
      title: "Unseen running",
      cwd: tempRoot,
      requiresAttention: false,
      attentionReason: null,
      lastActivityAt: "2026-11-28T11:59:00.000Z",
      pendingPermissions: [],
      metadata: {},
    };
    const liveLooping = {
      id: "ag_live_loop",
      workspaceId: "ws_1",
      parentAgentId: null,
      provider: "claude",
      model: "claude-sonnet-4-5",
      status: "running",
      title: "Live looping",
      cwd: tempRoot,
      requiresAttention: false,
      attentionReason: null,
      lastActivityAt: "2026-11-28T11:59:50.000Z",
      pendingPermissions: [],
      metadata: {},
    };

    const loopingEntries = [0, 1, 2].map((i) => ({
      timestamp: new Date(fakeNowMs - (20 - i * 5) * 1000).toISOString(),
      item: {
        type: "tool_call",
        callId: `c_${i}`,
        name: "edit",
        status: "failed",
        error: "old_string not found",
        detail: { type: "edit", filePath: "/repo/a.ts" },
      },
    }));

    const refs = new Map([
      ["ag_closed", makeAgentRef(closedAgent)],
      ["ag_unseen_running", makeAgentRef(unseenRunning)],
      ["ag_live_loop", makeAgentRef(liveLooping, loopingEntries)],
    ]);

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_1",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              branch: "feat/hub",
              archivingAt: null,
              background: false,
              metadata: {
                [TEAM_COLLAB_OWNER_META_KEY]: {
                  id: "alice",
                  name: "Alice",
                  email: "alice@team.local",
                  kind: "member",
                  assignedAt: "2026-11-28T08:00:00.000Z",
                },
              },
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [{ agent: closedAgent }, { agent: unseenRunning }, { agent: liveLooping }],
        }),
        ref: (id: string) => refs.get(id)!,
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
        dailyMemberBudgetUsd: 0,
        dailyWorkspaceBudgetUsd: 0,
      }),
      now: () => fakeNowMs,
      pollIntervalMs: 30_000,
      idleHibernateMs: 10 * 60_000,
    });

    // Only ag_live_loop is witnessed as live
    monitor.markAgentLive("ag_live_loop");

    // Client snapshot activates monitor
    const snapBeforePoll = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    expect(snapBeforePoll.monitorActive).toBe(true);
    expect(monitor.isMonitorActive()).toBe(true);

    // Run inspection pass directly
    await monitor.runInspectionPass(fakePaseo as never);

    // Critical invariant: ZERO timeline.refetch on closed or unseen agents!
    expect(refetchCalls.get("ag_closed") ?? 0).toBe(0);
    expect(refetchCalls.get("ag_unseen_running") ?? 0).toBe(0);
    expect(refetchCalls.get("ag_live_loop")).toBe(1);

    const snapAfterPoll = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const loopItem = snapAfterPoll.items.find((i) => i.agentId === "ag_live_loop");
    expect(loopItem?.stage).toBe("live_issue");
    expect(loopItem?.liveIssue?.kind).toBe("looping");

    // Mark closed agent read -> read-only refresh allowed, ZERO timeline.refetch!
    await monitor.markRead(
      { memberId: "bob", agentId: "ag_closed", action: "read" },
      fakePaseo as never,
    );
    expect(refetchCalls.get("ag_closed") ?? 0).toBe(0);

    // Bob sees ag_closed as read (idle), while Alice still sees ag_closed as unread (zero crosstalk!)
    const bobSnap = await monitor.getSnapshot(
      { memberId: "bob", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const aliceSnap = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    expect(bobSnap.items.find((i) => i.agentId === "ag_closed")?.stage).toBe("idle");
    expect(aliceSnap.items.find((i) => i.agentId === "ag_closed")?.stage).toBe("unread");

    // Advance time > 10m with no client reads -> monitor auto-hibernates
    fakeNowMs += 11 * 60_000;
    await monitor.runInspectionPass(fakePaseo as never);
    expect(monitor.isMonitorActive()).toBe(false);
    expect(refetchCalls.get("ag_live_loop")).toBe(1);

    monitor.dispose();
    ledger.close();
  });

  it("suppresses parent unread as delegated_running while subagent is active and surfaces subagent permission directly", async () => {
    const nowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [],
      now: () => nowMs,
    });

    let childStatus: "running" | "idle" = "running";
    let childPermissions: unknown[] = [
      {
        id: "perm_sub_1",
        provider: "claude",
        name: "bash",
        kind: "tool",
        detail: { type: "shell", command: "npm test" },
      },
    ];

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_sub",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              branch: "feat/sub",
              archivingAt: null,
              background: false,
              metadata: {
                [TEAM_COLLAB_OWNER_META_KEY]: {
                  id: "alice",
                  name: "Alice",
                  email: "alice@team.local",
                  kind: "member",
                  assignedAt: "2026-11-28T08:00:00.000Z",
                },
              },
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_parent",
                workspaceId: "ws_sub",
                parentAgentId: null,
                provider: "claude",
                status: "idle",
                requiresAttention: true,
                attentionReason: "finished",
                lastActivityAt: "2026-11-28T11:55:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_child",
                workspaceId: "ws_sub",
                parentAgentId: "ag_parent",
                provider: "claude",
                status: childStatus,
                requiresAttention: childPermissions.length > 0,
                attentionReason: childPermissions.length > 0 ? "permission" : "finished",
                lastActivityAt: "2026-11-28T11:58:00.000Z",
                pendingPermissions: childPermissions,
                metadata: {},
              },
            },
          ],
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      now: () => nowMs,
    });

    const snap1 = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const parent1 = snap1.items.find((i) => i.agentId === "ag_parent");
    const child1 = snap1.items.find((i) => i.agentId === "ag_child");
    expect(parent1?.stage).toBe("delegated_running");
    expect(parent1?.activeChildCount).toBe(1);
    expect(child1?.stage).toBe("permission");
    expect(child1?.isSubagent).toBe(true);

    // Once subagent finishes, parent becomes unread
    childStatus = "idle";
    childPermissions = [];
    monitor.bumpRevision();

    const snap2 = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const parent2 = snap2.items.find((i) => i.agentId === "ag_parent");
    expect(parent2?.stage).toBe("unread");
    expect(parent2?.activeChildCount).toBe(0);

    monitor.dispose();
    ledger.close();
  });

  it("handles permission deny+interrupt grace window, single timeline refetch in agent.turn.after, handoff briefs, and deduplicated daily budget notifications", async () => {
    const rpcHandlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => unknown>();
    const hookHandlers = new Map<
      string,
      (payload: unknown, ctx: { paseo: unknown; signal: AbortSignal }) => unknown
    >();
    const sentNotifications: Array<{
      title: string;
      body: string;
      key?: string;
      open?: unknown;
    }> = [];

    const currentSettings: TeamCollabSettings = {
      ...DEFAULT_TEAM_COLLAB_SETTINGS,
      dailyMemberBudgetUsd: 20,
      dailyWorkspaceBudgetUsd: 15,
    };

    const fakeServer: PluginServerContext = {
      registerSettings(def) {
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev_1",
            values: def.schema.parse(currentSettings),
          }),
          subscribe: () => () => {},
        };
      },
      handle(contract: { name: string }, handler: (...args: never[]) => unknown) {
        rpcHandlers.set(
          contract.name,
          handler as unknown as (input: unknown, ctx: { paseo: unknown }) => unknown,
        );
      },
      addHook(name: string, handler: (...args: never[]) => unknown) {
        hookHandlers.set(
          name,
          handler as unknown as (
            payload: unknown,
            ctx: { paseo: unknown; signal: AbortSignal },
          ) => unknown,
        );
        return () => {
          hookHandlers.delete(name);
        };
      },
      on: () => () => {},
      before: () => () => {},
      registerProvider: () => {},
      registerUsageSource: () => {},
      registerWorktreeManager: () => () => {},
      registerTunnelProvider: () => () => {},
      notifications: {
        send: async (input) => {
          sentNotifications.push(input);
          return { status: "sent", notificationId: `n_${sentNotifications.length}` };
        },
      },
    };

    const wsMetadata: Record<string, unknown> = {};
    let timelineRefetchCount = 0;
    let currentCost = 0;
    let currentTurnId = "t1";
    let currentAssistantReply =
      "Completed refactor using Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig and opened https://git.team.local/org/repo/pulls/99";

    const fakePaseo = {
      hosts: {
        list: async () => ({ self: { serverId: "srv_hub" }, hosts: [] }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_budget",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              workspaceKind: "worktree",
              branch: "feat/budget",
              archivingAt: null,
              background: false,
              metadata: wsMetadata,
              labels: [],
            },
          ],
        }),
        ref: () => ({
          id: "ws_budget",
          current: () => ({
            id: "ws_budget",
            workspaceDirectory: tempRoot,
            projectRootPath: tempRoot,
            workspaceKind: "worktree",
            branch: "feat/budget",
            metadata: wsMetadata,
            labels: [],
          }),
          refresh: async () => ({
            id: "ws_budget",
            workspaceDirectory: tempRoot,
            projectRootPath: tempRoot,
            workspaceKind: "worktree",
            branch: "feat/budget",
            metadata: wsMetadata,
            labels: [],
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete wsMetadata[k];
              else wsMetadata[k] = v;
            }
          },
          setLabel: async () => {},
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_budget",
                workspaceId: "ws_budget",
                parentAgentId: null,
                cwd: tempRoot,
                provider: "claude",
                model: "claude-sonnet-4-5",
                status: "idle",
                requiresAttention: true,
                attentionReason: "finished",
                lastActivityAt: new Date().toISOString(),
                pendingPermissions: [],
                metadata: {},
              },
            },
          ],
        }),
        ref: () => ({
          id: "ag_budget",
          current: () => ({
            id: "ag_budget",
            workspaceId: "ws_budget",
            cwd: tempRoot,
            provider: "claude",
            model: "claude-sonnet-4-5",
            status: "idle",
            lastUsage: {
              inputTokens: 1000,
              cachedInputTokens: 200,
              outputTokens: 300,
              totalCostUsd: currentCost,
            },
            metadata: {},
          }),
          refresh: async () => ({
            agent: {
              id: "ag_budget",
              workspaceId: "ws_budget",
              cwd: tempRoot,
              provider: "claude",
              model: "claude-sonnet-4-5",
              status: "idle",
              lastUsage: {
                inputTokens: 1000,
                cachedInputTokens: 200,
                outputTokens: 300,
                totalCostUsd: currentCost,
              },
              metadata: {},
            },
            project: null,
          }),
          setMetadata: async () => {},
          reload: async () => null,
          timeline: {
            refetch: async () => {
              timelineRefetchCount += 1;
              return {
                entries: [
                  {
                    turnId: currentTurnId,
                    item: { type: "user_message", text: "Implement budget guard" },
                  },
                  {
                    turnId: currentTurnId,
                    item: {
                      type: "tool_call",
                      callId: "tc1",
                      name: "edit",
                      status: "completed",
                      error: null,
                      detail: { type: "edit", filePath: path.join(tempRoot, "src/budget.ts") },
                    },
                  },
                  {
                    turnId: currentTurnId,
                    item: { type: "assistant_message", text: currentAssistantReply },
                  },
                ],
              };
            },
          },
        }),
      },
    };

    const cleanup = contribute(fakeServer, {
      dataDir,
      hostDiscovery: { homeDir: path.join(tempRoot, "no-home"), hostTeaConfigPaths: [] },
    });
    const signal = new AbortController().signal;

    const callRpc = async <TOut>(
      contract: {
        name: string;
        input: { parse: (v: unknown) => unknown };
        output: { parse: (v: unknown) => TOut };
      },
      rawInput: unknown,
    ): Promise<TOut> => {
      const handler = rpcHandlers.get(contract.name);
      expect(handler).toBeTypeOf("function");
      const parsedIn = contract.input.parse(rawInput);
      const rawOut = await handler!(parsedIn, { paseo: fakePaseo });
      return contract.output.parse(rawOut);
    };

    // Register Alice & Bob, assign ws_budget to Alice
    await callRpc(teamCollabMemberUpsertRpc, {
      member: { id: "alice", name: "Alice", email: "alice@team.local", enabled: true },
    });
    await callRpc(teamCollabMemberUpsertRpc, {
      member: { id: "bob", name: "Bob", email: "bob@team.local", enabled: true },
    });
    await callRpc(teamCollabWorkspaceAssignRpc, { workspaceId: "ws_budget", memberId: "alice" });

    // Turn 1: $16.20 (>80% of member $20, >100% of workspace $15) -> 1 workspace notification, 0 member notification
    currentTurnId = "t1";
    currentCost = 0;
    await hookHandlers.get("agent.turn.before")!(
      {
        agent: {
          id: "ag_budget",
          workspaceId: "ws_budget",
          cwd: tempRoot,
          provider: "claude",
          metadata: {},
        },
        turnId: "t1",
      },
      { paseo: fakePaseo, signal },
    );
    currentCost = 16.2;
    await hookHandlers.get("agent.turn.after")!(
      {
        agent: {
          id: "ag_budget",
          workspaceId: "ws_budget",
          cwd: tempRoot,
          provider: "claude",
          metadata: {},
        },
        turnId: "t1",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo, signal },
    );
    expect(timelineRefetchCount).toBe(1);

    // Wait a tick for async void notifications.send
    await new Promise((r) => setTimeout(r, 15));
    expect(sentNotifications).toHaveLength(1);
    expect(sentNotifications[0].open).toEqual({ type: "workspace", workspaceId: "ws_budget" });

    // Turn 2: +$4.30 -> cumulative $20.50 (>100% of member $20) -> 1 member notification, workspace NOT duplicated!
    currentTurnId = "t2";
    await hookHandlers.get("agent.turn.before")!(
      {
        agent: {
          id: "ag_budget",
          workspaceId: "ws_budget",
          cwd: tempRoot,
          provider: "claude",
          metadata: {},
        },
        turnId: "t2",
      },
      { paseo: fakePaseo, signal },
    );
    currentCost = 20.5;
    await hookHandlers.get("agent.turn.after")!(
      {
        agent: {
          id: "ag_budget",
          workspaceId: "ws_budget",
          cwd: tempRoot,
          provider: "claude",
          metadata: {},
        },
        turnId: "t2",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo, signal },
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(sentNotifications).toHaveLength(2);
    expect(sentNotifications[1].open).toEqual({
      type: "screen",
      screenId: "team-usage",
      params: { memberId: "alice", tab: "ledger" },
    });

    // Turn 3: user denies permission with interrupt: true -> failed outcome must be stored as stopKind: "canceled",
    // and additional spend ($22.00) must NOT send duplicate notifications on the same day!
    currentTurnId = "t3";
    currentCost = 22.0;
    await hookHandlers.get("agent.permission.after")!(
      {
        agent: {
          id: "ag_budget",
          workspaceId: "ws_budget",
          cwd: tempRoot,
          provider: "claude",
          metadata: {},
        },
        requestId: "req_deny_1",
        resolution: { behavior: "deny", interrupt: true },
      },
      { paseo: fakePaseo, signal },
    );
    await hookHandlers.get("agent.turn.after")!(
      {
        agent: {
          id: "ag_budget",
          workspaceId: "ws_budget",
          cwd: tempRoot,
          provider: "claude",
          metadata: {},
        },
        turnId: "t3",
        outcome: { kind: "failed", error: { message: "Aborted by permission denial" } },
      },
      { paseo: fakePaseo, signal },
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(sentNotifications).toHaveLength(2);

    const usageRes = await callRpc(teamCollabUsageQueryRpc, { limitTurns: 10 });
    const turn1 = usageRes.recentTurns.find((t) => t.turnId === "t1")!;
    expect(turn1.resultSummary).toContain("Bearer [REDACTED]");
    expect(turn1.prUrl).toBe("https://git.team.local/org/repo/pulls/99");
    expect(turn1.changedFiles?.files).toEqual(["src/budget.ts"]);

    const turn3 = usageRes.recentTurns.find((t) => t.turnId === "t3")!;
    expect(turn3.stopKind).toBe("canceled");

    // Reassign ws_budget from Alice to Bob -> handoff brief records previousOwner=Alice, currentOwner=Bob
    await callRpc(teamCollabWorkspaceAssignRpc, {
      workspaceId: "ws_budget",
      memberId: "bob",
      actorMemberId: "alice",
    });

    const triageSnap = await callRpc(teamCollabTriageSnapshotRpc, {
      memberId: "bob",
      includeIdle: true,
    });
    expect(triageSnap.hostId).toBe("srv_hub");
    expect(triageSnap.handoffs).toHaveLength(1);
    expect(triageSnap.handoffs[0]).toMatchObject({
      workspaceId: "ws_budget",
      previousOwnerId: "alice",
      previousOwnerName: "Alice",
      currentOwnerId: "bob",
      currentOwnerName: "Bob",
      prUrl: "https://git.team.local/org/repo/pulls/99",
    });
    expect(
      triageSnap.budgetStatuses.some(
        (b) => b.scopeKind === "member" && b.scopeId === "alice" && b.level === "limit_100",
      ),
    ).toBe(true);

    // Sidebar snapshot also includes budgetStatuses & handoffs
    const sidebarSnap = await callRpc(teamCollabSidebarSnapshotRpc, {});
    expect(sidebarSnap.budgetStatuses?.length).toBeGreaterThanOrEqual(2);
    expect(sidebarSnap.handoffs?.[0]?.previousOwnerId).toBe("alice");

    // Mark read via RPC works cleanly
    const markRes = await callRpc(teamCollabTriageMarkReadRpc, {
      memberId: "bob",
      agentId: "ag_budget",
      action: "read",
    });
    expect(markRes.readerKey).toBe("member:bob");
    expect(markRes.readAt).not.toBeNull();

    // Cleanup releases all hooks & timers
    if (typeof cleanup === "function") {
      await cleanup();
    }
    expect(hookHandlers.size).toBe(0);
  });

  it("acknowledges failed/quota turns via buildStopIssueKey(latestTurnId), populates cacheWarmth.workspaceId, re-surfaces expired snoozes past sinceRevision, and compares cross-format timestamps by UTC ms", async () => {
    let fakeNowMs = Date.parse("2026-11-28T10:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-28T08:00:00.000Z",
    };

    // Record a quota-stopped turn with a real turnId and cachedInputTokens > 0 (for cacheWarmth.workspaceId check)
    ledger.recordTurnEnd({
      agentId: "ag_quota",
      turnId: "turn_quota_42",
      finishedAt: "2026-11-28T09:58:00.500Z",
      owner: aliceOwner,
      workspaceId: "ws_q",
      branch: "feat/q",
      provider: "codex",
      model: "gpt-5.3-codex",
      currentUsage: {
        inputTokens: 1000,
        cachedInputTokens: 500,
        outputTokens: 100,
        totalCostUsd: 0.02,
      },
      outcome: "failed",
      stopKind: "quota",
      quotaResetAt: "2026-11-28T12:00:00.000Z",
      referenceNowMs: fakeNowMs,
    });

    // Record a completed turn whose timestamp has fractional milliseconds (.500Z) to test UTC ms comparison vs no-ms (Z) / +08:00
    ledger.recordTurnEnd({
      agentId: "ag_tz",
      turnId: "turn_tz_1",
      finishedAt: "2026-11-28T09:59:00.500Z",
      owner: aliceOwner,
      workspaceId: "ws_q",
      branch: "feat/q",
      provider: "codex",
      model: "gpt-5.3-codex",
      currentUsage: {
        inputTokens: 500,
        cachedInputTokens: 0,
        outputTokens: 100,
        totalCostUsd: 0.01,
      },
      outcome: "completed",
      stopKind: "completed",
      referenceNowMs: fakeNowMs,
    });

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_q",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              branch: "feat/q",
              archivingAt: null,
              background: false,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_quota",
                workspaceId: "ws_q",
                parentAgentId: null,
                provider: "codex",
                status: "idle",
                requiresAttention: true,
                attentionReason: "error",
                lastActivityAt: "2026-11-28T09:58:00.500Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_tz",
                workspaceId: "ws_q",
                parentAgentId: null,
                provider: "codex",
                status: "idle",
                requiresAttention: true,
                attentionReason: "finished",
                lastActivityAt: "2026-11-28T09:59:00.500Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
          ],
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      now: () => fakeNowMs,
    });

    // 1. Initial snapshot exposes latestTurnId and cacheWarmth.workspaceId
    const snap1 = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const quotaItem1 = snap1.items.find((i) => i.agentId === "ag_quota")!;
    expect(quotaItem1.stage).toBe("error");
    expect(quotaItem1.latestTurnId).toBe("turn_quota_42");
    expect(quotaItem1.cacheWarmth?.workspaceId).toBe("ws_q");
    expect(snap1.cacheWarmth.find((c) => c.agentId === "ag_quota")?.workspaceId).toBe("ws_q");

    // 2. Acknowledge quota stop using buildStopIssueKey(latestTurnId, ...) -> leaves error stage
    const ackKey = buildStopIssueKey(
      quotaItem1.latestTurnId,
      quotaItem1.lastTurnEndedAt ?? quotaItem1.lastActivityAt,
      quotaItem1.stopKind!,
    );
    await monitor.markRead(
      {
        memberId: "alice",
        agentId: "ag_quota",
        workspaceId: "ws_q",
        action: "ack",
        ackIssueKey: ackKey,
      },
      fakePaseo as never,
    );
    const snapAfterAck = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const quotaItemAfterAck = snapAfterAck.items.find((i) => i.agentId === "ag_quota")!;
    expect(quotaItemAfterAck.stage).toBe("idle");
    expect(quotaItemAfterAck.acknowledgedIssueKey).toBe("stop:turn_quota_42:quota");

    // 3. Cross-format timestamp comparison: readAt without ms ("2026-11-28T09:59:00Z") is BEFORE completionAt ("2026-11-28T09:59:00.500Z")
    // Lexicographical compare would wrongly claim "09:59:00Z" > "09:59:00.500Z"; UTC ms compare must treat ag_tz as still unread!
    const rawDb = new DatabaseSync(ledger.dbPath);
    rawDb
      .prepare(
        `
        INSERT OR REPLACE INTO member_read_receipts (
          reader_key, agent_id, workspace_id, completion_at, read_at, snooze_until, ack_issue_key, updated_at
        ) VALUES ('member:alice', 'ag_tz', 'ws_q', '2026-11-28T09:59:00.500Z', '2026-11-28T09:59:00Z', NULL, NULL, '2026-11-28T09:59:00Z')
      `,
      )
      .run();
    rawDb.close();
    monitor.bumpRevision();
    const snapBeforeMs = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    expect(snapBeforeMs.items.find((i) => i.agentId === "ag_tz")?.stage).toBe("unread");

    // Verify +08:00 timezone offset timestamp representing 09:59:01Z marks ag_tz as read
    const rawDb2 = new DatabaseSync(ledger.dbPath);
    rawDb2
      .prepare(
        `
        UPDATE member_read_receipts
        SET read_at = '2026-11-28T17:59:01+08:00'
        WHERE reader_key = 'member:alice' AND agent_id = 'ag_tz'
      `,
      )
      .run();
    rawDb2.close();
    monitor.bumpRevision();
    const snapTzRead = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    expect(snapTzRead.items.find((i) => i.agentId === "ag_tz")?.isRead).toBe(true);
    expect(snapTzRead.items.find((i) => i.agentId === "ag_tz")?.stage).toBe("idle");

    // Reset ag_tz read receipt to test Snooze 1h + sinceRevision expiry re-surfacing
    const rawDb3 = new DatabaseSync(ledger.dbPath);
    rawDb3
      .prepare(
        `DELETE FROM member_read_receipts WHERE reader_key = 'member:alice' AND agent_id = 'ag_tz'`,
      )
      .run();
    rawDb3.close();
    monitor.bumpRevision();

    // 4. Snooze ag_tz for 1h -> disappears while snoozed; after 1h+1s, passing stale sinceRevision MUST NOT short-circuit!
    await monitor.markRead(
      { memberId: "alice", agentId: "ag_tz", workspaceId: "ws_q", action: "snooze_1h" },
      fakePaseo as never,
    );
    const snapSnoozed = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    expect(snapSnoozed.items.find((i) => i.agentId === "ag_tz")?.isSnoozed).toBe(true);
    expect(snapSnoozed.items.find((i) => i.agentId === "ag_tz")?.stage).toBe("idle");

    // Advance time 61 minutes past snooze expiry and query with the previous revision
    fakeNowMs += 61 * 60_000;
    const snapAfterSnoozeExpired = await monitor.getSnapshot(
      { memberId: "alice", sinceRevision: snapSnoozed.revision, includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    expect(snapAfterSnoozeExpired.unchanged).toBe(false);
    expect(snapAfterSnoozeExpired.revision).not.toBe(snapSnoozed.revision);
    expect(snapAfterSnoozeExpired.items.find((i) => i.agentId === "ag_tz")?.isSnoozed).toBe(false);
    expect(snapAfterSnoozeExpired.items.find((i) => i.agentId === "ag_tz")?.stage).toBe("unread");

    monitor.dispose();
    ledger.close();
  });

  it("never classifies idle/closed agents with historical usage turns and requiresAttention=false as unread, question, or error", async () => {
    const fakeNowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-25T08:00:00.000Z",
    };

    // Historical completed turn for an already-viewed idle session
    ledger.recordTurnEnd({
      agentId: "ag_old_idle",
      turnId: "turn_old_idle",
      finishedAt: "2026-11-26T10:00:00.000Z",
      owner: aliceOwner,
      workspaceId: "ws_hist",
      branch: "feat/hist",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalCostUsd: 0.01,
      },
      outcome: "completed",
      stopKind: "completed",
      referenceNowMs: fakeNowMs,
    });

    // Historical completed turn for an already-viewed closed session
    ledger.recordTurnEnd({
      agentId: "ag_old_closed",
      turnId: "turn_old_closed",
      finishedAt: "2026-11-26T10:05:00.000Z",
      owner: aliceOwner,
      workspaceId: "ws_hist",
      branch: "feat/hist",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalCostUsd: 0.01,
      },
      outcome: "completed",
      stopKind: "completed",
      referenceNowMs: fakeNowMs,
    });

    // Historical question turn (asksUser=true) on a session already opened in Paseo (requiresAttention=false)
    ledger.recordTurnEnd({
      agentId: "ag_old_question",
      turnId: "turn_old_question",
      finishedAt: "2026-11-26T10:10:00.000Z",
      owner: aliceOwner,
      workspaceId: "ws_hist",
      branch: "feat/hist",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalCostUsd: 0.01,
      },
      outcome: "completed",
      stopKind: "completed",
      asksUser: true,
      nudgeQuote: "Should I proceed with option A?",
      referenceNowMs: fakeNowMs,
    });

    // Historical failed/quota turn on a session already opened in Paseo (requiresAttention=false)
    ledger.recordTurnEnd({
      agentId: "ag_old_failed",
      turnId: "turn_old_failed",
      finishedAt: "2026-11-26T10:15:00.000Z",
      owner: aliceOwner,
      workspaceId: "ws_hist",
      branch: "feat/hist",
      provider: "codex",
      model: "gpt-5.3-codex",
      currentUsage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalCostUsd: 0.01,
      },
      outcome: "failed",
      stopKind: "failed",
      referenceNowMs: fakeNowMs,
    });

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_hist",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              branch: "feat/hist",
              archivingAt: null,
              background: false,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_old_idle",
                workspaceId: "ws_hist",
                parentAgentId: null,
                provider: "claude",
                status: "idle",
                requiresAttention: false,
                attentionReason: null,
                lastActivityAt: "2026-11-26T10:00:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_old_closed",
                workspaceId: "ws_hist",
                parentAgentId: null,
                provider: "claude",
                status: "closed",
                requiresAttention: false,
                attentionReason: null,
                lastActivityAt: "2026-11-26T10:05:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_old_question",
                workspaceId: "ws_hist",
                parentAgentId: null,
                provider: "claude",
                status: "idle",
                requiresAttention: false,
                attentionReason: null,
                lastActivityAt: "2026-11-26T10:10:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_old_failed",
                workspaceId: "ws_hist",
                parentAgentId: null,
                provider: "codex",
                status: "idle",
                requiresAttention: false,
                attentionReason: "error",
                lastActivityAt: "2026-11-26T10:15:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
          ],
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      now: () => fakeNowMs,
    });

    const snap = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );

    expect(snap.items.find((i) => i.agentId === "ag_old_idle")?.stage).toBe("idle");
    expect(snap.items.find((i) => i.agentId === "ag_old_closed")?.stage).toBe("idle");
    expect(snap.items.find((i) => i.agentId === "ag_old_question")?.stage).toBe("idle");
    expect(snap.items.find((i) => i.agentId === "ag_old_failed")?.stage).toBe("idle");
    expect(snap.counts).toMatchObject({
      unread: 0,
      question: 0,
      error: 0,
      totalActionable: 0,
    });

    monitor.dispose();
    ledger.close();
  });

  it("excludes finished subagents from unread while still surfacing subagent permission and error stages", async () => {
    const fakeNowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-28T08:00:00.000Z",
    };

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_sub_triage",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              branch: "feat/sub-triage",
              archivingAt: null,
              background: false,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_sub_finished",
                workspaceId: "ws_sub_triage",
                parentAgentId: "ag_main_parent",
                provider: "claude",
                status: "idle",
                requiresAttention: true,
                attentionReason: "finished",
                lastActivityAt: "2026-11-28T11:55:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_sub_perm",
                workspaceId: "ws_sub_triage",
                parentAgentId: "ag_main_parent",
                provider: "claude",
                status: "idle",
                requiresAttention: true,
                attentionReason: "permission",
                lastActivityAt: "2026-11-28T11:56:00.000Z",
                pendingPermissions: [
                  {
                    id: "perm_sub_99",
                    provider: "claude",
                    name: "bash",
                    kind: "tool",
                    detail: { type: "shell", command: "ls" },
                  },
                ],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_sub_error",
                workspaceId: "ws_sub_triage",
                parentAgentId: "ag_main_parent",
                provider: "claude",
                status: "idle",
                requiresAttention: true,
                attentionReason: "error",
                lastActivityAt: "2026-11-28T11:57:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
          ],
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      now: () => fakeNowMs,
    });

    const snap = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );

    expect(snap.items.find((i) => i.agentId === "ag_sub_finished")?.stage).toBe("idle");
    expect(snap.items.find((i) => i.agentId === "ag_sub_perm")?.stage).toBe("permission");
    expect(snap.items.find((i) => i.agentId === "ag_sub_error")?.stage).toBe("error");
    expect(snap.counts).toMatchObject({
      unread: 0,
      permission: 1,
      error: 1,
      totalActionable: 2,
    });

    monitor.dispose();
    ledger.close();
  });

  it("marks a finished main session with requiresAttention=true as unread and isolates markRead per member", async () => {
    const fakeNowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-28T08:00:00.000Z",
    };

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_main_unread",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              branch: "feat/main",
              archivingAt: null,
              background: false,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_main_finished",
                workspaceId: "ws_main_unread",
                parentAgentId: null,
                provider: "claude",
                status: "idle",
                requiresAttention: true,
                attentionReason: "finished",
                lastActivityAt: "2026-11-28T11:58:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
          ],
        }),
        ref: () => ({
          id: "ag_main_finished",
          current: () => ({
            id: "ag_main_finished",
            workspaceId: "ws_main_unread",
            lastActivityAt: "2026-11-28T11:58:00.000Z",
          }),
          refresh: async () => ({
            agent: {
              id: "ag_main_finished",
              workspaceId: "ws_main_unread",
              lastActivityAt: "2026-11-28T11:58:00.000Z",
            },
            project: null,
          }),
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      now: () => fakeNowMs,
    });

    const aliceBefore = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const bobBefore = await monitor.getSnapshot(
      { memberId: "bob", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    expect(aliceBefore.items.find((i) => i.agentId === "ag_main_finished")?.stage).toBe("unread");
    expect(bobBefore.items.find((i) => i.agentId === "ag_main_finished")?.stage).toBe("unread");

    await monitor.markRead(
      {
        memberId: "alice",
        agentId: "ag_main_finished",
        workspaceId: "ws_main_unread",
        action: "read",
      },
      fakePaseo as never,
    );

    const aliceAfter = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const bobAfter = await monitor.getSnapshot(
      { memberId: "bob", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    expect(aliceAfter.items.find((i) => i.agentId === "ag_main_finished")?.stage).toBe("idle");
    expect(aliceAfter.counts.unread).toBe(0);
    expect(bobAfter.items.find((i) => i.agentId === "ag_main_finished")?.stage).toBe("unread");
    expect(bobAfter.counts.unread).toBe(1);

    monitor.dispose();
    ledger.close();
  });

  it("resolves subagent parentage from labels['paseo.parent-agent-id'] for delegated_running suppression and finished subagent filtering", async () => {
    const fakeNowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-28T08:00:00.000Z",
    };

    let childStatus: "running" | "idle" = "running";
    let childRequiresAttention = false;
    let childAttentionReason: "finished" | null = null;

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_label_sub",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              branch: "feat/label-sub",
              archivingAt: null,
              background: false,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_main_parent",
                workspaceId: "ws_label_sub",
                provider: "claude",
                status: "idle",
                requiresAttention: true,
                attentionReason: "finished",
                lastActivityAt: "2026-11-28T11:55:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_label_child",
                workspaceId: "ws_label_sub",
                labels: { "paseo.parent-agent-id": "ag_main_parent" },
                provider: "claude",
                status: childStatus,
                requiresAttention: childRequiresAttention,
                attentionReason: childAttentionReason,
                lastActivityAt: "2026-11-28T11:58:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
          ],
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      now: () => fakeNowMs,
    });

    // While child is running via label-only parentage, parent is suppressed as delegated_running
    const snapRunning = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const parentRunning = snapRunning.items.find((i) => i.agentId === "ag_main_parent");
    const childRunning = snapRunning.items.find((i) => i.agentId === "ag_label_child");
    expect(parentRunning?.stage).toBe("delegated_running");
    expect(parentRunning?.activeChildCount).toBe(1);
    expect(childRunning?.parentAgentId).toBe("ag_main_parent");
    expect(childRunning?.isSubagent).toBe(true);
    expect(childRunning?.stage).toBe("running");

    // Once child finishes with requiresAttention=true & attentionReason="finished" (even with asksUser=true), child is excluded from unread/question while parent becomes unread
    ledger.recordTurnEnd({
      agentId: "ag_label_child",
      turnId: "turn_child_asks",
      finishedAt: "2026-11-28T11:55:00.000Z",
      owner: aliceOwner,
      workspaceId: "ws_label_sub",
      branch: "feat/label-sub",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalCostUsd: 0.01,
      },
      outcome: "completed",
      stopKind: "asks_user",
      asksUser: true,
      referenceNowMs: fakeNowMs,
    });
    childStatus = "idle";
    childRequiresAttention = true;
    childAttentionReason = "finished";
    monitor.bumpRevision();

    const snapFinished = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );
    const parentFinished = snapFinished.items.find((i) => i.agentId === "ag_main_parent");
    const childFinished = snapFinished.items.find((i) => i.agentId === "ag_label_child");
    expect(parentFinished?.stage).toBe("unread");
    expect(parentFinished?.activeChildCount).toBe(0);
    expect(childFinished?.parentAgentId).toBe("ag_main_parent");
    expect(childFinished?.isSubagent).toBe(true);
    expect(childFinished?.asksUser).toBe(true);
    expect(childFinished?.stage).toBe("idle");
    expect(snapFinished.counts.unread).toBe(1);
    expect(snapFinished.counts.question).toBe(0);

    monitor.dispose();
    ledger.close();
  });

  it("treats status='error' with requiresAttention=false as idle while keeping status='error' with requiresAttention=true as error", async () => {
    const fakeNowMs = Date.parse("2026-11-28T12:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-28T08:00:00.000Z",
    };

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          entries: [
            {
              id: "ws_err_attention",
              workspaceDirectory: tempRoot,
              projectRootPath: tempRoot,
              branch: "feat/err",
              archivingAt: null,
              background: false,
              metadata: { [TEAM_COLLAB_OWNER_META_KEY]: aliceOwner },
            },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_error_viewed",
                workspaceId: "ws_err_attention",
                provider: "codex",
                status: "error",
                requiresAttention: false,
                attentionReason: null,
                lastActivityAt: "2026-11-27T09:00:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_error_active",
                workspaceId: "ws_err_attention",
                provider: "codex",
                status: "error",
                requiresAttention: true,
                attentionReason: null,
                lastActivityAt: "2026-11-28T11:55:00.000Z",
                pendingPermissions: [],
                metadata: {},
              },
            },
          ],
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      hostSnapshotService: new HostSnapshotService({ ttlMs: 0 }),
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      now: () => fakeNowMs,
    });

    const snap = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: true },
      fakePaseo as never,
      "srv_local",
    );

    expect(snap.items.find((i) => i.agentId === "ag_error_viewed")?.stage).toBe("idle");
    expect(snap.items.find((i) => i.agentId === "ag_error_active")?.stage).toBe("error");
    expect(snap.counts).toMatchObject({
      error: 1,
      totalActionable: 1,
    });

    monitor.dispose();
    ledger.close();
  });

  it("surfaces idle/no-session pending-team handoff & changes_requested workspaces as priority-25 handoff triage items with harness metadata, annotation counts, per-member receipt isolation, and deduped notifications", async () => {
    const fakeNowMs = Date.parse("2026-11-29T08:00:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const sentNotifications: Array<{ title: string; body?: string; key?: string }> = [];
    const roster = [
      { id: "alice", name: "Alice", email: "alice@team.local", teams: ["be"], enabled: true },
      { id: "dave", name: "Dave", email: "dave@team.local", teams: ["be"], enabled: true },
      { id: "carol", name: "Carol", email: "carol@team.local", teams: ["qa"], enabled: true },
    ];

    const ev1 = ledger.appendHandoffEvent({
      workspaceId: "ws_be_return",
      actionKind: "handoff",
      status: "handed_off",
      fromOwnerId: "alice",
      fromOwnerName: "Alice",
      fromTeamId: "be",
      toTargetKind: "team",
      toTeamId: "qa",
      createdAt: "2026-11-29T06:00:00.000Z",
    });
    const ev2 = ledger.appendHandoffEvent({
      workspaceId: "ws_be_return",
      actionKind: "return_changes",
      status: "changes_requested",
      fromOwnerId: "carol",
      fromOwnerName: "Carol",
      fromTeamId: "qa",
      toTargetKind: "team",
      toTeamId: "be",
      note: "Refund rounding fails on negative tax",
      createdAt: "2026-11-29T07:00:00.000Z",
    });
    expect(ev1.seq).toBe(1);
    expect(ev2.seq).toBe(2);

    ledger.addHandoffAnnotation({
      workspaceId: "ws_be_return",
      handoffId: ev2.handoffId,
      anchorType: "file",
      anchorKey: "src/api/refund.ts",
      kind: "action_required",
      authorId: "carol",
      authorName: "Carol",
      authorTeamId: "qa",
      body: "Clamp negative tax to zero",
      createdAt: "2026-11-29T07:01:00.000Z",
    });
    ledger.addHandoffAnnotation({
      workspaceId: "ws_be_return",
      handoffId: ev2.handoffId,
      anchorType: "section",
      anchorKey: "summary",
      kind: "question",
      authorId: "carol",
      authorName: "Carol",
      authorTeamId: "qa",
      body: "Should we emit audit log?",
      createdAt: "2026-11-29T07:02:00.000Z",
    });

    let closedRefetchCount = 0;
    const workspaces = [
      {
        id: "ws_be_return",
        name: "Refund API",
        workspaceDirectory: tempRoot,
        projectRootPath: tempRoot,
        branch: "feat/refund",
        archivingAt: null,
        background: false,
        metadata: {
          [TEAM_COLLAB_PENDING_TEAM_META_KEY]: {
            teamId: "be",
            handoffId: ev2.handoffId,
            status: "changes_requested",
            fromOwnerId: "carol",
            fromOwnerName: "Carol",
            fromTeamId: "qa",
            assignedAt: "2026-11-29T07:00:00.000Z",
          },
        },
      },
      {
        id: "ws_empty_pool",
        name: "QA Checklist Only",
        workspaceDirectory: tempRoot,
        projectRootPath: tempRoot,
        branch: "feat/qa-empty",
        archivingAt: null,
        background: false,
        metadata: {
          [TEAM_COLLAB_PENDING_TEAM_META_KEY]: {
            teamId: "qa",
            handoffId: "hof_qa_empty",
            status: "handed_off",
            fromOwnerId: "alice",
            fromOwnerName: "Alice",
            fromTeamId: "be",
            assignedAt: "2026-11-29T07:30:00.000Z",
          },
        },
      },
    ];

    const agents = [
      {
        id: "ag_idle_harness",
        workspaceId: "ws_be_return",
        provider: "claude",
        model: "claude-sonnet-4-5",
        status: "idle",
        title: "Backend worker",
        cwd: tempRoot,
        requiresAttention: false,
        attentionReason: null,
        lastActivityAt: "2026-11-29T06:50:00.000Z",
        pendingPermissions: [],
        metadata: {
          "agent-harness": {
            role: "backend",
            phase: "implement",
            currentTier: "T2",
          },
        },
      },
      {
        id: "ag_closed_never_wake",
        workspaceId: "ws_be_return",
        provider: "claude",
        status: "closed",
        title: "Old closed session",
        cwd: tempRoot,
        requiresAttention: false,
        attentionReason: null,
        lastActivityAt: "2026-11-29T05:00:00.000Z",
        pendingPermissions: [],
        metadata: {},
      },
    ];

    const fakePaseo = {
      workspaces: {
        list: async () => ({ entries: workspaces }),
      },
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: (id: string) => ({
          id,
          current: () => agents.find((a) => a.id === id) ?? null,
          refresh: async () => ({ agent: agents.find((a) => a.id === id) ?? null }),
          timeline: {
            refetch: async () => {
              if (id === "ag_closed_never_wake") {
                closedRefetchCount += 1;
              }
              return { entries: [] };
            },
          },
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      getRosterMembers: () => roster,
      notifications: {
        send: async (msg) => {
          sentNotifications.push({ title: msg.title, body: msg.body, key: msg.key });
          return { status: "sent", notificationId: `n_${sentNotifications.length}` };
        },
      },
      now: () => fakeNowMs,
    });

    // 1. Alice (be) sees ws_be_return promoted to stage="handoff" (priority 25) even though agents are idle
    const aliceSnap = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: false },
      fakePaseo as never,
      "srv_local",
    );
    expect(closedRefetchCount).toBe(0);
    const beItemForAlice = aliceSnap.items.find((i) => i.workspaceId === "ws_be_return");
    expect(beItemForAlice).toBeDefined();
    expect(beItemForAlice?.stage).toBe("handoff");
    expect(beItemForAlice?.priority).toBe(25);
    expect(beItemForAlice?.handoffId).toBe(ev2.handoffId);
    expect(beItemForAlice?.handoffStatus).toBe("changes_requested");
    expect(beItemForAlice?.handoffNote).toBe("Refund rounding fails on negative tax");
    expect(beItemForAlice?.openAnnotationCount).toBe(2);
    expect(beItemForAlice?.openActionRequiredCount).toBe(1);
    expect(beItemForAlice?.agentHarnessRole).toBe("backend");
    expect(beItemForAlice?.agentHarnessPhase).toBe("implement");
    expect(beItemForAlice?.agentHarnessTier).toBe("T2");
    expect(aliceSnap.counts.handoff).toBe(1);
    expect(aliceSnap.counts.totalActionable).toBe(1);
    // Alice should NOT see ws_empty_pool (which is @team:qa)
    expect(aliceSnap.items.some((i) => i.workspaceId === "ws_empty_pool")).toBe(false);

    // Verify enriched WorkspaceHandoffBrief
    const beBrief = aliceSnap.handoffs.find((h) => h.workspaceId === "ws_be_return");
    expect(beBrief).toMatchObject({
      workspaceId: "ws_be_return",
      handoffId: ev2.handoffId,
      status: "changes_requested",
      pendingTeamId: "be",
      pendingTeamStatus: "changes_requested",
      fromTeamId: "qa",
      toTeamId: "be",
      note: "Refund rounding fails on negative tax",
      openAnnotationCount: 2,
      openActionRequiredCount: 1,
      hopCount: 2,
    });

    // 2. Carol (qa) sees ws_empty_pool (even with ZERO agents!) as a synthetic workspace handoff item
    const carolSnap = await monitor.getSnapshot(
      { memberId: "carol", includeIdle: false },
      fakePaseo as never,
      "srv_local",
    );
    expect(carolSnap.items.some((i) => i.workspaceId === "ws_be_return")).toBe(false);
    const qaItemForCarol = carolSnap.items.find((i) => i.workspaceId === "ws_empty_pool");
    expect(qaItemForCarol?.stage).toBe("handoff");
    expect(qaItemForCarol?.priority).toBe(25);
    expect(qaItemForCarol?.pendingTeam?.teamId).toBe("qa");

    // 3. Alice marks her handoff item read -> Dave (be) still sees it as actionable handoff!
    await monitor.markRead(
      {
        memberId: "alice",
        agentId: beItemForAlice!.agentId,
        workspaceId: "ws_be_return",
        action: "read",
        completionAt: "2026-11-29T07:00:00.000Z",
      },
      fakePaseo as never,
    );
    const aliceAfterRead = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: false },
      fakePaseo as never,
      "srv_local",
    );
    expect(aliceAfterRead.items.some((i) => i.workspaceId === "ws_be_return")).toBe(false);

    const daveSnap = await monitor.getSnapshot(
      { memberId: "dave", includeIdle: false },
      fakePaseo as never,
      "srv_local",
    );
    expect(daveSnap.items.find((i) => i.workspaceId === "ws_be_return")?.stage).toBe("handoff");

    // 4. Deduplicated async handoff notifications
    monitor.notifyHandoffEvent({
      workspaceId: "ws_be_return",
      workspaceTitle: "Refund API",
      event: ev2,
      openActionRequiredCount: 1,
    });
    monitor.notifyHandoffEvent({
      workspaceId: "ws_be_return",
      workspaceTitle: "Refund API",
      event: ev2,
      openActionRequiredCount: 1,
    });
    expect(sentNotifications).toHaveLength(1);
    expect(sentNotifications[0].key).toContain(ev2.handoffId);

    monitor.dispose();
    ledger.close();
  });

  it("resets isRead and isSnoozed when a previously read or snoozed agent receives a newer handoff/return_changes event", async () => {
    let fakeNowMs = Date.parse("2026-11-29T07:10:00.000Z");
    const ledger = new UsageLedger({ dataDir });
    const cacheWarmth = new CacheWarmthInspector({
      claudeProjectsDirs: [path.join(tempRoot, "no-claude")],
      now: () => fakeNowMs,
    });

    const roster = [
      { id: "alice", name: "Alice", email: "alice@team.local", teams: ["be"], enabled: true },
      { id: "bob", name: "Bob", email: "bob@team.local", teams: ["fe"], enabled: true },
    ];

    // Before handoff: ag_read finished at 06:00 and Alice marked it read at 06:10;
    // ag_snoozed finished at 06:00 and Bob snoozed it at 06:50 (until 07:50).
    ledger.markReadReceipt({
      readerKey: "member:alice",
      agentId: "ag_read",
      workspaceId: "ws_read",
      action: "read",
      completionAt: "2026-11-29T06:00:00.000Z",
      nowMs: Date.parse("2026-11-29T06:10:00.000Z"),
    });
    ledger.markReadReceipt({
      readerKey: "member:bob",
      agentId: "ag_snoozed",
      workspaceId: "ws_snoozed",
      action: "snooze_1h",
      completionAt: "2026-11-29T06:00:00.000Z",
      nowMs: Date.parse("2026-11-29T06:50:00.000Z"),
    });

    // At 07:00, both workspaces receive NEW changes_requested handoffs
    const evRead = ledger.appendHandoffEvent({
      workspaceId: "ws_read",
      actionKind: "return_changes",
      status: "changes_requested",
      fromOwnerId: "carol",
      fromOwnerName: "Carol",
      fromTeamId: "qa",
      toTargetKind: "team",
      toTeamId: "be",
      note: "New regression found",
      createdAt: "2026-11-29T07:00:00.000Z",
    });
    const evSnoozed = ledger.appendHandoffEvent({
      workspaceId: "ws_snoozed",
      actionKind: "return_changes",
      status: "changes_requested",
      fromOwnerId: "carol",
      fromOwnerName: "Carol",
      fromTeamId: "qa",
      toTargetKind: "team",
      toTeamId: "fe",
      note: "UI layout broken on mobile",
      createdAt: "2026-11-29T07:00:00.000Z",
    });

    const workspaces = [
      {
        id: "ws_read",
        name: "Read WS",
        workspaceDirectory: tempRoot,
        projectRootPath: tempRoot,
        branch: "feat/read",
        archivingAt: null,
        background: false,
        metadata: {
          [TEAM_COLLAB_PENDING_TEAM_META_KEY]: {
            teamId: "be",
            handoffId: evRead.handoffId,
            status: "changes_requested",
            fromOwnerId: "carol",
            fromOwnerName: "Carol",
            fromTeamId: "qa",
            assignedAt: "2026-11-29T07:00:00.000Z",
          },
        },
      },
      {
        id: "ws_snoozed",
        name: "Snoozed WS",
        workspaceDirectory: tempRoot,
        projectRootPath: tempRoot,
        branch: "feat/snoozed",
        archivingAt: null,
        background: false,
        metadata: {
          [TEAM_COLLAB_PENDING_TEAM_META_KEY]: {
            teamId: "fe",
            handoffId: evSnoozed.handoffId,
            status: "changes_requested",
            fromOwnerId: "carol",
            fromOwnerName: "Carol",
            fromTeamId: "qa",
            assignedAt: "2026-11-29T07:00:00.000Z",
          },
        },
      },
    ];

    const agents = [
      {
        id: "ag_read",
        workspaceId: "ws_read",
        provider: "claude",
        status: "idle",
        title: "Read Agent",
        cwd: tempRoot,
        requiresAttention: true,
        attentionReason: "finished",
        lastActivityAt: "2026-11-29T06:00:00.000Z",
        pendingPermissions: [],
        metadata: {},
      },
      {
        id: "ag_snoozed",
        workspaceId: "ws_snoozed",
        provider: "claude",
        status: "idle",
        title: "Snoozed Agent",
        cwd: tempRoot,
        requiresAttention: true,
        attentionReason: "finished",
        lastActivityAt: "2026-11-29T06:00:00.000Z",
        pendingPermissions: [],
        metadata: {},
      },
    ];

    const fakePaseo = {
      workspaces: { list: async () => ({ entries: workspaces }) },
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: (id: string) => ({
          id,
          current: () => agents.find((a) => a.id === id) ?? null,
          refresh: async () => ({ agent: agents.find((a) => a.id === id) ?? null }),
        }),
      },
    };

    const monitor = new TriageMonitor({
      usageLedger: ledger,
      cacheWarmth,
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      }),
      getRosterMembers: () => roster,
      now: () => fakeNowMs,
    });

    // 1. Alice's previously-read agent must resurface as unread high-priority handoff
    const aliceSnap = await monitor.getSnapshot(
      { memberId: "alice", includeIdle: false },
      fakePaseo as never,
      "srv_local",
    );
    const readPromoted = aliceSnap.items.find((i) => i.agentId === "ag_read");
    expect(readPromoted).toBeDefined();
    expect(readPromoted?.stage).toBe("handoff");
    expect(readPromoted?.priority).toBe(25);
    expect(readPromoted?.isRead).toBe(false);
    expect(readPromoted?.isSnoozed).toBe(false);
    expect(readPromoted?.snoozeUntil).toBeNull();

    // 2. Bob's previously-snoozed agent must break old snooze and resurface as unread handoff
    const bobSnap = await monitor.getSnapshot(
      { memberId: "bob", includeIdle: false },
      fakePaseo as never,
      "srv_local",
    );
    const snoozedPromoted = bobSnap.items.find((i) => i.agentId === "ag_snoozed");
    expect(snoozedPromoted).toBeDefined();
    expect(snoozedPromoted?.stage).toBe("handoff");
    expect(snoozedPromoted?.priority).toBe(25);
    expect(snoozedPromoted?.isRead).toBe(false);
    expect(snoozedPromoted?.isSnoozed).toBe(false);
    expect(snoozedPromoted?.snoozeUntil).toBeNull();

    // 3. Snoozing AFTER the new handoff suppresses it until snooze expires
    fakeNowMs = Date.parse("2026-11-29T07:15:00.000Z");
    await monitor.markRead(
      {
        memberId: "bob",
        agentId: "ag_snoozed",
        workspaceId: "ws_snoozed",
        action: "snooze_1h",
        completionAt: "2026-11-29T07:00:00.000Z",
      },
      fakePaseo as never,
    );
    const bobAfterSnooze = await monitor.getSnapshot(
      { memberId: "bob", includeIdle: false },
      fakePaseo as never,
      "srv_local",
    );
    expect(bobAfterSnooze.items.some((i) => i.agentId === "ag_snoozed")).toBe(false);

    monitor.dispose();
    ledger.close();
  });
});
