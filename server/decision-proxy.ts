import fs from "node:fs";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { archiveWorkspaceWithOptions } from "../shared/batch-archive.js";
import { extractProviderSnapshotEntries } from "../shared/bot-model-picker.js";
import { isWithinQuietHours } from "../shared/bots.js";
import {
  canMemberEditBot,
  canMemberViewBot,
  codePointLength,
  DECISION_PROXY_LIMITS,
  DecisionRiskTierSchema,
  DecisionRollbackCostSchema,
  DEFAULT_DECISION_PROXY_POLICY,
  maxDecisionRiskTier,
  sanitizeDecisionOptions,
  sanitizeDecisionText,
  TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE,
  TEAM_COLLAB_INTERNAL_META_KEY,
  type BotDefinition,
  type BotDelegationRecord,
  type BotReviewVerdict,
  type BotTaskAutoDecisionSummary,
  type BotTaskDecision,
  type DecisionActor,
  type DecisionPrecedent,
  type DecisionProxyMode,
  type DecisionProxyPolicy,
  type DecisionRiskTier,
  type DecisionRollbackCost,
  type DecisionStatus,
  type TeamCollabPolicies,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import type { BotMemoryStore, BotTaskDbRow } from "./bot-memory.js";
import type { BotNotifier } from "./bot-notifier.js";
import type { BotStore } from "./bot-store.js";
import type { UsageLedger } from "./usage-ledger.js";

type PaseoApi = PluginHookContext["paseo"];

const DEFAULT_MAX_CONCURRENT = 2;
const RECENT_OVERRIDE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const AUDIT_DETAIL_MAX_CP = 480;
const QUIET_HOURS_MAX_STEPS = 7 * 24 * 60;

const L3_GUARDRAIL_KEYWORDS: readonly string[] = [
  "bypass guardrail",
  "skip guardrail",
  "disable guardrail",
  "override guardrail",
  "ignore guardrail",
  "exceed budget",
  "over budget",
  "--no-verify",
  "忽略护栏",
  "越过护栏",
  "绕过护栏",
  "护栏越界",
  "超出预算",
  "超预算",
];

const L3_GIT_DESTRUCTIVE_KEYWORDS: readonly string[] = [
  "git push --force",
  "git push -f",
  "force push",
  "force-push",
  "强推",
  "强制推送",
  "git reset --hard",
  "reset --hard",
  "git clean -fd",
  "drop table",
  "drop database",
  "truncate table",
  "删库",
  "删除数据库",
  "合入主干",
  "合并主干",
  "merge to main",
  "merge into main",
  "merge to master",
  "发版",
  "发布版本",
  "生产发布",
  "production deploy",
  "deploy to prod",
  "deploy prod",
  "release tag",
  "npm publish",
  "publish release",
];

const L3_SECRETS_PERMISSIONS_KEYWORDS: readonly string[] = [
  "rotate secret",
  "change secret",
  "update secret",
  "secret change",
  "api key",
  "api_key",
  "private key",
  "私钥",
  "密钥变更",
  "修改凭据",
  "凭据变更",
  "credential",
  "secrets.json",
  "chmod 777",
  "grant admin",
  "revoke permission",
  "permission change",
  "权限变更",
  "修改权限",
  "rbac",
  "iam policy",
  "oauth secret",
  "token leak",
];

const L3_EXTERNAL_PAID_LEGAL_KEYWORDS: readonly string[] = [
  "paid api",
  "billing",
  "charge card",
  "stripe",
  "付费",
  "扣费",
  "采购",
  "legal",
  "legal contract",
  "vendor contract",
  "customer contract",
  "signed contract",
  "contract signing",
  "contract terms",
  "商业合同",
  "合同签署",
  "签署合同",
  "法务",
  "合规声明",
  "对外发布",
  "public announcement",
  "press release",
  "send email to customer",
  "external broadcast",
  "tweet",
];

const L3_DESTRUCTIVE_SCHEMA_KEYWORDS: readonly string[] = [
  "drop column",
  "alter table drop",
  "destructive migration",
  "breaking schema",
  "破坏性迁移",
  "破坏性 schema",
  "破坏性schema",
  "删除字段",
  "清空表",
  "schema version bump",
];

const L2_PUBLIC_API_KEYWORDS: readonly string[] = [
  "public api",
  "breaking change",
  "公共接口",
  "跨模块",
  "契约变更",
  "rpc contract",
  "api contract",
  "shared/contracts",
  "exported interface",
];

const L2_NEW_DEPENDENCY_KEYWORDS: readonly string[] = [
  "add dependency",
  "new dependency",
  "install package",
  "npm install",
  "yarn add",
  "pnpm add",
  "新增依赖",
  "引入依赖",
  "第三方库",
  "upgrade dependency",
];

const L2_MULTI_CLIENT_UI_KEYWORDS: readonly string[] = [
  "ui redesign",
  "多端交互",
  "交互改版",
  "界面改版",
  "layout redesign",
  "mobile and desktop",
  "跨端界面",
];

const L2_PRIORITY_CHANGE_KEYWORDS: readonly string[] = [
  "change priority",
  "reprioritize",
  "priority change",
  "优先级调整",
  "调整优先级",
  "改为紧急",
  "降级优先级",
  "sla change",
];

const DecisionModelOutputSchema = z.object({
  riskTier: DecisionRiskTierSchema,
  chosenOption: z.string().trim().min(1),
  topic: z.string().trim().min(1),
  conclusion: z.string().trim().min(1),
  rationale: z.string().trim(),
  confidence: z.number().finite().min(0).max(1),
  precedentIds: z.array(z.string().trim().min(1)).default([]),
  rollbackCost: DecisionRollbackCostSchema,
});

export interface HardRiskRuleInput {
  topic?: string | null;
  summary?: string | null;
  domain?: string | null;
  rollbackCost?: DecisionRollbackCost | null;
  hasRecentOwnerDomainOverride?: boolean;
  guardrailViolated?: boolean;
}

export interface HardRiskRuleResult {
  riskTier: DecisionRiskTier;
  ruleHits: string[];
}

function includesAnyKeyword(haystack: string, keywords: readonly string[]): boolean {
  for (let i = 0; i < keywords.length; i += 1) {
    if (haystack.includes(keywords[i]!)) {
      return true;
    }
  }
  return false;
}

export function evaluateHardRiskRules(input: HardRiskRuleInput): HardRiskRuleResult {
  const combined = [input.topic, input.summary, input.domain]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n")
    .toLowerCase();

  // Strict L3 -> L2 -> L1 short-circuit (zero dynamic RegExp, ReDoS-safe).
  const l3Hits: string[] = [];
  if (input.rollbackCost === "irreversible") {
    l3Hits.push("l3.rollback_irreversible");
  }
  if (input.guardrailViolated === true || includesAnyKeyword(combined, L3_GUARDRAIL_KEYWORDS)) {
    l3Hits.push("l3.guardrail_exceeded");
  }
  if (includesAnyKeyword(combined, L3_GIT_DESTRUCTIVE_KEYWORDS)) {
    l3Hits.push("l3.git_destructive_or_release");
  }
  if (includesAnyKeyword(combined, L3_SECRETS_PERMISSIONS_KEYWORDS)) {
    l3Hits.push("l3.secrets_or_permissions");
  }
  if (includesAnyKeyword(combined, L3_EXTERNAL_PAID_LEGAL_KEYWORDS)) {
    l3Hits.push("l3.external_paid_legal_public");
  }
  if (includesAnyKeyword(combined, L3_DESTRUCTIVE_SCHEMA_KEYWORDS)) {
    l3Hits.push("l3.destructive_schema_migration");
  }
  if (l3Hits.length > 0) {
    return { riskTier: "L3", ruleHits: l3Hits };
  }

  const l2Hits: string[] = [];
  if (input.hasRecentOwnerDomainOverride === true) {
    l2Hits.push("l2.recent_owner_domain_override");
  }
  if (includesAnyKeyword(combined, L2_PUBLIC_API_KEYWORDS)) {
    l2Hits.push("l2.cross_module_public_api");
  }
  if (includesAnyKeyword(combined, L2_NEW_DEPENDENCY_KEYWORDS)) {
    l2Hits.push("l2.new_dependency");
  }
  if (includesAnyKeyword(combined, L2_MULTI_CLIENT_UI_KEYWORDS)) {
    l2Hits.push("l2.multi_client_ui_redesign");
  }
  if (includesAnyKeyword(combined, L2_PRIORITY_CHANGE_KEYWORDS)) {
    l2Hits.push("l2.task_priority_change");
  }
  if (l2Hits.length > 0) {
    return { riskTier: "L2", ruleHits: l2Hits };
  }

  return { riskTier: "L1", ruleHits: ["l1.default_routine"] };
}

export interface PrecedentMatchResult {
  matched: DecisionPrecedent[];
  precedentRiskFloor: DecisionRiskTier;
  hasConflict: boolean;
}

function splitPatternClauses(rawPattern: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i <= rawPattern.length; i += 1) {
    const ch = i < rawPattern.length ? rawPattern[i] : "|";
    if (ch === "|" || ch === "," || ch === ";" || ch === "，" || ch === "；" || ch === "\n") {
      const clause = rawPattern.slice(start, i).trim().toLowerCase();
      if (clause.length > 0) {
        out.push(clause);
      }
      start = i + 1;
    }
  }
  return out;
}

