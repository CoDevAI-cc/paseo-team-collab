// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginCleanup, SettingsDefinition } from "@getpaseo/plugin";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import type { BotNotifier } from "../server/bot-notifier.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import {
  buildCompactDecisionAuditDetail,
  computeDelayedCommitAfterIso,
  DecisionProxyService,
  evaluateHardRiskRules,
  matchDecisionPrecedents,
} from "../server/decision-proxy.js";
import { SecretStore } from "../server/secret-store.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  BotTaskDecisionSchema,
  cloneDefaultDecisionProxyPolicy,
  codePointLength,
  DECISION_PROXY_LIMITS,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_DECISION_PROXY_POLICY,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  deriveBotTaskExecutorKind,
  isInternalBotAgentRecord,
  isInternalBotWorkspaceRecord,
  isInternalDecisionProxyAgentRecord,
  isInternalOptimizerAgentRecord,
  sanitizeDecisionOptions,
  sanitizeDecisionText,
  TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE,
  TEAM_COLLAB_INTERNAL_META_KEY,
  teamCollabAuditQueryRpc,
  teamCollabSettings,
  type BotDefinition,
  type BotTaskChangeEvent,
  type DecisionPrecedent,
  type TeamCollabPolicies,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const ROSTER: TeamMemberProfile[] = [
  {
    id: "alice",
    name: "Alice Chen",
    email: "alice@acme.example",
    teams: ["core"],
    enabled: true,
  },
  {
    id: "bob",
    name: "Bob Patel",
    email: "bob@acme.example",
    teams: ["core"],
    enabled: true,
  },
];

function makeBot(id: string, ownerMemberId = "alice", overrides: Partial<BotDefinition> = {}) {
  return makeBotDefinition({
    id,
    name: id,
    shortName: id.slice(0, 8),
    scope: "team",
    ownerMemberId,
    teamSlug: "core",
    primaryAgentId: `ag_${id}`,
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    guardrails: {
      ...DEFAULT_BOT_GUARDRAILS,
      writePolicy: "safe-auto",
    },
    ...overrides,
  });
}

function makeMockPaseo(options?: {
  onCreate?: (input: Record<string, unknown>) => unknown;
  createResult?: {
    status?: string;
    lastMessage?: string | null;
    error?: string | null;
    hang?: boolean;
    throwOnWait?: Error;
    workspaceId?: string;
  };
  throwOnCreate?: Error;
  agentMessages?: string[];
}) {
  const archivedAgents: string[] = [];
  const archivedWorkspaces: Array<{ id: string; force?: boolean }> = [];
  const workspaceMetaUpdates: Array<{ id: string; meta: Record<string, unknown> }> = [];
  const createCalls: Array<Record<string, unknown>> = [];
  const sentMessages: Array<{ agentId: string; text: string }> = [];

  const paseo = {
    providers: {
      snapshot: vi.fn(async () => ({
        providers: [
          {
            provider: "antigravity",
            enabled: true,
            status: "ready",
            models: [{ id: "gemini-4-hydrogen" }],
          },
        ],
      })),
    },
    agents: {
      create: vi.fn(async (input: Record<string, unknown>) => {
        createCalls.push(input);
        if (options?.throwOnCreate) {
          throw options.throwOnCreate;
        }
        if (options?.onCreate) {
          return options.onCreate(input);
        }
        const cfg = options?.createResult ?? {};
        const wsId = cfg.workspaceId ?? "ws_ephemeral_dp";
        return {
          id: "ag_ephemeral_dp",
          workspaceId: wsId,
          waitForFinish: vi.fn(async () => {
            if (cfg.hang) {
              return new Promise(() => {});
            }
            if (cfg.throwOnWait) {
              throw cfg.throwOnWait;
            }
            return {
              status: cfg.status ?? "idle",
              lastMessage:
                cfg.lastMessage ??
                JSON.stringify({
                  riskTier: "L1",
                  chosenOption: "采用默认超时配置",
                  topic: "默认超时策略",
                  conclusion: "维持 30 秒超时",
                  rationale: "符合既有先例要求",
                  confidence: 0.92,
                  precedentIds: [],
                  rollbackCost: "low",
                }),
              error: cfg.error ?? null,
            };
          }),
          archive: vi.fn(async () => {
            archivedAgents.push("ag_ephemeral_dp");
          }),
        };
      }),
      list: vi.fn(async () => ({ entries: [] })),
      ref: vi.fn((agentId: string) => ({
        current: () => ({ id: agentId, status: "idle", metadata: {} }),
        refresh: vi.fn(async () => ({ agent: { id: agentId, status: "idle", metadata: {} } })),
        send: vi.fn(async (text: string) => {
          sentMessages.push({ agentId, text });
          options?.agentMessages?.push(text);
        }),
        prompt: vi.fn(async (text: string) => {
          sentMessages.push({ agentId, text });
          options?.agentMessages?.push(text);
        }),
        archive: vi.fn(async () => {}),
      })),
    },
    workspaces: {
      ref: vi.fn((workspaceId: string) => ({
        setMetadata: vi.fn(async (meta: Record<string, unknown>) => {
          workspaceMetaUpdates.push({ id: workspaceId, meta });
        }),
        archive: vi.fn(async (opts?: { force?: boolean }) => {
          archivedWorkspaces.push({ id: workspaceId, force: opts?.force });
        }),
      })),
      archive: vi.fn(async (workspaceId: string, opts?: { force?: boolean }) => {
        archivedWorkspaces.push({ id: workspaceId, force: opts?.force });
      }),
    },
  };

  return {
    paseo: paseo as unknown as PluginHookContext["paseo"],
    raw: paseo,
    archivedAgents,
    archivedWorkspaces,
    workspaceMetaUpdates,
    createCalls,
    sentMessages,
  };
}

