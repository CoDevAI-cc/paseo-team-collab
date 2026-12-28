import path from "node:path";
import type { PluginHookPayload } from "@getpaseo/plugin/server";
import {
  isManagedBotDirectory,
  isManagedBotMetadata,
  parseAgentRoutingMetadata,
  TEAM_COLLAB_DISPATCH_LEAF_ENV,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY,
  TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY,
  type AgentRoutingMetadata,
  type RepoTeamCollabConfig,
} from "../shared/contracts.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import {
  extractCommandFromPermissionRequest,
  MAX_BLOCKING_PERMISSION_DENY_MESSAGE_CHARS,
  type PermissionHookBlockingDecision,
} from "./attribution-guard.js";
import { sanitizeLazyToolConfig, type ModelRouter } from "./model-router.js";
import type { UsageLedger } from "./usage-ledger.js";

export const DISPATCH_LEAF_STRIPPED_TOOLS: ReadonlySet<string> = new Set([
  "bot_dispatch_agent",
  "team_bot_delegate",
  "bot_create_workspace",
  "bot_handoff_workspace",
  "bot_assign_workspace",
  "bot_switch_model_tier",
  "bot_escalate_task",
  "create_agent",
  "invoke_subagent",
  "define_subagent",
  "swarm",
  "run_workflow",
]);

const WRITE_TOOL_NAME_TOKENS: ReadonlySet<string> = new Set([
  "write",
  "write_file",
  "writefile",
  "edit",
  "edit_file",
  "editfile",
  "multi_edit",
  "multiedit",
  "replace_file_content",
  "multi_replace_file_content",
  "patch",
  "apply_patch",
  "delete",
  "delete_file",
  "deletefile",
  "create_file",
  "createfile",
  "notebook_edit",
  "notebookedit",
  "str_replace_editor",
  "rm",
  "mv",
]);

const WRITE_ACTION_WORD_TOKENS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "patch",
  "delete",
  "remove",
  "unlink",
  "create",
  "mkdir",
  "rename",
  "move",
  "truncate",
  "save",
  "append",
  "replace",
  "writefile",
  "editfile",
  "deletefile",
  "createfile",
  "multiedit",
  "applypatch",
  "notebookedit",
]);

const SHELL_WORD_TOKENS: ReadonlySet<string> = new Set(["terminal", "exec", "shell", "bash"]);

const WRITE_DETAIL_TYPES: ReadonlySet<string> = new Set(["edit", "write", "delete", "patch"]);

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "run_command",
  "execute_command",
  "terminal",
  "exec",
  "command",
]);

const SAFE_SIMPLE_BINS: ReadonlySet<string> = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "pwd",
  "which",
  "stat",
]);

const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "rev-list",
  "branch",
]);

const SAFE_GIT_GLOBAL_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "--no-pager",
  "--no-optional-locks",
  "--bare",
]);

const SAFE_GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
]);

const MUTATING_GIT_BRANCH_FLAGS: ReadonlySet<string> = new Set([
  "-d",
  "-D",
  "--delete",
  "-m",
  "-M",
  "--move",
  "-c",
  "-C",
  "--copy",
  "-f",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
  "--create-reflog",
]);

const READONLY_GIT_BRANCH_FILTER_FLAGS: ReadonlySet<string> = new Set([
  "-l",
  "--list",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--show-current",
]);

const SAFE_NPM_RUN_SCRIPTS: ReadonlySet<string> = new Set(["typecheck", "lint", "format:check"]);
const SAFE_OPENSPEC_SUBCOMMANDS: ReadonlySet<string> = new Set(["validate", "list", "show"]);

function recordGuardAudit(
  usageLedger: Pick<UsageLedger, "recordAuditEvent"> | undefined,
  params: {
    action:
      | "bot.dispatch.leaf_blocked"
      | "bot.dispatch.readonly_blocked"
      | "bot.dispatch.budget_exceeded";
    riskLevel: "medium" | "high";
    agentId?: string | null;
    workspaceId?: string | null;
    summary: string;
    detail?: string | null;
  },
): void {
  if (!usageLedger) return;
  try {
    usageLedger.recordAuditEvent({
      category: "policy_guard",
      action: params.action,
      riskLevel: params.riskLevel,
      actorSource: "policy_guard",
      actorId: params.agentId ?? "dispatch-guard",
      workspaceId: params.workspaceId ?? null,
      agentId: params.agentId ?? null,
      summary: redactSecrets(params.summary),
      detail: params.detail ? redactSecrets(params.detail) : null,
    });
  } catch {
    // Never break guard decision on audit failure
  }
}

export function isCallerMarkedDispatchLeaf(params: {
  agentId?: string | null;
  env?: Readonly<Record<string, string | undefined>> | null;
  metadata?: unknown;
  labels?: Readonly<Record<string, string | undefined>> | null;
  modelRouter?: ModelRouter;
}): boolean {
  if (params.env?.[TEAM_COLLAB_DISPATCH_LEAF_ENV] === "1") {
    return true;
  }
  if (params.labels?.[TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY] === "true") {
    return true;
  }
  // Managed Bot primary/delegation/schedule threads are coordinators, not leaf children.
  if (isManagedBotMetadata(params.metadata) && !hasDispatchedByBotFlag(params.metadata)) {
    return false;
  }
  const metaRouting = parseAgentRoutingMetadata(params.metadata);
  if (metaRouting?.leaf === true) {
    return true;
  }
  if (params.agentId && params.modelRouter?.getActiveRouting(params.agentId)?.leaf === true) {
    return true;
  }
  return false;
}

