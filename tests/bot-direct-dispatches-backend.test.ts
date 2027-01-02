// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  DEFAULT_BOT_GUARDRAILS,
  type BotDefinition,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function makeTeamBot(id: string, name: string, ownerMemberId = "alice"): BotDefinition {
  return makeBotDefinition({
    id,
    name,
    shortName: name.slice(0, 8),
    scope: "team",
    ownerMemberId,
    teamSlug: "release",
    primaryAgentId: `ag_${id}`,
    guardrails: {
      ...DEFAULT_BOT_GUARDRAILS,
      writePolicy: "safe-auto",
    },
  });
}

describe("Plan A backend: per-bot recent dispatches window query & live topology preservation", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let taskService: BotTaskService;
  const members: TeamMemberProfile[] = [
    {
      id: "alice",
      name: "Alice Chen",
      email: "alice@acme.example",
      teams: ["release"],
      enabled: true,
    },
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-direct-dispatches-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
    });
  });

  afterEach(() => {
    taskService.dispose();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("caps each bot independently at 10 rows without starvation by a 220-row bot, sorts running first, retains terminal states, and omits prompt/result fields", () => {
    const baseMs = Date.parse("2026-12-30T12:00:00.000Z");
    const ts = (offsetMin: number) => new Date(baseMs - offsetMin * 60_000).toISOString();

    // Bot A generates 220 newer dispatches (> TOPOLOGY_DISPATCHES_LIMIT = 200)
    for (let i = 0; i < 220; i += 1) {
      const dsp = memoryStore.createBotDispatch({
        dispatchId: `dsp-loud-${i}`,
        sourceBotId: "bot-loud",
        targetAgentId: `ag-loud-${i}`,
        workspaceId: "ws-loud",
        action: i % 2 === 0 ? "create" : "send",
        promptPreview: "SHOULD_NOT_BE_PROJECTED_LOUD",
        createdAt: ts(i),
      });
      if (i > 0) {
        memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
          status: "completed",
          resultSummary: "RESULT_SHOULD_NOT_BE_PROJECTED",
          completedAt: ts(i),
        });
      }
    }

    // Bot B has 6 mixed older dispatches covering running + completed + failed + aborted + closed
    const specs: Array<{
      id: string;
      status: "running" | "completed" | "failed" | "aborted" | "closed";
      ageMin: number;
      action: "create" | "send";
    }> = [
      { id: "dsp-quiet-completed-new", status: "completed", ageMin: 300, action: "send" },
      { id: "dsp-quiet-failed", status: "failed", ageMin: 310, action: "create" },
      { id: "dsp-quiet-running-old", status: "running", ageMin: 600, action: "create" },
      { id: "dsp-quiet-aborted", status: "aborted", ageMin: 320, action: "send" },
      { id: "dsp-quiet-closed", status: "closed", ageMin: 330, action: "send" },
      { id: "dsp-quiet-running-new", status: "running", ageMin: 400, action: "send" },
    ];
    for (const s of specs) {
      const dsp = memoryStore.createBotDispatch({
        dispatchId: s.id,
        sourceBotId: "bot-quiet",
        targetAgentId: `ag-${s.id}`,
        workspaceId: "ws-quiet",
        action: s.action,
        promptPreview: "SECRET_PROMPT_OMIT",
        modelTier: "standard",
        createdAt: ts(s.ageMin),
      });
      if (s.status !== "running") {
        memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
          status: s.status,
          resultSummary: "SECRET_RESULT_OMIT",
          completedAt: ts(s.ageMin - 2),
        });
      }
    }

    const res = memoryStore.listRecentDispatchesPerBot(["bot-loud", "bot-quiet", "bot-empty"], 10);

    const loud = res.get("bot-loud")!;
    expect(loud.items).toHaveLength(10);
    expect(loud.total).toBe(220);
    expect(loud.runningCount).toBe(1);
    expect(loud.items[0]?.dispatchId).toBe("dsp-loud-0");

    const quiet = res.get("bot-quiet")!;
    expect(quiet.items).toHaveLength(6);
    expect(quiet.total).toBe(6);
    expect(quiet.runningCount).toBe(2);
    expect(quiet.items.map((x) => x.dispatchId)).toEqual([
      "dsp-quiet-running-new",
      "dsp-quiet-running-old",
      "dsp-quiet-completed-new",
      "dsp-quiet-failed",
      "dsp-quiet-aborted",
      "dsp-quiet-closed",
    ]);
    // Verify slim row projection excludes prompt/result columns
    for (const item of quiet.items) {
      expect("promptPreview" in item).toBe(false);
      expect("resultSummary" in item).toBe(false);
    }

    expect(res.get("bot-empty")).toBeUndefined();
    expect(memoryStore.listRecentDispatchesPerBot([], 10).size).toBe(0);
  });

  it("retains terminal recentDispatches in mode=live and backfills taskTitle and agentTitle", async () => {
    const bot = makeTeamBot("bot-cto", "CTO");
    const emptyBot = makeTeamBot("bot-empty", "Empty");
    botStore.upsertBot(bot);
    botStore.upsertBot(emptyBot);

    const task = memoryStore.createTask({
      title: "Fix retry jitter in multi-host sync",
      ownerBotId: "bot-cto",
      requesterKind: "member",
      requesterId: "alice",
      status: "done",
    });
    const nowIso = new Date().toISOString();
    const dspRunning = memoryStore.createBotDispatch({
      dispatchId: "dsp-live-run",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-live-run",
      workspaceId: "ws-1",
      action: "create",
      taskId: task.taskId,
      modelTier: "standard",
      createdAt: nowIso,
    });
    const dspFailed = memoryStore.createBotDispatch({
      dispatchId: "dsp-live-fail",
      sourceBotId: "bot-cto",
      targetAgentId: "ag-live-fail",
      workspaceId: "ws-1",
      action: "send",
      taskId: task.taskId,
      modelTier: "review",
      createdAt: nowIso,
    });
    memoryStore.updateBotDispatchStatus(dspFailed.dispatchId, {
      status: "failed",
      completedAt: nowIso,
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => members,
      listWorkspaces: async () => [],
    });

    const mockPaseo = {
      agents: {
        list: async () => ({
          entries: [
            {
              id: "ag-live-run",
              title: "Retry jitter worker",
              status: "running",
              workspaceId: "ws-1",
              lastActivityAt: nowIso,
            },
            {
              id: "ag-live-fail",
              title: "Failed check worker",
              status: "idle",
              workspaceId: "ws-1",
              lastActivityAt: nowIso,
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
      },
    };

    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      mode: "live",
      paseo: mockPaseo as never,
    });
    const ctoNode = topo.bots.find((b) => b.botId === "bot-cto")!;
    const emptyNode = topo.bots.find((b) => b.botId === "bot-empty")!;

    expect(ctoNode.recentDispatches).toHaveLength(2);
    expect(ctoNode.recentDispatchesTotal).toBe(2);
    expect(ctoNode.runningDispatchCount).toBe(1);

    const runEntry = ctoNode.recentDispatches!.find((d) => d.dispatchId === dspRunning.dispatchId)!;
    const failEntry = ctoNode.recentDispatches!.find((d) => d.dispatchId === dspFailed.dispatchId)!;
    expect(runEntry.status).toBe("running");
    expect(runEntry.taskTitle).toBe("Fix retry jitter in multi-host sync");
    expect(runEntry.agentTitle).toBe("Retry jitter worker");
    expect(failEntry.status).toBe("failed");
    expect(failEntry.taskTitle).toBe("Fix retry jitter in multi-host sync");
    expect(failEntry.agentTitle).toBe("Failed check worker");

    expect(emptyNode.recentDispatches).toEqual([]);
    expect(emptyNode.recentDispatchesTotal).toBe(0);
    expect(emptyNode.runningDispatchCount).toBe(0);
  });

  it("handles NaN limitPerBot, duplicate/blank botIds, >400 chunking, and sinceIso windowing", () => {
    const baseMs = Date.parse("2026-12-30T12:00:00.000Z");
    const ts = (daysAgo: number) => new Date(baseMs - daysAgo * 86_400_000).toISOString();
    const cutoffIso = ts(30);

    // 1 stale running (should be KEPT), 1 stale completed (should be FILTERED), 1 recent completed (KEPT)
    memoryStore.createBotDispatch({
      dispatchId: "dsp-old-run",
      sourceBotId: "bot-chunk-0",
      targetAgentId: "ag-old-run",
      action: "create",
      createdAt: ts(45),
    });
    const oldDone = memoryStore.createBotDispatch({
      dispatchId: "dsp-old-done",
      sourceBotId: "bot-chunk-0",
      targetAgentId: "ag-old-done",
      action: "send",
      createdAt: ts(45),
    });
    memoryStore.updateBotDispatchStatus(oldDone.dispatchId, {
      status: "completed",
      completedAt: ts(44),
    });
    const newDone = memoryStore.createBotDispatch({
      dispatchId: "dsp-new-done",
      sourceBotId: "bot-chunk-405",
      targetAgentId: "ag-new-done",
      action: "send",
      createdAt: ts(5),
    });
    memoryStore.updateBotDispatchStatus(newDone.dispatchId, {
      status: "completed",
      completedAt: ts(4),
    });

    const manyIds: string[] = ["  ", "", "bot-chunk-0", "bot-chunk-0"];
    for (let i = 1; i <= 405; i += 1) {
      manyIds.push(`bot-chunk-${i}`);
    }
    const res = memoryStore.listRecentDispatchesPerBot(manyIds, Number.NaN, cutoffIso);
    const b0 = res.get("bot-chunk-0")!;
    expect(b0.items.map((x) => x.dispatchId)).toEqual(["dsp-old-run"]);
    expect(b0.total).toBe(1);
    expect(b0.runningCount).toBe(1);

    const b405 = res.get("bot-chunk-405")!;
    expect(b405.items.map((x) => x.dispatchId)).toEqual(["dsp-new-done"]);
    expect(b405.total).toBe(1);
    expect(b405.runningCount).toBe(0);
  });

  it("redacts hidden taskId and filters invisible target agents while deducting counts", async () => {
    const teamBot = makeTeamBot("bot-team", "TeamBot");
    const privBot = makeBotDefinition({
      id: "bot-priv",
      name: "Bob Private",
      scope: "personal",
      ownerMemberId: "bob",
      teamSlug: null,
      primaryAgentId: "ag-priv-thread",
    });
    const nowIso = new Date().toISOString();
    botStore.upsertBot(teamBot);
    botStore.upsertBot(privBot);
    memoryStore.upsertThread({
      threadId: "thr-priv-bob",
      botId: "bot-priv",
      agentId: "ag-priv-thread",
      title: "Bob Private Thread",
      isPrimary: true,
      createdByMemberId: "bob",
      createdAt: nowIso,
      lastActivityAt: nowIso,
    });

    const hiddenTask = memoryStore.createTask({
      title: "Secret Private Task",
      ownerBotId: "bot-priv",
      requesterKind: "member",
      requesterId: "bob",
      status: "in_progress",
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp-hidden-task",
      sourceBotId: "bot-team",
      targetAgentId: "ag-visible-worker",
      workspaceId: "ws-shared",
      action: "create",
      taskId: hiddenTask.taskId,
      createdAt: nowIso,
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp-hidden-agent",
      sourceBotId: "bot-team",
      targetAgentId: "ag-priv-thread",
      workspaceId: "ws-shared",
      action: "send",
      createdAt: nowIso,
    });

    const graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      getHostId: () => "mac-studio-01",
      getRosterMembers: () => [
        ...members,
        {
          id: "bob",
          name: "Bob Patel",
          email: "bob@acme.example",
          teams: ["release"],
          enabled: true,
        },
      ],
      listWorkspaces: async () => [],
      listAgents: undefined,
    } as never);

    const topo = await graphService.getTopology({
      actorMemberId: "alice",
      mode: "live",
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              {
                id: "ag-visible-worker",
                title: "Visible Worker",
                status: "running",
                workspaceId: "ws-shared",
                lastActivityAt: nowIso,
              },
              {
                id: "ag-priv-thread",
                title: "Bob Private Thread",
                status: "running",
                workspaceId: "ws-shared",
                lastActivityAt: nowIso,
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          }),
        },
      } as never,
    });

    const teamNode = topo.bots.find((b) => b.botId === "bot-team")!;
    expect(teamNode.recentDispatches).toHaveLength(1);
    expect(teamNode.recentDispatchesTotal).toBe(1);
    expect(teamNode.runningDispatchCount).toBe(1);
    expect(teamNode.recentDispatches![0]!.dispatchId).toBe("dsp-hidden-task");
    expect(teamNode.recentDispatches![0]!.taskId).toBeNull();
    expect(teamNode.recentDispatches![0]!.taskTitle).toBeUndefined();
  });
});