function makeMockPluginServer() {
  const registeredHooks = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
  const registeredRpcs = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const settingsSubscribers = new Map<
    string,
    Array<(state: { status: "ready"; revision: string; values: Record<string, unknown> }) => void>
  >();
  const pendingReads: Promise<unknown>[] = [];

  const server: PluginServerContext = {
    registerSettings(def: SettingsDefinition) {
      return {
        read: () => {
          const p = Promise.resolve({
            status: "ready" as const,
            revision: "rev_1",
            values: def.id === teamCollabSettings.id ? { ...DEFAULT_TEAM_COLLAB_SETTINGS } : {},
          });
          pendingReads.push(p);
          return p;
        },
        subscribe(cb: (state: unknown) => void) {
          const list = settingsSubscribers.get(def.id) ?? [];
          list.push(cb as never);
          settingsSubscribers.set(def.id, list);
          return () => {};
        },
      };
    },
    handle(contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) {
      registeredRpcs.set(contract.name, handler);
      return () => {};
    },
    subscribe() {
      return () => {};
    },
    addHook(name: string, handler: (payload: unknown, ctx: unknown) => unknown) {
      const list = registeredHooks.get(name) ?? [];
      list.push(handler);
      registeredHooks.set(name, list);
      return () => {};
    },
    addTool() {
      return () => {};
    },
  } as unknown as PluginServerContext;

  return {
    server,
    registeredHooks,
    registeredRpcs,
    settingsSubscribers,
    async flushInitialReads() {
      await Promise.all(pendingReads);
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

describe("Decision Proxy PR-1 Foundation", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let usageLedger: UsageLedger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-decision-proxy-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    usageLedger = new UsageLedger({ dataDir: tmpDir, getRosterMembers: () => ROSTER });
  });

  afterEach(() => {
    memoryStore.close();
    usageLedger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("migrates legacy v13 SQLite database to v14 with decision tables and indexes intact", () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-legacy-v13-"));
    const legacyBotsDir = path.join(legacyDir, "bots");
    fs.mkdirSync(legacyBotsDir, { recursive: true });
    const legacyDbPath = path.join(legacyBotsDir, "bots.sqlite");
    const rawDb = new DatabaseSync(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE bot_tasks (
        task_id TEXT PRIMARY KEY,
        root_task_id TEXT NOT NULL,
        parent_task_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        priority TEXT NOT NULL DEFAULT 'normal',
        owner_bot_id TEXT NOT NULL,
        requester_kind TEXT NOT NULL DEFAULT 'member',
        requester_id TEXT,
        source_thread_id TEXT,
        source_agent_id TEXT,
        source_schedule_id TEXT,
        source_trigger_run_id TEXT,
        openspec_ref TEXT,
        blocked_reason TEXT,
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        auto_created INTEGER NOT NULL DEFAULT 0,
        auto_create_source TEXT,
        started_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO bot_tasks (task_id, root_task_id, title, owner_bot_id, created_at, updated_at)
      VALUES ('tsk_legacy_1', 'tsk_legacy_1', 'Legacy Task', 'bot-a', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      PRAGMA user_version = 13;
    `);
    rawDb.close();

    const legacyStore = new BotStore({ dataDir: legacyDir });
    const legacyMemory = new BotMemoryStore(legacyStore);
    try {
      const checkDb = new DatabaseSync(legacyDbPath);
      const userVer = (checkDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(userVer).toBe(14);

      const tables = new Set(
        (
          checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      );
      expect(tables.has("bot_task_decisions")).toBe(true);
      expect(tables.has("decision_precedents")).toBe(true);

      const indexes = new Set(
        (
          checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      );
      expect(indexes.has("idx_bot_task_decisions_task")).toBe(true);
      expect(indexes.has("idx_bot_task_decisions_pending_commit")).toBe(true);
      expect(indexes.has("idx_bot_task_decisions_delegation")).toBe(true);
      expect(indexes.has("idx_bot_task_decisions_bot_override")).toBe(true);
      expect(indexes.has("idx_decision_precedents_owner")).toBe(true);
      checkDb.close();

      expect(legacyMemory.getTask("tsk_legacy_1")?.title).toBe("Legacy Task");
    } finally {
      legacyMemory.close();
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it("enforces L3->L2->L1 short-circuit rules, distinguishes api contract from legal contract, and prevents risk downgrade", async () => {
    expect(
      evaluateHardRiskRules({
        topic: "执行 git push --force 强推",
        summary: "同时包含 public api 和新增依赖",
      }),
    ).toMatchObject({
      riskTier: "L3",
      ruleHits: ["l3.git_destructive_or_release"],
    });

    expect(
      evaluateHardRiskRules({
        topic: "生产发布",
        summary: "deploy to prod release tag",
      }).riskTier,
    ).toBe("L3");

    expect(
      evaluateHardRiskRules({
        topic: "更新 API 密钥",
        summary: "rotate secret api_key in secrets.json",
      }).riskTier,
    ).toBe("L3");

    expect(
      evaluateHardRiskRules({
        topic: "破坏性迁移",
        summary: "drop column legacy_flag",
      }).riskTier,
    ).toBe("L3");

    expect(
      evaluateHardRiskRules({
        topic: "签署法律合同",
        summary: "legal contract billing stripe",
      }).riskTier,
    ).toBe("L3");

    expect(
      evaluateHardRiskRules({
        topic: "常规配置",
        rollbackCost: "irreversible",
      }),
    ).toMatchObject({
      riskTier: "L3",
      ruleHits: ["l3.rollback_irreversible"],
    });

    // API contract belongs to L2, not L3 legal contract.
    expect(
      evaluateHardRiskRules({
        topic: "调整 api contract",
        summary: "cross module rpc contract change",
      }),
    ).toMatchObject({
      riskTier: "L2",
      ruleHits: ["l2.cross_module_public_api"],
    });

    expect(
      evaluateHardRiskRules({
        topic: "调整超时时间",
        summary: "内部模块默认 30 秒",
      }),
    ).toMatchObject({
      riskTier: "L1",
      ruleHits: ["l1.default_routine"],
    });

    const bot = makeBot("bot-risk", "alice");
    botStore.upsertBot(bot);
    const task = memoryStore.createTask({
      taskId: "tsk_risk_1",
      title: "Risk check",
      ownerBotId: bot.id,
      requesterKind: "member",
      requesterId: "alice",
    });

    const proxy = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({ decisionProxy: cloneDefaultDecisionProxyPolicy() }),
      now: () => Date.parse("2026-12-23T02:00:00.000Z"),
    });

    // L3 short-circuit MUST NOT call evaluator agent.
    const l3Mock = makeMockPaseo();
    const l3Res = await proxy.evaluateDelegationEscalation(
      {
        delegation: {
          delegationId: "del_l3",
          callerAgentId: "ag_caller",
          callerWorkspaceId: "ws_1",
          callerTitle: "Caller",
          botId: bot.id,
          botName: bot.name,
          botThreadId: "thr_1",
          botAgentId: "ag_bot_risk",
          actorMemberId: "alice",
          taskSummary: "需要合入主干并执行 git push --force",
          intent: "decision",
          mode: "async",
          status: "completed",
          verdict: "escalate_to_user",
          resultSummary: "请批准强推",
          callbackDelivered: false,
          taskId: task.taskId,
          createdAt: "2026-12-23T02:00:00.000Z",
          updatedAt: "2026-12-23T02:00:00.000Z",
          completedAt: "2026-12-23T02:00:00.000Z",
        },
        bot,
        summary: "需要强推",
        verdict: "escalate_to_user",
      },
      l3Mock.paseo,
    );
    expect(l3Mock.createCalls).toHaveLength(0);
    expect(l3Res.fallbackToHuman).toBe(true);
    expect(l3Res.decision?.riskTier).toBe("L3");
    expect(l3Res.decision?.status).toBe("escalated_human");
    expect(l3Res.decision?.decidedBy).toBe("human");

    // Precedent riskFloor = L2 prevents model from downgrading to L1.
    const prc = memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_floor_l2",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "超时配置|timeout policy",
      ruleSummary: "默认 30s 超时",
      preferredChoice: "维持 30s",
      riskFloor: "L2",
      source: "user_md",
      weight: 1.5,
      updatedAt: "2026-12-22T00:00:00.000Z",
    });
    const floorMock = makeMockPaseo({
      createResult: {
        lastMessage: JSON.stringify({
          riskTier: "L1",
          chosenOption: "维持 30s",
          topic: "超时配置",
          conclusion: "维持 30s",
          rationale: "先例规定",
          confidence: 0.95,
          precedentIds: [prc.precedentId, "prc_fake_ignored"],
          rollbackCost: "trivial",
        }),
      },
    });
    const floorRes = await proxy.evaluateDelegationEscalation(
      {
        delegation: {
          delegationId: "del_floor",
          callerAgentId: "ag_caller",
          callerWorkspaceId: "ws_1",
          callerTitle: "Caller",
          botId: bot.id,
          botName: bot.name,
          botThreadId: "thr_1",
          botAgentId: "ag_bot_risk",
          actorMemberId: "alice",
          taskSummary: "确认超时配置默认值",
          intent: "decision",
          mode: "async",
          status: "completed",
          verdict: "escalate_to_user",
          resultSummary: "timeout policy",
          callbackDelivered: false,
          taskId: task.taskId,
          createdAt: "2026-12-23T02:00:00.000Z",
          updatedAt: "2026-12-23T02:00:00.000Z",
          completedAt: "2026-12-23T02:00:00.000Z",
        },
        bot,
        summary: "timeout policy",
        verdict: "escalate_to_user",
      },
      floorMock.paseo,
    );
    expect(floorMock.createCalls).toHaveLength(1);
    expect(floorRes.decision?.riskTier).toBe("L2");
    expect(floorRes.decision?.status).toBe("shadow");
    expect(floorRes.decision?.decidedBy).toBe("human");
    expect(floorRes.decision?.precedentIds).toEqual([prc.precedentId]);

    // Low confidence (< 0.85) promotes L1 -> L2; very low (< 0.75) promotes L1 -> L3 + escalated_human;
    // model rollbackCost irreversible promotes to L3; medium rollbackCost promotes L1 -> L2.
    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_l1_green",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "缓存TTL",
      ruleSummary: "默认 60s",
      preferredChoice: "60s",
      riskFloor: "L1",
      source: "user_md",
      weight: 2.0,
      updatedAt: "2026-12-22T00:00:00.000Z",
    });

    const evalWithModel = async (payload: Record<string, unknown>) => {
      const m = makeMockPaseo({ createResult: { lastMessage: JSON.stringify(payload) } });
      return proxy.evaluateDelegationEscalation(
        {
          delegation: {
            delegationId: `del_${Math.random().toString(16).slice(2, 8)}`,
            callerAgentId: "ag_caller",
            callerWorkspaceId: "ws_1",
            callerTitle: "Caller",
            botId: bot.id,
            botName: bot.name,
            botThreadId: "thr_1",
            botAgentId: "ag_bot_risk",
            actorMemberId: "alice",
            taskSummary: "确认缓存TTL默认值",
            intent: "decision",
            mode: "async",
            status: "completed",
            verdict: "escalate_to_user",
            resultSummary: "缓存TTL",
            callbackDelivered: false,
            taskId: task.taskId,
            createdAt: "2026-12-23T02:00:00.000Z",
            updatedAt: "2026-12-23T02:00:00.000Z",
            completedAt: "2026-12-23T02:00:00.000Z",
          },
          bot,
          summary: "缓存TTL",
          verdict: "escalate_to_user",
        },
        m.paseo,
      );
    };

    const conf80 = await evalWithModel({
      riskTier: "L1",
      chosenOption: "60s",
      topic: "缓存TTL",
      conclusion: "保持60s",
      rationale: "常规缓存配置",
      confidence: 0.8,
      precedentIds: [],
      rollbackCost: "low",
    });
    expect(conf80.decision?.riskTier).toBe("L2");
    expect(conf80.decision?.status).toBe("shadow");

    const conf60 = await evalWithModel({
      riskTier: "L1",
      chosenOption: "60s",
      topic: "缓存TTL",
      conclusion: "保持60s",
      rationale: "置信度较低",
      confidence: 0.6,
      precedentIds: [],
      rollbackCost: "low",
    });
    expect(conf60.decision?.riskTier).toBe("L3");
    expect(conf60.decision?.status).toBe("escalated_human");

    const irrev = await evalWithModel({
      riskTier: "L1",
      chosenOption: "60s",
      topic: "缓存TTL",
      conclusion: "保持60s",
      rationale: "不可逆操作",
      confidence: 0.99,
      precedentIds: [],
      rollbackCost: "irreversible",
    });
    expect(irrev.decision?.riskTier).toBe("L3");
    expect(irrev.decision?.status).toBe("escalated_human");

    const medRollback = await evalWithModel({
      riskTier: "L1",
      chosenOption: "60s",
      topic: "缓存TTL",
      conclusion: "保持60s",
      rationale: "中等回滚成本",
      confidence: 0.95,
      precedentIds: [],
      rollbackCost: "medium",
    });
    expect(medRollback.decision?.riskTier).toBe("L2");
    expect(medRollback.decision?.status).toBe("shadow");
  });

  it("applies dual Unicode code-point truncation, secret redaction, and strict Zod boundaries", () => {
    const rawEmojiTopic = "🚀🔥部署策略确认 sk-proj-1234567890abcdef 超长标题测试测试测试";
    const cleaned = sanitizeDecisionText(rawEmojiTopic, DECISION_PROXY_LIMITS.TOPIC_MAX_CP);
    expect(cleaned).not.toContain("sk-proj-");
    expect(cleaned).toContain("[REDACTED_KEY]");
    expect(codePointLength(cleaned)).toBeLessThanOrEqual(DECISION_PROXY_LIMITS.TOPIC_MAX_CP);

    const opts = sanitizeDecisionOptions([
      "  选项A  ",
      "",
      "   ",
      `Bearer abcdef1234567890 ${"选项".repeat(30)}`,
      "选项C",
      "选项D",
      "选项E",
    ]);
    expect(opts).toHaveLength(4);
    expect(opts[1]).not.toContain("abcdef1234567890");
    for (const item of opts) {
      expect(codePointLength(item)).toBeLessThanOrEqual(DECISION_PROXY_LIMITS.OPTION_ITEM_MAX_CP);
    }

    const base = {
      decisionId: "dec_1",
      taskId: null,
      delegationId: null,
      botId: "bot-a",
      ownerMemberId: "alice",
      riskTier: "L1" as const,
      proxyMode: "shadow" as const,
      status: "shadow" as const,
      decidedBy: "human" as const,
      topic: "短主题",
      conclusion: "短结论",
      rationale: "短理由",
      options: ["A", "B"],
      confidence: 0.9,
      precedentIds: [],
      rollbackCost: "low" as const,
      ruleHits: [],
      commitAfter: null,
      overriddenAt: null,
      overrideChoice: null,
      overrideNote: null,
      createdAt: "2026-12-23T00:00:00.000Z",
    };
    expect(BotTaskDecisionSchema.safeParse(base).success).toBe(true);
    expect(BotTaskDecisionSchema.safeParse({ ...base, topic: "🚀".repeat(25) }).success).toBe(
      false,
    );
    expect(BotTaskDecisionSchema.safeParse({ ...base, conclusion: "中".repeat(31) }).success).toBe(
      false,
    );
    expect(BotTaskDecisionSchema.safeParse({ ...base, rationale: "字".repeat(41) }).success).toBe(
      false,
    );
    expect(
      BotTaskDecisionSchema.safeParse({ ...base, overrideChoice: "选".repeat(31) }).success,
    ).toBe(false);
    expect(
      BotTaskDecisionSchema.safeParse({ ...base, overrideNote: "注".repeat(121) }).success,
    ).toBe(false);
    expect(
      BotTaskDecisionSchema.safeParse({ ...base, options: ["1", "2", "3", "4", "5"] }).success,
    ).toBe(false);
    expect(BotTaskDecisionSchema.safeParse({ ...base, options: ["选".repeat(41)] }).success).toBe(
      false,
    );

    const saved = memoryStore.insertTaskDecision({
      botId: "bot-a",
      ownerMemberId: "alice",
      riskTier: "L1",
      proxyMode: "shadow",
      status: "shadow",
      decidedBy: "human",
      topic: "🔥".repeat(40),
      conclusion: "结".repeat(50),
      rationale: "理".repeat(60),
      options: ["1", "2", "3", "4", "5"].map((n) => `Bearer secret_token_${n}_${"文".repeat(40)}`),
      overrideChoice: "改".repeat(50),
      overrideNote: "说".repeat(150),
    });
    expect(codePointLength(saved.topic)).toBe(24);
    expect(codePointLength(saved.conclusion)).toBe(30);
    expect(codePointLength(saved.rationale)).toBe(40);
    expect(saved.options).toHaveLength(4);
    expect(codePointLength(saved.overrideChoice ?? "")).toBe(30);
    expect(codePointLength(saved.overrideNote ?? "")).toBe(120);
  });

  it("fails closed on no precedent, conflict, timeout, parse error, and runtime error while archiving ephemeral handles and staying ReDoS-safe", async () => {
    const bot = makeBot("bot-fb", "alice");
    botStore.upsertBot(bot);

    const makeDel = (id: string, summary: string) => ({
      delegationId: id,
      callerAgentId: "ag_caller",
      callerWorkspaceId: "ws_1",
      callerTitle: "Caller",
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_1",
      botAgentId: "ag_bot_fb",
      actorMemberId: "alice",
      taskSummary: summary,
      intent: "decision" as const,
      mode: "async" as const,
      status: "completed" as const,
      verdict: "escalate_to_user" as const,
      resultSummary: summary,
      callbackDelivered: false,
      taskId: null,
      createdAt: "2026-12-23T02:00:00.000Z",
      updatedAt: "2026-12-23T02:00:00.000Z",
      completedAt: "2026-12-23T02:00:00.000Z",
    });

    const proxy = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({ decisionProxy: cloneDefaultDecisionProxyPolicy() }),
      timeoutMs: 40,
    });

    // 1. No precedent
    const noPrcMock = makeMockPaseo();
    const noPrcRes = await proxy.evaluateDelegationEscalation(
      { delegation: makeDel("del_no_prc", "未登记场景"), bot, summary: "未登记", verdict: null },
      noPrcMock.paseo,
    );
    expect(noPrcMock.createCalls).toHaveLength(0);
    expect(noPrcRes.fallbackToHuman).toBe(true);
    expect(noPrcRes.decision?.ruleHits).toContain("fallback.no_precedent");

    // 2. ReDoS-safe metacharacter pattern executes instantaneously
    const evilPrecedent: DecisionPrecedent = {
      precedentId: "prc_evil",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "(a+)+$",
      ruleSummary: "ReDoS pattern literal",
      preferredChoice: "skip",
      riskFloor: "L1",
      source: "user_md",
      weight: 1,
      overrideCount: 0,
      status: "active",
      updatedAt: "2026-12-22T00:00:00.000Z",
    };
    const startMs = Date.now();
    const redosRes = matchDecisionPrecedents({
      precedents: [evilPrecedent],
      queryText: `${"a".repeat(2000)}!`,
    });
    expect(Date.now() - startMs).toBeLessThan(100);
    expect(redosRes.matched).toHaveLength(0);

    // 3. Conflict at top weight
    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_conf_a",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "重试策略",
      ruleSummary: "重试3次",
      preferredChoice: "retry_3",
      source: "user_md",
      weight: 1.0,
      updatedAt: "2026-12-22T00:00:00.000Z",
    });
    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_conf_b",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "重试策略",
      ruleSummary: "不重试",
      preferredChoice: "no_retry",
      source: "user_md",
      weight: 1.0,
      updatedAt: "2026-12-22T01:00:00.000Z",
    });
    const confMock = makeMockPaseo();
    const confRes = await proxy.evaluateDelegationEscalation(
      { delegation: makeDel("del_conf", "确认重试策略"), bot, summary: "重试策略", verdict: null },
      confMock.paseo,
    );
    expect(confMock.createCalls).toHaveLength(0);
    expect(confRes.decision?.ruleHits).toContain("fallback.precedent_conflict");

    // Higher-weight override resolves conflict cleanly.
    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_override_win",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "重试策略",
      ruleSummary: "推翻后统一重试2次",
      preferredChoice: "retry_2",
      source: "override",
      updatedAt: "2026-12-22T02:00:00.000Z",
    });
    expect(memoryStore.getDecisionPrecedent("prc_override_win")?.weight).toBe(3.0);

    // 4. Timeout + finally cleanup
    const timeoutMock = makeMockPaseo({ createResult: { hang: true, workspaceId: "ws_to_clean" } });
    const timeoutRes = await proxy.evaluateDelegationEscalation(
      {
        delegation: makeDel("del_timeout", "确认重试策略"),
        bot,
        summary: "重试策略",
        verdict: null,
      },
      timeoutMock.paseo,
    );
    expect(timeoutRes.fallbackToHuman).toBe(true);
    expect(timeoutRes.decision?.status).toBe("escalated_human");
    expect(timeoutRes.decision?.ruleHits).toContain("fallback.eval_timeout");
    expect(timeoutMock.archivedAgents).toEqual(["ag_ephemeral_dp"]);
    expect(timeoutMock.workspaceMetaUpdates[0]).toEqual({
      id: "ws_to_clean",
      meta: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE },
    });
    expect(timeoutMock.archivedWorkspaces).toEqual([{ id: "ws_to_clean", force: true }]);
    expect(timeoutMock.createCalls[0]).toMatchObject({
      background: true,
      autoArchive: true,
      labels: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE },
      metadata: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE },
    });
    expect(String(timeoutMock.createCalls[0]?.cwd)).toContain("_decision-proxy");

    // 5. Parse error
    const badJsonMock = makeMockPaseo({ createResult: { lastMessage: "not valid json" } });
    const badJsonRes = await proxy.evaluateDelegationEscalation(
      {
        delegation: makeDel("del_bad_json", "确认重试策略"),
        bot,
        summary: "重试策略",
        verdict: null,
      },
      badJsonMock.paseo,
    );
    expect(badJsonRes.decision?.ruleHits).toContain("fallback.eval_parse_error");

    const missingFieldsMock = makeMockPaseo({
      createResult: { lastMessage: JSON.stringify({ riskTier: "L1" }) },
    });
    const missingFieldsRes = await proxy.evaluateDelegationEscalation(
      {
        delegation: makeDel("del_bad_schema", "确认重试策略"),
        bot,
        summary: "重试策略",
        verdict: null,
      },
      missingFieldsMock.paseo,
    );
    expect(missingFieldsRes.decision?.ruleHits).toContain("fallback.eval_parse_error");

    // 6. Runtime error
    const errMock = makeMockPaseo({ throwOnCreate: new Error("provider boom") });
    const errRes = await proxy.evaluateDelegationEscalation(
      { delegation: makeDel("del_err", "确认重试策略"), bot, summary: "重试策略", verdict: null },
      errMock.paseo,
    );
    expect(errRes.decision?.ruleHits).toContain("fallback.eval_error");
  });

  it("shares precedents across same-owner bots, isolates cross-owner, elevates L2 on 30d override, and counts daily overrides", async () => {
    const botA = makeBot("bot-a", "alice");
    const botB = makeBot("bot-b", "alice");
    const botC = makeBot("bot-c", "bob");
    botStore.upsertBot(botA);
    botStore.upsertBot(botB);
    botStore.upsertBot(botC);

    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_alice_log",
      ownerMemberId: "ALICE",
      domain: "observability",
      scenarioPattern: "日志采样率",
      ruleSummary: "默认 10%",
      preferredChoice: "sample_10",
      riskFloor: "L1",
      source: "user_md",
      weight: 1.0,
      updatedAt: "2026-12-20T00:00:00.000Z",
    });

    const nowMs = Date.parse("2026-12-23T08:00:00.000Z");
    const proxy = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({ decisionProxy: cloneDefaultDecisionProxyPolicy() }),
      now: () => nowMs,
    });

    const run = async (bot: BotDefinition, id: string) => {
      const m = makeMockPaseo();
      const res = await proxy.evaluateDelegationEscalation(
        {
          delegation: {
            delegationId: id,
            callerAgentId: "ag_caller",
            callerWorkspaceId: null,
            callerTitle: null,
            botId: bot.id,
            botName: bot.name,
            botThreadId: "thr_1",
            botAgentId: `ag_${bot.id}`,
            actorMemberId: bot.ownerMemberId,
            taskSummary: "确认日志采样率",
            intent: "decision",
            mode: "async",
            status: "completed",
            verdict: "escalate_to_user",
            resultSummary: "日志采样率",
            callbackDelivered: false,
            taskId: null,
            createdAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString(),
            completedAt: new Date(nowMs).toISOString(),
          },
          bot,
          domain: "observability",
          summary: "日志采样率",
          verdict: "escalate_to_user",
        },
        m.paseo,
      );
      return { res, calls: m.createCalls.length };
    };

    const aRes = await run(botA, "del_a");
    const bRes = await run(botB, "del_b");
    const cRes = await run(botC, "del_c");
    expect(aRes.calls).toBe(1);
    expect(aRes.res.decision?.status).toBe("shadow");
    expect(bRes.calls).toBe(1);
    expect(bRes.res.decision?.status).toBe("shadow");
    expect(cRes.calls).toBe(0);
    expect(cRes.res.decision?.ruleHits).toContain("fallback.no_precedent");

    // Recent override for alice/observability elevates botB to L2.
    memoryStore.insertTaskDecision({
      botId: botA.id,
      ownerMemberId: "alice",
      riskTier: "L1",
      proxyMode: "shadow",
      status: "overridden",
      decidedBy: "human",
      topic: "日志采样率",
      conclusion: "10%",
      ruleHits: ["domain:observability"],
      overriddenAt: "2026-12-22T12:00:00.000Z",
      createdAt: "2026-12-22T10:00:00.000Z",
    });
    memoryStore.insertTaskDecision({
      botId: botA.id,
      ownerMemberId: "alice",
      riskTier: "L1",
      proxyMode: "shadow",
      status: "overridden",
      decidedBy: "human",
      topic: "日志采样率2",
      conclusion: "5%",
      ruleHits: ["domain:observability"],
      overriddenAt: "2026-12-23T01:00:00.000Z",
      createdAt: "2026-12-23T00:30:00.000Z",
    });
    expect(memoryStore.countDailyOverridesForBot(botA.id, "2026-12-23T00:00:00.000Z")).toBe(1);
    expect(memoryStore.countDailyOverridesForBot(botA.id, "2026-12-22T00:00:00.000Z")).toBe(2);

    const bAfterOverride = await run(botB, "del_b_after");
    expect(bAfterOverride.res.decision?.riskTier).toBe("L2");
    expect(bAfterOverride.res.decision?.ruleHits).toContain("l2.recent_owner_domain_override");
  });

  it("computes L2 15-minute cooldown with cross-midnight quietHours pause-and-defer in explicit timezone", () => {
    // 1. No quiet hours -> +15m
    const baseMs = Date.parse("2026-12-23T10:00:00.000Z");
    expect(computeDelayedCommitAfterIso({ nowMs: baseMs, cooldownMinutes: 15 })).toBe(
      "2026-12-23T10:15:00.000Z",
    );

    // 2. Starting inside cross-midnight 23:00-07:00 UTC -> pause until 07:00, then +15m = 07:15
    expect(
      computeDelayedCommitAfterIso({
        nowMs: Date.parse("2026-12-23T02:00:00.000Z"),
        cooldownMinutes: 15,
        quietHoursStart: "23:00",
        quietHoursEnd: "07:00",
        timezone: "UTC",
      }),
    ).toBe("2026-12-23T07:15:00.000Z");

    // 3. Starting 5m before 23:00 UTC -> 5m before + pause overnight + 10m after = 07:10
    expect(
      computeDelayedCommitAfterIso({
        nowMs: Date.parse("2026-12-23T22:55:00.000Z"),
        cooldownMinutes: 15,
        quietHoursStart: "23:00",
        quietHoursEnd: "07:00",
        timezone: "UTC",
      }),
    ).toBe("2026-12-24T07:10:00.000Z");

    // 4. Finishing right at quiet-hours boundary (22:45 + 15m = 23:00) -> defers to 07:00
    expect(
      computeDelayedCommitAfterIso({
        nowMs: Date.parse("2026-12-23T22:45:00.000Z"),
        cooldownMinutes: 15,
        quietHoursStart: "23:00",
        quietHoursEnd: "07:00",
        timezone: "UTC",
      }),
    ).toBe("2026-12-24T07:00:00.000Z");

    // 5. Explicit IANA timezone Asia/Shanghai (UTC+8): 15:00Z = 23:00 CST -> 23:00Z = 07:00 CST -> +15m = 23:15Z
    expect(
      computeDelayedCommitAfterIso({
        nowMs: Date.parse("2026-12-23T15:00:00.000Z"),
        cooldownMinutes: 15,
        quietHoursStart: "23:00",
        quietHoursEnd: "07:00",
        timezone: "Asia/Shanghai",
      }),
    ).toBe("2026-12-23T23:15:00.000Z");
  });

  it("integrates Shadow Mode in BotDelegationCoordinator, projects tasks cleanly without link/deliverable pollution, emits events, and enforces internal guards", async () => {
    const bot = makeBot("bot-int", "alice");
    botStore.upsertBot(bot);
    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_shadow_int",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "默认配置",
      ruleSummary: "使用默认值",
      preferredChoice: "use_default",
      riskFloor: "L1",
      source: "user_md",
      weight: 1.0,
      updatedAt: "2026-12-22T00:00:00.000Z",
    });

    const taskWithDecision = memoryStore.createTask({
      taskId: "tsk_dec_1",
      title: "Task with decision",
      ownerBotId: bot.id,
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
    });
    const taskWithoutDecision = memoryStore.createTask({
      taskId: "tsk_dec_none",
      title: "Task without decision",
      ownerBotId: bot.id,
      status: "pending",
      requesterKind: "member",
      requesterId: "alice",
    });

    const delEsc = memoryStore.createDelegation({
      delegationId: "del_int_esc",
      callerAgentId: "ag_caller_esc",
      callerWorkspaceId: "ws_int",
      callerTitle: "Main",
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_int_1",
      botAgentId: "ag_bot_esc",
      actorMemberId: "alice",
      taskSummary: "确认默认配置方案",
      intent: "review_plan",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      taskId: taskWithDecision.taskId,
      createdAt: "2026-12-23T03:00:00.000Z",
      updatedAt: "2026-12-23T03:00:00.000Z",
    });

    const delIntent = memoryStore.createDelegation({
      delegationId: "del_int_intent",
      callerAgentId: "ag_caller_int",
      callerWorkspaceId: "ws_int",
      callerTitle: "Main",
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_int_2",
      botAgentId: "ag_bot_intent",
      actorMemberId: "alice",
      taskSummary: "选择默认配置项",
      intent: "decision",
      mode: "sync",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      taskId: taskWithDecision.taskId,
      createdAt: "2026-12-23T03:01:00.000Z",
      updatedAt: "2026-12-23T03:01:00.000Z",
    });

    const delPlanGate = memoryStore.createDelegation({
      delegationId: "del_int_pg",
      callerAgentId: "ag_caller_pg",
      callerWorkspaceId: "ws_int",
      callerTitle: "Main",
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_int_3",
      botAgentId: "ag_bot_pg",
      actorMemberId: "alice",
      taskSummary: "计划门控中的默认配置",
      intent: "review_plan",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      taskId: taskWithDecision.taskId,
      createdAt: "2026-12-23T03:02:00.000Z",
      updatedAt: "2026-12-23T03:02:00.000Z",
    });

    const secretStore = new SecretStore({ dataDir: tmpDir });
    const notifications: Array<Record<string, unknown>> = [];
    const botNotifier = {
      sendInAppNotification: vi.fn(async (input: Record<string, unknown>) => {
        notifications.push(input);
        return true;
      }),
    } as unknown as BotNotifier;

    let scheduler!: BotScheduler;
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      getScheduler: () => scheduler,
    });
    scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getHostId: () => "m4",
    });

    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const pushedEvents: BotTaskChangeEvent[] = [];
    const abortCtrl = new AbortController();
    taskService.addSubscriber((ev) => pushedEvents.push(ev), abortCtrl.signal, bot.id);

    const policies: TeamCollabPolicies = {
      enforceWorktreeOnCreate: true,
      blockUnclaimedGitCommitPush: true,
      allowSharedLocalCheckoutCommit: false,
      retentionDays: 90,
      decisionProxy: cloneDefaultDecisionProxyPolicy(),
    };
    const decisionProxy = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => policies,
      now: () => Date.parse("2026-12-23T03:05:00.000Z"),
    });

    const coordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      decisionProxy,
      getScheduler: () => scheduler,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

    const mockPaseo = makeMockPaseo();
    try {
      // 1. verdict === "escalate_to_user" triggers proxy, keeps escalation notification & callback intact
      await coordinator.handleBotTurnAfter({
        botAgentId: delEsc.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "默认配置需要确认\nVERDICT: escalate_to_user",
        paseo: mockPaseo.paseo,
      });
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.title).toBe("Bot escalated review to you");
      expect(mockPaseo.sentMessages.some((m) => m.agentId === delEsc.callerAgentId)).toBe(true);

      // 2. intent === "decision" with verdict === null also triggers proxy
      await coordinator.handleBotTurnAfter({
        botAgentId: delIntent.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "建议沿用默认配置",
        paseo: mockPaseo.paseo,
      });

      // 3. Plan Gate active delegation MUST NOT be intercepted
      (
        coordinator as unknown as {
          activePlanGatesByRequestId: Map<
            string,
            { callerAgentId: string; delegationId: string; botId: string; cancelled: boolean }
          >;
        }
      ).activePlanGatesByRequestId.set("req_pg_1", {
        callerAgentId: delPlanGate.callerAgentId,
        delegationId: delPlanGate.delegationId,
        botId: bot.id,
        cancelled: false,
      });
      await coordinator.handleBotTurnAfter({
        botAgentId: delPlanGate.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "默认配置\nVERDICT: escalate_to_user",
        paseo: mockPaseo.paseo,
      });
      expect(mockPaseo.createCalls).toHaveLength(2);

      // 4. Proxy throwing an error MUST NOT block escalation
      const delThrow = memoryStore.createDelegation({
        delegationId: "del_int_throw",
        callerAgentId: "ag_caller_throw",
        callerWorkspaceId: "ws_int",
        callerTitle: "Main",
        botId: bot.id,
        botName: bot.name,
        botThreadId: "thr_int_4",
        botAgentId: "ag_bot_throw",
        actorMemberId: "alice",
        taskSummary: "异常测试默认配置",
        intent: "review_plan",
        mode: "async",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        completedAt: null,
        taskId: taskWithDecision.taskId,
        createdAt: "2026-12-23T03:03:00.000Z",
        updatedAt: "2026-12-23T03:03:00.000Z",
      });
      const evalSpy = vi
        .spyOn(decisionProxy, "evaluateDelegationEscalation")
        .mockRejectedValueOnce(new Error("unexpected crash"));
      await coordinator.handleBotTurnAfter({
        botAgentId: delThrow.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "请确认\nVERDICT: escalate_to_user",
        paseo: mockPaseo.paseo,
      });
      await vi.waitFor(() => {
        expect(evalSpy).toHaveBeenCalledTimes(1);
      });
      evalSpy.mockRestore();
      expect(notifications).toHaveLength(2);
      expect(mockPaseo.sentMessages.some((m) => m.agentId === delThrow.callerAgentId)).toBe(true);

      // Wait for non-blocking background shadow evaluations to finish persisting.
      await vi.waitFor(() => {
        expect(memoryStore.listTaskDecisions(taskWithDecision.taskId, 20)).toHaveLength(2);
        expect(
          usageLedger.queryAuditEvents({ category: "decision_proxy", limit: 20 }).events,
        ).toHaveLength(2);
        expect(pushedEvents.some((e) => e.eventKind === "decision_recorded")).toBe(true);
      });

      // Verify zero pollution in bot_task_links & bot_task_deliverables
      expect(memoryStore.listTaskLinksForTasks([taskWithDecision.taskId]).size).toBe(0);
      expect(memoryStore.listTaskDeliverables(taskWithDecision.taskId)).toHaveLength(0);

      // Verify task events preserve decision_recorded
      const taskEvents = memoryStore.listTaskEvents(taskWithDecision.taskId, 20);
      expect(taskEvents.filter((e) => e.eventKind === "decision_recorded")).toHaveLength(2);

      // Verify task projection & executor/drift invariance
      const listRes = await taskService.listTasksForMember({
        actorMemberId: "alice",
        botId: bot.id,
      });
      const withDec = listRes.tasks.find((t) => t.taskId === taskWithDecision.taskId)!;
      const withoutDec = listRes.tasks.find((t) => t.taskId === taskWithoutDecision.taskId)!;
      expect(withDec.autoDecisionSummary).toMatchObject({
        total: 2,
        shadowCount: 2,
        pendingReviewCount: 0,
        autoAppliedCount: 0,
        overriddenCount: 0,
        escalatedCount: 0,
      });
      expect(withoutDec.autoDecisionSummary).toBeUndefined();
      expect(deriveBotTaskExecutorKind(withDec)).toEqual({
        executorKind: "self",
        executorKinds: ["self"],
      });
      expect(withDec.driftState).toBe("none");

      const memberDetail = await taskService.getTaskForMember({
        actorMemberId: "alice",
        taskId: taskWithDecision.taskId,
      });
      expect(memberDetail.detail?.decisions).toHaveLength(2);

      const botDetail = await taskService.getTaskForBotTool({
        bot,
        taskId: taskWithDecision.taskId,
      });
      expect(botDetail.decisions).toHaveLength(2);

      // Verify audit events in usage.sqlite
      const audits = usageLedger.queryAuditEvents({ category: "decision_proxy", limit: 20 });
      expect(audits.events).toHaveLength(2);
      for (const ev of audits.events) {
        expect(ev.category).toBe("decision_proxy");
        expect(ev.detail).toBeTruthy();
        expect(codePointLength(ev.detail!)).toBeLessThanOrEqual(500);
        const parsed = JSON.parse(ev.detail!) as Record<string, unknown>;
        expect(parsed).toMatchObject({
          decidedBy: "human",
          taskId: taskWithDecision.taskId,
          proxyMode: "shadow",
        });
        expect(typeof parsed.decisionId).toBe("string");
        expect(["L1", "L2", "L3"]).toContain(parsed.riskTier);
      }

      // Stress-test compact audit detail stays valid JSON <= 500 cp
      const extremeDetail = buildCompactDecisionAuditDetail({
        decidedBy: "proxy",
        decisionId: `dec_${"x".repeat(48)}`,
        taskId: `tsk_${"t".repeat(48)}`,
        riskTier: "L2",
        proxyMode: "auto_l2_delayed",
        status: "pending_review",
        delegationId: `del_${"d".repeat(60)}`,
        ruleHits: Array.from({ length: 12 }, (_, i) => `rule_hit_${i}_${"中".repeat(40)}`),
      });
      expect(codePointLength(extremeDetail)).toBeLessThanOrEqual(480);
      expect(JSON.parse(extremeDetail)).toMatchObject({
        decidedBy: "proxy",
        riskTier: "L2",
        proxyMode: "auto_l2_delayed",
      });
    } finally {
      abortCtrl.abort();
      coordinator.dispose();
      taskService.dispose();
    }
  });

  it("isolates decision-proxy internal agents in helpers, index.server hooks, and records high-risk policy diff audit when leaving shadow mode", async () => {
    const dpAgent = {
      id: "ag_dp_internal",
      cwd: "/tmp/bots/_decision-proxy",
      labels: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE },
      metadata: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE },
    };
    expect(isInternalDecisionProxyAgentRecord(dpAgent)).toBe(true);
    expect(isInternalBotAgentRecord(dpAgent)).toBe(true);
    expect(isInternalBotWorkspaceRecord(dpAgent)).toBe(true);
    expect(isInternalOptimizerAgentRecord(dpAgent)).toBe(false);

    const serverMock = makeMockPluginServer();
    const teardown: PluginCleanup = contribute(serverMock.server, { dataDir: tmpDir });
    try {
      await serverMock.flushInitialReads();

      // Hook guard check: agent.turn.before should immediately skip decision-proxy internal agent
      const turnBeforeHooks = serverMock.registeredHooks.get("agent.turn.before") ?? [];
      expect(turnBeforeHooks.length).toBeGreaterThan(0);
      for (const hook of turnBeforeHooks) {
        const res = await hook({ agent: dpAgent, turnId: "t1" }, { paseo: {} });
        expect(res).toBeUndefined();
      }

      // Policy diff audit: shadow -> auto_l1 records riskLevel = "high"
      const subs = serverMock.settingsSubscribers.get(teamCollabSettings.id) ?? [];
      expect(subs.length).toBeGreaterThan(0);
      const nextValues = teamCollabSettings.schema.parse({
        ...DEFAULT_TEAM_COLLAB_SETTINGS,
        decisionProxy: {
          ...DEFAULT_DECISION_PROXY_POLICY,
          mode: "auto_l1",
        },
      }) as Record<string, unknown>;
      for (const cb of subs) {
        cb({ status: "ready", revision: "rev_2", values: nextValues });
      }

      const auditHandler = serverMock.registeredRpcs.get(teamCollabAuditQueryRpc.name);
      expect(auditHandler).toBeTypeOf("function");
      const res = (await auditHandler!({ category: "policy_change", limit: 20 }, {})) as {
        events: Array<{
          action: string;
          riskLevel: string;
          summary: string;
          detail: string | null;
        }>;
      };
      const hit = res.events.find(
        (ev) =>
          ev.action === "policy.update" && ev.summary.includes("decisionProxy: shadow -> auto_l1"),
      );
      expect(hit).toBeTruthy();
      expect(hit?.riskLevel).toBe("high");
      expect(JSON.parse(hit?.detail ?? "{}")).toMatchObject({
        decisionProxy: {
          from: { mode: "shadow" },
          to: { mode: "auto_l1" },
        },
      });
    } finally {
      await teardown();
    }
  });

  it("H1+L1 regression: delivers notification, syncWaiter, and callback before slow shadow evaluation finishes and catches findTaskIdsByLink errors", async () => {
    const bot = makeBot("bot-h1", "alice");
    botStore.upsertBot(bot);
    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_h1",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "异步放行测试",
      ruleSummary: "默认放行",
      preferredChoice: "pass_through",
      riskFloor: "L1",
      source: "user_md",
      weight: 1.0,
      updatedAt: "2026-12-22T00:00:00.000Z",
    });

    const task = memoryStore.createTask({
      taskId: "tsk_h1_1",
      title: "Non-blocking shadow",
      ownerBotId: bot.id,
      status: "in_progress",
      requesterKind: "member",
      requesterId: "alice",
    });

    const delAsync = memoryStore.createDelegation({
      delegationId: "del_h1_async",
      callerAgentId: "ag_caller_h1_async",
      callerWorkspaceId: "ws_h1",
      callerTitle: "Main",
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_h1_1",
      botAgentId: "ag_bot_h1_async",
      actorMemberId: "alice",
      taskSummary: "异步放行测试",
      intent: "review_plan",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      taskId: task.taskId,
      createdAt: "2026-12-23T04:00:00.000Z",
      updatedAt: "2026-12-23T04:00:00.000Z",
    });

    const delSync = memoryStore.createDelegation({
      delegationId: "del_h1_sync",
      callerAgentId: "ag_caller_h1_sync",
      callerWorkspaceId: "ws_h1",
      callerTitle: "Main",
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_h1_2",
      botAgentId: "ag_bot_h1_sync",
      actorMemberId: "alice",
      taskSummary: "异步放行测试",
      intent: "decision",
      mode: "sync",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      taskId: task.taskId,
      createdAt: "2026-12-23T04:01:00.000Z",
      updatedAt: "2026-12-23T04:01:00.000Z",
    });

    const delL1 = memoryStore.createDelegation({
      delegationId: "del_l1_err",
      callerAgentId: "ag_caller_l1",
      callerWorkspaceId: "ws_h1",
      callerTitle: "Main",
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_h1_3",
      botAgentId: "ag_bot_l1",
      actorMemberId: "alice",
      taskSummary: "异步放行测试",
      intent: "review_plan",
      mode: "async",
      status: "running",
      resultSummary: null,
      callbackDelivered: false,
      completedAt: null,
      taskId: null,
      createdAt: "2026-12-23T04:02:00.000Z",
      updatedAt: "2026-12-23T04:02:00.000Z",
    });

    const secretStore = new SecretStore({ dataDir: tmpDir });
    const notifications: Array<Record<string, unknown>> = [];
    const botNotifier = {
      sendInAppNotification: vi.fn(async (input: Record<string, unknown>) => {
        notifications.push(input);
        return true;
      }),
    } as unknown as BotNotifier;

    let scheduler!: BotScheduler;
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
      getScheduler: () => scheduler,
    });
    scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getHostId: () => "m4",
    });
    const taskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });
    const pushedEvents: BotTaskChangeEvent[] = [];
    const abortCtrl = new AbortController();
    taskService.addSubscriber((ev) => pushedEvents.push(ev), abortCtrl.signal, bot.id);

    const decisionProxy = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({ decisionProxy: cloneDefaultDecisionProxyPolicy() }),
      now: () => Date.parse("2026-12-23T04:05:00.000Z"),
    });
    const coordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      botTaskService: taskService,
      decisionProxy,
      getScheduler: () => scheduler,
      usageLedger,
      botNotifier,
      getHostId: () => "m4",
      getRosterMembers: () => ROSTER,
    });

    const deferredResolvers: Array<() => void> = [];
    const deferredMock = makeMockPaseo({
      onCreate: () => ({
        id: "ag_ephemeral_dp_slow",
        workspaceId: "ws_ephemeral_dp_slow",
        waitForFinish: () =>
          new Promise<{ status: string; lastMessage: string }>((resolve) => {
            deferredResolvers.push(() =>
              resolve({
                status: "idle",
                lastMessage: JSON.stringify({
                  riskTier: "L1",
                  chosenOption: "默认放行",
                  topic: "异步放行",
                  conclusion: "主路径未阻塞",
                  rationale: "后台完成评估",
                  confidence: 0.91,
                  precedentIds: ["prc_h1"],
                  rollbackCost: "low",
                }),
              }),
            );
          }),
        archive: vi.fn(async () => {}),
      }),
    });

    try {
      // Async escalation returns immediately before deferred evaluator resolves.
      await coordinator.handleBotTurnAfter({
        botAgentId: delAsync.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "需要确认\nVERDICT: escalate_to_user",
        paseo: deferredMock.paseo,
      });
      expect(notifications).toHaveLength(1);
      expect(deferredMock.sentMessages.some((m) => m.agentId === delAsync.callerAgentId)).toBe(
        true,
      );
      expect(memoryStore.listTaskDecisions(task.taskId, 20)).toHaveLength(0);

      // Sync waiter resolves immediately before deferred evaluator resolves.
      let syncResolved: unknown = null;
      (
        coordinator as unknown as {
          syncWaiters: Map<
            string,
            { resolve: (ev: unknown) => void; timer: ReturnType<typeof setTimeout> }
          >;
        }
      ).syncWaiters.set(delSync.delegationId, {
        resolve: (ev) => {
          syncResolved = ev;
        },
        timer: setTimeout(() => {}, 10_000),
      });
      await coordinator.handleBotTurnAfter({
        botAgentId: delSync.botAgentId,
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: "建议默认放行",
        paseo: deferredMock.paseo,
      });
      expect(syncResolved).toMatchObject({ kind: "terminal", status: "completed" });
      expect(memoryStore.listTaskDecisions(task.taskId, 20)).toHaveLength(0);

      // Release both deferred evaluations and verify persistence + audit + notification event.
      await vi.waitFor(() => {
        expect(deferredResolvers).toHaveLength(2);
      });
      for (const resolveFn of deferredResolvers) {
        resolveFn();
      }
      await vi.waitFor(() => {
        expect(memoryStore.listTaskDecisions(task.taskId, 20)).toHaveLength(2);
        expect(
          usageLedger.queryAuditEvents({ category: "decision_proxy", limit: 20 }).events,
        ).toHaveLength(2);
        expect(pushedEvents.filter((e) => e.eventKind === "decision_recorded")).toHaveLength(2);
      });

      // L1 regression: findTaskIdsByLink("delegation", ...) throwing inside runDecisionProxyShadow
      // (call #2, after notifyDelegationUpdated call #1) does not block escalation notification or callback.
      const origFindTaskIdsByLink = memoryStore.findTaskIdsByLink.bind(memoryStore);
      let delegationLinkLookups = 0;
      const linkSpy = vi
        .spyOn(memoryStore, "findTaskIdsByLink")
        .mockImplementation((kind, targetId) => {
          if (kind === "delegation" && targetId === delL1.delegationId) {
            delegationLinkLookups += 1;
            if (delegationLinkLookups === 2) {
              throw new Error("sqlite busy");
            }
          }
          return origFindTaskIdsByLink(kind, targetId);
        });
      await expect(
        coordinator.handleBotTurnAfter({
          botAgentId: delL1.botAgentId,
          outcomeKind: "completed",
          stopKind: "completed",
          asksUser: false,
          resultText: "需要确认\nVERDICT: escalate_to_user",
          paseo: deferredMock.paseo,
        }),
      ).resolves.toBeUndefined();
      expect(notifications).toHaveLength(2);
      expect(deferredMock.sentMessages.some((m) => m.agentId === delL1.callerAgentId)).toBe(true);
      await vi.waitFor(() => {
        expect(delegationLinkLookups).toBeGreaterThanOrEqual(2);
      });
      linkSpy.mockRestore();
    } finally {
      abortCtrl.abort();
      coordinator.dispose();
      taskService.dispose();
    }
  });

  it("M1 regression: enforces end-to-end timeout across agents.create hang and queue wait while archiving late handles and preventing slot overshoot", async () => {
    const bot = makeBot("bot-m1", "alice");
    botStore.upsertBot(bot);
    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_m1",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "超时队列测试",
      ruleSummary: "默认配置",
      preferredChoice: "default",
      riskFloor: "L1",
      source: "user_md",
      weight: 1.0,
      updatedAt: "2026-12-22T00:00:00.000Z",
    });

    const makeDel = (id: string) => ({
      delegationId: id,
      callerAgentId: "ag_caller_m1",
      callerWorkspaceId: "ws_m1",
      callerTitle: "Caller",
      botId: bot.id,
      botName: bot.name,
      botThreadId: "thr_m1",
      botAgentId: "ag_bot_m1",
      actorMemberId: "alice",
      taskSummary: "超时队列测试",
      intent: "decision" as const,
      mode: "async" as const,
      status: "completed" as const,
      verdict: "escalate_to_user" as const,
      resultSummary: "超时队列测试",
      callbackDelivered: false,
      taskId: null,
      createdAt: "2026-12-23T05:00:00.000Z",
      updatedAt: "2026-12-23T05:00:00.000Z",
      completedAt: "2026-12-23T05:00:00.000Z",
    });

    // Subcase A: agents.create hangs past timeoutMs -> fallback.eval_timeout, late handle archived, waitForFinish never called.
    const lateArchive = vi.fn(async () => {});
    const lateWait = vi.fn(async () => ({ status: "idle", lastMessage: "{}" }));
    let resolveLateCreate!: (handle: unknown) => void;
    const hangCreateMock = makeMockPaseo({
      onCreate: () =>
        new Promise((resolve) => {
          resolveLateCreate = resolve;
        }),
    });

    const proxyCreateTimeout = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({ decisionProxy: cloneDefaultDecisionProxyPolicy() }),
      timeoutMs: 40,
      maxConcurrent: 1,
    });
    const resCreateTimeout = await proxyCreateTimeout.evaluateDelegationEscalation(
      { delegation: makeDel("del_m1_create"), bot, summary: "超时队列测试", verdict: null },
      hangCreateMock.paseo,
    );
    expect(resCreateTimeout.fallbackToHuman).toBe(true);
    expect(resCreateTimeout.decision?.ruleHits).toContain("fallback.eval_timeout");

    resolveLateCreate({
      id: "ag_late_handle",
      workspaceId: "ws_late_handle",
      waitForFinish: lateWait,
      archive: lateArchive,
    });
    await vi.waitFor(() => {
      expect(lateArchive).toHaveBeenCalledTimes(1);
      expect(hangCreateMock.workspaceMetaUpdates).toContainEqual({
        id: "ws_late_handle",
        meta: { [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE },
      });
      expect(hangCreateMock.archivedWorkspaces).toContainEqual({
        id: "ws_late_handle",
        force: true,
      });
    });
    expect(lateWait).not.toHaveBeenCalled();

    // Subcase B: Queue wait exceeds timeoutMs -> queued request times out without invoking agents.create, and slot stays usable afterward.
    const queueMock = makeMockPaseo();
    const proxyQueue = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({ decisionProxy: cloneDefaultDecisionProxyPolicy() }),
      timeoutMs: 50,
      maxConcurrent: 1,
    });
    const queueInternals = proxyQueue as unknown as {
      acquireConcurrencySlot: (state: { cancelled: boolean }) => Promise<boolean>;
      releaseConcurrencySlot: () => void;
    };
    expect(await queueInternals.acquireConcurrencySlot({ cancelled: false })).toBe(true);
    const queuedRes = await proxyQueue.evaluateDelegationEscalation(
      { delegation: makeDel("del_m1_q_timeout"), bot, summary: "超时队列测试", verdict: null },
      queueMock.paseo,
    );
    expect(queuedRes.fallbackToHuman).toBe(true);
    expect(queuedRes.decision?.ruleHits).toContain("fallback.eval_timeout");
    expect(queueMock.createCalls).toHaveLength(0);
    queueInternals.releaseConcurrencySlot();

    // Subcase C: Synchronous slot transfer keeps active agents.create calls <= maxConcurrent.
    let activeCreates = 0;
    let maxActiveCreates = 0;
    const slotMock = makeMockPaseo({
      onCreate: () => {
        activeCreates += 1;
        maxActiveCreates = Math.max(maxActiveCreates, activeCreates);
        return {
          id: "ag_q_serial",
          workspaceId: "ws_q_serial",
          waitForFinish: () =>
            new Promise<{ status: string; lastMessage: string }>((resolve) => {
              setTimeout(() => {
                resolve({
                  status: "idle",
                  lastMessage: JSON.stringify({
                    riskTier: "L1",
                    chosenOption: "default",
                    topic: "串行槽位",
                    conclusion: "完成评估",
                    rationale: "正常完成",
                    confidence: 0.92,
                    precedentIds: ["prc_m1"],
                    rollbackCost: "low",
                  }),
                });
              }, 20);
            }),
          archive: vi.fn(async () => {
            activeCreates -= 1;
          }),
        };
      },
    });
    const proxySerial = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({ decisionProxy: cloneDefaultDecisionProxyPolicy() }),
      timeoutMs: 500,
      maxConcurrent: 1,
    });
    const [serialA, serialB] = await Promise.all([
      proxySerial.evaluateDelegationEscalation(
        { delegation: makeDel("del_m1_s1"), bot, summary: "超时队列测试", verdict: null },
        slotMock.paseo,
      ),
      proxySerial.evaluateDelegationEscalation(
        { delegation: makeDel("del_m1_s2"), bot, summary: "超时队列测试", verdict: null },
        slotMock.paseo,
      ),
    ]);
    expect(serialA.decision?.status).toBe("shadow");
    expect(serialB.decision?.status).toBe("shadow");
    expect(maxActiveCreates).toBe(1);
  });

  it("M3 regression: clamps persisted and audited proxyMode to shadow even when policy.mode is auto_l1 or auto_l2_delayed", async () => {
    const bot = makeBot("bot-m3", "alice");
    botStore.upsertBot(bot);
    memoryStore.upsertDecisionPrecedent({
      precedentId: "prc_m3",
      ownerMemberId: "alice",
      domain: "general",
      scenarioPattern: "模式钳制测试",
      ruleSummary: "默认通过",
      preferredChoice: "default_ok",
      riskFloor: "L1",
      source: "user_md",
      weight: 1.0,
      updatedAt: "2026-12-22T00:00:00.000Z",
    });

    let mode: "auto_l1" | "auto_l2_delayed" = "auto_l1";
    const proxy = new DecisionProxyService({
      botStore,
      memoryStore,
      usageLedger,
      getPolicies: () => ({
        decisionProxy: {
          ...cloneDefaultDecisionProxyPolicy(),
          mode,
        },
      }),
      now: () => Date.parse("2026-12-23T06:00:00.000Z"),
    });

    const mock = makeMockPaseo();
    const resAutoL1 = await proxy.evaluateDelegationEscalation(
      {
        delegation: {
          delegationId: "del_m3_l1",
          callerAgentId: "ag_caller_m3",
          callerWorkspaceId: "ws_m3",
          callerTitle: "Caller",
          botId: bot.id,
          botName: bot.name,
          botThreadId: "thr_m3",
          botAgentId: "ag_bot_m3",
          actorMemberId: "alice",
          taskSummary: "模式钳制测试",
          intent: "decision",
          mode: "async",
          status: "completed",
          verdict: "escalate_to_user",
          resultSummary: "模式钳制测试",
          callbackDelivered: false,
          taskId: null,
          createdAt: "2026-12-23T06:00:00.000Z",
          updatedAt: "2026-12-23T06:00:00.000Z",
          completedAt: "2026-12-23T06:00:00.000Z",
        },
        bot,
        summary: "模式钳制测试",
        verdict: "escalate_to_user",
      },
      mock.paseo,
    );
    expect(resAutoL1.passThroughToHuman).toBe(true);
    expect(resAutoL1.decision?.proxyMode).toBe("shadow");
    expect(resAutoL1.decision?.status).toBe("shadow");
    expect(resAutoL1.decision?.decidedBy).toBe("human");

    mode = "auto_l2_delayed";
    const resL3 = await proxy.evaluateDelegationEscalation(
      {
        delegation: {
          delegationId: "del_m3_l3",
          callerAgentId: "ag_caller_m3",
          callerWorkspaceId: "ws_m3",
          callerTitle: "Caller",
          botId: bot.id,
          botName: bot.name,
          botThreadId: "thr_m3",
          botAgentId: "ag_bot_m3",
          actorMemberId: "alice",
          taskSummary: "git push --force 强推",
          intent: "decision",
          mode: "async",
          status: "completed",
          verdict: "escalate_to_user",
          resultSummary: "git push --force",
          callbackDelivered: false,
          taskId: null,
          createdAt: "2026-12-23T06:00:00.000Z",
          updatedAt: "2026-12-23T06:00:00.000Z",
          completedAt: "2026-12-23T06:00:00.000Z",
        },
        bot,
        summary: "git push --force",
        verdict: "escalate_to_user",
      },
      mock.paseo,
    );
    expect(resL3.decision?.proxyMode).toBe("shadow");
    expect(resL3.decision?.status).toBe("escalated_human");
    expect(resL3.decision?.decidedBy).toBe("human");

    const audits = usageLedger.queryAuditEvents({ category: "decision_proxy", limit: 10 });
    expect(audits.events).toHaveLength(2);
    for (const ev of audits.events) {
      const parsed = JSON.parse(ev.detail!) as Record<string, unknown>;
      expect(parsed.proxyMode).toBe("shadow");
      expect(parsed.decidedBy).toBe("human");
    }
  });
});
