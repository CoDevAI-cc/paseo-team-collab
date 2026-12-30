// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { PR_WATCH_FINGERPRINT_PREFIX } from "../server/delivery-gate.js";
import {
  createPrActivityProber,
  probePrActivityDigest,
  type PrActivityProbeFn,
  type PrProbeExecFileFn,
  type PrStateProbeFn,
} from "../server/pr-state-prober.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import { DEFAULT_BOT_GUARDRAILS } from "../shared/bots.js";
import { parseCanonicalPrUrl } from "../shared/forge-links.js";
import {
  DEFAULT_TEAM_COLLAB_SETTINGS,
  teamCollabSettings,
  TeamCollabSettingsSchema,
} from "../shared/settings.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

function createMockPaseo(agentStatusById: Record<string, "idle" | "running"> = {}) {
  const sentMessages: Array<{ agentId: string; text: string }> = [];
  const agents = Object.entries(agentStatusById).map(([id, status]) => ({
    id,
    status,
    title: `Agent ${id}`,
    cwd: "/tmp/repo",
    workspaceId: "ws_1",
    archivedAt: null,
    error: null,
    pendingPermissions: 0,
    waitingOn: 0,
    localWaitingOn: 0,
    backgroundWorkCount: 0,
    requiresAttention: false,
    attentionReason: null,
  }));
  const paseo = {
    agents: {
      list: async () => ({ entries: agents, pageInfo: { hasMore: false } }),
      ref: (agentId: string) => ({
        send: async (text: string) => {
          sentMessages.push({ agentId, text });
        },
        timeline: {
          append: async () => {},
        },
      }),
    },
    workspaces: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    },
  };
  return { paseo, sentMessages };
}