export interface ToolCallBudgetOptions {
  softMaxToolCalls?: number | null;
  maxTurns?: number | null;
  readonly?: boolean;
}

function normalizePositiveBudgetInt(raw: number | null | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return Math.trunc(raw);
}

export function formatToolCallBudgetGuidance(
  maxToolCalls: number | null | undefined,
  options?: ToolCallBudgetOptions,
): string | null {
  const cap = normalizePositiveBudgetInt(maxToolCalls);
  const rawSoft = normalizePositiveBudgetInt(options?.softMaxToolCalls);
  const softCap = rawSoft !== null && (cap === null || rawSoft <= cap) ? rawSoft : null;
  const maxTurns = normalizePositiveBudgetInt(options?.maxTurns);
  if (cap === null && softCap === null && maxTurns === null) {
    return null;
  }
  const lines: string[] = ["[Tool Call Budget]"];
  if (softCap !== null) {
    lines.push(
      `Soft warning threshold: ${softCap} tool calls (softMaxToolCalls=${softCap}). Start wrapping up once you reach ${softCap} tool calls.`,
    );
  }
  if (cap !== null) {
    lines.push(
      `Hard limit: at most ${cap} tool calls total in this session (maxToolCalls=${cap}). Prioritize targeted reads/diffs and deliver your final verdict before reaching ${cap} tool calls.`,
    );
  }
  if (maxTurns !== null) {
    lines.push(
      options?.readonly === false
        ? `Max turns: at most ${maxTurns} turns in this session (maxTurns=${maxTurns}). Exceeding hard limits stops further tool calls (budget exceeded).`
        : `Max turns: at most ${maxTurns} turns in this session (maxTurns=${maxTurns}). Exceeding hard limits triggers an abort (NO_APPROVE / budget exceeded).`,
    );
  }
  return lines.join("\n");
}

export function appendToolCallBudgetSystemPrompt(
  systemPrompt: string | undefined,
  maxToolCalls: number | null | undefined,
  options?: ToolCallBudgetOptions,
): string | undefined {
  const guidance = formatToolCallBudgetGuidance(maxToolCalls, options);
  if (!guidance) {
    return systemPrompt;
  }
  const trimmed = systemPrompt?.trim();
  if (!trimmed) {
    return guidance;
  }
  if (trimmed.includes("[Tool Call Budget]")) {
    return systemPrompt;
  }
  return `${trimmed}\n\n${guidance}`;
}

const MAX_TOOL_CALL_TRACKER_ENTRIES = 500;
const MAX_TRACKED_TURN_IDS_PER_AGENT = 100;

interface ToolCallTrackerEntry {
  count: number;
  turnCount: number;
  permissionCallsInCurrentTurn: number;
  unpromptedObservedJumpInCurrentTurn: number;
  seenRequestIds: Set<string>;
  seenTurnIds: Set<string>;
  seenTurnCounts: Map<string, number>;
  softLimitAudited: boolean;
  overBudgetAudited: boolean;
  hardBreakerTriggered: boolean;
  hardBreakerReason: string | null;
}

const toolCallTrackerByAgentId = new Map<string, ToolCallTrackerEntry>();

function getOrCreateToolCallTracker(agentId: string): ToolCallTrackerEntry {
  const cleanAgentId = agentId.trim();
  let tracker = toolCallTrackerByAgentId.get(cleanAgentId);
  if (!tracker) {
    if (toolCallTrackerByAgentId.size >= MAX_TOOL_CALL_TRACKER_ENTRIES) {
      const oldest = toolCallTrackerByAgentId.keys().next().value;
      if (oldest !== undefined) {
        toolCallTrackerByAgentId.delete(oldest);
      }
    }
    tracker = {
      count: 0,
      turnCount: 0,
      permissionCallsInCurrentTurn: 0,
      unpromptedObservedJumpInCurrentTurn: 0,
      seenRequestIds: new Set<string>(),
      seenTurnIds: new Set<string>(),
      seenTurnCounts: new Map<string, number>(),
      softLimitAudited: false,
      overBudgetAudited: false,
      hardBreakerTriggered: false,
      hardBreakerReason: null,
    };
    toolCallTrackerByAgentId.set(cleanAgentId, tracker);
  }
  return tracker;
}

export function clearDispatchToolCallBudget(agentId?: string | null): void {
  if (!agentId) {
    toolCallTrackerByAgentId.clear();
    return;
  }
  toolCallTrackerByAgentId.delete(agentId.trim());
}

/** Resets per-turn permission-call and observed-jump deltas before a new turn starts for `agentId`. */
export function beginDispatchToolCallTurn(agentId?: string | null): void {
  const cleanAgentId = agentId?.trim();
  if (!cleanAgentId) return;
  const tracker = toolCallTrackerByAgentId.get(cleanAgentId);
  if (tracker) {
    tracker.permissionCallsInCurrentTurn = 0;
    tracker.unpromptedObservedJumpInCurrentTurn = 0;
  }
}

/** Extracts an integer tool-call count from host snapshot `sessionMetrics` (e.g. `Tool calls`). */
export function extractObservedToolCallCountFromSnapshot(snapshot: unknown): number | undefined {
  if (!snapshot || typeof snapshot !== "object") {
    return undefined;
  }
  const metrics = (snapshot as { sessionMetrics?: unknown }).sessionMetrics;
  if (!Array.isArray(metrics)) {
    return undefined;
  }
  for (const item of metrics) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const label = (item as { label?: unknown }).label;
    const value = (item as { value?: unknown }).value;
    if (typeof label !== "string" || typeof value !== "string") {
      continue;
    }
    if (!/^(?:tool[\s_-]*calls?|tools?)$/i.test(label.trim())) {
      continue;
    }
    const match = /^\s*(\d+)(?:\s*\/\s*\d+|\s+(?:calls?|tools?))?\s*$/i.exec(value);
    if (!match) {
      continue;
    }
    const parsed = Number(match[1]);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return undefined;
}

