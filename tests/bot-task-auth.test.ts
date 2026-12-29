// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import {
  authorizeBotTaskListAllScope,
  canMemberViewBotRecord,
  canMemberWriteBot,
  resolveMemberTeams,
} from "../server/bot-task-auth.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { createBotTaskTools } from "../server/bot-task-tools.js";
import { DecisionProxyService } from "../server/decision-proxy.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  BotGuardrailsSchema,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_DECISION_PROXY_POLICY,
  type BotDefinition,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition, makeBotThreadSummary } from "./helpers/bot-fixtures.js";

const ROSTER: TeamMemberProfile[] = [
  {
    id: "alice",
    name: "Alice",
    email: "alice@acme.example",
    teams: ["release", "ops"],
    enabled: true,
  },
  {
    id: "carol",
    name: "Carol",
    email: "carol@acme.example",
    teams: ["release"],
    enabled: true,
  },
  {
    id: "bob",
    name: "Bob",
    email: "bob@acme.example",
    teams: ["infra"],
    enabled: true,
  },
];

function makeBot(overrides: Partial<BotDefinition> = {}): BotDefinition {
  return makeBotDefinition({
    id: "bot-ops",
    name: "Ops Bot",
    scope: "team",
    ownerMemberId: "alice",
    teamSlug: "ops",
    maintainerMemberIds: [],
    primaryAgentId: "ag_ops",
    guardrails: {
      ...DEFAULT_BOT_GUARDRAILS,
      writePolicy: "safe-auto",
      allowedProjectKeys: [],
    },
    ...overrides,
  });
}

