import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getTeamCollabHostEntry,
  registerTeamCollabHost,
  resetTeamCollabHostRegistry,
} from "../client/host-registry.js";
import {
  createSystemBotOwnerMetadata,
  type TriagePermissionAction,
  type WorkspaceHandoffBrief,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import { buildTriagePermissionSummary } from "../shared/permission-view.js";
import { buildStopIssueKey } from "../shared/turn-classifier.js";
import { formatHandoffBriefText } from "../client/handoff-card.js";
import zhCN from "../client/locales/zh-CN.json";
import { resolveAckIssueKey } from "../client/triage-view.js";
import {
  executeSafeInPlacePermission,
  executeSafeInPlaceReply,
  extractPermissionInspectionDetails,
  isCrossMemberSessionTarget,
  type InPlaceAgentHandleLike,
  type LiveAgentSnapshotLike,
} from "../client/in-place-actions.js";

function makeMember(id: string, name: string): WorkspaceOwnerMetadata {
  return {
    id,
    name,
    email: `${id}@team.local`,
    kind: "member",
    assignedAt: "2026-11-28T08:00:00.000Z",
  };
}

function makeFakeHandle(snapshots: LiveAgentSnapshotLike[]) {
  let refreshIdx = 0;
  const respondCalls: unknown[] = [];
  const sendCalls: Array<{ text: string; options?: unknown }> = [];

  const handle: InPlaceAgentHandleLike = {
    refresh: vi.fn(async () => {
      const snap = snapshots[Math.min(refreshIdx, snapshots.length - 1)];
      refreshIdx += 1;
      return { agent: snap };
    }),
    respondToPermission: vi.fn(async (opts) => {
      respondCalls.push(opts);
    }),
    send: vi.fn(async (text, options) => {
      sendCalls.push({ text, options });
    }),
  };

  return {
    handle,
    respondCalls,
    sendCalls,
    resolver: () => ({
      agents: {
        ref: () => handle,
      },
    }),
  };
}

describe("in-place permission approval, quick reply guards & handoff brief formatting", () => {
  it("detects cross-member targets for human teammates while exempting self and system-bot", () => {
    const alice = makeMember("alice", "Alice");
    const bob = makeMember("bob", "Bob");
    const bot = createSystemBotOwnerMetadata();

    expect(isCrossMemberSessionTarget(alice, "alice")).toBe(false);
    expect(isCrossMemberSessionTarget(bob, "alice")).toBe(true);
    expect(isCrossMemberSessionTarget(bob, null)).toBe(true);
    expect(isCrossMemberSessionTarget(bot, "alice")).toBe(false);
    expect(isCrossMemberSessionTarget(null, "alice")).toBe(false);
  });

  it("forces secondary confirmation for Always Allow persistent actions, then runs refresh -> respond -> refresh", async () => {
    const alwaysAllowAction: TriagePermissionAction = {
      id: "allow_always",
      label: "Always Allow",
      behavior: "allow",
      variant: "secondary",
      isPersistent: true,
    };

    const fake = makeFakeHandle([
      {
        id: "ag_1",
        workspaceId: "ws_1",
        status: "running",
        pendingPermissions: [
          {
            id: "req_1",
            kind: "tool",
            name: "Bash",
            detail: { type: "shell", command: "npm test" },
            suggestions: [{ type: "addRules", rule: "Bash(npm test)" }],
          },
        ],
      },
      {
        id: "ag_1",
        workspaceId: "ws_1",
        status: "running",
        pendingPermissions: [],
      },
    ]);

    const alice = makeMember("alice", "Alice");

    // Step 1: Without confirmedPersistent -> blocked with needs_persistent_confirm
    const first = await executeSafeInPlacePermission({
      hostId: "srv_local",
      agentId: "ag_1",
      workspaceId: "ws_1",
      requestId: "req_1",
      action: alwaysAllowAction,
      owner: alice,
      actingMemberId: "alice",
      clientResolver: fake.resolver,
    });
    expect(first).toEqual({ status: "needs_persistent_confirm" });
    expect(fake.handle.refresh).not.toHaveBeenCalled();
    expect(fake.respondCalls).toHaveLength(0);

    // Step 2: Confirmed -> refresh() verifies pending -> respondToPermission -> refresh() verifies cleared
    const second = await executeSafeInPlacePermission({
      hostId: "srv_local",
      agentId: "ag_1",
      workspaceId: "ws_1",
      requestId: "req_1",
      action: alwaysAllowAction,
      owner: alice,
      actingMemberId: "alice",
      confirmedPersistent: true,
      clientResolver: fake.resolver,
    });
    expect(second).toEqual({ status: "ok", stillPending: false });
    expect(fake.handle.refresh).toHaveBeenCalledTimes(2);
    expect(fake.respondCalls).toEqual([
      {
        requestId: "req_1",
        response: {
          behavior: "allow",
          selectedActionId: "allow_always",
          updatedPermissions: [{ type: "addRules", rule: "Bash(npm test)" }],
        },
      },
    ]);
  });

  it("blocks plan and question permissions from in-place approval and detects stale requestId", async () => {
    const allowAction: TriagePermissionAction = {
      id: "allow",
      label: "Allow",
      behavior: "allow",
      isPersistent: false,
    };

    const planFake = makeFakeHandle([
      {
        id: "ag_plan",
        pendingPermissions: [
          {
            id: "req_plan",
            kind: "plan",
            name: "ExitPlanMode",
          },
        ],
      },
    ]);

    const planRes = await executeSafeInPlacePermission({
      hostId: "srv_local",
      agentId: "ag_plan",
      workspaceId: "ws_1",
      requestId: "req_plan",
      action: allowAction,
      owner: null,
      actingMemberId: "alice",
      clientResolver: planFake.resolver,
    });
    expect(planRes).toEqual({ status: "requires_open_agent" });
    expect(planFake.respondCalls).toHaveLength(0);

    const staleFake = makeFakeHandle([
      {
        id: "ag_stale",
        pendingPermissions: [],
      },
    ]);
    const staleRes = await executeSafeInPlacePermission({
      hostId: "srv_local",
      agentId: "ag_stale",
      workspaceId: "ws_1",
      requestId: "req_gone",
      action: allowAction,
      owner: null,
      actingMemberId: "alice",
      clientResolver: staleFake.resolver,
    });
    expect(staleRes).toEqual({ status: "stale_permission" });
    expect(staleFake.respondCalls).toHaveLength(0);
  });

  it("enforces cross-member guard on permissions and supports act_only vs takeover_and_act", async () => {
    const bob = makeMember("bob", "Bob");
    const allowAction: TriagePermissionAction = {
      id: "allow",
      label: "Allow",
      behavior: "allow",
      isPersistent: false,
    };
    const assignWorkspace = vi.fn(async () => ({}));

    const fake = makeFakeHandle([
      {
        id: "ag_bob",
        workspaceId: "ws_bob",
        pendingPermissions: [{ id: "req_bob", kind: "tool", name: "Bash" }],
      },
      {
        id: "ag_bob",
        workspaceId: "ws_bob",
        pendingPermissions: [],
      },
    ]);

    const guarded = await executeSafeInPlacePermission({
      hostId: "srv_gpu",
      agentId: "ag_bob",
      workspaceId: "ws_bob",
      requestId: "req_bob",
      action: allowAction,
      owner: bob,
      actingMemberId: "alice",
      clientResolver: fake.resolver,
      assignWorkspace,
    });
    expect(guarded).toEqual({ status: "needs_cross_member_confirm" });
    expect(assignWorkspace).not.toHaveBeenCalled();

    const takeoverRes = await executeSafeInPlacePermission({
      hostId: "srv_gpu",
      agentId: "ag_bob",
      workspaceId: "ws_bob",
      requestId: "req_bob",
      action: allowAction,
      owner: bob,
      actingMemberId: "alice",
      crossMemberChoice: "takeover_and_act",
      clientResolver: fake.resolver,
      assignWorkspace,
    });
    expect(takeoverRes).toEqual({ status: "ok", stillPending: false });
    expect(assignWorkspace).toHaveBeenCalledWith("srv_gpu", "ws_bob", "alice");
    expect(fake.respondCalls).toHaveLength(1);
  });

  it("intercepts stale quick replies when lastUserMessageAt or activeTurn has advanced", async () => {
    const alice = makeMember("alice", "Alice");

    const staleUserMsgFake = makeFakeHandle([
      {
        id: "ag_1",
        status: "running",
        lastUserMessageAt: "2026-11-28T10:05:00.000Z",
        activeTurn: { id: "turn_new" },
      },
    ]);

    const staleRes = await executeSafeInPlaceReply({
      hostId: "srv_local",
      agentId: "ag_1",
      workspaceId: "ws_1",
      text: "继续执行",
      expectedLastUserMessageAt: "2026-11-28T10:00:00.000Z",
      expectedActiveTurnId: null,
      owner: alice,
      actingMemberId: "alice",
      clientResolver: staleUserMsgFake.resolver,
    });
    expect(staleRes).toEqual({
      status: "stale_turn",
      currentLastUserMessageAt: "2026-11-28T10:05:00.000Z",
      currentActiveTurnId: "turn_new",
    });
    expect(staleUserMsgFake.sendCalls).toHaveLength(0);

    // Matching turn allows steer/queue send
    const freshFake = makeFakeHandle([
      {
        id: "ag_1",
        status: "running",
        lastUserMessageAt: "2026-11-28T10:00:00.000Z",
        activeTurn: { turnId: "turn_42" },
      },
    ]);
    const okRes = await executeSafeInPlaceReply({
      hostId: "srv_local",
      agentId: "ag_1",
      workspaceId: "ws_1",
      text: "先跳过 lint",
      expectedLastUserMessageAt: "2026-11-28T10:00:00.000Z",
      expectedActiveTurnId: "turn_42",
      activeTurnBehavior: "steer",
      owner: alice,
      actingMemberId: "alice",
      clientResolver: freshFake.resolver,
    });
    expect(okRes).toEqual({ status: "ok" });
    expect(freshFake.sendCalls).toEqual([
      { text: "先跳过 lint", options: { activeTurnBehavior: "steer" } },
    ]);
  });

  it("redacts secrets and detects truncation in permission inspection details", () => {
    const longCmd = `curl -H "Authorization: Bearer super_secret_token_999" https://api.example.com/${"a".repeat(300)}`;
    const liveReq = {
      id: "req_sec",
      kind: "tool",
      name: "Bash",
      detail: { type: "shell", command: longCmd, cwd: "/repo/worktrees/wt-1" },
    };
    const summary = buildTriagePermissionSummary(liveReq);
    const details = extractPermissionInspectionDetails(summary, liveReq);

    expect(details.cwd).toBe("/repo/worktrees/wt-1");
    expect(details.fullText).not.toContain("super_secret_token_999");
    expect(details.fullText).toContain("[REDACTED]");
    expect(details.isTruncated).toBe(true);
    expect(details.previewText!.length).toBeLessThan(details.fullText!.length);
  });

  it("formats workspace handoff briefs cleanly for clipboard copy", () => {
    const brief: WorkspaceHandoffBrief = {
      workspaceId: "ws_42",
      previousOwnerId: "alice",
      previousOwnerName: "Alice",
      currentOwnerId: "bob",
      currentOwnerName: "Bob",
      assignedAt: "2026-11-28T10:00:00.000Z",
      branch: "feat/observability-hub",
      isDirty: true,
      dirtyFileCount: 3,
      lastTurnAt: "2026-11-28T09:55:00.000Z",
      lastTurnOwnerName: "Alice",
      promptPreview: "Implement triage snapshot",
      resultSummary: "Added SQLite migration and triage snapshot RPC.",
      changedFiles: {
        files: ["shared/contracts.ts", "server/triage-monitor.ts"],
        totalFiles: 4,
        editCount: 5,
        shellCount: 2,
      },
      toolCallCount: 7,
      prUrl: "https://git.example.com/org/paseo/pulls/128",
      stopKind: "asks_user",
      asksUser: true,
      blockingSummary: "等待回复: 是否继续 Phase 2?",
    };

    const text = formatHandoffBriefText(brief, {
      hostLabel: "Mac Studio",
      workspaceTitle: "Observability Hub",
    });

    expect(text).toContain("Observability Hub · Host: Mac Studio");
    expect(text).toContain("Handoff: Alice (@alice) -> Bob (@bob)");
    expect(text).toContain("Branch: feat/observability-hub (3 uncommitted)");
    expect(text).toContain("Blocker: 等待回复: 是否继续 Phase 2?");
    expect(text).toContain("Summary (Alice): Added SQLite migration and triage snapshot RPC.");
    expect(text).toContain(
      "Changed files (4): shared/contracts.ts, server/triage-monitor.ts (+2 more)",
    );
    expect(text).toContain("PR/MR: https://git.example.com/org/paseo/pulls/128");

    // Localized Chinese output via optional translator matches zh-CN.json
    const zhText = formatHandoffBriefText(brief, {
      hostLabel: "Mac Studio",
      workspaceTitle: "观测中枢",
      t: (key, params) => {
        const leaf = key.split(".")[1] as keyof typeof zhCN.handoff;
        const tpl = zhCN.handoff[leaf];
        if (!params) return tpl;
        return tpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, k: string) =>
          params[k] !== undefined ? String(params[k]) : "",
        );
      },
    });
    expect(zhText).toContain("观测中枢 · 节点：Mac Studio");
    expect(zhText).toContain("交接：Alice (@alice) -> Bob (@bob)");
    expect(zhText).toContain("分支：feat/observability-hub（3 项未提交改动）");
    expect(zhText).toContain("阻塞项：等待回复: 是否继续 Phase 2?");
    expect(zhText).toContain("产出摘要（Alice）：Added SQLite migration and triage snapshot RPC.");
    expect(zhText).toContain(
      "改动文件（4）：shared/contracts.ts, server/triage-monitor.ts（另有 2 个文件）",
    );
  });

  it("computes ackIssueKey via shared buildStopIssueKey matching server triage-monitor", () => {
    const keyWithTurnId = resolveAckIssueKey({
      liveIssue: null,
      stopKind: "quota",
      latestTurnId: "turn_99",
      lastTurnEndedAt: "2026-11-28T10:00:00.000Z",
      lastActivityAt: "2026-11-28T10:01:00.000Z",
    });
    expect(keyWithTurnId).toBe(buildStopIssueKey("turn_99", "2026-11-28T10:00:00.000Z", "quota"));
    expect(keyWithTurnId).toBe("stop:turn_99:quota");

    const keyFallbackTs = resolveAckIssueKey({
      liveIssue: null,
      stopKind: "failed",
      latestTurnId: null,
      lastTurnEndedAt: "2026-11-28T10:00:00.000Z",
      lastActivityAt: "2026-11-28T10:01:00.000Z",
    });
    expect(keyFallbackTs).toBe("stop:2026-11-28T10:00:00.000Z:failed");

    const keyLive = resolveAckIssueKey({
      liveIssue: {
        kind: "looping",
        key: "turn_99:loop:Edit",
        toolName: "Edit",
        repeatCount: 3,
        silentMs: null,
        summary: "Looping",
        detectedAt: "2026-11-28T10:02:00.000Z",
      },
      stopKind: "failed",
      latestTurnId: "turn_99",
      lastTurnEndedAt: "2026-11-28T10:00:00.000Z",
      lastActivityAt: "2026-11-28T10:01:00.000Z",
    });
    expect(keyLive).toBe("turn_99:loop:Edit");
  });

  it("records in_place_ui permission audit on host, triggers targeted snapshot refresh, and succeeds even if audit RPC rejects", async () => {
    const auditSpy = vi.fn(async () => ({
      recorded: true,
      auditId: "aud_perm_1",
    }));
    const fetchSnapshotSpy = vi.fn(async () => ({
      hostId: "srv_perm_audit",
      generatedAt: "2026-11-30T08:00:00.000Z",
      teamName: "Team",
      members: [],
      workspaces: [],
      memberToday: [],
      workspaceUsage: [],
      workspaceInteractions: [
        { workspaceId: "ws_p1", lastPermissionAt: "2026-12-01T10:00:00.000Z" },
      ],
      workspaceGuards: [],
      policies: {
        enforceWorktreeOnCreate: false,
        blockUnclaimedGitCommitPush: false,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: 90,
      },
    }));
    const reg = registerTeamCollabHost({
      hostId: "srv_perm_audit",
      assignWorkspace: async (workspaceId) => ({
        workspaceId,
        owner: null,
        gitConfigured: true,
        isWorktree: true,
      }),
      fetchSnapshot: fetchSnapshotSpy,
      recordPermissionAudit: auditSpy,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    try {
      const allowOnceAction: TriagePermissionAction = {
        id: "allow_once",
        label: "Allow once",
        behavior: "allow",
        variant: "secondary",
        isPersistent: false,
      };
      const denyOnceAction: TriagePermissionAction = {
        id: "deny",
        label: "Deny",
        behavior: "deny",
        variant: "danger",
        isPersistent: false,
      };
      const pendingAgent: LiveAgentSnapshotLike = {
        id: "ag_p1",
        workspaceId: "ws_p1",
        status: "idle",
        pendingPermissions: [
          {
            id: "req_p1",
            kind: "tool",
            name: "Bash",
            detail: { type: "shell", command: "ls -la" },
          },
        ],
      };
      const clearedAgent: LiveAgentSnapshotLike = {
        id: "ag_p1",
        workspaceId: "ws_p1",
        status: "running",
        pendingPermissions: [],
      };
      const bob = makeMember("bob", "Bob");

      const fake = makeFakeHandle([pendingAgent, clearedAgent]);
      const res = await executeSafeInPlacePermission({
        clientResolver: fake.resolver,
        hostId: "srv_perm_audit",
        agentId: "ag_p1",
        workspaceId: "ws_p1",
        requestId: "req_p1",
        action: allowOnceAction,
        owner: bob,
        actingMemberId: "alice",
        crossMemberChoice: "act_only",
      });
      expect(res.status).toBe("ok");
      expect(fetchSnapshotSpy).toHaveBeenCalledWith(["ws_p1"]);
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: "req_p1",
          agentId: "ag_p1",
          workspaceId: "ws_p1",
          behavior: "allow",
          actorMemberId: "alice",
          crossMemberChoice: "act_only",
          targetOwnerId: "bob",
          targetOwnerName: "Bob",
          toolName: "Bash",
          command: "ls -la",
        }),
      );

      // Rejection must be non-blocking
      auditSpy.mockRejectedValueOnce(new Error("rpc unavailable"));
      const fake2 = makeFakeHandle([pendingAgent, clearedAgent]);
      const res2 = await executeSafeInPlacePermission({
        clientResolver: fake2.resolver,
        hostId: "srv_perm_audit",
        agentId: "ag_p1",
        workspaceId: "ws_p1",
        requestId: "req_p1",
        action: denyOnceAction,
        owner: bob,
        actingMemberId: "alice",
        crossMemberChoice: "act_only",
      });
      expect(res2.status).toBe("ok");
    } finally {
      reg.dispose();
      resetTeamCollabHostRegistry();
    }
  });

  it("forwards all 7 rule-based naming methods through freezeHostEntry on getTeamCollabHostEntry", async () => {
    const getNamingStatus = vi.fn(async () => ({
      agentRenameChannel: "cli" as const,
      cliAvailable: true,
      cliPathPreview: "/usr/local/bin/paseo",
      sdkSupportsAgentTitle: false,
      daemonProviders: [],
      availableModels: [],
      projects: [],
    }));
    const previewNaming = vi.fn(async () => ({
      title: "Fix Auth",
      usedLlm: false,
      sourceKind: "deterministic" as const,
      slots: {},
      modelUsed: null,
      degradedReason: null,
      durationMs: 1,
    }));
    const applyWorkspaceNaming = vi.fn(async () => ({
      workspaceId: "ws_1",
      applied: true,
      skippedReason: null,
      title: "Fix Auth",
      naming: null,
    }));
    const applyAgentNaming = vi.fn(async () => ({
      agentId: "ag_1",
      applied: true,
      skippedReason: null,
      title: "Review Auth",
      delivery: "cli" as const,
      naming: null,
    }));
    const lockWorkspaceNaming = vi.fn(async () => ({
      workspaceId: "ws_1",
      locked: true,
      naming: null,
    }));
    const batchNamingWorkspaces = vi.fn(async () => ({
      total: 1,
      succeededCount: 1,
      degradedCount: 0,
      skippedLockedCount: 0,
      skippedEmptyCount: 0,
      failedCount: 0,
      results: [],
    }));
    const syncNamingSettings = vi.fn(async () => true);

    const reg = registerTeamCollabHost({
      hostId: "srv_naming_freeze",
      assignWorkspace: vi.fn(async (workspaceId: string) => ({
        workspaceId,
        owner: null,
        gitConfigured: false,
        isWorktree: true,
      })),
      fetchSnapshot: vi.fn(
        async () =>
          ({
            hostId: "srv_naming_freeze",
            hostLabel: "Host",
            members: [],
            policies: {
              allowSharedLocalCheckoutCommit: false,
              enforceWorktreeOnCreate: true,
              autoAssignWorktreeOwner: true,
            },
            memberToday: {},
            workspaceUsage: {},
            workspaceGuards: {},
            workspaces: [],
            hasMore: false,
            nextCursor: null,
          }) as never,
      ),
      getNamingStatus,
      previewNaming,
      applyWorkspaceNaming,
      applyAgentNaming,
      lockWorkspaceNaming,
      batchNamingWorkspaces,
      syncNamingSettings,
      openUsageScreen: () => {},
      openSettingsScreen: () => {},
    });

    try {
      const frozen = getTeamCollabHostEntry("srv_naming_freeze");
      expect(frozen).not.toBeNull();
      expect(Object.isFrozen(frozen)).toBe(true);
      await expect(frozen?.getNamingStatus?.()).resolves.toMatchObject({ cliAvailable: true });
      await expect(
        frozen?.previewNaming?.({ target: "workspace", prompt: "Fix" }),
      ).resolves.toMatchObject({ title: "Fix Auth" });
      await expect(
        frozen?.applyWorkspaceNaming?.({
          workspaceId: "ws_1",
          forceOverwriteLocked: false,
          unlock: false,
        }),
      ).resolves.toMatchObject({ applied: true });
      await expect(
        frozen?.applyAgentNaming?.({
          agentId: "ag_1",
          forceOverwriteLocked: false,
          unlock: false,
        }),
      ).resolves.toMatchObject({
        applied: true,
      });
      await expect(
        frozen?.lockWorkspaceNaming?.({
          workspaceId: "ws_1",
          locked: true,
          reason: "manual_rename",
        }),
      ).resolves.toMatchObject({ locked: true });
      await expect(
        frozen?.batchNamingWorkspaces?.({ workspaceIds: ["ws_1"], forceOverwriteLocked: false }),
      ).resolves.toMatchObject({ succeededCount: 1, skippedEmptyCount: 0 });
      await expect(frozen?.syncNamingSettings?.({} as never)).resolves.toBe(true);
    } finally {
      reg.dispose();
      resetTeamCollabHostRegistry();
    }
  });
});