export interface RecordObservedTurnToolCallsResult {
  count: number;
  turnCount: number;
  exceeded: boolean;
  softExceeded: boolean;
  shouldAbort: boolean;
  abortReason?: string;
}

/**
 * Reconciles timeline-observed tool calls and turn counts on `agent.turn.after`.
 * Emits a one-time soft warning at `softMaxToolCalls` and triggers a one-time hard breaker
 * abort when `count > maxToolCalls` or `turnCount >= maxTurns`.
 */
export function recordObservedTurnToolCalls(params: {
  agentId: string;
  turnId?: string | null;
  toolCallCount: number;
  maxToolCalls?: number | null;
  softMaxToolCalls?: number | null;
  maxTurns?: number | null;
  readonly?: boolean;
  workspaceId?: string | null;
  usageLedger?: Pick<UsageLedger, "recordAuditEvent">;
}): RecordObservedTurnToolCallsResult {
  const cleanAgentId = params.agentId.trim();
  const observedTurnCount =
    typeof params.toolCallCount === "number" && Number.isFinite(params.toolCallCount)
      ? Math.max(0, Math.trunc(params.toolCallCount))
      : 0;
  if (!cleanAgentId) {
    return { count: 0, turnCount: 0, exceeded: false, softExceeded: false, shouldAbort: false };
  }
  const tracker = getOrCreateToolCallTracker(cleanAgentId);
  const cleanTurnId = params.turnId?.trim() || "";
  const alreadyAccounted =
    tracker.permissionCallsInCurrentTurn + tracker.unpromptedObservedJumpInCurrentTurn;
  if (cleanTurnId && tracker.seenTurnCounts.has(cleanTurnId)) {
    const prevCount = tracker.seenTurnCounts.get(cleanTurnId) ?? 0;
    const incrementalDelta = Math.max(0, observedTurnCount - prevCount - alreadyAccounted);
    tracker.count += incrementalDelta;
    const nextSeenCount = Math.max(observedTurnCount, prevCount + alreadyAccounted);
    if (nextSeenCount > prevCount) {
      tracker.seenTurnCounts.set(cleanTurnId, nextSeenCount);
    }
  } else {
    const unpromptedDelta = Math.max(0, observedTurnCount - alreadyAccounted);
    tracker.count += unpromptedDelta;
    if (cleanTurnId) {
      if (tracker.seenTurnCounts.size >= MAX_TRACKED_TURN_IDS_PER_AGENT) {
        const oldestTurn = tracker.seenTurnCounts.keys().next().value;
        if (oldestTurn !== undefined) {
          tracker.seenTurnCounts.delete(oldestTurn);
        }
      }
      tracker.seenTurnCounts.set(cleanTurnId, Math.max(observedTurnCount, alreadyAccounted));
    }
  }
  if (cleanTurnId) {
    if (!tracker.seenTurnIds.has(cleanTurnId)) {
      if (tracker.seenTurnIds.size >= MAX_TRACKED_TURN_IDS_PER_AGENT) {
        const oldestTurnId = tracker.seenTurnIds.values().next().value;
        if (oldestTurnId !== undefined) {
          tracker.seenTurnIds.delete(oldestTurnId);
        }
      }
      tracker.seenTurnIds.add(cleanTurnId);
      tracker.turnCount += 1;
    }
  } else {
    tracker.turnCount += 1;
  }
  tracker.permissionCallsInCurrentTurn = 0;
  tracker.unpromptedObservedJumpInCurrentTurn = 0;

  const cap = normalizePositiveBudgetInt(params.maxToolCalls);
  const rawSoftCap = normalizePositiveBudgetInt(params.softMaxToolCalls);
  const softCap = rawSoftCap !== null && (cap === null || rawSoftCap <= cap) ? rawSoftCap : null;
  const maxTurns = normalizePositiveBudgetInt(params.maxTurns);
  const isReadonly = params.readonly !== false;
  const budgetAuditAction = isReadonly
    ? "bot.dispatch.readonly_blocked"
    : "bot.dispatch.budget_exceeded";

  const softExceeded = softCap !== null && tracker.count >= softCap;
  const toolHardExceeded = cap !== null && tracker.count > cap;
  const turnHardExceeded = maxTurns !== null && tracker.turnCount >= maxTurns;
  const exceeded = toolHardExceeded || turnHardExceeded;

  if (softExceeded && !exceeded && !tracker.softLimitAudited && !tracker.hardBreakerTriggered) {
    tracker.softLimitAudited = true;
    recordGuardAudit(params.usageLedger, {
      action: budgetAuditAction,
      riskLevel: "medium",
      agentId: cleanAgentId,
      workspaceId: params.workspaceId ?? null,
      summary: `Observed turn tool calls reached soft limit (${tracker.count}/${softCap}).`,
      detail: JSON.stringify({
        turnId: cleanTurnId || null,
        count: tracker.count,
        turnCount: tracker.turnCount,
        softMaxToolCalls: softCap,
        maxToolCalls: cap,
        readonly: isReadonly,
        source: "turn_after_soft_limit",
      }),
    });
  }

  if (exceeded && !isReadonly && !tracker.overBudgetAudited) {
    tracker.overBudgetAudited = true;
    const triggers: string[] = [];
    if (toolHardExceeded) {
      triggers.push(`tool_calls ${tracker.count}/${cap}`);
    }
    if (turnHardExceeded) {
      triggers.push(`turns ${tracker.turnCount}/${maxTurns}`);
    }
    const reason = `Tool call budget exceeded (${triggers.join(", ")}) on non-readonly dispatch; completed work preserved.`;
    recordGuardAudit(params.usageLedger, {
      action: "bot.dispatch.budget_exceeded",
      riskLevel: "high",
      agentId: cleanAgentId,
      workspaceId: params.workspaceId ?? null,
      summary: reason,
      detail: JSON.stringify({
        turnId: cleanTurnId || null,
        count: tracker.count,
        turnCount: tracker.turnCount,
        softMaxToolCalls: softCap,
        maxToolCalls: cap,
        maxTurns,
        toolHardExceeded,
        turnHardExceeded,
        readonly: false,
        source: "turn_after_budget_exceeded",
      }),
    });
    return {
      count: tracker.count,
      turnCount: tracker.turnCount,
      exceeded: true,
      softExceeded,
      shouldAbort: false,
    };
  }

  if (exceeded && isReadonly && !tracker.hardBreakerTriggered) {
    // Mark synchronously before emitting audit / returning abort signal to prevent duplicate concurrent aborts.
    tracker.hardBreakerTriggered = true;
    tracker.overBudgetAudited = true;
    const triggers: string[] = [];
    if (toolHardExceeded) {
      triggers.push(`tool_calls ${tracker.count}/${cap}`);
    }
    if (turnHardExceeded) {
      triggers.push(`turns ${tracker.turnCount}/${maxTurns}`);
    }
    const abortReason = `Hard breaker triggered (${triggers.join(", ")}). Review incomplete — NO_APPROVE / budget exceeded.`;
    tracker.hardBreakerReason = abortReason;
    recordGuardAudit(params.usageLedger, {
      action: "bot.dispatch.readonly_blocked",
      riskLevel: "high",
      agentId: cleanAgentId,
      workspaceId: params.workspaceId ?? null,
      summary: abortReason,
      detail: JSON.stringify({
        turnId: cleanTurnId || null,
        count: tracker.count,
        turnCount: tracker.turnCount,
        softMaxToolCalls: softCap,
        maxToolCalls: cap,
        maxTurns,
        toolHardExceeded,
        turnHardExceeded,
        readonly: true,
        source: "turn_after_hard_breaker",
      }),
    });
    return {
      count: tracker.count,
      turnCount: tracker.turnCount,
      exceeded: true,
      softExceeded,
      shouldAbort: true,
      abortReason,
    };
  }

  return {
    count: tracker.count,
    turnCount: tracker.turnCount,
    exceeded,
    softExceeded,
    shouldAbort: false,
  };
}

