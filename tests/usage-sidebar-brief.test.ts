import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.js";
import { formatLocalDate, UsageLedger } from "../server/usage-ledger.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_OWNER_META_KEY,
  teamCollabMemberUpsertRpc,
  teamCollabSidebarSnapshotRpc,
  teamCollabWorkspaceAssignRpc,
  type TeamCollabSettings,
} from "../shared/contracts.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

describe("UsageLedger.querySidebarBriefs & teamCollabSidebarSnapshotRpc", () => {
  let tempRoot: string;
  let dataDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-sidebar-brief-"));
    dataDir = path.join(tempRoot, "plugin-data", "team-collab");
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("creates idx_turn_events_workspace_id index and computes today member costs, workspace total/today split, and empty workspaceIds boundary", () => {
    const ledger = new UsageLedger({ dataDir });

    const alice = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-26T00:00:00.000Z",
    };
    const bob = {
      id: "bob",
      name: "Bob",
      email: "bob@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-26T00:00:00.000Z",
    };

    const yesterdayDate = new Date(2026, 10, 26, 15, 0, 0);
    const todayMorning = new Date(2026, 10, 27, 9, 30, 0);
    const todayNoon = new Date(2026, 10, 27, 12, 15, 0);
    const referenceNowMs = new Date(2026, 10, 27, 18, 0, 0).getTime();
    expect(formatLocalDate(referenceNowMs)).toBe("2026-11-27");

    // Yesterday turn on ws_1 by Alice ($0.40)
    ledger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_y1",
      finishedAt: yesterdayDate,
      owner: alice,
      workspaceId: "ws_1",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 4000,
        cachedInputTokens: 1000,
        outputTokens: 800,
        totalCostUsd: 0.4,
      },
      outcome: "completed",
      referenceNowMs,
    });

    // Today turn on ws_1 by Alice (cumulative -> delta $0.25)
    ledger.recordTurnEnd({
      agentId: "ag_1",
      turnId: "t_t1",
      finishedAt: todayMorning,
      owner: alice,
      workspaceId: "ws_1",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 6500,
        cachedInputTokens: 1500,
        outputTokens: 1300,
        totalCostUsd: 0.65,
      },
      outcome: "completed",
      referenceNowMs,
    });

    // Today turn on ws_2 by Alice ($0.35)
    ledger.recordTurnEnd({
      agentId: "ag_2",
      turnId: "t_t2",
      finishedAt: todayNoon,
      owner: alice,
      workspaceId: "ws_2",
      provider: "codex",
      model: "gpt-5.3-codex",
      currentUsage: {
        inputTokens: 3000,
        cachedInputTokens: 500,
        outputTokens: 600,
        totalCostUsd: 0.35,
      },
      outcome: "completed",
      referenceNowMs,
    });

    // Today turn on ws_3 by Bob ($0.50)
    ledger.recordTurnEnd({
      agentId: "ag_3",
      turnId: "t_t3",
      finishedAt: todayNoon,
      owner: bob,
      workspaceId: "ws_3",
      provider: "claude",
      model: "claude-opus-4-6",
      currentUsage: {
        inputTokens: 2000,
        cachedInputTokens: 0,
        outputTokens: 900,
        totalCostUsd: 0.5,
      },
      outcome: "completed",
      referenceNowMs,
    });

    // Verify partial index exists in SQLite schema
    const inspectDb = new DatabaseSync(ledger.dbPath, { readOnly: true });
    const indexRow = inspectDb
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_turn_events_workspace_id'",
      )
      .get() as { name: string; sql: string } | undefined;
    inspectDb.close();
    expect(indexRow?.name).toBe("idx_turn_events_workspace_id");
    expect(indexRow?.sql).toContain("WHERE workspace_id IS NOT NULL");

    // 1. Full query without workspaceIds filter
    const full = ledger.querySidebarBriefs({ referenceNowMs });
    expect(full.memberToday).toEqual([
      { ownerId: "alice", turnsToday: 2, costTodayUsd: 0.6 },
      { ownerId: "bob", turnsToday: 1, costTodayUsd: 0.5 },
    ]);

    const ws1 = full.workspaceUsage.find((w) => w.workspaceId === "ws_1")!;
    expect(ws1).toEqual({
      workspaceId: "ws_1",
      turns: 2,
      inputTokens: 6500,
      cachedInputTokens: 1500,
      outputTokens: 1300,
      totalCostUsd: 0.65,
      todayCostUsd: 0.25,
      totalDurationMs: 0,
      commitCount: 0,
      lastTurnAt: todayMorning.toISOString(),
    });

    const ws2 = full.workspaceUsage.find((w) => w.workspaceId === "ws_2")!;
    expect(ws2).toMatchObject({
      workspaceId: "ws_2",
      turns: 1,
      totalCostUsd: 0.35,
      todayCostUsd: 0.35,
      lastTurnAt: todayNoon.toISOString(),
    });

    // 2. Filtered workspaceIds subset
    const subset = ledger.querySidebarBriefs({
      workspaceIds: ["ws_1", "ws_missing"],
      referenceNowMs,
    });
    expect(subset.workspaceUsage.map((w) => w.workspaceId)).toEqual(["ws_1"]);

    // 3. Empty workspaceIds array [] -> empty workspaceUsage without SQL syntax error
    const emptyWs = ledger.querySidebarBriefs({
      workspaceIds: [],
      referenceNowMs,
    });
    expect(emptyWs.workspaceUsage).toEqual([]);
    expect(emptyWs.memberToday).toHaveLength(2);

    ledger.close();
  });

  it("serves teamCollabSidebarSnapshotRpc with 5s cache and invalidates immediately on workspace assignment and settings changes", async () => {
    const mainDir = path.join(tempRoot, "main-repo");
    const wtDir = path.join(tempRoot, "wt-1");
    fs.mkdirSync(mainDir, { recursive: true });
    git(mainDir, ["init", "-b", "main"]);
    git(mainDir, ["config", "user.name", "Host"]);
    git(mainDir, ["config", "user.email", "host@local"]);
    fs.writeFileSync(path.join(mainDir, "README.md"), "# Test\n");
    git(mainDir, ["add", "README.md"]);
    git(mainDir, ["commit", "-m", "init"]);
    git(mainDir, ["worktree", "add", "-b", "feat/wt-1", wtDir]);

    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const hookHandlers = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    type SettingsListener = (state: {
      status: "ready";
      revision: string;
      values: TeamCollabSettings;
    }) => void;
    const settingsListeners = new Set<SettingsListener>();
    let currentSettings: TeamCollabSettings = { ...DEFAULT_TEAM_COLLAB_SETTINGS };

    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready" as const,
          revision: "rev_1",
          values: currentSettings,
        }),
        subscribe: (cb: SettingsListener) => {
          settingsListeners.add(cb);
          return () => {
            settingsListeners.delete(cb);
          };
        },
      }),
      handle: (
        contract: { name: string },
        handler: (input: unknown, ctx: unknown) => Promise<unknown>,
      ) => {
        rpcHandlers.set(contract.name, handler);
      },
      addHook: (name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        hookHandlers.set(name, handler);
        return () => {
          hookHandlers.delete(name);
        };
      },
    } as unknown as PluginServerContext;

    const ws1Metadata: Record<string, unknown> = {};
    const wsMainMetadata: Record<string, unknown> = {};
    let workspaceListCallCount = 0;

    const fakePaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "srv_test_node", label: "Test Node" },
          hosts: [],
        }),
      },
      workspaces: {
        list: async () => {
          workspaceListCallCount += 1;
          return {
            entries: [
              {
                id: "ws_wt",
                workspaceDirectory: wtDir,
                projectRootPath: mainDir,
                workspaceKind: "worktree",
                archivingAt: null,
                background: false,
                metadata: ws1Metadata,
                labels: [],
              },
              {
                id: "ws_main",
                workspaceDirectory: mainDir,
                projectRootPath: mainDir,
                workspaceKind: "directory",
                archivingAt: null,
                background: false,
                metadata: wsMainMetadata,
                labels: [],
              },
              {
                id: "ws_bg",
                workspaceDirectory: wtDir,
                projectRootPath: mainDir,
                workspaceKind: "worktree",
                archivingAt: null,
                background: true,
                metadata: {},
                labels: [],
              },
              {
                id: "ws_archiving",
                workspaceDirectory: wtDir,
                projectRootPath: mainDir,
                workspaceKind: "worktree",
                archivingAt: "2026-11-27T09:00:00.000Z",
                background: false,
                metadata: {},
                labels: [],
              },
            ],
          };
        },
        ref: (id: string) => ({
          id,
          current: () => null,
          refresh: async () => ({
            id,
            workspaceDirectory: id === "ws_main" ? mainDir : wtDir,
            projectRootPath: mainDir,
            workspaceKind: id === "ws_main" ? "directory" : "worktree",
            archivingAt: null,
            metadata: id === "ws_main" ? wsMainMetadata : ws1Metadata,
            labels: [],
          }),
          setLabel: async () => {},
          setMetadata: async (patch: Record<string, unknown>) => {
            const target = id === "ws_main" ? wsMainMetadata : ws1Metadata;
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete target[k];
              else target[k] = v;
            }
          },
        }),
      },
      agents: {
        list: async () => ({ entries: [] }),
      },
    };

    const cleanup = contribute(fakeServer, {
      dataDir,
      hostDiscovery: {
        homeDir: path.join(tempRoot, "empty-home"),
        hostTeaConfigPaths: [],
      },
    });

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

    await callRpc(teamCollabMemberUpsertRpc, {
      member: { id: "alice", name: "Alice", email: "alice@team.local", enabled: true },
    });

    const snap1 = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
    expect(snap1.hostId).toBe("srv_test_node");
    expect(snap1.members.map((m) => m.id)).toContain("alice");
    // Background & archiving workspaces are excluded
    expect(snap1.workspaceGuards.map((g) => g.workspaceId)).toEqual(["ws_wt", "ws_main"]);
    expect(snap1.workspaceGuards.find((g) => g.workspaceId === "ws_wt")).toEqual({
      workspaceId: "ws_wt",
      isWorktree: true,
      isSharedMainCheckout: false,
      commitPushBlocked: true,
      blockReason: "unclaimed_workspace",
    });

    // Repeated unfiltered call within 5s hits cache without re-listing workspaces
    const listCountAfterFirst = workspaceListCallCount;
    const snapCached = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
    expect(workspaceListCallCount).toBe(listCountAfterFirst);
    expect(snapCached).toEqual(snap1);

    // Assigning ws_wt AND ws_main to Alice invalidates snapshot cache immediately!
    await callRpc(teamCollabWorkspaceAssignRpc, { workspaceId: "ws_wt", memberId: "alice" });
    await callRpc(teamCollabWorkspaceAssignRpc, { workspaceId: "ws_main", memberId: "alice" });
    expect(ws1Metadata[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({ id: "alice" });

    const snapAfterClaim = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
    expect(workspaceListCallCount).toBeGreaterThan(listCountAfterFirst);
    expect(snapAfterClaim.workspaceGuards.find((g) => g.workspaceId === "ws_wt")).toEqual({
      workspaceId: "ws_wt",
      isWorktree: true,
      isSharedMainCheckout: false,
      commitPushBlocked: false,
      blockReason: "none",
    });
    // Even after claiming, shared main checkout stays blocked when allowSharedLocalCheckoutCommit === false!
    expect(snapAfterClaim.workspaceGuards.find((g) => g.workspaceId === "ws_main")).toEqual({
      workspaceId: "ws_main",
      isWorktree: false,
      isSharedMainCheckout: true,
      commitPushBlocked: true,
      blockReason: "shared_main_checkout",
    });

    // Updating settings to allowSharedLocalCheckoutCommit = true invalidates cache immediately
    currentSettings = {
      ...currentSettings,
      allowSharedLocalCheckoutCommit: true,
    };
    for (const listener of settingsListeners) {
      listener({ status: "ready", revision: "rev_2", values: currentSettings });
    }

    const snapAfterPolicy = await callRpc(teamCollabSidebarSnapshotRpc, undefined);
    expect(snapAfterPolicy.policies.allowSharedLocalCheckoutCommit).toBe(true);
    expect(snapAfterPolicy.workspaceGuards.find((g) => g.workspaceId === "ws_main")).toEqual({
      workspaceId: "ws_main",
      isWorktree: false,
      isSharedMainCheckout: false,
      commitPushBlocked: false,
      blockReason: "none",
    });

    if (typeof cleanup === "function") {
      await cleanup();
    }
  });

  it("queries human permission interactions while excluding policy_guard blocks and supporting zero-turn workspaces", () => {
    const ledger = new UsageLedger({ dataDir });

    // Human native approval on ws_zero_turns (no turn_events rows)
    ledger.recordPermissionAudit({
      requestId: "req_native_allow",
      agentId: "ag_1",
      workspaceId: "ws_zero_turns",
      behavior: "allow",
      actorSource: "native_session",
      actorId: "alice",
      actorName: "Alice",
      timestamp: "2026-12-01T09:00:00.000Z",
    });
    // Later in-place UI denial on ws_mixed
    ledger.recordPermissionAudit({
      requestId: "req_ui_deny",
      agentId: "ag_2",
      workspaceId: "ws_mixed",
      behavior: "deny",
      actorSource: "in_place_ui",
      actorId: "bob",
      actorName: "Bob",
      timestamp: "2026-12-01T10:30:00.000Z",
    });
    // Policy guard block on ws_guard_only must be excluded
    ledger.recordPermissionAudit({
      requestId: "req_guard_block",
      agentId: "ag_3",
      workspaceId: "ws_guard_only",
      behavior: "deny",
      actorSource: "policy_guard",
      command: "git push",
      reason: "unclaimed",
      timestamp: "2026-12-01T12:00:00.000Z",
    });

    const full = ledger.querySidebarBriefs({
      referenceNowMs: Date.parse("2026-12-01T12:00:00.000Z"),
    });
    expect(full.workspaceInteractions).toEqual([
      { workspaceId: "ws_mixed", lastPermissionAt: "2026-12-01T10:30:00.000Z" },
      { workspaceId: "ws_zero_turns", lastPermissionAt: "2026-12-01T09:00:00.000Z" },
    ]);

    const filtered = ledger.queryWorkspaceInteractionBriefs(["ws_zero_turns", "ws_guard_only"]);
    expect(filtered).toEqual([
      { workspaceId: "ws_zero_turns", lastPermissionAt: "2026-12-01T09:00:00.000Z" },
    ]);

    expect(ledger.queryWorkspaceInteractionBriefs([])).toEqual([]);
    ledger.close();
  });
});