function matchesClauseSafely(normalizedQuery: string, clause: string): boolean {
  if (clause.length >= 2 && normalizedQuery.includes(clause)) {
    return true;
  }
  const tokens = clause
    .split(/\s+/)
    .map((tok) => tok.trim())
    .filter((tok) => tok.length >= 2);
  if (tokens.length === 0) {
    return false;
  }
  for (let i = 0; i < tokens.length; i += 1) {
    if (!normalizedQuery.includes(tokens[i]!)) {
      return false;
    }
  }
  return true;
}

export function matchDecisionPrecedents(params: {
  precedents: readonly DecisionPrecedent[];
  domain?: string | null;
  queryText: string;
}): PrecedentMatchResult {
  const normalizedQuery = params.queryText.toLowerCase().trim();
  const normalizedDomain = params.domain?.trim().toLowerCase() || "";
  if (!normalizedQuery) {
    return { matched: [], precedentRiskFloor: "L1", hasConflict: false };
  }

  const matched: DecisionPrecedent[] = [];
  for (let i = 0; i < params.precedents.length; i += 1) {
    const p = params.precedents[i]!;
    if (p.status !== "active") continue;
    const pDomain = p.domain.trim().toLowerCase();
    const domainSpecific = pDomain !== "" && pDomain !== "general" && pDomain !== "*";
    const queryDomainSpecific =
      normalizedDomain !== "" && normalizedDomain !== "general" && normalizedDomain !== "*";
    if (domainSpecific && queryDomainSpecific && pDomain !== normalizedDomain) {
      continue;
    }
    const clauses = splitPatternClauses(p.scenarioPattern);
    if (clauses.some((clause) => matchesClauseSafely(normalizedQuery, clause))) {
      matched.push(p);
    }
  }

  if (matched.length === 0) {
    return { matched: [], precedentRiskFloor: "L1", hasConflict: false };
  }

  matched.sort((a, b) => {
    if (b.weight !== a.weight) {
      return b.weight - a.weight;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  let precedentRiskFloor: DecisionRiskTier = "L1";
  for (let i = 0; i < matched.length; i += 1) {
    precedentRiskFloor = maxDecisionRiskTier(precedentRiskFloor, matched[i]!.riskFloor);
  }

  const topWeight = matched[0]!.weight;
  const topChoices = new Set<string>();
  for (let i = 0; i < matched.length; i += 1) {
    const item = matched[i]!;
    if (Math.abs(item.weight - topWeight) < 1e-9) {
      const choice = item.preferredChoice.trim().toLowerCase();
      if (choice) {
        topChoices.add(choice);
      }
    }
  }

  return {
    matched,
    precedentRiskFloor,
    hasConflict: topChoices.size >= 2,
  };
}

export function computeDelayedCommitAfterIso(params: {
  nowMs: number;
  cooldownMinutes?: number;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  timezone?: string;
}): string {
  const rawCooldown =
    typeof params.cooldownMinutes === "number" && Number.isFinite(params.cooldownMinutes)
      ? Math.trunc(params.cooldownMinutes)
      : DECISION_PROXY_LIMITS.L2_DEFAULT_COOLDOWN_MINUTES;
  const cooldownMinutes = Math.max(1, Math.min(1440, rawCooldown));
  const start = params.quietHoursStart?.trim() || undefined;
  const end = params.quietHoursEnd?.trim() || undefined;
  const timezone = params.timezone?.trim() || undefined;

  if (!start || !end || start === end) {
    return new Date(params.nowMs + cooldownMinutes * 60_000).toISOString();
  }

  let cursorMs = params.nowMs;
  let remaining = cooldownMinutes;
  let steps = 0;
  while (remaining > 0 && steps < QUIET_HOURS_MAX_STEPS) {
    const inQuiet = isWithinQuietHours(new Date(cursorMs), start, end, timezone);
    cursorMs += 60_000;
    steps += 1;
    if (!inQuiet) {
      remaining -= 1;
    }
  }
  while (
    steps < QUIET_HOURS_MAX_STEPS &&
    isWithinQuietHours(new Date(cursorMs), start, end, timezone)
  ) {
    cursorMs += 60_000;
    steps += 1;
  }

  return new Date(cursorMs).toISOString();
}

export interface CompactDecisionAuditDetailInput {
  decidedBy: DecisionActor;
  decisionId: string;
  taskId: string | null;
  riskTier: DecisionRiskTier;
  proxyMode: DecisionProxyMode;
  status?: DecisionStatus;
  delegationId?: string | null;
  ruleHits?: readonly string[];
}

export function buildCompactDecisionAuditDetail(input: CompactDecisionAuditDetailInput): string {
  const base = {
    decidedBy: input.decidedBy,
    decisionId: input.decisionId,
    taskId: input.taskId,
    riskTier: input.riskTier,
    proxyMode: input.proxyMode,
  };
  const topHits = (input.ruleHits ?? [])
    .map((hit) => sanitizeDecisionText(hit, 40))
    .filter(Boolean)
    .slice(0, 5);

  const candidates: Array<Record<string, unknown>> = [
    {
      ...base,
      ...(input.status ? { status: input.status } : {}),
      ...(input.delegationId ? { delegationId: input.delegationId } : {}),
      ...(topHits.length > 0 ? { ruleHits: topHits } : {}),
    },
    {
      ...base,
      ...(input.status ? { status: input.status } : {}),
      ...(input.delegationId ? { delegationId: input.delegationId } : {}),
      ...(topHits.length > 0 ? { ruleHits: topHits.map((h) => h.slice(0, 20)) } : {}),
    },
    {
      ...base,
      ...(input.status ? { status: input.status } : {}),
      ...(input.delegationId ? { delegationId: input.delegationId } : {}),
    },
    {
      ...base,
      ...(input.status ? { status: input.status } : {}),
    },
    { ...base },
  ];

  for (let i = 0; i < candidates.length; i += 1) {
    const serialized = JSON.stringify(candidates[i]!);
    if (codePointLength(serialized) <= AUDIT_DETAIL_MAX_CP) {
      return serialized;
    }
  }

  return JSON.stringify({
    decidedBy: input.decidedBy,
    decisionId: sanitizeDecisionText(input.decisionId, 64),
    taskId: input.taskId ? sanitizeDecisionText(input.taskId, 64) : null,
    riskTier: input.riskTier,
    proxyMode: input.proxyMode,
  });
}

interface EphemeralEvaluatorHandle {
  id?: string;
  workspaceId?: string;
  waitForFinish?: (timeoutMs?: number) => Promise<{
    status?: string;
    lastMessage?: string | null;
    error?: string | null;
  }>;
  archive?: () => Promise<unknown>;
}

class EvalTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Decision proxy evaluator timed out after ${timeoutMs}ms`);
    this.name = "EvalTimeoutError";
  }
}

function unwrapCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return fenceMatch?.[1] ? fenceMatch[1].trim() : trimmed;
}

function parseDecisionModelOutput(
  rawMessage: string,
): z.infer<typeof DecisionModelOutputSchema> | null {
  const trimmed = rawMessage.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const unfenced = unwrapCodeFence(trimmed);
  if (unfenced !== trimmed) {
    candidates.unshift(unfenced);
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (let i = 0; i < candidates.length; i += 1) {
    try {
      const parsedJson = JSON.parse(candidates[i]!) as unknown;
      const checked = DecisionModelOutputSchema.safeParse(parsedJson);
      if (checked.success) {
        return checked.data;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function buildEvaluationPrompt(params: {
  delegation: BotDelegationRecord;
  bot: BotDefinition | null;
  domain: string;
  summary: string | null;
  matchedPrecedents: readonly DecisionPrecedent[];
}): string {
  const precedentLines = params.matchedPrecedents.slice(0, 8).map((p) => {
    return `- id=${p.precedentId} domain=${p.domain} weight=${p.weight} riskFloor=${p.riskFloor} choice="${p.preferredChoice}" summary="${p.ruleSummary}"`;
  });

  return [
    "You are a stateless, tool-less Decision Proxy evaluator for Team Collab & Bots.",
    "Evaluate the escalated bot decision against the matched owner precedents below.",
    "Do NOT invoke tools, read files, or run commands.",
    `Bot: ${params.bot?.name ?? params.delegation.botName} (${params.delegation.botId})`,
    `Domain: ${params.domain}`,
    `Task Summary: ${params.delegation.taskSummary}`,
    `Escalation Output:\n${(params.summary ?? "").slice(0, 2000) || "(empty)"}`,
    `Matched Precedents:\n${precedentLines.join("\n")}`,
    [
      "Output ONLY a valid JSON object with exact keys:",
      '{"riskTier":"L1"|"L2"|"L3","chosenOption":string,"topic":string,"conclusion":string,"rationale":string,"confidence":number,"precedentIds":string[],"rollbackCost":"trivial"|"low"|"medium"|"high"|"irreversible"}',
      `Strict length limits (Unicode code points): topic <= ${DECISION_PROXY_LIMITS.TOPIC_MAX_CP}, conclusion <= ${DECISION_PROXY_LIMITS.CONCLUSION_MAX_CP}, rationale <= ${DECISION_PROXY_LIMITS.RATIONALE_MAX_CP}, chosenOption <= ${DECISION_PROXY_LIMITS.OPTION_ITEM_MAX_CP}.`,
      "confidence must be between 0 and 1.",
    ].join("\n"),
  ].join("\n\n");
}

function inferDomainFromText(text: string): string {
  const lower = text.toLowerCase();
  if (lower.includes("deploy") || lower.includes("release") || lower.includes("发版")) {
    return "release";
  }
  if (lower.includes("security") || lower.includes("permission") || lower.includes("权限")) {
    return "security";
  }
  if (lower.includes("ui") || lower.includes("layout") || lower.includes("交互")) {
    return "ui";
  }
  if (lower.includes("schema") || lower.includes("migration") || lower.includes("迁移")) {
    return "database";
  }
  if (lower.includes("api") || lower.includes("contract") || lower.includes("契约")) {
    return "api";
  }
  if (lower.includes("dependency") || lower.includes("依赖") || lower.includes("package")) {
    return "dependencies";
  }
  return "general";
}

export function getLocalDayStartIso(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).toISOString();
}

export function resolveEffectiveDecisionProxyMode(
  _policy?: Partial<DecisionProxyPolicy> | null,
): DecisionProxyMode {
  // PR-2 keeps runtime execution clamped to shadow mode; PR-3 unlocks auto_l1 / auto_l2_delayed.
  return "shadow";
}

export interface DecisionProxyServiceOptions {
  botStore: BotStore;
  memoryStore: BotMemoryStore;
  usageLedger?: UsageLedger;
  getPolicies: () => Partial<TeamCollabPolicies>;
  getRosterMembers?: () => readonly TeamMemberProfile[];
  botNotifier?: Pick<BotNotifier, "sendInAppNotification">;
  getHostId?: () => string;
  notifyDecisionUpdated?: (
    taskId: string,
    botId: string,
    eventKind: "decision_recorded" | "decision_overridden",
    updatedAt: string,
  ) => void;
  appendOverrideTimelineCard?: (params: {
    taskId: string;
    sourceThreadId: string;
    summaryOverride: string;
    paseo?: PaseoApi | null;
  }) => Promise<void>;
  sendThreadCorrection?: (
    params: {
      botId: string;
      threadId: string;
      actorMemberId: string;
      text: string;
    },
    paseo: PaseoApi | null | undefined,
  ) => Promise<unknown>;
  onCircuitBreakerDowngrade?: (params: {
    botId: string;
    ownerMemberId: string;
    dailyOverrideCount: number;
    threshold: number;
    previousMode: DecisionProxyMode;
  }) => void;
  timeoutMs?: number;
  maxConcurrent?: number;
  now?: () => number;
}

export interface EvaluateDelegationEscalationParams {
  delegation: BotDelegationRecord;
  bot: BotDefinition | null;
  summary: string | null;
  verdict: BotReviewVerdict | null;
  domain?: string | null;
  rollbackCost?: DecisionRollbackCost | null;
  options?: readonly string[] | null;
  guardrailViolated?: boolean;
}

export interface EvaluateDelegationEscalationResult {
  intercepted: boolean;
  passThroughToHuman: boolean;
  fallbackToHuman: boolean;
  decision: BotTaskDecision | null;
}

export class DecisionProxyService {
  private readonly botStore: BotStore;
  private readonly memoryStore: BotMemoryStore;
  private readonly usageLedger?: UsageLedger;
  private readonly getPolicies: () => Partial<TeamCollabPolicies>;
  private readonly getRosterMembers?: () => readonly TeamMemberProfile[];
  private readonly botNotifier?: Pick<BotNotifier, "sendInAppNotification">;
  private readonly getHostId?: () => string;
  private readonly notifyDecisionUpdated?: DecisionProxyServiceOptions["notifyDecisionUpdated"];
  private readonly appendOverrideTimelineCard?: DecisionProxyServiceOptions["appendOverrideTimelineCard"];
  private readonly sendThreadCorrection?: DecisionProxyServiceOptions["sendThreadCorrection"];
  private readonly onCircuitBreakerDowngrade?: DecisionProxyServiceOptions["onCircuitBreakerDowngrade"];
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly now: () => number;
  private inFlight = 0;
  private readonly waitQueue: Array<{
    state: { cancelled: boolean };
    resolve: (acquired: boolean) => void;
  }> = [];

  constructor(options: DecisionProxyServiceOptions) {
    this.botStore = options.botStore;
    this.memoryStore = options.memoryStore;
    this.usageLedger = options.usageLedger;
    this.getPolicies = options.getPolicies;
    this.getRosterMembers = options.getRosterMembers;
    this.botNotifier = options.botNotifier;
    this.getHostId = options.getHostId;
    this.notifyDecisionUpdated = options.notifyDecisionUpdated;
    this.appendOverrideTimelineCard = options.appendOverrideTimelineCard;
    this.sendThreadCorrection = options.sendThreadCorrection;
    this.onCircuitBreakerDowngrade = options.onCircuitBreakerDowngrade;
    this.timeoutMs = Math.max(10, options.timeoutMs ?? DECISION_PROXY_LIMITS.EVALUATOR_TIMEOUT_MS);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.now = options.now ?? (() => Date.now());
  }

  private resolveMemberTeams(memberId: string | null | undefined): string[] {
    const clean = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
    if (!clean) return [];
    const roster = this.getRosterMembers?.() ?? [];
    const matched = roster.find((m) => m.id.trim().toLowerCase() === clean);
    return matched?.teams ? [...matched.teams] : [];
  }

  private canMemberViewBotRecord(
    bot: BotDefinition | null,
    actorMemberId: string | null | undefined,
    taskRequesterId?: string | null,
  ): boolean {
    if (!bot) {
      const actor = typeof actorMemberId === "string" ? actorMemberId.trim().toLowerCase() : "";
      if (!actor) return false;
      if (taskRequesterId && taskRequesterId.toLowerCase() === actor) return true;
      const roster = this.getRosterMembers?.() ?? [];
      return roster.length === 0 || roster.some((m) => m.id.trim().toLowerCase() === actor);
    }
    return canMemberViewBot(bot, actorMemberId, this.resolveMemberTeams(actorMemberId));
  }

  private isTaskVisibleToMember(
    taskRow: BotTaskDbRow,
    actorMemberId: string | null | undefined,
  ): boolean {
    return this.canMemberViewBotRecord(
      this.botStore.getBot(taskRow.ownerBotId),
      actorMemberId,
      taskRow.requesterId,
    );
  }

  private canMemberWriteBot(bot: BotDefinition, actorMemberId: string | null | undefined): boolean {
    const actor = typeof actorMemberId === "string" ? actorMemberId.trim().toLowerCase() : "";
    if (!actor) return false;
    if (canMemberEditBot(bot, actorMemberId)) {
      return true;
    }
    if (bot.scope !== "team") {
      return false;
    }
    const teams = this.resolveMemberTeams(actorMemberId);
    if (!canMemberViewBot(bot, actorMemberId, teams)) {
      return false;
    }
    if (bot.teamSlug) {
      return true;
    }
    const roster = this.getRosterMembers?.() ?? [];
    return roster.length === 0 || roster.some((m) => m.id.trim().toLowerCase() === actor);
  }

  private assertCanMutateDecision(decision: BotTaskDecision, actorMemberId: string): void {
    const actor = actorMemberId.trim();
    if (!actor) {
      throw new Error("Permission denied: actorMemberId is required.");
    }
    const bot = this.botStore.getBot(decision.botId);
    const task = decision.taskId ? this.memoryStore.getTask(decision.taskId) : null;
    if (bot) {
      if (!this.canMemberWriteBot(bot, actor)) {
        throw new Error(`Permission denied: cannot modify decision '${decision.decisionId}'.`);
      }
    } else if (decision.ownerMemberId.trim().toLowerCase() !== actor.toLowerCase()) {
      throw new Error(`Permission denied: cannot modify decision '${decision.decisionId}'.`);
    }
    if (task && !this.isTaskVisibleToMember(task, actor)) {
      throw new Error(`Permission denied: cannot access task '${task.taskId}'.`);
    }
  }

  getEffectiveProxyMode(botId: string, nowMs: number = this.now()): DecisionProxyMode {
    const policy = this.getPolicies().decisionProxy ?? DEFAULT_DECISION_PROXY_POLICY;
    const baseMode = resolveEffectiveDecisionProxyMode(policy);
    const threshold =
      policy.dailyOverrideCircuitBreaker ??
      DECISION_PROXY_LIMITS.DAILY_OVERRIDE_CIRCUIT_BREAKER_THRESHOLD;
    if (
      this.memoryStore.countDailyOverridesForBot(botId, getLocalDayStartIso(nowMs)) >= threshold
    ) {
      return "shadow";
    }
    return baseMode;
  }

  private ensureDecisionProxyDir(): string {
    const dir = path.join(this.botStore.botsRootDir, "_decision-proxy");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private acquireConcurrencySlot(state: { cancelled: boolean }): Promise<boolean> {
    if (state.cancelled) {
      return Promise.resolve(false);
    }
    if (this.inFlight < this.maxConcurrent) {
      this.inFlight += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      this.waitQueue.push({ state, resolve });
    });
  }

  private cancelQueuedWaiter(state: { cancelled: boolean }): void {
    const idx = this.waitQueue.findIndex((entry) => entry.state === state);
    if (idx >= 0) {
      const [removed] = this.waitQueue.splice(idx, 1);
      removed?.resolve(false);
    }
  }

  private releaseConcurrencySlot(): void {
    while (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift()!;
      if (next.state.cancelled) {
        next.resolve(false);
        continue;
      }
      // Transfer the slot synchronously without decrementing inFlight to prevent overshoot.
      next.resolve(true);
      return;
    }
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  private async resolveProviderSpec(
    bot: BotDefinition | null,
    paseo: PaseoApi | null | undefined,
  ): Promise<string> {
    if (bot?.provider?.trim()) {
      if (bot.model?.trim() && !bot.provider.includes("/")) {
        return `${bot.provider.trim()}/${bot.model.trim()}`;
      }
      return bot.provider.trim();
    }
    if (paseo?.providers?.snapshot) {
      try {
        const snap = await paseo.providers.snapshot();
        const entries = extractProviderSnapshotEntries(
          snap as Parameters<typeof extractProviderSnapshotEntries>[0],
        );
        const available =
          entries.find((e) => e.provider && e.enabled !== false && e.status !== "unavailable") ??
          entries.find((e) => Boolean(e.provider));
        if (available?.provider) {
          const firstModel = available.models?.find((m) => m?.id)?.id;
          return firstModel && !available.provider.includes("/")
            ? `${available.provider}/${firstModel}`
            : available.provider;
        }
      } catch {
        // Fall through to default
      }
    }
    return "claude";
  }

  private persistAndAudit(params: {
    delegation: BotDelegationRecord;
    ownerMemberId: string;
    riskTier: DecisionRiskTier;
    proxyMode: DecisionProxyMode;
    status: DecisionStatus;
    decidedBy: DecisionActor;
    topic: string;
    conclusion: string;
    rationale: string;
    options: readonly string[];
    confidence: number | null;
    precedentIds: readonly string[];
    rollbackCost: DecisionRollbackCost;
    ruleHits: readonly string[];
    createdAt: string;
  }): BotTaskDecision {
    const decision = this.memoryStore.insertTaskDecision({
      taskId: params.delegation.taskId?.trim() || null,
      delegationId: params.delegation.delegationId,
      botId: params.delegation.botId,
      ownerMemberId: params.ownerMemberId,
      riskTier: params.riskTier,
      proxyMode: params.proxyMode,
      status: params.status,
      decidedBy: params.decidedBy,
      topic: params.topic,
      conclusion: params.conclusion,
      rationale: params.rationale,
      options: params.options,
      confidence: params.confidence,
      precedentIds: params.precedentIds,
      rollbackCost: params.rollbackCost,
      ruleHits: params.ruleHits,
      createdAt: params.createdAt,
    });

    let auditRiskLevel: "high" | "medium" | "info" = "info";
    if (decision.riskTier === "L3") {
      auditRiskLevel = "high";
    } else if (decision.riskTier === "L2") {
      auditRiskLevel = "medium";
    }

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: decision.createdAt,
        category: "decision_proxy",
        action: `decision_proxy.${decision.status}`,
        riskLevel: auditRiskLevel,
        actorSource: "system",
        actorId: decision.botId,
        targetOwnerId: decision.ownerMemberId,
        agentId: params.delegation.botAgentId,
        workspaceId: params.delegation.callerWorkspaceId,
        summary: `[${decision.riskTier}/${decision.status}] ${decision.topic}: ${decision.conclusion}`,
        detail: buildCompactDecisionAuditDetail({
          decidedBy: decision.decidedBy,
          decisionId: decision.decisionId,
          taskId: decision.taskId,
          riskTier: decision.riskTier,
          proxyMode: decision.proxyMode,
          status: decision.status,
          delegationId: decision.delegationId,
          ruleHits: decision.ruleHits,
        }),
      });
    } catch {
      // Non-fatal audit logging failure
    }

    return decision;
  }

  private async runEphemeralEvaluator(
    params: {
      delegation: BotDelegationRecord;
      bot: BotDefinition | null;
      domain: string;
      summary: string | null;
      matchedPrecedents: readonly DecisionPrecedent[];
    },
    paseo: PaseoApi | null | undefined,
  ): Promise<
    | { ok: true; data: z.infer<typeof DecisionModelOutputSchema> }
    | {
        ok: false;
        hit: "fallback.eval_timeout" | "fallback.eval_parse_error" | "fallback.eval_error";
      }
  > {
    if (!paseo?.agents?.create) {
      return { ok: false, hit: "fallback.eval_error" };
    }

    const createAgent = paseo.agents.create.bind(paseo.agents);
    const deadlineMs = Date.now() + this.timeoutMs;
    const state = { cancelled: false };
    let acquired = false;
    let slotReleased = false;
    let activeHandle: EphemeralEvaluatorHandle | null = null;
    let cleanupPromise: Promise<void> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const releaseSlotOnce = () => {
      if (!acquired || slotReleased) return;
      slotReleased = true;
      this.releaseConcurrencySlot();
    };

    const cleanupHandleOnce = (target: EphemeralEvaluatorHandle | null): Promise<void> => {
      if (!target || cleanupPromise) {
        return cleanupPromise ?? Promise.resolve();
      }
      cleanupPromise = (async () => {
        try {
          if (target.archive) {
            await Promise.resolve()
              .then(() => target.archive!())
              .catch(() => {});
          }
          if (target.workspaceId) {
            if (typeof paseo.workspaces?.ref === "function") {
              await Promise.resolve()
                .then(() =>
                  paseo.workspaces.ref(target.workspaceId!).setMetadata({
                    [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE,
                  }),
                )
                .catch(() => {});
            }
            await archiveWorkspaceWithOptions(paseo.workspaces, target.workspaceId, {
              force: true,
            }).catch(() => {});
          }
        } catch {
          // Ignore cleanup errors
        }
      })();
      return cleanupPromise;
    };

    type EvalResult =
      | { ok: true; data: z.infer<typeof DecisionModelOutputSchema> }
      | {
          ok: false;
          hit: "fallback.eval_timeout" | "fallback.eval_parse_error" | "fallback.eval_error";
        };

    const workPromise: Promise<EvalResult> = (async () => {
      try {
        acquired = await this.acquireConcurrencySlot(state);
        if (!acquired || state.cancelled || Date.now() >= deadlineMs) {
          return { ok: false as const, hit: "fallback.eval_timeout" as const };
        }

        const providerSpec = await this.resolveProviderSpec(params.bot, paseo);
        if (state.cancelled || Date.now() >= deadlineMs) {
          return { ok: false as const, hit: "fallback.eval_timeout" as const };
        }

        const prompt = buildEvaluationPrompt(params);
        const proxyDir = this.ensureDecisionProxyDir();
        if (state.cancelled || Date.now() >= deadlineMs) {
          return { ok: false as const, hit: "fallback.eval_timeout" as const };
        }

        const created = (await createAgent({
          cwd: proxyDir,
          title: "Team Collab Decision Proxy",
          background: true,
          autoArchive: true,
          prompt,
          config: { provider: providerSpec },
          labels: {
            [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE,
          },
          metadata: {
            [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_DECISION_PROXY_VALUE,
          },
        } as unknown as Parameters<
          NonNullable<PaseoApi["agents"]>["create"]
        >[0])) as unknown as EphemeralEvaluatorHandle;
        activeHandle = created;

        if (state.cancelled) {
          await cleanupHandleOnce(created);
          return { ok: false as const, hit: "fallback.eval_timeout" as const };
        }

        if (!created || typeof created.waitForFinish !== "function") {
          return { ok: false as const, hit: "fallback.eval_error" as const };
        }

        const remainingMs = Math.max(1, deadlineMs - Date.now());
        const result = await created.waitForFinish(remainingMs);
        if (state.cancelled) {
          return { ok: false as const, hit: "fallback.eval_timeout" as const };
        }

        if (result.status && result.status !== "idle") {
          return { ok: false as const, hit: "fallback.eval_error" as const };
        }

        const parsed = parseDecisionModelOutput(result.lastMessage ?? "");
        if (!parsed) {
          return { ok: false as const, hit: "fallback.eval_parse_error" as const };
        }

        return { ok: true as const, data: parsed };
      } catch (err) {
        if (err instanceof EvalTimeoutError || state.cancelled) {
          return { ok: false as const, hit: "fallback.eval_timeout" as const };
        }
        return { ok: false as const, hit: "fallback.eval_error" as const };
      } finally {
        try {
          await cleanupHandleOnce(activeHandle).catch(() => {});
        } finally {
          releaseSlotOnce();
        }
      }
    })();

    // Prevent unhandled rejections if work settles after the timeout race wins.
    void workPromise.catch(() => {});

    const timeoutPromise = new Promise<EvalResult>((resolve) => {
      timer = setTimeout(() => {
        state.cancelled = true;
        this.cancelQueuedWaiter(state);
        resolve({ ok: false, hit: "fallback.eval_timeout" });
      }, this.timeoutMs);
    });

    try {
      return await Promise.race([workPromise, timeoutPromise]);
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (state.cancelled) {
        releaseSlotOnce();
        if (activeHandle) {
          await cleanupHandleOnce(activeHandle).catch(() => {});
        }
      }
    }
  }

  async evaluateDelegationEscalation(
    params: EvaluateDelegationEscalationParams,
    paseo: PaseoApi | null | undefined,
  ): Promise<EvaluateDelegationEscalationResult> {
    const policy = this.getPolicies().decisionProxy ?? DEFAULT_DECISION_PROXY_POLICY;
    if (!policy.enabled) {
      return {
        intercepted: false,
        passThroughToHuman: true,
        fallbackToHuman: false,
        decision: null,
      };
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const effectiveProxyMode = this.getEffectiveProxyMode(params.delegation.botId, nowMs);
    const ownerMemberId =
      (params.bot?.ownerMemberId ?? params.delegation.actorMemberId ?? "unknown")
        .trim()
        .toLowerCase() || "unknown";
    const queryText = [params.delegation.taskSummary, params.summary ?? ""]
      .filter(Boolean)
      .join("\n");
    const domain =
      params.domain?.trim().toLowerCase() || inferDomainFromText(queryText) || "general";
    const domainTag = `domain:${domain}`;
    const since30dIso = new Date(nowMs - RECENT_OVERRIDE_LOOKBACK_MS).toISOString();
    const hasRecentOverride = this.memoryStore.hasRecentOwnerDomainOverride(
      ownerMemberId,
      domain,
      since30dIso,
    );

    const ownerPrecedents = this.memoryStore.listDecisionPrecedents({
      ownerMemberId,
      status: "active",
    });
    const scopedPrecedents =
      policy.precedentScope === "bot"
        ? ownerPrecedents.filter((p) => {
            const pDomain = p.domain.trim().toLowerCase();
            const botNeedle = params.delegation.botId.trim().toLowerCase();
            return (
              pDomain === botNeedle ||
              pDomain.startsWith(`${botNeedle}:`) ||
              p.scenarioPattern.toLowerCase().includes(`bot:${botNeedle}`)
            );
          })
        : ownerPrecedents;

    const precedentMatch = matchDecisionPrecedents({
      precedents: scopedPrecedents,
      domain,
      queryText,
    });
    const hardRule = evaluateHardRiskRules({
      topic: params.delegation.taskSummary,
      summary: params.summary,
      domain,
      rollbackCost: params.rollbackCost,
      hasRecentOwnerDomainOverride: hasRecentOverride,
      guardrailViolated: params.guardrailViolated,
    });

    const ruleRisk = maxDecisionRiskTier(hardRule.riskTier, precedentMatch.precedentRiskFloor);
    const ruleHits = Array.from(new Set([...hardRule.ruleHits, domainTag]));
    const defaultTopic =
      sanitizeDecisionText(
        params.delegation.taskSummary || "决策评估",
        DECISION_PROXY_LIMITS.TOPIC_MAX_CP,
      ) || "决策评估";
    const baseOptions = sanitizeDecisionOptions(params.options);
    const baseRollbackCost: DecisionRollbackCost = params.rollbackCost ?? "medium";
    const matchedIds = precedentMatch.matched.map((p) => p.precedentId);

    // L3 short-circuit: NEVER call evaluator model.
    if (ruleRisk === "L3") {
      const decision = this.persistAndAudit({
        delegation: params.delegation,
        ownerMemberId,
        riskTier: "L3",
        proxyMode: effectiveProxyMode,
        status: "escalated_human",
        decidedBy: "human",
        topic: defaultTopic,
        conclusion: "转交人工确认",
        rationale: "命中 L3 红区规则，已直接交由人工",
        options: baseOptions,
        confidence: null,
        precedentIds: matchedIds,
        rollbackCost: params.rollbackCost === "irreversible" ? "irreversible" : "high",
        ruleHits,
        createdAt: nowIso,
      });
      return {
        intercepted: true,
        passThroughToHuman: true,
        fallbackToHuman: true,
        decision,
      };
    }

    // Skip empty precedent libraries to avoid escalated_human noise (D2=A).
    if (scopedPrecedents.length === 0) {
      return {
        intercepted: false,
        passThroughToHuman: true,
        fallbackToHuman: false,
        decision: null,
      };
    }

    if (precedentMatch.matched.length === 0 || precedentMatch.hasConflict) {
      const fallbackHit =
        precedentMatch.matched.length === 0
          ? "fallback.no_precedent"
          : "fallback.precedent_conflict";
      const rationale =
        precedentMatch.matched.length === 0
          ? "无匹配先例，已回退人工确认"
          : "命中先例存在冲突，已回退人工确认";
      const decision = this.persistAndAudit({
        delegation: params.delegation,
        ownerMemberId,
        riskTier: ruleRisk,
        proxyMode: effectiveProxyMode,
        status: "escalated_human",
        decidedBy: "human",
        topic: defaultTopic,
        conclusion: "转交人工确认",
        rationale,
        options: baseOptions,
        confidence: null,
        precedentIds: matchedIds,
        rollbackCost: baseRollbackCost,
        ruleHits: [...ruleHits, fallbackHit],
        createdAt: nowIso,
      });
      return {
        intercepted: true,
        passThroughToHuman: true,
        fallbackToHuman: true,
        decision,
      };
    }

    const evalRes = await this.runEphemeralEvaluator(
      {
        delegation: params.delegation,
        bot: params.bot,
        domain,
        summary: params.summary,
        matchedPrecedents: precedentMatch.matched,
      },
      paseo,
    );

    if (!evalRes.ok) {
      let rationale = "评估执行异常，已回退人工确认";
      if (evalRes.hit === "fallback.eval_timeout") {
        rationale = "评估超时，已回退人工确认";
      } else if (evalRes.hit === "fallback.eval_parse_error") {
        rationale = "评估输出无法解析，已回退人工确认";
      }
      const decision = this.persistAndAudit({
        delegation: params.delegation,
        ownerMemberId,
        riskTier: ruleRisk,
        proxyMode: effectiveProxyMode,
        status: "escalated_human",
        decidedBy: "human",
        topic: defaultTopic,
        conclusion: "转交人工确认",
        rationale,
        options: baseOptions,
        confidence: null,
        precedentIds: matchedIds,
        rollbackCost: baseRollbackCost,
        ruleHits: [...ruleHits, evalRes.hit],
        createdAt: nowIso,
      });
      return {
        intercepted: true,
        passThroughToHuman: true,
        fallbackToHuman: true,
        decision,
      };
    }

    const model = evalRes.data;
    const effectiveRollbackCost: DecisionRollbackCost =
      params.rollbackCost === "irreversible" || model.rollbackCost === "irreversible"
        ? "irreversible"
        : model.rollbackCost;

    // Physical non-downgrade: model can only keep or raise riskTier.
    let finalRisk = maxDecisionRiskTier(ruleRisk, model.riskTier);
    const finalRuleHits = [...ruleHits];
    if (effectiveRollbackCost === "irreversible") {
      finalRisk = "L3";
      if (!finalRuleHits.includes("l3.rollback_irreversible")) {
        finalRuleHits.push("l3.rollback_irreversible");
      }
    }
    if (finalRisk === "L1" && model.confidence < DECISION_PROXY_LIMITS.L1_MIN_CONFIDENCE) {
      if (model.confidence >= DECISION_PROXY_LIMITS.L2_MIN_CONFIDENCE) {
        finalRisk = "L2";
        finalRuleHits.push("l2.low_confidence_promotion");
      } else {
        finalRisk = "L3";
        finalRuleHits.push("l3.very_low_confidence_promotion");
      }
    }
    if (
      finalRisk === "L1" &&
      effectiveRollbackCost !== "trivial" &&
      effectiveRollbackCost !== "low"
    ) {
      finalRisk = "L2";
      finalRuleHits.push("l2.rollback_cost_promotion");
    }

    const matchedIdSet = new Set(matchedIds);
    const verifiedPrecedentIds = model.precedentIds
      .map((id) => id.trim())
      .filter((id) => matchedIdSet.has(id));
    const finalPrecedentIds =
      verifiedPrecedentIds.length > 0 ? verifiedPrecedentIds : matchedIds.slice(0, 8);

    const isLowConfidenceOrL3 =
      finalRisk === "L3" || model.confidence < DECISION_PROXY_LIMITS.L2_MIN_CONFIDENCE;
    // PR-1 Shadow Mode: never override verdict or swallow escalation; always decidedBy = "human".
    const status: DecisionStatus = isLowConfidenceOrL3 ? "escalated_human" : "shadow";
    const sanitizedChosen = sanitizeDecisionText(
      model.chosenOption,
      DECISION_PROXY_LIMITS.OPTION_ITEM_MAX_CP,
    );
    const mergedOptions = sanitizeDecisionOptions([
      ...baseOptions,
      ...(sanitizedChosen ? [sanitizedChosen] : []),
    ]);
    const decision = this.persistAndAudit({
      delegation: params.delegation,
      ownerMemberId,
      riskTier: finalRisk,
      proxyMode: effectiveProxyMode,
      status,
      decidedBy: "human",
      topic: model.topic || defaultTopic,
      conclusion: model.conclusion || model.chosenOption,
      rationale: model.rationale,
      options: mergedOptions,
      confidence: model.confidence,
      precedentIds: finalPrecedentIds,
      rollbackCost: effectiveRollbackCost,
      ruleHits: finalRuleHits,
      createdAt: nowIso,
    });

    return {
      intercepted: true,
      passThroughToHuman: true,
      fallbackToHuman: status === "escalated_human",
      decision,
    };
  }

  listTaskDecisionsForMember(params: {
    actorMemberId?: string | null;
    taskId: string;
    limit?: number;
  }): {
    found: boolean;
    canEdit: boolean;
    summary: BotTaskAutoDecisionSummary | null;
    decisions: BotTaskDecision[];
  } {
    const task = this.memoryStore.getTask(params.taskId.trim());
    if (!task) {
      return { found: false, canEdit: false, summary: null, decisions: [] };
    }
    const actor = typeof params.actorMemberId === "string" ? params.actorMemberId.trim() : "";
    const normalizedActor = actor.toLowerCase();
    const actorTeams = this.resolveMemberTeams(actor);
    const ownerBot = this.botStore.getBot(task.ownerBotId);
    if (ownerBot && !canMemberViewBot(ownerBot, actor, actorTeams)) {
      return { found: false, canEdit: false, summary: null, decisions: [] };
    }

    const allDecisions = this.memoryStore.listAllTaskDecisions(task.taskId);
    const visibleDecisions = allDecisions.filter((d) => {
      const decisionBot = this.botStore.getBot(d.botId);
      if (decisionBot) {
        return canMemberViewBot(decisionBot, actor, actorTeams);
      }
      return Boolean(normalizedActor) && d.ownerMemberId.trim().toLowerCase() === normalizedActor;
    });

    if (!ownerBot) {
      const isRequester = Boolean(
        normalizedActor &&
        task.requesterId &&
        task.requesterId.trim().toLowerCase() === normalizedActor,
      );
      if (!isRequester && visibleDecisions.length === 0) {
        return { found: false, canEdit: false, summary: null, decisions: [] };
      }
    }

    let summary: BotTaskAutoDecisionSummary | null = null;
    if (visibleDecisions.length > 0) {
      let pendingReviewCount = 0;
      let autoAppliedCount = 0;
      let shadowCount = 0;
      let overriddenCount = 0;
      let escalatedCount = 0;
      for (let i = 0; i < visibleDecisions.length; i += 1) {
        const st = visibleDecisions[i]!.status;
        if (st === "pending_review") pendingReviewCount += 1;
        else if (st === "auto_applied" || st === "committed") autoAppliedCount += 1;
        else if (st === "shadow") shadowCount += 1;
        else if (st === "overridden") overriddenCount += 1;
        else if (st === "escalated_human") escalatedCount += 1;
      }
      const latest = visibleDecisions[0]!;
      summary = {
        total: visibleDecisions.length,
        pendingReviewCount,
        autoAppliedCount,
        shadowCount,
        overriddenCount,
        escalatedCount,
        latest: {
          decisionId: latest.decisionId,
          riskTier: latest.riskTier,
          status: latest.status,
          decidedBy: latest.decidedBy,
          topic: latest.topic,
          conclusion: latest.conclusion,
          commitAfter: latest.commitAfter,
          createdAt: latest.createdAt,
        },
      };
    }

    const canEdit = ownerBot ? this.canMemberWriteBot(ownerBot, actor) : false;
    const boundedLimit = Math.max(
      1,
      Math.min(
        100,
        Math.floor(params.limit ?? DECISION_PROXY_LIMITS.DETAIL_DECISIONS_DEFAULT_LIMIT),
      ),
    );
    return {
      found: true,
      canEdit,
      summary,
      decisions: visibleDecisions.slice(0, boundedLimit),
    };
  }

  confirmDecision(params: { actorMemberId: string; decisionId: string; note?: string }): {
    ok: boolean;
    decision: BotTaskDecision;
    alreadyConfirmed: boolean;
  } {
    const actor = params.actorMemberId.trim();
    if (!actor) {
      throw new Error("Permission denied: actorMemberId is required.");
    }
    const existing = this.memoryStore.getTaskDecision(params.decisionId.trim());
    if (!existing) {
      throw new Error(`Decision '${params.decisionId.trim()}' not found`);
    }
    this.assertCanMutateDecision(existing, actor);

    const nowIso = new Date(this.now()).toISOString();
    const { decision, alreadyConfirmed } = this.memoryStore.confirmTaskDecision({
      decisionId: existing.decisionId,
      actorMemberId: actor,
      note: params.note,
      nowIso,
    });

    if (!alreadyConfirmed) {
      try {
        this.usageLedger?.recordAuditEvent({
          timestamp: nowIso,
          category: "decision_proxy",
          action: "decision_proxy.confirmed",
          riskLevel: "info",
          actorSource: "plugin_rpc",
          actorId: actor,
          targetOwnerId: decision.ownerMemberId,
          summary: `[Confirmed] ${decision.topic}: ${decision.conclusion}`,
          detail: buildCompactDecisionAuditDetail({
            decidedBy: decision.decidedBy,
            decisionId: decision.decisionId,
            taskId: decision.taskId,
            riskTier: decision.riskTier,
            proxyMode: decision.proxyMode,
            status: decision.status,
            delegationId: decision.delegationId,
            ruleHits: decision.ruleHits,
          }),
        });
      } catch {
        // Non-fatal audit logging failure
      }
      if (decision.taskId) {
        try {
          this.notifyDecisionUpdated?.(
            decision.taskId,
            decision.botId,
            "decision_recorded",
            nowIso,
          );
        } catch {
          // Non-fatal subscriber notification failure
        }
      }
    }

    return { ok: true, decision, alreadyConfirmed };
  }

  async overrideDecision(
    params: {
      actorMemberId: string;
      decisionId: string;
      overrideChoice: string;
      overrideNote?: string;
    },
    paseo?: PaseoApi | null,
  ): Promise<{
    ok: boolean;
    decision: BotTaskDecision;
    precedent: DecisionPrecedent;
    circuitBreakerTripped: boolean;
    dailyOverrideCount: number;
    effectiveProxyMode: DecisionProxyMode;
    threadCorrectionSent: boolean;
  }> {
    const actor = params.actorMemberId.trim();
    if (!actor) {
      throw new Error("Permission denied: actorMemberId is required.");
    }
    const existing = this.memoryStore.getTaskDecision(params.decisionId.trim());
    if (!existing) {
      throw new Error(`Decision '${params.decisionId.trim()}' not found`);
    }
    this.assertCanMutateDecision(existing, actor);

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const inferredDomain = inferDomainFromText(`${existing.topic}\n${existing.conclusion}`);
    const { decision, precedent, previousStatus } = this.memoryStore.overrideTaskDecision({
      decisionId: existing.decisionId,
      actorMemberId: actor,
      overrideChoice: params.overrideChoice,
      overrideNote: params.overrideNote,
      domain: inferredDomain,
      nowIso,
    });

    const overrideRiskLevel: "high" | "medium" =
      previousStatus === "auto_applied" ||
      previousStatus === "committed" ||
      decision.riskTier === "L3"
        ? "high"
        : "medium";
    const overrideSummary = `[Human Override · ${decision.decisionId}] ${decision.topic} → ${decision.overrideChoice ?? ""}${decision.overrideNote ? ` (${decision.overrideNote})` : ""}`;

    try {
      this.usageLedger?.recordAuditEvent({
        timestamp: nowIso,
        category: "decision_proxy",
        action: "decision_proxy.overridden",
        riskLevel: overrideRiskLevel,
        actorSource: "plugin_rpc",
        actorId: actor,
        targetOwnerId: decision.ownerMemberId,
        summary: overrideSummary,
        detail: buildCompactDecisionAuditDetail({
          decidedBy: decision.decidedBy,
          decisionId: decision.decisionId,
          taskId: decision.taskId,
          riskTier: decision.riskTier,
          proxyMode: decision.proxyMode,
          status: decision.status,
          delegationId: decision.delegationId,
          ruleHits: decision.ruleHits,
        }),
      });
    } catch {
      // Non-fatal audit logging failure
    }

    if (decision.taskId) {
      try {
        this.notifyDecisionUpdated?.(
          decision.taskId,
          decision.botId,
          "decision_overridden",
          nowIso,
        );
      } catch {
        // Non-fatal subscriber notification failure
      }
    }

    const task = decision.taskId ? this.memoryStore.getTask(decision.taskId) : null;
    if (task?.sourceThreadId && this.appendOverrideTimelineCard) {
      await this.appendOverrideTimelineCard({
        taskId: task.taskId,
        sourceThreadId: task.sourceThreadId,
        summaryOverride: overrideSummary,
        paseo,
      }).catch(() => {});
    }

    const delegation = decision.delegationId
      ? this.memoryStore.getDelegation(decision.delegationId)
      : null;
    const targetThreadId = delegation?.botThreadId?.trim() || task?.sourceThreadId?.trim() || null;
    const thread = targetThreadId ? this.memoryStore.getThread(targetThreadId) : null;
    const threadLifecycle = (thread as { lifecycleState?: string } | null)?.lifecycleState;
    const threadActive = Boolean(
      thread &&
      thread.botId === decision.botId &&
      !thread.archivedAt &&
      threadLifecycle !== "archived" &&
      threadLifecycle !== "user_archived",
    );
    const taskActive = !task || (task.status !== "done" && task.status !== "cancelled");

    let threadCorrectionSent = false;
    if (targetThreadId && threadActive && taskActive && this.sendThreadCorrection) {
      const correctionLines = [
        `[Human Override · ${decision.decisionId}] ${decision.topic}`,
        `Previous conclusion: ${existing.conclusion}`,
        `Override choice: ${decision.overrideChoice ?? ""}`,
        ...(decision.overrideNote ? [`Note: ${decision.overrideNote}`] : []),
      ];
      try {
        await this.sendThreadCorrection(
          {
            botId: decision.botId,
            threadId: targetThreadId,
            actorMemberId: actor,
            text: correctionLines.join("\n"),
          },
          paseo,
        );
        threadCorrectionSent = true;
      } catch {
        threadCorrectionSent = false;
      }
    }

    const policy = this.getPolicies().decisionProxy ?? DEFAULT_DECISION_PROXY_POLICY;
    const prevPolicyMode = policy.mode;
    const threshold =
      policy.dailyOverrideCircuitBreaker ??
      DECISION_PROXY_LIMITS.DAILY_OVERRIDE_CIRCUIT_BREAKER_THRESHOLD;
    const dailyOverrideCount = this.memoryStore.countDailyOverridesForBot(
      decision.botId,
      getLocalDayStartIso(nowMs),
    );
    const circuitBreakerTripped = dailyOverrideCount >= threshold;
    const effectiveProxyMode: DecisionProxyMode = circuitBreakerTripped
      ? "shadow"
      : this.getEffectiveProxyMode(decision.botId, nowMs);

    if (circuitBreakerTripped) {
      try {
        this.onCircuitBreakerDowngrade?.({
          botId: decision.botId,
          ownerMemberId: decision.ownerMemberId,
          dailyOverrideCount,
          threshold,
          previousMode: prevPolicyMode,
        });
      } catch {
        // Non-fatal downgrade callback failure
      }
      if (dailyOverrideCount === threshold) {
        try {
          this.usageLedger?.recordAuditEvent({
            timestamp: nowIso,
            category: "decision_proxy",
            action: "decision_proxy.circuit_breaker_tripped",
            riskLevel: "high",
            actorSource: "system",
            actorId: decision.botId,
            targetOwnerId: decision.ownerMemberId,
            summary: `Decision proxy circuit breaker tripped (${dailyOverrideCount}/${threshold}), downgraded to shadow`,
            detail: buildCompactDecisionAuditDetail({
              decidedBy: decision.decidedBy,
              decisionId: decision.decisionId,
              taskId: decision.taskId,
              riskTier: decision.riskTier,
              proxyMode: "shadow",
              status: decision.status,
              delegationId: decision.delegationId,
              ruleHits: [...decision.ruleHits, "circuit_breaker.daily_override"],
            }),
          });
        } catch {
          // Non-fatal audit logging failure
        }
        const bot = this.botStore.getBot(decision.botId);
        await this.botNotifier
          ?.sendInAppNotification({
            hostId: this.getHostId?.() ?? "local",
            botId: decision.botId,
            botName: bot?.name ?? decision.botId,
            title: `[Decision Proxy] Circuit breaker tripped (${bot?.name ?? decision.botId})`,
            body: `Daily overrides reached ${dailyOverrideCount}/${threshold}. Proxy mode downgraded to shadow.`,
            severity: "urgent",
            targetMemberIds: [decision.ownerMemberId],
            ...(targetThreadId ? { threadId: targetThreadId } : {}),
          })
          .catch(() => false);
      }
    }

    return {
      ok: true,
      decision,
      precedent,
      circuitBreakerTripped,
      dailyOverrideCount,
      effectiveProxyMode,
      threadCorrectionSent,
    };
  }
}