function formatRepoGuidanceBlock(repoConfig: RepoTeamCollabConfig | null): string | null {
  if (!repoConfig) return null;
  const lines: string[] = [];
  if (repoConfig.reviewGateMode) {
    lines.push(`- Review gate mode: ${repoConfig.reviewGateMode}`);
  }
  if (repoConfig.docsFocus && repoConfig.docsFocus.length > 0) {
    lines.push(`- Focus docs: ${repoConfig.docsFocus.join(", ")}`);
  }
  if (repoConfig.highRiskPaths && repoConfig.highRiskPaths.length > 0) {
    lines.push(`- High-risk paths: ${repoConfig.highRiskPaths.join(", ")}`);
  }
  if (lines.length === 0) return null;
  return ["[Repo Team Collab Guidance]", ...lines].join("\n");
}

function hasDispatchedByBotFlag(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return false;
  }
  const val = (metadata as Record<string, unknown>)[TEAM_COLLAB_DISPATCHED_BY_BOT_META_KEY];
  return typeof val === "string" && val.trim().length > 0;
}

export interface DispatchOpenBeforeRequestLike {
  agentId?: string;
  cwd?: string | null;
  workspaceId?: string | null;
  purpose?: string;
  internal?: boolean;
  metadata?: Readonly<Record<string, unknown>>;
  labels?: Readonly<Record<string, string>>;
  env?: Readonly<Record<string, string>>;
  tools?: ReadonlyArray<{ name: string }>;
  appendSystemPrompt?: readonly string[];
  capabilities?: {
    appendSystemPrompt?: boolean;
    tools?: boolean;
  };
}

