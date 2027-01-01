// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotGraphService } from "../server/bot-graph-service.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler, ScheduleActionError } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { CommandCenterError } from "../server/command-center-writes.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  makeScheduleRerunCooldownKey,
  SCHEDULE_RERUN_COOLDOWN_MS,
  teamCollabBotsScheduleRerunRpc,
  teamCollabBotsScheduleToggleRpc,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

describe("PR-E2 schedule.toggle and schedule.rerun backend", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;
  let taskService: BotTaskService;
  let scheduler: BotScheduler;
  let graphService: BotGraphService;
  let mockRuntime: {
    resolveManualRunTargetThread: ReturnType<typeof vi.fn>;
    registerActiveRunTarget: ReturnType<typeof vi.fn>;
    refreshActiveRunTarget: ReturnType<typeof vi.fn>;
    sendMessage: ReturnType<typeof vi.fn>;
  };
  let mockPaseo: PluginHookContext["paseo"];

  const initialUpdatedAt = "2027-01-01T00:00:00.000Z";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-pr-e2-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({
      dataDir: tmpDir,
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "host-a",
      getRosterMembers: () => [
        { id: "alice", name: "Alice", email: "alice@example.com", teams: ["ops"], enabled: true },
        { id: "bob", name: "Bob", email: "bob@example.com", teams: ["ops"], enabled: true },
      ],
    });
    mockRuntime = {
      resolveManualRunTargetThread: vi.fn(async () => ({
        delivery: "dedicated" as const,
        thread: {
          threadId: "thr_sch_1",
          agentId: "ag_sch_1",
          title: "Schedule run",
        },
      })),
      registerActiveRunTarget: vi.fn(),
      refreshActiveRunTarget: vi.fn(),
      sendMessage: vi.fn(async () => ({
        threadId: "thr_sch_1",
        agentId: "ag_sch_1",
      })),
    };
    scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: mockRuntime as unknown as BotRuntime,
      botTaskService: taskService,
      usageLedger,
      getHostId: () => "host-a",
    });
    graphService = new BotGraphService({
      botStore,
      memoryStore,
      taskService,
      usageLedger,
      getHostId: () => "host-a",
      getRosterMembers: () => [
        { id: "alice", name: "Alice", email: "alice@example.com", teams: ["ops"], enabled: true },
        { id: "bob", name: "Bob", email: "bob@example.com", teams: ["ops"], enabled: true },
      ],
    });
    mockPaseo = {
      agents: {
        ref: vi.fn(() => ({})),
      },
    } as unknown as PluginHookContext["paseo"];

    botStore.upsertBot(
      makeBotDefinition({
        id: "ops-bot",
        name: "Ops Bot",
        scope: "team",
        teamSlug: "ops",
        ownerMemberId: "alice",
        maintainerMemberIds: [],
        updatedAt: initialUpdatedAt,
        schedules: [
          {
            id: "sch-alpha",
            name: "Alpha Check",
            kind: "interval",
            intervalMinutes: 30,
            prompt: "Run alpha health check",
            enabled: true,
          },
          {
            id: "sch-beta",
            name: "Beta Digest",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Run beta digest",
            enabled: false,
          },
        ],
        eventSubscriptions: [
          {
            id: "evt-pr",
            eventKind: "turn.pr_created",
            promptTemplate: "Review PR {summary}",
            enabled: true,
          },
        ],
      }),
    );
  });

  afterEach(() => {
    scheduler.dispose();
    memoryStore.close();
    usageLedger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("declares exact permissions and rejects full schedules array replacement via strict schema", () => {
    expect(teamCollabBotsScheduleToggleRpc.name).toBe("team_collab.bots.schedule.toggle");
    expect(teamCollabBotsScheduleToggleRpc.permissions).toEqual([
      "automation.manage",
      "daemon.manage",
    ]);
    expect(teamCollabBotsScheduleRerunRpc.name).toBe("team_collab.bots.schedule.rerun");
    expect(teamCollabBotsScheduleRerunRpc.permissions).toEqual([
      "automation.manage",
      "daemon.manage",
    ]);

    const parsed = teamCollabBotsScheduleToggleRpc.input.safeParse({
      botId: "ops-bot",
      actorMemberId: "alice",
      scheduleId: "sch-alpha",
      enabled: false,
      expectedUpdatedAt: initialUpdatedAt,
      schedules: [],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects unauthorized members fail-closed on both toggle and rerun and records no mutations", async () => {
    memoryStore.recordTriggerRun({
      runId: "run_sch_fail_1",
      botId: "ops-bot",
      source: "schedule",
      triggerId: "sch-alpha",
      status: "failed",
      summary: "Timed out",
      createdAt: "2027-01-01T00:05:00.000Z",
    });

    expect(() =>
      scheduler.toggleSchedule({
        botId: "ops-bot",
        actorMemberId: "bob",
        scheduleId: "sch-alpha",
        enabled: false,
        expectedUpdatedAt: initialUpdatedAt,
      }),
    ).toThrow(CommandCenterError);

    try {
      scheduler.toggleSchedule({
        botId: "ops-bot",
        actorMemberId: "bob",
        scheduleId: "sch-alpha",
        enabled: false,
        expectedUpdatedAt: initialUpdatedAt,
      });
    } catch (err) {
      expect((err as CommandCenterError).code).toBe("PERMISSION_DENIED");
    }

    // Authorized member runs with an idempotency key first
    const okRes = await scheduler.rerunFailedSchedule(
      {
        botId: "ops-bot",
        actorMemberId: "alice",
        triggerRunId: "run_sch_fail_1",
        idempotencyKey: "idem_shared_key",
      },
      mockPaseo,
      Date.parse("2027-01-01T00:10:00.000Z"),
    );
    expect(okRes.ok).toBe(true);

    // Unauthorized caller cannot replay or probe the cached idempotency key
    await expect(
      scheduler.rerunFailedSchedule(
        {
          botId: "ops-bot",
          actorMemberId: "bob",
          triggerRunId: "run_sch_fail_1",
          idempotencyKey: "idem_shared_key",
        },
        mockPaseo,
        Date.parse("2027-01-01T00:10:05.000Z"),
      ),
    ).rejects.toThrow(/PERMISSION_DENIED/);

    expect(botStore.getBot("ops-bot")?.schedules.find((s) => s.id === "sch-alpha")?.enabled).toBe(
      true,
    );
    expect(mockRuntime.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("toggles single field, advances updatedAt monotonically, writes audit log, and conflicts on stale expectedUpdatedAt", () => {
    const res = scheduler.toggleSchedule(
      {
        botId: "ops-bot",
        actorMemberId: "alice",
        scheduleId: "sch-alpha",
        enabled: false,
        expectedUpdatedAt: initialUpdatedAt,
      },
      Date.parse(initialUpdatedAt),
    );

    expect(res.ok).toBe(true);
    expect(res.enabled).toBe(false);
    expect(res.note).toBe("in_flight_not_interrupted");
    expect(res.updatedAt).not.toBe(initialUpdatedAt);

    const saved = botStore.getBot("ops-bot")!;
    expect(saved.schedules.find((s) => s.id === "sch-alpha")?.enabled).toBe(false);
    expect(saved.schedules.find((s) => s.id === "sch-beta")?.enabled).toBe(false);

    // Stale expectedUpdatedAt rejected
    expect(() =>
      scheduler.toggleSchedule({
        botId: "ops-bot",
        actorMemberId: "alice",
        scheduleId: "sch-alpha",
        enabled: true,
        expectedUpdatedAt: initialUpdatedAt,
      }),
    ).toThrow(/CONFLICT_STALE_VERSION/);

    const audits = usageLedger.queryAuditEvents({ limit: 10 }).events;
    expect(audits.some((e) => e.action === "bot.schedule_toggle" && e.actorId === "alice")).toBe(
      true,
    );
  });

  it("serializes concurrent toggles without losing updates", async () => {
    // Same starting version: one succeeds, one fails loudly with CONFLICT_STALE_VERSION (no silent clobber)
    const outcomes = await Promise.allSettled([
      Promise.resolve().then(() =>
        scheduler.toggleSchedule({
          botId: "ops-bot",
          actorMemberId: "alice",
          scheduleId: "sch-alpha",
          enabled: false,
          expectedUpdatedAt: initialUpdatedAt,
        }),
      ),
      Promise.resolve().then(() =>
        scheduler.toggleSchedule({
          botId: "ops-bot",
          actorMemberId: "alice",
          scheduleId: "sch-beta",
          enabled: true,
          expectedUpdatedAt: initialUpdatedAt,
        }),
      ),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toContain(
      "CONFLICT_STALE_VERSION",
    );

    // Refreshing with the winner's updatedAt preserves BOTH updates
    const winner = (
      fulfilled[0] as PromiseFulfilledResult<ReturnType<typeof scheduler.toggleSchedule>>
    ).value;
    const secondId = winner.scheduleId === "sch-alpha" ? "sch-beta" : "sch-alpha";
    const secondNext = secondId === "sch-beta";
    scheduler.toggleSchedule({
      botId: "ops-bot",
      actorMemberId: "alice",
      scheduleId: secondId,
      enabled: secondNext,
      expectedUpdatedAt: winner.updatedAt,
    });

    const finalBot = botStore.getBot("ops-bot")!;
    expect(finalBot.schedules.find((s) => s.id === "sch-alpha")?.enabled).toBe(false);
    expect(finalBot.schedules.find((s) => s.id === "sch-beta")?.enabled).toBe(true);
  });

  it("rejects non-schedule and non-failed trigger runs on rerun", async () => {
    memoryStore.recordTriggerRun({
      runId: "run_evt_fail",
      botId: "ops-bot",
      source: "event",
      triggerId: "evt-pr",
      status: "failed",
      summary: "Event failed",
      createdAt: "2027-01-01T00:05:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_manual_fail",
      botId: "ops-bot",
      source: "manual",
      triggerId: "sch-alpha",
      status: "failed",
      summary: "Manual failed",
      createdAt: "2027-01-01T00:06:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_deleted_sch_fail",
      botId: "ops-bot",
      source: "schedule",
      triggerId: "deleted-sch",
      status: "failed",
      summary: "Old schedule failed",
      createdAt: "2027-01-01T00:07:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_sch_ok",
      botId: "ops-bot",
      source: "schedule",
      triggerId: "sch-alpha",
      status: "completed",
      summary: "Passed",
      createdAt: "2027-01-01T00:08:00.000Z",
    });

    for (const runId of ["run_evt_fail", "run_manual_fail", "run_deleted_sch_fail"]) {
      await expect(
        scheduler.rerunFailedSchedule(
          {
            botId: "ops-bot",
            actorMemberId: "alice",
            triggerRunId: runId,
            idempotencyKey: `idem_${runId}`,
          },
          mockPaseo,
        ),
      ).rejects.toThrow(/NON_SCHEDULE_TRIGGER/);
    }

    await expect(
      scheduler.rerunFailedSchedule(
        {
          botId: "ops-bot",
          actorMemberId: "alice",
          triggerRunId: "run_sch_ok",
          idempotencyKey: "idem_ok_run",
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/TRIGGER_NOT_FAILED/);

    expect(mockRuntime.sendMessage).not.toHaveBeenCalled();
  });

  it("enforces 30s cooldown via bot_trigger_runs.cooldown_key, idempotency replay, and writes audit log", async () => {
    memoryStore.recordTriggerRun({
      runId: "run_sch_fail_cd",
      botId: "ops-bot",
      source: "schedule",
      triggerId: "sch-alpha",
      status: "failed",
      summary: "Gateway 502",
      createdAt: "2027-01-01T00:05:00.000Z",
    });

    const t0 = Date.parse("2027-01-01T00:10:00.000Z");
    const first = await scheduler.rerunFailedSchedule(
      {
        botId: "ops-bot",
        actorMemberId: "alice",
        triggerRunId: "run_sch_fail_cd",
        idempotencyKey: "idem_click_1",
      },
      mockPaseo,
      t0,
    );
    expect(first.ok).toBe(true);
    expect(first.replayed).toBe(false);
    expect(first.run.source).toBe("schedule");
    expect(first.cooldownUntil).toBe(new Date(t0 + SCHEDULE_RERUN_COOLDOWN_MS).toISOString());

    // Confirm cooldown_key persisted in existing bot_trigger_runs column
    const cooldownAt = memoryStore.getLatestTriggerRunCreatedAtForCooldown(
      "ops-bot",
      "sch-alpha",
      makeScheduleRerunCooldownKey("sch-alpha"),
    );
    expect(cooldownAt).toBe(new Date(t0).toISOString());

    // Same idempotencyKey replays without creating a second run
    const replayed = await scheduler.rerunFailedSchedule(
      {
        botId: "ops-bot",
        actorMemberId: "alice",
        triggerRunId: "run_sch_fail_cd",
        idempotencyKey: "idem_click_1",
      },
      mockPaseo,
      t0 + 5_000,
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.run.runId).toBe(first.run.runId);
    expect(mockRuntime.sendMessage).toHaveBeenCalledTimes(1);

    // Different idempotencyKey within 30s is rejected by cooldown_key check
    let cooldownErr: ScheduleActionError | null = null;
    try {
      await scheduler.rerunFailedSchedule(
        {
          botId: "ops-bot",
          actorMemberId: "alice",
          triggerRunId: "run_sch_fail_cd",
          idempotencyKey: "idem_click_2",
        },
        mockPaseo,
        t0 + 12_000,
      );
    } catch (err) {
      cooldownErr = err as ScheduleActionError;
    }
    expect(cooldownErr).toBeInstanceOf(ScheduleActionError);
    expect(cooldownErr?.code).toBe("SCHEDULE_RERUN_COOLDOWN");
    expect(cooldownErr?.cooldownUntil).toBe(
      new Date(t0 + SCHEDULE_RERUN_COOLDOWN_MS).toISOString(),
    );

    // After 30s cooldown expires, rerun succeeds again
    const afterCooldown = await scheduler.rerunFailedSchedule(
      {
        botId: "ops-bot",
        actorMemberId: "alice",
        triggerRunId: "run_sch_fail_cd",
        idempotencyKey: "idem_click_3",
      },
      mockPaseo,
      t0 + SCHEDULE_RERUN_COOLDOWN_MS + 1_000,
    );
    expect(afterCooldown.ok).toBe(true);
    expect(afterCooldown.run.runId).not.toBe(first.run.runId);
    expect(mockRuntime.sendMessage).toHaveBeenCalledTimes(2);

    const audits = usageLedger.queryAuditEvents({ limit: 20 }).events;
    expect(audits.filter((e) => e.action === "bot.schedule_rerun").length).toBe(2);
  });

  it("projects canEdit, updatedAt, lastRunId, lastRunSource, isSchedule, and cooldownUntil in topology", async () => {
    const nowMs = Date.parse("2027-01-01T00:10:00.000Z");
    memoryStore.recordTriggerRun(
      {
        runId: "run_sch_proj_fail",
        botId: "ops-bot",
        source: "schedule",
        triggerId: "sch-alpha",
        status: "failed",
        summary: "Timeout",
        createdAt: "2027-01-01T00:09:50.000Z",
      },
      { cooldownKey: makeScheduleRerunCooldownKey("sch-alpha") },
    );
    memoryStore.recordTriggerRun({
      runId: "run_evt_proj_fail",
      botId: "ops-bot",
      source: "event",
      triggerId: "evt-pr",
      status: "failed",
      summary: "Webhook failed",
      createdAt: "2027-01-01T00:09:40.000Z",
    });

    const aliceTopo = await graphService.getTopology({
      actorMemberId: "alice",
      mode: "triggers",
      nowMs,
    });
    const aliceBot = aliceTopo.bots.find((b) => b.botId === "ops-bot")!;
    expect(aliceBot.canEdit).toBe(true);
    expect(aliceBot.updatedAt).toBe(initialUpdatedAt);

    const schTrigger = aliceTopo.triggers.find((t) => t.triggerId === "sch-alpha")!;
    expect(schTrigger.isSchedule).toBe(true);
    expect(schTrigger.lastRunId).toBe("run_sch_proj_fail");
    expect(schTrigger.lastRunSource).toBe("schedule");
    expect(schTrigger.cooldownUntil).toBe("2027-01-01T00:10:20.000Z");

    const evtTrigger = aliceTopo.triggers.find((t) => t.triggerId === "evt-pr")!;
    expect(evtTrigger.isSchedule).toBe(false);
    expect(evtTrigger.lastRunId).toBe("run_evt_proj_fail");
    expect(evtTrigger.lastRunSource).toBe("event");
    expect(evtTrigger.cooldownUntil).toBeNull();

    const bobTopo = await graphService.getTopology({
      actorMemberId: "bob",
      mode: "triggers",
      nowMs,
    });
    expect(bobTopo.bots.find((b) => b.botId === "ops-bot")?.canEdit).toBe(false);
  });

  it("writes PERMISSION_DENIED audit events with riskLevel medium on unauthorized toggle and rerun", async () => {
    memoryStore.recordTriggerRun({
      runId: "run_sch_auth_audit",
      botId: "ops-bot",
      source: "schedule",
      triggerId: "sch-alpha",
      status: "failed",
      summary: "Timed out",
      createdAt: "2027-01-01T00:05:00.000Z",
    });

    expect(() =>
      scheduler.toggleSchedule({
        botId: "ops-bot",
        actorMemberId: "bob",
        scheduleId: "sch-alpha",
        enabled: false,
        expectedUpdatedAt: initialUpdatedAt,
      }),
    ).toThrow(/PERMISSION_DENIED/);

    await expect(
      scheduler.rerunFailedSchedule(
        {
          botId: "ops-bot",
          actorMemberId: "bob",
          triggerRunId: "run_sch_auth_audit",
          idempotencyKey: "idem_unauth_audit",
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/PERMISSION_DENIED/);

    const audits = usageLedger.queryAuditEvents({ limit: 20 }).events;
    expect(
      audits.some(
        (e) =>
          e.action === "bot.schedule_toggle" &&
          e.actorId === "bob" &&
          e.riskLevel === "medium" &&
          e.summary.includes("PERMISSION_DENIED"),
      ),
    ).toBe(true);
    expect(
      audits.some(
        (e) =>
          e.action === "bot.schedule_rerun" &&
          e.actorId === "bob" &&
          e.riskLevel === "medium" &&
          e.summary.includes("PERMISSION_DENIED"),
      ),
    ).toBe(true);
  });

  it("rejects cross-bot triggerRunId (IDOR) with NOT_FOUND", async () => {
    botStore.upsertBot(
      makeBotDefinition({
        id: "other-bot",
        name: "Other Bot",
        scope: "team",
        teamSlug: "ops",
        ownerMemberId: "bob",
        maintainerMemberIds: [],
        updatedAt: initialUpdatedAt,
        schedules: [
          {
            id: "sch-other",
            name: "Other Check",
            kind: "interval",
            intervalMinutes: 30,
            prompt: "Run other",
            enabled: true,
          },
        ],
      }),
    );
    memoryStore.recordTriggerRun({
      runId: "run_other_bot_fail",
      botId: "other-bot",
      source: "schedule",
      triggerId: "sch-other",
      status: "failed",
      summary: "Other bot failure",
      createdAt: "2027-01-01T00:05:00.000Z",
    });

    await expect(
      scheduler.rerunFailedSchedule(
        {
          botId: "ops-bot",
          actorMemberId: "alice",
          triggerRunId: "run_other_bot_fail",
          idempotencyKey: "idem_idor_attempt",
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/NOT_FOUND/);
    expect(mockRuntime.sendMessage).not.toHaveBeenCalled();
  });

  it("blocks concurrent different-key in-flight reruns and rejects CONFLICT_IDEMPOTENCY_MISMATCH", async () => {
    memoryStore.recordTriggerRun({
      runId: "run_sch_inflight_1",
      botId: "ops-bot",
      source: "schedule",
      triggerId: "sch-alpha",
      status: "failed",
      summary: "Failed 1",
      createdAt: "2027-01-01T00:05:00.000Z",
    });
    memoryStore.recordTriggerRun({
      runId: "run_sch_inflight_2",
      botId: "ops-bot",
      source: "schedule",
      triggerId: "sch-alpha",
      status: "failed",
      summary: "Failed 2",
      createdAt: "2027-01-01T00:06:00.000Z",
    });

    let releaseFirst!: () => void;
    mockRuntime.resolveManualRunTargetThread.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () =>
            resolve({
              delivery: "dedicated" as const,
              thread: { threadId: "thr_sch_1", agentId: "ag_sch_1", title: "Schedule run" },
            });
        }),
    );

    const t0 = Date.parse("2027-01-01T00:10:00.000Z");
    const firstPromise = scheduler.rerunFailedSchedule(
      {
        botId: "ops-bot",
        actorMemberId: "alice",
        triggerRunId: "run_sch_inflight_1",
        idempotencyKey: "idem_inflight_a",
      },
      mockPaseo,
      t0,
    );

    await expect(
      scheduler.rerunFailedSchedule(
        {
          botId: "ops-bot",
          actorMemberId: "alice",
          triggerRunId: "run_sch_inflight_1",
          idempotencyKey: "idem_inflight_b",
        },
        mockPaseo,
        t0 + 10,
      ),
    ).rejects.toThrow(/SCHEDULE_RERUN_COOLDOWN/);

    releaseFirst();
    const firstRes = await firstPromise;
    expect(firstRes.ok).toBe(true);

    await expect(
      scheduler.rerunFailedSchedule(
        {
          botId: "ops-bot",
          actorMemberId: "alice",
          triggerRunId: "run_sch_inflight_2",
          idempotencyKey: "idem_inflight_a",
        },
        mockPaseo,
        t0 + 2_000,
      ),
    ).rejects.toThrow(/CONFLICT_IDEMPOTENCY_MISMATCH/);
  });

  it("counts paused schedules in live mode omittedTriggers so the last paused schedule stays accessible", async () => {
    botStore.patchBot("ops-bot", (current) => ({
      ...current,
      schedules: current.schedules.map((s) => ({ ...s, enabled: false })),
      eventSubscriptions: [],
      updatedAt: "2027-01-01T00:20:00.000Z",
    }));

    const liveTopo = await graphService.getTopology({
      actorMemberId: "alice",
      mode: "live",
      nowMs: Date.parse("2027-01-01T00:21:00.000Z"),
    });
    expect(liveTopo.hiddenSummary?.omittedTriggers).toBeGreaterThanOrEqual(2);
  });
});
