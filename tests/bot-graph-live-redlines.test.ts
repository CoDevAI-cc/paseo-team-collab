import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildShowcaseBotTopology } from "../preview/showcase.js";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  BARE_TOPOLOGY_ID_REGEX,
  BARE_WORKSPACE_ID_REGEX,
  BotGraphTopologyPayloadSchema,
} from "../shared/bot-graph-model.js";
import { DEFAULT_BOT_GUARDRAILS, type BotDefinition } from "../shared/bots.js";
import type { TeamMemberProfile } from "../shared/settings.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function collectLiveBareIdHits(payload: ReturnType<typeof BotGraphTopologyPayloadSchema.parse>) {
  const hits: string[] = [];
  const check = (value: string | null | undefined, loc: string) => {
    if (typeof value === "string" && BARE_TOPOLOGY_ID_REGEX.test(value.trim())) {
      hits.push(`${loc}:${value}`);
    }
  };
  for (const t of payload.triggers) {
    check(t.label, "trigger.label");
    check(t.name, "trigger.name");
    check(t.triggerId, "trigger.triggerId");
  }
  for (const b of payload.bots) {
    check(b.name, "bot.name");
    check(b.shortName, "bot.shortName");
    check(b.outgoingSummary?.label, "bot.outgoingSummary.label");
    for (const s of b.upcomingSchedules ?? []) {
      check(s.id, "upcomingSchedule.id");
      check(s.label, "upcomingSchedule.label");
      check(s.scheduleSummary, "upcomingSchedule.scheduleSummary");
    }
  }
  for (const w of payload.workspaceGroups) {
    check(w.name, "workspace.name");
    check(w.displayLabel, "workspace.displayLabel");
    check(w.outgoingSummary?.label, "workspace.outgoingSummary.label");
  }
  return hits;
}