describe("PR activity watch", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let secretStore: SecretStore;
  let usageLedger: UsageLedger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-pr-watch-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    secretStore = new SecretStore({ dataDir: tmpDir });
    usageLedger = new UsageLedger({ dataDir: tmpDir });
  });

  afterEach(() => {
    usageLedger.close();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function seedBotAndThread(options?: {
    botId?: string;
    threadId?: string;
    agentId?: string;
    guardrails?: Partial<typeof DEFAULT_BOT_GUARDRAILS>;
  }) {
    const botId = options?.botId ?? "watch-bot";
    const threadId = options?.threadId ?? "thr_watch_1";
    const agentId = options?.agentId ?? "ag_watch_1";
    const nowIso = "2026-12-30T10:00:00.000Z";
    const bot = botStore.upsertBot(
      makeBotDefinition({
        id: botId,
        name: "Watch Bot",
        description: "Monitors PRs",
        templateId: "ops",
        scope: "team",
        ownerMemberId: "jerry",
        teamSlug: "core",
        guardrails: {
          ...DEFAULT_BOT_GUARDRAILS,
          ...options?.guardrails,
        },
        schedules: [],
        eventSubscriptions: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    );
    memoryStore.upsertThread({
      threadId,
      botId,
      agentId,
      title: "PR Watch Thread",
      isPrimary: false,
      createdByMemberId: "jerry",
      createdAt: nowIso,
      lastActivityAt: nowIso,
    });
    return { bot, threadId, agentId, nowIso };
  }

  function createHarness(options?: {
    activityWatchEnabled?: () => boolean;
    prStateProber?: PrStateProbeFn;
    prActivityProber?: PrActivityProbeFn;
    agentStatusById?: Record<string, "idle" | "running">;
  }) {
    const { paseo, sentMessages } = createMockPaseo(
      options?.agentStatusById ?? { ag_watch_1: "idle" },
    );
    let scheduler: BotScheduler | null = null;
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      usageLedger,
      getHostId: () => "local",
      getRosterMembers: () => [
        {
          id: "jerry",
          name: "Jerry",
          email: "jerry@example.com",
          teams: ["core"],
          enabled: true,
        },
      ],
      getScheduler: () => scheduler,
    });
    const sendSpy = vi
      .spyOn(runtime, "sendAutomatedMessage")
      .mockImplementation(async (_botId, text) => {
        sentMessages.push({ agentId: "ag_watch_1", text });
        return {
          ok: true,
          threadId: "thr_watch_1",
          agentId: "ag_watch_1",
          delivery: "primary",
        } as never;
      });
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "local",
      getRosterMembers: () => [
        {
          id: "jerry",
          name: "Jerry",
          email: "jerry@example.com",
          teams: ["core"],
          enabled: true,
        },
      ],
      getPaseo: () => paseo as never,
      getPrActivityWatchEnabled: options?.activityWatchEnabled,
      prStateProber: options?.prStateProber,
      prActivityProber: options?.prActivityProber,
    });
    taskService.setUsageLedger(usageLedger);
    scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      usageLedger,
      getHostId: () => "local",
    });
    taskService.setPrActivityWatchHandler((params) => scheduler!.wakeWaitingPrWatch(params));
    return { paseo, sentMessages, runtime, sendSpy, taskService, scheduler };
  }

  function addPrDeliverable(taskId: string, url: string) {
    memoryStore.addTaskDeliverable(
      taskId,
      {
        kind: "pr",
        ref: url,
        label: url,
      },
      { nowIso: "2026-12-30T10:00:00.000Z" },
    );
  }

  it("keeps settings v1 with prActivityWatchEnabled defaulting to false", () => {
    expect(teamCollabSettings.version).toBe(1);
    expect(DEFAULT_TEAM_COLLAB_SETTINGS.prActivityWatchEnabled).toBe(false);
    expect(TeamCollabSettingsSchema.parse({}).prActivityWatchEnabled).toBe(false);
    expect(
      TeamCollabSettingsSchema.parse({ prActivityWatchEnabled: "yes" }).prActivityWatchEnabled,
    ).toBe(false);
    expect(
      TeamCollabSettingsSchema.parse({ prActivityWatchEnabled: true }).prActivityWatchEnabled,
    ).toBe(true);
  });

  it("probes GitHub PR activity digests deterministically, redacts secrets, and ignores unrelated updatedAt", async () => {
    const secretToken = "ghp_1234567890abcdefghij1234567890abcdef";
    const payloads: Record<string, unknown>[] = [
      // 0: quiet open PR
      {
        state: "OPEN",
        headRefOid: "abc123",
        reviewDecision: "",
        statusCheckRollup: [{ name: "unit", conclusion: "SUCCESS" }],
        reviews: [
          { state: "APPROVED", author: { login: "alice" }, submittedAt: "2026-12-30T09:00:00Z" },
        ],
        comments: [],
        updatedAt: "2026-12-30T09:05:00Z",
      },
      // 1: CI failed with secret in check name
      {
        state: "OPEN",
        headRefOid: "abc123",
        reviewDecision: "",
        statusCheckRollup: [
          {
            name: `deploy ${secretToken}`,
            conclusion: "FAILURE",
            completedAt: "2026-12-30T09:10:00Z",
          },
          { name: "lint", conclusion: "FAILURE", completedAt: "2026-12-30T09:09:00Z" },
        ],
        reviews: [],
        comments: [{ createdAt: "2026-12-30T09:08:00Z", body: "SUPER_PRIVATE_COMMENT_BODY" }],
        updatedAt: "2026-12-30T09:10:00Z",
      },
      // 2: Same CI failure & comment, reversed check order, bumped unrelated updatedAt
      {
        state: "OPEN",
        headRefOid: "abc123",
        reviewDecision: "",
        statusCheckRollup: [
          { name: "lint", conclusion: "FAILURE", completedAt: "2026-12-30T09:09:00Z" },
          {
            name: `deploy ${secretToken}`,
            conclusion: "FAILURE",
            completedAt: "2026-12-30T09:10:00Z",
          },
        ],
        reviews: [],
        comments: [{ createdAt: "2026-12-30T09:08:00Z", body: "DIFFERENT_TEXT" }],
        updatedAt: "2026-12-30T09:59:00Z",
      },
      // 3: Changes requested inferred from latest decisive review when reviewDecision empty
      {
        state: "OPEN",
        headRefOid: "abc123",
        reviewDecision: "",
        statusCheckRollup: [],
        reviews: [
          {
            state: "CHANGES_REQUESTED",
            author: { login: "bob" },
            submittedAt: "2026-12-30T09:20:00Z",
          },
        ],
        comments: [],
      },
      // 4: Same reviewer later approved -> no longer changes_requested
      {
        state: "OPEN",
        headRefOid: "abc123",
        reviewDecision: "",
        statusCheckRollup: [],
        reviews: [
          {
            state: "CHANGES_REQUESTED",
            author: { login: "bob" },
            submittedAt: "2026-12-30T09:20:00Z",
          },
          { state: "APPROVED", author: { login: "bob" }, submittedAt: "2026-12-30T09:30:00Z" },
        ],
        comments: [],
      },
      // 5: Commented review triggers new_comment
      {
        state: "OPEN",
        headRefOid: "abc123",
        reviewDecision: "",
        statusCheckRollup: [],
        reviews: [
          { state: "COMMENTED", author: { login: "carol" }, submittedAt: "2026-12-30T09:40:00Z" },
        ],
        comments: [],
      },
    ];
    let idx = 0;
    const calls: string[][] = [];
    const seenMaxBuffers: number[] = [];
    const execFileFn: PrProbeExecFileFn = async (_file, args, options) => {
      calls.push([...args]);
      seenMaxBuffers.push(options.maxBuffer);
      const data = payloads[idx]!;
      idx += 1;
      return { stdout: JSON.stringify(data) };
    };
    const prober = createPrActivityProber({
      execFileFn,
      resolveCliBinary: (name) => (name === "gh" ? "/usr/local/bin/gh" : null),
    });
    const pr = parseCanonicalPrUrl("https://github.com/acme/web/pull/42")!;

    const r0 = await prober(pr);
    expect(r0.state).toBe("open");
    if (r0.state === "open") {
      expect(r0.activityKind).toBe("none");
      expect(r0.activityEvents).toEqual([]);
    }

    const r1 = await prober(pr);
    const r2 = await prober(pr);
    expect(r1.state).toBe("open");
    expect(r2.state).toBe("open");
    if (r1.state === "open" && r2.state === "open") {
      expect(r1.activityKind).toBe("ci_failed");
      expect(r1.activityEvents).toEqual(["ci_failed", "new_comment"]);
      expect(r1.digest).toBe(r2.digest);
      expect(r1.summary).not.toContain(secretToken);
      expect(r1.summary).not.toContain("SUPER_PRIVATE_COMMENT_BODY");
      expect(r1.failedChecks.join(",")).not.toContain(secretToken);
    }

    const r3 = await prober(pr);
    expect(r3.state).toBe("open");
    if (r3.state === "open") {
      expect(r3.activityKind).toBe("changes_requested");
      expect(r3.activityEvents).toEqual(["changes_requested"]);
    }

    const r4 = await prober(pr);
    expect(r4.state).toBe("open");
    if (r4.state === "open") {
      expect(r4.activityKind).toBe("none");
      expect(r4.activityEvents).toEqual([]);
    }

    const r5 = await prober(pr);
    expect(r5.state).toBe("open");
    if (r5.state === "open") {
      expect(r5.activityKind).toBe("new_comment");
      expect(r5.activityEvents).toEqual(["new_comment"]);
    }

    expect(calls[0]).toContain(
      "state,mergedAt,url,headRefOid,reviewDecision,statusCheckRollup,reviews,comments",
    );
    expect(calls[0]).not.toContain("updatedAt");
    expect(seenMaxBuffers[0]).toBe(4 * 1024 * 1024);
  });

  it("normalizes Gitea native review states (REQUEST_CHANGES and COMMENT)", async () => {
    const pr = parseCanonicalPrUrl("https://gitea.corp.io/team/api/pulls/91")!;
    const calls: string[][] = [];
    const execFileFn: PrProbeExecFileFn = async (_file, args) => {
      calls.push([...args]);
      if (args[1] === "checks") {
        return { stdout: "[]" };
      }
      return {
        stdout: JSON.stringify({
          state: "open",
          merged: false,
          head_sha: "cafebabe",
          review_decision: "",
          reviews: [
            {
              state: "COMMENT",
              user: { login: "carol" },
              submitted_at: "2026-12-30T10:00:00Z",
            },
            {
              state: "REQUEST_CHANGES",
              user: { login: "bob" },
              submitted_at: "2026-12-30T10:05:00Z",
            },
          ],
          comments: [],
        }),
      };
    };

    const res = await probePrActivityDigest(pr, {
      execFileFn,
      resolveCliBinary: (name) => (name === "gt" ? "/opt/homebrew/bin/gt" : null),
    });
    expect(res.state).toBe("open");
    if (res.state === "open") {
      expect(res.activityKind).toBe("changes_requested");
      expect(res.activityEvents).toEqual(["changes_requested", "new_comment"]);
      expect(res.reviewCount).toBe(2);
    }
    expect(calls[0]).toContain(
      "state,merged,merged_at,url,head_sha,review_decision,reviews,comments",
    );
    expect(calls[0]).not.toContain("updated_at");
  });

  it("handles Gitea gt pr checks exit code 1 with JSON stdout and fails closed on invalid targets", async () => {
    const pr = parseCanonicalPrUrl("https://gitea.corp.io/team/api/pulls/88")!;
    const execFileFn: PrProbeExecFileFn = async (_file, args) => {
      if (args[1] === "view") {
        return {
          stdout: JSON.stringify({
            state: "open",
            merged: false,
            head_sha: "deadbeef",
            review_decision: "CHANGES_REQUESTED",
            reviews: [],
            comments: [{ created_at: "2026-12-30T10:00:00Z" }],
          }),
        };
      }
      const err = new Error("checks failed") as Error & { code: number; stdout: string };
      err.code = 1;
      err.stdout = JSON.stringify([
        { name: "build", state: "failure", updated_at: "2026-12-30T10:01:00Z" },
        { name: "lint", state: "success", updated_at: "2026-12-30T10:01:00Z" },
      ]);
      throw err;
    };

    const res = await probePrActivityDigest(pr, {
      execFileFn,
      resolveCliBinary: (name) => (name === "gt" ? "/opt/homebrew/bin/gt" : null),
    });
    expect(res.state).toBe("open");
    if (res.state === "open") {
      expect(res.activityKind).toBe("ci_failed");
      expect(res.activityEvents).toEqual(["ci_failed", "changes_requested", "new_comment"]);
      expect(res.failedChecks).toEqual(["build"]);
      expect(res.commentCount).toBe(1);
    }

    const unsupported = await probePrActivityDigest(
      "https://gitlab.com/org/repo/-/merge_requests/1",
      {
        execFileFn,
        resolveCliBinary: () => "/usr/local/bin/gh",
      },
    );
    expect(unsupported.state).toBe("unknown");
    expect(unsupported.digest).toBeNull();
  });

  it("enforces atomic pr_watch:<digest> claiming disjoint from in_progress claimTaskReconcileNudge", () => {
    const memB = new BotMemoryStore(botStore);
    try {
      const t0 = "2026-12-30T10:00:00.000Z";
      const t1 = "2026-12-30T10:05:00.000Z";
      memoryStore.createTask({
        taskId: "tsk_wait_1",
        title: "Waiting PR task",
        ownerBotId: "watch-bot",
        status: "waiting",
        nowIso: t0,
      });
      memoryStore.createTask({
        taskId: "tsk_prog_1",
        title: "In-progress task",
        ownerBotId: "watch-bot",
        status: "in_progress",
        nowIso: t0,
      });

      // Wrong status rejected by each method
      expect(memoryStore.deliveryGate.claimWaitingPrWatchWakeup("tsk_prog_1", "abcd1234", t0)).toBe(
        false,
      );
      expect(memoryStore.deliveryGate.claimTaskReconcileNudge("tsk_wait_1", "abcd1234", t0)).toBe(
        false,
      );

      // Concurrent cross-connection claim on waiting task: exactly 1 winner
      expect(memoryStore.deliveryGate.claimWaitingPrWatchWakeup("tsk_wait_1", "abcd1234", t0)).toBe(
        true,
      );
      expect(memB.deliveryGate.claimWaitingPrWatchWakeup("tsk_wait_1", "abcd1234", t1)).toBe(false);

      const waitRow = memoryStore.getTask("tsk_wait_1")!;
      expect(waitRow.lastReconcileFingerprint).toBe(`${PR_WATCH_FINGERPRINT_PREFIX}abcd1234`);
      expect(waitRow.lastReconcileNudgedAt).toBe(t0);

      // Different digest claims again
      expect(memB.deliveryGate.claimWaitingPrWatchWakeup("tsk_wait_1", "efgh5678", t1)).toBe(true);
      expect(memoryStore.getTask("tsk_wait_1")?.lastReconcileFingerprint).toBe(
        `${PR_WATCH_FINGERPRINT_PREFIX}efgh5678`,
      );

      // Transition waiting -> in_progress: raw hex claimTaskReconcileNudge does NOT collide with pr_watch: prefix
      memoryStore.updateTask("tsk_wait_1", { status: "in_progress", nowIso: t1 });
      expect(memoryStore.deliveryGate.claimTaskReconcileNudge("tsk_wait_1", "efgh5678", t1)).toBe(
        true,
      );
      expect(memoryStore.getTask("tsk_wait_1")?.lastReconcileFingerprint).toBe("efgh5678");

      // In-progress task claimed with hex digest is unaffected
      expect(memoryStore.deliveryGate.claimTaskReconcileNudge("tsk_prog_1", "deadbeef", t0)).toBe(
        true,
      );
      expect(memoryStore.getTask("tsk_prog_1")?.lastReconcileFingerprint).toBe("deadbeef");
    } finally {
      memB.close();
    }
  });

  it("is strictly opt-in off by default with zero activity probes and zero wakeups", async () => {
    const { bot, threadId, nowIso } = seedBotAndThread();
    const task = memoryStore.createTask({
      taskId: "tsk_optin_off",
      title: "Wait for PR",
      ownerBotId: bot.id,
      status: "waiting",
      sourceThreadId: threadId,
      nowIso,
    });
    addPrDeliverable(task.taskId, "https://github.com/acme/web/pull/10");

    const activityProber = vi.fn<PrActivityProbeFn>(async (pr) => ({
      state: "open",
      canonicalWebUrl: pr.canonicalWebUrl,
      activityKind: "ci_failed",
      activityEvents: ["ci_failed"],
      digest: "1111111111111111",
      headSha: "abc",
      reviewDecision: null,
      failedChecks: ["test"],
      commentCount: 0,
      reviewCount: 0,
      latestActivityAt: nowIso,
      summary: "CI failed: test",
    }));

    const { paseo, sendSpy, taskService } = createHarness({
      // default opt-in false
      prActivityProber: activityProber,
    });

    const res = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(nowIso),
      prStateProber: async (pr) => ({ state: "open", canonicalWebUrl: pr.canonicalWebUrl }),
    });

    expect(activityProber).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(res.activityWokenTaskIds).toEqual([]);
    expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBeNull();
  });

  it("runs 10 unchanged ticks with 0 repeat wakeups and wakes once per transition with file:line and human escalation constraints", async () => {
    const { bot, threadId, nowIso } = seedBotAndThread();
    const task = memoryStore.createTask({
      taskId: "tsk_watch_flow",
      title: "Ship feature PR",
      ownerBotId: bot.id,
      status: "waiting",
      sourceThreadId: threadId,
      nowIso,
    });
    addPrDeliverable(task.taskId, "https://github.com/acme/web/pull/77");

    let currentState: Awaited<ReturnType<PrActivityProbeFn>> = {
      state: "open",
      canonicalWebUrl: "https://github.com/acme/web/pull/77",
      activityKind: "none",
      activityEvents: [],
      digest: "0000000000000000",
      headSha: "sha1",
      reviewDecision: null,
      failedChecks: [],
      commentCount: 0,
      reviewCount: 0,
      latestActivityAt: null,
      summary: "no actionable activity",
    };

    const { paseo, sentMessages, sendSpy, taskService } = createHarness({
      activityWatchEnabled: () => true,
      prActivityProber: async () => currentState,
    });
    const baseMs = Date.parse(nowIso);

    // 10 ticks with activityKind="none" => 0 wakeups
    for (let i = 0; i < 10; i += 1) {
      const res = await taskService.reconcileWaitingPrTasks({
        paseo: paseo as never,
        nowMs: baseMs + i * 60_000,
      });
      expect(res.activityWokenTaskIds).toEqual([]);
    }
    expect(sendSpy).toHaveBeenCalledTimes(0);

    // Transition -> ci_failed: wakes exactly once on tick 1
    currentState = {
      ...currentState,
      activityKind: "ci_failed",
      activityEvents: ["ci_failed"],
      digest: "aaaa1111bbbb2222",
      failedChecks: ["vitest"],
      latestActivityAt: "2026-12-30T10:20:00.000Z",
      summary: "CI failed: vitest",
    };
    const ciRes = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: baseMs + 20 * 60_000,
    });
    expect(ciRes.activityWokenTaskIds).toEqual([task.taskId]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sentMessages[0]!.text).toContain("file:line");
    expect(sentMessages[0]!.text).toContain("Escalate open design disagreements");
    expect(sentMessages[0]!.text).toContain("Never auto-approve or auto-merge");
    expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBe(
      `${PR_WATCH_FINGERPRINT_PREFIX}aaaa1111bbbb2222`,
    );

    // 10 more unchanged ci_failed ticks => 0 additional wakeups
    for (let i = 1; i <= 10; i += 1) {
      const repeatRes = await taskService.reconcileWaitingPrTasks({
        paseo: paseo as never,
        nowMs: baseMs + (20 + i) * 60_000,
      });
      expect(repeatRes.activityWokenTaskIds).toEqual([]);
    }
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Transition -> changes_requested: wakes once
    currentState = {
      ...currentState,
      activityKind: "changes_requested",
      activityEvents: ["changes_requested"],
      digest: "cccc3333dddd4444",
      reviewDecision: "CHANGES_REQUESTED",
      failedChecks: [],
      latestActivityAt: "2026-12-30T10:40:00.000Z",
      summary: "changes requested",
    };
    const crRes = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: baseMs + 40 * 60_000,
    });
    expect(crRes.activityWokenTaskIds).toEqual([task.taskId]);
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sentMessages[1]!.text).toContain("changes_requested");
    expect(sentMessages[1]!.text).toContain("file:line");

    // Transition -> new_comment: wakes once
    currentState = {
      ...currentState,
      activityKind: "new_comment",
      activityEvents: ["new_comment"],
      digest: "eeee5555ffff6666",
      reviewDecision: null,
      commentCount: 2,
      latestActivityAt: "2026-12-30T10:50:00.000Z",
      summary: "comments=2, reviews=0",
    };
    const commentRes = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: baseMs + 50 * 60_000,
    });
    expect(commentRes.activityWokenTaskIds).toEqual([task.taskId]);
    expect(sendSpy).toHaveBeenCalledTimes(3);
    expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBe(
      `${PR_WATCH_FINGERPRINT_PREFIX}eeee5555ffff6666`,
    );
  });

  it("checks all open PRs in a multi-PR waiting task instead of breaking on the first quiet PR", async () => {
    const { bot, threadId, nowIso } = seedBotAndThread();
    const task = memoryStore.createTask({
      taskId: "tsk_multi_pr",
      title: "Dual PR task",
      ownerBotId: bot.id,
      status: "waiting",
      sourceThreadId: threadId,
      nowIso,
    });
    addPrDeliverable(task.taskId, "https://github.com/acme/web/pull/1");
    addPrDeliverable(task.taskId, "https://github.com/acme/web/pull/2");

    const { paseo, sendSpy, taskService } = createHarness({
      activityWatchEnabled: () => true,
      prActivityProber: async (pr) =>
        pr.number === 1
          ? {
              state: "open",
              canonicalWebUrl: pr.canonicalWebUrl,
              activityKind: "none",
              activityEvents: [],
              digest: "quiet11111111111",
              headSha: "a",
              reviewDecision: null,
              failedChecks: [],
              commentCount: 0,
              reviewCount: 0,
              latestActivityAt: null,
              summary: "no actionable activity",
            }
          : {
              state: "open",
              canonicalWebUrl: pr.canonicalWebUrl,
              activityKind: "ci_failed",
              activityEvents: ["ci_failed"],
              digest: "fail222222222222",
              headSha: "b",
              reviewDecision: null,
              failedChecks: ["typecheck"],
              commentCount: 0,
              reviewCount: 0,
              latestActivityAt: nowIso,
              summary: "CI failed: typecheck",
            },
    });

    const res = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(nowIso),
    });
    expect(res.activityWokenTaskIds).toEqual([task.taskId]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBe(
      `${PR_WATCH_FINGERPRINT_PREFIX}fail222222222222`,
    );
  });

  it("blocks wakeups during quiet hours, rate limit, and daily budget without swallowing the fingerprint", async () => {
    const quietNowIso = "2026-12-30T02:00:00.000Z";
    const activeNowIso = "2026-12-30T10:00:00.000Z";
    const { bot, threadId } = seedBotAndThread({
      guardrails: {
        quietHoursStart: "01:00",
        quietHoursEnd: "05:00",
        quietHoursTimezone: "UTC",
        maxAutoRunsPerHour: 2,
        dailyBudgetUsd: 5,
      },
    });
    const task = memoryStore.createTask({
      taskId: "tsk_guardrail_retry",
      title: "Guarded PR watch",
      ownerBotId: bot.id,
      status: "waiting",
      sourceThreadId: threadId,
      nowIso: quietNowIso,
    });
    addPrDeliverable(task.taskId, "https://github.com/acme/web/pull/99");

    const { paseo, sendSpy, taskService } = createHarness({
      activityWatchEnabled: () => true,
      prActivityProber: async (pr) => ({
        state: "open",
        canonicalWebUrl: pr.canonicalWebUrl,
        activityKind: "ci_failed",
        activityEvents: ["ci_failed"],
        digest: "9999aaaabbbbcccc",
        headSha: "xyz",
        reviewDecision: null,
        failedChecks: ["ci"],
        commentCount: 0,
        reviewCount: 0,
        latestActivityAt: quietNowIso,
        summary: "CI failed: ci",
      }),
    });

    // 1. Quiet hours: blocked, bot NOT paused, fingerprint stays null
    const quietRes = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(quietNowIso),
    });
    expect(quietRes.activityWokenTaskIds).toEqual([]);
    expect(quietRes.activitySkippedByGuardrailTaskIds).toEqual([task.taskId]);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(botStore.getBot(bot.id)?.guardrails.pausedByGuardrail).toBe(false);
    expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBeNull();

    // 2. Hourly rate limit: seed 2 auto runs within last hour -> blocked, fingerprint stays null
    for (let i = 0; i < 2; i += 1) {
      memoryStore.recordTriggerRun({
        runId: `run_seed_${i}`,
        botId: bot.id,
        source: "event",
        triggerId: `sub_${i}`,
        status: "completed",
        summary: "seed",
        createdAt: "2026-12-30T09:50:00.000Z",
      });
    }
    const rateRes = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(activeNowIso),
    });
    expect(rateRes.activityWokenTaskIds).toEqual([]);
    expect(rateRes.activitySkippedByGuardrailTaskIds).toEqual([task.taskId]);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBeNull();
    expect(botStore.getBot(bot.id)?.guardrails.pausedByGuardrail).toBe(true);

    // 2b. Subsequent ticks while pausedByGuardrail return blocked_paused without spamming trigger runs
    const runsBeforePausedRepeat = memoryStore.listTriggerRuns(bot.id).length;
    const pausedRepeatRes = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(activeNowIso) + 60_000,
    });
    expect(pausedRepeatRes.activityWokenTaskIds).toEqual([]);
    expect(pausedRepeatRes.activitySkippedByGuardrailTaskIds).toEqual([task.taskId]);
    expect(memoryStore.listTriggerRuns(bot.id).length).toBe(runsBeforePausedRepeat);

    // 3. Daily budget exceeded: unpause and mock spend >= budget -> blocked, fingerprint stays null
    botStore.upsertBot({
      ...botStore.getBot(bot.id)!,
      guardrails: {
        ...botStore.getBot(bot.id)!.guardrails,
        maxAutoRunsPerHour: 12,
        pausedByGuardrail: false,
      },
    });
    const spendSpy = vi.spyOn(usageLedger, "getDailyBotSpendUsd").mockReturnValue(6.5);
    const budgetRes = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(activeNowIso),
    });
    expect(budgetRes.activityWokenTaskIds).toEqual([]);
    expect(budgetRes.activitySkippedByGuardrailTaskIds).toEqual([task.taskId]);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBeNull();

    // 4. After budget clears and bot is unpaused, the unswallowed fingerprint wakes once!
    spendSpy.mockReturnValue(0);
    botStore.upsertBot({
      ...botStore.getBot(bot.id)!,
      guardrails: {
        ...botStore.getBot(bot.id)!.guardrails,
        pausedByGuardrail: false,
      },
    });
    const retryRes = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse("2026-12-30T10:30:00.000Z"),
    });
    expect(retryRes.activityWokenTaskIds).toEqual([task.taskId]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBe(
      `${PR_WATCH_FINGERPRINT_PREFIX}9999aaaabbbbcccc`,
    );
  });

  it("falls back to lightweight merge-state prober when activity prober returns unknown", async () => {
    const { bot, threadId, nowIso } = seedBotAndThread();
    const task = memoryStore.createTask({
      taskId: "tsk_fallback_merge",
      title: "Large merged PR",
      ownerBotId: bot.id,
      status: "waiting",
      sourceThreadId: threadId,
      nowIso,
    });
    addPrDeliverable(task.taskId, "https://github.com/acme/web/pull/321");

    const lightFallback = vi.fn<PrStateProbeFn>(async (pr) => ({
      state: "merged",
      mergedAt: nowIso,
      canonicalWebUrl: pr.canonicalWebUrl,
    }));
    const oversizedActivity = vi.fn<PrActivityProbeFn>(async (pr) => ({
      state: "unknown",
      canonicalWebUrl: pr.canonicalWebUrl,
      activityKind: "none",
      activityEvents: [],
      digest: null,
      error: "stdout maxBuffer length exceeded",
    }));

    const { paseo, sendSpy, taskService } = createHarness({
      activityWatchEnabled: () => true,
      prStateProber: lightFallback,
      prActivityProber: oversizedActivity,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await taskService.reconcileWaitingPrTasks({
        paseo: paseo as never,
        nowMs: Date.parse(nowIso),
      });
      expect(oversizedActivity).toHaveBeenCalledTimes(1);
      expect(lightFallback).toHaveBeenCalledTimes(1);
      expect(res.completedTaskIds).toEqual([task.taskId]);
      expect(memoryStore.getTask(task.taskId)?.status).toBe("done");
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("wakes at most one waiting task per thread per tick and re-verifies idle status before sending", async () => {
    const { bot, threadId, nowIso } = seedBotAndThread();
    const task1 = memoryStore.createTask({
      taskId: "tsk_same_thr_1",
      title: "First PR task",
      ownerBotId: bot.id,
      status: "waiting",
      sourceThreadId: threadId,
      nowIso: "2026-12-30T10:00:00.000Z",
    });
    const task2 = memoryStore.createTask({
      taskId: "tsk_same_thr_2",
      title: "Second PR task",
      ownerBotId: bot.id,
      status: "waiting",
      sourceThreadId: threadId,
      nowIso: "2026-12-30T10:01:00.000Z",
    });
    addPrDeliverable(task1.taskId, "https://github.com/acme/web/pull/201");
    addPrDeliverable(task2.taskId, "https://github.com/acme/web/pull/202");

    const { paseo, sendSpy, taskService } = createHarness({
      activityWatchEnabled: () => true,
      prActivityProber: async (pr) => ({
        state: "open",
        canonicalWebUrl: pr.canonicalWebUrl,
        activityKind: "ci_failed",
        activityEvents: ["ci_failed"],
        digest: pr.number === 201 ? "1111aaaa1111aaaa" : "2222bbbb2222bbbb",
        headSha: "sha",
        reviewDecision: null,
        failedChecks: ["test"],
        commentCount: 0,
        reviewCount: 0,
        latestActivityAt: nowIso,
        summary: "CI failed: test",
      }),
    });

    // Tick 1: only one task on the shared thread wakes; the second keeps null fingerprint
    const tick1 = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(nowIso),
    });
    expect(tick1.activityWokenTaskIds).toHaveLength(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const remainingId =
      tick1.activityWokenTaskIds[0] === task1.taskId ? task2.taskId : task1.taskId;
    expect(memoryStore.getTask(remainingId)?.lastReconcileFingerprint).toBeNull();

    // Tick 2: agent becomes busy right on the forceRefresh check before waking -> skipped!
    let listCalls = 0;
    const origList = paseo.agents.list;
    paseo.agents.list = async () => {
      listCalls += 1;
      const base = await origList();
      if (listCalls >= 2) {
        return {
          ...base,
          entries: base.entries.map((e) => ({ ...e, status: "running" as const })),
        };
      }
      return base;
    };
    const tick2Busy = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(nowIso) + 60_000,
    });
    expect(tick2Busy.activityWokenTaskIds).toEqual([]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(memoryStore.getTask(remainingId)?.lastReconcileFingerprint).toBeNull();

    // Tick 3: agent stays idle -> remaining task wakes once
    paseo.agents.list = origList;
    const tick3 = await taskService.reconcileWaitingPrTasks({
      paseo: paseo as never,
      nowMs: Date.parse(nowIso) + 120_000,
    });
    expect(tick3.activityWokenTaskIds).toEqual([remainingId]);
    expect(sendSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps fingerprint claimed (fail-closed) when sendAutomatedMessage throws after claim", async () => {
    const { bot, threadId, nowIso } = seedBotAndThread();
    const task = memoryStore.createTask({
      taskId: "tsk_send_fail",
      title: "Send fail PR watch",
      ownerBotId: bot.id,
      status: "waiting",
      sourceThreadId: threadId,
      nowIso,
    });
    addPrDeliverable(task.taskId, "https://github.com/acme/web/pull/55");

    const { paseo, sendSpy, taskService } = createHarness({
      activityWatchEnabled: () => true,
      prActivityProber: async (pr) => ({
        state: "open",
        canonicalWebUrl: pr.canonicalWebUrl,
        activityKind: "ci_failed",
        activityEvents: ["ci_failed"],
        digest: "f00df00df00df00d",
        headSha: "sha",
        reviewDecision: null,
        failedChecks: ["lint"],
        commentCount: 0,
        reviewCount: 0,
        latestActivityAt: nowIso,
        summary: "CI failed: lint",
      }),
    });
    sendSpy.mockRejectedValue(new Error("transport down"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await taskService.reconcileWaitingPrTasks({
        paseo: paseo as never,
        nowMs: Date.parse(nowIso),
      });
      await taskService.reconcileWaitingPrTasks({
        paseo: paseo as never,
        nowMs: Date.parse(nowIso) + 60_000,
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(memoryStore.getTask(task.taskId)?.lastReconcileFingerprint).toBe(
        `${PR_WATCH_FINGERPRINT_PREFIX}f00df00df00df00d`,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
