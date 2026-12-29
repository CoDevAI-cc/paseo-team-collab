// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotNotifier } from "../server/bot-notifier.js";
import {
  applyScheduleFallbackPrefix,
  BotRuntime,
  DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON,
  formatScheduleFallbackReason,
  parseLeadingTriggerPromptTag,
} from "../server/bot-runtime.js";
import {
  BotScheduler,
  matchesSimpleCronParts,
  resolveEventCooldownEntityKey,
} from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { assertValidScheduleNotifyMemberIds, createBotBuiltinTools } from "../server/bot-tools.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  BOT_LEARNING_PROMPT_VERSION,
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  BotEventSubscriptionSchema,
  computeDailyEventThreadId,
  computeDedicatedEventThreadId,
  computeScheduleNextRunAt,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  isWithinQuietHours,
  matchesSimpleCron,
  resolveBotThreadKind,
  TEAM_BOT_WORKBENCH_SCREEN_ID,
  TEAM_COLLAB_BOT_ID_META_KEY,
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
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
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

  it("deduplicates eventCooldownSec per event entity (PR URL normalization, workspace/agent/null fallback, >200 char compaction) without splitting triggerId", async () => {
    const sentPrompts: string[] = [];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: "ag_cd_entity" }),
        ref: () => ({
          send: async (text: string) => {
            sentPrompts.push(text);
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const botId = "entity-cooldown-bot";
    await runtime.createBot(
      {
        id: botId,
        name: "Entity Cooldown Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        guardrails: {
          dailyBudgetUsd: 0,
          maxAutoRunsPerHour: 20,
          eventCooldownSec: 120,
          writePolicy: "auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
        eventSubscriptions: [
          {
            id: "pr-watch",
            eventKind: "turn.pr_created",
            promptTemplate: "Review {summary}",
            enabled: true,
          },
          {
            id: "fail-watch",
            eventKind: "turn.failed",
            promptTemplate: "Investigate {summary}",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );

    const t0 = Date.parse("2026-12-21T12:00:00.000Z");

    // 1. Distinct PR URLs within 120s (via prUrl and summary-only) both queue
    const pr1 = await scheduler.handlePluginEvent(
      {
        kind: "turn.pr_created",
        hostId: "m4",
        workspaceId: "ws_pr",
        prUrl: "https://git.acme.example/team/repo/pulls/101",
        summary: "Created PR #101",
        isBotOrigin: false,
      },
      mockPaseo,
      t0,
    );
    const pr2 = await scheduler.handlePluginEvent(
      {
        kind: "turn.pr_created",
        hostId: "m4",
        workspaceId: "ws_pr",
        summary: "Opened https://git.acme.example/team/repo/pulls/102).",
        isBotOrigin: false,
      },
      mockPaseo,
      t0 + 5_000,
    );
    expect(pr1[0]?.status).toBe("queued");
    expect(pr2[0]?.status).toBe("queued");

    // 2. Same PR URL variants (uppercase host, trailing slash, ?query/#hash, trailing punct) hit cooldown
    const pr1Variant = await scheduler.handlePluginEvent(
      {
        kind: "turn.pr_created",
        hostId: "m4",
        workspaceId: "ws_pr_other",
        summary: "Dup https://GIT.ACME.EXAMPLE/team/repo/pulls/101/?tab=files#diff;",
        isBotOrigin: false,
      },
      mockPaseo,
      t0 + 30_000,
    );
    expect(pr1Variant[0]?.status).toBe("skipped_cooldown");

    // 3. Same PR URL after 120s queues again
    const pr1After = await scheduler.handlePluginEvent(
      {
        kind: "turn.pr_created",
        hostId: "m4",
        workspaceId: "ws_pr",
        prUrl: "https://git.acme.example/team/repo/pulls/101",
        summary: "Re-opened PR #101",
        isBotOrigin: false,
      },
      mockPaseo,
      t0 + 125_000,
    );
    expect(pr1After[0]?.status).toBe("queued");

    // 4. turn.failed: distinct workspaceIds do not block; same workspaceId (omitting agentId) hits cooldown
    const fWsA1 = await scheduler.handlePluginEvent(
      {
        kind: "turn.failed",
        hostId: "m4",
        workspaceId: "ws_a",
        agentId: "ag_1",
        summary: "Fail A1",
        isBotOrigin: false,
      },
      mockPaseo,
      t0,
    );
    const fWsB1 = await scheduler.handlePluginEvent(
      {
        kind: "turn.failed",
        hostId: "m4",
        workspaceId: "ws_b",
        agentId: "ag_2",
        summary: "Fail B1",
        isBotOrigin: false,
      },
      mockPaseo,
      t0 + 1_000,
    );
    const fWsA2 = await scheduler.handlePluginEvent(
      {
        kind: "turn.failed",
        hostId: "m4",
        workspaceId: "ws_a",
        summary: "Fail A2 without agentId",
        isBotOrigin: false,
      },
      mockPaseo,
      t0 + 2_000,
    );
    expect(fWsA1[0]?.status).toBe("queued");
    expect(fWsB1[0]?.status).toBe("queued");
    expect(fWsA2[0]?.status).toBe("skipped_cooldown");

    // 5. Without workspaceId -> deduplicates by agentId
    const fAg1 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", agentId: "ag_only", summary: "Ag 1" },
      mockPaseo,
      t0,
    );
    const fAg2 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", agentId: "ag_other", summary: "Ag other" },
      mockPaseo,
      t0 + 1_000,
    );
    const fAg1Dup = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", agentId: "ag_only", summary: "Ag 1 dup" },
      mockPaseo,
      t0 + 2_000,
    );
    expect(fAg1[0]?.status).toBe("queued");
    expect(fAg2[0]?.status).toBe("queued");
    expect(fAg1Dup[0]?.status).toBe("skipped_cooldown");

    // 6. No entity fields -> subscription-level cooldown (cooldown_key IS NULL)
    const fNull1 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", summary: "Bare 1" },
      mockPaseo,
      t0,
    );
    const fNull2 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", summary: "Bare 2" },
      mockPaseo,
      t0 + 2_000,
    );
    expect(fNull1[0]?.status).toBe("queued");
    expect(fNull2[0]?.status).toBe("skipped_cooldown");

    // 7. Over 200-char entity key compacts deterministically via :sha256:
    const longId = "x".repeat(250);
    const fLong1 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", entityKey: longId, summary: "Long 1" },
      mockPaseo,
      t0,
    );
    const fLong2 = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", entityKey: longId, summary: "Long 2" },
      mockPaseo,
      t0 + 2_000,
    );
    const fLongDiff = await scheduler.handlePluginEvent(
      { kind: "turn.failed", hostId: "m4", entityKey: `${longId}y`, summary: "Long diff" },
      mockPaseo,
      t0 + 3_000,
    );
    expect(fLong1[0]?.status).toBe("queued");
    expect(fLong2[0]?.status).toBe("skipped_cooldown");
    expect(fLongDiff[0]?.status).toBe("queued");

    // 8. triggerId remains strictly sub.id so Bot Graph nodes never split
    const allRuns = memoryStore.listTriggerRuns(botId, 50);
    expect(allRuns.every((r) => r.triggerId === "pr-watch" || r.triggerId === "fail-watch")).toBe(
      true,
    );

    // 9. Canonical Web & API PR URLs across Gitea, GitHub, and GitLab share identical cooldown keys
    const giteaWebKey = resolveEventCooldownEntityKey({
      kind: "turn.pr_created",
      hostId: "m4",
      prUrl: "https://git.team.local/CoDevAI/app/pulls/62/files",
      summary: "Opened PR #62",
    });
    const giteaApiKey = resolveEventCooldownEntityKey({
      kind: "turn.pr_created",
      hostId: "m4",
      prUrl: "https://git.team.local/api/v1/repos/CoDevAI/app/pulls/62",
      summary: "API PR #62",
    });
    const giteaEntityKey = resolveEventCooldownEntityKey({
      kind: "turn.pr_created",
      hostId: "m4",
      entityKey: "git.team.local:codevai/app#62",
      summary: "Canonical entityKey",
    });
    expect(giteaWebKey).toBe("pr:git.team.local:codevai/app#62");
    expect(giteaApiKey).toBe(giteaWebKey);
    expect(giteaEntityKey).toBe(giteaWebKey);

    expect(
      resolveEventCooldownEntityKey({
        kind: "turn.pr_created",
        hostId: "m4",
        prUrl: "https://api.github.com/repos/CoDevAI-cc/paseo-team-collab/pulls/63",
        summary: "GH API",
      }),
    ).toBe(
      resolveEventCooldownEntityKey({
        kind: "turn.pr_created",
        hostId: "m4",
        prUrl: "https://github.com/CoDevAI-cc/paseo-team-collab/pull/63",
        summary: "GH Web",
      }),
    );

    expect(
      resolveEventCooldownEntityKey({
        kind: "turn.pr_created",
        hostId: "m4",
        prUrl: "https://gitlab.internal:8443/api/v4/projects/group%2Fsub%2Fapp/merge_requests/22",
        summary: "GL API",
      }),
    ).toBe(
      resolveEventCooldownEntityKey({
        kind: "turn.pr_created",
        hostId: "m4",
        prUrl: "https://gitlab.internal:8443/group/sub/app/-/merge_requests/22",
        summary: "GL Web",
      }),
    );

    // Same Gitea PR via Web then API within cooldown hits skipped_cooldown
    const g1 = await scheduler.handlePluginEvent(
      {
        kind: "turn.pr_created",
        hostId: "m4",
        workspaceId: "ws_g1",
        prUrl: "https://git.team.local/CoDevAI/app/pulls/62",
        summary: "Web create",
        isBotOrigin: false,
      },
      mockPaseo,
      t0,
    );
    const g2 = await scheduler.handlePluginEvent(
      {
        kind: "turn.pr_created",
        hostId: "m4",
        workspaceId: "ws_g2",
        prUrl: "https://git.team.local/api/v1/repos/CoDevAI/app/pulls/62",
        summary: "API duplicate",
        isBotOrigin: false,
      },
      mockPaseo,
      t0 + 10_000,
    );
    expect(g1[0]?.status).toBe("queued");
    expect(g2[0]?.status).toBe("skipped_cooldown");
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
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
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

  it("decouples dispatch callbacks from maxAutoRunsPerHour while keeping budget and paused guardrails enforced", async () => {
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    const unavailableReasons: Array<{ dispatchId: string; reason: string }> = [];
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: "ag_cb_primary" }),
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          refresh: async () => ({
            agent: { id: agentId, status: "idle", archivedAt: null },
          }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const botId = "cb-decouple-bot";
    await runtime.createBot(
      {
        id: botId,
        name: "Callback Decouple Bot",
        templateId: "conductor",
        scope: "personal",
        actorMemberId: "jerry",
        guardrails: {
          dailyBudgetUsd: 1.0,
          maxAutoRunsPerHour: 2,
          eventCooldownSec: 0,
          writePolicy: "auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
        eventSubscriptions: [
          {
            id: "normal-fail-watch",
            eventKind: "turn.failed",
            promptTemplate: "Analyze: {summary}",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );
    const primaryThread = memoryStore.listThreads(botId)[0]!;
    runtime.setDispatchWakeupHooks({
      onUnavailable: (dispatch, reason) => {
        unavailableReasons.push({ dispatchId: dispatch.dispatchId, reason });
      },
    });

    try {
      const t0 = Date.parse("2026-12-21T10:00:00.000Z");
      const oneHourAgoIso = new Date(t0 - 3_600_000).toISOString();

      // A. Delivering > maxAutoRunsPerHour consecutive dispatch callbacks (turn-after & closed/archived)
      //    keeps countAutoRunsSince at 0, does not pause bot, delivers every callback, and never calls onUnavailable.
      for (let i = 1; i <= 3; i += 1) {
        const dsp = memoryStore.createBotDispatch({
          sourceBotId: botId,
          sourceThreadId: primaryThread.threadId,
          targetAgentId: `ag_cb_worker_${i}`,
          workspaceId: "ws_cb",
          action: "create",
          notifyOnComplete: true,
          promptPreview: `Task ${i}`,
          createdAt: new Date(t0 + i * 1000).toISOString(),
        });
        if (i < 3) {
          await runtime.handleDispatchedAgentTurnAfter({
            agentId: dsp.targetAgentId,
            workspaceId: "ws_cb",
            outcomeKind: "completed",
            stopKind: "completed",
            asksUser: false,
            resultSummary: `Done ${i}`,
            paseo: mockPaseo,
            nowMs: t0 + i * 1000 + 500,
          });
        } else {
          await runtime.handleDispatchedAgentClosedOrArchived(
            dsp.targetAgentId,
            mockPaseo,
            t0 + i * 1000 + 500,
          );
        }
      }

      expect(memoryStore.countAutoRunsSince(botId, oneHourAgoIso)).toBe(0);
      expect(botStore.getBot(botId)?.guardrails.pausedByGuardrail).toBe(false);
      expect(sentMessages).toHaveLength(3);
      expect(unavailableReasons).toEqual([]);
      expect(
        memoryStore
          .listTriggerRuns(botId, 20)
          .filter((r) => r.triggerId?.startsWith("dispatch:") && r.status === "completed"),
      ).toHaveLength(3);

      // B. When regular events have already consumed maxAutoRunsPerHour (= 2) without pausing,
      //    dispatch callbacks still deliver without tripping pausedByGuardrail.
      const ev1 = await scheduler.handlePluginEvent(
        { kind: "turn.failed", hostId: "m4", summary: "Err 1" },
        mockPaseo,
        t0 + 10_000,
      );
      const ev2 = await scheduler.handlePluginEvent(
        { kind: "turn.failed", hostId: "m4", summary: "Err 2" },
        mockPaseo,
        t0 + 11_000,
      );
      expect(ev1[0]?.status).toBe("queued");
      expect(ev2[0]?.status).toBe("queued");
      expect(memoryStore.countAutoRunsSince(botId, oneHourAgoIso)).toBe(2);
      expect(botStore.getBot(botId)?.guardrails.pausedByGuardrail).toBe(false);

      const dspAtCap = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: primaryThread.threadId,
        targetAgentId: "ag_cb_worker_at_cap",
        workspaceId: "ws_cb",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Task at cap",
        createdAt: new Date(t0 + 12_000).toISOString(),
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: dspAtCap.targetAgentId,
        workspaceId: "ws_cb",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Completed at cap",
        paseo: mockPaseo,
        nowMs: t0 + 12_500,
      });
      expect(memoryStore.countAutoRunsSince(botId, oneHourAgoIso)).toBe(2);
      expect(botStore.getBot(botId)?.guardrails.pausedByGuardrail).toBe(false);
      expect(
        sentMessages.some(
          (m) => m.agentId === primaryThread.agentId && m.text.includes(dspAtCap.dispatchId),
        ),
      ).toBe(true);
      expect(unavailableReasons).toEqual([]);

      // C. Exceeding dailyBudgetUsd still blocks dispatch callback with blocked_budget + onUnavailable
      usageLedger.recordTurnEnd({
        agentId: primaryThread.agentId,
        turnId: "turn_cb_budget_over",
        finishedAt: new Date(t0 + 15_000),
        owner: {
          kind: "member",
          id: "jerry",
          name: "Jerry",
          email: "jerry@acme.example",
          assignedAt: new Date(t0).toISOString(),
        },
        workspaceId: `bot:${botId}`,
        provider: "claude",
        model: "claude-opus-4-5",
        currentUsage: { totalCostUsd: 1.5, inputTokens: 1000, outputTokens: 500 },
        outcome: "completed",
      });
      const dspBudget = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: primaryThread.threadId,
        targetAgentId: "ag_cb_worker_budget",
        workspaceId: "ws_cb",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Task over budget",
        createdAt: new Date(t0 + 16_000).toISOString(),
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: dspBudget.targetAgentId,
        workspaceId: "ws_cb",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Should be blocked by budget",
        paseo: mockPaseo,
        nowMs: t0 + 16_500,
      });
      expect(botStore.getBot(botId)?.guardrails.pausedByGuardrail).toBe(true);
      expect(
        memoryStore
          .listTriggerRuns(botId, 20)
          .some(
            (r) =>
              r.triggerId === `dispatch:${dspBudget.dispatchId}` && r.status === "blocked_budget",
          ),
      ).toBe(true);
      expect(unavailableReasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dispatchId: dspBudget.dispatchId,
            reason: expect.stringMatching(/budget/i),
          }),
        ]),
      );

      // D. Already pausedByGuardrail still blocks dispatch callback (closed/archived path) with blocked_paused + onUnavailable
      const dspPaused = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: primaryThread.threadId,
        targetAgentId: "ag_cb_worker_paused",
        workspaceId: "ws_cb",
        action: "create",
        notifyOnComplete: true,
        promptPreview: "Task while paused",
        createdAt: new Date(t0 + 17_000).toISOString(),
      });
      await runtime.handleDispatchedAgentClosedOrArchived(
        dspPaused.targetAgentId,
        mockPaseo,
        t0 + 17_500,
      );
      expect(
        memoryStore
          .listTriggerRuns(botId, 20)
          .some(
            (r) =>
              r.triggerId === `dispatch:${dspPaused.dispatchId}` && r.status === "blocked_paused",
          ),
      ).toBe(true);
      expect(unavailableReasons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dispatchId: dspPaused.dispatchId,
            reason: expect.stringMatching(/paused/i),
          }),
        ]),
      );
    } finally {
      runtime.setDispatchWakeupHooks(null);
    }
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
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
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
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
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
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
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
            taskReconcileGraceMinutes: 10,
            unattendedChildModeGuard: "coerce",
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
    const legacyV3Prompt = [
      "Run a focused periodic learning cycle (v3) for bot 'Legacy V3' (legacy-v3).",
      "1. Call bot_recent_work_digest(days=7) to review recent user-agent sessions.",
      "5. If a durable structural improvement emerges (and does not conflict with memory/anti-preferences.md), route it to the single right layer via bot_propose_evolution with the COMPLETE updated Markdown (never edit protected files directly):",
      "   - target='agents' (AGENTS.md): boot routines.",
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
    const createdV3 = await runtime.createBot(
      {
        name: "Bot V3",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
            name: "Learning V3",
            kind: "cron",
            intervalMinutes: 1440,
            cronExpr: "0 23 * * 1-5",
            threadMode: "dedicated",
            enabled: true,
            prompt: legacyV3Prompt,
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
    const botV3Id = createdV3.summary.bot.id;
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

    // triggerManualRun upgrades Bot V3's v3 prompt to v4
    await scheduler.triggerManualRun(
      { botId: botV3Id, scheduleId: BOT_PERIODIC_LEARNING_SCHEDULE_ID, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(botStore.getBot(botV3Id)?.schedules[0]?.prompt).toContain(
      `periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`,
    );
    expect(
      sentPrompts.some(
        (p) => p.includes("Learning V3") && p.includes(`(v${BOT_LEARNING_PROMPT_VERSION})`),
      ),
    ).toBe(true);

    // tick() upgrades Bot B's v1 interval prompt
    await scheduler.tick(mockPaseo, Date.now());
    expect(botStore.getBot(botBId)?.schedules[0]?.prompt).toContain(
      `periodic learning cycle (v${BOT_LEARNING_PROMPT_VERSION})`,
    );
    expect(
      sentPrompts.some(
        (p) => p.includes("Learning V1") && p.includes(`(v${BOT_LEARNING_PROMPT_VERSION})`),
      ),
    ).toBe(true);

    // Custom prompt on Bot C stays untouched
    await scheduler.triggerManualRun(
      { botId: botCId, scheduleId: BOT_PERIODIC_LEARNING_SCHEDULE_ID, actorMemberId: "jerry" },
      mockPaseo,
    );
    expect(botStore.getBot(botCId)?.schedules[0]?.prompt).toBe(customPrompt);
    expect(sentPrompts[sentPrompts.length - 1]).toContain(customPrompt);
  });

  it("reconciles pending_confirm tasks once after 10m grace with restart-safe dedup and strict guards", async () => {
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      getPaseo: () => null,
    });

    const liveAgents = new Map<string, Record<string, unknown>>();
    const reconcilePaseo = {
      providers: mockPaseo.providers,
      agents: {
        create: async () => ({ id: "ag_bot_reconcile" }),
        list: async () => ({
          entries: Array.from(liveAgents.values()),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          current: () => liveAgents.get(id) ?? null,
          send: async (text: string) => {
            sentPrompts.push(`${id}:${text}`);
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const reconcileScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });

    const createdBot = await runtime.createBot(
      {
        id: "rec-bot",
        name: "Reconcile Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        guardrails: {
          dailyBudgetUsd: 10,
          maxAutoRunsPerHour: 20,
          eventCooldownSec: 0,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      },
      reconcilePaseo,
    );
    const botId = createdBot.summary.bot.id;
    const primaryThread = memoryStore.listThreads(botId)[0]!;
    const secondaryThread = {
      threadId: "thr_rec_secondary",
      agentId: "ag_rec_secondary",
    };
    memoryStore.upsertThread({
      threadId: secondaryThread.threadId,
      botId,
      agentId: secondaryThread.agentId,
      title: "Secondary",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: "2026-12-14T09:00:00.000Z",
      lastActivityAt: "2026-12-14T09:00:00.000Z",
    });

    const tBase = Date.parse("2026-12-14T10:00:00.000Z");
    const tTerminalIso = new Date(tBase).toISOString();
    const tAfter11m = tBase + 11 * 60_000;
    const tBefore10m = tBase + 9 * 60_000;

    liveAgents.set(primaryThread.agentId, {
      id: primaryThread.agentId,
      status: "idle",
      updatedAt: tTerminalIso,
      pendingPermissions: [],
      waitingOn: 0,
      localWaitingOn: 0,
      backgroundWork: { count: 0 },
    });
    liveAgents.set(secondaryThread.agentId, {
      id: secondaryThread.agentId,
      status: "idle",
      updatedAt: tTerminalIso,
      pendingPermissions: [],
      waitingOn: 0,
      localWaitingOn: 0,
      backgroundWork: { count: 0 },
    });

    // Helper: create in_progress task linked to a completed execution agent
    const mkTask = (opts: {
      title: string;
      agentId: string;
      sourceThreadId: string | null;
      lastTerminalAt?: string | null;
      liveUpdatedAt?: string | null;
    }) => {
      const task = memoryStore.createTask({
        title: opts.title,
        status: "in_progress",
        ownerBotId: botId,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: opts.sourceThreadId,
      });
      memoryStore.addTaskLink({
        taskId: task.taskId,
        kind: "agent",
        targetId: opts.agentId,
        relation: "executes",
        label: opts.title,
      });
      if (opts.lastTerminalAt) {
        memoryStore.markTaskLinksTerminalAt("agent", opts.agentId, opts.lastTerminalAt);
      }
      liveAgents.set(opts.agentId, {
        id: opts.agentId,
        status: "idle",
        ...(opts.liveUpdatedAt ? { updatedAt: opts.liveUpdatedAt } : {}),
        pendingPermissions: [],
        waitingOn: 0,
        localWaitingOn: 0,
      });
      memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: opts.sourceThreadId,
        targetAgentId: opts.agentId,
        workspaceId: "ws_rec",
        action: "create",
        notifyOnComplete: false,
        promptPreview: "work",
        taskId: task.taskId,
      });
      const latestDispatch = memoryStore
        .listLatestDispatchesByTargetAgentIds([opts.agentId])
        .get(opts.agentId)!;
      if (opts.lastTerminalAt) {
        memoryStore.updateBotDispatchStatus(latestDispatch.dispatchId, {
          status: "completed",
          completedAt: opts.lastTerminalAt,
        });
      }
      return task;
    };

    // 1. Historical link with ONLY link.createdAt (no lastTerminalAt, no dispatch completedAt, no live.updatedAt) is NEVER nudged
    const legacyTask = memoryStore.createTask({
      title: "Legacy Backlog Task",
      status: "in_progress",
      ownerBotId: botId,
      requesterKind: "member",
      requesterId: "jerry",
      sourceThreadId: primaryThread.threadId,
    });
    memoryStore.addTaskLink({
      taskId: legacyTask.taskId,
      kind: "agent",
      targetId: "ag_legacy_only_created_at",
      relation: "executes",
      label: "Legacy Agent",
    });

    // 2. Trusted terminal timestamp > 24h old is NOT nudged
    const staleTask = mkTask({
      title: "Stale 25h Task",
      agentId: "ag_stale_25h",
      sourceThreadId: primaryThread.threadId,
      lastTerminalAt: new Date(tBase - 25 * 60 * 60_000).toISOString(),
    });
    void staleTask;

    // 3. Two eligible tasks on secondaryThread batch into 1 message (up to 5)
    const eligible1 = mkTask({
      title: "Eligible Task 1",
      agentId: "ag_el_1",
      sourceThreadId: secondaryThread.threadId,
      lastTerminalAt: tTerminalIso,
    });
    const eligible2 = mkTask({
      title: "Eligible Task 2",
      agentId: "ag_el_2",
      sourceThreadId: secondaryThread.threadId,
      lastTerminalAt: tTerminalIso,
    });

    // 4. Task targeting an archived sourceThreadId silently skips without falling back to Primary
    memoryStore.upsertThread({
      threadId: "thr_rec_archived",
      botId,
      agentId: "ag_rec_archived",
      title: "Archived Thread",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: "2026-12-14T08:00:00.000Z",
      lastActivityAt: "2026-12-14T08:00:00.000Z",
      archivedAt: "2026-12-14T09:30:00.000Z",
      archivedReason: "user",
    });
    mkTask({
      title: "Archived Source Task",
      agentId: "ag_arch_src",
      sourceThreadId: "thr_rec_archived",
      lastTerminalAt: tTerminalIso,
    });

    // 5. Cross-bot sourceThreadId silently skips
    const otherBotCreated = await runtime.createBot(
      {
        id: "other-rec-bot",
        name: "Other Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      reconcilePaseo,
    );
    const otherThread = memoryStore.listThreads(otherBotCreated.summary.bot.id)[0]!;
    liveAgents.set(otherThread.agentId, {
      id: otherThread.agentId,
      status: "idle",
      updatedAt: tTerminalIso,
      pendingPermissions: [],
      waitingOn: 0,
      localWaitingOn: 0,
    });
    mkTask({
      title: "Cross Bot Source Task",
      agentId: "ag_cross_src",
      sourceThreadId: otherThread.threadId,
      lastTerminalAt: tTerminalIso,
    });

    // Before 10m grace -> no nudge
    expect(await reconcileScheduler.tick(reconcilePaseo, tBefore10m)).toEqual([]);
    expect(sentPrompts).toEqual([]);

    // liveMap === null (list fails) -> silent skip
    const failingListPaseo = {
      ...reconcilePaseo,
      agents: {
        ...reconcilePaseo.agents,
        list: async () => {
          throw new Error("host unreachable");
        },
      },
    } as unknown as PluginHookContext["paseo"];
    expect(await reconcileScheduler.tick(failingListPaseo, tAfter11m)).toEqual([]);
    expect(sentPrompts).toEqual([]);

    // Quiet hours -> silent skip
    const origBot = botStore.getBot(botId)!;
    botStore.upsertBot({
      ...origBot,
      guardrails: {
        ...origBot.guardrails,
        quietHoursStart: "09:00",
        quietHoursEnd: "11:00",
        quietHoursTimezone: "UTC",
      },
    });
    taskService.invalidateLiveAgentCache();
    expect(await reconcileScheduler.tick(reconcilePaseo, tAfter11m)).toEqual([]);
    expect(sentPrompts).toEqual([]);
    botStore.upsertBot(origBot);

    // pausedByGuardrail -> silent skip
    botStore.upsertBot({
      ...origBot,
      guardrails: { ...origBot.guardrails, pausedByGuardrail: true },
    });
    expect(await reconcileScheduler.tick(reconcilePaseo, tAfter11m)).toEqual([]);
    expect(sentPrompts).toEqual([]);
    botStore.upsertBot(origBot);

    // Target thread busy via backgroundWorkCount > 0 -> silent skip
    liveAgents.set(secondaryThread.agentId, {
      ...liveAgents.get(secondaryThread.agentId)!,
      backgroundWork: { count: 1 },
    });
    taskService.invalidateLiveAgentCache();
    expect(await reconcileScheduler.tick(reconcilePaseo, tAfter11m)).toEqual([]);
    expect(sentPrompts).toEqual([]);
    liveAgents.set(secondaryThread.agentId, {
      ...liveAgents.get(secondaryThread.agentId)!,
      backgroundWork: { count: 0 },
    });

    // asks_user on target thread -> silent skip
    memoryStore.recordThreadTurnCompletion(secondaryThread.threadId, {
      stopKind: "asks_user",
      asksUser: true,
      completedAt: tTerminalIso,
    });
    taskService.invalidateLiveAgentCache();
    expect(await reconcileScheduler.tick(reconcilePaseo, tAfter11m)).toEqual([]);
    expect(sentPrompts).toEqual([]);
    memoryStore.clearThreadTurnStop(secondaryThread.threadId, tTerminalIso);

    // Another thread on the same bot being busy (backgroundWorkCount > 0 / running) does NOT block idle secondaryThread
    liveAgents.set(primaryThread.agentId, {
      ...liveAgents.get(primaryThread.agentId)!,
      status: "running",
      backgroundWork: { count: 1 },
    });
    taskService.invalidateLiveAgentCache();
    const firstRuns = await reconcileScheduler.tick(reconcilePaseo, tAfter11m);
    liveAgents.set(primaryThread.agentId, {
      ...liveAgents.get(primaryThread.agentId)!,
      status: "idle",
      backgroundWork: { count: 0 },
    });
    expect(firstRuns).toHaveLength(1);
    expect(firstRuns[0]?.status).toBe("completed");
    expect(firstRuns[0]?.summary).toMatch(/^\[audit:reconciled\] /);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain(`${secondaryThread.agentId}:[Task Reconciliation Reminder]`);
    expect(sentPrompts[0]).toContain(eligible1.taskId);
    expect(sentPrompts[0]).toContain(eligible2.taskId);
    expect(sentPrompts[0]).not.toContain(legacyTask.taskId);
    expect(sentPrompts[0]).not.toContain("Stale 25h Task");
    expect(sentPrompts[0]).not.toContain("Archived Source Task");
    expect(sentPrompts[0]).not.toContain("Cross Bot Source Task");

    // Subsequent tick does NOT re-nudge
    expect(await reconcileScheduler.tick(reconcilePaseo, tAfter11m + 60_000)).toEqual([]);
    expect(sentPrompts).toHaveLength(1);

    // Simulated daemon restart on same SQLite path does NOT re-nudge
    reconcileScheduler.dispose();
    const restartedMemory = new BotMemoryStore(botStore);
    const restartedTaskService = new BotTaskService({
      botStore,
      memoryStore: restartedMemory,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      getPaseo: () => null,
    });
    let restartedScheduler: BotScheduler;
    const restartedRuntime = new BotRuntime({
      botStore,
      memoryStore: restartedMemory,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      usageLedger,
      botNotifier,
      getScheduler: () => restartedScheduler,
    });
    restartedScheduler = new BotScheduler({
      botStore,
      memoryStore: restartedMemory,
      botRuntime: restartedRuntime,
      botTaskService: restartedTaskService,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });
    expect(await restartedScheduler.tick(reconcilePaseo, tAfter11m + 120_000)).toEqual([]);
    expect(sentPrompts).toHaveLength(1);

    // Updating terminal timestamp changes fingerprint and permits exactly 1 new nudge
    const tNewTermIso = new Date(tAfter11m + 180_000).toISOString();
    restartedMemory.markTaskLinksTerminalAt("agent", "ag_el_1", tNewTermIso);
    restartedTaskService.invalidateLiveAgentCache();
    const secondRuns = await restartedScheduler.tick(reconcilePaseo, tAfter11m + 14 * 60_000);
    expect(secondRuns).toHaveLength(1);
    expect(sentPrompts).toHaveLength(2);
    expect(sentPrompts[1]).toContain(eligible1.taskId);
    expect(sentPrompts[1]).not.toContain(eligible2.taskId);

    // Over 24h lookback -> no nudge for a brand new expired task
    const over24hTask = mkTask({
      title: "Over 24h Task",
      agentId: "ag_over_24h",
      sourceThreadId: secondaryThread.threadId,
      lastTerminalAt: new Date(tBase - 25 * 60 * 60_000).toISOString(),
    });
    void over24hTask;
    restartedTaskService.invalidateLiveAgentCache();
    expect(await restartedScheduler.tick(reconcilePaseo, tAfter11m + 15 * 60_000)).toEqual([]);
    expect(sentPrompts).toHaveLength(2);

    // sendAutomatedMessage failure is fail-closed: claims fingerprint, records 1 failed run, no retry storm
    const failTask = mkTask({
      title: "Fail Send Task",
      agentId: "ag_fail_send",
      sourceThreadId: primaryThread.threadId,
      lastTerminalAt: tTerminalIso,
    });
    const sendFailPaseo = {
      ...reconcilePaseo,
      agents: {
        ...reconcilePaseo.agents,
        ref: (id: string) => ({
          current: () => liveAgents.get(id) ?? null,
          send: async () => {
            throw new Error("socket closed");
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    restartedTaskService.invalidateLiveAgentCache();
    const failRuns = await restartedScheduler.tick(sendFailPaseo, tAfter11m);
    expect(failRuns).toHaveLength(1);
    expect(failRuns[0]?.status).toBe("failed");
    expect(failRuns[0]?.taskId).toBe(failTask.taskId);
    expect(await restartedScheduler.tick(sendFailPaseo, tAfter11m + 60_000)).toEqual([]);

    restartedScheduler.dispose();
    restartedMemory.close();
  });

  it("reconciles up to 3 idle threads per bot per tick while skipping busy thread, sends one-shot needs_review reminders, and skips only the woken dedicated schedule thread", async () => {
    const liveAgents = new Map<
      string,
      {
        id: string;
        status: string;
        updatedAt?: string;
        pendingPermissions?: unknown[];
        waitingOn?: number;
        localWaitingOn?: number;
        backgroundWork?: { count: number };
      }
    >();
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    let seq = 0;
    const mockPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          seq += 1;
          const id = `ag_mt_rec_${seq}`;
          liveAgents.set(id, {
            id,
            status: "idle",
            pendingPermissions: [],
            waitingOn: 0,
            localWaitingOn: 0,
            backgroundWork: { count: 0 },
          });
          return { id };
        },
        list: async () => ({
          entries: Array.from(liveAgents.values()).map((a) => ({ agent: a })),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (id: string) => ({
          current: () => liveAgents.get(id) ?? null,
          send: async (text: string) => {
            sentMessages.push({ agentId: id, text });
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
          refresh: async () => ({ agent: liveAgents.get(id) ?? null }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      getPaseo: () => null,
    });
    let mtScheduler: BotScheduler;
    const mtRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      usageLedger,
      botNotifier,
      getScheduler: () => mtScheduler,
    });
    mtScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: mtRuntime,
      botTaskService: taskService,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });

    try {
      const botId = "mt-reconcile-bot";
      await mtRuntime.createBot(
        {
          id: botId,
          name: "Multi-Thread Reconcile Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
          guardrails: {
            dailyBudgetUsd: 0,
            maxAutoRunsPerHour: 20,
            eventCooldownSec: 0,
            writePolicy: "auto",
            allowedProjectKeys: [],
            pausedByGuardrail: false,
            taskReconcileGraceMinutes: 10,
            unattendedChildModeGuard: "coerce",
          },
        },
        mockPaseo,
      );

      const mkThread = (id: string, agentId: string, title: string, isPrimary = false) => {
        memoryStore.upsertThread({
          threadId: id,
          botId,
          agentId,
          title,
          isPrimary,
          kind: "human",
          createdByMemberId: "jerry",
          createdAt: "2026-12-14T09:00:00.000Z",
          lastActivityAt: "2026-12-14T09:00:00.000Z",
        });
        liveAgents.set(agentId, {
          id: agentId,
          status: "idle",
          pendingPermissions: [],
          waitingOn: 0,
          localWaitingOn: 0,
          backgroundWork: { count: 0 },
        });
      };

      const thrA = "thr_mt_a";
      const thrB = "thr_mt_b";
      const thrC = "thr_mt_c";
      const thrD = "thr_mt_d";
      const thrE = "thr_mt_e";
      mkThread(thrA, "ag_mt_a", "Thread A Busy");
      mkThread(thrB, "ag_mt_b", "Thread B Needs Review");
      mkThread(thrC, "ag_mt_c", "Thread C Earliest Pending");
      mkThread(thrD, "ag_mt_d", "Thread D Second Pending");
      mkThread(thrE, "ag_mt_e", "Thread E Deferred Pending");
      liveAgents.get("ag_mt_a")!.status = "running";

      const tBase = Date.parse("2026-12-14T10:00:00.000Z");
      const mkExecTask = (opts: {
        title: string;
        threadId: string;
        agentId: string;
        status: "completed" | "failed";
        terminalIso: string;
      }) => {
        const task = memoryStore.createTask({
          title: opts.title,
          status: "in_progress",
          ownerBotId: botId,
          requesterKind: "member",
          requesterId: "jerry",
          sourceThreadId: opts.threadId,
        });
        memoryStore.addTaskLink({
          taskId: task.taskId,
          kind: "agent",
          targetId: opts.agentId,
          relation: "executes",
          label: opts.title,
        });
        memoryStore.markTaskLinksTerminalAt("agent", opts.agentId, opts.terminalIso);
        liveAgents.set(opts.agentId, {
          id: opts.agentId,
          status: "idle",
          updatedAt: opts.terminalIso,
          pendingPermissions: [],
          waitingOn: 0,
          localWaitingOn: 0,
        });
        const dsp = memoryStore.createBotDispatch({
          sourceBotId: botId,
          sourceThreadId: opts.threadId,
          targetAgentId: opts.agentId,
          workspaceId: "ws_mt",
          action: "create",
          notifyOnComplete: false,
          promptPreview: opts.title,
          taskId: task.taskId,
        });
        memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
          status: opts.status,
          completedAt: opts.terminalIso,
        });
        return task;
      };

      mkExecTask({
        title: "Task on Busy A",
        threadId: thrA,
        agentId: "ag_w_mt_a",
        status: "completed",
        terminalIso: new Date(tBase).toISOString(),
      });
      const taskB = mkExecTask({
        title: "Failed Task on B",
        threadId: thrB,
        agentId: "ag_w_mt_b",
        status: "failed",
        terminalIso: new Date(tBase + 3 * 60_000).toISOString(),
      });
      const taskC = mkExecTask({
        title: "Pending Task on C",
        threadId: thrC,
        agentId: "ag_w_mt_c",
        status: "completed",
        terminalIso: new Date(tBase).toISOString(),
      });
      const taskD = mkExecTask({
        title: "Pending Task on D",
        threadId: thrD,
        agentId: "ag_w_mt_d",
        status: "completed",
        terminalIso: new Date(tBase + 60_000).toISOString(),
      });
      const taskE = mkExecTask({
        title: "Pending Task on E",
        threadId: thrE,
        agentId: "ag_w_mt_e",
        status: "completed",
        terminalIso: new Date(tBase + 2 * 60_000).toISOString(),
      });

      // Inside grace period for B (tBase + 12m is only 9m after B's failure at tBase + 3m):
      // B must NOT be nudged yet; C, D, E are all >10m past terminal so C, D, E get nudged first.
      // Wait: test B's grace period in isolation first before tBase + 15m!
      const tCheckGrace = tBase + 10 * 60_000 + 30_000;
      // C is at 10.5m (eligible), D at 9.5m (grace), E at 8.5m (grace), B at 7.5m (grace)
      const graceCheckRuns = await mtScheduler.tick(mockPaseo, tCheckGrace);
      expect(graceCheckRuns).toHaveLength(1);
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]?.agentId).toBe("ag_mt_c");
      expect(sentMessages[0]?.text).not.toContain("[needs_review: failed/closed]");
      expect(sentMessages[0]?.text).toContain(taskC.taskId);

      // Re-create a fresh eligible task on C so B/C/D/E all compete at tBase + 20m (max 3 threads per tick: B first because needs_review!)
      const taskC2 = mkExecTask({
        title: "Second Pending Task on C",
        threadId: thrC,
        agentId: "ag_w_mt_c2",
        status: "completed",
        terminalIso: new Date(tBase).toISOString(),
      });
      sentMessages.length = 0;

      const tAllEligible = tBase + 20 * 60_000;
      const tick1Runs = await mtScheduler.tick(mockPaseo, tAllEligible);
      expect(tick1Runs).toHaveLength(3);
      expect(sentMessages.map((m) => m.agentId)).toEqual(["ag_mt_b", "ag_mt_c", "ag_mt_d"]);
      expect(sentMessages[0]?.text).toContain("[Task Reconciliation Reminder]");
      expect(sentMessages[0]?.text).toContain("[needs_review: failed/closed]");
      expect(sentMessages[0]?.text).toContain(taskB.taskId);
      expect(sentMessages[0]?.text).toContain("bot_task_update");
      expect(sentMessages[1]?.text).toContain(taskC2.taskId);
      expect(sentMessages[2]?.text).toContain(taskD.taskId);
      expect(
        memoryStore
          .listTaskEvents(taskB.taskId)
          .some((ev) => ev.detailJson?.includes('"driftState":"needs_review"')),
      ).toBe(true);

      // Subsequent tick picks up E (deferred) and does NOT re-nudge B/C/D
      sentMessages.length = 0;
      const tick2Runs = await mtScheduler.tick(mockPaseo, tAllEligible + 60_000);
      expect(tick2Runs).toHaveLength(1);
      expect(sentMessages.map((m) => m.agentId)).toEqual(["ag_mt_e"]);
      expect(sentMessages[0]?.text).toContain(taskE.taskId);

      // Restart with same SQLite file -> B is still suppressed (same fingerprint)
      const restartedMemory = new BotMemoryStore(botStore);
      const restartedTaskService = new BotTaskService({
        botStore,
        memoryStore: restartedMemory,
        getHostId: () => "m4",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
        getPaseo: () => null,
      });
      let restartedScheduler: BotScheduler;
      const restartedRuntime = new BotRuntime({
        botStore,
        memoryStore: restartedMemory,
        secretStore,
        getHostId: () => "m4",
        getRosterMembers: () => [
          {
            id: "jerry",
            name: "Jerry",
            email: "jerry@acme.example",
            teams: ["core"],
            enabled: true,
          },
        ],
        usageLedger,
        botNotifier,
        getScheduler: () => restartedScheduler,
      });
      restartedScheduler = new BotScheduler({
        botStore,
        memoryStore: restartedMemory,
        botRuntime: restartedRuntime,
        botTaskService: restartedTaskService,
        usageLedger,
        botNotifier,
        getHostId: () => "m4",
      });
      try {
        sentMessages.length = 0;
        expect(await restartedScheduler.tick(mockPaseo, tAllEligible + 120_000)).toEqual([]);
        expect(sentMessages).toEqual([]);

        // Changing terminal timestamp on B's failed execution changes fingerprint -> reminds once more
        const tNewFailIso = new Date(tAllEligible + 180_000).toISOString();
        restartedMemory.markTaskLinksTerminalAt("agent", "ag_w_mt_b", tNewFailIso);
        restartedTaskService.invalidateLiveAgentCache();
        const rerunB = await restartedScheduler.tick(mockPaseo, tAllEligible + 14 * 60_000);
        expect(rerunB).toHaveLength(1);
        expect(sentMessages.map((m) => m.agentId)).toEqual(["ag_mt_b"]);
        expect(sentMessages[0]?.text).toContain("[needs_review: failed/closed]");
      } finally {
        restartedScheduler.dispose();
        restartedMemory.close();
      }

      // Same-tick dedicated schedule waking thread X does NOT block idle thread Y, while skipping X itself
      const schedBot = botStore.getBot(botId)!;
      botStore.upsertBot({
        ...schedBot,
        schedules: [
          {
            id: "ded-check",
            name: "Ded Check",
            kind: "interval",
            intervalMinutes: 5,
            prompt: "Run dedicated check",
            threadMode: "dedicated",
            enabled: true,
          },
        ],
      });
      const tSchedTick = tAllEligible + 30 * 60_000;
      const schedTerminalIso = new Date(tSchedTick - 15 * 60_000).toISOString();
      const targetSched = await mtRuntime.resolveScheduleTargetThread(
        botStore.getBot(botId)!,
        botStore.getBot(botId)!.schedules[0]!,
        mockPaseo,
      );
      liveAgents.set(targetSched.thread.agentId, {
        id: targetSched.thread.agentId,
        status: "idle",
        pendingPermissions: [],
        waitingOn: 0,
        localWaitingOn: 0,
        backgroundWork: { count: 0 },
      });
      const taskOnSchedX = mkExecTask({
        title: "Task on Woken Sched X",
        threadId: targetSched.thread.threadId,
        agentId: "ag_w_sched_x",
        status: "completed",
        terminalIso: schedTerminalIso,
      });
      const taskOnIdleY = mkExecTask({
        title: "Task on Idle Y",
        threadId: thrE,
        agentId: "ag_w_idle_y",
        status: "completed",
        terminalIso: schedTerminalIso,
      });
      sentMessages.length = 0;
      const mixedRuns = await mtScheduler.tick(mockPaseo, tSchedTick);
      expect(mixedRuns.some((r) => r.source === "schedule" && r.status === "queued")).toBe(true);
      expect(
        sentMessages.some((m) => m.agentId === "ag_mt_e" && m.text.includes(taskOnIdleY.taskId)),
      ).toBe(true);
      expect(
        sentMessages.some(
          (m) =>
            m.agentId === targetSched.thread.agentId &&
            m.text.includes("[Task Reconciliation Reminder]") &&
            m.text.includes(taskOnSchedX.taskId),
        ),
      ).toBe(false);
    } finally {
      mtScheduler.dispose();
    }
  });

  it("skips reconciliation for bots woken in the same tick and force-refreshes liveMap bypassing 2s cache", async () => {
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      getPaseo: () => null,
    });

    let listCalls = 0;
    const liveAgents = new Map<string, Record<string, unknown>>();
    const testPaseo = {
      providers: mockPaseo.providers,
      agents: {
        create: async () => ({ id: "ag_woken_bot" }),
        list: async () => {
          listCalls += 1;
          return {
            entries: Array.from(liveAgents.values()),
            pageInfo: { hasNextPage: false, endCursor: null },
          };
        },
        ref: (id: string) => ({
          current: () => liveAgents.get(id) ?? null,
          send: async (text: string) => {
            sentPrompts.push(`${id}:${text}`);
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const tickScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });

    const created = await runtime.createBot(
      {
        id: "same-tick-bot",
        name: "Same Tick Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "sch-due-now",
            name: "Due Now",
            kind: "interval",
            intervalMinutes: 5,
            threadMode: "primary",
            prompt: "Run scheduled check",
            enabled: true,
          },
        ],
        guardrails: {
          dailyBudgetUsd: 10,
          maxAutoRunsPerHour: 20,
          eventCooldownSec: 0,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      },
      testPaseo,
    );
    const botId = created.summary.bot.id;
    const primaryThread = memoryStore.listThreads(botId)[0]!;
    const tTerm = Date.parse("2026-12-14T10:00:00.000Z");
    const tTermIso = new Date(tTerm).toISOString();
    const tNow = tTerm + 15 * 60_000;

    liveAgents.set(primaryThread.agentId, {
      id: primaryThread.agentId,
      status: "idle",
      updatedAt: tTermIso,
      pendingPermissions: [],
      waitingOn: 0,
      localWaitingOn: 0,
    });
    liveAgents.set("ag_st_exec", {
      id: "ag_st_exec",
      status: "idle",
      updatedAt: tTermIso,
      pendingPermissions: [],
      waitingOn: 0,
      localWaitingOn: 0,
    });
    const task = memoryStore.createTask({
      title: "Same Tick Reconcile Candidate",
      status: "in_progress",
      ownerBotId: botId,
      requesterKind: "member",
      requesterId: "jerry",
      sourceThreadId: primaryThread.threadId,
    });
    memoryStore.addTaskLink({
      taskId: task.taskId,
      kind: "agent",
      targetId: "ag_st_exec",
      relation: "executes",
    });
    memoryStore.markTaskLinksTerminalAt("agent", "ag_st_exec", tTermIso);

    // 1. Same tick fires due schedule -> wakes bot -> skips reconciliation for same bot
    const tickRuns = await tickScheduler.tick(testPaseo, tNow);
    expect(tickRuns.some((r) => r.triggerId === "sch-due-now" && r.status === "queued")).toBe(true);
    expect(tickRuns.some((r) => (r.triggerId ?? "").startsWith("task_reconcile:"))).toBe(false);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain("[Scheduled: Due Now]");

    // 2. Warm liveMap cache while idle, then flip bot to running within 2s -> forceRefresh catches it and skips
    await taskService.listTasksForMember({
      actorMemberId: "jerry",
      botId,
      paseo: testPaseo,
      nowMs: tNow,
    });
    const callsBeforeReconcile = listCalls;
    liveAgents.set(primaryThread.agentId, {
      ...liveAgents.get(primaryThread.agentId)!,
      status: "running",
    });
    const skippedRuns = await tickScheduler.reconcilePendingConfirmTasks(testPaseo, tNow + 500);
    expect(listCalls).toBe(callsBeforeReconcile + 1);
    expect(skippedRuns).toEqual([]);
    expect(sentPrompts).toHaveLength(1);

    tickScheduler.dispose();
  });

  it("auto-notifies configured members on scheduled run settlement and deduplicates by runId", async () => {
    let aliceEnabled = true;
    let rosterScheduler: BotScheduler;
    const rosterRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        {
          id: "alice",
          name: "Alice",
          email: "alice@acme.example",
          teams: ["core"],
          enabled: aliceEnabled,
        },
        { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: false },
      ],
      usageLedger,
      botNotifier,
      getScheduler: () => rosterScheduler,
    });
    rosterScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: rosterRuntime,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });

    const delivered: Array<{ title: string; body: string; open?: unknown; data?: unknown }> = [];
    const localNotifier = new BotNotifier({
      secretStore,
      notifications: {
        send: async (input) => {
          delivered.push({
            title: input.title,
            body: input.body,
            open: input.open,
            data: input.data,
          });
          return { status: "sent", notificationId: `ln_${delivered.length}` };
        },
      },
    });
    let testScheduler: BotScheduler;
    const testRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        {
          id: "alice",
          name: "Alice",
          email: "alice@acme.example",
          teams: ["core"],
          enabled: aliceEnabled,
        },
        { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: false },
      ],
      usageLedger,
      botNotifier: localNotifier,
      getScheduler: () => testScheduler,
    });
    testScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: testRuntime,
      usageLedger,
      botNotifier: localNotifier,
      getHostId: () => "m4",
    });
    const notifySpy = vi.spyOn(localNotifier, "notifyTeammates");

    let createdAgentSeq = 0;
    const schedPaseo = {
      ...mockPaseo,
      agents: {
        ...mockPaseo.agents,
        create: async () => ({ id: `ag_bot_sched_${++createdAgentSeq}` }),
      },
    } as unknown as PluginHookContext["paseo"];

    // 5b. assertValidSchedules rejects unknown or disabled member IDs
    await expect(
      rosterRuntime.createBot(
        {
          id: "invalid-member-bot",
          name: "Bad Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
          schedules: [
            {
              id: "bad-ghost",
              name: "Bad Ghost",
              kind: "interval",
              intervalMinutes: 60,
              prompt: "Check",
              notifyMemberIds: ["ghost"],
              enabled: true,
            },
          ],
        },
        schedPaseo,
      ),
    ).rejects.toThrow(/ghost/);

    await expect(
      rosterRuntime.createBot(
        {
          id: "disabled-member-bot",
          name: "Bad Bot 2",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
          schedules: [
            {
              id: "bad-bob",
              name: "Bad Bob",
              kind: "interval",
              intervalMinutes: 60,
              prompt: "Check",
              notifyMemberIds: ["bob"],
              enabled: true,
            },
          ],
        },
        schedPaseo,
      ),
    ).rejects.toThrow(/bob/);

    const created = await testRuntime.createBot(
      {
        id: "sched-notify-bot",
        name: "Ops Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "daily-report",
            name: "Daily Report",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Summarize service status",
            threadMode: "dedicated",
            notifyMemberIds: ["jerry", "alice"],
            notifySeverity: "warning",
            enabled: true,
          },
          {
            id: "silent-check",
            name: "Silent Check",
            kind: "interval",
            intervalMinutes: 10080,
            prompt: "Check silently",
            threadMode: "dedicated",
            notifyMemberIds: [],
            enabled: true,
          },
          {
            id: "alice-only",
            name: "Alice Only",
            kind: "interval",
            intervalMinutes: 10080,
            prompt: "Notify alice",
            threadMode: "dedicated",
            notifyMemberIds: ["alice"],
            enabled: true,
          },
        ],
      },
      schedPaseo,
    );
    const botId = created.summary.bot.id;

    // Single-table check: no bot_schedule_runs table exists
    const rawDb = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
    expect(
      rawDb
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='bot_schedule_runs'`)
        .get(),
    ).toBeUndefined();
    rawDb.close();

    // 1. Success settlement + budget truncation + title dedup + no agentId + Workbench screen target
    const t0 = new Date(2026, 11, 20, 9, 0, 0, 0).getTime();
    const runs1 = await testScheduler.tick(schedPaseo, t0);
    const dailyRun = runs1.find((r) => r.triggerId === "daily-report")!;
    expect(dailyRun.status).toBe("queued");
    const silentRun = runs1.find((r) => r.triggerId === "silent-check")!;
    const aliceOnlyRun = runs1.find((r) => r.triggerId === "alice-only")!;

    const trackedDaily = memoryStore.getTriggerRunTracking(dailyRun.runId)!;
    expect(trackedDaily.settlementStatus).toBe("queued");
    expect(trackedDaily.threadId).toBeTruthy();

    // 2. Prompt correlation rejects human and [Manual Run] on scheduled runs
    expect(
      await testRuntime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: trackedDaily.agentId!,
        threadId: trackedDaily.threadId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: "Hello from human",
        resultSummary: "Should not match",
        nowMs: t0 + 1000,
      }),
    ).toEqual({ settledRunId: null, notified: false });
    expect(
      await testRuntime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: trackedDaily.agentId!,
        threadId: trackedDaily.threadId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: "[Manual Run] Summarize service status",
        resultSummary: "Should not match",
        nowMs: t0 + 2000,
      }),
    ).toEqual({ settledRunId: null, notified: false });
    expect(notifySpy).toHaveBeenCalledTimes(0);

    // 7. Ultra-long multi-byte/emoji summary preserves complete thread reference within 400-char body budget
    const emojiSummary = "巡检摘要🚀".repeat(90);
    const settleOk = await testRuntime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: trackedDaily.agentId!,
      threadId: trackedDaily.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[Scheduled: Daily Report] Summarize service status",
      resultSummary: emojiSummary,
      nowMs: t0 + 4000,
    });
    expect(settleOk).toEqual({ settledRunId: dailyRun.runId, notified: true });
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // 9. notifyTeammates must NOT receive agentId; opens Workbench thread screen
    const okCall = notifySpy.mock.calls[0]![0];
    expect("agentId" in okCall).toBe(false);
    expect(okCall.title).toBe("「Daily Report」 · 成功");
    expect(okCall.severity).toBe("warning");
    expect(okCall.targetMemberIds).toEqual(["jerry", "alice"]);
    expect(okCall.threadId).toBe(trackedDaily.threadId);
    expect(delivered[0]?.title).toBe("Ops Bot: 「Daily Report」 · 成功");
    expect(delivered[0]?.title.split("Ops Bot").length - 1).toBe(1);
    expect(delivered[0]?.body.length).toBeLessThanOrEqual(400);
    expect(delivered[0]?.body).toContain(`Thread: ${trackedDaily.threadTitle}`);
    expect(delivered[0]?.body).toContain(trackedDaily.threadId!);
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        delivered[0]!.body,
      ),
    ).toBe(false);
    expect(delivered[0]?.open).toEqual({
      type: "screen",
      screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
      params: { hostId: "m4", botId, threadId: trackedDaily.threadId },
    });

    // 4. listTriggerRuns reflects settled summary & countAutoRunsSince still counts status='queued'
    const listedAfterOk = memoryStore.listTriggerRuns(botId, 10);
    expect(listedAfterOk.find((r) => r.runId === dailyRun.runId)?.summary).toContain(
      "Scheduled run 'Daily Report' · completed:",
    );
    expect(memoryStore.countAutoRunsSince(botId, new Date(t0 - 1000).toISOString())).toBe(3);

    // Empty notifyMemberIds -> no notification
    const trackedSilent = memoryStore.getTriggerRunTracking(silentRun.runId)!;
    const settleSilent = await testRuntime.settleScheduledRun({
      runId: silentRun.runId,
      botId,
      scheduleId: "silent-check",
      source: "schedule",
      status: "completed",
      resultSummary: "All good",
      threadId: trackedSilent.threadId,
      agentId: trackedSilent.agentId,
    });
    expect(settleSilent).toEqual({ notified: false });
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // H4.3: member disabled after schedule creation is filtered out at settle time
    aliceEnabled = false;
    const settleAliceDisabled = await testRuntime.settleScheduledRun({
      runId: aliceOnlyRun.runId,
      botId,
      scheduleId: "alice-only",
      source: "schedule",
      status: "completed",
      resultSummary: "Alice disabled",
    });
    expect(settleAliceDisabled).toEqual({ notified: false });
    expect(memoryStore.getTriggerRunTracking(aliceOnlyRun.runId)?.settledAt).toBeTruthy();
    expect(notifySpy).toHaveBeenCalledTimes(1);
    aliceEnabled = true;

    // Duplicate settlement for same runId -> blocked by WHERE settled_at IS NULL & notified_at
    const dupRes = await testRuntime.settleScheduledRun({
      runId: dailyRun.runId,
      botId,
      scheduleId: "daily-report",
      source: "schedule",
      status: "completed",
      resultSummary: "Retried settlement",
      threadId: trackedDaily.threadId,
      agentId: trackedDaily.agentId,
    });
    expect(dupRes).toEqual({ notified: false });
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // C1: waiting_permission does NOT notify or claim notified_at; subsequent completed notifies exactly once
    const t1 = t0 + 61 * 60_000;
    const runs2 = await testScheduler.tick(schedPaseo, t1);
    const permRun = runs2.find((r) => r.triggerId === "daily-report")!;
    const trackedPerm = memoryStore.getTriggerRunTracking(permRun.runId)!;
    const permRes = await testRuntime.handleScheduledRunPermissionRequested(
      trackedPerm.agentId!,
      "Permission 'bash' requested",
      t1 + 1000,
    );
    expect(permRes).toEqual({ settledRunId: permRun.runId, notified: false });
    const midPermRow = memoryStore.getTriggerRunTracking(permRun.runId)!;
    expect(midPermRow.settlementStatus).toBe("waiting_permission");
    expect(midPermRow.settledAt).toBeNull();
    expect(midPermRow.notifiedAt).toBeNull();
    expect(notifySpy).toHaveBeenCalledTimes(1);

    const afterPermComplete = await testRuntime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: trackedPerm.agentId!,
      threadId: trackedPerm.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[Scheduled: Daily Report] Summarize service status",
      resultSummary: "Completed after permission approval",
      nowMs: t1 + 5000,
    });
    expect(afterPermComplete).toEqual({ settledRunId: permRun.runId, notified: true });
    expect(notifySpy).toHaveBeenCalledTimes(2);
    const settledPermRow = memoryStore.getTriggerRunTracking(permRun.runId)!;
    expect(settledPermRow.settlementStatus).toBe("completed");
    expect(settledPermRow.settledAt).toBeTruthy();
    expect(settledPermRow.notifiedAt).toBeTruthy();

    // 6. Failure settlement prefers errorMessage over resultSummary + dispatch failure includes thread ref
    const t2 = t1 + 61 * 60_000;
    const runs3 = await testScheduler.tick(schedPaseo, t2);
    const failRun = runs3.find((r) => r.triggerId === "daily-report")!;
    const trackedFail = memoryStore.getTriggerRunTracking(failRun.runId)!;
    const settleFail = await testRuntime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: trackedFail.agentId!,
      threadId: trackedFail.threadId,
      outcomeKind: "failed",
      stopKind: "failed",
      asksUser: false,
      promptText: "[Scheduled: Daily Report] Summarize service status",
      resultSummary: "partial stdout text",
      errorMessage: "upstream timeout",
      nowMs: t2 + 2000,
    });
    expect(settleFail).toEqual({ settledRunId: failRun.runId, notified: true });
    expect(notifySpy).toHaveBeenCalledTimes(3);
    expect(notifySpy.mock.calls[2]![0].body).toContain("upstream timeout");
    expect(notifySpy.mock.calls[2]![0].body).not.toContain("partial stdout text");
    expect(
      memoryStore.listTriggerRuns(botId, 10).find((r) => r.runId === failRun.runId)?.summary,
    ).toContain("Scheduled run 'Daily Report' · failed: upstream timeout");

    const failingPaseo = {
      ...schedPaseo,
      agents: {
        ...schedPaseo.agents,
        ref: () => ({
          send: async () => {
            throw new Error("dispatch socket closed");
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];
    const t3 = t2 + 61 * 60_000;
    const runs4 = await testScheduler.tick(failingPaseo, t3);
    const dispatchFailRun = runs4.find((r) => r.triggerId === "daily-report")!;
    expect(dispatchFailRun.status).toBe("failed");
    expect(notifySpy).toHaveBeenCalledTimes(4);
    expect(notifySpy.mock.calls[3]![0].body).toContain("dispatch socket closed");
    expect(notifySpy.mock.calls[3]![0].body).toContain(`Thread:`);
    expect(notifySpy.mock.calls[3]![0].body).toContain(trackedDaily.threadId!);
    const trackedDispatchFail = memoryStore.getTriggerRunTracking(dispatchFailRun.runId)!;
    expect(trackedDispatchFail.status).toBe("failed");
    expect(trackedDispatchFail.settlementStatus).toBe("failed");
    expect(trackedDispatchFail.settledAt).toBeTruthy();
    // countAutoRunsSince must NOT count failed dispatch rows
    expect(memoryStore.countAutoRunsSince(botId, new Date(t3 - 1000).toISOString())).toBe(0);

    // 10. Agent closed mid-run -> exactly 1 failed notification, no active row left
    const t4 = t3 + 61 * 60_000;
    const runs5 = await testScheduler.tick(schedPaseo, t4);
    const closedRun = runs5.find((r) => r.triggerId === "daily-report")!;
    const trackedClosed = memoryStore.getTriggerRunTracking(closedRun.runId)!;
    await testRuntime.handleScheduledRunAgentClosedOrArchived(trackedClosed.agentId!, t4 + 5000);
    expect(notifySpy).toHaveBeenCalledTimes(5);
    expect(notifySpy.mock.calls[4]![0].title).toBe("「Daily Report」 · 失败");
    expect(
      memoryStore.listActiveScheduleRunsByAgentId(
        trackedClosed.agentId!,
        new Date(t4 - 1000).toISOString(),
      ),
    ).toHaveLength(0);
    const closedAfter = memoryStore.getTriggerRunTracking(closedRun.runId)!;
    expect(closedAfter.settlementStatus).toBe("failed");
    expect(closedAfter.settledAt).toBeTruthy();
    expect(closedAfter.notifiedAt).toBeTruthy();
    await testRuntime.handleScheduledRunAgentClosedOrArchived(trackedClosed.agentId!, t4 + 6000);
    expect(notifySpy).toHaveBeenCalledTimes(5);

    // 3. Orphan rows older than 24h are never claimed
    const tOld = t4 + 61 * 60_000;
    const runs6 = await testScheduler.tick(schedPaseo, tOld);
    const orphanRun = runs6.find((r) => r.triggerId === "daily-report")!;
    const trackedOrphan = memoryStore.getTriggerRunTracking(orphanRun.runId)!;
    const staleRes = await testRuntime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: trackedOrphan.agentId!,
      threadId: trackedOrphan.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[Scheduled: Daily Report] Summarize service status",
      resultSummary: "Too late",
      nowMs: tOld + 24 * 60 * 60_000 + 1000,
    });
    expect(staleRes).toEqual({ settledRunId: null, notified: false });
    expect(notifySpy).toHaveBeenCalledTimes(5);

    // M7.2: when notifyTeammates returns inAppSent: false, settleScheduledRun returns notified: false while keeping claim
    const tFailSend = tOld + 25 * 60 * 60_000;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      notifySpy.mockResolvedValueOnce({ inAppSent: false, webhookResults: [] });
      const runs7 = await testScheduler.tick(schedPaseo, tFailSend);
      const unsentRun = runs7.find((r) => r.triggerId === "daily-report")!;
      const trackedUnsent = memoryStore.getTriggerRunTracking(unsentRun.runId)!;
      const unsentRes = await testRuntime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: trackedUnsent.agentId!,
        threadId: trackedUnsent.threadId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: "[Scheduled: Daily Report] Summarize service status",
        resultSummary: "Done",
        nowMs: tFailSend + 1000,
      });
      expect(unsentRes).toEqual({ settledRunId: unsentRun.runId, notified: false });
      expect(memoryStore.getTriggerRunTracking(unsentRun.runId)?.notifiedAt).toBeTruthy();
      expect(warnSpy).toHaveBeenCalled();
      const unsentAudit = usageLedger
        .queryAuditEvents({ category: "handoff", limit: 20 })
        .events.find((e) => e.summary.includes(unsentRun.runId));
      expect(unsentAudit?.summary).toContain("skipped/failed to notify teammates");
    } finally {
      warnSpy.mockRestore();
    }

    // H3: multiple schedules queued on the same primary thread match by prompt prefix, not FIFO
    const primaryBot = await testRuntime.createBot(
      {
        id: "primary-multi-sched",
        name: "Primary Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "alpha",
            name: "Alpha Job",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Run alpha",
            threadMode: "primary",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
          {
            id: "beta",
            name: "Beta Job",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Run beta",
            threadMode: "primary",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
        ],
      },
      schedPaseo,
    );
    const tPrimary = tFailSend + 61 * 60_000;
    const primaryRuns = await testScheduler.tick(schedPaseo, tPrimary);
    const alphaRun = primaryRuns.find((r) => r.triggerId === "alpha")!;
    const betaRun = primaryRuns.find((r) => r.triggerId === "beta")!;
    const trackedAlpha = memoryStore.getTriggerRunTracking(alphaRun.runId)!;
    const trackedBeta = memoryStore.getTriggerRunTracking(betaRun.runId)!;
    expect(trackedAlpha.threadId).toBe(trackedBeta.threadId);
    const betaMatch = await testRuntime.handleScheduledRunTurnAfter({
      botId: primaryBot.summary.bot.id,
      botAgentId: trackedBeta.agentId!,
      threadId: trackedBeta.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[Scheduled: Beta Job] Run beta",
      resultSummary: "Beta finished",
      nowMs: tPrimary + 1000,
    });
    expect(betaMatch).toEqual({ settledRunId: betaRun.runId, notified: true });
    expect(memoryStore.getTriggerRunTracking(alphaRun.runId)?.settledAt).toBeNull();
    expect(memoryStore.getTriggerRunTracking(betaRun.runId)?.settlementStatus).toBe("completed");
  });

  it("separates manual run tags from scheduled runs, restores needs_input, and guards Branch A fallback prefix", async () => {
    let createdAgentSeq = 0;
    const sentByAgent = new Map<string, string[]>();
    const tagPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: `ag_tag_${++createdAgentSeq}` }),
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

    const notifySpy = vi.spyOn(botNotifier, "notifyTeammates");
    const created = await runtime.createBot(
      {
        id: "tag-guard-bot",
        name: "Tag Guard Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "daily-report",
            name: "Daily Report",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Summarize service status",
            threadMode: "dedicated",
            notifyMemberIds: ["jerry"],
            notifySeverity: "warning",
            enabled: true,
          },
        ],
      },
      tagPaseo,
    );
    const botId = created.summary.bot.id;
    const t0 = new Date(2026, 11, 20, 10, 0, 0, 0).getTime();

    // Restored: needs_input settlement notifies once with "需介入"
    const [needsInputRun] = await scheduler.tick(tagPaseo, t0);
    const trackedNeedsInput = memoryStore.getTriggerRunTracking(needsInputRun!.runId)!;
    const needsInputRes = await runtime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: trackedNeedsInput.agentId!,
      threadId: trackedNeedsInput.threadId,
      outcomeKind: "completed",
      stopKind: "asks_user",
      asksUser: true,
      promptText: "[Scheduled: Daily Report] Summarize service status",
      resultSummary: "Need approval for rollback",
      nowMs: t0 + 1000,
    });
    expect(needsInputRes).toEqual({ settledRunId: needsInputRun!.runId, notified: true });
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy.mock.calls[0]![0].title).toBe("「Daily Report」 · 需介入");
    expect(notifySpy.mock.calls[0]![0].body).toContain("Need approval for rollback");

    // Concurrent manual run on the same thread while a scheduled run is unsettled
    const t1 = t0 + 61 * 60_000;
    const [schedRun] = await scheduler.tick(tagPaseo, t1);
    const trackedSched = memoryStore.getTriggerRunTracking(schedRun!.runId)!;
    const manualOut = await scheduler.triggerManualRun(
      { botId, actorMemberId: "jerry", scheduleId: "daily-report" },
      tagPaseo,
      t1 + 500,
    );
    expect(manualOut.ok).toBe(true);
    expect(manualOut.run.source).toBe("manual");
    const trackedManual = memoryStore.getTriggerRunTracking(manualOut.run.runId)!;
    expect(trackedManual.threadId).toBe(trackedSched.threadId);
    expect(sentByAgent.get(trackedSched.agentId!)!.at(-1)).toBe(
      "[from @jerry] [Manual Run · Daily Report] Summarize service status",
    );

    // Manual turn settles only the manual row with zero notifications; scheduled run stays queued
    const manualSettle = await runtime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: trackedManual.agentId!,
      threadId: trackedManual.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[from @jerry] [Manual Run · Daily Report] Summarize service status",
      resultSummary: "Manual result",
      nowMs: t1 + 1500,
    });
    expect(manualSettle).toEqual({ settledRunId: manualOut.run.runId, notified: false });
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(memoryStore.getTriggerRunTracking(manualOut.run.runId)?.settlementStatus).toBe(
      "completed",
    );
    expect(memoryStore.getTriggerRunTracking(manualOut.run.runId)?.settledAt).toBeTruthy();
    expect(memoryStore.getTriggerRunTracking(manualOut.run.runId)?.notifiedAt).toBeNull();
    expect(
      memoryStore.listTriggerRuns(botId, 10).find((r) => r.runId === manualOut.run.runId)?.summary,
    ).toContain("Manual run 'Daily Report' · completed: Manual result");
    expect(memoryStore.getTriggerRunTracking(schedRun!.runId)?.settledAt).toBeNull();

    // Branch A compatibility: non-leading [Scheduled:] stays rejected, leading [Scheduled:] [FALLBACK · ...] matches
    expect(
      await runtime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: trackedSched.agentId!,
        threadId: trackedSched.threadId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText:
          "[FALLBACK · 专属线程创建失败，本次回落主线程: timeout] [Scheduled: Daily Report] Summarize service status",
        resultSummary: "Should not match",
        nowMs: t1 + 2000,
      }),
    ).toEqual({ settledRunId: null, notified: false });
    expect(
      await runtime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: trackedSched.agentId!,
        threadId: trackedSched.threadId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: "[from @jerry] [Scheduled: Daily Report] Summarize service status",
        resultSummary: "Should not match",
        nowMs: t1 + 2100,
      }),
    ).toEqual({ settledRunId: null, notified: false });
    expect(notifySpy).toHaveBeenCalledTimes(1);

    const fallbackSettle = await runtime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: trackedSched.agentId!,
      threadId: trackedSched.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText:
        "[Scheduled: Daily Report] [FALLBACK · 专属线程创建失败，本次回落主线程: timeout] Summarize service status",
      resultSummary: "Fallback scheduled ok",
      nowMs: t1 + 3000,
    });
    expect(fallbackSettle).toEqual({ settledRunId: schedRun!.runId, notified: true });
    expect(notifySpy).toHaveBeenCalledTimes(2);
    expect(notifySpy.mock.calls[1]![0].body).toContain("Fallback scheduled ok");

    // Direct source: "manual" settleScheduledRun never notifies
    const manualDirect = await runtime.settleScheduledRun({
      runId: "run_manual_direct",
      botId,
      scheduleId: "daily-report",
      source: "manual",
      status: "completed",
      resultSummary: "Direct manual",
      nowMs: t1 + 4000,
    });
    expect(manualDirect).toEqual({ notified: false });
    expect(notifySpy).toHaveBeenCalledTimes(2);
    expect(memoryStore.getTriggerRunTracking("run_manual_direct")?.notifiedAt).toBeNull();
  });

  it("pre-persists trigger runs before dispatch and restricts empty-prompt fallback to dedicated delivery", async () => {
    let createdAgentSeq = 0;
    const notifySpy = vi.spyOn(botNotifier, "notifyTeammates");
    const t0 = new Date(2026, 11, 20, 11, 0, 0, 0).getTime();
    let onSendHook: ((agentId: string, text: string) => Promise<void>) | null = null;
    const racePaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: `ag_race_${++createdAgentSeq}` }),
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            if (onSendHook) {
              await onSendHook(agentId, text);
            }
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const created = await runtime.createBot(
      {
        id: "race-bot",
        name: "Race Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "fast-job",
            name: "Fast Job",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Run fast check",
            threadMode: "dedicated",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
          {
            id: "primary-job",
            name: "Primary Job",
            kind: "interval",
            intervalMinutes: 10080,
            prompt: "Run primary check",
            threadMode: "primary",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
        ],
      },
      racePaseo,
    );
    const botId = created.summary.bot.id;

    // 1. tick() pre-persist race: turn completes synchronously before send() returns
    let tickHookResult: { settledRunId: string | null; notified: boolean } | null = null;
    onSendHook = async (agentId, text) => {
      const thread = memoryStore.listThreads(botId).find((t) => t.agentId === agentId);
      if (text.startsWith("[Scheduled: Fast Job]")) {
        tickHookResult = await runtime.handleScheduledRunTurnAfter({
          botId,
          botAgentId: agentId,
          threadId: thread?.threadId,
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          promptText: text,
          resultSummary: "Fast inline finish",
          nowMs: t0 + 100,
        });
      }
    };
    const runs1 = await scheduler.tick(racePaseo, t0);
    onSendHook = null;
    const fastRun = runs1.find((r) => r.triggerId === "fast-job")!;
    expect(tickHookResult).toEqual({ settledRunId: fastRun.runId, notified: true });
    const trackedFast = memoryStore.getTriggerRunTracking(fastRun.runId)!;
    expect(trackedFast.delivery).toBe("dedicated");
    expect(trackedFast.settlementStatus).toBe("completed");
    expect(trackedFast.settledAt).toBeTruthy();
    expect(
      memoryStore.listTriggerRuns(botId, 20).filter((r) => r.runId === fastRun.runId),
    ).toHaveLength(1);
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // 2. triggerManualRun() pre-persist race: turn completes before sendMessage() returns
    let manualHookResult: { settledRunId: string | null; notified: boolean } | null = null;
    onSendHook = async (agentId, text) => {
      const thread = memoryStore.listThreads(botId).find((t) => t.agentId === agentId);
      manualHookResult = await runtime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: agentId,
        threadId: thread?.threadId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: text,
        resultSummary: "Manual inline finish",
        nowMs: t0 + 200,
      });
    };
    const manualRes = await scheduler.triggerManualRun(
      { botId, actorMemberId: "jerry", scheduleId: "fast-job" },
      racePaseo,
      t0 + 150,
    );
    onSendHook = null;
    expect(manualHookResult).toEqual({ settledRunId: manualRes.run.runId, notified: false });
    const trackedManualRace = memoryStore.getTriggerRunTracking(manualRes.run.runId)!;
    expect(trackedManualRace.delivery).toBe("dedicated");
    expect(trackedManualRace.settlementStatus).toBe("completed");
    expect(trackedManualRace.settledAt).toBeTruthy();
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // 3. Empty promptText settles dedicated delivery (including failure notification)
    const primaryRun = runs1.find((r) => r.triggerId === "primary-job")!;
    const trackedPrimary = memoryStore.getTriggerRunTracking(primaryRun.runId)!;
    expect(trackedPrimary.delivery).toBe("primary");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Primary delivery with empty promptText -> refused + warn
      const primaryEmpty = await runtime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: trackedPrimary.agentId!,
        threadId: trackedPrimary.threadId,
        outcomeKind: "failed",
        stopKind: "failed",
        asksUser: false,
        promptText: "   ",
        errorMessage: "Primary failed silently",
        nowMs: t0 + 500,
      });
      expect(primaryEmpty).toEqual({ settledRunId: null, notified: false });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(memoryStore.getTriggerRunTracking(primaryRun.runId)?.settledAt).toBeNull();

      // primary_fallback delivery with empty promptText -> refused + warn
      const fallbackRunId = "run_primary_fallback_empty";
      memoryStore.recordTriggerRun(
        {
          runId: fallbackRunId,
          botId,
          source: "schedule",
          triggerId: "fast-job",
          status: "queued",
          summary: "Queued fallback run",
          createdAt: new Date(t0 + 600).toISOString(),
        },
        {
          threadId: "thr_fallback_test",
          threadTitle: "Primary",
          agentId: "ag_fallback_test",
          delivery: "primary_fallback",
          settlementStatus: "queued",
          settledAt: null,
        },
      );
      runtime.registerActiveRunTarget("thr_fallback_test", "ag_fallback_test");
      const fallbackEmpty = await runtime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: "ag_fallback_test",
        threadId: "thr_fallback_test",
        outcomeKind: "failed",
        stopKind: "failed",
        asksUser: false,
        promptText: "",
        errorMessage: "Fallback failed",
        nowMs: t0 + 700,
      });
      expect(fallbackEmpty).toEqual({ settledRunId: null, notified: false });
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(memoryStore.getTriggerRunTracking(fallbackRunId)?.settledAt).toBeNull();
    } finally {
      warnSpy.mockRestore();
    }

    // Dedicated delivery with empty promptText -> claimed and sends failure notification
    const t2 = t0 + 61 * 60_000;
    const runs2 = await scheduler.tick(racePaseo, t2);
    const dedRun = runs2.find((r) => r.triggerId === "fast-job")!;
    const trackedDed = memoryStore.getTriggerRunTracking(dedRun.runId)!;
    const dedEmpty = await runtime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: trackedDed.agentId!,
      threadId: trackedDed.threadId,
      outcomeKind: "failed",
      stopKind: "failed",
      asksUser: false,
      promptText: "",
      errorMessage: "dedicated boom",
      nowMs: t2 + 1000,
    });
    expect(dedEmpty).toEqual({ settledRunId: dedRun.runId, notified: true });
    expect(notifySpy).toHaveBeenCalledTimes(2);
    expect(notifySpy.mock.calls[1]![0].body).toContain("dedicated boom");
  });

  it("scopes schedule notify validation on updateBot and restricts personal bots to ownerMemberId", async () => {
    let aliceEnabled = true;
    const scopedRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
        {
          id: "alice",
          name: "Alice",
          email: "alice@acme.example",
          teams: ["core"],
          enabled: aliceEnabled,
        },
        { id: "bob", name: "Bob", email: "bob@acme.example", teams: ["core"], enabled: false },
      ],
      usageLedger,
      botNotifier,
      getScheduler: () => scheduler,
    });

    // Existing team schedule with alice enabled, then alice gets disabled
    await scopedRuntime.createBot(
      {
        id: "scoped-team-bot",
        name: "Scoped Team Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "team-sched",
            name: "Team Sched",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Check team",
            notifyMemberIds: ["jerry", "alice"],
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );

    aliceEnabled = false;
    // Unchanged notifyMemberIds stays editable/toggleable even though alice is now disabled
    const toggled = await scopedRuntime.updateBot(
      {
        botId: "scoped-team-bot",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "team-sched",
            name: "Team Sched Renamed",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Check team",
            notifyMemberIds: ["alice", "jerry"],
            enabled: false,
          },
        ],
      },
      mockPaseo,
    );
    expect(toggled.summary.bot.schedules[0]?.enabled).toBe(false);
    expect(toggled.summary.bot.schedules[0]?.name).toBe("Team Sched Renamed");

    // Changing notifyMemberIds to include a disabled member is rejected
    await expect(
      scopedRuntime.updateBot(
        {
          botId: "scoped-team-bot",
          actorMemberId: "jerry",
          schedules: [
            {
              id: "team-sched",
              name: "Team Sched Renamed",
              kind: "interval",
              intervalMinutes: 60,
              prompt: "Check team",
              notifyMemberIds: ["jerry", "bob"],
              enabled: false,
            },
          ],
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/bob/);

    // Personal bot allows notifying ownerMemberId, rejects non-owner, and rejects non-empty when ownerMemberId is empty
    const personalCreated = await scopedRuntime.createBot(
      {
        id: "scoped-personal-bot",
        name: "Scoped Personal Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "owner-sched",
            name: "Owner Sched",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Check owner",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );
    expect(personalCreated.summary.bot.schedules[0]?.notifyMemberIds).toEqual(["jerry"]);

    aliceEnabled = true;
    await expect(
      scopedRuntime.updateBot(
        {
          botId: "scoped-personal-bot",
          actorMemberId: "jerry",
          schedules: [
            {
              id: "owner-sched",
              name: "Owner Sched",
              kind: "interval",
              intervalMinutes: 60,
              prompt: "Check owner",
              notifyMemberIds: ["alice"],
              enabled: true,
            },
          ],
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/owner/i);

    // Transitioning team -> personal without passing schedules rejects non-owner notifyMemberIds
    await expect(
      scopedRuntime.updateBot(
        {
          botId: "scoped-team-bot",
          actorMemberId: "jerry",
          scope: "personal",
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/owner/i);

    // Personal bot with empty ownerMemberId allows [] but rejects non-empty
    const roster = [
      { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
    ];
    expect(() =>
      assertValidScheduleNotifyMemberIds([], roster, "owner-sched", {
        scope: "personal",
        ownerMemberId: "",
      }),
    ).not.toThrow();
    expect(() =>
      assertValidScheduleNotifyMemberIds(["jerry"], roster, "owner-sched", {
        scope: "personal",
        ownerMemberId: "",
      }),
    ).toThrow(/ownerMemberId/i);
    await expect(
      scopedRuntime.createBot(
        {
          id: "empty-owner-personal",
          name: "Empty Owner",
          templateId: "ops",
          scope: "personal",
          actorMemberId: "   ",
          schedules: [
            {
              id: "s1",
              name: "S1",
              kind: "interval",
              intervalMinutes: 60,
              prompt: "p",
              notifyMemberIds: ["jerry"],
              enabled: true,
            },
          ],
        },
        mockPaseo,
      ),
    ).rejects.toThrow(/ownerMemberId/i);
  });

  it("short-circuits non-scheduled hooks in memory and lazily hydrates active runs after restart", async () => {
    const t0 = new Date(2026, 11, 20, 12, 0, 0, 0).getTime();
    const hydrateSpy = vi.spyOn(memoryStore, "listActiveRunTargetsSince");
    const byAgentSpy = vi.spyOn(memoryStore, "listActiveScheduleRunsByAgentId");
    const byThreadSpy = vi.spyOn(memoryStore, "listActiveScheduleRunsByThreadId");

    // 1. Human prompt skips BOTH hydration and active-run queries
    expect(
      await runtime.handleScheduledRunTurnAfter({
        botId: "unmanaged-bot",
        botAgentId: "ag_unmanaged",
        threadId: "thr_unmanaged",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: "Regular human chat",
        nowMs: t0,
      }),
    ).toEqual({ settledRunId: null, notified: false });
    expect(hydrateSpy).toHaveBeenCalledTimes(0);
    expect(byAgentSpy).toHaveBeenCalledTimes(0);
    expect(byThreadSpy).toHaveBeenCalledTimes(0);

    // 2. Non-scheduled agent close/permission/empty-prompt short-circuit after single hydration
    expect(await runtime.handleScheduledRunPermissionRequested("ag_unmanaged", "bash", t0)).toEqual(
      { settledRunId: null, notified: false },
    );
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
    await runtime.handleScheduledRunAgentClosedOrArchived("ag_unmanaged", t0);
    expect(
      await runtime.handleScheduledRunTurnAfter({
        botId: "unmanaged-bot",
        botAgentId: "ag_unmanaged",
        threadId: "thr_unmanaged",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: "",
        nowMs: t0,
      }),
    ).toEqual({ settledRunId: null, notified: false });
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
    expect(byAgentSpy).toHaveBeenCalledTimes(0);
    expect(byThreadSpy).toHaveBeenCalledTimes(0);

    // 3. Cold restart: pre-existing active run in SQLite is lazily hydrated by a fresh BotRuntime
    const notifySpy = vi.spyOn(botNotifier, "notifyTeammates");
    await runtime.createBot(
      {
        id: "restart-bot",
        name: "Restart Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "restart-job",
            name: "Restart Job",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Run across restart",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );
    memoryStore.recordTriggerRun(
      {
        runId: "run_pre_restart",
        botId: "restart-bot",
        source: "schedule",
        triggerId: "restart-job",
        status: "queued",
        summary: "Queued before restart",
        createdAt: new Date(t0 + 1000).toISOString(),
      },
      {
        threadId: "thr_pre_restart",
        threadTitle: "Auto · Restart Job",
        agentId: "ag_pre_restart",
        delivery: "dedicated",
        settlementStatus: "queued",
        settledAt: null,
      },
    );

    const restartedRuntime = new BotRuntime({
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
    hydrateSpy.mockClear();
    byAgentSpy.mockClear();
    byThreadSpy.mockClear();

    await restartedRuntime.handleScheduledRunAgentClosedOrArchived("ag_pre_restart", t0 + 2000);
    expect(hydrateSpy).toHaveBeenCalledTimes(1);
    expect(byAgentSpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(memoryStore.getTriggerRunTracking("run_pre_restart")?.settlementStatus).toBe("failed");
    expect(memoryStore.getTriggerRunTracking("run_pre_restart")?.settledAt).toBeTruthy();

    // After settlement, agent is evicted from active set so subsequent close makes 0 DB run queries
    byAgentSpy.mockClear();
    await restartedRuntime.handleScheduledRunAgentClosedOrArchived("ag_pre_restart", t0 + 3000);
    expect(byAgentSpy).toHaveBeenCalledTimes(0);
  });

  it("redacts API keys and bearer tokens from scheduled run failure notifications", async () => {
    await runtime.createBot(
      {
        id: "redact-bot",
        name: "Redact Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "redact-job",
            name: "Redact Job",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Check secrets",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );
    const res = await runtime.settleScheduledRun({
      runId: "run_redact_secrets",
      botId: "redact-bot",
      scheduleId: "redact-job",
      source: "schedule",
      status: "failed",
      errorMessage:
        "Failed auth sk-live-secret1234567890 with Bearer eyJhbGciOiJIUzI1NiJ9.supersecret.sig",
      nowMs: new Date(2026, 11, 20, 13, 0, 0, 0).getTime(),
    });
    expect(res).toEqual({ notified: true });
    const body = notifications.at(-1)?.body ?? "";
    expect(body).not.toContain("sk-live-secret1234567890");
    expect(body).not.toContain("eyJhbGciOiJIUzI1NiJ9.supersecret.sig");
    expect(body).toContain("[REDACTED_KEY]");
    expect(body).toContain("Bearer [REDACTED]");
  });

  it("isolates handleScheduledRunTurnAfter exceptions inside agent.turn.after hook", async () => {
    const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-hook-iso-"));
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
            values: def.schema.parse(DEFAULT_TEAM_COLLAB_SETTINGS),
          }),
          subscribe: () => () => {},
        };
      },
      handle() {},
      addHook(name, handler) {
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
        send: async () => ({ status: "sent", notificationId: "n_iso" }),
      },
    };
    const hookStore = new BotStore({ dataDir: hookDir });
    hookStore.upsertBot({
      id: "hook-iso-bot",
      name: "Hook Iso Bot",
      description: "",
      templateId: "ops",
      scope: "team",
      avatar: { kind: "preset", presetId: "ops", color: "indigo" },
      ownerMemberId: "jerry",
      teamSlug: null,
      maintainerMemberIds: [],
      primaryAgentId: "ag_hook_iso",
      memoryPolicy: {
        mode: "local",
        externalMcpIds: [],
        autoExtractMemory: false,
        coreMemoryMaxBytes: 8192,
      },
      mcpBindings: [],
      enabledHostSkillIds: [],
      enabledBuiltinToolGroups: ["notify"],
      webhooks: [],
      schedules: [],
      eventSubscriptions: [],
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 120,
        writePolicy: "confirm",
        allowedProjectKeys: [],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
      planGateEnabled: true,
      hidden: false,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    const cleanup = contribute(fakeServer, {
      dataDir: hookDir,
      hostDiscovery: { homeDir: path.join(hookDir, "no-home"), hostTeaConfigPaths: [] },
    });
    const settleSpy = vi
      .spyOn(BotRuntime.prototype, "handleScheduledRunTurnAfter")
      .mockRejectedValueOnce(new Error("settlement boom"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        hookHandlers.get("agent.turn.after")!(
          {
            agent: {
              id: "ag_hook_iso",
              workspaceId: "ws_bot",
              cwd: hookDir,
              provider: "claude",
              metadata: { [TEAM_COLLAB_BOT_ID_META_KEY]: "hook-iso-bot" },
            },
            turnId: "t_iso",
            outcome: { kind: "completed" },
          },
          { paseo: mockPaseo, signal: new AbortController().signal },
        ),
      ).resolves.toBeUndefined();
      expect(settleSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        "[TeamCollab] Failed to settle scheduled run after turn:",
        expect.any(Error),
      );
    } finally {
      settleSpy.mockRestore();
      errorSpy.mockRestore();
      cleanup();
      fs.rmSync(hookDir, { recursive: true, force: true });
    }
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
      // 1. Manual trigger fails closed when dedicated thread creation fails (zero primary leak)
      const dedicatedErrSpy = vi
        .spyOn(runtime, "ensureDedicatedScheduleThread")
        .mockRejectedValueOnce(new Error("Provider quota exceeded"));
      const t0 = new Date(2026, 11, 20, 8, 30, 0, 0).getTime();
      await expect(
        scheduler.triggerManualRun(
          { botId: "sched-fb-bot", actorMemberId: "jerry", scheduleId: "patrol" },
          fallbackPaseo,
          t0,
        ),
      ).rejects.toThrow(/Provider quota exceeded/);
      expect(sentByAgent.get(primaryAgentId)).toBeUndefined();
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          severity: "warning",
          targetMemberIds: ["jerry"],
          title: expect.stringContaining("Morning Patrol"),
          body: expect.stringMatching(/Provider quota exceeded.*未回落至主线程/),
        }),
      );

      const runsAfterManual = memoryStore.listTriggerRuns("sched-fb-bot", 10);
      expect(runsAfterManual[0]?.status).toBe("failed");
      expect(runsAfterManual[0]?.delivery).toBe("dedicated");
      expect(runsAfterManual[0]?.summary).toContain("Provider quota exceeded");

      // 2. Scheduled tick fails closed when dedicated fails (primary-sync still uses primary normally)
      notifySpy.mockClear();
      warnSpy.mockClear();
      dedicatedErrSpy.mockRejectedValueOnce(new Error("Agent spawn timed out"));
      const t0900 = new Date(2026, 11, 20, 9, 0, 5, 0).getTime();
      const tickRuns = await scheduler.tick(fallbackPaseo, t0900);
      const patrolTickRun = tickRuns.find((r) => r.triggerId === "patrol")!;
      const primaryTickRun = tickRuns.find((r) => r.triggerId === "primary-sync")!;
      expect(patrolTickRun.status).toBe("failed");
      expect(patrolTickRun.delivery).toBe("dedicated");
      expect(patrolTickRun.summary).toContain("Agent spawn timed out");
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(notifySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          severity: "warning",
          targetMemberIds: ["jerry"],
          title: expect.stringContaining("Morning Patrol"),
          body: expect.stringMatching(/Agent spawn timed out.*未回落至主线程/),
        }),
      );
      // Normal threadMode="primary" delivers to primary with zero fallback notice or alert
      expect(primaryTickRun.status).toBe("queued");
      expect(primaryTickRun.delivery).toBe("primary");
      expect(primaryTickRun.fallbackReason).toBeUndefined();
      expect(sentByAgent.get(primaryAgentId)).toEqual([
        "[Scheduled: Primary Sync] Sync in primary",
      ]);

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
        "[Manual Run · Morning Patrol] Run daily check",
      ]);
      expect(notifySpy).not.toHaveBeenCalled();

      // Verify getBotInbox still routes historical primary_fallback records to primary thread
      const historicalFallbackRunId = "run_historical_fb_1";
      memoryStore.recordTriggerRun(
        {
          runId: historicalFallbackRunId,
          botId: "sched-fb-bot",
          source: "schedule",
          triggerId: "patrol",
          status: "queued",
          summary: "Historical fallback run",
          delivery: "primary_fallback",
          fallbackReason: "Legacy timeout",
          createdAt: new Date(tNextDay0900 + 90_000).toISOString(),
        },
        {
          delivery: "primary_fallback",
          fallbackReason: "Legacy timeout",
        },
      );
      const inboxNowSpy = vi.spyOn(Date, "now").mockReturnValue(tNextDay0900 + 120_000);
      try {
        const inboxAfterNormal = await runtime.getBotInbox(
          { actorMemberId: "jerry", sinceHours: 48 },
          fallbackPaseo,
        );
        const fallbackSchedAct = inboxAfterNormal.activities.find(
          (a) => a.triggerRunId === historicalFallbackRunId,
        );
        expect(fallbackSchedAct?.delivery).toBe("primary_fallback");
        expect(fallbackSchedAct?.fallbackReason).toBe("Legacy timeout");
        expect(fallbackSchedAct?.threadId).toBe(primaryThreadId);

        const dedicatedSchedAct = inboxAfterNormal.activities.find(
          (a) => a.triggerRunId === normalPatrolTick.runId,
        );
        expect(dedicatedSchedAct?.delivery).toBe("dedicated");
        expect(dedicatedSchedAct?.threadId).toBe(patrolThread.threadId);
      } finally {
        inboxNowSpy.mockRestore();
      }

      // 4. Dedicated send failure on tick -> status="failed", no primary fallback
      notifySpy.mockClear();
      failPrimarySend = true;
      const doubleFailSpy = vi
        .spyOn(runtime, "ensureDedicatedScheduleThread")
        .mockRejectedValueOnce(new Error("Dedicated down"));
      const tDay3 = new Date(2026, 11, 22, 9, 0, 5, 0).getTime();
      const failTickRuns = await scheduler.tick(fallbackPaseo, tDay3);
      const failPatrol = failTickRuns.find((r) => r.triggerId === "patrol")!;
      expect(failPatrol.status).toBe("failed");
      expect(notifySpy).toHaveBeenCalledTimes(1);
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

    // Dedicated thread creation fails loudly when createManagedThreadAgent returns no id (never falls back to primary)
    createReturnsEmptyId = true;
    const t0 = new Date(2026, 11, 20, 8, 30, 0, 0).getTime();
    await expect(
      scheduler.triggerManualRun(
        { botId: "silent-fb-bot", actorMemberId: "jerry", scheduleId: "patrol" },
        mockHost,
        t0,
      ),
    ).rejects.toThrow(/returned no agent ID/i);
    expect(sentByAgent.get(primaryAgentId)).toBeUndefined();
    expect(DEDICATED_SCHEDULE_UNSUPPORTED_FALLBACK_REASON).toBe("宿主不支持创建专属线程");
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "warning",
        targetMemberIds: ["jerry"],
        body: expect.stringMatching(/未回落至主线程/),
      }),
    );

    // Same fail-closed guarantee on scheduled tick path
    notifySpy.mockClear();
    warnSpy.mockClear();
    const t0900 = new Date(2026, 11, 20, 9, 0, 5, 0).getTime();
    const tickSilentRuns = await scheduler.tick(mockHost, t0900);
    const tickSilent = tickSilentRuns.find((r) => r.triggerId === "patrol")!;
    expect(tickSilent.status).toBe("failed");
    expect(tickSilent.delivery).toBe("dedicated");
    expect(sentByAgent.get(primaryAgentId)).toBeUndefined();
    expect(notifySpy).toHaveBeenCalledTimes(1);

    // sendAutomatedMessage fails closed when dedicated thread creation fails or unexpectedly returns primary
    vi.spyOn(runtime, "ensureDedicatedScheduleThread").mockRejectedValueOnce(
      new Error("Dedicated unavailable"),
    );
    await expect(
      runtime.sendAutomatedMessage(
        "silent-fb-bot",
        "[Scheduled: Silent Patrol] Run patrol",
        mockHost,
        {
          schedule: botStore.getBot("silent-fb-bot")!.schedules[0]!,
          threadId: secondary.thread.threadId,
        },
      ),
    ).rejects.toThrow(/Dedicated unavailable/);
    expect(sentByAgent.get(primaryAgentId)).toBeUndefined();
    expect(sentByAgent.get(secondary.thread.agentId)).toBeUndefined();

    vi.spyOn(runtime, "ensureDedicatedScheduleThread").mockResolvedValueOnce(
      memoryStore.getThread(primaryThreadId)!,
    );
    await expect(
      runtime.resolveScheduleTargetThread(
        botStore.getBot("silent-fb-bot")!,
        botStore.getBot("silent-fb-bot")!.schedules[0]!,
        mockHost,
      ),
    ).rejects.toThrow(/primary thread/i);

    // notifyTeammates rejecting during failure tick does not break tick()
    warnSpy.mockClear();
    notifySpy.mockRejectedValueOnce(new Error("Notify channel down"));
    const tNextDay = new Date(2026, 11, 21, 9, 0, 5, 0).getTime();
    const notifyFailRuns = await scheduler.tick(mockHost, tNextDay);
    const notifyFailRun = notifyFailRuns.find((r) => r.triggerId === "patrol")!;
    expect(notifyFailRun.status).toBe("failed");
    expect(notifyFailRun.delivery).toBe("dedicated");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to notify owner for schedule dedicated thread"),
      expect.any(Error),
    );
  });

  it("keeps [Manual Run · <name>] at index 0 before FALLBACK notice and settles manual fallback without stealing scheduled runs", async () => {
    expect(
      applyScheduleFallbackPrefix("[Manual Run · Daily Check] Body", "timeout", "Daily Check"),
    ).toBe(
      "[Manual Run · Daily Check] [FALLBACK · 专属线程创建失败，本次回落主线程: timeout] Body",
    );
    expect(applyScheduleFallbackPrefix("[Manual Run · Daily Check] Body", "timeout")).toBe(
      "[Manual Run · Daily Check] [FALLBACK · 专属线程创建失败，本次回落主线程: timeout] Body",
    );
    expect(
      applyScheduleFallbackPrefix("[Manual Run · Daily Check]", "timeout", "Daily Check"),
    ).toBe("[Manual Run · Daily Check] [FALLBACK · 专属线程创建失败，本次回落主线程: timeout]");

    const sentByAgent = new Map<string, string[]>();
    let seq = 0;
    const hostPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: `ag_mfb_${++seq}` }),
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
        id: "manual-fb-settle-bot",
        name: "Manual FB Settle Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "check-x",
            name: "Check X",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Run X",
            threadMode: "dedicated",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
        ],
      },
      hostPaseo,
    );
    const botId = created.summary.bot.id;
    const primaryThreadId = created.summary.threads[0]!.threadId;
    const primaryAgentId = created.summary.bot.primaryAgentId!;

    const notifySpy = vi.spyOn(botNotifier, "notifyTeammates");
    try {
      const t0 = new Date(2026, 11, 20, 14, 0, 0, 0).getTime();
      // Historical primary_fallback runs remain readable and settle accurately without stealing each other
      const histSchedRunId = "run_hist_sched_fb";
      const histManualRunId = "run_hist_manual_fb";
      memoryStore.recordTriggerRun(
        {
          runId: histSchedRunId,
          botId,
          source: "schedule",
          triggerId: "check-x",
          status: "queued",
          summary: "Historical scheduled fallback",
          delivery: "primary_fallback",
          fallbackReason: "dedicated down 1",
          createdAt: new Date(t0).toISOString(),
        },
        {
          threadId: primaryThreadId,
          threadTitle: "Primary",
          agentId: primaryAgentId,
          delivery: "primary_fallback",
          fallbackReason: "dedicated down 1",
          settlementStatus: "queued",
          settledAt: null,
        },
      );
      memoryStore.recordTriggerRun(
        {
          runId: histManualRunId,
          botId,
          source: "manual",
          triggerId: "check-x",
          status: "queued",
          summary: "Historical manual fallback",
          delivery: "primary_fallback",
          fallbackReason: "dedicated down 2",
          createdAt: new Date(t0 + 500).toISOString(),
        },
        {
          threadId: primaryThreadId,
          threadTitle: "Primary",
          agentId: primaryAgentId,
          delivery: "primary_fallback",
          fallbackReason: "dedicated down 2",
          settlementStatus: "queued",
          settledAt: null,
        },
      );
      runtime.registerActiveRunTarget(primaryThreadId, primaryAgentId);

      const emittedManualPrompt =
        "[from @jerry] [Manual Run · Check X] [FALLBACK · 专属线程创建失败，本次回落主线程: dedicated down 2] Run X";
      expect(parseLeadingTriggerPromptTag(emittedManualPrompt)).toEqual({
        kind: "manual",
        name: "Check X",
      });

      const settleManual = await runtime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: primaryAgentId,
        threadId: primaryThreadId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: emittedManualPrompt,
        resultSummary: "Manual fallback completed",
        nowMs: t0 + 1500,
      });
      expect(settleManual).toEqual({ settledRunId: histManualRunId, notified: false });
      expect(notifySpy).not.toHaveBeenCalled();
      const trackedManual = memoryStore.getTriggerRunTracking(histManualRunId)!;
      expect(trackedManual.source).toBe("manual");
      expect(trackedManual.delivery).toBe("primary_fallback");
      expect(trackedManual.fallbackReason).toBe("dedicated down 2");
      expect(trackedManual.settlementStatus).toBe("completed");
      expect(trackedManual.settledAt).toBeTruthy();
      expect(trackedManual.notifiedAt).toBeNull();

      // Concurrent scheduled fallback run must remain unsettled
      expect(memoryStore.getTriggerRunTracking(histSchedRunId)?.settledAt).toBeNull();

      // Subsequent scheduled fallback turn settles the scheduled run and notifies once
      const emittedSchedPrompt =
        "[Scheduled: Check X] [FALLBACK · 专属线程创建失败，本次回落主线程: dedicated down 1] Run X";
      const settleSched = await runtime.handleScheduledRunTurnAfter({
        botId,
        botAgentId: primaryAgentId,
        threadId: primaryThreadId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        promptText: emittedSchedPrompt,
        resultSummary: "Scheduled fallback completed",
        nowMs: t0 + 2500,
      });
      expect(settleSched).toEqual({ settledRunId: histSchedRunId, notified: true });
      expect(notifySpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("sweeps task-completed human threads with cooldown, pause guardrails, fail-closed agents.list, audit, and Revision 2b probe safety", async () => {
    const oldIso = "2026-12-18T00:00:00.000Z";
    const recentIso = "2026-12-19T22:00:00.000Z";
    const nowMs = Date.parse("2026-12-20T00:00:00.000Z");

    const hostPolicies = {
      enforceWorktreeOnCreate: true,
      botThreadTaskAutoArchiveHours: 24,
    };
    const sweepRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      usageLedger,
      botNotifier,
      getPolicies: () => hostPolicies,
      getScheduler: () => scheduler,
    });

    await sweepRuntime.createBot(
      {
        id: "sweep-bot",
        name: "Sweep Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    await sweepRuntime.createBot(
      {
        id: "disabled-bot",
        name: "Disabled Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        guardrails: {
          ...botStore.getBot("sweep-bot")!.guardrails,
          taskAutoArchiveHours: 0,
        },
      },
      mockPaseo,
    );

    const addThr = (
      threadId: string,
      botId: string,
      opts: Partial<{
        isPrimary: boolean;
        pinnedAt: string | null;
        lastActivityAt: string;
        lastTurnAsksUser: boolean;
        archivedAt: string | null;
        archivedReason: "tasks_completed" | "user" | "paseo_archived" | null;
      }> = {},
    ) => {
      memoryStore.upsertThread({
        threadId,
        botId,
        agentId: `ag_${threadId}`,
        title: threadId,
        isPrimary: opts.isPrimary ?? false,
        kind: "human",
        titleSource: "user",
        createdByMemberId: "jerry",
        createdAt: oldIso,
        lastActivityAt: opts.lastActivityAt ?? oldIso,
        pinnedAt: opts.pinnedAt ?? null,
        lastTurnAsksUser: opts.lastTurnAsksUser ?? false,
        archivedAt: opts.archivedAt ?? null,
        archivedReason: opts.archivedReason ?? null,
      });
    };

    const addDoneTask = (threadId: string, botId: string, ts: string) => {
      const task = memoryStore.createTask({
        title: `Task for ${threadId}`,
        status: "done",
        ownerBotId: botId,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: threadId,
        eventActorKind: "member",
        eventActorId: "jerry",
      });
      const db = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
      db.prepare(`UPDATE bot_tasks SET updated_at = ?, completed_at = ? WHERE task_id = ?`).run(
        ts,
        ts,
        task.taskId,
      );
      db.close();
      return task;
    };

    addThr("thr_ready_due", "sweep-bot");
    addDoneTask("thr_ready_due", "sweep-bot", oldIso);

    addThr("thr_zero", "sweep-bot");
    addThr("thr_pri", "sweep-bot", { isPrimary: true });
    addDoneTask("thr_pri", "sweep-bot", oldIso);
    addThr("thr_pinned", "sweep-bot", { pinnedAt: oldIso });
    addDoneTask("thr_pinned", "sweep-bot", oldIso);
    addThr("thr_cooldown_task", "sweep-bot");
    addDoneTask("thr_cooldown_task", "sweep-bot", recentIso);
    addThr("thr_cooldown_thr", "sweep-bot", { lastActivityAt: recentIso });
    addDoneTask("thr_cooldown_thr", "sweep-bot", oldIso);
    addThr("thr_running", "sweep-bot");
    addDoneTask("thr_running", "sweep-bot", oldIso);
    addThr("thr_waiting", "sweep-bot");
    addDoneTask("thr_waiting", "sweep-bot", oldIso);
    addThr("thr_perm", "sweep-bot");
    addDoneTask("thr_perm", "sweep-bot", oldIso);
    addThr("thr_attn", "sweep-bot");
    addDoneTask("thr_attn", "sweep-bot", oldIso);
    addThr("thr_asks", "sweep-bot", { lastTurnAsksUser: true });
    addDoneTask("thr_asks", "sweep-bot", oldIso);
    addThr("thr_out_del", "sweep-bot");
    addDoneTask("thr_out_del", "sweep-bot", oldIso);
    addThr("thr_dispatch", "sweep-bot");
    addDoneTask("thr_dispatch", "sweep-bot", oldIso);
    addThr("thr_bot_off", "disabled-bot");
    addDoneTask("thr_bot_off", "disabled-bot", oldIso);

    memoryStore.createDelegation({
      delegationId: "del_out_active",
      callerAgentId: "ag_thr_out_del",
      callerWorkspaceId: null,
      callerTitle: "Caller",
      botId: "disabled-bot",
      botName: "Disabled Bot",
      botThreadId: "thr_bot_off",
      botAgentId: "ag_other_del",
      actorMemberId: "jerry",
      taskSummary: "Active outbound delegation",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      createdAt: oldIso,
      updatedAt: oldIso,
      completedAt: null,
    });
    memoryStore.createBotDispatch({
      dispatchId: "dsp_running_1",
      sourceBotId: "sweep-bot",
      sourceThreadId: "thr_dispatch",
      targetAgentId: "ag_worker_dsp",
      workspaceId: "ws-1",
      action: "create",
      notifyOnComplete: true,
      createdAt: oldIso,
    });

    const archiveAgentCalls: string[] = [];
    const liveEntries = [
      { id: "ag_thr_ready_due", status: "idle", archivedAt: null },
      { id: "ag_thr_running", status: "running", archivedAt: null },
      { id: "ag_thr_waiting", status: "idle", waitingOn: 1, archivedAt: null },
      {
        id: "ag_thr_perm",
        status: "idle",
        pendingPermissions: [{ id: "p1" }],
        archivedAt: null,
      },
      { id: "ag_thr_attn", status: "idle", requiresAttention: true, archivedAt: null },
    ];

    let replacementSeq = 0;
    const sweepPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: `ag_sweep_repl_${++replacementSeq}` }),
        list: async () => ({
          entries: liveEntries,
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: (agentId: string) => ({
          send: async () => {},
          archive: async () => {
            archiveAgentCalls.push(agentId);
            return { archivedAt: new Date(nowMs).toISOString() };
          },
          refresh: async () => ({ agent: { id: agentId, status: "idle", archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    // Fail-closed: agents.list failure skips sweep without archiving anything
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const brokenPaseo = {
        agents: {
          list: async () => {
            throw new Error("daemon unavailable");
          },
        },
      } as unknown as PluginHookContext["paseo"];
      expect(await sweepRuntime.sweepTaskCompletedHumanThreads(brokenPaseo, nowMs)).toEqual({
        archivedThreadIds: [],
      });
      expect(memoryStore.getThread("thr_ready_due")?.archivedAt).toBeNull();

      // Normal sweep archives ONLY thr_ready_due, syncs host agent archive, and flips terminal archivedReason to paseo_archived
      const res = await sweepRuntime.sweepTaskCompletedHumanThreads(sweepPaseo, nowMs);
      expect(res.archivedThreadIds).toEqual(["thr_ready_due"]);
      expect(archiveAgentCalls).toEqual(["ag_thr_ready_due"]);
      expect(memoryStore.getThread("thr_ready_due")?.archivedReason).toBe("paseo_archived");
      expect(memoryStore.getThreadHostArchivedAt("thr_ready_due")).not.toBeNull();
      for (const keepActive of [
        "thr_zero",
        "thr_pri",
        "thr_pinned",
        "thr_cooldown_task",
        "thr_cooldown_thr",
        "thr_running",
        "thr_waiting",
        "thr_perm",
        "thr_attn",
        "thr_asks",
        "thr_out_del",
        "thr_dispatch",
        "thr_bot_off",
      ]) {
        expect(
          memoryStore.getThread(keepActive)?.archivedAt,
          `${keepActive} must stay active`,
        ).toBeNull();
      }

      // Audit event written with cooldownBaseAt
      const audits = usageLedger.queryAuditEvents({
        category: "workspace_lifecycle",
        limit: 20,
      }).events;
      const autoAudit = audits.find((a) => a.action === "bot.thread.auto_archived_tasks_completed");
      expect(autoAudit).toBeDefined();
      expect(JSON.parse(autoAudit!.detail!)).toMatchObject({
        botId: "sweep-bot",
        cooldownHours: 24,
        archivedThreadIds: ["thr_ready_due"],
        cooldownBaseAtByThreadId: { thr_ready_due: oldIso },
      });

      // evaluateThreadsAndRuntimeStatus surfaces taskSummary pause reasons & readyToArchive
      const summary = (await sweepRuntime.listBots("jerry", sweepPaseo)).bots.find(
        (b) => b.bot.id === "sweep-bot",
      )!;
      const byId = new Map(summary.threads.map((t) => [t.threadId, t]));
      expect(byId.get("thr_zero")?.taskSummary).toBeUndefined();
      expect(byId.get("thr_asks")?.taskSummary?.readyToArchive).toBe(true);
      expect(byId.get("thr_asks")?.taskSummary?.autoArchivePausedReason).toBe("asks_user");
      expect(byId.get("thr_running")?.taskSummary?.autoArchivePausedReason).toBe("running");
      expect(byId.get("thr_waiting")?.taskSummary?.autoArchivePausedReason).toBe("waiting_on");
      expect(byId.get("thr_perm")?.taskSummary?.autoArchivePausedReason).toBe("pending_permission");
      expect(byId.get("thr_attn")?.taskSummary?.autoArchivePausedReason).toBe("requires_attention");
      expect(byId.get("thr_out_del")?.taskSummary?.autoArchivePausedReason).toBe(
        "active_delegation",
      );
      expect(byId.get("thr_dispatch")?.taskSummary?.autoArchivePausedReason).toBe(
        "active_delegation",
      );

      // Revision 2b: transient_error and unavailable NEVER flip archived_reason to paseo_archived
      // Reset thread back to soft-archived tasks_completed (before host archive completed) to test reopen paths.
      memoryStore.setThreadArchived("thr_ready_due", false, "user", oldIso);
      memoryStore.setThreadArchived("thr_ready_due", true, "tasks_completed", oldIso);
      const transientPaseo = {
        agents: {
          ref: () => ({
            send: async () => {},
            refresh: async () => {
              throw new Error("socket hang up");
            },
          }),
        },
      } as unknown as PluginHookContext["paseo"];
      await expect(
        sweepRuntime.sendMessage(
          {
            botId: "sweep-bot",
            threadId: "thr_ready_due",
            actorMemberId: "jerry",
            text: "Hello again",
          },
          transientPaseo,
        ),
      ).rejects.toThrow(/unable to verify paseo agent status/i);
      expect(memoryStore.getThread("thr_ready_due")?.archivedReason).toBe("tasks_completed");

      const sysTransient = await sweepRuntime.reopenThreadIfSoftArchived({
        threadIds: ["thr_ready_due"],
        allowedReasons: ["tasks_completed"],
        mode: "system",
        paseo: { agents: { ref: () => ({}) } } as unknown as PluginHookContext["paseo"],
      });
      expect(sysTransient).toEqual({
        reopenedThreadIds: [],
        reopenedBotIds: [],
        paseoArchivedThreadIds: [],
      });
      expect(memoryStore.getThread("thr_ready_due")?.archivedReason).toBe("tasks_completed");

      // confirmed_alive reopens via sendMessage
      const aliveRes = await sweepRuntime.sendMessage(
        {
          botId: "sweep-bot",
          threadId: "thr_ready_due",
          actorMemberId: "jerry",
          text: "Back in business",
        },
        sweepPaseo,
      );
      expect(aliveRes.threadId).toBe("thr_ready_due");
      expect(memoryStore.getThread("thr_ready_due")?.archivedAt).toBeNull();

      // confirmed_dead flips archived_reason to paseo_archived and rejects reopen
      memoryStore.setThreadArchived("thr_ready_due", true, "tasks_completed", oldIso);
      const deadPaseo = {
        agents: {
          ref: () => ({
            send: async () => {},
            refresh: async () => ({
              agent: { id: "ag_thr_ready_due", archivedAt: "2026-12-20T01:00:00.000Z" },
            }),
          }),
        },
      } as unknown as PluginHookContext["paseo"];
      await expect(
        sweepRuntime.sendMessage(
          {
            botId: "sweep-bot",
            threadId: "thr_ready_due",
            actorMemberId: "jerry",
            text: "Should fail",
          },
          deadPaseo,
        ),
      ).rejects.toThrow(/paseo agent was archived/i);
      expect(memoryStore.getThread("thr_ready_due")?.archivedReason).toBe("paseo_archived");

      // Implicit dispatch fallback on user-archived thread does NOT reopen user-archived thread
      // and spawns a dedicated non-primary human thread (never falling back to primary)
      addThr("thr_user_impl", "sweep-bot", {
        archivedAt: oldIso,
        archivedReason: "user",
      });
      const sweepPrimaryId = memoryStore
        .listThreads("sweep-bot")
        .find((t) => t.isPrimary)?.threadId;
      const implRes = await sweepRuntime.sendMessage(
        {
          botId: "sweep-bot",
          threadId: "thr_user_impl",
          actorMemberId: "jerry",
          text: "Implicit dispatch",
          allowArchivedFallback: true,
          fallbackThreadTitle: "Follow-up Task",
        },
        sweepPaseo,
      );
      expect(implRes.threadId).not.toBe("thr_user_impl");
      expect(implRes.threadId).not.toBe(sweepPrimaryId);
      const replThr = memoryStore.getThread(implRes.threadId)!;
      expect(replThr.isPrimary).toBe(false);
      expect(replThr.kind).toBe("human");
      expect(replThr.title).toBe("Follow-up Task");
      expect(memoryStore.getThread("thr_user_impl")?.archivedReason).toBe("user");

      // Replacement thread creation failure throws loudly instead of falling back to primary
      const brokenCreatePaseo = {
        providers: {
          snapshot: async () => ({
            entries: [
              { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
            ],
          }),
        },
        agents: {
          create: async () => ({}),
          ref: () => ({ send: async () => {} }),
        },
      } as unknown as PluginHookContext["paseo"];
      await expect(
        sweepRuntime.sendMessage(
          {
            botId: "sweep-bot",
            threadId: "thr_user_impl",
            actorMemberId: "jerry",
            text: "Should fail",
            allowArchivedFallback: true,
            fallbackThreadTitle: "Broken Task",
          },
          brokenCreatePaseo,
        ),
      ).rejects.toThrow(/returned no agent ID/i);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("H3: paginates past >200 older zero-task and paused threads so later due threads still soft-archive", async () => {
    const nowMs = Date.parse("2026-12-20T00:00:00.000Z");
    const baseMs = Date.parse("2026-12-10T00:00:00.000Z");
    const sweepRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      usageLedger,
      botNotifier,
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        botThreadTaskAutoArchiveHours: 24,
      }),
      getScheduler: () => scheduler,
    });
    await sweepRuntime.createBot(
      {
        id: "h3-bot",
        name: "H3 Sweep Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );

    const makeIso = (offsetMinutes: number) =>
      new Date(baseMs + offsetMinutes * 60_000).toISOString();

    // 220 older zero-task human threads (filtered out by SQL EXISTS)
    for (let i = 0; i < 220; i += 1) {
      const ts = makeIso(i);
      memoryStore.upsertThread({
        threadId: `thr_h3_zero_${String(i).padStart(3, "0")}`,
        botId: "h3-bot",
        agentId: `ag_h3_zero_${i}`,
        title: `Zero ${i}`,
        isPrimary: false,
        kind: "human",
        titleSource: "user",
        createdByMemberId: "jerry",
        createdAt: ts,
        lastActivityAt: ts,
      });
    }

    // 210 older paused human threads (have completed task, but asks_user guardrail pauses them)
    for (let i = 0; i < 210; i += 1) {
      const ts = makeIso(1000 + i);
      const tid = `thr_h3_paused_${String(i).padStart(3, "0")}`;
      memoryStore.upsertThread({
        threadId: tid,
        botId: "h3-bot",
        agentId: `ag_h3_paused_${i}`,
        title: `Paused ${i}`,
        isPrimary: false,
        kind: "human",
        titleSource: "user",
        createdByMemberId: "jerry",
        createdAt: ts,
        lastActivityAt: ts,
        lastTurnAsksUser: true,
      });
      const t = memoryStore.createTask({
        title: `Paused task ${i}`,
        status: "done",
        ownerBotId: "h3-bot",
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: tid,
        eventActorKind: "member",
        eventActorId: "jerry",
      });
      const rawDb = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
      rawDb
        .prepare(`UPDATE bot_tasks SET updated_at = ?, completed_at = ? WHERE task_id = ?`)
        .run(ts, ts, t.taskId);
      rawDb.close();
    }

    // One newer due thread sitting behind >200 zero-task AND >200 paused threads
    const dueTs = makeIso(2000);
    memoryStore.upsertThread({
      threadId: "thr_h3_due_tail",
      botId: "h3-bot",
      agentId: "ag_h3_due_tail",
      title: "Due Tail Thread",
      isPrimary: false,
      kind: "human",
      titleSource: "user",
      createdByMemberId: "jerry",
      createdAt: dueTs,
      lastActivityAt: dueTs,
    });
    const dueTask = memoryStore.createTask({
      title: "Due task",
      status: "done",
      ownerBotId: "h3-bot",
      requesterKind: "member",
      requesterId: "jerry",
      sourceThreadId: "thr_h3_due_tail",
      eventActorKind: "member",
      eventActorId: "jerry",
    });
    const rawDueDb = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
    rawDueDb
      .prepare(`UPDATE bot_tasks SET updated_at = ?, completed_at = ? WHERE task_id = ?`)
      .run(dueTs, dueTs, dueTask.taskId);
    rawDueDb.close();

    const h3Paseo = {
      agents: {
        list: async () => ({
          entries: [{ id: "ag_h3_due_tail", status: "idle", archivedAt: null }],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const res = await sweepRuntime.sweepTaskCompletedHumanThreads(h3Paseo, nowMs);
    expect(res.archivedThreadIds).toEqual(["thr_h3_due_tail"]);
    expect(memoryStore.getThread("thr_h3_due_tail")?.archivedReason).toBe("tasks_completed");
    expect(memoryStore.getThread("thr_h3_zero_000")?.archivedAt).toBeNull();
    expect(memoryStore.getThread("thr_h3_paused_000")?.archivedAt).toBeNull();
  });

  it("enqueues and runs schedules normally for hidden background bots", async () => {
    await runtime.createBot(
      {
        id: "harness-curator-bg",
        name: "Harness Curator",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        hidden: true,
        schedules: [
          {
            id: "nightly-audit",
            name: "Nightly Audit",
            kind: "cron",
            intervalMinutes: 60,
            cronExpr: "0 9 * * 1-5",
            prompt: "Run nightly harness audit",
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );

    const t0900 = new Date(2026, 11, 14, 9, 0, 10, 0).getTime();
    const runs = await scheduler.tick(mockPaseo, t0900);
    expect(runs.some((r) => r.botId === "harness-curator-bg" && r.status === "queued")).toBe(true);
    expect(sentPrompts.some((p) => p.includes("Run nightly harness audit"))).toBe(true);
  });

  it("routes event subscriptions to deterministic thr_evt_ dedicated threads by default, honors threadMode='primary', preserves cooldownKey, and uses per-thread skip on tick()", async () => {
    // Schema & pure helpers
    const parsedLegacy = BotEventSubscriptionSchema.parse({
      id: "legacy-sub",
      eventKind: "turn.failed",
      promptTemplate: "Check {summary}",
    });
    expect(parsedLegacy.threadMode).toBeUndefined();
    expect(parsedLegacy.threadRotation).toBeUndefined();
    const parsedDaily = BotEventSubscriptionSchema.parse({
      id: "daily-sub",
      eventKind: "turn.pr_created",
      promptTemplate: "Check {summary}",
      threadRotation: "daily",
    });
    expect(parsedDaily.threadRotation).toBe("daily");
    const parsedInvalidRot = BotEventSubscriptionSchema.parse({
      id: "bad-rot-sub",
      eventKind: "turn.pr_created",
      promptTemplate: "Check {summary}",
      threadRotation: "weekly",
    });
    expect(parsedInvalidRot.threadRotation).toBe("none");
    const evtIdA = computeDedicatedEventThreadId("evt-bot", "sub-a");
    const evtIdB = computeDedicatedEventThreadId("evt-bot", "sub-b");
    expect(evtIdA).toBe(computeDedicatedEventThreadId("evt-bot", "sub-a"));
    expect(evtIdA.startsWith("thr_evt_")).toBe(true);
    expect(evtIdA).not.toBe(evtIdB);
    const evtDaily1 = computeDailyEventThreadId("evt-bot", "sub-a", "2026-12-26");
    const evtDaily2 = computeDailyEventThreadId("evt-bot", "sub-a", "2026-12-27");
    expect(evtDaily1).toBe(computeDailyEventThreadId("evt-bot", "sub-a", "2026-12-26"));
    expect(evtDaily1.startsWith("thr_evt_")).toBe(true);
    expect(evtDaily1).not.toBe(evtDaily2);
    expect(evtDaily1).not.toBe(evtIdA);
    expect(resolveBotThreadKind({ threadId: evtIdA, title: "Plain" })).toBe("schedule");
    expect(resolveBotThreadKind({ threadId: "thr_x", title: "Event · sub-a (turn.failed)" })).toBe(
      "schedule",
    );

    const sentByAgent = new Map<string, string[]>();
    const liveAgents = new Map<string, Record<string, unknown>>();
    let agentSeq = 0;
    const evtPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          const id = `ag_evt_${++agentSeq}`;
          liveAgents.set(id, {
            id,
            status: "idle",
            pendingPermissions: [],
            waitingOn: 0,
            localWaitingOn: 0,
            backgroundWork: { count: 0 },
          });
          return { id };
        },
        list: async () => ({
          entries: Array.from(liveAgents.values()),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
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

    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      getPaseo: () => evtPaseo,
    });
    let evtScheduler!: BotScheduler;
    const evtRuntime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      usageLedger,
      botNotifier,
      getScheduler: () => evtScheduler,
    });
    evtScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: evtRuntime,
      botTaskService: taskService,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });

    try {
      const created = await evtRuntime.createBot(
        {
          id: "evt-iso-bot",
          name: "Event Iso Bot",
          templateId: "ops",
          scope: "team",
          actorMemberId: "jerry",
          guardrails: {
            dailyBudgetUsd: 0,
            maxAutoRunsPerHour: 20,
            eventCooldownSec: 120,
            writePolicy: "auto",
            allowedProjectKeys: [],
            pausedByGuardrail: false,
            taskReconcileGraceMinutes: 10,
            unattendedChildModeGuard: "coerce",
          },
          eventSubscriptions: [
            {
              id: "sub-ded",
              eventKind: "turn.failed",
              promptTemplate: "Ded {summary}",
              enabled: true,
            },
            {
              id: "sub-pri",
              eventKind: "handoff.claim",
              promptTemplate: "Pri {summary}",
              threadMode: "primary",
              enabled: true,
            },
          ],
        },
        evtPaseo,
      );
      const primaryThread = created.summary.threads[0]!;
      liveAgents.set(primaryThread.agentId, {
        id: primaryThread.agentId,
        status: "idle",
        pendingPermissions: [],
        waitingOn: 0,
        localWaitingOn: 0,
        backgroundWork: { count: 0 },
      });

      const t0 = Date.parse("2026-12-20T10:00:00.000Z");
      // 1. Default event subscription routes to deterministic thr_evt_ thread, never primary
      const dedRuns = await evtScheduler.handlePluginEvent(
        { kind: "turn.failed", hostId: "m4", workspaceId: "ws_1", summary: "Boom" },
        evtPaseo,
        t0,
      );
      const expectedEvtThreadId = computeDedicatedEventThreadId("evt-iso-bot", "sub-ded");
      expect(dedRuns[0]?.status).toBe("queued");
      expect(dedRuns[0]?.delivery).toBe("dedicated");
      expect(dedRuns[0]?.threadId).toBe(expectedEvtThreadId);
      const evtThread = memoryStore.getThread(expectedEvtThreadId)!;
      expect(evtThread).toBeDefined();
      expect(evtThread.isPrimary).toBe(false);
      expect(evtThread.kind).toBe("schedule");
      expect(evtThread.title).toBe("Event · sub-ded (turn.failed)");
      expect(sentByAgent.get(evtThread.agentId)).toEqual(["[Event: turn.failed] Ded Boom"]);
      expect(sentByAgent.get(primaryThread.agentId)).toBeUndefined();

      // cooldownKey persisted on queued row
      const dedDup = await evtScheduler.handlePluginEvent(
        { kind: "turn.failed", hostId: "m4", workspaceId: "ws_1", summary: "Boom again" },
        evtPaseo,
        t0 + 10_000,
      );
      expect(dedDup[0]?.status).toBe("skipped_cooldown");

      // 2. Explicit threadMode='primary' delivers to primary thread
      const priRuns = await evtScheduler.handlePluginEvent(
        { kind: "handoff.claim", hostId: "m4", workspaceId: "ws_2", summary: "Claimed" },
        evtPaseo,
        t0 + 20_000,
      );
      expect(priRuns[0]?.status).toBe("queued");
      expect(priRuns[0]?.delivery).toBe("primary");
      expect(priRuns[0]?.threadId).toBe(primaryThread.threadId);
      expect(sentByAgent.get(primaryThread.agentId)).toEqual([
        "[Event: handoff.claim] Pri Claimed",
      ]);

      // 3. Dedicated event failure preserves cooldownKey, emits in-app warning, never hits primary
      const rawSpy = vi
        .spyOn(evtRuntime, "ensureDedicatedEventThread")
        .mockRejectedValueOnce(new Error("Quota exhausted"));
      const failRuns = await evtScheduler.handlePluginEvent(
        { kind: "turn.failed", hostId: "m4", workspaceId: "ws_fail", summary: "Fail event" },
        evtPaseo,
        t0 + 30_000,
      );
      expect(failRuns[0]?.status).toBe("failed");
      expect(failRuns[0]?.delivery).toBe("dedicated");
      expect(notifications.some((n) => n.title.includes("sub-ded"))).toBe(true);
      expect(sentByAgent.get(primaryThread.agentId)).toHaveLength(1);
      // Verify cooldownKey persisted on the failed row in SQLite
      const checkDb = new DatabaseSync(path.join(botStore.botsRootDir, "bots.sqlite"));
      try {
        const failedRow = checkDb
          .prepare(`SELECT status, cooldown_key FROM bot_trigger_runs WHERE run_id = ?`)
          .get(failRuns[0]!.runId) as { status: string; cooldown_key: string | null } | undefined;
        expect(failedRow).toEqual({ status: "failed", cooldown_key: "ws:ws_fail" });
      } finally {
        checkDb.close();
      }
      rawSpy.mockRestore();

      // 4. getBotInbox prefers persisted run.threadId and falls back to thr_evt_ for legacy rows without thread_id
      const legacyRunId = "run_legacy_evt_no_tid";
      memoryStore.recordTriggerRun(
        {
          runId: legacyRunId,
          botId: "evt-iso-bot",
          source: "event",
          triggerId: "sub-ded",
          status: "queued",
          summary: "Legacy event run",
          createdAt: new Date(t0 + 40_000).toISOString(),
        },
        { cooldownKey: "ws:legacy" },
      );
      const dateSpy = vi.spyOn(Date, "now").mockReturnValue(t0 + 50_000);
      try {
        const inbox = await evtRuntime.getBotInbox(
          { actorMemberId: "jerry", sinceHours: 24 },
          evtPaseo,
        );
        expect(inbox.activities.find((a) => a.triggerRunId === dedRuns[0]!.runId)?.threadId).toBe(
          expectedEvtThreadId,
        );
        expect(inbox.activities.find((a) => a.triggerRunId === legacyRunId)?.threadId).toBe(
          expectedEvtThreadId,
        );
      } finally {
        dateSpy.mockRestore();
      }

      // 5. tick() flushBufferedEvents adds run.threadId to wokenThreadIds (NOT wokenBotIds),
      //    so idle reconciliation on another thread of the same bot still runs!
      const idleHumanId = "thr_evt_other_idle";
      memoryStore.upsertThread({
        threadId: idleHumanId,
        botId: "evt-iso-bot",
        agentId: "ag_evt_other_idle",
        title: "Other Idle Topic",
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: new Date(t0).toISOString(),
        lastActivityAt: new Date(t0).toISOString(),
      });
      liveAgents.set("ag_evt_other_idle", {
        id: "ag_evt_other_idle",
        status: "idle",
        pendingPermissions: [],
        waitingOn: 0,
        localWaitingOn: 0,
        backgroundWork: { count: 0 },
      });
      const recTask = memoryStore.createTask({
        title: "Needs reconcile on sibling thread",
        status: "in_progress",
        ownerBotId: "evt-iso-bot",
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: idleHumanId,
      });
      const termIso = new Date(t0).toISOString();
      memoryStore.addTaskLink({
        taskId: recTask.taskId,
        kind: "agent",
        targetId: "ag_worker_evt_idle",
        relation: "executes",
        label: "worker",
      });
      memoryStore.markTaskLinksTerminalAt("agent", "ag_worker_evt_idle", termIso);
      liveAgents.set("ag_worker_evt_idle", {
        id: "ag_worker_evt_idle",
        status: "idle",
        updatedAt: termIso,
        pendingPermissions: [],
        waitingOn: 0,
        localWaitingOn: 0,
      });
      const dsp = memoryStore.createBotDispatch({
        sourceBotId: "evt-iso-bot",
        sourceThreadId: idleHumanId,
        targetAgentId: "ag_worker_evt_idle",
        workspaceId: "ws_rec",
        action: "create",
        notifyOnComplete: false,
        promptPreview: "worker",
        taskId: recTask.taskId,
      });
      memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
        status: "completed",
        completedAt: termIso,
      });
      await evtScheduler.handlePluginEvent(
        { kind: "turn.failed", hostId: "m4", workspaceId: "ws_buf_1", summary: "Buffered" },
        null,
        t0 + 25 * 60_000,
      );
      const tickRes = await evtScheduler.tick(evtPaseo, t0 + 26 * 60_000);
      expect(
        tickRes.some((r) => r.triggerId === "sub-ded" && r.threadId === expectedEvtThreadId),
      ).toBe(true);
      expect(
        sentByAgent.get("ag_evt_other_idle")?.some((msg) => msg.includes(recTask.taskId)),
      ).toBe(true);
    } finally {
      evtScheduler.dispose();
    }
  });

  it("recovers missing dispatch sourceThreadId from task.sourceThreadId or active same-bot origin link, and fails closed otherwise", async () => {
    const sentByAgent = new Map<string, string[]>();
    const unavailableEvents: Array<{ dispatchId: string; reason: string }> = [];
    const cbPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: "ag_cb_primary" }),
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
        id: "cb-recover-bot",
        name: "CB Recover Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      cbPaseo,
    );
    const botId = created.summary.bot.id;
    const primaryAgentId = created.summary.bot.primaryAgentId!;

    const nowIso = "2026-12-20T12:00:00.000Z";
    const mkThread = (threadId: string, ownerBotId: string, archivedAt: string | null = null) => {
      memoryStore.upsertThread({
        threadId,
        botId: ownerBotId,
        agentId: `ag_${threadId}`,
        title: threadId,
        isPrimary: false,
        kind: "human",
        createdByMemberId: "jerry",
        createdAt: nowIso,
        lastActivityAt: nowIso,
        archivedAt,
        archivedReason: archivedAt ? "user" : null,
      });
    };
    mkThread("thr_cb_task_src", botId);
    mkThread("thr_cb_origin_arch", botId, nowIso);
    mkThread("thr_cb_origin_other_bot", "other-bot");
    mkThread("thr_cb_origin_live", botId);

    runtime.setDispatchWakeupHooks({
      onUnavailable: (dsp, reason) => {
        unavailableEvents.push({ dispatchId: dsp.dispatchId, reason });
      },
    });
    try {
      // 1. Turn-after recovers from task.sourceThreadId
      const task1 = memoryStore.createTask({
        title: "Recover via sourceThreadId",
        status: "in_progress",
        ownerBotId: botId,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: "thr_cb_task_src",
      });
      const dsp1 = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: null,
        targetAgentId: "ag_w_cb_1",
        workspaceId: "ws_cb",
        action: "create",
        notifyOnComplete: true,
        taskId: task1.taskId,
        createdAt: nowIso,
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: dsp1.targetAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Recovered 1",
        paseo: cbPaseo,
      });
      expect(sentByAgent.get("ag_thr_cb_task_src")?.some((t) => t.includes(dsp1.dispatchId))).toBe(
        true,
      );
      expect(sentByAgent.get(primaryAgentId)).toBeUndefined();

      // 2. Closed callback skips archived & cross-bot origin links and recovers active same-bot origin link
      const task2 = memoryStore.createTask({
        title: "Recover via origin link",
        status: "in_progress",
        ownerBotId: botId,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: null,
      });
      memoryStore.addTaskLink({
        taskId: task2.taskId,
        kind: "thread",
        targetId: "thr_cb_origin_arch",
        relation: "origin",
        label: "Archived",
      });
      memoryStore.addTaskLink({
        taskId: task2.taskId,
        kind: "thread",
        targetId: "thr_cb_origin_other_bot",
        relation: "origin",
        label: "Other bot",
      });
      memoryStore.addTaskLink({
        taskId: task2.taskId,
        kind: "thread",
        targetId: "thr_cb_origin_live",
        relation: "origin",
        label: "Live origin",
      });
      const dsp2 = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: null,
        targetAgentId: "ag_w_cb_2",
        workspaceId: "ws_cb",
        action: "create",
        notifyOnComplete: true,
        taskId: task2.taskId,
        createdAt: nowIso,
      });
      await runtime.handleDispatchedAgentClosedOrArchived(dsp2.targetAgentId, cbPaseo);
      expect(
        sentByAgent.get("ag_thr_cb_origin_live")?.some((t) => t.includes(dsp2.dispatchId)),
      ).toBe(true);
      expect(sentByAgent.get("ag_thr_cb_origin_arch")).toBeUndefined();
      expect(sentByAgent.get("ag_thr_cb_origin_other_bot")).toBeUndefined();
      expect(sentByAgent.get(primaryAgentId)).toBeUndefined();

      // 3. Missing recoverable thread fails closed on BOTH turn-after and closed callbacks
      const dspMissTurn = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: null,
        targetAgentId: "ag_w_cb_miss_1",
        workspaceId: "ws_cb",
        action: "create",
        notifyOnComplete: true,
        createdAt: nowIso,
      });
      const dspMissClose = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: null,
        targetAgentId: "ag_w_cb_miss_2",
        workspaceId: "ws_cb",
        action: "create",
        notifyOnComplete: true,
        createdAt: nowIso,
      });
      await runtime.handleDispatchedAgentTurnAfter({
        agentId: dspMissTurn.targetAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultSummary: "Should fail closed",
        paseo: cbPaseo,
      });
      await runtime.handleDispatchedAgentClosedOrArchived(dspMissClose.targetAgentId, cbPaseo);

      expect(sentByAgent.get(primaryAgentId)).toBeUndefined();
      expect(
        memoryStore
          .listTriggerRuns(botId, 20)
          .some(
            (r) => r.triggerId === `dispatch:${dspMissTurn.dispatchId}` && r.status === "failed",
          ),
      ).toBe(true);
      expect(
        memoryStore
          .listTriggerRuns(botId, 20)
          .some(
            (r) => r.triggerId === `dispatch:${dspMissClose.dispatchId}` && r.status === "failed",
          ),
      ).toBe(true);
      expect(notifications.some((n) => n.title.includes(dspMissTurn.dispatchId))).toBe(true);
      expect(notifications.some((n) => n.title.includes(dspMissClose.dispatchId))).toBe(true);
      expect(unavailableEvents.map((e) => e.dispatchId)).toEqual(
        expect.arrayContaining([dspMissTurn.dispatchId, dspMissClose.dispatchId]),
      );
    } finally {
      runtime.setDispatchWakeupHooks(null);
    }
  });

  it("never falls back to primary in collectIdleReconcileCandidates and supports ad-hoc dedicated periodic-learning runs", async () => {
    const liveAgents = new Map<string, Record<string, unknown>>();
    const sentByAgent = new Map<string, string[]>();
    let seq = 0;
    let failCreate = false;
    const localPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => {
          if (failCreate) return {};
          const id = `ag_s4_${++seq}`;
          liveAgents.set(id, {
            id,
            status: "idle",
            pendingPermissions: [],
            waitingOn: 0,
            localWaitingOn: 0,
            backgroundWork: { count: 0 },
          });
          return { id };
        },
        list: async () => ({
          entries: Array.from(liveAgents.values()),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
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

    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      getPaseo: () => localPaseo,
    });

    const botRes = await runtime.createBot(
      {
        id: "stage4-bot",
        name: "Stage 4 Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        guardrails: {
          dailyBudgetUsd: 0,
          maxAutoRunsPerHour: 20,
          eventCooldownSec: 0,
          writePolicy: "auto",
          allowedProjectKeys: [],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      },
      localPaseo,
    );
    const botId = botRes.summary.bot.id;
    const primaryThread = botRes.summary.threads[0]!;
    const tBase = Date.parse("2026-12-20T10:00:00.000Z");
    const termIso = new Date(tBase).toISOString();

    const originThr = "thr_s4_origin";
    const archThr = "thr_s4_arch";
    memoryStore.upsertThread({
      threadId: originThr,
      botId,
      agentId: "ag_s4_origin",
      title: "Origin Topic",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: termIso,
      lastActivityAt: termIso,
    });
    memoryStore.upsertThread({
      threadId: archThr,
      botId,
      agentId: "ag_s4_arch",
      title: "Archived Origin",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: termIso,
      lastActivityAt: termIso,
      archivedAt: termIso,
      archivedReason: "user",
    });
    memoryStore.upsertThread({
      threadId: "thr_s4_other_bot",
      botId: "other-bot",
      agentId: "ag_s4_other_bot",
      title: "Other Bot Topic",
      isPrimary: false,
      kind: "human",
      createdByMemberId: "jerry",
      createdAt: termIso,
      lastActivityAt: termIso,
    });
    liveAgents.set("ag_s4_origin", {
      id: "ag_s4_origin",
      status: "idle",
      pendingPermissions: [],
      waitingOn: 0,
      localWaitingOn: 0,
      backgroundWork: { count: 0 },
    });

    const addDoneWorkerTask = (opts: {
      title: string;
      agentId: string;
      originLinks?: string[];
    }) => {
      const task = memoryStore.createTask({
        title: opts.title,
        status: "in_progress",
        ownerBotId: botId,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: null,
      });
      for (const tid of opts.originLinks ?? []) {
        memoryStore.addTaskLink({
          taskId: task.taskId,
          kind: "thread",
          targetId: tid,
          relation: "origin",
          label: tid,
        });
      }
      memoryStore.addTaskLink({
        taskId: task.taskId,
        kind: "agent",
        targetId: opts.agentId,
        relation: "executes",
        label: opts.title,
      });
      memoryStore.markTaskLinksTerminalAt("agent", opts.agentId, termIso);
      liveAgents.set(opts.agentId, {
        id: opts.agentId,
        status: "idle",
        updatedAt: termIso,
        pendingPermissions: [],
        waitingOn: 0,
        localWaitingOn: 0,
      });
      const dsp = memoryStore.createBotDispatch({
        sourceBotId: botId,
        sourceThreadId: null,
        targetAgentId: opts.agentId,
        workspaceId: "ws_s4",
        action: "create",
        notifyOnComplete: false,
        taskId: task.taskId,
      });
      memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
        status: "completed",
        completedAt: termIso,
      });
      return task;
    };

    // (a) No sourceThreadId and no valid origin link -> skipped (never routed to primary)
    addDoneWorkerTask({ title: "Orphan no origin", agentId: "ag_w_s4_none" });
    addDoneWorkerTask({
      title: "Bad origin only",
      agentId: "ag_w_s4_bad",
      originLinks: [archThr, "thr_s4_other_bot"],
    });
    const taskWithOrigin = addDoneWorkerTask({
      title: "Valid origin link",
      agentId: "ag_w_s4_ok",
      originLinks: [archThr, "thr_s4_other_bot", originThr],
    });
    const batches = await taskService.collectIdleReconcileCandidates({
      paseo: localPaseo,
      nowMs: tBase + 20 * 60_000,
    });
    expect(batches).toHaveLength(1);
    expect(batches[0]?.targetThreadId).toBe(originThr);
    expect(batches[0]?.tasks.map((t) => t.taskId)).toEqual([taskWithOrigin.taskId]);

    // (b) Ad-hoc periodic-learning run without scheduleId routes to dedicated thr_sched_ thread & fails closed
    failCreate = true;
    await expect(
      scheduler.triggerManualRun(
        {
          botId,
          actorMemberId: "jerry",
          prompt: "Run learning now",
          threadMode: "dedicated",
          dedicatedTriggerId: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
          dedicatedTitle: "Periodic Learning Digest",
        },
        localPaseo,
        tBase + 25 * 60_000,
      ),
    ).rejects.toThrow(/returned no agent ID/i);
    expect(sentByAgent.get(primaryThread.agentId)).toBeUndefined();
    expect(notifications.some((n) => n.title.includes("Periodic Learning Digest"))).toBe(true);

    failCreate = false;
    const learnRes = await scheduler.triggerManualRun(
      {
        botId,
        actorMemberId: "jerry",
        prompt: "Run learning now",
        threadMode: "dedicated",
        dedicatedTriggerId: BOT_PERIODIC_LEARNING_SCHEDULE_ID,
        dedicatedTitle: "Periodic Learning Digest",
      },
      localPaseo,
      tBase + 26 * 60_000,
    );
    expect(learnRes.ok).toBe(true);
    expect(learnRes.run.delivery).toBe("dedicated");
    expect(learnRes.run.triggerId).toBe(BOT_PERIODIC_LEARNING_SCHEDULE_ID);
    expect(learnRes.run.threadId?.startsWith("thr_sched_")).toBe(true);
    expect(learnRes.run.threadId).not.toBe(primaryThread.threadId);
    expect(sentByAgent.get(primaryThread.agentId)).toBeUndefined();
    const learnThr = memoryStore.getThread(learnRes.run.threadId!)!;
    const settleLearn = await runtime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: learnThr.agentId,
      threadId: learnThr.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[from @jerry] [Manual Run · Periodic Learning Digest] Run learning now",
      resultSummary: "Learning complete",
      nowMs: tBase + 27 * 60_000,
    });
    expect(settleLearn.settledRunId).toBe(learnRes.run.runId);
  });

  it("rotates dedicated schedule threads for per_run and daily (with timezone rollover) without blocking on archived threads or notifications", async () => {
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    let nextAgentSeq = 1;

    const rotPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      workspaces: {
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        create: async (opts: { name?: string }) => ({
          workspace: {
            id: `ws_rot_${opts.name ?? "bot"}`,
            workspaceDirectory: tmpDir,
          },
        }),
      },
      agents: {
        create: async () => ({ id: `ag_rot_${nextAgentSeq++}` }),
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          id: agentId,
          current: () => ({ id: agentId, status: "idle", metadata: {} }),
          refresh: async () => ({ agent: { id: agentId, status: "idle", metadata: {} } }),
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
            return { ok: true };
          },
          archive: async () => ({ archivedAt: new Date().toISOString() }),
        }),
      },
    } as unknown as NonNullable<Parameters<BotRuntime["createBot"]>[1]>;

    const created = await runtime.createBot(
      {
        name: "Rotator Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        teamSlug: "core",
        enabledBuiltinToolGroups: ["orchestration", "notify"],
        schedules: [
          {
            id: "sched-per-run",
            name: "Per Run Check",
            kind: "interval",
            intervalMinutes: 10,
            prompt: "Check per run",
            threadMode: "dedicated",
            threadRotation: "per_run",
            notifyMemberIds: ["jerry"],
            notifySeverity: "info",
            enabled: true,
          },
          {
            id: "sched-daily",
            name: "Daily Check",
            kind: "interval",
            intervalMinutes: 10,
            timezone: "Asia/Shanghai",
            prompt: "Check daily",
            threadMode: "dedicated",
            threadRotation: "daily",
            notifyMemberIds: ["jerry"],
            notifySeverity: "info",
            enabled: true,
          },
        ],
      },
      rotPaseo,
    );
    const botId = created.summary.bot.id;

    // Tick 1: 2026-12-23T15:50:00Z (2026-12-23 23:50 Asia/Shanghai)
    const t1 = Date.parse("2026-12-23T15:50:00.000Z");
    const runs1 = await scheduler.tick(rotPaseo, t1);
    const perRun1 = runs1.find((r) => r.triggerId === "sched-per-run")!;
    const daily1 = runs1.find((r) => r.triggerId === "sched-daily")!;
    expect(perRun1.status).toBe("queued");
    expect(daily1.status).toBe("queued");
    expect(daily1.threadId).toBeTruthy();
    expect(memoryStore.getThread(daily1.threadId!)?.title).toBe("Auto · Daily Check (2026-12-23)");

    // Settle Tick 1 runs and verify notifications succeed
    const perRun1Thr = memoryStore.getThread(perRun1.threadId!)!;
    const daily1Thr = memoryStore.getThread(daily1.threadId!)!;
    const s1 = await runtime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: perRun1Thr.agentId,
      threadId: perRun1Thr.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[Scheduled: Per Run Check] Check per run",
      resultSummary: "Per run #1 ok",
      nowMs: t1 + 1000,
    });
    expect(s1.settledRunId).toBe(perRun1.runId);
    expect(s1.notified).toBe(true);

    const s2 = await runtime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: daily1Thr.agentId,
      threadId: daily1Thr.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[Scheduled: Daily Check] Check daily",
      resultSummary: "Daily #1 ok",
      nowMs: t1 + 2000,
    });
    expect(s2.settledRunId).toBe(daily1.runId);
    expect(s2.notified).toBe(true);

    // Archive the first per_run thread to ensure archived history does not block future runs/notifications
    await runtime.updateThread(
      { botId, threadId: perRun1Thr.threadId, archived: true, actorMemberId: "jerry" },
      rotPaseo,
    );

    // Tick 2: 2026-12-23T16:05:00Z (2026-12-24 00:05 Asia/Shanghai -> next calendar day)
    const t2 = Date.parse("2026-12-23T16:05:00.000Z");
    const runs2 = await scheduler.tick(rotPaseo, t2);
    const perRun2 = runs2.find((r) => r.triggerId === "sched-per-run")!;
    const daily2 = runs2.find((r) => r.triggerId === "sched-daily")!;
    expect(perRun2.threadId).not.toBe(perRun1.threadId);
    expect(daily2.threadId).not.toBe(daily1.threadId);
    expect(memoryStore.getThread(daily2.threadId!)?.title).toBe("Auto · Daily Check (2026-12-24)");

    // Tick 3: 2026-12-23T16:20:00Z (2026-12-24 00:20 Asia/Shanghai -> same day as Tick 2)
    const t3 = Date.parse("2026-12-23T16:20:00.000Z");
    const runs3 = await scheduler.tick(rotPaseo, t3);
    const perRun3 = runs3.find((r) => r.triggerId === "sched-per-run")!;
    const daily3 = runs3.find((r) => r.triggerId === "sched-daily")!;
    expect(perRun3.threadId).not.toBe(perRun2.threadId);
    expect(daily3.threadId).toBe(daily2.threadId);

    // Settle Tick 2 per_run even after older per_run thread was archived -> notification still succeeds
    const perRun2Thr = memoryStore.getThread(perRun2.threadId!)!;
    const s3 = await runtime.handleScheduledRunTurnAfter({
      botId,
      botAgentId: perRun2Thr.agentId,
      threadId: perRun2Thr.threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[Scheduled: Per Run Check] Check per run",
      resultSummary: "Per run #2 ok",
      nowMs: t2 + 1000,
    });
    expect(s3.settledRunId).toBe(perRun2.runId);
    expect(s3.notified).toBe(true);
    expect(notifications.length).toBeGreaterThanOrEqual(3);
  });

  it("executes dedicated schedule/event when its thread is primary, and skips primary-mode schedule/event fail-closed when 0 primary exists", async () => {
    const sentMessages: Array<{ agentId: string; text: string }> = [];
    let seq = 0;
    const hostPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: `ag_sched_unbind_${++seq}` }),
        list: async () => ({ entries: [], pageInfo: { hasNextPage: false, endCursor: null } }),
        ref: (agentId: string) => ({
          send: async (text: string) => {
            sentMessages.push({ agentId, text });
          },
          setTitle: async () => {},
          refresh: async () => ({ agent: { id: agentId, status: "idle", archivedAt: null } }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const botId = "sched-unbind-bot";
    await runtime.createBot(
      {
        id: botId,
        name: "Sched Unbind Bot",
        templateId: "ops",
        scope: "personal",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "sched-ded",
            name: "Ded Run",
            kind: "interval",
            intervalMinutes: 5,
            prompt: "Dedicated check",
            threadMode: "dedicated",
            enabled: true,
          },
          {
            id: "sched-pri",
            name: "Pri Run",
            kind: "interval",
            intervalMinutes: 5,
            prompt: "Primary check",
            threadMode: "primary",
            enabled: true,
          },
        ],
        eventSubscriptions: [
          {
            id: "evt-ded",
            eventKind: "turn.failed",
            promptTemplate: "Ded evt {{summary}}",
            threadMode: "dedicated",
            enabled: true,
          },
          {
            id: "evt-pri",
            eventKind: "turn.failed",
            promptTemplate: "Pri evt {{summary}}",
            threadMode: "primary",
            enabled: true,
          },
        ],
      },
      hostPaseo,
    );

    const initPrimary = memoryStore.listThreads(botId).find((t) => t.isPrimary)!;
    // Unset initial primary -> 0 primary
    await runtime.updateThread(
      { botId, threadId: initPrimary.threadId, actorMemberId: "jerry", setPrimary: false },
      hostPaseo,
    );

    // Ensure dedicated schedule thread exists and set it as primary
    const dedSchedThr = await runtime.ensureDedicatedScheduleThread(
      botStore.getBot(botId)!,
      botStore.getBot(botId)!.schedules[0]!,
      hostPaseo,
    );
    await runtime.updateThread(
      { botId, threadId: dedSchedThr.threadId, actorMemberId: "jerry", setPrimary: true },
      hostPaseo,
    );
    // Both sched-ded (dedicated) and sched-pri (primary -> routes to dedSchedThr) succeed while dedSchedThr is primary
    const t0 = Date.parse("2026-12-24T01:00:00.000Z");
    const runsWithDedPri = await scheduler.tick(hostPaseo, t0);
    const dedRun = runsWithDedPri.find((r) => r.triggerId === "sched-ded")!;
    expect(dedRun.status).toBe("queued");
    expect(dedRun.delivery).toBe("dedicated");
    const priAtT0 = runsWithDedPri.find((r) => r.triggerId === "sched-pri")!;
    expect(priAtT0.status).toBe("queued");
    expect(priAtT0.delivery).toBe("primary");
    expect(priAtT0.threadId).toBe(dedSchedThr.threadId);
    expect(sentMessages.some((m) => m.agentId === dedSchedThr.agentId)).toBe(true);
    expect(
      sentMessages.some(
        (m) => m.agentId === dedSchedThr.agentId && m.text.includes("Primary check"),
      ),
    ).toBe(true);

    // Clear primary -> 0 primary
    await runtime.updateThread(
      { botId, threadId: dedSchedThr.threadId, actorMemberId: "jerry", setPrimary: false },
      hostPaseo,
    );
    const sentCountBeforeFail = sentMessages.length;
    const t1 = Date.parse("2026-12-24T01:05:00.000Z");
    const runsZeroPri = await scheduler.tick(hostPaseo, t1);
    const priFailed = runsZeroPri.find((r) => r.triggerId === "sched-pri")!;
    expect(priFailed.status).toBe("failed");
    expect(priFailed.summary).toMatch(/primary|dedicated/i);

    const evtRuns = await scheduler.handlePluginEvent(
      {
        hostId: "m4",
        kind: "turn.failed",
        summary: "boom",
        entityKey: "turn-1",
      },
      hostPaseo,
      t1,
    );
    const evtDedRun = evtRuns.find((r) => r.triggerId === "evt-ded")!;
    const evtPriRun = evtRuns.find((r) => r.triggerId === "evt-pri")!;
    expect(evtDedRun.status).toBe("queued");
    expect(evtPriRun.status).toBe("failed");
    expect(evtPriRun.summary).toMatch(/primary|dedicated/i);
    // Neither sched-pri nor evt-pri sent to initPrimary
    expect(sentMessages.filter((m) => m.agentId === initPrimary.agentId)).toHaveLength(0);
    expect(sentMessages.length).toBe(sentCountBeforeFail + 2); // sched-ded + evt-ded only
  });

  it("coalesces same-thread queued trigger runs on completion and idle close without masking genuine failures", async () => {
    const notifySpy = vi.spyOn(botNotifier, "notifyTeammates");
    await runtime.createBot(
      {
        id: "ci-watch-bot",
        name: "CI Watch Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
        schedules: [
          {
            id: "ci-watch",
            name: "CI Watch",
            kind: "interval",
            intervalMinutes: 15,
            prompt: "Check CI status",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
          {
            id: "other-watch",
            name: "Other Watch",
            kind: "interval",
            intervalMinutes: 60,
            prompt: "Check other status",
            notifyMemberIds: ["jerry"],
            enabled: true,
          },
        ],
      },
      mockPaseo,
    );

    const threadId = "thr_sched_3e9dc0b38178";
    const agentId = "ag_ci_watch_idle";
    const t0 = Date.parse("2026-12-30T00:00:00.000Z");
    memoryStore.upsertThread({
      threadId,
      botId: "ci-watch-bot",
      agentId,
      title: "Auto · CI Watch",
      kind: "schedule",
      isPrimary: false,
      createdByMemberId: null,
      createdAt: new Date(t0).toISOString(),
      lastActivityAt: new Date(t0).toISOString(),
    });

    const recordQueued = (runId: string, triggerId: string, offsetMs: number) => {
      memoryStore.recordTriggerRun(
        {
          runId,
          botId: "ci-watch-bot",
          source: "schedule",
          triggerId,
          status: "queued",
          summary: `Queued '${triggerId}'`,
          delivery: "dedicated",
          threadId,
          createdAt: new Date(t0 + offsetMs).toISOString(),
        },
        {
          threadId,
          threadTitle: "Auto · CI Watch",
          agentId,
          delivery: "dedicated",
          settlementStatus: "queued",
          settledAt: null,
        },
      );
      runtime.registerActiveRunTarget(threadId, agentId);
    };

    // Case A: 3 queued ci-watch runs + 1 different trigger on the same thread; completing ci-watch
    // coalesces only the ci-watch siblings and notifies once.
    recordQueued("run_cw_1", "ci-watch", 0);
    recordQueued("run_cw_2", "ci-watch", 60_000);
    recordQueued("run_cw_3", "ci-watch", 120_000);
    recordQueued("run_other_1", "other-watch", 60_000);

    const settled = await runtime.handleScheduledRunTurnAfter({
      botId: "ci-watch-bot",
      botAgentId: agentId,
      threadId,
      outcomeKind: "completed",
      stopKind: "completed",
      asksUser: false,
      promptText: "[Scheduled: CI Watch] Check CI status",
      resultSummary: "All green",
      nowMs: t0 + 180_000,
    });
    expect(settled.settledRunId).toBe("run_cw_1");
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(memoryStore.getTriggerRunTracking("run_cw_1")?.settlementStatus).toBe("completed");
    expect(memoryStore.getTriggerRunTracking("run_cw_2")?.settlementStatus).toBe("completed");
    expect(memoryStore.getTriggerRunTracking("run_cw_3")?.settlementStatus).toBe("completed");
    expect(memoryStore.getTriggerRunTracking("run_other_1")?.settlementStatus).toBe("queued");

    // Case B: a queued ci-watch run created before an already-completed run is settled as completed
    // on 60m idle close rather than failed.
    recordQueued("run_cw_leftover", "ci-watch", 150_000);
    // Case C: multiple queued runs with no subsequent completion -> earlier coalesces to canceled,
    // latest stays failed (single notification).
    const tLater = t0 + 300_000;
    recordQueued("run_cw_unsettled_1", "ci-watch", 300_000);
    recordQueued("run_cw_unsettled_2", "ci-watch", 360_000);

    await runtime.handleScheduledRunAgentClosedOrArchived(agentId, tLater + 60 * 60_000);
    expect(memoryStore.getTriggerRunTracking("run_cw_leftover")?.settlementStatus).toBe(
      "completed",
    );
    expect(memoryStore.getTriggerRunTracking("run_cw_unsettled_1")?.settlementStatus).toBe(
      "canceled",
    );
    expect(memoryStore.getTriggerRunTracking("run_cw_unsettled_2")?.settlementStatus).toBe("failed");
    // Unrelated trigger on same thread still settles independently as failed
    expect(memoryStore.getTriggerRunTracking("run_other_1")?.settlementStatus).toBe("failed");
  });

  it("records terminal audit settlement for task_reconcile runs instead of leaving queued/NULL", async () => {
    const botId = "reconcile-audit-bot";
    await runtime.createBot(
      {
        id: botId,
        name: "Reconcile Audit Bot",
        templateId: "ops",
        scope: "team",
        actorMemberId: "jerry",
      },
      mockPaseo,
    );
    const primaryThread = memoryStore.listThreads(botId)[0]!;
    const tTermMs = Date.parse("2026-12-30T00:00:00.000Z");
    const tTermIso = new Date(tTermMs).toISOString();
    const tNow = tTermMs + 10 * 60_000;

    const liveAgents = new Map<string, Record<string, unknown>>([
      [
        primaryThread.agentId,
        {
          id: primaryThread.agentId,
          status: "idle",
          requiresAttention: false,
          pendingPermissions: [],
          waitingOn: 0,
        },
      ],
      ["ag_rec_done_1", { id: "ag_rec_done_1", status: "idle", archivedAt: tTermIso }],
      ["ag_rec_done_2", { id: "ag_rec_done_2", status: "idle", archivedAt: tTermIso }],
    ]);

    let shouldFailSend = false;
    const testPaseo = {
      providers: {
        snapshot: async () => ({
          entries: [
            { provider: "claude", enabled: true, status: "ready", models: [{ id: "sonnet" }] },
          ],
        }),
      },
      agents: {
        create: async () => ({ id: "ag_unused" }),
        list: async () => ({
          entries: Array.from(liveAgents.values()),
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        ref: () => ({
          send: async () => {
            if (shouldFailSend) {
              throw new Error("reconcile send boom");
            }
          },
          archive: async () => ({ archivedAt: tTermIso }),
        }),
      },
    } as unknown as PluginHookContext["paseo"];

    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [
        { id: "jerry", name: "Jerry", email: "jerry@acme.example", teams: ["core"], enabled: true },
      ],
      getBotRuntime: () => runtime,
    });
    const auditScheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
    });

    try {
      const okTask = memoryStore.createTask({
        title: "Reconcile OK task",
        status: "in_progress",
        ownerBotId: botId,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: primaryThread.threadId,
      });
      memoryStore.addTaskLink({
        taskId: okTask.taskId,
        kind: "agent",
        targetId: "ag_rec_done_1",
        relation: "executes",
      });
      memoryStore.markTaskLinksTerminalAt("agent", "ag_rec_done_1", tTermIso);

      const okRuns = await auditScheduler.reconcilePendingConfirmTasks(testPaseo, tNow);
      const okRun = okRuns.find((r) => r.triggerId === `task_reconcile:${okTask.taskId}`)!;
      expect(okRun).toBeDefined();
      expect(okRun.status).toBe("completed");
      expect(okRun.summary).toMatch(/^\[audit:reconciled\] /);
      const okTracked = memoryStore.getTriggerRunTracking(okRun.runId)!;
      expect(okTracked.status).toBe("completed");
      expect(okTracked.settlementStatus).toBe("completed");
      expect(okTracked.settledAt).toBeTruthy();

      const failTask = memoryStore.createTask({
        title: "Reconcile fail task",
        status: "in_progress",
        ownerBotId: botId,
        requesterKind: "member",
        requesterId: "jerry",
        sourceThreadId: primaryThread.threadId,
      });
      memoryStore.addTaskLink({
        taskId: failTask.taskId,
        kind: "agent",
        targetId: "ag_rec_done_2",
        relation: "executes",
      });
      memoryStore.markTaskLinksTerminalAt("agent", "ag_rec_done_2", tTermIso);

      shouldFailSend = true;
      const failRuns = await auditScheduler.reconcilePendingConfirmTasks(testPaseo, tNow + 60_000);
      const failRun = failRuns.find((r) => r.triggerId === `task_reconcile:${failTask.taskId}`)!;
      expect(failRun).toBeDefined();
      expect(failRun.status).toBe("failed");
      const failTracked = memoryStore.getTriggerRunTracking(failRun.runId)!;
      expect(failTracked.status).toBe("failed");
      expect(failTracked.settlementStatus).toBe("failed");
      expect(failTracked.settledAt).toBeTruthy();
    } finally {
      auditScheduler.dispose();
    }
  });
});