/** Applies Scheme B `leaf` tool stripping, `LAZY_TOOL_CONFIG` injection, repo guidance, and read-only prompt guard on `agent.open.before`. */
export function applyDispatchOpenBeforeGuard<T extends DispatchOpenBeforeRequestLike>(params: {
  request: T;
  modelRouter: ModelRouter;
  usageLedger?: UsageLedger;
}): T | undefined {
  const { request, modelRouter, usageLedger } = params;
  if (
    request.purpose === "history" ||
    request.internal === true ||
    isManagedBotMetadata(request.metadata) ||
    isManagedBotDirectory(request.cwd)
  ) {
    return undefined;
  }

  const agentId = typeof request.agentId === "string" ? request.agentId : null;
  const metaRouting = parseAgentRoutingMetadata(request.metadata);
  const registryRouting = agentId ? modelRouter.getActiveRouting(agentId) : null;
  const routingMeta: AgentRoutingMetadata | null = metaRouting ?? registryRouting;

  if (agentId && metaRouting && !registryRouting) {
    modelRouter.registerActiveRouting(agentId, metaRouting);
  }

  const isLeaf = isCallerMarkedDispatchLeaf({
    agentId,
    env: request.env,
    metadata: request.metadata,
    labels: request.labels,
    modelRouter,
  });
  const isReadonly =
    routingMeta?.readonly === true ||
    request.labels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true";

  const isDispatchedChild =
    Boolean(routingMeta) || isLeaf || isReadonly || hasDispatchedByBotFlag(request.metadata);

  if (!isDispatchedChild) {
    return undefined;
  }

  let changed = false;
  const nextEnv: Record<string, string> = { ...request.env };
  if (isLeaf && nextEnv[TEAM_COLLAB_DISPATCH_LEAF_ENV] !== "1") {
    nextEnv[TEAM_COLLAB_DISPATCH_LEAF_ENV] = "1";
    changed = true;
  }

  if (routingMeta?.lazyToolConfig) {
    const sanitized = sanitizeLazyToolConfig(routingMeta.lazyToolConfig);
    if (sanitized.ok && sanitized.value) {
      nextEnv.LAZY_TOOL_CONFIG = sanitized.value;
      changed = true;
    }
  }

  let nextTools = request.tools;
  if (isLeaf && Array.isArray(request.tools)) {
    const strippedNames: string[] = [];
    const filtered = request.tools.filter((tool) => {
      if (DISPATCH_LEAF_STRIPPED_TOOLS.has(tool.name)) {
        strippedNames.push(tool.name);
        return false;
      }
      return true;
    });
    if (strippedNames.length > 0) {
      nextTools = filtered;
      changed = true;
      recordGuardAudit(usageLedger, {
        action: "bot.dispatch.leaf_blocked",
        riskLevel: "medium",
        agentId,
        workspaceId: request.workspaceId ?? null,
        summary: `Stripped nested dispatch tools on leaf child '${agentId ?? "unknown"}': ${strippedNames.join(", ")}`,
        detail: JSON.stringify({ strippedTools: strippedNames }),
      });
    }
  }

  let nextAppendPrompt = request.appendSystemPrompt;
  const allowPrompt = request.capabilities?.appendSystemPrompt !== false;
  if (allowPrompt) {
    const guidanceBlocks: string[] = [];
    const repoConfig = modelRouter.loadRepoConfig(request.cwd);
    const repoBlock = formatRepoGuidanceBlock(repoConfig);
    if (repoBlock) {
      guidanceBlocks.push(repoBlock);
    }
    if (isLeaf) {
      guidanceBlocks.push(
        "[Leaf Dispatch Guard]\nThis session is a leaf worker. Nested agent dispatch is strictly forbidden (including bot_dispatch_agent, create_agent, invoke_subagent, define_subagent, swarm, and run_workflow). Complete the assigned task directly in this session and return your result.",
      );
    }
    if (isReadonly) {
      guidanceBlocks.push(
        "[Read-Only Dispatch Guard]\nThis session is strictly read-only. File writes, edits, patches, deletions, redirections, and mutating shell commands are blocked.",
      );
    }
    const budgetBlock = formatToolCallBudgetGuidance(routingMeta?.maxToolCalls, {
      softMaxToolCalls: routingMeta?.softMaxToolCalls,
      maxTurns: routingMeta?.maxTurns,
      readonly: isReadonly,
    });
    if (budgetBlock) {
      guidanceBlocks.push(budgetBlock);
    }
    if (guidanceBlocks.length > 0) {
      nextAppendPrompt = [...(request.appendSystemPrompt ?? []), ...guidanceBlocks];
      changed = true;
    }
  }

  if (!changed) {
    return undefined;
  }

  return {
    ...request,
    env: nextEnv,
    ...(nextTools !== undefined ? { tools: nextTools } : {}),
    ...(nextAppendPrompt !== undefined ? { appendSystemPrompt: nextAppendPrompt } : {}),
  };
}

type ReadonlyShellConnector = "&&" | "||" | "|" | ";" | "\n" | null;

interface ReadonlyShellSegment {
  tokens: string[];
  nextConnector: ReadonlyShellConnector;
}

