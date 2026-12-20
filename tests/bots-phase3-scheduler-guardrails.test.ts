// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotNotifier } from "../server/bot-notifier.js";
import {
  applyScheduleFallbackPrefix,
  BotRuntime,
  DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON,
  formatScheduleFallbackReason,
} from "../server/bot-runtime.js";
import { BotScheduler, matchesSimpleCronParts } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  BOT_LEARNING_PROMPT_VERSION,
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  computeScheduleNextRunAt,
  isWithinQuietHours,
  matchesSimpleCron,
} from "../shared/contracts.js";

function localDateStr(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

describe("Team Bots Phase 3: cron/interval schedules, events, cooldown, and circuit breakers", () => {
  let tmpDir: string;
  let secretStore: SecretStore;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;
  let botNotifier: BotNotifier;
  let runtime: BotRuntime;
  let scheduler: BotScheduler;
  let sentPrompts: string[];
  let notifications: Array<{ title: string; body: string }>;
  let mockPaseo: PluginHookContext["paseo"];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-bot-p3-"));
    secretStore = new SecretStore({ dataDir: tmpDir });
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({
      dataDir: tmpDir,
      getRetentionDays: () => 30,
      getAuditRetentionDays: () => 90,
    });
    sentPrompts = [];
    notifications = [];

    botNotifier = new BotNotifier({
      secretStore,
      notifications: {
        send: async (input) => {
          notifications.push({ title: input.title, body: input.body });
          return { status: "sent", notificationId: `n_${notifications.length}` };
        },
      },
    });

    mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: "ag_bot_sched" }),
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: () => ({
          send: async (text: string) => {
            sentPrompts.push(text);
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    scheduler = undefined as unknown as BotScheduler;
    runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      usageLedger,
      botNotifier,
      getScheduler: () => scheduler,
    });
    scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    scheduler.dispose();
    usageLedger.close();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("evaluates simple 5-field cron expressions and quiet hours including overnight wrap", () => {
    // Monday 2026-12-14 09:30 local time
    const mon0930 = new Date(2026, 11, 14, 9, 30, 0, 0);
    expect(matchesSimpleCron("30 9 * * 1-5", mon0930)).toBe(true);
    expect(matchesSimpleCron("*/15 9-11 * * 1", mon0930)).toBe(true);
    expect(matchesSimpleCron("0,30 9 * * 7,1", mon0930)).toBe(true);
    expect(matchesSimpleCron("45 9 * * 1-5", mon0930)).toBe(false);
    expect(matchesSimpleCron("invalid cron", mon0930)).toBe(false);

    const late2315 = new Date(2026, 11, 14, 23, 15, 0, 0);
    const early0730 = new Date(2026, 11, 15, 7, 30, 0, 0);
    const noon1230 = new Date(2026, 11, 15, 12, 30, 0, 0);
    expect(isWithinQuietHours(late2315, "22:00", "08:00")).toBe(true);
    expect(isWithinQuietHours(early0730, "22:00", "08:00")).toBe(true);
    expect(isWithinQuietHours(noon1230, "22:00", "08:00")).toBe(false);
    expect(isWithinQuietHours(noon1230, "12:00", "14:00")).toBe(true);
  });

  it("fires cron/interval schedules, skips quiet hours, and deduplicates same-minute cron ticks", async () => {
    await runtime.createBot(
      {
        id: "ops-patrol",
        name: "Ops Patrol",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "cron-morning",
            name: "Morning Triage",
            kind: "cron",
            intervalMinutes: 60,
            cronExpr: "0 9 * * 1-5",
            prompt: "Summarize blocked PRs",
            quietHoursStart: "22:00",
            quietHoursEnd: "08:00",
            enabled: true,
          },
          {
            id: "interval-quiet",
            name: "Hourly Health",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Check worker health",
            quietHoursStart: "08:30",
            quietHoursEnd: "09:30",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );

    // 2026-12-14 09:00 local (Monday): cron-morning fires, interval-quiet skips due to quiet hours
    const t0900 = new Date(2026, 11, 14, 9, 0, 10, 0).getTime();
    const runs1 = await scheduler.tick(mockPaseo, t0900);
    expect(runs1.map((r) => `${r.triggerId}:${r.status}`)).toEqual([
      "cron-morning:queued",
      "interval-quiet:skipped_quiet_hours",
    ]);
    expect(sentPrompts).toEqual(["[Scheduled: Morning Triage] Summarize blocked PRs"]);

    // Second tick within same minute deduplicates cron-morning
    const t0900Later = new Date(2026, 11, 14, 9, 0, 50, 0).getTime();
    const runs2 = await scheduler.tick(mockPaseo, t0900Later);
    expect(runs2.some((r) => r.triggerId === "cron-morning")).toBe(false);
    expect(sentPrompts).toHaveLength(1);
  });

  it("routes plugin events with anti-recursion, project filters, and cooldowns", async () => {
    await runtime.createBot(
      {
        id: "event-watcher",
        name: "Event Watcher",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        eventSubscriptions: [
          {
            id: "live-issue-watch",
            eventKind: "triage.live_issue",
            promptTemplate: "Investigate {workspace} ({agent}) for {member}: {summary}",
            projectFilter: "storefront",
            enabled: true,
          },
        ],
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "confirm",
          allowedProjectKeys: ["storefront"],
          pausedByGuardrail: false,
        },
      },
      mockPaseo,
    );

    const t0 = Date.now();

    // 1. Bot-originated events must NEVER trigger subscriptions
    const botOriginRuns = await scheduler.handlePluginEvent(
      {
        kind: "triage.live_issue",
        hostId: "m4",
        projectKey: "storefront",
        workspaceId: "ws_1",
        workspaceName: "Storefront",
        agentId: "ag_1",
        memberId: "alice",
        summary: "Looping",
        isBotOrigin: true,
      },
      mockPaseo,
      t0,
    );
    expect(botOriginRuns).toEqual([]);

    // 2. Non-matching project is ignored
    const otherProjRuns = await scheduler.handlePluginEvent(
      {
        kind: "triage.live_issue",
        hostId: "m4",
        projectKey: "payments-api",
        workspaceId: "ws_2",
        summary: "Stuck",
        isBotOrigin: false,
      },
      mockPaseo,
      t0,
    );
    expect(otherProjRuns).toEqual([]);

    // 3. Matching event executes and interpolates template
    const firstRuns = await scheduler.handlePluginEvent(
      {
        kind: "triage.live_issue",
        hostId: "m4",
        projectKey: "storefront",
        workspaceId: "ws_1",
        workspaceName: "Storefront PR #9",
        agentId: "ag_worker",
        memberId: "alice",
        summary: "Repeated permission denial",
        isBotOrigin: false,
      },
      mockPaseo,
      t0,
    );
    expect(firstRuns).toHaveLength(1);
    expect(firstRuns[0]?.status).toBe("queued");
    expect(sentPrompts[0]).toBe(
      "[Event: triage.live_issue] Investigate Storefront PR #9 (ag_worker) for alice: Repeated permission denial",
    );

    // 4. Event within 120s cooldown is skipped
    const cooldownRuns = await scheduler.handlePluginEvent(
      {
        kind: "triage.live_issue",
        hostId: "m4",
        projectKey: "storefront",
        workspaceId: "ws_1",
        summary: "Again",
        isBotOrigin: false,
      },
      mockPaseo,
      t0 + 30_000,
    );
    expect(cooldownRuns[0]?.status).toBe("skipped_cooldown");
    expect(sentPrompts).toHaveLength(1);

    // 5. Event after cooldown fires again
    const afterCooldownRuns = await scheduler.handlePluginEvent(
      {
        kind: "triage.live_issue",
        hostId: "m4",
        projectKey: "storefront",
        workspaceId: "ws_1",
        summary: "Still stuck",
        isBotOrigin: false,
      },
      mockPaseo,
      t0 + 125_000,
    );
    expect(afterCooldownRuns[0]?.status).toBe("queued");
    expect(sentPrompts).toHaveLength(2);
  });

  it("enforces daily USD budget and hourly auto-run circuit breakers with manual resume", async () => {
    await runtime.createBot(
      {
        id: "budget-bot",
        name: "Budget Bot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "hourly-check",
            name: "Hourly Check",
            kind: "interval",
            intervalMinutes: 5,
            prompt: "Run status sweep",
            enabled: true,
          },
        ],
        eventSubscriptions: [
          {
            id: "fail-watch",
            eventKind: "turn.failed",
            promptTemplate: "Analyze failure: {summary}",
            enabled: true,
          },
        ],
        guardrails: {
          dailyBudgetUsd: 1.0,
          maxAutoRunsPerHour: 2,
          eventCooldownSec: 0,
          writePolicy: "auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
        },
      },
      mockPaseo,
    );

    const t0 = Date.now();
    // Use up maxAutoRunsPerHour = 2 via two events
    const ev1 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", summary: "Err 1" },
      mockPaseo,
      t0,
    );
    const ev2 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", summary: "Err 2" },
      mockPaseo,
      t0 + 1000,
    );
    expect(ev1[0]?.status).toBe("queued");
    expect(ev2[0]?.status).toBe("queued");

    // 3rd auto run within the hour trips hourly rate-limit circuit breaker
    const ev3 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", summary: "Err 3" },
      mockPaseo,
      t0 + 2000,
    );
    expect(ev3[0]?.status).toBe("blocked_rate_limit");
    expect(botStore.getBot("budget-bot")?.guardrails.pausedByGuardrail).toBe(true);
    expect(notifications.some((n) => n.title.includes("Guardrail"))).toBe(true);

    // Manual trigger is blocked while paused
    const blockedManual = await scheduler.triggerManualRun(
      { botId: "budget-bot", actorMemberId: "jerry", prompt: "Try manual while paused" },
      mockPaseo,
      t0 + 3000,
    );
    expect(blockedManual.ok).toBe(false);
    expect(blockedManual.run.status).toBe("blocked_paused");

    // Resetting guardrail pause resumes bot
    const resumed = await scheduler.resetGuardrailPause("budget-bot", "jerry", mockPaseo);
    expect(resumed.ok).toBe(true);
    expect(resumed.guardrailStatus.pausedByGuardrail).toBe(false);

    const manualAfterReset = await scheduler.triggerManualRun(
      { botId: "budget-bot", actorMemberId: "jerry", prompt: "Verify healthy now" },
      mockPaseo,
      t0 + 4000,
    );
    expect(manualAfterReset.ok).toBe(true);
    expect(manualAfterReset.run.status).toBe("queued");

    // Now exceed dailyBudgetUsd ($1.00) via UsageLedger turn_events
    usageLedger.recordTurnEnd({
      agentId: "ag_bot_sched",
      turnId: "turn_expensive_1",
      finishedAt: new Date(t0),
      owner: {
        kind: "member",
        id: "jerry",
        name: "Jerry",
        email: "jerry@acme.example",
        assignedAt: new Date(t0).toISOString(),
      },
      workspaceId: "bot:budget-bot",
      provider: "claude",
      model: "claude-opus-4-5",
      currentUsage: { totalCostUsd: 1.35, inputTokens: 1000, outputTokens: 500 },
      outcome: "completed",
    });

    expect(usageLedger.getDailyBotSpendUsd("budget-bot", localDateStr(t0))).toBeCloseTo(1.35, 2);

    const tripped = await scheduler.evaluatePostTurnBudget("budget-bot", t0 + 5000);
    expect(tripped).toBe(true);
    expect(botStore.getBot("budget-bot")?.guardrails.pausedByGuardrail).toBe(true);

    const brainAfter = runtime.readBrain({ botId: "budget-bot", actorMemberId: "jerry" });
    expect(brainAfter.guardrailStatus?.pausedByGuardrail).toBe(true);
    expect(brainAfter.guardrailStatus?.dailySpentUsd).toBeCloseTo(1.35, 2);
    expect(brainAfter.recentRuns.some((r) => r.status === "blocked_budget")).toBe(true);
  });

  it("isolates dedicated scheduled checks from primary user thread while honoring threadMode='primary'", async () => {
    let agentSeq = 0;
    const sentByAgent = new Map<string, string[]>();
    const isoPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          agentSeq += 1;
          return { id: `ag_iso_${agentSeq}` };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            const list = sentByAgent.get(agentId) ?? [];
            list.push(text);
            sentByAgent.set(agentId, list);
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        id: "sched-iso-bot",
        name: "Sched Iso Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "patrol",
            name: "Morning Patrol",
            kind: "cron",
            intervalMinutes: 1440,
            cronExpr: "0 9 * * *",
            prompt: "Run daily check",
            threadMode: "dedicated",
            enabled: true,
          },
          {
            id: "inline-sync",
            name: "Inline Sync",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Post in primary thread",
            threadMode: "primary",
            enabled: true,
          },
        ],
      },
      isoPaseo,
    );
    const primaryAgentId = created.summary.bot.primaryAgentId!;

    // User chats normally on primary thread
    await runtime.sendMessage(
      { botId: "sched-iso-bot", actorMemberId: "jerry", text: "Hello main thread" },
      isoPaseo,
    );
    expect(sentByAgent.get(primaryAgentId)).toEqual(["Hello main thread"]);

    // Scheduled tick at 09:00 routes 'patrol' to a dedicated Auto thread, 'inline-sync' to primary
    const t0900 = new Date(2026, 11, 16, 9, 0, 5, 0).getTime();
    await scheduler.tick(isoPaseo, t0900);

    const threads = memoryStore.listThreads("sched-iso-bot");
    const patrolThread = threads.find((t) => t.title === "Auto · Morning Patrol");
    expect(patrolThread).toBeDefined();
    expect(patrolThread!.isPrimary).toBe(false);
    expect(patrolThread!.agentId).not.toBe(primaryAgentId);
    expect(sentByAgent.get(patrolThread!.agentId)).toEqual([
      "[Scheduled: Morning Patrol] Run daily check",
    ]);
    expect(sentByAgent.get(primaryAgentId)).toEqual([
      "Hello main thread",
      "[Scheduled: Inline Sync] Post in primary thread",
    ]);

    // Manual "Run now" on dedicated schedule reuses the SAME dedicated thread without polluting primary
    await scheduler.triggerManualRun(
      { botId: "sched-iso-bot", actorMemberId: "jerry", scheduleId: "patrol" },
      isoPaseo,
      t0900 + 60_000,
    );
    expect(sentByAgent.get(patrolThread!.agentId)).toHaveLength(2);
    expect(sentByAgent.get(primaryAgentId)).toHaveLength(2);
  });

  it("buffers cold-start events when paseo is null, enforces 50-item/5m TTL bounds, and skips tick(null) without failures", async () => {
    await runtime.createBot(
      {
        id: "cold-start-bot",
        name: "Cold Start Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "due-schedule",
            name: "Due Sweep",
            kind: "interval",
            intervalMinutes: 1,
            prompt: "Run sweep",
            enabled: true,
          },
        ],
        eventSubscriptions: [
          {
            id: "fail-sub",
            eventKind: "turn.failed",
            promptTemplate: "Failure on {project}: {summary}",
            projectFilter: "checkout",
            enabled: true,
          },
        ],
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 20,
          eventCooldownSec: 0,
          writePolicy: "confirm",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
        },
      },
      mockPaseo,
    );

    const t0 = Date.now();
    // tick(null) during cold start skips cleanly with zero failed trigger runs
    const nullTickRuns = await scheduler.tick(null, t0);
    expect(nullTickRuns).toEqual([]);
    expect(memoryStore.listTriggerRuns("cold-start-bot", 20)).toEqual([]);

    // Next tick once paseo is ready still fires the due schedule
    const readyTickRuns = await scheduler.tick(mockPaseo, t0 + 1000);
    expect(readyTickRuns.some((r) => r.triggerId === "due-schedule" && r.status === "queued")).toBe(
      true,
    );

    // Cold-start event buffer bounds: > 50 entries drops oldest with overflow audit
    for (let i = 0; i < 52; i += 1) {
      await scheduler.handlePluginEvent(
        {
          kind: "turn.failed",
          hostId: "m4",
          projectKey: "checkout",
          summary: `Cold err ${i}`,
        },
        null,
        t0 + i,
      );
    }
    expect(scheduler.getBufferedEventCount()).toBe(50);
    const overflowAudit = usageLedger.queryAuditEvents({
      category: "policy_guard",
      limit: 20,
    });
    expect(overflowAudit.events.some((e) => e.action === "bot.event_buffer.overflow")).toBe(true);

    // Entries older than 5m TTL expire cleanly with audit before replay
    const staleFlush = await scheduler.flushBufferedEvents(mockPaseo, t0 + 6 * 60_000);
    expect(staleFlush).toEqual([]);
    expect(scheduler.getBufferedEventCount()).toBe(0);
    const expiredAudit = usageLedger.queryAuditEvents({
      category: "policy_guard",
      limit: 20,
    });
    expect(expiredAudit.events.some((e) => e.action === "bot.event_buffer.expired")).toBe(true);

    // Valid buffered event replays once Paseo becomes available
    const tFresh = t0 + 7 * 60_000;
    await scheduler.handlePluginEvent(
      {
        kind: "turn.failed",
        hostId: "m4",
        projectName: "checkout-web",
        summary: "Flaky test",
      },
      null,
      tFresh,
    );
    expect(scheduler.getBufferedEventCount()).toBe(1);
    const flushed = await scheduler.flushBufferedEvents(mockPaseo, tFresh + 2_000);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.status).toBe("queued");
    expect(sentPrompts.at(-1)).toBe("[Event: turn.failed] Failure on checkout-web: Flaky test");
  });

  it("matches projectName, workspaceDir, and basename while suppressing originBotId self-trigger", async () => {
    await runtime.createBot(
      {
        id: "bot-a",
        name: "Bot A",
        templateId: "conductor",
        scope: "team",
        actorMemberId: "jerry",
        eventSubscriptions: [
          {
            id: "handoff-sub-a",
            eventKind: "handoff.created",
            promptTemplate: "A saw {summary}",
            projectFilter: "payment-service",
            enabled: true,
          },
        ],
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 0,
          writePolicy: "confirm",
          allowedProjectKeys: ["payment-service"],
          pausedByGuardrail: false,
        },
      },
      mockPaseo,
    );
    await runtime.createBot(
      {
        id: "bot-b",
        name: "Bot B",
        templateId: "messenger",
        scope: "team",
        actorMemberId: "jerry",
        eventSubscriptions: [
          {
            id: "handoff-sub-b",
            eventKind: "handoff.created",
            promptTemplate: "B saw {summary}",
            projectFilter: "payment-service",
            enabled: true,
          },
        ],
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 0,
          writePolicy: "confirm",
          allowedProjectKeys: ["payment-service"],
          pausedByGuardrail: false,
        },
      },
      mockPaseo,
    );

    const runs = await scheduler.handlePluginEvent(
      {
        kind: "handoff.created",
        hostId: "m4",
        projectKey: "ws_unrelated_id",
        workspaceId: "ws_unrelated_id",
        workspaceDir: "/repos/payment-service",
        summary: "Handed off by Bot A",
        isBotOrigin: false,
        originBotId: "bot-a",
      },
      mockPaseo,
    );

    expect(runs).toHaveLength(1);
    expect(runs[0]?.botId).toBe("bot-b");
    expect(sentPrompts).toEqual(["[Event: handoff.created] B saw Handed off by Bot A"]);
  });

  it("routes handoff.claim and permission.waiting events and invokes scheduler onTick callback", async () => {
    const tickTimestamps: number[] = [];
    const tickScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
      onTick: (_paseo, nowMs) => {
        tickTimestamps.push(nowMs);
      },
    });
    try {
      await runtime.createBot(
        {
          id: "p1-event-bot",
          name: "P1 Event Bot",
          templateId: "messenger",
          scope: "team",
          actorMemberId: "jerry",
          eventSubscriptions: [
            {
              id: "claim-sub",
              eventKind: "handoff.claim",
              promptTemplate: "Claimed {workspace} by {member}: {summary}",
              enabled: true,
            },
            {
              id: "perm-wait-sub",
              eventKind: "permission.waiting",
              promptTemplate: "Waiting >3m {workspace} ({agent}): {summary}",
              enabled: true,
            },
          ],
          guardrails: {
            dailyBudgetUsd: 5,
            maxAutoRunsPerHour: 12,
            eventCooldownSec: 0,
            writePolicy: "confirm",
            allowedProjectKeys: [],
            pausedByGuardrail: false,
          },
        },
        mockPaseo,
      );

      const tNow = Date.now();
      await tickScheduler.tick(mockPaseo, tNow);
      expect(tickTimestamps).toEqual([tNow]);

      const claimRuns = await tickScheduler.handlePluginEvent(
        {
          kind: "handoff.claim",
          hostId: "m4",
          workspaceId: "ws_1",
          workspaceName: "Storefront",
          memberId: "alice",
          summary: "@alice claimed Storefront",
        },
        mockPaseo,
        tNow + 100,
      );
      expect(claimRuns).toHaveLength(1);
      expect(claimRuns[0]?.status).toBe("queued");

      const waitRuns = await tickScheduler.handlePluginEvent(
        {
          kind: "permission.waiting",
          hostId: "m4",
          workspaceId: "ws_1",
          workspaceName: "Storefront",
          agentId: "ag_blocked",
          summary: "Permission 'Bash' waiting >3m",
        },
        mockPaseo,
        tNow + 200,
      );
      expect(waitRuns).toHaveLength(1);
      expect(waitRuns[0]?.status).toBe("queued");
      expect(sentPrompts).toEqual([
        "[Event: handoff.claim] Claimed Storefront by alice: @alice claimed Storefront",
        "[Event: permission.waiting] Waiting >3m Storefront (ag_blocked): Permission 'Bash' waiting >3m",
      ]);
    } finally {
      tickScheduler.dispose();
    }
  });

  it("evaluates cron schedules in explicit IANA timezone independent of process TZ, rejects invalid timezones, and reports effectiveTimezone and nextRunAt", async () => {
    // (a) Asia/Shanghai '30 9 * * 1' matches 2026-12-21T01:30Z (Mon 09:30 +08:00) and not 01:31Z,
    // regardless of process.env.TZ
    expect(
      matchesSimpleCronParts("30 9 * * 1", {
        minute: 30,
        hour: 9,
        dom: 21,
        month: 12,
        dow: 1,
      }),
    ).toBe(true);
    expect(
      matchesSimpleCronParts("30 9 * * 1", {
        minute: 31,
        hour: 9,
        dom: 21,
        month: 12,
        dow: 1,
      }),
    ).toBe(false);

    await runtime.createBot(
      {
        id: "tz-bot",
        name: "Timezone Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "shanghai-mon",
            name: "Shanghai Monday",
            kind: "cron",
            intervalMinutes: 60,
            cronExpr: "30 9 * * 1",
            timezone: "Asia/Shanghai",
            prompt: "Run Monday check",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );

    const prevTz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const nonMatchRuns = await scheduler.tick(mockPaseo, Date.parse("2026-12-21T01:31:00.000Z"));
      expect(nonMatchRuns.some((r) => r.triggerId === "shanghai-mon")).toBe(false);

      const matchRuns = await scheduler.tick(mockPaseo, Date.parse("2026-12-21T01:30:00.000Z"));
      expect(matchRuns.some((r) => r.triggerId === "shanghai-mon" && r.status === "queued")).toBe(
        true,
      );
    } finally {
      if (prevTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = prevTz;
      }
    }

    const bot = botStore.getBot("tz-bot")!;
    const tools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
    });
    const scheduleTool = tools.find((t) => t.name === "bot_manage_schedule")!;
    const toolCtx = {
      agent: { id: "ag_tz" },
      paseo: mockPaseo,
      signal: new AbortController().signal,
    } as never;

    // (b) Invalid IANA timezone returns tool error without throwing from zod
    for (const badTz of ["Mars/Olympus", ""]) {
      const badRes = await scheduleTool.execute(
        {
          action: "upsert",
          scheduleId: "bad-tz",
          label: "Bad TZ",
          kind: "cron",
          cron: "0 9 * * *",
          timezone: badTz,
          prompt: "Check",
          confirmed: true,
        },
        toolCtx,
      );
      expect(badRes.isError).toBe(true);
    }

    // (c) nextRunAt matches effectiveTimezone (ISO 8601 with offset) for cron, impossible cron, and interval
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-12-21T01:00:15.000Z"));

      const cronUpsert = await scheduleTool.execute(
        {
          action: "upsert",
          scheduleId: "shanghai-mon",
          label: "Shanghai Monday",
          kind: "cron",
          cron: "30 9 * * 1",
          timezone: "Asia/Shanghai",
          prompt: "Run Monday check",
          confirmed: true,
        },
        toolCtx,
      );
      expect(cronUpsert.isError).toBeUndefined();
      const cronUpsertSc = cronUpsert.structuredContent as {
        effectiveTimezone: string;
        nextRunAt: string | null;
        schedule: { effectiveTimezone: string; nextRunAt: string | null };
      };
      expect(cronUpsertSc.effectiveTimezone).toBe("Asia/Shanghai");
      expect(cronUpsertSc.nextRunAt).toBe("2026-12-21T09:30:00+08:00");
      expect(cronUpsertSc.schedule.nextRunAt).toBe("2026-12-21T09:30:00+08:00");

      const impossibleUpsert = await scheduleTool.execute(
        {
          action: "upsert",
          scheduleId: "feb-31",
          label: "Impossible",
          kind: "cron",
          cron: "0 0 31 2 *",
          timezone: "Asia/Shanghai",
          prompt: "Never fires",
          confirmed: true,
        },
        toolCtx,
      );
      expect(
        (impossibleUpsert.structuredContent as { nextRunAt: string | null }).nextRunAt,
      ).toBeNull();

      const intervalUpsert = await scheduleTool.execute(
        {
          action: "upsert",
          scheduleId: "interval-tz",
          label: "Interval TZ",
          kind: "interval",
          intervalMinutes: 30,
          timezone: "Asia/Shanghai",
          prompt: "Heartbeat",
          confirmed: true,
        },
        toolCtx,
      );
      expect(
        (intervalUpsert.structuredContent as { nextRunAt: string | null }).nextRunAt,
      ).toBeNull();

      // Record a trigger run for interval-tz and check nextRunAt = lastTriggerAt + 30m in Asia/Shanghai
      memoryStore.recordTriggerRun({
        runId: "run_interval_tz_1",
        botId: "tz-bot",
        source: "schedule",
        triggerId: "interval-tz",
        status: "queued",
        summary: "ok",
        createdAt: "2026-12-21T01:00:00.000Z",
      });

      // (d) Omitting timezone preserves local timezone behavior and resolves effectiveTimezone to host zone
      const localUpsert = await scheduleTool.execute(
        {
          action: "upsert",
          scheduleId: "local-default",
          label: "Local Default",
          kind: "cron",
          cron: "15 10 * * *",
          prompt: "Local cron",
          confirmed: true,
        },
        toolCtx,
      );
      expect(localUpsert.isError).toBeUndefined();

      const listRes = await scheduleTool.execute({ action: "list" }, toolCtx);
      const listItems = (
        listRes.structuredContent as {
          schedules: Array<{
            id: string;
            timezone?: string;
            effectiveTimezone: string;
            nextRunAt: string | null;
          }>;
        }
      ).schedules;

      const shanghaiEntry = listItems.find((s) => s.id === "shanghai-mon")!;
      expect(shanghaiEntry.effectiveTimezone).toBe("Asia/Shanghai");
      expect(shanghaiEntry.nextRunAt).toBe("2026-12-21T09:30:00+08:00");

      const feb31Entry = listItems.find((s) => s.id === "feb-31")!;
      expect(feb31Entry.nextRunAt).toBeNull();

      const intervalEntry = listItems.find((s) => s.id === "interval-tz")!;
      expect(intervalEntry.effectiveTimezone).toBe("Asia/Shanghai");
      expect(intervalEntry.nextRunAt).toBe("2026-12-21T09:30:00+08:00");

      const localEntry = listItems.find((s) => s.id === "local-default")!;
      expect(localEntry.timezone).toBeUndefined();
      expect(localEntry.effectiveTimezone).toBe(
        Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      );
      expect(localEntry.nextRunAt).toMatch(/^\d{4}-\d{2}-\d{2}T10:15:00[+-]\d{2}:\d{2}$/);

      // Exactly on matching minute 01:30:00Z steps from NEXT whole minute (01:31Z -> next week)
      const exactNext = computeScheduleNextRunAt(
        {
          kind: "cron",
          cronExpr: "30 9 * * 1",
          intervalMinutes: 60,
          timezone: "Asia/Shanghai",
        },
        { nowMs: Date.parse("2026-12-21T01:30:00.000Z") },
      );
      expect(exactNext).toBe("2026-12-28T09:30:00+08:00");

      // Explicit null clears timezone back to host default
      const clearedUpsert = await scheduleTool.execute(
        {
          action: "upsert",
          scheduleId: "shanghai-mon",
          timezone: null,
          confirmed: true,
        },
        toolCtx,
      );
      expect(clearedUpsert.isError).toBeUndefined();
      const clearedSc = clearedUpsert.structuredContent as {
        effectiveTimezone: string;
        schedule: { timezone?: string; effectiveTimezone: string };
      };
      expect(clearedSc.schedule.timezone).toBeUndefined();
      expect(clearedSc.effectiveTimezone).toBe(
        Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("evaluates quiet hours in schedule.timezone, skips DST fall-back duplicates, and computes nextRunAt across DST and monthly crons", async () => {
    const prevTz = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      // 2026-12-21T15:00Z = 15:00 UTC (active) = 23:00 Asia/Shanghai (within 22:00-08:00 quiet hours)
      const probeDate = new Date("2026-12-21T15:00:00.000Z");
      expect(isWithinQuietHours(probeDate, "22:00", "08:00", "Asia/Shanghai")).toBe(true);
      expect(isWithinQuietHours(probeDate, "22:00", "08:00", "UTC")).toBe(false);
      // Invalid timezone falls back to host local (UTC here)
      expect(isWithinQuietHours(probeDate, "22:00", "08:00", "Mars/Olympus")).toBe(false);

      await runtime.createBot(
        {
          id: "dst-tz-bot",
          name: "DST TZ Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
          schedules: [
            {
              id: "shanghai-quiet",
              name: "Shanghai Quiet",
              kind: "cron",
              intervalMinutes: 60,
              cronExpr: "0 23 * * *",
              timezone: "Asia/Shanghai",
              quietHoursStart: "22:00",
              quietHoursEnd: "08:00",
              prompt: "Should be skipped in Shanghai quiet hours",
              enabled: true,
            },
            {
              id: "ny-dst-overlap",
              name: "NY DST Overlap",
              kind: "cron",
              intervalMinutes: 60,
              cronExpr: "30 1 * * 0",
              timezone: "America/New_York",
              prompt: "Run once at 01:30 local wall clock",
              enabled: true,
            },
          ],
        },
        mockPaseo,
      );

      // Quiet hours evaluated in Asia/Shanghai (23:00 -> skipped even though UTC is 15:00)
      const quietRuns = await scheduler.tick(mockPaseo, Date.parse("2026-12-21T15:00:00.000Z"));
      expect(
        quietRuns.some(
          (r) => r.triggerId === "shanghai-quiet" && r.status === "skipped_quiet_hours",
        ),
      ).toBe(true);

      // DST fall-back overlapping hour on 2026-11-01 in America/New_York:
      // 05:30Z = 01:30 EDT (fires), 06:30Z = 01:30 EST (deduplicated by wall-clock minute key)
      const firstFallBack = await scheduler.tick(mockPaseo, Date.parse("2026-11-01T05:30:00.000Z"));
      expect(
        firstFallBack.some((r) => r.triggerId === "ny-dst-overlap" && r.status === "queued"),
      ).toBe(true);
      const secondFallBack = await scheduler.tick(
        mockPaseo,
        Date.parse("2026-11-01T06:30:00.000Z"),
      );
      expect(secondFallBack.some((r) => r.triggerId === "ny-dst-overlap")).toBe(false);
    } finally {
      if (prevTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = prevTz;
      }
    }

    // DST fall-back week (> 10,080 minutes away due to 25h Sunday)
    expect(
      computeScheduleNextRunAt(
        {
          kind: "cron",
          cronExpr: "30 9 * * 1",
          intervalMinutes: 60,
          timezone: "America/New_York",
        },
        { nowMs: Date.parse("2026-10-26T13:30:00.000Z") },
      ),
    ).toBe("2026-11-02T09:30:00-05:00");

    // DST spring-forward missing hour (02:30 skipped on 2026-03-08 -> next valid 2026-03-09 02:30 EDT)
    expect(
      computeScheduleNextRunAt(
        {
          kind: "cron",
          cronExpr: "30 2 * * *",
          intervalMinutes: 60,
          timezone: "America/New_York",
        },
        { nowMs: Date.parse("2026-03-08T06:00:00.000Z") },
      ),
    ).toBe("2026-03-09T02:30:00-04:00");

    // Monthly cron across ~30 days
    expect(
      computeScheduleNextRunAt(
        {
          kind: "cron",
          cronExpr: "0 9 1 * *",
          intervalMinutes: 60,
          timezone: "Asia/Shanghai",
        },
        { nowMs: Date.parse("2026-10-02T00:00:00.000Z") },
      ),
    ).toBe("2026-11-01T09:00:00+08:00");

    // Impossible cron terminates cleanly with null via field-skipping
    const t0 = performance.now();
    expect(
      computeScheduleNextRunAt(
        {
          kind: "cron",
          cronExpr: "0 0 31 2 *",
          intervalMinutes: 60,
          timezone: "Asia/Shanghai",
        },
        { nowMs: Date.parse("2026-01-01T00:00:00.000Z") },
      ),
    ).toBeNull();
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it("automatically upgrades legacy periodic-learning prompts on tick() and triggerManualRun() while preserving custom prompts", async () => {
    const legacyV1Prompt = [
      "Run a focused periodic learning cycle for bot 'Ops' (ops).",
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions.",
      "5. Submit with bot_propose_evolution instead of editing SOUL.md directly.",
    ].join("\n");
    const legacyV2Prompt = [
      "Run a focused periodic learning cycle for bot 'Conductor' (conductor).",
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions.",
      "5. If you discover a repeatable SOP worth turning into a skill OR a rule improvement for AGENTS.md / SOUL.md / knowledge/ (and it does not conflict with memory/anti-preferences.md), submit it with bot_propose_evolution for user approval instead of editing protected files directly.",
    ].join("\n");
    const customPrompt = "Custom review prompt: list open Gitea PRs only.";

    const createdA = await runtime.createBot(
      {
        name: "Bot A",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            name: "Learning V2",
            kind: "cron",
            intervalMinutes: 1440,
            cronExpr: "30 22 * * 1-5",
            threadMode: "primary",
            enabled: true,
            prompt: legacyV2Prompt,
          },
        ],
      },
      mockPaseo,
    );
    const createdB = await runtime.createBot(
      {
        name: "Bot B",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            name: "Learning V1",
            kind: "interval",
            intervalMinutes: 5,
            threadMode: "primary",
            enabled: true,
            prompt: legacyV1Prompt,
          },
        ],
      },
      mockPaseo,
    );
    const createdC = await runtime.createBot(
      {
        name: "Bot C",
        templateId: "messenger",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            name: "Custom",
            kind: "interval",
            intervalMinutes: 60,
            threadMode: "primary",
            enabled: true,
            prompt: customPrompt,
          },
        ],
      },
      mockPaseo,
    );

    const botAId = createdA.summary.bot.id;
    const botBId = createdB.summary.bot.id;
    const botCId = createdC.summary.bot.id;

    // triggerManualRun upgrades Bot A's v2 prompt
    await scheduler.triggerManualRun(
      { botId: botAId, scheduleId: BOT_PERIODIC_LEARNING_SCHEDULE_ID, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(botStore.getBot(botAId)?.schedules[0]?.prompt).toContain(
      `periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`,
    );
    expect(botStore.getBot(botAId)?.schedules[0]?.cronExpr).toBe("30 22 * * 1-5");
    expect(sentPrompts[0]).toContain(`periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`);

    // tick() upgrades Bot B's v1 interval prompt
    await scheduler.tick(mockPaseo, Date.now());
    expect(botStore.getBot(botBId)?.schedules[0]?.prompt).toContain(
      `periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`,
    );
    expect(sentPrompts.some((p) => p.includes("Learning V1") && p.includes("(v3)"))).toBe(true);

    // Custom prompt on Bot C stays untouched
    await scheduler.triggerManualRun(
      { botId: botCId, scheduleId: BOT_PERIODIC_LEARNING_SCHEDULE_ID, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(botStore.getBot(botCId)?.schedules[0]?.prompt).toBe(customPrompt);
    expect(sentPrompts[sentPrompts.length - 1]).toContain(customPrompt);
  });

  it("falls back to primary with explicit FALLBACK prefix, delivery metadata, and owner warning on dedicated schedule failure", async () => {
    let agentSeq = 0;
    const sentByAgent = new Map<string, string[]>();
    let failPrimarySend = false;
    const fallbackPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          agentSeq += 1;
          return { id: `ag_fb_${agentSeq}` };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            if (failPrimarySend) {
              throw new Error("Primary send failed");
            }
            const list = sentByAgent.get(agentId) ?? [];
            list.push(text);
            sentByAgent.set(agentId, list);
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        id: "sched-fb-bot",
        name: "Sched Fallback Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "patrol",
            name: "Morning Patrol",
            kind: "cron",
            intervalMinutes: 1440,
            cronExpr: "0 9 * * *",
            prompt: "Run daily check",
            threadMode: "dedicated",
            enabled: true,
          },
          {
            id: "primary-sync",
            name: "Primary Sync",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Sync in primary",
            threadMode: "primary",
            enabled: true,
          },
        ],
      },
      fallbackPaseo,
    );
    const primaryThreadId = created.summary.threads[0]!.threadId;
    const primaryAgentId = created.summary.bot.primaryAgentId!;

    // Verify helper preserves [Manual Run] prefix placement
    expect(applyScheduleFallbackPrefix("[Manual Run] Check", "reason")).toBe(
      "[Manual Run] [FALLBACK · 专属线程创建失败，本次回落主线程: reason] Check",
    );

    const notifySpy = vi.spyOn(botNotifier, "notifyTeammates");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 1. Manual trigger fallback
      const dedicatedErrSpy = vi
        .spyOn(runtime, "ensureDedicatedScheduleThread")
        .mockRejectedValueOnce(new Error("Provider quota exceeded"));
      const t0 = new Date(2026, 11, 20, 8, 30, 0, 0).getTime();
      const manualRes = await scheduler.triggerManualRun(
        { botId: "sched-fb-bot", actorMemberId: "jerry", scheduleId: "patrol" },
        fallbackPaseo,
        t0,
      );
      expect(manualRes.ok).toBe(true);
      expect(manualRes.run.status).toBe("queued");
      expect(manualRes.run.delivery).toBe("primary_fallback");
      expect(manualRes.run.fallbackReason).toBe("Provider quota exceeded");
      expect(sentByAgent.get(primaryAgentId)).toEqual([
        "[Scheduled: Morning Patrol] [FALLBACK · 专属线程创建失败，本次回落主线程: Provider quota exceeded] Run daily check",
      ]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Morning Patrol"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Provider quota exceeded"));
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          severity: "warning",
          targetMemberIds: ["jerry"],
          title: expect.stringContaining("Morning Patrol"),
          body: expect.stringMatching(/Provider quota exceeded.*已回落主线程执行/),
        }),
      );

      const runsAfterManual = memoryStore.listTriggerRuns("sched-fb-bot", 10);
      expect(runsAfterManual[0]?.delivery).toBe("primary_fallback");
      expect(runsAfterManual[0]?.fallbackReason).toBe("Provider quota exceeded");
      const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(t0 + 60_000);
      try {
        const inboxAfterManual = await runtime.getBotInbox(
          { actorMemberId: "jerry", sinceHours: 24 },
          fallbackPaseo,
        );
        const manualActivity = inboxAfterManual.activities.find(
          (a) => a.triggerRunId === manualRes.run.runId,
        );
        expect(manualActivity?.delivery).toBe("primary_fallback");
        expect(manualActivity?.fallbackReason).toBe("Provider quota exceeded");
        expect(manualActivity?.threadId).toBe(primaryThreadId);
      } finally {
        dateNowSpy.mockRestore();
      }

      // 2. Scheduled tick fallback (patrol fails dedicated, primary-sync uses primary normally)
      notifySpy.mockClear();
      warnSpy.mockClear();
      dedicatedErrSpy.mockRejectedValueOnce(new Error("Agent spawn timed out"));
      const t0900 = new Date(2026, 11, 20, 9, 0, 5, 0).getTime();
      const tickRuns = await scheduler.tick(fallbackPaseo, t0900);
      const patrolTickRun = tickRuns.find((r) => r.triggerId === "patrol")!;
      const primaryTickRun = tickRuns.find((r) => r.triggerId === "primary-sync")!;
      expect(patrolTickRun.status).toBe("queued");
      expect(patrolTickRun.delivery).toBe("primary_fallback");
      expect(patrolTickRun.fallbackReason).toBe("Agent spawn timed out");
      expect(sentByAgent.get(primaryAgentId)).toContain(
        "[Scheduled: Morning Patrol] [FALLBACK · 专属线程创建失败，本次回落主线程: Agent spawn timed out] Run daily check",
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Morning Patrol"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Agent spawn timed out"));
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          severity: "warning",
          targetMemberIds: ["jerry"],
          title: expect.stringContaining("Morning Patrol"),
          body: expect.stringMatching(/Agent spawn timed out.*已回落主线程执行/),
        }),
      );
      // Normal threadMode="primary" keeps delivery undefined, no prefix, no alert
      expect(primaryTickRun.status).toBe("queued");
      expect(primaryTickRun.delivery).toBeUndefined();
      expect(primaryTickRun.fallbackReason).toBeUndefined();
      expect(sentByAgent.get(primaryAgentId)).toContain(
        "[Scheduled: Primary Sync] Sync in primary",
      );

      // 3. Normal dedicated path (both tick and manual trigger)
      dedicatedErrSpy.mockRestore();
      notifySpy.mockClear();
      warnSpy.mockClear();
      const tNextDay0900 = new Date(2026, 11, 21, 9, 0, 5, 0).getTime();
      const normalTickRuns = await scheduler.tick(fallbackPaseo, tNextDay0900);
      const normalPatrolTick = normalTickRuns.find((r) => r.triggerId === "patrol")!;
      expect(normalPatrolTick.status).toBe("queued");
      expect(normalPatrolTick.delivery).toBe("dedicated");
      expect(normalPatrolTick.fallbackReason).toBeUndefined();

      const patrolThread = memoryStore
        .listThreads("sched-fb-bot")
        .find((t) => t.title === "Auto · Morning Patrol")!;
      expect(patrolThread).toBeDefined();
      expect(sentByAgent.get(patrolThread.agentId)).toEqual([
        "[Scheduled: Morning Patrol] Run daily check",
      ]);

      const normalManual = await scheduler.triggerManualRun(
        { botId: "sched-fb-bot", actorMemberId: "jerry", scheduleId: "patrol" },
        fallbackPaseo,
        tNextDay0900 + 60_000,
      );
      expect(normalManual.ok).toBe(true);
      expect(normalManual.run.delivery).toBe("dedicated");
      expect(normalManual.run.fallbackReason).toBeUndefined();
      expect(sentByAgent.get(patrolThread.agentId)).toEqual([
        "[Scheduled: Morning Patrol] Run daily check",
        "[Scheduled: Morning Patrol] Run daily check",
      ]);
      expect(notifySpy).not.toHaveBeenCalled();

      // Verify getBotInbox routes fallback schedule activity to primary thread even after dedicated thread exists
      const inboxNowSpy = vi.spyOn(Date, "now").mockReturnValue(tNextDay0900 + 120_000);
      try {
        const inboxAfterNormal = await runtime.getBotInbox(
          { actorMemberId: "jerry", sinceHours: 48 },
          fallbackPaseo,
        );
        const fallbackSchedAct = inboxAfterNormal.activities.find(
          (a) => a.triggerRunId === patrolTickRun.runId,
        );
        expect(fallbackSchedAct?.delivery).toBe("primary_fallback");
        expect(fallbackSchedAct?.fallbackReason).toBe("Agent spawn timed out");
        expect(fallbackSchedAct?.threadId).toBe(primaryThreadId);

        const dedicatedSchedAct = inboxAfterNormal.activities.find(
          (a) => a.triggerRunId === normalPatrolTick.runId,
        );
        expect(dedicatedSchedAct?.delivery).toBe("dedicated");
        expect(dedicatedSchedAct?.threadId).toBe(patrolThread.threadId);
      } finally {
        inboxNowSpy.mockRestore();
      }

      // 4. Double failure on tick (dedicated fails + primary send fails) -> status="failed", zero notifications
      notifySpy.mockClear();
      failPrimarySend = true;
      const doubleFailSpy = vi
        .spyOn(runtime, "ensureDedicatedScheduleThread")
        .mockRejectedValueOnce(new Error("Dedicated down"));
      const tDay3 = new Date(2026, 11, 22, 9, 0, 5, 0).getTime();
      const failTickRuns = await scheduler.tick(fallbackPaseo, tDay3);
      const failPatrol = failTickRuns.find((r) => r.triggerId === "patrol")!;
      expect(failPatrol.status).toBe("failed");
      expect(notifySpy).not.toHaveBeenCalled();
      doubleFailSpy.mockRestore();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("sanitizes paths, stack traces, and code-point bounds in formatScheduleFallbackReason", () => {
    const unixErr = new Error(
      "EACCES: permission denied, mkdir '/Users/alice/.paseo/plugin-data/team-collab'",
    );
    const unixOut = formatScheduleFallbackReason(unixErr);
    expect(unixOut).toContain("<path>");
    expect(unixOut).not.toContain("/Users/alice");

    const winErr = new Error("ENOENT: open 'C:\\Users\\bob\\secrets\\cfg.json'");
    const winOut = formatScheduleFallbackReason(winErr);
    expect(winOut).toContain("<path>");
    expect(winOut).not.toContain("C:\\Users\\bob");

    const fileUrlOut = formatScheduleFallbackReason(
      new Error("Failed at file:///Users/alice/app.ts"),
    );
    expect(fileUrlOut).toContain("<path>");
    expect(fileUrlOut).not.toContain("/Users/alice");

    const homePathOut = formatScheduleFallbackReason(
      new Error("SQLite locked ~/.paseo/bots/bots.sqlite"),
    );
    expect(homePathOut).toBe("SQLite locked <path>");

    const uncPathOut = formatScheduleFallbackReason(
      new Error("Cannot access \\\\fileserver.corp\\share\\secrets\\bot.db"),
    );
    expect(uncPathOut).toBe("Cannot access <path>");

    const credsOut = formatScheduleFallbackReason(
      new Error("Auth failed Bearer secretToken123456 with sk-proj-abcdef1234567890"),
    );
    expect(credsOut).toBe("Auth failed Bearer [REDACTED] with [REDACTED_KEY]");

    const urlOut = formatScheduleFallbackReason(
      new Error("Upstream https://user:pass@api.example.com/v1/agents 503"),
    );
    expect(urlOut).toContain("https://[REDACTED]@api.example.com/v1/agents");
    expect(urlOut).not.toContain("user:pass");
    expect(urlOut).not.toContain("<path>");

    const multilineStack = formatScheduleFallbackReason(
      new Error(
        "\n  Spawn failed  \n    at ensureIsolatedNamedThread (/Users/alice/app.ts:10:2)\n    at async tick (/Users/alice/scheduler.ts:500:5)",
      ),
    );
    expect(multilineStack).toBe("Spawn failed");
    expect(multilineStack).not.toMatch(/[\r\n]/);
    expect(multilineStack).not.toContain("at ");

    const inlineStack = formatScheduleFallbackReason(
      new Error("Spawn failed at ensureIsolatedNamedThread (/Users/alice/app.ts:10:2)"),
    );
    expect(inlineStack).toBe("Spawn failed");
    expect(inlineStack).not.toContain("/Users/alice");

    const inlineAsyncStack = formatScheduleFallbackReason(
      new Error("Spawn failed at async tick (/Users/alice/scheduler.ts:500:5)"),
    );
    expect(inlineAsyncStack).toBe("Spawn failed");

    const inlineNewStack = formatScheduleFallbackReason(
      new Error("Spawn failed at new BotRuntime (/Users/alice/runtime.ts:42:9)"),
    );
    expect(inlineNewStack).toBe("Spawn failed");

    const emojiOut = formatScheduleFallbackReason(new Error("🚀".repeat(250)));
    expect(Array.from(emojiOut).length).toBeLessThanOrEqual(200);
    expect(emojiOut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(emojiOut).not.toMatch(/[\r\n]/);

    const cjkOut = formatScheduleFallbackReason(new Error("错误".repeat(120)));
    expect(Array.from(cjkOut).length).toBeLessThanOrEqual(200);
    expect(cjkOut).not.toMatch(/[\r\n]/);
  });

  it("catches silent primary fallback when createManagedThreadAgent returns no id, ignores requestedThreadId on fallback, and isolates notify failures", async () => {
    let agentSeq = 0;
    let createReturnsEmptyId = false;
    const sentByAgent = new Map<string, string[]>();
    const mockHost = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          if (createReturnsEmptyId) {
            return {};
          }
          agentSeq += 1;
          return { id: `ag_silent_${agentSeq}` };
        },
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            const list = sentByAgent.get(agentId) ?? [];
            list.push(text);
            sentByAgent.set(agentId, list);
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        id: "silent-fb-bot",
        name: "Silent Fallback Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "patrol",
            name: "Silent Patrol",
            kind: "cron",
            intervalMinutes: 1440,
            cronExpr: "0 9 * * *",
            prompt: "Run patrol",
            threadMode: "dedicated",
            enabled: true,
          },
        ],
      },
      mockHost,
    );
    const primaryThreadId = created.summary.threads[0]!.threadId;
    const primaryAgentId = created.summary.bot.primaryAgentId!;
    const secondary = await runtime.createThread(
      { botId: "silent-fb-bot", actorMemberId: "jerry", title: "Secondary Topic" },
      mockHost,
    );

    const notifySpy = vi.spyOn(botNotifier, "notifyTeammates");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // M2: Real ensureDedicatedScheduleThread -> ensureIsolatedNamedThread -> ensureThreadAgent returns primary thread silently
    createReturnsEmptyId = true;
    const t0 = new Date(2026, 11, 20, 8, 30, 0, 0).getTime();
    const manualSilent = await scheduler.triggerManualRun(
      { botId: "silent-fb-bot", actorMemberId: "jerry", scheduleId: "patrol" },
      mockHost,
      t0,
    );
    expect(manualSilent.ok).toBe(true);
    expect(manualSilent.run.status).toBe("queued");
    expect(manualSilent.run.delivery).toBe("primary_fallback");
    expect(DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON).toBe("宿主不支持创建专属线程");
    expect(manualSilent.run.fallbackReason).toBe(DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON);
    expect(sentByAgent.get(primaryAgentId)).toEqual([
      `[Scheduled: Silent Patrol] [FALLBACK · 专属线程创建失败，本次回落主线程: ${DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON}] Run patrol`,
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Silent Patrol"));
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "warning",
        targetMemberIds: ["jerry"],
        body: "专属线程创建失败（宿主不支持创建专属线程），已回落主线程执行。",
      }),
    );

    // M2 on scheduled tick path
    notifySpy.mockClear();
    warnSpy.mockClear();
    const t0900 = new Date(2026, 11, 20, 9, 0, 5, 0).getTime();
    const tickSilentRuns = await scheduler.tick(mockHost, t0900);
    const tickSilent = tickSilentRuns.find((r) => r.triggerId === "patrol")!;
    expect(tickSilent.status).toBe("queued");
    expect(tickSilent.delivery).toBe("primary_fallback");
    expect(tickSilent.fallbackReason).toBe(DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON);
    expect(sentByAgent.get(primaryAgentId)?.[1]).toBe(
      `[Scheduled: Silent Patrol] [FALLBACK · 专属线程创建失败，本次回落主线程: ${DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON}] Run patrol`,
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Silent Patrol"));
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // L4: Fallback catch branch ignores requestedThreadId and always delivers to primary thread
    vi.spyOn(runtime, "ensureDedicatedScheduleThread").mockRejectedValueOnce(
      new Error("Dedicated unavailable"),
    );
    const l4Res = await runtime.sendAutomatedMessage(
      "silent-fb-bot",
      "[Scheduled: Silent Patrol] Run patrol",
      mockHost,
      {
        schedule: botStore.getBot("silent-fb-bot")!.schedules[0]!,
        threadId: secondary.thread.threadId,
      },
    );
    expect(l4Res.delivery).toBe("primary_fallback");
    expect(l4Res.threadId).toBe(primaryThreadId);
    expect(l4Res.agentId).toBe(primaryAgentId);
    expect(sentByAgent.get(secondary.thread.agentId)).toBeUndefined();

    // L5: notifyTeammates rejecting during fallback tick does not break tick()
    warnSpy.mockClear();
    notifySpy.mockRejectedValueOnce(new Error("Notify channel down"));
    const tNextDay = new Date(2026, 11, 21, 9, 0, 5, 0).getTime();
    const notifyFailRuns = await scheduler.tick(mockHost, tNextDay);
    const notifyFailRun = notifyFailRuns.find((r) => r.triggerId === "patrol")!;
    expect(notifyFailRun.status).toBe("queued");
    expect(notifyFailRun.delivery).toBe("primary_fallback");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to notify owner for schedule fallback"),
      expect.any(Error),
    );
  });
});
