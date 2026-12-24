import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.js";
import {
  computeUsageDelta,
  extractTurnPromptPreview,
  hasUsageCounters,
  sanitizePromptPreview,
  type RawUsageSnapshot,
  UsageLedger,
} from "../server/usage-ledger.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  teamCollabAuditExportRpc,
  teamCollabAuditQueryRpc,
  teamCollabAuditRecordPermissionRpc,
  teamCollabMemberRemoveRpc,
  teamCollabMemberUpsertRpc,
  teamCollabRosterStatusRpc,
  teamCollabSoundEventsSubscription,
  teamCollabUsageExportRpc,
  teamCollabUsageQueryRpc,
  teamCollabWorkspaceAssignRpc,
  UNASSIGNED_WORKSPACE_ID,
} from "../shared/contracts.js";
import { CacheWarmthInspector } from "../server/cache-warmth.js";
import { TriageMonitor } from "../server/triage-monitor.js";

function git(cwd: string, args: string[], envOverrides?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...envOverrides,
    },
  }).trim();
}

describe("UsageLedger (node:sqlite) & full plugin integration", () => {
  let tempRoot: string;
  let dataDir: string;
  let prevPaseoHome: string | undefined;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-ledger-"));
    dataDir = path.join(tempRoot, "plugin-data", "team-collab");
    prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = tempRoot;
  });

  afterEach(() => {
    if (prevPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = prevPaseoHome;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("computes usage deltas across first turn, cumulative monotonic increase, and per-turn reset providers", () => {
    // 1. First turn (no baseline)
    expect(
      computeUsageDelta(undefined, {
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 0.05,
      }),
    ).toEqual({
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 300,
      costUsd: 0.05,
    });

    // 2. Cumulative monotonic increase (Turn 2 >= Turn 1)
    expect(
      computeUsageDelta(
        {
          inputTokens: 1000,
          cachedInputTokens: 200,
          outputTokens: 300,
          totalCostUsd: 0.05,
        },
        {
          inputTokens: 2500,
          cachedInputTokens: 800,
          outputTokens: 550,
          totalCostUsd: 0.12,
        },
      ),
    ).toEqual({
      inputTokens: 1500,
      cachedInputTokens: 600,
      outputTokens: 250,
      costUsd: 0.07,
    });

    // 3. Per-turn reset provider (Turn 2 < Turn 1)
    expect(
      computeUsageDelta(
        {
          inputTokens: 2500,
          cachedInputTokens: 800,
          outputTokens: 550,
          totalCostUsd: 0.12,
        },
        {
          inputTokens: 400,
          cachedInputTokens: 50,
          outputTokens: 120,
          totalCostUsd: 0.02,
        },
      ),
    ).toEqual({
      inputTokens: 400,
      cachedInputTokens: 50,
      outputTokens: 120,
      costUsd: 0.02,
    });

    // 4. Unchanged snapshot -> 0 delta
    expect(
      computeUsageDelta(
        { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300, totalCostUsd: 0.05 },
        { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300, totalCostUsd: 0.05 },
      ),
    ).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });
  });

  it("normalizes whitespace and truncates prompt previews to 100 characters without binary leakage", () => {
    const longPrompt = `   请帮我重构   auth 模块并补充单元测试：${"A".repeat(120)}   `;
    const preview = sanitizePromptPreview(longPrompt);
    expect(preview).not.toBeNull();
    expect(Array.from(preview!).length).toBe(100);
    expect(preview!.startsWith("请帮我重构 auth 模块并补充单元测试：AAAA")).toBe(true);

    const timeline = {
      entries: [
        {
          turnId: "turn_old",
          item: { type: "user_message", text: "Old turn prompt" },
        },
        {
          turnId: "turn_current",
          item: {
            type: "user_message",
            text: `Line 1\n\n  Line 2 ${"x".repeat(110)}`,
            attachments: [{ data: "BASE64_BINARY_BLOB_SHOULD_NOT_APPEAR" }],
          },
        },
      ],
    };
    const extracted = extractTurnPromptPreview(timeline, "turn_current");
    expect(extracted).not.toBeNull();
    expect(Array.from(extracted!).length).toBe(100);
    expect(extracted).not.toContain("BASE64_BINARY_BLOB_SHOULD_NOT_APPEAR");
    expect(extracted!.startsWith("Line 1 Line 2 xxxx")).toBe(true);
  });

  it("prunes turn_events older than 90 days while permanently retaining daily_rollups and exporting valid CSV/JSON", async () => {
    const repoDir = path.join(tempRoot, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "a.txt"), "hello\n");
    git(repoDir, ["add", "a.txt"]);
    git(repoDir, ["commit", "-m", "feat: alice commit"], {
      GIT_AUTHOR_NAME: "Alice",
      GIT_AUTHOR_EMAIL: "alice@team.local",
      GIT_COMMITTER_NAME: "Alice",
      GIT_COMMITTER_EMAIL: "alice@team.local",
    });

    const ledger = new UsageLedger({ dataDir, getRetentionDays: () => 90 });
    ledger.registerRepoDirectory(repoDir);

    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-01-01T00:00:00.000Z",
    };

    // 1. Historical turn 120 days before 2026-11-24 -> 2026-07-27 (should be pruned from turn_events, kept in daily_rollups!)
    ledger.recordTurnEnd({
      agentId: "ag_hist",
      turnId: "t_old_1",
      finishedAt: "2026-07-27T10:00:00.000Z",
      startedAtMs: Date.parse("2026-07-27T09:59:50.000Z"),
      owner: aliceOwner,
      workspaceId: "wks_1",
      branch: "main",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 2000,
        cachedInputTokens: 500,
        outputTokens: 600,
        totalCostUsd: 0.08,
      },
      outcome: "completed",
      promptPreview: "Historical prompt that should expire from turn_events",
      referenceNowMs: Date.parse("2026-11-24T12:00:00.000Z"),
    });

    // 2. Recent turn on 2026-11-24 -> retained in BOTH turn_events and daily_rollups
    ledger.recordTurnEnd({
      agentId: "ag_recent",
      turnId: "t_new_1",
      finishedAt: "2026-11-24T11:00:00.000Z",
      startedAtMs: Date.parse("2026-11-24T10:59:45.000Z"),
      owner: aliceOwner,
      workspaceId: "wks_1",
      branch: "feat/ledger",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 1200,
        cachedInputTokens: 300,
        outputTokens: 400,
        totalCostUsd: 0.04,
      },
      outcome: "completed",
      promptPreview: 'Recent prompt, with comma "and quotes"',
      referenceNowMs: Date.parse("2026-11-24T12:00:00.000Z"),
    });

    const queryResult = await ledger.queryUsage({ limitTurns: 50 });

    // Totals & dailySeries preserve BOTH historical (2026-07-27) and recent (2026-11-24) rollups!
    expect(queryResult.totals).toMatchObject({
      turns: 2,
      completedTurns: 2,
      failedTurns: 0,
      inputTokens: 3200,
      cachedInputTokens: 800,
      outputTokens: 1000,
      totalCostUsd: 0.12,
      durationMs: 25_000,
      commitCount: 1,
    });
    expect(queryResult.dailySeries).toHaveLength(2);
    expect(queryResult.dailySeries.map((d) => d.date)).toEqual(["2026-07-27", "2026-11-24"]);

    // Expired turn_events row from 2026-07-27 was pruned, only recent 2026-11-24 remains
    expect(queryResult.recentTurns).toHaveLength(1);
    expect(queryResult.recentTurns[0].turnId).toBe("t_new_1");

    // Verify CSV & JSON exports
    const csvExport = await ledger.exportUsage({ format: "csv" });
    expect(csvExport.format).toBe("csv");
    expect(csvExport.rowCount).toBe(2);
    expect(csvExport.filename).toMatch(/^team-collab-usage-.*\.csv$/);
    const csvLines = csvExport.content.trim().split("\n");
    expect(csvLines).toHaveLength(3); // 1 header + 2 daily rollup rows
    expect(csvLines[0]).toContain("date,owner_id,owner_name,owner_email");

    const jsonExport = await ledger.exportUsage({ format: "json" });
    expect(jsonExport.format).toBe("json");
    expect(jsonExport.rowCount).toBe(2);
    const parsedJson = JSON.parse(jsonExport.content) as {
      totals: { turns: number; totalCostUsd: number };
      dailyRollups: unknown[];
    };
    expect(parsedJson.totals.turns).toBe(2);
    expect(parsedJson.dailyRollups).toHaveLength(2);

    ledger.close();
  });

  it("segments per-turn billing accurately across members when workspace ownership is reassigned mid-session via RPC", async () => {
    const mainRepo = path.join(tempRoot, "main-repo");
    const wtDir = path.join(tempRoot, "wt-shared");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    git(mainRepo, ["config", "user.name", "Init"]);
    git(mainRepo, ["config", "user.email", "init@local"]);
    fs.writeFileSync(path.join(mainRepo, "file.txt"), "v1\n");
    git(mainRepo, ["add", "file.txt"]);
    git(mainRepo, ["commit", "-m", "init"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/handoff", wtDir]);

    const rpcHandlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => unknown>();
    const hookHandlers = new Map<
      string,
      (payload: unknown, ctx: { paseo: unknown; signal: AbortSignal }) => unknown
    >();

    const fakeServer: PluginServerContext = {
      registerSettings(def) {
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev_1",
            values: def.schema.parse({}),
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
        send: async () => ({ status: "sent", notificationId: "n_test" }),
      },
    };

    const wsMetadata: Record<string, unknown> = {};
    const agMetadata: Record<string, unknown> = {};
    let currentAgentUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
    };
    let latestTurnText = "";
    let latestTurnId = "";

    let currentAgentStatus: "idle" | "running" = "idle";
    let reloadCalls = 0;

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          requestId: "r1",
          entries: [
            {
              id: "wks_handoff",
              projectId: "proj_1",
              projectRootPath: mainRepo,
              workspaceDirectory: wtDir,
              metadata: wsMetadata,
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          id: "wks_handoff",
          current: () => ({
            id: "wks_handoff",
            projectId: "proj_1",
            projectRootPath: mainRepo,
            workspaceDirectory: wtDir,
            metadata: wsMetadata,
          }),
          refresh: async () => ({
            id: "wks_handoff",
            projectId: "proj_1",
            projectRootPath: mainRepo,
            workspaceDirectory: wtDir,
            metadata: wsMetadata,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete wsMetadata[k];
              else wsMetadata[k] = v;
            }
          },
        }),
      },
      agents: {
        list: async () => ({
          requestId: "r2",
          entries: [
            {
              agent: {
                id: "ag_1",
                workspaceId: "wks_handoff",
                cwd: wtDir,
                status: currentAgentStatus,
                metadata: agMetadata,
              },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          id: "ag_1",
          current: () => ({
            id: "ag_1",
            workspaceId: "wks_handoff",
            cwd: wtDir,
            status: currentAgentStatus,
            provider: "codex",
            model: "gpt-5.3-codex",
            lastUsage: { ...currentAgentUsage },
            metadata: agMetadata,
          }),
          refresh: async () => ({
            agent: {
              id: "ag_1",
              workspaceId: "wks_handoff",
              cwd: wtDir,
              status: currentAgentStatus,
              provider: "codex",
              model: "gpt-5.3-codex",
              lastUsage: { ...currentAgentUsage },
              metadata: agMetadata,
            },
            project: null,
          }),
          reload: async () => {
            reloadCalls += 1;
            return null;
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete agMetadata[k];
              else agMetadata[k] = v;
            }
          },
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  turnId: latestTurnId,
                  item: { type: "user_message", text: latestTurnText },
                },
              ],
            }),
          },
        }),
      },
    };

    const cleanup = contribute(fakeServer, { dataDir });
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

    // Upsert Alice & Bob via RPC
    await callRpc(teamCollabMemberUpsertRpc, {
      member: { id: "alice", name: "Alice", email: "alice@team.local", enabled: true },
      credentials: { giteaToken: "gta_alice_token_1111", giteaUrl: "https://git.team.local" },
    });
    await callRpc(teamCollabMemberUpsertRpc, {
      member: { id: "bob", name: "Bob", email: "bob@team.local", enabled: true },
      credentials: { githubToken: "ghp_bob_token_2222" },
    });

    const rosterStatus = await callRpc(teamCollabRosterStatusRpc, undefined);
    expect(rosterStatus.members).toHaveLength(2);

    // Bind workspace to Alice -> runs Turn 1 (1000 in, 300 out, $0.05)
    await callRpc(teamCollabWorkspaceAssignRpc, {
      workspaceId: "wks_handoff",
      memberId: "alice",
    });
    expect(wsMetadata[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({ id: "alice" });

    latestTurnId = "turn_1";
    latestTurnText = "Implement initial API handler";
    await hookHandlers.get("agent.turn.before")!(
      {
        agent: {
          id: "ag_1",
          workspaceId: "wks_handoff",
          cwd: wtDir,
          provider: "codex",
          metadata: agMetadata,
        },
        turnId: "turn_1",
      },
      { paseo: fakePaseo, signal },
    );
    currentAgentUsage = {
      inputTokens: 1000,
      cachedInputTokens: 100,
      outputTokens: 300,
      totalCostUsd: 0.05,
    };
    await hookHandlers.get("agent.turn.after")!(
      {
        agent: {
          id: "ag_1",
          workspaceId: "wks_handoff",
          cwd: wtDir,
          provider: "codex",
          metadata: agMetadata,
        },
        turnId: "turn_1",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo, signal },
    );

    // Mid-session handoff while ag_1 is running Turn 2: reload is deferred until turn_2 completes!
    currentAgentStatus = "running";
    const reloadsBeforeReassign = reloadCalls;
    await callRpc(teamCollabWorkspaceAssignRpc, {
      workspaceId: "wks_handoff",
      memberId: "bob",
      handoffFromMemberId: "alice",
      confirmed: true,
    });
    expect(wsMetadata[TEAM_COLLAB_OWNER_META_KEY]).toMatchObject({ id: "bob" });
    expect(reloadCalls).toBe(reloadsBeforeReassign);

    latestTurnId = "turn_2";
    latestTurnText = "Add edge-case validation and tests";
    await hookHandlers.get("agent.turn.before")!(
      {
        agent: {
          id: "ag_1",
          workspaceId: "wks_handoff",
          cwd: wtDir,
          provider: "codex",
          metadata: agMetadata,
        },
        turnId: "turn_2",
      },
      { paseo: fakePaseo, signal },
    );
    currentAgentUsage = {
      inputTokens: 2800,
      cachedInputTokens: 500,
      outputTokens: 700,
      totalCostUsd: 0.14,
    };
    currentAgentStatus = "idle";
    await hookHandlers.get("agent.turn.after")!(
      {
        agent: {
          id: "ag_1",
          workspaceId: "wks_handoff",
          cwd: wtDir,
          provider: "codex",
          metadata: agMetadata,
        },
        turnId: "turn_2",
        outcome: { kind: "completed" },
      },
      { paseo: fakePaseo, signal },
    );
    expect(reloadCalls).toBe(reloadsBeforeReassign + 1);
    expect(hookHandlers.has("workspace.archive.after")).toBe(true);

    const summary = await callRpc(teamCollabUsageQueryRpc, {});
    expect(summary.totals).toMatchObject({
      turns: 2,
      inputTokens: 2800,
      cachedInputTokens: 500,
      outputTokens: 700,
      totalCostUsd: 0.14,
    });

    const aliceSummary = summary.byMember.find((m) => m.ownerId === "alice");
    const bobSummary = summary.byMember.find((m) => m.ownerId === "bob");
    expect(aliceSummary).toMatchObject({
      turns: 1,
      inputTokens: 1000,
      cachedInputTokens: 100,
      outputTokens: 300,
      totalCostUsd: 0.05,
    });
    expect(bobSummary).toMatchObject({
      turns: 1,
      inputTokens: 1800,
      cachedInputTokens: 400,
      outputTokens: 400,
      totalCostUsd: 0.09,
    });

    const exportedCsv = await callRpc(teamCollabUsageExportRpc, { format: "csv" });
    expect(exportedCsv.rowCount).toBe(2);

    if (typeof cleanup === "function") {
      await cleanup();
    }
  });

  it("aligns rollup dates to local timezone, includes 0-turn committers, ignores late turn.before races, and neutralizes CSV formula injection ([MEDIUM-08])", async () => {
    const repoDir = path.join(tempRoot, "repo-m08");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "c.txt"), "commit-only member\n");
    git(repoDir, ["add", "c.txt"]);
    git(repoDir, ["commit", "-m", "feat: dave manual commit"], {
      GIT_AUTHOR_NAME: "Dave",
      GIT_AUTHOR_EMAIL: "dave@team.local",
      GIT_AUTHOR_DATE: "2026-11-24T12:00:00",
      GIT_COMMITTER_NAME: "Dave",
      GIT_COMMITTER_EMAIL: "dave@team.local",
      GIT_COMMITTER_DATE: "2026-11-24T12:00:00",
    });

    const ledger = new UsageLedger({
      dataDir: path.join(tempRoot, "ledger-m08"),
      getRetentionDays: () => 90,
      getRosterMembers: () => [
        {
          id: "dave",
          name: "Dave Committer",
          email: "dave@team.local",
          enabled: true,
        },
      ],
    });
    ledger.registerRepoDirectory(repoDir);

    // 1. Local 00:30 AM on 2026-11-24 -> must record date "2026-11-24" in local timezone
    const localEarlyMorning = new Date(2026, 10, 24, 0, 30, 0);
    const formulaOwner = {
      id: "alice",
      name: "=CMD|' /C calc'!A0",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-24T00:00:00.000Z",
    };

    // 2. Out-of-order race: turn_race_1 settles in recordTurnEnd BEFORE delayed recordTurnStart arrives
    ledger.recordTurnEnd({
      agentId: "ag_race",
      turnId: "turn_race_1",
      finishedAt: localEarlyMorning,
      owner: formulaOwner,
      provider: "codex",
      model: "+gpt-formula,v1",
      currentUsage: {
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 200,
        totalCostUsd: 0.05,
      },
      outcome: "completed",
    });

    // Delayed turn.before for already-settled turn_race_1 with stale 0 usage must be ignored!
    ledger.recordTurnStart({
      agentId: "ag_race",
      turnId: "turn_race_1",
      baselineUsage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        totalCostUsd: 0,
      },
    });

    // Turn 2 finishes with cumulative 1500 input / 350 output / $0.08 -> delta must be 500 / 150 / $0.03
    ledger.recordTurnEnd({
      agentId: "ag_race",
      turnId: "turn_race_2",
      finishedAt: new Date(2026, 10, 24, 0, 35, 0),
      owner: formulaOwner,
      provider: "codex",
      model: "+gpt-formula,v1",
      currentUsage: {
        inputTokens: 1500,
        cachedInputTokens: 0,
        outputTokens: 350,
        totalCostUsd: 0.08,
      },
      outcome: "completed",
    });

    const queried = await ledger.queryUsage({
      fromDate: "2026-11-24",
      toDate: "2026-11-24",
      limitTurns: 50,
    });

    expect(queried.dailySeries).toHaveLength(1);
    expect(queried.dailySeries[0].date).toBe("2026-11-24");
    expect(queried.totals).toMatchObject({
      turns: 2,
      inputTokens: 1500,
      outputTokens: 350,
      totalCostUsd: 0.08,
      commitCount: 1,
    });

    // Dave has 0 AI turns but 1 Git commit in the window -> present in byMember!
    const daveRow = queried.byMember.find((m) => m.ownerId === "dave");
    expect(daveRow).toMatchObject({
      ownerId: "dave",
      ownerName: "Dave Committer",
      turns: 0,
      commitCount: 1,
    });

    // Outside the commit date window -> 0 commits
    const emptyWindow = await ledger.queryUsage({
      fromDate: "2025-01-01",
      toDate: "2025-01-02",
      limitTurns: 50,
    });
    expect(emptyWindow.totals.commitCount).toBe(0);
    expect(emptyWindow.byMember).toHaveLength(0);

    // 3. CSV export prefixes formula-triggering characters with single quote '
    const csv = await ledger.exportUsage({ format: "csv" });
    expect(csv.content).toContain("'=CMD|' /C calc'!A0");
    expect(csv.content).toContain("\"'+" + 'gpt-formula,v1"');

    ledger.close();
  });

  it("idempotently migrates legacy usage.sqlite preserving historical rows, enforces 0600 mode, and redacts secrets before persistence", async () => {
    fs.mkdirSync(dataDir, { recursive: true });
    const legacyDbPath = path.join(dataDir, "usage.sqlite");
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE turn_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_key TEXT UNIQUE,
        turn_id TEXT,
        timestamp TEXT NOT NULL,
        date TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        workspace_id TEXT,
        branch TEXT,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        prompt_preview TEXT
      );
      CREATE TABLE daily_rollups (
        date TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        turns INTEGER NOT NULL DEFAULT 0,
        completed_turns INTEGER NOT NULL DEFAULT 0,
        failed_turns INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (date, owner_id, provider, model)
      );
      INSERT INTO turn_events (
        turn_key, turn_id, timestamp, date, owner_id, owner_name, owner_email, owner_kind,
        workspace_id, branch, agent_id, provider, model, duration_ms, input_tokens,
        cached_input_tokens, output_tokens, cost_usd, outcome, prompt_preview
      ) VALUES (
        'ag_old:t_legacy', 't_legacy', '2026-11-25T10:00:00.000Z', '2026-11-25',
        'alice', 'Alice', 'alice@team.local', 'member',
        'ws_legacy', 'main', 'ag_old', 'claude', 'claude-sonnet-4-5',
        12000, 1500, 300, 400, 0.06, 'completed', 'Legacy turn prompt'
      );
      INSERT INTO daily_rollups VALUES (
        '2026-11-25', 'alice', 'Alice', 'alice@team.local', 'member',
        'claude', 'claude-sonnet-4-5', 1, 1, 0, 1500, 300, 400, 0.06, 12000
      );
    `);
    legacyDb.close();

    // Open twice to verify migration idempotency
    const ledger1 = new UsageLedger({ dataDir });
    ledger1.close();
    const ledger = new UsageLedger({ dataDir });

    const mode = fs.statSync(ledger.dbPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Record a new turn containing secrets
    ledger.recordTurnEnd({
      agentId: "ag_new",
      turnId: "t_redacted",
      finishedAt: "2026-11-28T10:00:00.000Z",
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@team.local",
        kind: "member",
        assignedAt: "2026-11-28T00:00:00.000Z",
      },
      workspaceId: "ws_1",
      branch: "feat/hub",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 800,
        cachedInputTokens: 200,
        outputTokens: 250,
        totalCostUsd: 0.03,
      },
      outcome: "completed",
      promptPreview: "Use Bearer secret_jwt_token_999 to test",
      resultSummary: "Updated auth with ghp_1234567890abcdef1234567890abcdef1234 removed",
      changedFiles: {
        files: ["src/auth.ts", "tests/auth.test.ts"],
        totalFiles: 2,
        editCount: 2,
        shellCount: 1,
      },
      toolCallCount: 3,
      prUrl: "https://git.team.local/org/repo/pulls/77",
      stopKind: "asks_user",
      asksUser: true,
      nudgeKind: "go-ahead",
      nudgeQuote: "Continue with sk-proj-secret1234567890abcdef?",
      referenceNowMs: Date.parse("2026-11-28T12:00:00.000Z"),
    });

    const queried = await ledger.queryUsage({ limitTurns: 10 });
    expect(queried.totals.turns).toBe(2);
    expect(queried.recentTurns).toHaveLength(2);

    const newTurn = queried.recentTurns.find((t) => t.turnId === "t_redacted")!;
    expect(newTurn.promptPreview).toContain("Bearer [REDACTED]");
    expect(newTurn.promptPreview).not.toContain("secret_jwt_token_999");
    expect(newTurn.resultSummary).not.toContain("ghp_1234567890abcdef");
    expect(newTurn.nudgeQuote).not.toContain("sk-proj-secret1234567890abcdef");
    expect(newTurn.changedFiles).toEqual({
      files: ["src/auth.ts", "tests/auth.test.ts"],
      totalFiles: 2,
      editCount: 2,
      shellCount: 1,
    });
    expect(newTurn.toolCallCount).toBe(3);
    expect(newTurn.prUrl).toBe("https://git.team.local/org/repo/pulls/77");
    expect(newTurn.stopKind).toBe("asks_user");
    expect(newTurn.asksUser).toBe(true);
    expect(newTurn.nudgeKind).toBe("go-ahead");

    const legacyTurn = queried.recentTurns.find((t) => t.turnId === "t_legacy")!;
    expect(legacyTurn.promptPreview).toBe("Legacy turn prompt");
    expect(legacyTurn.stopKind).toBe("completed");
    expect(legacyTurn.asksUser).toBe(false);

    ledger.close();
  });

  it("isolates read receipts per (readerKey, agentId), records workspace handoffs, and deduplicates daily budget alerts", () => {
    const ledger = new UsageLedger({ dataDir });
    const nowMs = Date.parse("2026-11-28T10:00:00.000Z");

    // Bob marks ag_1 read; Alice's receipt must remain absent (0% crosstalk)
    const bobReceipt = ledger.markReadReceipt({
      readerKey: "member:bob",
      agentId: "ag_1",
      workspaceId: "ws_1",
      action: "read",
      completionAt: "2026-11-28T09:50:00.000Z",
      nowMs,
    });
    expect(bobReceipt.readAt).toBe("2026-11-28T10:00:00.000Z");
    expect(ledger.getReadReceiptsForReader("member:alice").get("ag_1")).toBeUndefined();
    expect(ledger.getReadReceiptsForReader("member:bob").get("ag_1")?.readAt).toBe(
      "2026-11-28T10:00:00.000Z",
    );

    // Alice snoozes ag_1 for 1h and acknowledges a loop issue key
    const snoozeRes = ledger.markReadReceipt({
      readerKey: "member:alice",
      agentId: "ag_1",
      workspaceId: "ws_1",
      action: "snooze_1h",
      nowMs,
    });
    expect(snoozeRes.snoozeUntil).toBe("2026-11-28T11:00:00.000Z");

    const ackRes = ledger.markReadReceipt({
      readerKey: "member:alice",
      agentId: "ag_1",
      workspaceId: "ws_1",
      action: "ack",
      ackIssueKey: "loop:contract:edit",
      nowMs: nowMs + 1000,
    });
    expect(ackRes.acknowledgedIssueKey).toBe("loop:contract:edit");
    expect(
      ledger.getReadReceiptsForReader("member:bob").get("ag_1")?.acknowledgedIssueKey,
    ).toBeNull();

    // Workspace handoff persistence
    ledger.recordWorkspaceHandoff({
      workspaceId: "ws_1",
      previousOwner: { id: "alice", name: "Alice" },
      currentOwner: { id: "bob", name: "Bob" },
      assignedAt: "2026-11-28T10:05:00.000Z",
    });
    const handoffs = ledger.listWorkspaceHandoffs(["ws_1"]);
    expect(handoffs.get("ws_1")).toEqual({
      workspaceId: "ws_1",
      previousOwnerId: "alice",
      previousOwnerName: "Alice",
      currentOwnerId: "bob",
      currentOwnerName: "Bob",
      assignedAt: "2026-11-28T10:05:00.000Z",
    });

    // Daily budget alert deduplication: first claim succeeds, duplicate on same day fails, next day succeeds
    expect(
      ledger.claimBudgetAlertOnce({
        date: "2026-11-28",
        scopeKind: "member",
        scopeId: "alice",
        level: "limit_100",
        spentUsd: 20.5,
        limitUsd: 20,
        triggeredAt: "2026-11-28T10:10:00.000Z",
      }),
    ).toBe(true);
    expect(
      ledger.claimBudgetAlertOnce({
        date: "2026-11-28",
        scopeKind: "member",
        scopeId: "alice",
        level: "limit_100",
        spentUsd: 22.0,
        limitUsd: 20,
        triggeredAt: "2026-11-28T10:20:00.000Z",
      }),
    ).toBe(false);
    expect(
      ledger.claimBudgetAlertOnce({
        date: "2026-11-29",
        scopeKind: "member",
        scopeId: "alice",
        level: "limit_100",
        spentUsd: 20.1,
        limitUsd: 20,
        triggeredAt: "2026-11-29T09:00:00.000Z",
      }),
    ).toBe(true);

    ledger.close();
  });

  it("idempotently migrates legacy sqlite databases and persists multi-hop handoff events with legacy workspace_handoffs sync", () => {
    // Seed a legacy database without handoff_events / handoff_annotations
    fs.mkdirSync(dataDir, { recursive: true });
    const legacyDb = new DatabaseSync(path.join(dataDir, "usage.sqlite"));
    legacyDb.exec(`
      CREATE TABLE turn_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_key TEXT UNIQUE,
        turn_id TEXT,
        timestamp TEXT NOT NULL,
        date TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_name TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        owner_kind TEXT NOT NULL,
        workspace_id TEXT,
        branch TEXT,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        prompt_preview TEXT
      );
      CREATE TABLE workspace_handoffs (
        workspace_id TEXT PRIMARY KEY,
        previous_owner_id TEXT,
        previous_owner_name TEXT,
        current_owner_id TEXT,
        current_owner_name TEXT,
        assigned_at TEXT NOT NULL
      );
    `);
    legacyDb.close();

    const roster = [
      { id: "alice", name: "Alice", email: "alice@team.local", teams: ["be"], enabled: true },
      { id: "bob", name: "Bob", email: "bob@team.local", teams: ["fe"], enabled: true },
      { id: "carol", name: "Carol", email: "carol@team.local", teams: ["qa"], enabled: true },
      {
        id: "disabled_dev",
        name: "Disabled",
        email: "dis@team.local",
        teams: ["be"],
        enabled: false,
      },
    ];

    // Re-open twice to verify idempotent schema initialization
    const ledger1 = new UsageLedger({ dataDir, getRosterMembers: () => roster });
    ledger1.close();
    const ledger = new UsageLedger({ dataDir, getRosterMembers: () => roster });

    // Hop 1: Alice (be) hands off to @team:qa with secret token in note
    const hop1 = ledger.appendHandoffEvent({
      workspaceId: "ws_flow",
      actionKind: "handoff",
      status: "handed_off",
      fromOwnerId: "alice",
      fromOwnerName: "Alice",
      fromTeamId: "be",
      toTargetKind: "team",
      toTeamId: "qa",
      note: `Please test token ghp_1234567890abcdef1234567890abcdef and ${"X".repeat(2500)}`,
      checklist: [{ id: "c1", text: "Check Bearer sk-ant-secret123456789012", done: false }],
      gitBranch: "feat/refund",
      isDirty: true,
      dirtyFileCount: 3,
      prUrl: "https://user:pass@gitea.local/org/repo/pulls/12",
      resultSummarySnapshot: "Implemented refund endpoint",
      changedFiles: ["src/api/refund.ts", "src/api/refund.test.ts"],
      createdAt: "2026-11-29T01:00:00.000Z",
    });

    expect(hop1.seq).toBe(1);
    expect(hop1.note).not.toContain("ghp_1234567890abcdef1234567890abcdef");
    expect(hop1.note).toContain("[REDACTED_TOKEN]");
    expect(Array.from(hop1.note!).length).toBeLessThanOrEqual(2000);
    expect(hop1.checklist[0].text).not.toContain("sk-ant-secret123456789012");
    expect(hop1.prUrl).toBe("https://[REDACTED]@gitea.local/org/repo/pulls/12");

    // Legacy workspace_handoffs table must stay synchronized (null current_owner when handed to team)
    const legacyRow1 = ledger.listWorkspaceHandoffs(["ws_flow"]).get("ws_flow");
    expect(legacyRow1).toEqual({
      workspaceId: "ws_flow",
      previousOwnerId: "alice",
      previousOwnerName: "Alice",
      currentOwnerId: null,
      currentOwnerName: null,
      assignedAt: "2026-11-29T01:00:00.000Z",
    });

    // Derive suggested return target for Carol (qa): should point to Alice (enabled in roster)
    const returnForCarol = ledger.deriveSuggestedReturnTarget("ws_flow", {
      actorMemberId: "carol",
    });
    expect(returnForCarol).toEqual({
      targetKind: "member",
      memberId: "alice",
      memberName: "Alice",
      teamId: "be",
      sourceHandoffId: hop1.handoffId,
    });

    // Hop 2: Carol (qa) returns changes to @team:be
    const hop2 = ledger.appendHandoffEvent({
      workspaceId: "ws_flow",
      actionKind: "return_changes",
      status: "changes_requested",
      fromOwnerId: "carol",
      fromOwnerName: "Carol",
      fromTeamId: "qa",
      toTargetKind: "team",
      toTeamId: "be",
      note: "Found 2 bugs in refund calculation",
      createdAt: "2026-11-29T02:00:00.000Z",
    });
    expect(hop2.seq).toBe(2);

    // Hop 3: Bob claims from @team:be -> member target syncs currentOwner in workspace_handoffs
    const hop3 = ledger.appendHandoffEvent({
      workspaceId: "ws_flow",
      actionKind: "claim",
      status: "claimed",
      fromOwnerId: null,
      fromOwnerName: null,
      fromTeamId: "be",
      toTargetKind: "member",
      toMemberId: "bob",
      toMemberName: "Bob",
      toTeamId: "be",
      createdAt: "2026-11-29T03:00:00.000Z",
    });
    expect(hop3.seq).toBe(3);

    const legacyRow3 = ledger.listWorkspaceHandoffs(["ws_flow"]).get("ws_flow");
    expect(legacyRow3?.currentOwnerId).toBe("bob");
    expect(legacyRow3?.currentOwnerName).toBe("Bob");

    // Listing events returns reverse seq order; getLatestHandoffEvent & batch map return hop3
    const events = ledger.listWorkspaceHandoffEvents("ws_flow");
    expect(events.map((e) => e.seq)).toEqual([3, 2, 1]);
    expect(ledger.getLatestHandoffEvent("ws_flow")?.handoffId).toBe(hop3.handoffId);
    const batchLatest = ledger.getLatestHandoffEventsByWorkspaceIds(["ws_flow", "ws_missing"]);
    expect(batchLatest.get("ws_flow")?.handoffId).toBe(hop3.handoffId);
    expect(batchLatest.has("ws_missing")).toBe(false);

    // When previous sender is disabled in roster, deriveSuggestedReturnTarget falls back to fromTeamId
    ledger.appendHandoffEvent({
      workspaceId: "ws_fallback",
      actionKind: "handoff",
      status: "handed_off",
      fromOwnerId: "disabled_dev",
      fromOwnerName: "Disabled",
      fromTeamId: "be",
      toTargetKind: "team",
      toTeamId: "qa",
      createdAt: "2026-11-29T04:00:00.000Z",
    });
    const fallbackTarget = ledger.deriveSuggestedReturnTarget("ws_fallback", {
      actorMemberId: "carol",
    });
    expect(fallbackTarget).toEqual({
      targetKind: "team",
      memberId: null,
      memberName: null,
      teamId: "be",
      sourceHandoffId: expect.any(String),
    });

    ledger.close();
  });

  it("persists redacted annotations, tracks open/action_required counts, and transitions open <-> resolved", () => {
    const ledger = new UsageLedger({ dataDir });

    const ann1 = ledger.addHandoffAnnotation({
      workspaceId: "ws_ann",
      handoffId: "hof_1",
      anchorType: "file",
      anchorKey: "src/api/refund.ts",
      kind: "action_required",
      authorId: "carol",
      authorName: "Carol",
      authorTeamId: "qa",
      body: `Leak check Bearer secretTokenValue9999999 and ${"Z".repeat(1700)}`,
      createdAt: "2026-11-29T01:00:00.000Z",
    });

    expect(ann1.status).toBe("open");
    expect(ann1.body).not.toContain("secretTokenValue9999999");
    expect(ann1.body).toContain("Bearer [REDACTED]");
    expect(Array.from(ann1.body).length).toBeLessThanOrEqual(1500);

    const ann2 = ledger.addHandoffAnnotation({
      workspaceId: "ws_ann",
      handoffId: "hof_1",
      anchorType: "section",
      anchorKey: "summary",
      kind: "question",
      authorId: "carol",
      authorName: "Carol",
      authorTeamId: "qa",
      body: "Is idempotency key enforced?",
      createdAt: "2026-11-29T01:05:00.000Z",
    });

    let counts = ledger.getAnnotationCountsByWorkspaceIds(["ws_ann", "ws_empty"]);
    expect(counts.get("ws_ann")).toEqual({
      openAnnotationCount: 2,
      openActionRequiredCount: 1,
    });
    expect(counts.has("ws_empty")).toBe(false);

    // Resolve ann1 with redacted resolution note
    const resolved = ledger.resolveHandoffAnnotation({
      workspaceId: "ws_ann",
      annotationId: ann1.annotationId,
      status: "resolved",
      actorId: "alice",
      actorName: "Alice",
      resolutionNote: "Fixed using glpat-1234567890abcdef1234",
      resolvedAt: "2026-11-29T02:00:00.000Z",
    });
    expect(resolved?.status).toBe("resolved");
    expect(resolved?.resolvedById).toBe("alice");
    expect(resolved?.resolutionNote).toContain("[REDACTED_TOKEN]");
    expect(resolved?.resolutionNote).not.toContain("glpat-1234567890abcdef1234");
    expect(resolved?.resolvedAt).toBe("2026-11-29T02:00:00.000Z");

    counts = ledger.getAnnotationCountsByWorkspaceIds(["ws_ann"]);
    expect(counts.get("ws_ann")).toEqual({
      openAnnotationCount: 1,
      openActionRequiredCount: 0,
    });

    // Reopen ann1 -> clears resolution fields and restores action_required count
    const reopened = ledger.resolveHandoffAnnotation({
      workspaceId: "ws_ann",
      annotationId: ann1.annotationId,
      status: "open",
      actorId: "carol",
      actorName: "Carol",
    });
    expect(reopened?.status).toBe("open");
    expect(reopened?.resolvedById).toBeNull();
    expect(reopened?.resolvedByName).toBeNull();
    expect(reopened?.resolutionNote).toBeNull();
    expect(reopened?.resolvedAt).toBeNull();

    const list = ledger.listWorkspaceAnnotations("ws_ann");
    expect(list.map((a) => a.annotationId)).toEqual([ann1.annotationId, ann2.annotationId]);
    counts = ledger.getAnnotationCountsByWorkspaceIds(["ws_ann"]);
    expect(counts.get("ws_ann")).toEqual({
      openAnnotationCount: 2,
      openActionRequiredCount: 1,
    });

    ledger.close();
  });

  it("idempotently migrates handoff_events cross-host columns, merges multi-hop context without seq collision, and derives cross-host return targets", async () => {
    // 1. Seed pre-cross-host database (has handoff_events without lineage_id / source_host_id)
    fs.mkdirSync(dataDir, { recursive: true });
    const preDb = new DatabaseSync(path.join(dataDir, "usage.sqlite"));
    preDb.exec(`
      CREATE TABLE handoff_events (
        handoff_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        action_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        from_owner_id TEXT,
        from_owner_name TEXT,
        from_team_id TEXT,
        to_target_kind TEXT NOT NULL,
        to_member_id TEXT,
        to_member_name TEXT,
        to_team_id TEXT,
        note TEXT,
        checklist_json TEXT,
        git_branch TEXT,
        is_dirty INTEGER,
        dirty_file_count INTEGER,
        pr_url TEXT,
        result_summary_snapshot TEXT,
        changed_files_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_handoff_events_workspace_seq ON handoff_events(workspace_id, seq);
    `);
    preDb.close();

    const hostARoster = [
      { id: "alice", name: "Alice", email: "alice@a.local", teams: ["be"], enabled: true },
    ];
    const ledgerA = new UsageLedger({ dataDir, getRosterMembers: () => hostARoster });

    // Local events on Host A: seq 1, 2
    const ev1 = ledgerA.appendHandoffEvent({
      handoffId: "hof_1",
      workspaceId: "ws_a",
      actionKind: "handoff",
      status: "handed_off",
      fromOwnerId: "alice",
      fromOwnerName: "Alice",
      fromTeamId: "be",
      toTargetKind: "team",
      toTeamId: "qa",
      lineageId: "lin_roundtrip",
      createdAt: "2026-11-30T01:00:00.000Z",
    });
    const ev2 = ledgerA.appendHandoffEvent({
      handoffId: "hof_2",
      workspaceId: "ws_a",
      actionKind: "claim",
      status: "claimed",
      fromTeamId: "qa",
      toTargetKind: "member",
      toMemberId: "alice",
      toMemberName: "Alice",
      lineageId: "lin_roundtrip",
      createdAt: "2026-11-30T01:05:00.000Z",
    });
    const ann1 = ledgerA.addHandoffAnnotation({
      annotationId: "ann_1",
      workspaceId: "ws_a",
      handoffId: "hof_1",
      anchorType: "file",
      anchorKey: "src/app.ts",
      kind: "action_required",
      authorId: "alice",
      authorName: "Alice",
      body: "Check edge case",
      createdAt: "2026-11-30T01:02:00.000Z",
    });

    // Simulate Host B receiving A's context (seq 1, 2) + new Host B hop (hof_3 from carol on host_b)
    const dataDirB = path.join(tempRoot, "host-b-data");
    const hostBRoster = [
      { id: "carol", name: "Carol", email: "carol@b.local", teams: ["qa"], enabled: true },
    ];
    const ledgerB = new UsageLedger({ dataDir: dataDirB, getRosterMembers: () => hostBRoster });

    ledgerB.mergeCrossHostHandoffContext({
      workspaceId: "ws_b",
      lineageId: "lin_roundtrip",
      events: [ev1, ev2],
      annotations: [ann1],
      incomingEvent: {
        handoffId: "hof_from_a_to_b",
        workspaceId: "ws_b",
        actionKind: "handoff",
        status: "handed_off",
        fromOwnerId: "alice",
        fromOwnerName: "Alice",
        fromTeamId: "be",
        toTargetKind: "team",
        toTeamId: "qa",
        lineageId: "lin_roundtrip",
        sourceHostId: "host_a",
        targetHostId: "host_b",
        targetWorkspaceId: "ws_b",
        createdAt: "2026-11-30T02:00:00.000Z",
      },
    });

    // On Host B, Carol is NOT alice and alice is NOT in Host B's roster -> suggest cross-host return to host_a + alice
    const returnOnB = ledgerB.deriveSuggestedReturnTarget("ws_b", {
      actorMemberId: "carol",
      currentHostId: "host_b",
    });
    expect(returnOnB).toEqual({
      targetKind: "member",
      memberId: "alice",
      memberName: "Alice",
      teamId: "be",
      sourceHandoffId: "hof_from_a_to_b",
      hostId: "host_a",
    });

    // Carol resolves ann_1 and hands back to Host A
    ledgerB.resolveHandoffAnnotation({
      workspaceId: "ws_b",
      annotationId: "ann_1",
      status: "resolved",
      actorId: "carol",
      actorName: "Carol",
      resolutionNote: "Fixed on Host B",
      resolvedAt: "2026-11-30T02:30:00.000Z",
    });
    const evB4 = ledgerB.appendHandoffEvent({
      handoffId: "hof_from_b_claim",
      workspaceId: "ws_b",
      actionKind: "claim",
      status: "claimed",
      fromTeamId: "qa",
      toTargetKind: "member",
      toMemberId: "carol",
      toMemberName: "Carol",
      lineageId: "lin_roundtrip",
      createdAt: "2026-11-30T02:35:00.000Z",
    });

    // Host A receives round-trip back: ev1, ev2 already exist on A; hof_from_a_to_b & evB4 must be renumbered to seq 3, 4 without collision
    const bEvents = ledgerB.listWorkspaceHandoffEvents("ws_b");
    const bAnns = ledgerB.listWorkspaceAnnotations("ws_b");
    ledgerA.mergeCrossHostHandoffContext({
      workspaceId: "ws_a",
      lineageId: "lin_roundtrip",
      events: bEvents,
      annotations: bAnns,
      incomingEvent: {
        handoffId: "hof_from_b_to_a",
        workspaceId: "ws_a",
        actionKind: "handoff",
        status: "handed_off",
        fromOwnerId: "carol",
        fromOwnerName: "Carol",
        fromTeamId: "qa",
        toTargetKind: "member",
        toMemberId: "alice",
        toMemberName: "Alice",
        lineageId: "lin_roundtrip",
        sourceHostId: "host_b",
        targetHostId: "host_a",
        targetWorkspaceId: "ws_a",
        createdAt: "2026-11-30T03:00:00.000Z",
      },
    });

    const eventsOnA = ledgerA.listWorkspaceHandoffEvents("ws_a");
    expect(eventsOnA.map((e) => e.seq)).toEqual([5, 4, 3, 2, 1]);
    expect(eventsOnA[0].handoffId).toBe("hof_from_b_to_a");
    expect(eventsOnA[0].sourceHostId).toBe("host_b");
    expect(eventsOnA[0].lineageId).toBe("lin_roundtrip");
    expect(evB4.handoffId).toBe("hof_from_b_claim");

    const annsOnA = ledgerA.listWorkspaceAnnotations("ws_a");
    expect(annsOnA).toHaveLength(1);
    expect(annsOnA[0].status).toBe("resolved");
    expect(annsOnA[0].resolvedById).toBe("carol");

    // Cross-host transfer idempotency store
    ledgerB.upsertCrossHostTransfer({
      transferId: "xfr_test_1",
      status: "succeeded",
      importResult: {
        transferId: "xfr_test_1",
        lineageId: "lin_roundtrip",
        targetHostId: "host_b",
        targetHostLabel: "Host B",
        targetProjectId: "proj_b",
        targetWorkspaceId: "ws_b",
        targetWorkspacePath: "/tmp/wt",
        targetBranch: "feat/x",
        targetCommitSha: "abc1234",
        branchResolution: "create",
        reusedWorkspace: false,
        createdNewProject: false,
        mirrorSynced: true,
        launchedAgentId: null,
        completedAt: "2026-11-30T02:00:00.000Z",
      },
    });
    const xfr = ledgerB.getCrossHostTransfer("xfr_test_1");
    expect(xfr?.status).toBe("succeeded");
    expect(xfr?.importResult?.targetWorkspaceId).toBe("ws_b");

    // buildWorkspaceHandoffBriefs & recordWorkspaceHandoff pass through lineageId and migratedTo
    const migratedMeta = {
      targetHostId: "host_b",
      targetHostLabel: "Host B",
      targetWorkspaceId: "ws_b",
      targetBranch: "feat/x",
      targetCommitSha: "abc1234",
      lineageId: "lin_meta_only",
      transferId: "xfr_meta",
      migratedAt: "2026-11-30T04:00:00.000Z",
    };
    const recHandoff = ledgerA.recordWorkspaceHandoff({
      workspaceId: "ws_migrated_only",
      previousOwner: { id: "alice", name: "Alice" },
      currentOwner: null,
      lineageId: "lin_meta_only",
      migratedTo: migratedMeta,
    });
    expect(recHandoff.lineageId).toBe("lin_meta_only");
    expect(recHandoff.migratedTo).toEqual(migratedMeta);

    const monitor = new TriageMonitor({
      usageLedger: ledgerA,
      cacheWarmth: new CacheWarmthInspector(),
      getPolicies: () => DEFAULT_TEAM_COLLAB_SETTINGS,
    });
    const briefs = await monitor.buildWorkspaceHandoffBriefs([
      {
        id: "ws_meta_only",
        metadata: {
          [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_meta_only",
          [TEAM_COLLAB_MIGRATED_TO_META_KEY]: migratedMeta,
        },
      },
    ]);
    expect(briefs).toHaveLength(1);
    expect(briefs[0].lineageId).toBe("lin_meta_only");
    expect(briefs[0].migratedTo).toEqual(migratedMeta);

    // Explicit null TEAM_COLLAB_MIGRATED_TO_META_KEY in metadata MUST NOT fall back to SQLite handoff.migratedTo
    const explicitNullBriefs = await monitor.buildWorkspaceHandoffBriefs([
      {
        id: "ws_migrated_only",
        metadata: {
          [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_meta_only",
          [TEAM_COLLAB_MIGRATED_TO_META_KEY]: null,
        },
      },
    ]);
    expect(explicitNullBriefs).toHaveLength(1);
    expect(explicitNullBriefs[0].migratedTo).toBeUndefined();

    // Missing TEAM_COLLAB_MIGRATED_TO_META_KEY still falls back to SQLite handoff.migratedTo
    const fallbackBriefs = await monitor.buildWorkspaceHandoffBriefs([
      {
        id: "ws_migrated_only",
        metadata: {
          [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_meta_only",
        },
      },
    ]);
    expect(fallbackBriefs).toHaveLength(1);
    expect(fallbackBriefs[0].migratedTo).toEqual(migratedMeta);

    // clearWorkspaceMigratedTo clears migrated_to_json in SQLite
    ledgerA.clearWorkspaceMigratedTo("ws_migrated_only");
    expect(
      ledgerA.listWorkspaceHandoffs(["ws_migrated_only"]).get("ws_migrated_only")?.migratedTo,
    ).toBeUndefined();

    // mergeCrossHostHandoffContext clears migrated_to_json even when events and incomingEvent are empty
    ledgerA.recordWorkspaceHandoff({
      workspaceId: "ws_reuse_clear",
      previousOwner: { id: "alice", name: "Alice" },
      currentOwner: null,
      lineageId: "lin_reuse_clear",
      migratedTo: migratedMeta,
    });
    expect(
      ledgerA.listWorkspaceHandoffs(["ws_reuse_clear"]).get("ws_reuse_clear")?.migratedTo,
    ).toEqual(migratedMeta);
    ledgerA.mergeCrossHostHandoffContext({
      workspaceId: "ws_reuse_clear",
      lineageId: "lin_reuse_clear",
      events: [],
      annotations: [],
    });
    expect(
      ledgerA.listWorkspaceHandoffs(["ws_reuse_clear"]).get("ws_reuse_clear")?.migratedTo,
    ).toBeUndefined();

    // Annotation merge timestamp guard: stale 'open' payload must NOT revert locally resolved annotation
    const staleOpenAnn = ledgerA.addHandoffAnnotation({
      annotationId: "ann_ts_guard",
      workspaceId: "ws_ann_guard",
      handoffId: "hof_g1",
      anchorType: "file",
      anchorKey: "a.ts",
      kind: "action_required",
      authorId: "alice",
      authorName: "Alice",
      body: "Fix race",
      createdAt: "2026-11-30T01:00:00.000Z",
    });
    ledgerA.resolveHandoffAnnotation({
      workspaceId: "ws_ann_guard",
      annotationId: "ann_ts_guard",
      status: "resolved",
      actorId: "bob",
      actorName: "Bob",
      resolutionNote: "Fixed locally",
      resolvedAt: "2026-11-30T03:00:00.000Z",
    });
    ledgerA.mergeCrossHostHandoffContext({
      workspaceId: "ws_ann_guard",
      lineageId: "lin_ann_guard",
      events: [],
      annotations: [staleOpenAnn],
    });
    const guardList = ledgerA.listWorkspaceAnnotations("ws_ann_guard");
    expect(guardList).toHaveLength(1);
    expect(guardList[0].status).toBe("resolved");
    expect(guardList[0].resolvedById).toBe("bob");

    // Equal timestamp tie-breaker prefers 'resolved' over 'open'
    ledgerA.addHandoffAnnotation({
      annotationId: "ann_tie",
      workspaceId: "ws_ann_guard",
      handoffId: "hof_g1",
      anchorType: "file",
      anchorKey: "b.ts",
      kind: "question",
      authorId: "alice",
      authorName: "Alice",
      body: "Tie check",
      createdAt: "2026-11-30T04:00:00.000Z",
    });
    ledgerA.mergeCrossHostHandoffContext({
      workspaceId: "ws_ann_guard",
      lineageId: "lin_ann_guard",
      events: [],
      annotations: [
        {
          annotationId: "ann_tie",
          workspaceId: "ws_ann_guard",
          handoffId: "hof_g1",
          anchorType: "file",
          anchorKey: "b.ts",
          kind: "question",
          status: "resolved",
          authorId: "alice",
          authorName: "Alice",
          authorTeamId: null,
          body: "Tie check",
          resolutionNote: "Done at same ts",
          resolvedById: "carol",
          resolvedByName: "Carol",
          createdAt: "2026-11-30T04:00:00.000Z",
          resolvedAt: "2026-11-30T04:00:00.000Z",
        },
      ],
    });
    const tieAnn = ledgerA
      .listWorkspaceAnnotations("ws_ann_guard")
      .find((a) => a.annotationId === "ann_tie");
    expect(tieAnn?.status).toBe("resolved");
    expect(tieAnn?.resolvedById).toBe("carol");

    // Cross-host source commit idempotency store
    ledgerA.saveCrossHostSourceCommit({
      transferId: "xfr_src_commit_1",
      workspaceId: "ws_migrated_only",
      archived: true,
      migratedTo: migratedMeta,
      event: ev1,
      committedAt: "2026-11-30T04:05:00.000Z",
    });
    const savedCommit = ledgerA.getCrossHostSourceCommit("xfr_src_commit_1");
    expect(savedCommit?.workspaceId).toBe("ws_migrated_only");
    expect(savedCommit?.archived).toBe(true);
    expect(savedCommit?.migratedTo).toEqual(migratedMeta);
    expect(savedCommit?.event?.handoffId).toBe(ev1.handoffId);

    ledgerA.close();
    ledgerB.close();
  });

  it("supports today/timezone timestamp windows, hourlySeries, byWorkspace/byModel, efficiency, pagination, scoped exports, and audit_events governance", async () => {
    let auditRetentionDays = 30;
    const ledger = new UsageLedger({
      dataDir,
      getRetentionDays: () => 90,
      getAuditRetentionDays: () => auditRetentionDays,
    });

    const alice = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-28T00:00:00.000Z",
    };
    const bob = {
      id: "bob",
      name: "Bob",
      email: "bob@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-28T00:00:00.000Z",
    };

    // UTC+8 (480 min) local day 2026-11-30 spans 2026-11-29T16:00:00.000Z .. 2026-11-30T15:59:59.999Z
    // Local 01:30 = 2026-11-29T17:30:00.000Z (hour=1 in UTC+8)
    ledger.recordTurnEnd({
      agentId: "ag_tz_1",
      turnId: "t_tz_1",
      finishedAt: "2026-11-29T17:30:00.000Z",
      owner: alice,
      workspaceId: "ws_alpha",
      branch: "feat/today",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 1000,
        cachedInputTokens: 500,
        outputTokens: 200,
        totalCostUsd: 0.2,
      },
      outcome: "completed",
      promptPreview: "Implement today ledger filter",
      changedFiles: {
        files: ["client/usage-screen.tsx"],
        totalFiles: 1,
        editCount: 1,
        shellCount: 0,
      },
      stopKind: "asks_user",
    });

    // Local 14:15 = 2026-11-30T06:15:00.000Z (hour=14 in UTC+8), 0-file high-cost failed turn ($0.15 >= $0.05)
    ledger.recordTurnEnd({
      agentId: "ag_tz_1",
      turnId: "t_tz_2",
      finishedAt: "2026-11-30T06:15:00.000Z",
      owner: bob,
      workspaceId: "ws_beta",
      branch: "fix/retry",
      provider: "codex",
      model: "gpt-5.3-codex",
      currentUsage: {
        inputTokens: 2000,
        cachedInputTokens: 500,
        outputTokens: 400,
        totalCostUsd: 0.15,
      },
      outcome: "failed",
      promptPreview: "Debug failing database migration",
      changedFiles: { files: [], totalFiles: 0, editCount: 0, shellCount: 2 },
      stopKind: "failed",
    });

    // Subscription / $0 turn inside local day 2026-11-30
    ledger.recordTurnEnd({
      agentId: "ag_tz_2",
      turnId: "t_tz_3",
      finishedAt: "2026-11-30T06:45:00.000Z",
      owner: bob,
      workspaceId: "ws_alpha",
      branch: "feat/today",
      provider: "codex",
      model: "gpt-5.3-sub",
      currentUsage: {
        inputTokens: 600,
        cachedInputTokens: 300,
        outputTokens: 100,
        totalCostUsd: 0,
      },
      outcome: "completed",
      promptPreview: "Subscription quota test",
      stopKind: "completed",
    });

    // Outside local day window (local 2026-11-29 23:00 = 2026-11-29T15:00:00.000Z)
    ledger.recordTurnEnd({
      agentId: "ag_tz_3",
      turnId: "t_tz_old",
      finishedAt: "2026-11-29T15:00:00.000Z",
      owner: alice,
      workspaceId: "ws_alpha",
      branch: "main",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 5000,
        cachedInputTokens: 0,
        outputTokens: 500,
        totalCostUsd: 1.0,
      },
      outcome: "completed",
      promptPreview: "Yesterday turn outside local window",
      stopKind: "completed",
    });

    const todayWindow = {
      fromDate: "2026-11-30",
      toDate: "2026-11-30",
      fromTimestamp: "2026-11-29T16:00:00.000Z",
      toTimestamp: "2026-11-30T15:59:59.999Z",
      utcOffsetMinutes: 480,
    };

    const todayUsage = await ledger.queryUsage({
      ...todayWindow,
      limitTurns: 2,
      offsetTurns: 0,
    });
    expect(todayUsage.totals.turns).toBe(3);
    expect(todayUsage.totals.failedTurns).toBe(1);
    expect(todayUsage.totals.totalCostUsd).toBeCloseTo(0.35, 6);
    expect(todayUsage.totalMatchingTurns).toBe(3);
    expect(todayUsage.hasMoreTurns).toBe(true);
    expect(todayUsage.recentTurns).toHaveLength(2);

    // Hourly buckets mapped to UTC+8
    expect(todayUsage.hourlySeries).toHaveLength(24);
    expect(todayUsage.hourlySeries?.[1]?.turns).toBe(1);
    expect(todayUsage.hourlySeries?.[1]?.totalCostUsd).toBeCloseTo(0.2, 6);
    expect(todayUsage.hourlySeries?.[14]?.turns).toBe(2);
    expect(todayUsage.hourlySeries?.[14]?.failedTurns).toBe(1);

    // Efficiency & multi-dim breakdowns
    expect(todayUsage.efficiency?.failedTurns).toBe(1);
    expect(todayUsage.efficiency?.failedCostUsd).toBeCloseTo(0.15, 6);
    expect(todayUsage.efficiency?.zeroChangeHighCostTurns).toBe(1);
    expect(todayUsage.efficiency?.cacheHitRatePct).toBeCloseTo(26.5, 1);

    expect(todayUsage.byWorkspace?.map((w) => w.workspaceId)).toEqual(["ws_alpha", "ws_beta"]);
    expect(todayUsage.byModel?.map((m) => m.model)).toEqual([
      "claude-sonnet-4-5",
      "gpt-5.3-codex",
      "gpt-5.3-sub",
    ]);
    const subModel = todayUsage.byModel?.find((m) => m.model === "gpt-5.3-sub");
    expect(subModel?.turns).toBe(1);
    expect(subModel?.totalCostUsd).toBe(0);

    // Pagination page 2 + filtered query
    const page2 = await ledger.queryUsage({ ...todayWindow, limitTurns: 2, offsetTurns: 2 });
    expect(page2.recentTurns).toHaveLength(1);
    expect(page2.hasMoreTurns).toBe(false);

    const filteredTurns = await ledger.queryUsage({
      ...todayWindow,
      workspaceId: "ws_beta",
      stopKind: "failed",
      searchQuery: "migration",
      limitTurns: 50,
    });
    expect(filteredTurns.totalMatchingTurns).toBe(1);
    expect(filteredTurns.recentTurns[0]?.turnId).toBe("t_tz_2");

    // Scoped exports: turns (truncated when limitRows < total) & rollups
    const turnsCsv = await ledger.exportUsage({
      ...todayWindow,
      scope: "turns",
      format: "csv",
      limitRows: 2,
    });
    expect(turnsCsv.rowCount).toBe(2);
    expect(turnsCsv.truncated).toBe(true);
    expect(turnsCsv.content).toContain("timestamp,owner_id,owner_name,workspace_id");

    const rollupsJson = await ledger.exportUsage({
      ...todayWindow,
      scope: "rollups",
      format: "json",
    });
    const parsedRollups = JSON.parse(rollupsJson.content) as {
      totals: { turns: number };
      dailyRollups: unknown[];
    };
    expect(parsedRollups.totals.turns).toBe(3);
    expect(parsedRollups.dailyRollups.length).toBeGreaterThanOrEqual(2);

    // Rollups export honors active workspace/stopKind filters (M3 parity)
    const filteredRollupJson = await ledger.exportUsage({
      ...todayWindow,
      workspaceId: "ws_beta",
      stopKind: "failed",
      scope: "rollups",
      format: "json",
    });
    const parsedFilteredRollups = JSON.parse(filteredRollupJson.content) as {
      totals: { turns: number };
      dailyRollups: unknown[];
    };
    expect(parsedFilteredRollups.totals.turns).toBe(1);
    expect(parsedFilteredRollups.dailyRollups).toHaveLength(1);

    // Unassigned workspace sentinel filter (H2)
    ledger.recordTurnEnd({
      agentId: "ag_unassigned",
      turnId: "t_no_ws",
      finishedAt: "2026-11-30T07:30:00.000Z",
      owner: alice,
      workspaceId: undefined,
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 20,
        totalCostUsd: 0.01,
      },
      outcome: "completed",
      promptPreview: "No workspace test",
      stopKind: "completed",
    });
    const unassignedQuery = await ledger.queryUsage({
      workspaceId: UNASSIGNED_WORKSPACE_ID,
      limitTurns: 20,
    });
    expect(unassignedQuery.totalMatchingTurns).toBe(1);
    expect(unassignedQuery.recentTurns[0]?.turnId).toBe("t_no_ws");
    expect(unassignedQuery.byWorkspace?.[0]?.workspaceId).toBe(UNASSIGNED_WORKSPACE_ID);

    // Audit retention floor: even when auditRetentionDays (30) < retentionDays (90), 60-day old audit event is retained
    ledger.recordAuditEvent({
      category: "workspace_lifecycle",
      action: "workspace.assigned",
      riskLevel: "info",
      actorSource: "plugin_rpc",
      actorId: "alice",
      summary: "60 days ago assignment",
      timestamp: "2026-10-01T08:00:00.000Z",
      referenceNowMs: Date.parse("2026-11-30T08:00:00.000Z"),
    });
    auditRetentionDays = 180;
    const retainedCheck = ledger.queryAuditEvents({ limit: 10 });
    expect(retainedCheck.totalCount).toBe(1);

    // 1. native_session arrives first (alice/Alice), then in_place_ui (bob/Bob) replaces actor triple atomically (H4)
    ledger.recordPermissionAudit({
      requestId: "req_merge_1",
      agentId: "ag_tz_1",
      workspaceId: "ws_alpha",
      behavior: "allow",
      isPersistent: false,
      actorSource: "native_session",
      actorId: "alice",
      actorName: "Alice",
      toolName: "Bash",
      command: "export TOKEN=ghp_1234567890abcdef1234567890abcdef1234",
      timestamp: "2026-11-30T07:00:00.000Z",
    });
    const mergedUiSecond = ledger.recordPermissionAudit({
      requestId: "req_merge_1",
      agentId: "ag_tz_1",
      workspaceId: "ws_alpha",
      behavior: "allow",
      isPersistent: true,
      actorSource: "in_place_ui",
      actorId: "bob",
      actorName: "Bob",
      deviceReaderId: "dev_mac_1",
      isCrossMember: true,
      crossMemberChoice: "act_only",
      targetOwnerId: "alice",
      targetOwnerName: "Alice",
      toolName: "Bash",
      command: "export TOKEN=ghp_1234567890abcdef1234567890abcdef1234",
      timestamp: "2026-11-30T07:00:01.000Z",
    });
    expect(mergedUiSecond.actorId).toBe("bob");
    expect(mergedUiSecond.actorName).toBe("Bob");
    expect(mergedUiSecond.actorSource).toBe("in_place_ui");
    expect(mergedUiSecond.deviceReaderId).toBe("dev_mac_1");
    expect(mergedUiSecond.riskLevel).toBe("high");
    expect(mergedUiSecond.detail).not.toContain("ghp_1234567890");
    expect(mergedUiSecond.detail).toContain("[REDACTED_TOKEN]");

    // 2. Reverse arrival: in_place_ui (bob, non-persistent) first, native_session (alice, persistent) later keeps bob AND upgrades persistent summary
    ledger.recordPermissionAudit({
      requestId: "req_merge_2",
      agentId: "ag_tz_1",
      workspaceId: "ws_beta",
      behavior: "allow",
      isPersistent: false,
      actorSource: "in_place_ui",
      actorId: "bob",
      actorName: "Bob",
      deviceReaderId: "dev_phone_2",
      toolName: "Write",
      filePath: "/etc/passwd",
      timestamp: "2026-11-30T07:05:00.000Z",
    });
    const mergedReverse = ledger.recordPermissionAudit({
      requestId: "req_merge_2",
      agentId: "ag_tz_1",
      workspaceId: "ws_beta",
      behavior: "allow",
      isPersistent: true,
      actorSource: "native_session",
      actorId: "alice",
      actorName: "Alice",
      toolName: "Write",
      timestamp: "2026-11-30T07:05:01.000Z",
    });
    expect(mergedReverse.actorId).toBe("bob");
    expect(mergedReverse.actorName).toBe("Bob");
    expect(mergedReverse.actorSource).toBe("in_place_ui");
    expect(mergedReverse.isPersistent).toBe(true);
    expect(mergedReverse.action).toBe("permission.allow_persistent");
    expect(mergedReverse.summary).toMatch(/^Always allowed:/);
    expect(mergedReverse.riskLevel).toBe("high");

    // 2b. policy_guard arriving after native_session clears workspace owner attribution cleanly
    ledger.recordPermissionAudit({
      requestId: "req_guard_race",
      agentId: "ag_tz_1",
      workspaceId: "ws_beta",
      behavior: "deny",
      actorSource: "native_session",
      actorId: "alice",
      actorName: "Alice",
      toolName: "Bash",
      command: "git push --force",
      timestamp: "2026-11-30T07:06:00.000Z",
    });
    const mergedGuard = ledger.recordPermissionAudit({
      requestId: "req_guard_race",
      agentId: "ag_tz_1",
      workspaceId: "ws_beta",
      behavior: "deny",
      actorSource: "policy_guard",
      targetOwnerId: "alice",
      targetOwnerName: "Alice",
      toolName: "Bash",
      command: "git push --force",
      timestamp: "2026-11-30T07:06:01.000Z",
    });
    expect(mergedGuard.actorSource).toBe("policy_guard");
    expect(mergedGuard.actorId).toBeNull();
    expect(mergedGuard.actorName).toBeNull();
    expect(mergedGuard.action).toBe("guard.block_git_write");
    expect(mergedGuard.summary).toMatch(/^Guard blocked:/);

    // 3. Long detail + secret redaction capped at 500 chars
    const longAudit = ledger.recordAuditEvent({
      category: "policy_change",
      action: "policy.update",
      riskLevel: "medium",
      actorSource: "in_place_ui",
      actorId: "alice",
      summary: "Updated policy with sk-proj-abcdef1234567890abcdef",
      detail: `sk-proj-abcdef1234567890abcdef ${"x".repeat(700)}`,
      timestamp: "2026-11-30T07:10:00.000Z",
    });
    expect(longAudit.summary).not.toContain("sk-proj-abcdef");
    expect(longAudit.detail).not.toContain("sk-proj-abcdef");
    expect(longAudit.detail?.length).toBe(500);

    const auditQuery = ledger.queryAuditEvents({
      riskLevel: "high",
      limit: 10,
    });
    expect(auditQuery.totalCount).toBe(3);
    expect(auditQuery.countsByRisk.high).toBe(3);
    expect(auditQuery.countsByRisk.medium).toBe(1);
    expect(auditQuery.countsByRisk.info).toBe(1);

    const auditCsv = ledger.exportAuditEvents({ format: "csv", limitRows: 10 });
    expect(auditCsv.rowCount).toBe(5);
    expect(auditCsv.content).toContain("timestamp,audit_id,category,action,risk_level");

    ledger.close();
  });

  it("wires contribute(server) policy_change diff, permission_before guard, permission_after, member admin, archive, and audit RPCs", async () => {
    const rpcHandlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => unknown>();
    const hookHandlers = new Map<
      string,
      (payload: unknown, ctx: { paseo: unknown; signal: AbortSignal }) => unknown
    >();
    const settingsListeners = new Set<(val: unknown) => void>();

    let liveSettingsValues: Record<string, unknown> = {};
    const fakeServer: PluginServerContext = {
      registerSettings(def) {
        liveSettingsValues = def.schema.parse({}) as Record<string, unknown>;
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev_1",
            values: liveSettingsValues as ReturnType<typeof def.schema.parse>,
          }),
          subscribe: (fn) => {
            settingsListeners.add(fn as (val: unknown) => void);
            return () => {
              settingsListeners.delete(fn as (val: unknown) => void);
            };
          },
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
        send: async () => ({ status: "sent", notificationId: "n_audit" }),
      },
    };

    const wsMetadata: Record<string, unknown> = {};
    const fakePaseo = {
      workspaces: {
        list: async () => ({
          requestId: "r1",
          entries: [
            {
              id: "ws_audit",
              projectId: "proj_1",
              projectRootPath: tempRoot,
              workspaceDirectory: path.join(tempRoot, "wt_audit"),
              metadata: wsMetadata,
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          id: "ws_audit",
          current: () => ({
            id: "ws_audit",
            projectId: "proj_1",
            projectRootPath: tempRoot,
            workspaceDirectory: path.join(tempRoot, "wt_audit"),
            metadata: wsMetadata,
          }),
          refresh: async () => ({
            id: "ws_audit",
            projectId: "proj_1",
            projectRootPath: tempRoot,
            workspaceDirectory: path.join(tempRoot, "wt_audit"),
            metadata: wsMetadata,
          }),
          setMetadata: async (patch: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete wsMetadata[k];
              else wsMetadata[k] = v;
            }
          },
        }),
      },
      agents: {
        list: async () => ({
          requestId: "r2",
          entries: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          id: "ag_audit",
          current: () => ({
            id: "ag_audit",
            workspaceId: "ws_audit",
            cwd: path.join(tempRoot, "wt_audit"),
            status: "idle",
            provider: "claude",
            model: "claude-sonnet-4-5",
            metadata: {},
          }),
          refresh: async () => ({
            agent: {
              id: "ag_audit",
              workspaceId: "ws_audit",
              cwd: path.join(tempRoot, "wt_audit"),
              status: "idle",
              provider: "claude",
              model: "claude-sonnet-4-5",
              metadata: {},
            },
            project: null,
          }),
          reload: async () => null,
          setMetadata: async () => {},
          respondToPermission: async () => {},
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    };

    const cleanup = contribute(fakeServer, { dataDir });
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

    // Member upsert + workspace assign + permission blocked guard + native permission + UI merge + archive + member remove
    await callRpc(teamCollabMemberUpsertRpc, {
      member: { id: "alice", name: "Alice", email: "alice@team.local", enabled: true },
      actorMemberId: "alice",
      deviceReaderId: "dev_admin",
    });

    // Baseline settings subscribe emission must NOT emit policy_change audit; subsequent diff MUST emit
    for (const listener of settingsListeners) {
      listener({ status: "ready", revision: "rev_1", values: { ...liveSettingsValues } });
    }
    const updatedSettings = {
      ...liveSettingsValues,
      blockUnclaimedGitCommitPush: true,
      auditRetentionDays: 365,
    };
    liveSettingsValues = updatedSettings;
    for (const listener of settingsListeners) {
      listener({ status: "ready", revision: "rev_2", values: updatedSettings });
    }

    // Unclaimed git commit permission request -> blocked by policy guard -> guard.block_git_write audit event
    await hookHandlers.get("agent.permission.before")!(
      {
        agent: {
          id: "ag_audit",
          workspaceId: "ws_audit",
          cwd: path.join(tempRoot, "wt_audit"),
          metadata: {},
        },
        request: {
          id: "perm_blocked_1",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: 'git commit -m "blocked"' },
        },
      },
      { paseo: fakePaseo, signal },
    );

    // Assign workspace -> permission before/after -> UI audit merge -> archive -> remove member
    await callRpc(teamCollabWorkspaceAssignRpc, {
      workspaceId: "ws_audit",
      memberId: "alice",
      actorMemberId: "alice",
      deviceReaderId: "dev_admin",
    });

    await hookHandlers.get("agent.permission.before")!(
      {
        agent: {
          id: "ag_audit",
          workspaceId: "ws_audit",
          cwd: path.join(tempRoot, "wt_audit"),
          metadata: {},
        },
        request: {
          id: "perm_ok_1",
          kind: "tool",
          name: "Bash",
          detail: { type: "shell", command: "npm test" },
        },
      },
      { paseo: fakePaseo, signal },
    );

    await hookHandlers.get("agent.permission.after")!(
      {
        agent: {
          id: "ag_audit",
          workspaceId: "ws_audit",
          cwd: path.join(tempRoot, "wt_audit"),
          metadata: {},
        },
        requestId: "perm_ok_1",
        resolution: { behavior: "allow" },
      },
      { paseo: fakePaseo, signal },
    );

    await callRpc(teamCollabAuditRecordPermissionRpc, {
      requestId: "perm_ok_1",
      agentId: "ag_audit",
      workspaceId: "ws_audit",
      behavior: "allow",
      actorMemberId: "alice",
      deviceReaderId: "dev_admin",
      toolName: "Bash",
      command: "npm test",
    });

    // Pure native_session event without UI RPC override must also persist via agent.permission.after
    await hookHandlers.get("agent.permission.before")!(
      {
        agent: {
          id: "ag_audit",
          workspaceId: "ws_audit",
          cwd: path.join(tempRoot, "wt_audit"),
          metadata: {},
        },
        request: {
          id: "perm_native_only",
          kind: "tool",
          name: "Write",
          detail: { type: "write", filePath: "README.md" },
        },
      },
      { paseo: fakePaseo, signal },
    );
    await hookHandlers.get("agent.permission.after")!(
      {
        agent: {
          id: "ag_audit",
          workspaceId: "ws_audit",
          cwd: path.join(tempRoot, "wt_audit"),
          metadata: {},
        },
        requestId: "perm_native_only",
        resolution: { behavior: "deny", message: "skip" },
      },
      { paseo: fakePaseo, signal },
    );

    await hookHandlers.get("workspace.archive.after")!(
      {
        workspace: {
          id: "ws_audit",
          projectRootPath: tempRoot,
          workspaceDirectory: path.join(tempRoot, "wt_audit"),
          metadata: wsMetadata,
        },
      },
      { paseo: fakePaseo, signal },
    );

    await callRpc(teamCollabMemberRemoveRpc, {
      memberId: "alice",
      actorMemberId: "admin_1",
      deviceReaderId: "dev_admin",
    });

    const auditList = await callRpc(teamCollabAuditQueryRpc, { limit: 50 });
    const actions = auditList.events.map((e) => e.action);
    expect(actions).toContain("policy.update");
    expect(actions).toContain("member.upsert");
    expect(actions).toContain("guard.block_git_write");
    expect(actions).toContain("workspace.assign");
    expect(actions).toContain("permission.allow");
    expect(actions).toContain("permission.deny");
    expect(actions).toContain("workspace.archive");
    expect(actions).toContain("member.remove");
    const uiMergedEv = auditList.events.find((e) => e.requestId === "perm_ok_1");
    expect(uiMergedEv?.actorSource).toBe("in_place_ui");
    expect(uiMergedEv?.actorName).toBe("Alice");
    const nativeOnlyEv = auditList.events.find((e) => e.requestId === "perm_native_only");
    expect(nativeOnlyEv?.actorSource).toBe("native_session");

    const exported = await callRpc(teamCollabAuditExportRpc, { format: "json" });
    const exportedJson = JSON.parse(exported.content) as { events: unknown[] };
    expect(exportedJson.events).toHaveLength(exported.rowCount);
    expect(exported.rowCount).toBeGreaterThanOrEqual(7);

    cleanup?.();
  });

  it("hardens computeUsageDelta and UsageLedger baselines against empty-shell and partial lastUsage snapshots", async () => {
    const emptyShell = { contextWindowUsedTokens: 18_000 } as unknown as RawUsageSnapshot;
    expect(hasUsageCounters(undefined)).toBe(false);
    expect(hasUsageCounters(null)).toBe(false);
    expect(hasUsageCounters({})).toBe(false);
    expect(hasUsageCounters(emptyShell)).toBe(false);
    expect(
      hasUsageCounters({
        inputTokens: Number.NaN,
        cachedInputTokens: Number.POSITIVE_INFINITY,
        outputTokens: Number.NEGATIVE_INFINITY,
        totalCostUsd: Number.NaN,
      }),
    ).toBe(false);
    expect(hasUsageCounters({ inputTokens: 0 })).toBe(true);
    expect(hasUsageCounters({ totalCostUsd: 0.01 })).toBe(true);

    // Missing totalCostUsd in `after` must NOT trigger per-turn reset when token counters advance monotonically
    expect(
      computeUsageDelta(
        {
          inputTokens: 1000,
          cachedInputTokens: 200,
          outputTokens: 300,
          totalCostUsd: 0.05,
        },
        {
          inputTokens: 1600,
          cachedInputTokens: 350,
          outputTokens: 450,
        },
      ),
    ).toEqual({
      inputTokens: 600,
      cachedInputTokens: 150,
      outputTokens: 150,
      costUsd: 0,
    });

    // Empty-shell `after` (all 4 counters undefined) yields zero delta
    expect(
      computeUsageDelta(
        {
          inputTokens: 1000,
          cachedInputTokens: 200,
          outputTokens: 300,
          totalCostUsd: 0.05,
        },
        emptyShell,
      ),
    ).toEqual({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });

    const ledger = new UsageLedger({ dataDir });
    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-11-30T00:00:00.000Z",
    };

    // Turn 1: full cumulative counters
    ledger.recordTurnStart({
      agentId: "ag_compact",
      turnId: "turn_1",
      startedAtMs: Date.parse("2026-11-30T10:00:00.000Z"),
      baselineUsage: undefined,
    });
    ledger.recordTurnEnd({
      agentId: "ag_compact",
      turnId: "turn_1",
      finishedAt: "2026-11-30T10:00:10.000Z",
      owner: aliceOwner,
      workspaceId: "wks_compact",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 300,
        totalCostUsd: 0.05,
      },
      outcome: "completed",
      referenceNowMs: Date.parse("2026-11-30T12:00:00.000Z"),
    });

    // Turn 2: Claude compact overwrites agent.lastUsage with empty shell (contextWindowUsedTokens only)
    ledger.recordTurnStart({
      agentId: "ag_compact",
      turnId: "turn_2",
      startedAtMs: Date.parse("2026-11-30T10:01:00.000Z"),
      baselineUsage: emptyShell,
    });
    ledger.recordTurnEnd({
      agentId: "ag_compact",
      turnId: "turn_2",
      finishedAt: "2026-11-30T10:01:10.000Z",
      owner: aliceOwner,
      workspaceId: "wks_compact",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: emptyShell,
      outcome: "completed",
      referenceNowMs: Date.parse("2026-11-30T12:00:00.000Z"),
    });

    // Turn 3: start still sees empty shell, end reports partial usage without totalCostUsd
    ledger.recordTurnStart({
      agentId: "ag_compact",
      turnId: "turn_3",
      startedAtMs: Date.parse("2026-11-30T10:02:00.000Z"),
      baselineUsage: emptyShell,
    });
    ledger.recordTurnEnd({
      agentId: "ag_compact",
      turnId: "turn_3",
      finishedAt: "2026-11-30T10:02:10.000Z",
      owner: aliceOwner,
      workspaceId: "wks_compact",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 1600,
        cachedInputTokens: 350,
        outputTokens: 450,
      },
      outcome: "completed",
      referenceNowMs: Date.parse("2026-11-30T12:00:00.000Z"),
    });

    // Turn 4: start sees partial usage without totalCostUsd, end restores full usage including totalCostUsd
    ledger.recordTurnStart({
      agentId: "ag_compact",
      turnId: "turn_4",
      startedAtMs: Date.parse("2026-11-30T10:03:00.000Z"),
      baselineUsage: {
        inputTokens: 1600,
        cachedInputTokens: 350,
        outputTokens: 450,
      },
    });
    ledger.recordTurnEnd({
      agentId: "ag_compact",
      turnId: "turn_4",
      finishedAt: "2026-11-30T10:03:10.000Z",
      owner: aliceOwner,
      workspaceId: "wks_compact",
      provider: "claude",
      model: "claude-sonnet-4-5",
      currentUsage: {
        inputTokens: 2000,
        cachedInputTokens: 500,
        outputTokens: 600,
        totalCostUsd: 0.09,
      },
      outcome: "completed",
      referenceNowMs: Date.parse("2026-11-30T12:00:00.000Z"),
    });

    const summary = await ledger.queryUsage({ limitTurns: 10 });
    expect(summary.totals).toMatchObject({
      turns: 4,
      inputTokens: 2000,
      cachedInputTokens: 500,
      outputTokens: 600,
      totalCostUsd: 0.09,
    });

    const byTurn = new Map(summary.recentTurns.map((t) => [t.turnId, t]));
    expect(byTurn.get("turn_1")).toMatchObject({
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 300,
      costUsd: 0.05,
    });
    expect(byTurn.get("turn_2")).toMatchObject({
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });
    expect(byTurn.get("turn_3")).toMatchObject({
      inputTokens: 600,
      cachedInputTokens: 150,
      outputTokens: 150,
      costUsd: 0,
    });
    expect(byTurn.get("turn_4")).toMatchObject({
      inputTokens: 400,
      cachedInputTokens: 150,
      outputTokens: 150,
      costUsd: 0.04,
    });

    ledger.close();
  });

  it("caches prepared statements, uses WAL synchronous=NORMAL, and prunes auxiliary tables safely", () => {
    const ledger = new UsageLedger({ dataDir, getRetentionDays: () => 30 });
    const internalDb = (ledger as unknown as { db: DatabaseSync }).db;
    const syncRow = internalDb.prepare("PRAGMA synchronous").get() as { synchronous?: number };
    expect(syncRow.synchronous).toBe(1); // NORMAL in SQLite WAL

    const originalPrepare = internalDb.prepare.bind(internalDb);
    let prepareCalls = 0;
    internalDb.prepare = ((sql: string) => {
      prepareCalls += 1;
      return originalPrepare(sql);
    }) as typeof internalDb.prepare;

    const aliceOwner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-01-01T00:00:00.000Z",
    };

    for (let i = 1; i <= 5; i += 1) {
      ledger.recordTurnEnd({
        agentId: "ag_stmt",
        turnId: `t_stmt_${i}`,
        finishedAt: "2026-11-30T10:00:00.000Z",
        owner: aliceOwner,
        workspaceId: "wks_stmt",
        provider: "claude",
        model: "claude-sonnet-4-5",
        outcome: "completed",
        referenceNowMs: Date.parse("2026-11-30T12:00:00.000Z"),
      });
    }
    const preparesAfterFiveTurns = prepareCalls;
    for (let i = 6; i <= 10; i += 1) {
      ledger.recordTurnEnd({
        agentId: "ag_stmt",
        turnId: `t_stmt_${i}`,
        finishedAt: "2026-11-30T10:01:00.000Z",
        owner: aliceOwner,
        workspaceId: "wks_stmt",
        provider: "claude",
        model: "claude-sonnet-4-5",
        outcome: "completed",
        referenceNowMs: Date.parse("2026-11-30T12:00:00.000Z"),
      });
    }
    // Second batch on same day should compile zero new statements
    expect(prepareCalls).toBe(preparesAfterFiveTurns);

    // Seed old auxiliary rows before retention cutoff (30 days before 2026-11-30)
    internalDb
      .prepare(
        `INSERT INTO budget_alert_events (date, scope_kind, scope_id, level, triggered_at, spent_usd, limit_usd) VALUES (?, 'member', 'alice', 'warn', ?, 5, 10)`,
      )
      .run("2026-09-01", "2026-09-01T10:00:00.000Z");
    internalDb
      .prepare(
        `INSERT INTO cross_host_transfers (transfer_id, status, updated_at) VALUES ('tr_old', 'completed', ?)`,
      )
      .run("2026-09-01T10:00:00.000Z");
    internalDb
      .prepare(
        `INSERT INTO handoff_events (handoff_id, workspace_id, seq, action_kind, status, to_target_kind, created_at) VALUES ('ho_1', 'wks_stmt', 1, 'handoff', 'claimed', 'member', ?)`,
      )
      .run("2026-09-01T10:00:00.000Z");
    internalDb
      .prepare(
        `INSERT INTO handoff_events (handoff_id, workspace_id, seq, action_kind, status, to_target_kind, created_at) VALUES ('ho_2', 'wks_stmt', 2, 'handoff', 'pending', 'member', ?)`,
      )
      .run("2026-09-02T10:00:00.000Z");
    internalDb
      .prepare(
        `INSERT INTO handoff_annotations (annotation_id, workspace_id, anchor_type, anchor_key, kind, status, author_id, author_name, body, created_at, resolved_at) VALUES ('ann_open', 'wks_stmt', 'workspace', 'general', 'note', 'open', 'alice', 'Alice', 'Keep open', '2026-09-01T10:00:00.000Z', NULL)`,
      )
      .run();
    internalDb
      .prepare(
        `INSERT INTO handoff_annotations (annotation_id, workspace_id, anchor_type, anchor_key, kind, status, author_id, author_name, body, created_at, resolved_at) VALUES ('ann_resolved', 'wks_stmt', 'workspace', 'general', 'note', 'resolved', 'alice', 'Alice', 'Old resolved', '2026-09-01T10:00:00.000Z', '2026-09-02T10:00:00.000Z')`,
      )
      .run();

    // Advance reference day to trigger retention prune
    ledger.recordTurnEnd({
      agentId: "ag_stmt",
      turnId: "t_stmt_next_day",
      finishedAt: "2026-12-01T10:00:00.000Z",
      owner: aliceOwner,
      workspaceId: "wks_stmt",
      provider: "claude",
      model: "claude-sonnet-4-5",
      outcome: "completed",
      referenceNowMs: Date.parse("2026-12-01T12:00:00.000Z"),
    });

    const alertCnt = (
      internalDb.prepare(`SELECT COUNT(*) AS c FROM budget_alert_events`).get() as { c: number }
    ).c;
    const transferCnt = (
      internalDb.prepare(`SELECT COUNT(*) AS c FROM cross_host_transfers`).get() as { c: number }
    ).c;
    const handoffIds = (
      internalDb.prepare(`SELECT handoff_id FROM handoff_events ORDER BY seq ASC`).all() as Array<{
        handoff_id: string;
      }>
    ).map((r) => r.handoff_id);
    const annIds = (
      internalDb.prepare(`SELECT annotation_id FROM handoff_annotations`).all() as Array<{
        annotation_id: string;
      }>
    ).map((r) => r.annotation_id);

    expect(alertCnt).toBe(0);
    expect(transferCnt).toBe(0);
    expect(handoffIds).toEqual(["ho_2"]); // latest event preserved even if old
    expect(annIds).toEqual(["ann_open"]); // open annotation preserved, old resolved pruned

    ledger.close();
  });

  it("caches resolved git common-dir across repeated queryUsage calls without re-running rev-parse", async () => {
    const repoDir = path.join(tempRoot, "repo-commit-cache");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "Alice"]);
    git(repoDir, ["config", "user.email", "alice@team.local"]);
    fs.writeFileSync(path.join(repoDir, "a.txt"), "hello\n", "utf8");
    git(repoDir, ["add", "a.txt"]);
    git(repoDir, ["commit", "-m", "init"]);

    const ledger = new UsageLedger({ dataDir });
    ledger.registerRepoDirectory(repoDir);

    const resolveSpy = vi.spyOn(
      ledger as unknown as {
        resolveRepoCommonDir: (dir: string, now: number) => Promise<string | null>;
      },
      "resolveRepoCommonDir",
    );

    const first = await ledger.queryUsage({ limitTurns: 10 });
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    const cacheMap = (ledger as unknown as { commonRepoDirCache: Map<string, unknown> })
      .commonRepoDirCache;
    expect(cacheMap.size).toBe(1);

    const second = await ledger.queryUsage({ limitTurns: 10 });
    expect(second.totals.commitCount).toBe(first.totals.commitCount);

    ledger.close();
  });

  it("prefers explicit valid durationMs in recordTurnEnd and falls back safely for null/negative/NaN", async () => {
    const ledger = new UsageLedger({ dataDir });
    const owner = {
      id: "alice",
      name: "Alice",
      email: "alice@team.local",
      kind: "member" as const,
      assignedAt: "2026-12-20T00:00:00.000Z",
    };

    const tStart = Date.parse("2026-12-20T10:00:00.000Z");
    const tEnd = Date.parse("2026-12-20T10:00:12.000Z");

    // 1. Explicit positive durationMs overrides finishedMs - startedAtMs
    ledger.recordTurnEnd({
      agentId: "ag_dur",
      turnId: "turn_explicit_float",
      startedAtMs: tStart,
      finishedAt: new Date(tEnd),
      durationMs: 4321.6,
      owner,
      provider: "codex",
      model: "gpt-5.3-codex",
      outcome: "completed",
      referenceNowMs: tEnd,
    });

    // 2. Explicit 0 durationMs is respected
    ledger.recordTurnEnd({
      agentId: "ag_dur",
      turnId: "turn_explicit_zero",
      startedAtMs: tStart,
      finishedAt: new Date(tEnd),
      durationMs: 0,
      owner,
      provider: "codex",
      model: "gpt-5.3-codex",
      outcome: "completed",
      referenceNowMs: tEnd,
    });

    // 3. Invalid durationMs (negative / NaN / null) falls back to finishedMs - startedAtMs (12000ms)
    ledger.recordTurnEnd({
      agentId: "ag_dur",
      turnId: "turn_invalid_neg",
      startedAtMs: tStart,
      finishedAt: new Date(tEnd),
      durationMs: -50,
      owner,
      provider: "codex",
      model: "gpt-5.3-codex",
      outcome: "completed",
      referenceNowMs: tEnd,
    });
    ledger.recordTurnEnd({
      agentId: "ag_dur",
      turnId: "turn_invalid_nan",
      startedAtMs: tStart,
      finishedAt: new Date(tEnd),
      durationMs: Number.NaN,
      owner,
      provider: "codex",
      model: "gpt-5.3-codex",
      outcome: "completed",
      referenceNowMs: tEnd,
    });
    ledger.recordTurnEnd({
      agentId: "ag_dur",
      turnId: "turn_null",
      startedAtMs: tStart,
      finishedAt: new Date(tEnd),
      durationMs: null,
      owner,
      provider: "codex",
      model: "gpt-5.3-codex",
      outcome: "completed",
      referenceNowMs: tEnd,
    });

    const queried = await ledger.queryUsage({
      fromDate: "2026-12-20",
      toDate: "2026-12-20",
      limitTurns: 20,
    });
    const byTurn = new Map(queried.recentTurns.map((t) => [t.turnId, t.durationMs]));
    expect(byTurn.get("turn_explicit_float")).toBe(4322);
    expect(byTurn.get("turn_explicit_zero")).toBe(0);
    expect(byTurn.get("turn_invalid_neg")).toBe(12_000);
    expect(byTurn.get("turn_invalid_nan")).toBe(12_000);
    expect(byTurn.get("turn_null")).toBe(12_000);

    // Check daily_rollups.duration_ms matches sum: 4322 + 0 + 12000 * 3 = 40322
    const internalDb = (ledger as unknown as { db: DatabaseSync }).db;
    const rollup = internalDb
      .prepare(`SELECT duration_ms FROM daily_rollups WHERE owner_id = 'alice'`)
      .get() as { duration_ms: number } | undefined;
    expect(rollup?.duration_ms).toBe(40_322);

    ledger.close();
  });

  it("resolves agent.turn.after payload durationMs, ISO/numeric startedAt, and legacy turnStartedAtMsByKey fallback consistently across usageLedger and sound alerts", async () => {
    const rpcHandlers = new Map<string, (input: unknown, ctx: { paseo: unknown }) => unknown>();
    const hookHandlers = new Map<
      string,
      (payload: unknown, ctx: { paseo: unknown; signal: AbortSignal }) => unknown
    >();
    const subHandlers = new Map<
      string,
      (
        input: unknown,
        ctx: { paseo: unknown; push: (ev: unknown) => Promise<void>; signal: AbortSignal },
      ) => unknown
    >();

    const fakeServer: PluginServerContext = {
      registerSettings(def) {
        return {
          read: async () => ({
            status: "ready" as const,
            revision: "rev_1",
            values: def.schema.parse({}),
          }),
          subscribe: () => () => {},
        };
      },
      handle(contract: { name: string }, handler: (...args: never[]) => unknown) {
        if ("event" in contract) {
          subHandlers.set(
            contract.name,
            handler as unknown as (
              input: unknown,
              ctx: { paseo: unknown; push: (ev: unknown) => Promise<void>; signal: AbortSignal },
            ) => unknown,
          );
        } else {
          rpcHandlers.set(
            contract.name,
            handler as unknown as (input: unknown, ctx: { paseo: unknown }) => unknown,
          );
        }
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
        send: async () => ({ status: "sent", notificationId: "n_test" }),
      },
    };

    const fakePaseo = {
      workspaces: {
        list: async () => ({
          requestId: "r1",
          entries: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          id: "wks_dur",
          current: () => null,
          refresh: async () => null,
          setMetadata: async () => {},
        }),
      },
      agents: {
        list: async () => ({
          requestId: "r2",
          entries: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          id: "ag_hook_dur",
          current: () => ({
            id: "ag_hook_dur",
            workspaceId: null,
            cwd: tempRoot,
            status: "idle",
            provider: "codex",
            model: "gpt-5.3-codex",
            metadata: {},
          }),
          refresh: async () => ({
            agent: {
              id: "ag_hook_dur",
              workspaceId: null,
              cwd: tempRoot,
              status: "idle",
              provider: "codex",
              model: "gpt-5.3-codex",
              metadata: {},
            },
            project: null,
          }),
          timeline: {
            refetch: async () => ({ entries: [] }),
          },
        }),
      },
    };

    const cleanup = contribute(fakeServer, { dataDir });
    const controller = new AbortController();
    const soundEvents: Array<{ eventId: string; durationMs: number | null }> = [];
    subHandlers.get(teamCollabSoundEventsSubscription.name)?.(
      {},
      {
        paseo: fakePaseo,
        push: async (ev) => {
          const parsed = teamCollabSoundEventsSubscription.event.parse(ev);
          soundEvents.push({ eventId: parsed.eventId, durationMs: parsed.durationMs });
        },
        signal: controller.signal,
      },
    );

    const turnBefore = hookHandlers.get("agent.turn.before")!;
    const turnAfter = hookHandlers.get("agent.turn.after")!;
    const ctx = { paseo: fakePaseo, signal: controller.signal };
    const agent = {
      id: "ag_hook_dur",
      workspaceId: null,
      cwd: tempRoot,
      provider: "codex",
      metadata: {},
    };

    const tNow = Date.parse("2026-12-23T08:00:30.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // 1. Payload carries durationMs (even without turn.before) -> takes precedence
      vi.setSystemTime(tNow);
      await turnAfter(
        {
          agent,
          turnId: "t_payload_dur",
          outcome: { kind: "completed" },
          startedAt: "2026-12-23T08:00:00.000Z",
          durationMs: 7654,
        },
        ctx,
      );

      // 2. Payload carries ISO startedAt (without durationMs or turn.before) -> nowMs - startedAt
      vi.setSystemTime(tNow);
      await turnAfter(
        {
          agent,
          turnId: "t_iso_start",
          outcome: { kind: "completed" },
          startedAt: "2026-12-23T08:00:25.000Z",
        },
        ctx,
      );

      // 3. Payload carries numeric ms startedAt (clamped >= 0 if slightly in future)
      vi.setSystemTime(tNow);
      await turnAfter(
        {
          agent,
          turnId: "t_num_start",
          outcome: { kind: "completed" },
          startedAt: tNow - 3200,
        },
        ctx,
      );
      await turnAfter(
        {
          agent,
          turnId: "t_future_start",
          outcome: { kind: "completed" },
          startedAt: tNow + 5000,
        },
        ctx,
      );

      // 4. Legacy host: neither startedAt nor durationMs -> uses turn.before turnStartedAtMsByKey
      vi.setSystemTime(tNow - 9500);
      await turnBefore({ agent, turnId: "t_legacy" }, ctx);
      vi.setSystemTime(tNow);
      await turnAfter(
        {
          agent,
          turnId: "t_legacy",
          outcome: { kind: "completed" },
        },
        ctx,
      );
    } finally {
      vi.useRealTimers();
    }

    const usageHandler = rpcHandlers.get(teamCollabUsageQueryRpc.name)!;
    const summary = teamCollabUsageQueryRpc.output.parse(
      await usageHandler(teamCollabUsageQueryRpc.input.parse({}), { paseo: fakePaseo }),
    );
    const ledgerDurationByTurn = new Map(summary.recentTurns.map((t) => [t.turnId, t.durationMs]));
    expect(ledgerDurationByTurn.get("t_payload_dur")).toBe(7654);
    expect(ledgerDurationByTurn.get("t_iso_start")).toBe(5000);
    expect(ledgerDurationByTurn.get("t_num_start")).toBe(3200);
    expect(ledgerDurationByTurn.get("t_future_start")).toBe(0);
    expect(ledgerDurationByTurn.get("t_legacy")).toBe(9500);

    const soundDurationByTurn = (turnId: string) =>
      soundEvents.find((e) => e.eventId.includes(`:${turnId}:`))?.durationMs;
    expect(soundDurationByTurn("t_payload_dur")).toBe(7654);
    expect(soundDurationByTurn("t_iso_start")).toBe(5000);
    expect(soundDurationByTurn("t_num_start")).toBe(3200);
    expect(soundDurationByTurn("t_future_start")).toBe(0);
    expect(soundDurationByTurn("t_legacy")).toBe(9500);

    controller.abort();
    await cleanup();
  });
});