function tokenizeReadonlyShellSegments(raw: string): ReadonlyShellSegment[] | null {
  const segments: ReadonlyShellSegment[] = [];
  let currentSeg: string[] = [];
  let currentWord = "";
  let hasWord = false;
  let inSingle = false;
  let inDouble = false;
  let i = 0;

  const flushWord = () => {
    if (hasWord) {
      currentSeg.push(currentWord);
      currentWord = "";
      hasWord = false;
    }
  };
  const flushSeg = (nextConnector: ReadonlyShellConnector) => {
    flushWord();
    if (currentSeg.length === 0) {
      return false;
    }
    segments.push({ tokens: currentSeg, nextConnector });
    currentSeg = [];
    return true;
  };

  while (i < raw.length) {
    const ch = raw[i]!;

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        currentWord += ch;
      }
      i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        if (i + 1 >= raw.length) {
          return null;
        }
        currentWord += raw[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === "`") {
        return null;
      }
      if (ch === "$" && (raw[i + 1] === "(" || raw[i + 1] === "{")) {
        return null;
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        currentWord += ch;
      }
      i += 1;
      continue;
    }

    // Unquoted mode
    if (ch === "\\") {
      if (i + 1 >= raw.length) {
        return null;
      }
      hasWord = true;
      currentWord += raw[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "'") {
      hasWord = true;
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      hasWord = true;
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === "`" || ch === ">" || ch === "<") {
      return null;
    }
    if (
      ch === "$" &&
      (raw[i + 1] === "(" || raw[i + 1] === "{" || raw[i + 1] === "'" || raw[i + 1] === '"')
    ) {
      return null;
    }
    if (ch === "{") {
      const prev = i > 0 ? raw[i - 1] : "";
      if (prev !== "@" && prev !== "^") {
        return null;
      }
      const closeIdx = raw.indexOf("}", i + 1);
      if (closeIdx === -1) {
        return null;
      }
      const body = raw.slice(i + 1, closeIdx);
      if (!/^[a-zA-Z0-9._/:~+-]*$/.test(body) || body.includes("..")) {
        return null;
      }
      hasWord = true;
      currentWord += raw.slice(i, closeIdx + 1);
      i = closeIdx + 1;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      if (!flushSeg(ch)) {
        return null;
      }
      i += 1;
      continue;
    }
    if (ch === "|") {
      const isOr = raw[i + 1] === "|";
      if (!flushSeg(isOr ? "||" : "|")) {
        return null;
      }
      i += isOr ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      if (raw[i + 1] !== "&") {
        return null;
      }
      if (!flushSeg("&&")) {
        return null;
      }
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      i += 1;
      continue;
    }

    hasWord = true;
    currentWord += ch;
    i += 1;
  }

  if (inSingle || inDouble) {
    return null;
  }
  if (!flushSeg(null)) {
    return null;
  }
  return segments;
}

function isAllowedGitSegment(args: readonly string[]): boolean {
  let i = 0;
  let subcommand: string | null = null;
  while (i < args.length) {
    const tok = args[i]!;
    if (SAFE_GIT_GLOBAL_BOOL_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (SAFE_GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      if (i + 1 >= args.length) return false;
      i += 2;
      continue;
    }
    if (
      tok.startsWith("--git-dir=") ||
      tok.startsWith("--work-tree=") ||
      (tok.startsWith("-C") && tok.length > 2)
    ) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      return false;
    }
    subcommand = tok;
    i += 1;
    break;
  }
  if (!subcommand || !SAFE_GIT_SUBCOMMANDS.has(subcommand)) {
    return false;
  }
  const rest = args.slice(i);

  if (subcommand === "diff" || subcommand === "log" || subcommand === "show") {
    for (const arg of rest) {
      if (
        arg === "--output" ||
        arg.startsWith("--output=") ||
        arg === "--rotate-to" ||
        arg.startsWith("--rotate-to=") ||
        arg === "--ext-diff" ||
        arg === "--textconv" ||
        arg === "--open-files-in-pager" ||
        arg.startsWith("--open-files-in-pager=") ||
        arg === "--exec-path" ||
        arg.startsWith("--exec-path=")
      ) {
        return false;
      }
    }
    return true;
  }

  if (subcommand === "branch") {
    let hasListFilter = false;
    let endOfFlags = false;
    let hasPositional = false;
    for (const arg of rest) {
      if (!endOfFlags && arg === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith("-")) {
        if (
          MUTATING_GIT_BRANCH_FLAGS.has(arg) ||
          arg.startsWith("--set-upstream-to=") ||
          (/^-[a-zA-Z]+$/.test(arg) && /[dDmMcCfu]/.test(arg.slice(1)))
        ) {
          return false;
        }
        if (
          READONLY_GIT_BRANCH_FILTER_FLAGS.has(arg) ||
          arg.startsWith("--contains=") ||
          arg.startsWith("--no-contains=") ||
          arg.startsWith("--merged=") ||
          arg.startsWith("--no-merged=") ||
          arg.startsWith("--points-at=")
        ) {
          hasListFilter = true;
        }
        continue;
      }
      hasPositional = true;
    }
    if (hasPositional && !hasListFilter) {
      return false;
    }
    return true;
  }

  return true;
}