describe("BotGraph PR-A live redlines and badge metadata", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;

  const members: TeamMemberProfile[] = [
    {
      id: "alice",
      name: "Alice",
      email: "alice@example.com",
      teams: ["platform"],
      enabled: true,
    },
    {
      id: "bob",
      name: "Bob",
      email: "bob@example.com",
      teams: ["platform"],
      enabled: true,
    },
  ];

  const makeTeamBot = (id: string, name: string, ownerMemberId = "alice"): BotDefinition =>
    makeBotDefinition({
      id,
      name,
      shortName: name.slice(0, 6),
      scope: "team",
      teamSlug: "platform",
      ownerMemberId,
      primaryAgentId: `ag_${id}`,
      guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
    });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-graph-redlines-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "test-host",
      getRosterMembers: () => members,
    });
  });

  afterEach(() => {
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("prunes triggers without scanning 30d run details, drops empty/bare workspaces and dangling edges, and populates badge metadata", async () => {
    const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const opsBot = makeTeamBot("ops-bot", "Ops Bot");
    opsBot.schedules = [
      {
        id: "sch_later",
        name: "Nightly Audit",
        kind: "cron",
        cronExpr: "0 23 * * *",
        timezone: "UTC",
        intervalMinutes: 60,
        prompt: "audit",
        enabled: true,
      },
      {
        id: "sch_soon",
        name: "Hourly Probe",
        kind: "cron",
        cronExpr: "30 10 * * *",
        timezone: "UTC",
        intervalMinutes: 60,
        prompt: "probe",
        enabled: true,
      },
      {
        id: "sch_interval_ok",
        name: "Interval Watch",
        kind: "interval",
        intervalMinutes: 120,
        prompt: "watch",
        enabled: true,
      },
      {
        id: "sch_interval_no_history",
        name: "Interval Uncomputable",
        kind: "interval",
        intervalMinutes: 30,
        prompt: "uncomputable",
        enabled: true,
      },
      {
        id: "sch_disabled",
        name: "Disabled Cleanup",
        kind: "cron",
        cronExpr: "0 12 * * *",
        timezone: "UTC",
        intervalMinutes: 60,
        prompt: "disabled",
        enabled: false,
      },
      {
        id: "sch-bare-label",
        name: "sch aabbccdd",
        kind: "cron",
        cronExpr: "0 11 * * *",
        timezone: "UTC",
        intervalMinutes: 60,
        prompt: "bare",
        enabled: true,
      },
      {
        id: "sch-guardrail-label",
        name: "guardrail:budget",
        kind: "cron",
        cronExpr: "0 11 * * *",
        timezone: "UTC",
        intervalMinutes: 60,
        prompt: "guardrail",
        enabled: true,
      },
      {
        id: "sch-reconcile-label",
        name: "task_reconcile:ops",
        kind: "cron",
        cronExpr: "0 11 * * *",
        timezone: "UTC",
        intervalMinutes: 60,
        prompt: "reconcile",
        enabled: true,
      },
    ];
    opsBot.eventSubscriptions = [
      {
        id: "sub_pr",
        eventKind: "turn.pr_created",
        promptTemplate: "check pr",
        enabled: true,
      },
    ];

    const idleBot = makeTeamBot("idle-bot", "Idle Bot");
    const busyIdleBot = makeTeamBot("busy-idle-bot", "Busy Idle Bot");
    botStore.upsertBot(opsBot);
    botStore.upsertBot(idleBot);
    botStore.upsertBot(busyIdleBot);

    memoryStore.upsertThread({
      threadId: "thr_ops_main",
      botId: opsBot.id,
      agentId: "ag_ops_main",
      title: "Ops Main",
      kind: "human",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-30T09:00:00.000Z",
      lastActivityAt: "2026-12-30T09:00:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_busy_main",
      botId: busyIdleBot.id,
      agentId: "ag_busy_main",
      title: "Busy Main",
      kind: "human",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-30T09:00:00.000Z",
      lastActivityAt: "2026-12-30T09:00:00.000Z",
    });

    // Give interval schedule a recent trigger run so nextRunAt is in the future (11:00Z > 10:00Z)
    memoryStore.recordTriggerRun({
      runId: "run_interval_1",
      botId: opsBot.id,
      source: "schedule",
      triggerId: "sch_interval_ok",
      status: "completed",
      summary: "ok",
      createdAt: "2026-12-30T09:00:00.000Z",
    });
    // Add bare/system runs that must NOT show up in live mode
    memoryStore.recordTriggerRun({
      runId: "run_reconcile_1",
      botId: opsBot.id,
      source: "schedule",
      triggerId: "task_reconcile:123",
      status: "completed",
      summary: "reconcile",
      createdAt: "2026-12-30T09:10:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_bare_1",
      botId: opsBot.id,
      source: "schedule",
      triggerId: "sch 89415736",
      status: "completed",
      summary: "bare hash",
      createdAt: "2026-12-30T09:20:00.000Z",
    });

    // Active task linked to a bare wks_* workspace, an empty named workspace, and a valid focus workspace
    const focusTask = memoryStore.createTask({
      taskId: "tsk_focus_root",
      ownerBotId: opsBot.id,
      title: "Focus Root Task",
      status: "blocked",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-30T09:00:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: focusTask.taskId,
      kind: "workspace",
      targetId: "wks_deadbeef1234",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: focusTask.taskId,
      kind: "workspace",
      targetId: "ws_focus_named",
      relation: "executes",
    });
    const otherTask = memoryStore.createTask({
      taskId: "tsk_other_root",
      ownerBotId: opsBot.id,
      title: "Other Root Task",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-30T09:05:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: otherTask.taskId,
      kind: "workspace",
      targetId: "ws_empty_named",
      relation: "executes",
    });

    const listRunsSpy = vi.spyOn(memoryStore, "listRecentTriggerRunsForBots");
    const listDistinctSpy = vi.spyOn(memoryStore, "listDistinctTriggerKeysForBots");

    const fakePaseo = {
      agents: {
        list: async () => ({
          entries: [
            { id: "ag_ops_main", title: "Ops Main", status: "idle", workspaceId: null },
            { id: "ag_busy_main", title: "Busy Main", status: "idle", workspaceId: null },
            {
              id: "ag_child_active",
              title: "Active Subagent",
              status: "idle",
              workspaceId: "ws_active_named",
              parentAgentId: "ag_busy_main",
            },
            {
              id: "ag_child_in_bare",
              title: "Orphan Bare WS Subagent",
              status: "idle",
              workspaceId: "wks_9999aaaa1111",
              parentAgentId: "ag_busy_main",
            },
          ],
        }),
      },
    };

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "test-host",
      getRosterMembers: () => members,
      listWorkspaces: async () => [
        {
          id: "ws_active_named",
          name: "acme-web",
          projectDisplayName: "acme-web",
          branch: "feat/a",
        },
        { id: "ws_focus_named", name: "acme-api", projectDisplayName: "acme-api", branch: "main" },
        { id: "ws_empty_named", name: "acme-old", projectDisplayName: "acme-old", branch: "chore" },
      ],
    });

    const liveTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      focusRootTaskId: focusTask.taskId,
      paseo: fakePaseo,
      nowMs,
    });
    const parsed = BotGraphTopologyPayloadSchema.parse(liveTopo);

    // 1. Skips 30d trigger_runs detail scan & emits triggers: []
    expect(listRunsSpy).not.toHaveBeenCalled();
    expect(listDistinctSpy).toHaveBeenCalledTimes(1);
    expect(parsed.triggers).toEqual([]);
    expect(collectLiveBareIdHits(parsed)).toEqual([]);

    // 2. Keeps only active workspace + valid-meta focus workspace; drops empty named & bare wks_*
    const wsIds = parsed.workspaceGroups.map((w) => w.workspaceId);
    expect(wsIds).toContain("ws_active_named");
    expect(wsIds).toContain("ws_focus_named");
    expect(wsIds).not.toContain("ws_empty_named");
    expect(wsIds).not.toContain("wks_deadbeef1234");
    expect(wsIds).not.toContain("wks_9999aaaa1111");
    expect(parsed.hiddenSummary?.omittedEmptyWorkspaces).toBe(3);

    // 3. Zero dangling workspace or agent edges
    const wsNodeKeys = new Set(parsed.workspaceGroups.map((w) => w.nodeKey));
    const agentNodeKeys = new Set(
      parsed.workspaceGroups.flatMap((w) => w.activeAgents.map((a) => a.nodeKey)),
    );
    for (const edge of parsed.edges) {
      if (edge.kind === "workspace_link" || edge.kind === "bot_workspace") {
        if (edge.toNodeKey.startsWith("ws:")) expect(wsNodeKeys.has(edge.toNodeKey)).toBe(true);
      }
      if (edge.kind === "agent_dispatch" || edge.kind === "bot_agent") {
        if (edge.toNodeKey.startsWith("agent:")) {
          expect(agentNodeKeys.has(edge.toNodeKey)).toBe(true);
        }
      }
    }

    // 4. upcomingSchedules sorted ascending & filters disabled/system/bare/uncomputable
    const opsNode = parsed.bots.find((b) => b.botId === opsBot.id)!;
    expect(opsNode.upcomingSchedules?.map((s) => s.id)).toEqual([
      "sch_soon",
      "sch_interval_ok",
      "sch_later",
    ]);
    expect(opsNode.outgoingSummary).toMatchObject({
      workspaceCount: 0,
      agentCount: 0,
      blockedCount: 1,
    });

    // 5. busyIdleBot has retained workspace agent -> NOT counted in omittedIdleBots; idleBot IS counted
    const busyIdleNode = parsed.bots.find((b) => b.botId === busyIdleBot.id)!;
    expect(busyIdleNode.outgoingSummary).toMatchObject({
      workspaceCount: 1,
      agentCount: 1,
      blockedCount: 0,
      label: "1 工作区 · 1 代理",
    });
    expect(parsed.hiddenSummary?.omittedIdleBots).toBe(1);

    // 6. Non-live modes remain backward-compatible with zero hiddenSummary
    const fullTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "full",
      paseo: fakePaseo,
      nowMs,
    });
    expect(fullTopo.triggers.length).toBeLessThanOrEqual(
      parsed.hiddenSummary?.omittedTriggers ?? 0,
    );
    expect(fullTopo.hiddenSummary).toEqual({
      omittedTriggers: 0,
      omittedEmptyWorkspaces: 0,
      omittedIdleBots: 0,
    });
    const trigTopo = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "triggers",
      paseo: fakePaseo,
      nowMs,
    });
    expect(trigTopo.triggers.length).toBe(parsed.hiddenSummary?.omittedTriggers);
    expect(trigTopo.hiddenSummary?.omittedTriggers).toBe(0);
  });

  it("never leaks private bot triggers, workspaces, or idle counts through hiddenSummary", async () => {
    const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const sharedBot = makeTeamBot("shared-bot", "Shared Bot", "alice");
    const bobPrivBot = makeBotDefinition({
      id: "bob-priv-bot",
      name: "Bob Secret Bot",
      shortName: "BobSec",
      scope: "personal",
      ownerMemberId: "bob",
      primaryAgentId: "ag_bob_priv",
      guardrails: { ...DEFAULT_BOT_GUARDRAILS, writePolicy: "safe-auto" },
    });
    bobPrivBot.schedules = [
      {
        id: "sch_bob_secret",
        name: "Secret Job",
        kind: "cron",
        cronExpr: "0 12 * * *",
        timezone: "UTC",
        intervalMinutes: 60,
        prompt: "secret",
        enabled: true,
      },
    ];
    botStore.upsertBot(sharedBot);
    botStore.upsertBot(bobPrivBot);

    const bobSecretTask = memoryStore.createTask({
      taskId: "tsk_bob_secret",
      ownerBotId: bobPrivBot.id,
      title: "Secret Task",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "bob",
      nowIso: "2026-12-30T09:00:00.000Z",
    });

    // Trigger run on sharedBot whose ONLY linked task belongs to bob's private bot
    memoryStore.recordTriggerRun({
      runId: "run_cross_priv",
      botId: sharedBot.id,
      source: "schedule",
      triggerId: "sch_hidden_link_only",
      taskId: bobSecretTask.taskId,
      status: "completed",
      summary: "secret link",
      createdAt: "2026-12-30T09:30:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_bob_priv",
      botId: bobPrivBot.id,
      source: "schedule",
      triggerId: "sch_bob_secret",
      status: "completed",
      summary: "secret run",
      createdAt: "2026-12-30T09:35:00.000Z",
    });

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "test-host",
      getRosterMembers: () => members,
      listWorkspaces: async () => [
        {
          id: "ws_bob_private_empty",
          name: "bob-private-repo",
          branch: "main",
          metadata: { teamCollabOwner: { kind: "bot", id: `bot:${bobPrivBot.id}`, name: "Bob" } },
        },
      ],
    });

    const aliceLive = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      nowMs,
    });
    expect(aliceLive.bots.map((b) => b.botId)).toEqual([sharedBot.id]);
    expect(aliceLive.hiddenSummary).toEqual({
      omittedTriggers: 0,
      omittedEmptyWorkspaces: 0,
      omittedIdleBots: 1,
    });
    expect(JSON.stringify(aliceLive)).not.toContain("bob-priv-bot");
    expect(JSON.stringify(aliceLive)).not.toContain("sch_bob_secret");
    expect(JSON.stringify(aliceLive)).not.toContain("ws_bob_private_empty");
  });

  it("provides sanitized density=prod showcase fixture passing schema and live redlines", () => {
    const fullProd = BotGraphTopologyPayloadSchema.parse(
      buildShowcaseBotTopology("mac-studio-01", { density: "prod", mode: "full" }),
    );
    expect(fullProd.bots).toHaveLength(5);
    expect(fullProd.triggers).toHaveLength(20);
    expect(fullProd.workspaceGroups).toHaveLength(13);
    expect(
      fullProd.workspaceGroups.filter(
        (w) => w.activeAgents.length === 0 && w.archivedAgents.length === 0,
      ),
    ).toHaveLength(10);
    expect(
      fullProd.workspaceGroups.filter((w) => BARE_WORKSPACE_ID_REGEX.test(w.name)),
    ).toHaveLength(4);
    expect(fullProd.triggers.some((t) => BARE_TOPOLOGY_ID_REGEX.test(t.triggerId ?? ""))).toBe(
      true,
    );

    // Runs 24/24 vs Tasks 12/15 contrast scenario
    const contrast = fullProd.rootTaskChoices.find((r) => r.rootTaskId === "tsk_acme_batch_a2a");
    expect(contrast?.progress?.execution.agentTerminal).toBe(24);
    expect(contrast?.progress?.execution.agentActive).toBe(0);
    expect(contrast?.progress?.subtree?.done).toBe(12);
    expect(contrast?.progress?.subtree?.total).toBe(15);

    const liveProd = BotGraphTopologyPayloadSchema.parse(
      buildShowcaseBotTopology("mac-studio-01", { density: "prod", mode: "live" }),
    );
    expect(liveProd.triggers).toEqual([]);
    expect(liveProd.workspaceGroups).toHaveLength(3);
    expect(liveProd.workspaceGroups.every((w) => w.activeAgents.length > 0)).toBe(true);
    expect(liveProd.workspaceGroups.some((w) => BARE_WORKSPACE_ID_REGEX.test(w.name))).toBe(false);
    expect(collectLiveBareIdHits(liveProd)).toEqual([]);
    expect(liveProd.hiddenSummary).toEqual({
      omittedTriggers: 20,
      omittedEmptyWorkspaces: 10,
      omittedIdleBots: 2,
    });

    // Zero dangling workspace edges
    const wsKeys = new Set(liveProd.workspaceGroups.map((w) => w.nodeKey));
    for (const edge of liveProd.edges) {
      if (edge.kind === "workspace_link" || edge.kind === "bot_workspace") {
        expect(wsKeys.has(edge.toNodeKey)).toBe(true);
      }
    }
  });

  it("drops metadata-less focus workspace links, bounds trigger task probes with empty-id fallback, and excludes Direct group from workspaceCount", async () => {
    const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const bot = makeTeamBot("r1-bot", "R1 Bot", "alice");
    botStore.upsertBot(bot);
    memoryStore.upsertThread({
      threadId: "thr_r1_main",
      botId: bot.id,
      agentId: "ag_r1_main",
      title: "R1 Main",
      kind: "human",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-30T09:00:00.000Z",
      lastActivityAt: "2026-12-30T09:00:00.000Z",
    });

    // M1: focus task linked to both a deleted non-wks_* workspace (no metadata) and a valid workspace
    const focusTask = memoryStore.createTask({
      taskId: "tsk_r1_focus",
      ownerBotId: bot.id,
      title: "R1 Focus",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-30T09:00:00.000Z",
    });
    memoryStore.addTaskLink({
      taskId: focusTask.taskId,
      kind: "workspace",
      targetId: "ws-deleted-123",
      relation: "executes",
    });
    memoryStore.addTaskLink({
      taskId: focusTask.taskId,
      kind: "workspace",
      targetId: "ws-focus-valid",
      relation: "executes",
    });

    // M2: empty trigger_id falls back to source
    memoryStore.recordTriggerRun({
      runId: "run_empty_tid",
      botId: bot.id,
      source: "event",
      triggerId: "",
      status: "completed",
      summary: "empty trigger id",
      createdAt: "2026-12-30T09:10:00.000Z",
    });

    // M2: 30 linked tasks on a single trigger must cap taskIdsNeedingCheck at 20
    const linkedTaskIds: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const tid = `tsk_r1_probe_${String(i).padStart(2, "0")}`;
      const ts = new Date(nowMs - (30 - i) * 60_000).toISOString();
      memoryStore.createTask({
        taskId: tid,
        ownerBotId: bot.id,
        title: `Probe Task ${i}`,
        status: "done",
        requesterKind: "member",
        requesterId: "alice",
        nowIso: ts,
      });
      memoryStore.recordTriggerRun({
        runId: `run_probe_${i}`,
        botId: bot.id,
        source: "schedule",
        triggerId: "sch_many_tasks",
        taskId: tid,
        status: "completed",
        summary: `probe ${i}`,
        createdAt: ts,
      });
      linkedTaskIds.push(tid);
    }

    const sinceIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    const distinctKeys = memoryStore.listDistinctTriggerKeysForBots([bot.id], sinceIso);
    const emptyEntry = distinctKeys.find((k) => k.triggerId === "event" && k.kind === "event");
    expect(emptyEntry?.hasTasklessRun).toBe(true);
    const manyEntry = distinctKeys.find((k) => k.triggerId === "sch_many_tasks");
    expect(manyEntry).toBeDefined();
    expect(manyEntry!.taskIdsNeedingCheck.length).toBeLessThanOrEqual(20);
    expect(manyEntry!.taskIdsNeedingCheck.length).toBe(20);
    // Latest task (index 29) is inside the bounded 20-probe window
    expect(manyEntry!.taskIdsNeedingCheck).toContain(linkedTaskIds[29]);

    // L1: direct subagent (workspaceId: null) must not count virtual Direct group as a workspace
    const fakePaseo = {
      agents: {
        list: async () => ({
          entries: [
            { id: "ag_r1_main", title: "R1 Main", status: "idle", workspaceId: null },
            {
              id: "ag_r1_direct",
              title: "Direct Child",
              status: "idle",
              workspaceId: null,
              parentAgentId: "ag_r1_main",
            },
          ],
        }),
      },
    };

    const denyAllGraphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "test-host",
      getRosterMembers: () => members,
      listWorkspaces: async () => [
        {
          id: "ws-focus-valid",
          name: "acme-valid",
          projectDisplayName: "acme-valid",
          branch: "main",
        },
      ],
      canViewTask: (row) => !row.taskId.startsWith("tsk_r1_probe_"),
    });

    const liveDenied = await denyAllGraphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      focusRootTaskId: focusTask.taskId,
      paseo: fakePaseo,
      nowMs,
    });
    // M1 assertions
    expect(liveDenied.workspaceGroups.map((w) => w.workspaceId)).not.toContain("ws-deleted-123");
    expect(liveDenied.workspaceGroups.map((w) => w.workspaceId)).toContain("ws-focus-valid");
    expect(liveDenied.hiddenSummary?.omittedEmptyWorkspaces).toBe(1);
    // M2 fail-closed assertion: only taskless empty-trigger-id entry counted when all 20 probes are denied
    expect(liveDenied.hiddenSummary?.omittedTriggers).toBe(1);
    // L1 assertions
    const botNode = liveDenied.bots.find((b) => b.botId === bot.id)!;
    expect(botNode.outgoingSummary).toMatchObject({
      workspaceCount: 0,
      agentCount: 1,
      blockedCount: 0,
      activeTaskCount: 1,
      label: "1 代理",
    });

    // M2 allow-one assertion: allowing 1 probe inside the latest 20 window counts sch_many_tasks
    const allowOneGraphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "test-host",
      getRosterMembers: () => members,
      listWorkspaces: async () => [
        {
          id: "ws-focus-valid",
          name: "acme-valid",
          projectDisplayName: "acme-valid",
          branch: "main",
        },
      ],
      canViewTask: (row) => row.taskId === linkedTaskIds[29] || row.taskId === focusTask.taskId,
    });
    const liveAllowedOne = await allowOneGraphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      focusRootTaskId: focusTask.taskId,
      paseo: fakePaseo,
      nowMs,
    });
    expect(liveAllowedOne.hiddenSummary?.omittedTriggers).toBe(2);
  });

  it("counts bots with needsReplyThreadCount > 0 even when status is preempted by running, and includes outgoingSummary.activeTaskCount", async () => {
    const nowMs = Date.parse("2026-12-30T10:00:00.000Z");
    const opsBot = makeTeamBot("preempted-ops", "OPS", "alice");
    botStore.upsertBot(opsBot);
    memoryStore.upsertThread({
      threadId: "thr_preempt_run",
      botId: opsBot.id,
      agentId: "ag_preempt_run",
      title: "Running thread",
      kind: "human",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-30T09:00:00.000Z",
      lastActivityAt: "2026-12-30T09:30:00.000Z",
    });
    memoryStore.upsertThread({
      threadId: "thr_preempt_reply",
      botId: opsBot.id,
      agentId: "ag_preempt_reply",
      title: "Pending reply thread",
      kind: "human",
      isPrimary: false,
      lastTurnAsksUser: true,
      lastTurnStopKind: "asks_user",
      createdByMemberId: "alice",
      createdAt: "2026-12-30T09:05:00.000Z",
      lastActivityAt: "2026-12-30T09:35:00.000Z",
    });
    memoryStore.createTask({
      taskId: "tsk_preempt_active",
      ownerBotId: opsBot.id,
      title: "Open delegated task",
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
      nowIso: "2026-12-30T09:10:00.000Z",
    });

    const graphSvc = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "test-host",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const live = await graphSvc.getTopology({
      actorMemberId: "alice",
      mode: "live",
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              { id: "ag_preempt_run", title: "Running", status: "running", workspaceId: null },
              { id: "ag_preempt_reply", title: "Waiting", status: "idle", workspaceId: null },
            ],
          }),
        },
      },
      nowMs,
    });

    const opsNode = live.bots.find((b) => b.botId === opsBot.id)!;
    expect(opsNode.status).toBe("running");
    expect(opsNode.needsReplyThreadCount).toBe(1);
    expect(live.needsReplyBotCount).toBe(1);
    expect(live.needsReplyThreadCount).toBe(1);
    const aliceMember = live.members.find((m) => m.memberId === "alice")!;
    expect(aliceMember.lifecycleSummary.needsReplyBotCount).toBe(1);
    expect(aliceMember.lifecycleSummary.needsReplyThreadCount).toBe(1);
    expect(opsNode.outgoingSummary?.activeTaskCount).toBe(1);
  });
});