describe("server/bot-task-auth pure permission matrix", () => {
  const personalBot = makeBot({
    id: "bot-alice-priv",
    scope: "personal",
    ownerMemberId: "alice",
    teamSlug: null,
  });
  const scopedTeamBot = makeBot({
    id: "bot-team-release",
    scope: "team",
    ownerMemberId: "alice",
    teamSlug: "release",
    maintainerMemberIds: ["ops-lead"],
  });
  const hostWideTeamBot = makeBot({
    id: "bot-team-open",
    scope: "team",
    ownerMemberId: "alice",
    teamSlug: null,
  });

  it("resolveMemberTeams trims/lowercases, returns defensive copies, and handles empty inputs", () => {
    const teams = resolveMemberTeams("  ALICE ", ROSTER);
    expect(teams).toEqual(["release", "ops"]);
    teams.push("tampered");
    expect(ROSTER[0]!.teams).toEqual(["release", "ops"]);

    expect(resolveMemberTeams("unknown", ROSTER)).toEqual([]);
    expect(resolveMemberTeams("", ROSTER)).toEqual([]);
    expect(resolveMemberTeams("   ", ROSTER)).toEqual([]);
    expect(resolveMemberTeams(null, ROSTER)).toEqual([]);
    expect(resolveMemberTeams(undefined, ROSTER)).toEqual([]);
    expect(resolveMemberTeams("alice", [])).toEqual([]);
    expect(resolveMemberTeams("alice", null)).toEqual([]);
  });

  it("canMemberViewBotRecord fails closed for deleted/unknown bots and blank callers", () => {
    // Deleted / missing bot record MUST deny even for matching requester, roster members, and empty roster.
    expect(canMemberViewBotRecord(null, "alice", ROSTER, "alice")).toBe(false);
    expect(canMemberViewBotRecord(null, "alice", ROSTER, "  ALICE  ")).toBe(false);
    expect(canMemberViewBotRecord(null, "bob", ROSTER, "alice")).toBe(false);
    expect(canMemberViewBotRecord(null, "anyone", [], null)).toBe(false);
    expect(canMemberViewBotRecord(undefined, "alice", ROSTER, "alice")).toBe(false);

    // Blank / invalid caller MUST deny even for host-wide team bots.
    expect(canMemberViewBotRecord(hostWideTeamBot, "", ROSTER)).toBe(false);
    expect(canMemberViewBotRecord(hostWideTeamBot, "   ", ROSTER)).toBe(false);
    expect(canMemberViewBotRecord(hostWideTeamBot, null, ROSTER)).toBe(false);
    expect(canMemberViewBotRecord(hostWideTeamBot, undefined, ROSTER)).toBe(false);

    // Live personal bot.
    expect(canMemberViewBotRecord(personalBot, "alice", ROSTER)).toBe(true);
    expect(canMemberViewBotRecord(personalBot, "ALICE", ROSTER)).toBe(true);
    expect(canMemberViewBotRecord(personalBot, "bob", ROSTER)).toBe(false);
    expect(canMemberViewBotRecord(personalBot, "carol", ROSTER)).toBe(false);

    // Live scoped team bot.
    expect(canMemberViewBotRecord(scopedTeamBot, "alice", ROSTER)).toBe(true);
    expect(canMemberViewBotRecord(scopedTeamBot, "ops-lead", ROSTER)).toBe(true);
    expect(canMemberViewBotRecord(scopedTeamBot, "carol", ROSTER)).toBe(true);
    expect(canMemberViewBotRecord(scopedTeamBot, "bob", ROSTER)).toBe(false);

    // Live host-wide team bot.
    expect(canMemberViewBotRecord(hostWideTeamBot, "bob", ROSTER)).toBe(true);
    expect(canMemberViewBotRecord(hostWideTeamBot, "outsider", [])).toBe(true);
  });

  it("canMemberWriteBot fails closed for deleted/unknown bots, blank callers, and cross-team access", () => {
    expect(canMemberWriteBot(null, "alice", ROSTER)).toBe(false);
    expect(canMemberWriteBot(undefined, "alice", ROSTER)).toBe(false);
    expect(canMemberWriteBot(hostWideTeamBot, "", ROSTER)).toBe(false);
    expect(canMemberWriteBot(hostWideTeamBot, "   ", ROSTER)).toBe(false);
    expect(canMemberWriteBot(hostWideTeamBot, null, ROSTER)).toBe(false);

    // Personal bot: owner only.
    expect(canMemberWriteBot(personalBot, "alice", ROSTER)).toBe(true);
    expect(canMemberWriteBot(personalBot, "bob", ROSTER)).toBe(false);

    // Scoped team bot: owner, maintainer, or same-team member only.
    expect(canMemberWriteBot(scopedTeamBot, "alice", ROSTER)).toBe(true);
    expect(canMemberWriteBot(scopedTeamBot, "ops-lead", ROSTER)).toBe(true);
    expect(canMemberWriteBot(scopedTeamBot, "carol", ROSTER)).toBe(true);
    expect(canMemberWriteBot(scopedTeamBot, "bob", ROSTER)).toBe(false);
    expect(canMemberWriteBot(scopedTeamBot, "outsider", ROSTER)).toBe(false);

    // Host-wide team bot without teamSlug checks roster membership when roster is populated.
    expect(canMemberWriteBot(hostWideTeamBot, "bob", ROSTER)).toBe(true);
    expect(canMemberWriteBot(hostWideTeamBot, "outsider", ROSTER)).toBe(false);
    expect(canMemberWriteBot(hostWideTeamBot, "outsider", [])).toBe(true);
  });

  it("authorizeBotTaskListAllScope requires live, unpaused bot with explicit allowTaskListAll=true", () => {
    const unauthorizedBot = makeBot({ id: "bot-no-grant" });
    const explicitFalseBot = makeBot({
      id: "bot-false-grant",
      guardrails: { ...DEFAULT_BOT_GUARDRAILS, allowTaskListAll: false },
    });
    const pausedAuthorizedBot = makeBot({
      id: "bot-paused-grant",
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        allowTaskListAll: true,
        pausedByGuardrail: true,
      },
    });
    const authorizedBot = makeBot({
      id: "bot-ops-grant",
      guardrails: { ...DEFAULT_BOT_GUARDRAILS, allowTaskListAll: true },
    });

    expect(authorizeBotTaskListAllScope(null, "bot-ops-grant").ok).toBe(false);
    expect(authorizeBotTaskListAllScope(undefined, "bot-ops-grant").ok).toBe(false);
    expect(authorizeBotTaskListAllScope(authorizedBot, "").ok).toBe(false);
    expect(authorizeBotTaskListAllScope(authorizedBot, null).ok).toBe(false);
    expect(authorizeBotTaskListAllScope(authorizedBot, "different-bot").ok).toBe(false);
    expect(authorizeBotTaskListAllScope(unauthorizedBot, unauthorizedBot.id).ok).toBe(false);
    expect(authorizeBotTaskListAllScope(explicitFalseBot, explicitFalseBot.id).ok).toBe(false);
    expect(authorizeBotTaskListAllScope(pausedAuthorizedBot, pausedAuthorizedBot.id).ok).toBe(
      false,
    );

    const allowed = authorizeBotTaskListAllScope(authorizedBot, authorizedBot.id);
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.bot.id).toBe(authorizedBot.id);
    }
  });

  it("BotGuardrailsSchema keeps allowTaskListAll optional and fails closed on invalid values", () => {
    const legacy = BotGuardrailsSchema.parse({});
    expect(legacy).toEqual(DEFAULT_BOT_GUARDRAILS);
    expect(legacy.allowTaskListAll).toBeUndefined();

    expect(BotGuardrailsSchema.parse({ allowTaskListAll: "true" }).allowTaskListAll).toBe(false);
    expect(BotGuardrailsSchema.parse({ allowTaskListAll: 1 }).allowTaskListAll).toBe(false);
    expect(BotGuardrailsSchema.parse({ allowTaskListAll: null }).allowTaskListAll).toBe(false);
    expect(BotGuardrailsSchema.parse({ allowTaskListAll: false }).allowTaskListAll).toBe(false);
    expect(BotGuardrailsSchema.parse({ allowTaskListAll: true }).allowTaskListAll).toBe(true);
  });
});