function isAllowedReadonlySegment(segment: readonly string[]): boolean {
  if (segment.length === 0) return false;
  const cmd = segment[0]!;
  if (cmd.includes("/") || cmd.includes("\\")) {
    return false;
  }
  const bin = path.posix.basename(cmd).toLowerCase();
  const args = segment.slice(1);

  if (SAFE_SIMPLE_BINS.has(bin)) {
    return true;
  }
  if (bin === "file") {
    for (const arg of args) {
      if (
        arg === "-C" ||
        arg === "--compile" ||
        (/^-[a-zA-Z]+$/.test(arg) && arg.slice(1).includes("C"))
      ) {
        return false;
      }
    }
    return true;
  }
  if (bin === "rg") {
    for (const arg of args) {
      if (
        arg === "--pre" ||
        arg.startsWith("--pre=") ||
        arg === "--pre-glob" ||
        arg.startsWith("--pre-glob=")
      ) {
        return false;
      }
    }
    return true;
  }
  if (bin === "git") {
    return isAllowedGitSegment(args);
  }
  if (bin === "npm") {
    if (args[0] !== "run" || !args[1] || !SAFE_NPM_RUN_SCRIPTS.has(args[1])) {
      return false;
    }
    for (const arg of args.slice(2)) {
      if (
        arg === "--fix" ||
        arg === "--write" ||
        arg === "--output" ||
        arg.startsWith("--output=")
      ) {
        return false;
      }
    }
    return true;
  }
  if (bin === "npx") {
    if (args[0] === "vitest" && args[1] === "run") {
      for (const arg of args.slice(2)) {
        if (
          arg === "-u" ||
          arg === "--update" ||
          arg.startsWith("--update=") ||
          arg === "--update-snapshots" ||
          arg === "--updateSnapshots" ||
          arg === "--write" ||
          arg === "--outputFile" ||
          arg.startsWith("--outputFile=") ||
          arg === "--coverage" ||
          arg.startsWith("--coverage=") ||
          arg === "--cache" ||
          arg.startsWith("--cache=")
        ) {
          return false;
        }
      }
      return true;
    }
    if (args[0] === "tsc") {
      let hasNoEmit = false;
      for (const arg of args.slice(1)) {
        if (arg === "--noEmit") {
          hasNoEmit = true;
          continue;
        }
        if (
          arg === "--outDir" ||
          arg.startsWith("--outDir=") ||
          arg === "--outFile" ||
          arg.startsWith("--outFile=") ||
          arg === "-b" ||
          arg === "--build" ||
          arg === "-d" ||
          arg === "--declaration" ||
          arg === "--emitDeclarationOnly" ||
          arg === "--incremental" ||
          arg.startsWith("--incremental=") ||
          arg === "-i" ||
          arg === "--generateTrace" ||
          arg.startsWith("--generateTrace=") ||
          arg === "--tsBuildInfoFile" ||
          arg.startsWith("--tsBuildInfoFile=")
        ) {
          return false;
        }
      }
      return hasNoEmit;
    }
    return false;
  }
  if (bin === "openspec") {
    return Boolean(args[0] && SAFE_OPENSPEC_SUBCOMMANDS.has(args[0]));
  }
  return false;
}

function isAllowedCdPrefixSegment(segment: ReadonlyShellSegment): boolean {
  const { tokens, nextConnector } = segment;
  if (tokens.length !== 2 || tokens[0] !== "cd") {
    return false;
  }
  if (nextConnector !== "&&") {
    return false;
  }
  const target = tokens[1]!;
  if (
    target.length === 0 ||
    target.startsWith("-") ||
    target.includes("\0") ||
    target.includes("\n") ||
    target.includes("\r")
  ) {
    return false;
  }
  return true;
}

/** Returns true ONLY if every pipe/chain segment matches the strict read-only allowlist with no redirections or substitutions. */
export function isStrictlyReadonlyShellCommand(rawCommand: string): boolean {
  if (typeof rawCommand !== "string") {
    return false;
  }
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return false;
  }
  const segments = tokenizeReadonlyShellSegments(trimmed);
  if (!segments || segments.length === 0) {
    return false;
  }
  return segments.every((seg, idx) => {
    if (seg.tokens[0] === "cd") {
      return idx < segments.length - 1 && isAllowedCdPrefixSegment(seg);
    }
    return isAllowedReadonlySegment(seg.tokens);
  });
}

export function isWriteToolName(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.trim().toLowerCase();
  if (WRITE_TOOL_NAME_TOKENS.has(lower)) {
    return true;
  }
  const segments = lower.split(/[.:/]|__/);
  const last = segments[segments.length - 1] ?? lower;
  if (WRITE_TOOL_NAME_TOKENS.has(last)) {
    return true;
  }
  return last.split(/[_-]+/).some((tok) => WRITE_ACTION_WORD_TOKENS.has(tok));
}

export function isShellToolName(name: string | undefined): boolean {
  if (!name) return false;
  const lower = name.trim().toLowerCase();
  if (SHELL_TOOL_NAMES.has(lower)) {
    return true;
  }
  const segments = lower.split(/[.:/]|__/);
  const last = segments[segments.length - 1] ?? lower;
  if (SHELL_TOOL_NAMES.has(last)) {
    return true;
  }
  if (
    last.includes("run_command") ||
    last.includes("run-command") ||
    last.includes("send_text") ||
    last.includes("send-text")
  ) {
    return true;
  }
  return last.split(/[_-]+/).some((tok) => SHELL_WORD_TOKENS.has(tok));
}

/** Evaluates read-only and tool-call budget guards on `agent.permission.before`. Unconditionally returns `undefined` when `kind === "plan"`. */
export function evaluateReadonlyDispatchPermissionGuard(params: {
  payload: PluginHookPayload<"agent.permission.before">;
  modelRouter: ModelRouter;
  usageLedger?: UsageLedger;
  agentMetadata?: unknown;
  agentLabels?: Readonly<Record<string, string | undefined>> | null;
  observedToolCallCount?: number;
}): PermissionHookBlockingDecision | undefined {
  const { payload, modelRouter, usageLedger } = params;
  // Never block Plan Gate.
  if (payload.request?.kind === "plan") {
    return undefined;
  }

  const agentId = payload.agent?.id ?? null;
  const effectiveMeta = params.agentMetadata ?? payload.agent?.metadata;
  const metaRouting = parseAgentRoutingMetadata(effectiveMeta);
  const registryRouting = agentId ? modelRouter.getActiveRouting(agentId) : null;
  const effectiveMaxToolCalls = metaRouting?.maxToolCalls ?? registryRouting?.maxToolCalls;
  const effectiveMaxTurns = metaRouting?.maxTurns ?? registryRouting?.maxTurns;
  const isReadonly =
    metaRouting?.readonly === true ||
    registryRouting?.readonly === true ||
    params.agentLabels?.[TEAM_COLLAB_DISPATCH_READONLY_LABEL_KEY] === "true";

  const req = payload.request;
  const toolName = req?.name ?? "";
  const detailType =
    req?.detail && typeof req.detail === "object" && typeof req.detail.type === "string"
      ? req.detail.type.toLowerCase()
      : "";

  const deny = (
    reason: string,
    detailText: string,
    action:
      | "bot.dispatch.readonly_blocked"
      | "bot.dispatch.budget_exceeded" = "bot.dispatch.readonly_blocked",
  ): PermissionHookBlockingDecision => {
    const safeMessage = redactSecrets(reason).slice(0, MAX_BLOCKING_PERMISSION_DENY_MESSAGE_CHARS);
    recordGuardAudit(usageLedger, {
      action,
      riskLevel: "high",
      agentId,
      workspaceId: payload.agent?.workspaceId ?? null,
      summary: reason,
      detail: detailText,
    });
    return { type: "deny", message: safeMessage };
  };

  if (isReadonly) {
    const reqKind = (req?.kind as string | undefined) ?? "";
    if (
      reqKind === "write" ||
      reqKind === "edit" ||
      WRITE_DETAIL_TYPES.has(detailType) ||
      isWriteToolName(toolName)
    ) {
      return deny(
        `Read-only dispatch blocked write/edit tool '${toolName || detailType || reqKind}'.`,
        JSON.stringify({ toolName, detailType, kind: reqKind }),
      );
    }

    const extractedCommand = req ? extractCommandFromPermissionRequest(req) : null;
    if (detailType === "shell" || isShellToolName(toolName) || extractedCommand !== null) {
      if (!extractedCommand || !isStrictlyReadonlyShellCommand(extractedCommand)) {
        return deny(
          `Read-only dispatch blocked non-allowlisted shell command: ${(extractedCommand ?? "(empty)").slice(0, 180)}`,
          JSON.stringify({ toolName, command: extractedCommand ?? "" }),
        );
      }
    }
  }

  if (
    agentId &&
    ((typeof effectiveMaxToolCalls === "number" &&
      Number.isFinite(effectiveMaxToolCalls) &&
      effectiveMaxToolCalls > 0) ||
      (typeof effectiveMaxTurns === "number" &&
        Number.isFinite(effectiveMaxTurns) &&
        effectiveMaxTurns > 0))
  ) {
    const tracker = getOrCreateToolCallTracker(agentId);
    if (tracker.hardBreakerTriggered) {
      return deny(
        tracker.hardBreakerReason ??
          "Hard breaker already triggered for this session (NO_APPROVE / budget exceeded). Stop invoking tools.",
        JSON.stringify({
          toolName,
          count: tracker.count,
          turnCount: tracker.turnCount,
          maxToolCalls: effectiveMaxToolCalls ?? null,
          maxTurns: effectiveMaxTurns ?? null,
        }),
      );
    }
    if (
      typeof effectiveMaxTurns === "number" &&
      Number.isFinite(effectiveMaxTurns) &&
      effectiveMaxTurns > 0
    ) {
      const turnCap = Math.trunc(effectiveMaxTurns);
      if (tracker.turnCount >= turnCap) {
        tracker.overBudgetAudited = true;
        return deny(
          isReadonly
            ? `Turn budget exceeded (${tracker.turnCount}/${turnCap} max turns). Review incomplete — NO_APPROVE / budget exceeded. Stop invoking tools and deliver your final verdict now.`
            : `Turn budget exceeded (${tracker.turnCount}/${turnCap} max turns). Stop invoking tools and deliver your final summary now.`,
          JSON.stringify({
            toolName,
            turnCount: tracker.turnCount,
            maxTurns: turnCap,
            readonly: isReadonly,
          }),
          isReadonly ? "bot.dispatch.readonly_blocked" : "bot.dispatch.budget_exceeded",
        );
      }
    }
    if (
      typeof effectiveMaxToolCalls === "number" &&
      Number.isFinite(effectiveMaxToolCalls) &&
      effectiveMaxToolCalls > 0
    ) {
      const cap = Math.trunc(effectiveMaxToolCalls);
      const observed =
        typeof params.observedToolCallCount === "number" &&
        Number.isFinite(params.observedToolCallCount)
          ? Math.max(0, Math.trunc(params.observedToolCallCount))
          : 0;
      const baselineCount = Math.max(tracker.count, observed);
      const reqId = req?.id?.trim() || "";
      const alreadySeen = Boolean(reqId && tracker.seenRequestIds.has(reqId));
      if (!alreadySeen) {
        if (baselineCount >= cap) {
          tracker.overBudgetAudited = true;
          return deny(
            isReadonly
              ? `Tool call budget exceeded (${baselineCount}/${cap} max tool calls). Review incomplete — NO_APPROVE / budget exceeded. Stop invoking tools and deliver your final verdict now.`
              : `Tool call budget exceeded (${baselineCount}/${cap} max tool calls). Stop invoking tools and deliver your final summary now.`,
            JSON.stringify({
              toolName,
              count: baselineCount,
              maxToolCalls: cap,
              readonly: isReadonly,
            }),
            isReadonly ? "bot.dispatch.readonly_blocked" : "bot.dispatch.budget_exceeded",
          );
        }
        const jump = Math.max(0, baselineCount - tracker.count);
        tracker.unpromptedObservedJumpInCurrentTurn += jump;
        tracker.count = baselineCount + 1;
        tracker.permissionCallsInCurrentTurn += 1;
        if (reqId) {
          if (tracker.seenRequestIds.size >= 1000) {
            tracker.seenRequestIds.clear();
          }
          tracker.seenRequestIds.add(reqId);
        }
      }
    }
  }

  return undefined;
}