describe("bot_task_list scope='all' authorization and service delegation", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;
  let taskService: BotTaskService;
  let decisionProxy: DecisionProxyService;

  let opsDefaultBot: BotDefinition;
  let opsAuthorizedBot: BotDefinition;
  let releaseBot: BotDefinition;
  let alicePrivateBot: BotDefinition;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-task-auth-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({
      dataDir: tmpDir,
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });

    opsDefaultBot = makeBot({
      id: "ops-default",
      name: "Ops Default",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "ops",
    });
    opsAuthorizedBot = makeBot({
      id: "ops-authorized",
      name: "Ops Authorized",
      scope: "team",
      ownerMemberId: "alice",
      teamSlug: "ops",
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        writePolicy: "safe-auto",
        allowedProjectKeys: [],
        allowTaskListAll: true,
      },
    });
    releaseBot = makeBot({
      id: "release-bot",
      name: "Release Bot",
      scope: "team",
      ownerMemberId: "carol",
      teamSlug: "release",
    });
    alicePrivateBot = makeBot({
      id: "alice-priv",
      name: "Alice Private Bot",
      scope: "personal",
      ownerMemberId: "alice",
      teamSlug: null,
    });

    botStore.upsertBot(opsDefaultBot);
    botStore.upsertBot(opsAuthorizedBot);
    botStore.upsertBot(releaseBot);
    botStore.upsertBot(alicePrivateBot);

    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "local",
      getRosterMembers: () => ROSTER,
    });
    decisionProxy = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({
        decisionProxy: structuredClone(DEFAULT_DECISION_PROXY_POLICY),
      }),
      getRosterMembers: () => ROSTER,
    });
  });

  afterEach(() => {
    memoryStore?.close();
    usageLedger?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("denies scope='all' by default without leaking cross-bot tasks or querying listTasks", async () => {
    memoryStore.createTask({
      title: "Secret personal task",
      ownerBotId: alicePrivateBot.id,
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
    });
    memoryStore.createTask({
      title: "Release task",
      ownerBotId: releaseBot.id,
      status: "pending",
      requesterKind: "member",
      requesterId: "carol",
    });

    const listSpy = vi.spyOn(memoryStore, "listTasks");
    const tools = createBotTaskTools({
      bot: opsDefaultBot,
      botStore,
      botTaskService: taskService,
    });
    const listTool = tools.find((t) => t.name === "bot_task_list")!;

    const res = await listTool.execute({ scope: "all", includeClosed: true, limit: 20 }, {
      paseo: undefined,
    } as never);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/Permission denied/i);
    expect(res.text).toMatch(/allowTaskListAll/);
    expect(res.text).not.toContain("Secret personal task");
    expect(res.text).not.toContain("Release task");
    expect(listSpy).not.toHaveBeenCalled();

    // Service-level direct call also rejects.
    await expect(
      taskService.listTasksForBotToolWithMeta({
        bot: opsDefaultBot,
        scope: "all",
        includeClosed: true,
      }),
    ).rejects.toThrow(/Permission denied/i);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("allows authorized bot to reuse memoryStore.listTasks for read-only cross-bot scope='all'", async () => {
    const tOps = memoryStore.createTask({
      title: "Ops hygiene sweep",
      ownerBotId: opsAuthorizedBot.id,
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
    });
    const tRelease = memoryStore.createTask({
      title: "Release cutover",
      ownerBotId: releaseBot.id,
      status: "waiting",
      requesterKind: "member",
      requesterId: "carol",
    });
    const tPriv = memoryStore.createTask({
      title: "Alice private task",
      ownerBotId: alicePrivateBot.id,
      status: "pending",
      requesterKind: "member",
      requesterId: "alice",
    });
    const tDone = memoryStore.createTask({
      title: "Completed historical task",
      ownerBotId: releaseBot.id,
      status: "done",
      requesterKind: "member",
      requesterId: "carol",
    });
    const tOrphan = memoryStore.createTask({
      title: "Orphan deleted-bot task",
      ownerBotId: "deleted-bot-999",
      status: "blocked",
      requesterKind: "member",
      requesterId: "bob",
    });

    const listSpy = vi.spyOn(memoryStore, "listTasks");
    const tools = createBotTaskTools({
      bot: opsAuthorizedBot,
      botStore,
      botTaskService: taskService,
    });
    const listTool = tools.find((t) => t.name === "bot_task_list")!;
    const updateTool = tools.find((t) => t.name === "bot_task_update")!;

    const activeRes = await listTool.execute({ scope: "all", includeClosed: false, limit: 20 }, {
      paseo: undefined,
    } as never);
    expect(activeRes.isError).toBeFalsy();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith({
      statuses: undefined,
      includeClosed: false,
      limit: 20,
    });

    const activeStructured = activeRes.structuredContent as {
      scope: string;
      threadId: string | null;
      tasks: Array<{ taskId: string }>;
    };
    expect(activeStructured.scope).toBe("all");
    expect(activeStructured.threadId).toBeNull();
    expect(activeStructured.tasks.map((t) => t.taskId).sort()).toEqual(
      [tOps.taskId, tRelease.taskId, tPriv.taskId, tOrphan.taskId].sort(),
    );

    // Respects includeClosed=true, statuses filter, and limit.
    const doneRes = await taskService.listTasksForBotToolWithMeta({
      bot: opsAuthorizedBot,
      scope: "all",
      statuses: ["done"],
      includeClosed: false,
      limit: 5,
    });
    expect(doneRes.tasks.map((t) => t.taskId)).toEqual([tDone.taskId]);

    // Rejects threadId when scope="all".
    await expect(
      taskService.listTasksForBotToolWithMeta({
        bot: opsAuthorizedBot,
        scope: "all",
        threadId: "thr_some",
      }),
    ).rejects.toThrow(/threadId is only supported when scope is "thread"/i);

    // Read-only invariant: scope="all" does NOT grant write permission on other bots' tasks.
    const updateDenied = await updateTool.execute({ taskId: tRelease.taskId, status: "done" }, {
      paseo: undefined,
    } as never);
    expect(updateDenied.isError).toBe(true);
    expect(updateDenied.text).toMatch(/Permission denied/i);
    expect(memoryStore.getTask(tRelease.taskId)?.status).toBe("waiting");
  });

  it("fails closed for deleted, paused, revoked, or missing caller bots on scope='all'", async () => {
    memoryStore.createTask({
      title: "Cross-bot target",
      ownerBotId: releaseBot.id,
      status: "in_progress",
      requesterKind: "member",
      requesterId: "carol",
    });

    const staleAuthorizedSnapshot = structuredClone(opsAuthorizedBot);
    const tools = createBotTaskTools({
      bot: staleAuthorizedSnapshot,
      botStore,
      botTaskService: taskService,
    });
    const listTool = tools.find((t) => t.name === "bot_task_list")!;
    const listSpy = vi.spyOn(memoryStore, "listTasks");

    // 1. Delete bot from BotStore while tool still holds stale snapshot with allowTaskListAll=true.
    botStore.removeBotRecord(opsAuthorizedBot.id);
    const deletedRes = await listTool.execute({ scope: "all", includeClosed: true, limit: 20 }, {
      paseo: undefined,
    } as never);
    expect(deletedRes.isError).toBe(true);
    expect(deletedRes.text).toMatch(/Permission denied/i);
    expect(listSpy).not.toHaveBeenCalled();

    // 2. Unknown bot ID.
    await expect(
      taskService.listTasksForBotToolWithMeta({
        bot: makeBot({
          id: "never-existed",
          guardrails: { ...DEFAULT_BOT_GUARDRAILS, allowTaskListAll: true },
        }),
        scope: "all",
      }),
    ).rejects.toThrow(/Permission denied/i);

    // 3. Missing/empty caller bot context.
    await expect(
      taskService.listTasksForBotToolWithMeta({
        bot: { ...opsAuthorizedBot, id: "" },
        scope: "all",
      }),
    ).rejects.toThrow(/Permission denied/i);

    // 4. Paused bot with allowTaskListAll=true.
    const pausedBot = makeBot({
      id: "ops-paused",
      guardrails: {
        ...DEFAULT_BOT_GUARDRAILS,
        allowTaskListAll: true,
        pausedByGuardrail: true,
      },
    });
    botStore.upsertBot(pausedBot);
    await expect(
      taskService.listTasksForBotToolWithMeta({
        bot: pausedBot,
        scope: "all",
      }),
    ).rejects.toThrow(/paused by guardrail/i);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("treats legacy bots-registry.json entries missing allowTaskListAll as denied", async () => {
    memoryStore.createTask({
      title: "Other bot task",
      ownerBotId: releaseBot.id,
      status: "in_progress",
      requesterKind: "member",
      requesterId: "carol",
    });

    const registryPath = botStore.registryPath;
    const raw = JSON.parse(fs.readFileSync(registryPath, "utf8")) as {
      bots: Array<{ id: string; guardrails: Record<string, unknown> }>;
    };
    for (const bot of raw.bots) {
      if (bot.id === opsDefaultBot.id) {
        delete bot.guardrails.allowTaskListAll;
      }
    }
    fs.writeFileSync(registryPath, JSON.stringify(raw, null, 2), "utf8");

    const reloadedBot = botStore.getBot(opsDefaultBot.id)!;
    expect(reloadedBot.guardrails.allowTaskListAll).toBeUndefined();

    await expect(
      taskService.listTasksForBotToolWithMeta({
        bot: reloadedBot,
        scope: "all",
      }),
    ).rejects.toThrow(/Permission denied/i);
  });

  it("preserves thread, mine, and related scopes without regression", async () => {
    memoryStore.upsertThread(
      makeBotThreadSummary({
        threadId: "thr_ops_1",
        botId: opsDefaultBot.id,
        agentId: "ag_ops_1",
        title: "Ops Thread",
        isPrimary: true,
        createdByMemberId: "alice",
      }),
    );
    const tThread = memoryStore.createTask({
      title: "In thread task",
      ownerBotId: opsDefaultBot.id,
      sourceThreadId: "thr_ops_1",
      status: "in_progress",
    });
    const tMineOther = memoryStore.createTask({
      title: "Other ops task",
      ownerBotId: opsDefaultBot.id,
      status: "pending",
    });
    const tRelated = memoryStore.createTask({
      title: "Delegated release task",
      ownerBotId: releaseBot.id,
      parentTaskId: tThread.taskId,
      requesterKind: "bot",
      requesterId: `bot:${opsDefaultBot.id}`,
      status: "waiting",
    });

    const threadRes = await taskService.listTasksForBotToolWithMeta({
      bot: opsDefaultBot,
      scope: "thread",
      callerThreadId: "thr_ops_1",
    });
    expect(threadRes.scope).toBe("thread");
    expect(threadRes.tasks.map((t) => t.taskId).sort()).toEqual(
      [tThread.taskId, tRelated.taskId].sort(),
    );

    const mineRes = await taskService.listTasksForBotToolWithMeta({
      bot: opsDefaultBot,
      scope: "mine",
    });
    expect(mineRes.scope).toBe("mine");
    expect(mineRes.tasks.map((t) => t.taskId).sort()).toEqual(
      [tThread.taskId, tMineOther.taskId].sort(),
    );

    const relatedRes = await taskService.listTasksForBotToolWithMeta({
      bot: opsDefaultBot,
      scope: "related",
    });
    expect(relatedRes.scope).toBe("related");
    expect(relatedRes.tasks.map((t) => t.taskId).sort()).toEqual(
      [tThread.taskId, tMineOther.taskId, tRelated.taskId].sort(),
    );
  });

  it("wires BotTaskService and DecisionProxyService to fail closed for deleted bots", async () => {
    const orphanTask = memoryStore.createTask({
      title: "Deleted bot task",
      ownerBotId: "deleted-personal-bot",
      status: "cancelled",
      requesterKind: "member",
      requesterId: "alice",
    });

    // BotTaskService public wrapper and getTaskForMember both deny deleted owner bot.
    expect(taskService.canMemberViewBotRecord(null, "alice", "alice")).toBe(false);
    expect(taskService.isTaskVisibleToMemberForGraph(orphanTask, "alice")).toBe(false);
    await expect(
      taskService.getTaskForMember({
        actorMemberId: "alice",
        taskId: orphanTask.taskId,
      }),
    ).rejects.toThrow(/Permission denied/i);

    // DecisionProxyService confirmDecision denies mutations targeting a task with a deleted owner bot.
    const teamDecision = memoryStore.insertTaskDecision({
      decisionId: "dec_orphan_task_ref",
      taskId: orphanTask.taskId,
      botId: releaseBot.id,
      ownerMemberId: "carol",
      riskTier: "L1",
      proxyMode: "shadow",
      status: "pending_review",
      decidedBy: "human",
      topic: "Orphan task check",
      conclusion: "Keep closed",
    });
    expect(() =>
      decisionProxy.confirmDecision({
        actorMemberId: "carol",
        decisionId: teamDecision.decisionId,
      }),
    ).toThrow(/Permission denied/i);
  });
});
