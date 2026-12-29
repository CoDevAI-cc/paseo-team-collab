import { z } from "zod";
import {
  deriveConciseDelegationTitle,
  isDelegationTitleStopword,
  type BotDelegationCallbackRetryability,
  type BotDelegationRecord,
} from "./bots.js";
import type {
  BotTaskDelegationRun,
  BotTaskDetail,
  BotTaskExecutionLinkSummary,
  BotTaskStatus,
} from "./bot-tasks.js";
import { sanitizeProgressPrUrl } from "./progress-report.js";
import { redactSecrets } from "./turn-classifier.js";

export const TEAM_COLLAB_DELEGATION_CARD_TRANSFORMER_ID =
  "team-collab-delegation-card-transformer" as const;
export const TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND = "team-collab-delegation-card" as const;
export const TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION = 1 as const;

export const DELEGATION_CARD_RAW_JSON_MAX_CHARS = 8000 as const;
export const DELEGATION_CARD_LAST_NOTE_MAX_CHARS = 180 as const;
export const DELEGATION_CARD_TITLE_MAX_CHARS = 120 as const;
// Matches Paseo host PLUGIN_TIMELINE_DATA_MAX_BYTES (64 * 1024).
export const DELEGATION_CARD_TIMELINE_MAX_BYTES = 65_536 as const;
export const DELEGATION_CARD_TIMELINE_TARGET_BYTES = 60_000 as const;
export const DELEGATION_FOOTER_STATE_MAX_IDS = 2_000 as const;
export const DELEGATION_STALL_THRESHOLD_MS = 5 * 60_000;
export const DELEGATION_CALLBACK_FAILURE_THRESHOLD = 3;

export const DelegationToolStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);
export type DelegationToolStatus = z.infer<typeof DelegationToolStatusSchema>;

export const DelegationCardPlacementSchema = z.enum(["inline", "footer"]);
export type DelegationCardPlacement = z.infer<typeof DelegationCardPlacementSchema>;

export const DelegationCardTimelineDataSchema = z.object({
  callId: z.string().default(""),
  toolName: z.string().default(""),
  delegationId: z.string().nullable().default(null),
  taskId: z.string().nullable().default(null),
  botId: z.string().nullable().default(null),
  botName: z.string().nullable().default(null),
  threadId: z.string().nullable().default(null),
  threadTitle: z.string().nullable().default(null),
  intent: z.string().nullable().default(null),
  mode: z.string().nullable().default(null),
  title: z.string().nullable().default(null),
  toolStatus: DelegationToolStatusSchema.catch("running").default("running"),
  initialStatus: z.string().nullable().default(null),
  verdict: z.string().nullable().default(null),
  resultSummary: z.string().nullable().default(null),
  isError: z.boolean().default(false),
  placement: DelegationCardPlacementSchema.catch("inline").default("inline"),
  rawCallJson: z.string().default("{}"),
});
export type DelegationCardTimelineData = Omit<
  z.infer<typeof DelegationCardTimelineDataSchema>,
  "placement"
> & {
  placement?: DelegationCardPlacement;
};

export function normalizeFooterCutoffAtMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
}

export const normalizeDelegationFooterCutoffAtMs = normalizeFooterCutoffAtMs;

export const DelegationFooterStateSnapshotSchema = z.object({
  cutoffAtMs: z.number().nullable().default(null),
  delegationIds: z.array(z.string()).max(DELEGATION_FOOTER_STATE_MAX_IDS).default([]),
  callIds: z.array(z.string()).max(DELEGATION_FOOTER_STATE_MAX_IDS).default([]),
});
export type DelegationFooterStateSnapshot = z.infer<typeof DelegationFooterStateSnapshotSchema>;

export type DelegationCardStatus =
  | "running"
  | "waiting_approval"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export type DelegationRelativeTimeSpec =
  | { unit: "just_now" }
  | { unit: "seconds"; value: number }
  | { unit: "minutes"; value: number }
  | { unit: "hours"; value: number }
  | { unit: "days"; value: number };

export interface DelegationCardPrLink {
  url: string;
  label: string;
}

export type DelegationCardHealthState =
  | "normal"
  | "stalled"
  | "waiting"
  | "callback_failed"
  | "terminal";

export interface DelegationCardViewModel {
  status: DelegationCardStatus;
  healthState: DelegationCardHealthState;
  stalledMinutes: number | null;
  callbackDelivered: boolean;
  callbackAttempts: number;
  callbackRetryability: BotDelegationCallbackRetryability | null;
  callbackError: string | null;
  callbackNextRetryAtMs: number | null;
  isTerminal: boolean;
  isDegraded: boolean;
  degradedReason: "missing_task_id" | "task_not_found" | "fetch_error" | null;
  botId: string | null;
  botName: string;
  title: string;
  delegationId: string | null;
  taskId: string | null;
  threadId: string | null;
  threadTitle: string | null;
  targetAgentId: string | null;
  targetWorkspaceId: string | null;
  intent: string | null;
  mode: string | null;
  verdict: string | null;
  startedAtMs: number | null;
  endedAtMs: number | null;
  elapsedMs: number | null;
  elapsedText: string | null;
  lastActiveAtMs: number | null;
  lastActiveSpec: DelegationRelativeTimeSpec | null;
  childStepCount: number;
  childStepDoneCount: number;
  lastNote: string | null;
  prLink: DelegationCardPrLink | null;
  hasTargetThread: boolean;
  hasTaskDetail: boolean;
}

export interface ToolCallItemLike {
  type?: string;
  callId?: unknown;
  name?: unknown;
  mcp?: unknown;
  status?: unknown;
  error?: unknown;
  detail?: unknown;
  metadata?: unknown;
  input?: unknown;
  output?: unknown;
  result?: unknown;
  timestamp?: unknown;
  createdAt?: unknown;
  startedAt?: unknown;
}

export interface TransformDelegationToolCallOptions {
  footerCutoffAtMs?: number | null;
  footerDelegationIds?: ReadonlySet<string> | readonly string[] | null;
  footerCallIds?: ReadonlySet<string> | readonly string[] | null;
}

export interface BuildDelegationFooterCardInput {
  delegationId?: string | null;
  callId?: string | null;
  toolName?: string | null;
  taskId?: string | null;
  botId?: string | null;
  botName?: string | null;
  threadId?: string | null;
  threadTitle?: string | null;
  intent?: string | null;
  mode?: string | null;
  title?: string | null;
  taskSummary?: string | null;
  rawTask?: string | null;
  toolStatus?: DelegationToolStatus | null;
  initialStatus?: string | null;
  status?: string | null;
  verdict?: string | null;
  resultSummary?: string | null;
  isError?: boolean;
  rawCall?: unknown;
  rawCallJson?: string | null;
}

export interface DelegationCardPluginTimelineItem {
  type: "plugin";
  id: string;
  kind: typeof TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND;
  version: typeof TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION;
  data: DelegationCardTimelineData;
}

const utf8Encoder = new TextEncoder();

export function measureJsonUtf8Bytes(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).length;
}

export function truncateToUtf8Bytes(raw: string, maxBytes: number): string {
  if (maxBytes <= 0 || !raw) {
    return "";
  }
  if (utf8Encoder.encode(raw).length <= maxBytes) {
    return raw;
  }
  const ellipsis = "…";
  const ellipsisBytes = utf8Encoder.encode(ellipsis).length;
  if (maxBytes <= ellipsisBytes) {
    return "";
  }
  const budget = maxBytes - ellipsisBytes;
  let low = 0;
  let high = raw.length;
  let best = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    let sliceEnd = mid;
    if (sliceEnd > 0) {
      const code = raw.charCodeAt(sliceEnd - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        sliceEnd -= 1;
      }
    }
    if (utf8Encoder.encode(raw.slice(0, sliceEnd)).length <= budget) {
      best = sliceEnd;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return `${raw.slice(0, best)}${ellipsis}`;
}

function sliceWithoutSplitSurrogate(raw: string, maxUnits: number): string {
  if (maxUnits <= 0 || !raw) {
    return "";
  }
  if (raw.length <= maxUnits) {
    return raw;
  }
  let end = Math.max(0, maxUnits - 1);
  if (end > 0) {
    const code = raw.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return `${raw.slice(0, end)}…`;
}

function capOptionalUtf8Bytes(raw: string | null | undefined, maxBytes: number): string | null {
  if (raw == null || !raw) {
    return null;
  }
  if (maxBytes <= 0) {
    return null;
  }
  if (utf8Encoder.encode(raw).length <= maxBytes) {
    return raw;
  }
  const truncated = truncateToUtf8Bytes(raw, maxBytes);
  return truncated || null;
}

function capRequiredUtf8Bytes(raw: string | null | undefined, maxBytes: number): string {
  if (!raw || maxBytes <= 0) {
    return "";
  }
  if (utf8Encoder.encode(raw).length <= maxBytes) {
    return raw;
  }
  return truncateToUtf8Bytes(raw, maxBytes);
}

interface FieldBudgetTier {
  resultSummary: number;
  title: number;
  threadTitle: number;
  botName: number;
  toolName: number;
  enumBytes: number;
  idBytes: number;
}

const INITIAL_ABUSE_FIELD_BUDGET: FieldBudgetTier = {
  resultSummary: 2048,
  title: 1024,
  threadTitle: 1024,
  botName: 512,
  toolName: 512,
  enumBytes: 256,
  idBytes: 512,
};

const FALLBACK_FIELD_BUDGET_TIERS: readonly FieldBudgetTier[] = [
  {
    resultSummary: 512,
    title: 256,
    threadTitle: 256,
    botName: 128,
    toolName: 256,
    enumBytes: 128,
    idBytes: 256,
  },
  {
    resultSummary: 256,
    title: 128,
    threadTitle: 128,
    botName: 64,
    toolName: 128,
    enumBytes: 64,
    idBytes: 128,
  },
  {
    resultSummary: 0,
    title: 64,
    threadTitle: 64,
    botName: 32,
    toolName: 64,
    enumBytes: 32,
    idBytes: 64,
  },
  {
    resultSummary: 0,
    title: 0,
    threadTitle: 0,
    botName: 0,
    toolName: 24,
    enumBytes: 0,
    idBytes: 24,
  },
];

function applyFieldBudgetTier(
  data: DelegationCardTimelineData,
  tier: FieldBudgetTier,
  rawCallJson: string,
): DelegationCardTimelineData {
  return {
    ...data,
    callId: capRequiredUtf8Bytes(data.callId, tier.idBytes),
    toolName: capRequiredUtf8Bytes(data.toolName, tier.toolName),
    delegationId: capOptionalUtf8Bytes(data.delegationId, tier.idBytes),
    taskId: capOptionalUtf8Bytes(data.taskId, tier.idBytes),
    botId: capOptionalUtf8Bytes(data.botId, tier.idBytes),
    botName: capOptionalUtf8Bytes(data.botName, tier.botName),
    threadId: capOptionalUtf8Bytes(data.threadId, tier.idBytes),
    threadTitle: capOptionalUtf8Bytes(data.threadTitle, tier.threadTitle),
    intent: capOptionalUtf8Bytes(data.intent, tier.enumBytes),
    mode: capOptionalUtf8Bytes(data.mode, tier.enumBytes),
    title: capOptionalUtf8Bytes(data.title, tier.title),
    initialStatus: capOptionalUtf8Bytes(data.initialStatus, tier.enumBytes),
    verdict: capOptionalUtf8Bytes(data.verdict, tier.enumBytes),
    resultSummary: capOptionalUtf8Bytes(data.resultSummary, tier.resultSummary),
    rawCallJson,
  };
}

export function fitRawCallJsonToTimelineBudget(
  data: DelegationCardTimelineData,
  maxBytes: number = DELEGATION_CARD_TIMELINE_MAX_BYTES,
): DelegationCardTimelineData {
  const safeLimit = Math.min(maxBytes, DELEGATION_CARD_TIMELINE_MAX_BYTES);
  const targetLimit = Math.min(DELEGATION_CARD_TIMELINE_TARGET_BYTES, safeLimit);
  const redactedRaw = redactSecrets(data.rawCallJson || "{}");
  // Preserve all normal UUIDs/IDs (<= 512B) and status/intent tokens (<= 128B) untouched,
  // while bounding obviously abusive/malicious multi-kilobyte field payloads upfront.
  const baseData = applyFieldBudgetTier(data, INITIAL_ABUSE_FIELD_BUDGET, redactedRaw);
  if (measureJsonUtf8Bytes(baseData) <= targetLimit) {
    return baseData;
  }

  // Binary-search serialized JSON UTF-8 bytes so escaping (quotes, newlines,
  // control chars) and multi-byte CJK/emoji sequences never push data past 64KB.
  const ellipsis = "…";
  let low = 0;
  let high = redactedRaw.length;
  let best = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    let sliceEnd = mid;
    if (sliceEnd > 0) {
      const code = redactedRaw.charCodeAt(sliceEnd - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        sliceEnd -= 1;
      }
    }
    const trial: DelegationCardTimelineData = {
      ...baseData,
      rawCallJson:
        sliceEnd < redactedRaw.length
          ? `${redactedRaw.slice(0, sliceEnd)}${ellipsis}`
          : redactedRaw,
    };
    if (measureJsonUtf8Bytes(trial) <= targetLimit) {
      best = sliceEnd;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const fitted: DelegationCardTimelineData = {
    ...baseData,
    rawCallJson:
      best < redactedRaw.length ? `${redactedRaw.slice(0, best)}${ellipsis}` : redactedRaw,
  };
  if (measureJsonUtf8Bytes(fitted) <= safeLimit) {
    return fitted;
  }

  const minimal: DelegationCardTimelineData = { ...baseData, rawCallJson: "{}" };
  if (measureJsonUtf8Bytes(minimal) <= safeLimit) {
    return minimal;
  }

  let matchedFallback: DelegationCardTimelineData | null = null;
  FALLBACK_FIELD_BUDGET_TIERS.forEach((tier) => {
    if (matchedFallback) {
      return;
    }
    const candidate = applyFieldBudgetTier(baseData, tier, "{}");
    if (measureJsonUtf8Bytes(candidate) <= safeLimit) {
      matchedFallback = candidate;
    }
  });
  if (matchedFallback) {
    return matchedFallback;
  }

  return {
    callId: "",
    toolName: "",
    delegationId: null,
    taskId: null,
    botId: null,
    botName: null,
    threadId: null,
    threadTitle: null,
    intent: null,
    mode: null,
    title: null,
    toolStatus: baseData.toolStatus,
    initialStatus: null,
    verdict: null,
    resultSummary: null,
    isError: baseData.isError,
    placement: baseData.placement ?? "inline",
    rawCallJson: "{}",
  };
}

function deriveCardTitle(raw: string | null | undefined, maxChars: number): string | null {
  const clean = readNonEmptyString(raw);
  if (!clean) {
    return null;
  }
  return deriveConciseDelegationTitle(redactSecrets(clean), maxChars);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function tryParseJsonObject(value: unknown): Record<string, unknown> | null {
  const direct = asRecord(value);
  if (direct) {
    return direct;
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return null;
  }
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function matchesToolSuffix(rawName: string, target: string): boolean {
  const lower = rawName.trim().toLowerCase();
  if (lower === target) {
    return true;
  }
  return (
    lower.endsWith(`__${target}`) ||
    lower.endsWith(`:${target}`) ||
    lower.endsWith(`/${target}`) ||
    lower.endsWith(`.${target}`)
  );
}

export function isTeamBotDelegateName(rawName: string | null | undefined): boolean {
  if (typeof rawName !== "string") {
    return false;
  }
  return matchesToolSuffix(rawName, "team_bot_delegate");
}

function isCallMcpToolName(rawName: string | null | undefined): boolean {
  if (typeof rawName !== "string") {
    return false;
  }
  return matchesToolSuffix(rawName, "call_mcp_tool");
}

function truncateSingleLine(raw: string | null | undefined, maxChars: number): string | null {
  if (typeof raw !== "string" || maxChars <= 0) {
    return null;
  }
  const cleaned = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return null;
  }
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) {
    return cleaned;
  }
  if (maxChars === 1) {
    return "…";
  }
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function safeJsonStringify(value: unknown, maxChars: number): string {
  const seen = new WeakSet<object>();
  let serialized: string;
  try {
    serialized = JSON.stringify(
      value,
      (_key, current: unknown) => {
        if (current && typeof current === "object") {
          if (seen.has(current)) {
            return "[Circular]";
          }
          seen.add(current);
        }
        return current;
      },
      2,
    );
  } catch {
    try {
      serialized = String(value);
    } catch {
      return "{}";
    }
  }
  const redacted = redactSecrets(serialized ?? "{}");
  if (redacted.length <= maxChars) {
    return redacted;
  }
  return `${redacted.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractTextBlocks(output: unknown): string[] {
  if (typeof output === "string") {
    const trimmed = output.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(output)) {
    const fromArray: string[] = [];
    output.forEach((entry) => {
      const item = asRecord(entry);
      if (item && typeof item.text === "string" && item.text.trim()) {
        fromArray.push(item.text.trim());
      }
    });
    return fromArray;
  }
  const record = asRecord(output);
  if (!record) {
    return [];
  }
  const collected: string[] = [];
  if (typeof record.text === "string" && record.text.trim()) {
    collected.push(record.text.trim());
  }
  if (Array.isArray(record.content)) {
    record.content.forEach((entry) => {
      const item = asRecord(entry);
      if (item && typeof item.text === "string" && item.text.trim()) {
        collected.push(item.text.trim());
      }
    });
  }
  return collected;
}

interface ParsedDelegateTextOutput {
  delegationId: string | null;
  taskId: string | null;
  botId: string | null;
  botName: string | null;
  threadTitle: string | null;
  intent: string | null;
  status: string | null;
  verdict: string | null;
  resultSummary: string | null;
}

function parseKeyValueToken(source: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`\\b${escaped}=([^\\s,);\\]]+)`));
  return match?.[1]?.trim() || null;
}

function parseDelegateTextFormat(text: string): ParsedDelegateTextOutput | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  // Format 1: [Bot Result · <botName> (<botId>) · Delegation ID: <did> · Task ID: <tid> · status=<status> · verdict=<verdict>]\n<summary>
  const resultMatch = trimmed.match(
    /^\[Bot Result\s*·\s*(.+?)\s+\(([^)\s]+)\)((?:\s*·\s*(?:Task ID:\s*[^\s·\]]+|Delegation ID:\s*[^\s·\]]+|status=[^\s·\]]+|verdict=[^\s·\]]+))*)\]\s*(?:\n([\s\S]*))?$/,
  );
  if (resultMatch) {
    const headerTail = resultMatch[3] ?? "";
    const delMatch = headerTail.match(/(?:^|\s*·\s*)Delegation ID:\s*([^\s·\]]+)/);
    const taskMatch = headerTail.match(/(?:^|\s*·\s*)Task ID:\s*([^\s·\]]+)/);
    const statusMatch = headerTail.match(/(?:^|\s*·\s*)status=([^\s·\]]+)/);
    const verdictMatch = headerTail.match(/(?:^|\s*·\s*)verdict=([^\s·\]]+)/);
    return {
      delegationId: readNonEmptyString(delMatch?.[1]),
      botName: readNonEmptyString(resultMatch[1]),
      botId: readNonEmptyString(resultMatch[2]),
      taskId: readNonEmptyString(taskMatch?.[1]),
      threadTitle: null,
      intent: null,
      status: readNonEmptyString(statusMatch?.[1])?.toLowerCase() ?? null,
      verdict: readNonEmptyString(verdictMatch?.[1])?.toLowerCase() ?? null,
      resultSummary: truncateSingleLine(resultMatch[4], DELEGATION_CARD_LAST_NOTE_MAX_CHARS),
    };
  }

  // Format 2: Delegated task to <botName> (<botId>) in thread '<threadTitle>' (delegationId=..., taskId=..., intent=...)
  const asyncMatch = trimmed.match(
    /Delegated task to\s+(.+?)\s+\(([^)\s]+)\)\s+in thread\s+'([^']+)'\s*\(([^)]+)\)/,
  );
  if (asyncMatch) {
    const meta = asyncMatch[4] ?? "";
    return {
      botName: readNonEmptyString(asyncMatch[1]),
      botId: readNonEmptyString(asyncMatch[2]),
      threadTitle: readNonEmptyString(asyncMatch[3]),
      delegationId: parseKeyValueToken(meta, "delegationId"),
      taskId: parseKeyValueToken(meta, "taskId"),
      intent: parseKeyValueToken(meta, "intent"),
      status: "running",
      verdict: null,
      resultSummary: null,
    };
  }

  // Format 3: Bot <botName> (<botId>) is currently waiting for ... in thread '<threadTitle>' (delegationId=..., taskId=...)
  const pausedMatch = trimmed.match(
    /Bot\s+(.+?)\s+\(([^)\s]+)\)\s+is currently\s+(waiting for user approval|waiting for user reply)\s+in thread\s+'([^']+)'\s*\(([^)]+)\)/,
  );
  if (pausedMatch) {
    const meta = pausedMatch[5] ?? "";
    const noteMatch = trimmed.match(/\nBot note:\s*([^\n]+)/);
    return {
      botName: readNonEmptyString(pausedMatch[1]),
      botId: readNonEmptyString(pausedMatch[2]),
      threadTitle: readNonEmptyString(pausedMatch[4]),
      delegationId: parseKeyValueToken(meta, "delegationId"),
      taskId: parseKeyValueToken(meta, "taskId"),
      intent: null,
      status: pausedMatch[3] === "waiting for user approval" ? "waiting_permission" : "needs_input",
      verdict: null,
      resultSummary: truncateSingleLine(noteMatch?.[1], DELEGATION_CARD_LAST_NOTE_MAX_CHARS),
    };
  }

  // Format 4: Bot <botName> (<botId>) is still working on delegationId=... (taskId=...) in thread '<threadTitle>'
  const fallbackMatch = trimmed.match(
    /Bot\s+(.+?)\s+\(([^)\s]+)\)\s+is still working on delegationId=([^\s()]+)(?:\s*\(taskId=([^)]+)\))?\s+in thread\s+'([^']+)'/,
  );
  if (fallbackMatch) {
    return {
      botName: readNonEmptyString(fallbackMatch[1]),
      botId: readNonEmptyString(fallbackMatch[2]),
      delegationId: readNonEmptyString(fallbackMatch[3]),
      taskId: readNonEmptyString(fallbackMatch[4]),
      threadTitle: readNonEmptyString(fallbackMatch[5]),
      intent: null,
      status: "running",
      verdict: null,
      resultSummary: null,
    };
  }

  return null;
}

function normalizeToolStatus(raw: unknown): DelegationToolStatus {
  if (raw === "completed" || raw === "failed" || raw === "canceled" || raw === "running") {
    return raw;
  }
  return "running";
}

function extractStructuredOutput(output: unknown): Record<string, unknown> | null {
  const rec = asRecord(output);
  if (rec) {
    const nestedStructured = tryParseJsonObject(rec.structuredContent);
    if (nestedStructured) {
      return nestedStructured;
    }
    const nestedResult = asRecord(rec.result);
    if (nestedResult) {
      const deepStructured = tryParseJsonObject(nestedResult.structuredContent);
      if (deepStructured) {
        return deepStructured;
      }
    }
    if (
      readNonEmptyString(rec.delegationId) ||
      (readNonEmptyString(rec.botId) &&
        (readNonEmptyString(rec.threadId) ||
          readNonEmptyString(rec.taskId) ||
          readNonEmptyString(rec.status)))
    ) {
      return rec;
    }
  }

  const parsedStr = tryParseJsonObject(output);
  if (parsedStr && parsedStr !== rec) {
    return extractStructuredOutput(parsedStr);
  }

  const textBlocks = extractTextBlocks(output);
  let found: Record<string, unknown> | null = null;
  textBlocks.forEach((block) => {
    if (found) {
      return;
    }
    const asJson = tryParseJsonObject(block);
    if (asJson) {
      found = extractStructuredOutput(asJson);
    }
  });
  return found;
}

/**
 * Safely extracts `team_bot_delegate` call metadata from a Paseo `tool_call` timeline item.
 * Supports direct `team_bot_delegate` tool names as well as `call_mcp_tool` wrappers.
 * Returns `null` when the item is not a confirmed `team_bot_delegate` call or lacks usable data.
 */
export function parseDelegationToolCall(
  rawItem: ToolCallItemLike | null | undefined,
): DelegationCardTimelineData | null {
  try {
    if (!rawItem || rawItem.type !== "tool_call") {
      return null;
    }
    const rawName = readNonEmptyString(rawItem.name);
    const mcpRec = asRecord(rawItem.mcp);
    const mcpToolName = readNonEmptyString(mcpRec?.tool);
    const detailRec = asRecord(rawItem.detail);
    const metaRec = asRecord(rawItem.metadata);
    const metaTitle = readNonEmptyString(metaRec?.title);

    // Paseo ACP (including Antigravity) sets `name` to `snapshot.kind` (e.g. "other") while
    // placing the MCP tool identity in `rawItem.mcp` or `metadata.title`.
    const candidateName =
      (mcpToolName && (isTeamBotDelegateName(mcpToolName) || isCallMcpToolName(mcpToolName))
        ? mcpToolName
        : null) ??
      (rawName && (isTeamBotDelegateName(rawName) || isCallMcpToolName(rawName))
        ? rawName
        : null) ??
      (metaTitle && (isTeamBotDelegateName(metaTitle) || isCallMcpToolName(metaTitle))
        ? metaTitle
        : null);
    if (!candidateName) {
      return null;
    }

    const detailInput =
      detailRec && detailRec.type === "unknown" ? detailRec.input : detailRec?.input;
    let detailOutput: unknown = detailRec?.output;
    if (detailRec && detailRec.type === "unknown") {
      detailOutput = detailRec.output;
    } else if (detailRec && detailRec.type === "plain_text") {
      detailOutput = detailRec.text;
    }

    const rawInput = detailInput ?? rawItem.input ?? metaRec?.input;
    const rawOutput = detailOutput ?? rawItem.output ?? rawItem.result ?? metaRec?.output;

    const inputObj = tryParseJsonObject(rawInput);
    let effectiveToolName = candidateName;
    let effectiveInput = inputObj;

    if (!isTeamBotDelegateName(candidateName)) {
      if (!isCallMcpToolName(candidateName) || !inputObj) {
        return null;
      }
      const wrappedToolName =
        readNonEmptyString(inputObj.ToolName) ??
        readNonEmptyString(inputObj.toolName) ??
        readNonEmptyString(inputObj.name) ??
        readNonEmptyString(inputObj.tool);
      if (!wrappedToolName || !isTeamBotDelegateName(wrappedToolName)) {
        return null;
      }
      effectiveToolName = wrappedToolName;
      const wrappedArgs =
        inputObj.Arguments ?? inputObj.arguments ?? inputObj.input ?? inputObj.args;
      effectiveInput = tryParseJsonObject(wrappedArgs);
    }

    const structured = extractStructuredOutput(rawOutput);
    const textBlocks = extractTextBlocks(rawOutput);
    let parsedText: ParsedDelegateTextOutput | null = null;
    textBlocks.forEach((block) => {
      if (!parsedText) {
        parsedText = parseDelegateTextFormat(block);
      }
    });
    const textOutput = parsedText as ParsedDelegateTextOutput | null;

    const outputRec = asRecord(rawOutput);
    const isError =
      rawItem.status === "failed" ||
      Boolean(rawItem.error) ||
      Boolean(outputRec?.isError) ||
      Boolean(structured?.errorCode);

    const delegationId =
      readNonEmptyString(structured?.delegationId) ??
      textOutput?.delegationId ??
      readNonEmptyString(effectiveInput?.delegationId) ??
      null;
    const taskId =
      readNonEmptyString(structured?.taskId) ??
      textOutput?.taskId ??
      readNonEmptyString(effectiveInput?.taskId) ??
      null;
    const botId =
      readNonEmptyString(structured?.botId) ??
      textOutput?.botId ??
      readNonEmptyString(effectiveInput?.botId) ??
      null;
    const botName =
      readNonEmptyString(structured?.botName) ??
      textOutput?.botName ??
      readNonEmptyString(effectiveInput?.botName) ??
      null;
    const threadId = readNonEmptyString(structured?.threadId) ?? null;
    const threadTitle =
      readNonEmptyString(structured?.threadTitle) ?? textOutput?.threadTitle ?? null;
    const intent =
      readNonEmptyString(structured?.intent) ??
      textOutput?.intent ??
      readNonEmptyString(effectiveInput?.intent) ??
      null;
    const mode =
      readNonEmptyString(structured?.mode) ?? readNonEmptyString(effectiveInput?.mode) ?? null;
    const explicitTitleRaw = readNonEmptyString(effectiveInput?.title);
    const explicitTitle = explicitTitleRaw
      ? (deriveCardTitle(explicitTitleRaw, DELEGATION_CARD_TITLE_MAX_CHARS) ??
        truncateSingleLine(explicitTitleRaw, DELEGATION_CARD_TITLE_MAX_CHARS))
      : null;
    const taskSnippet = deriveCardTitle(
      readNonEmptyString(effectiveInput?.task),
      DELEGATION_CARD_TITLE_MAX_CHARS,
    );
    const title = explicitTitle ?? threadTitle ?? taskSnippet ?? null;

    const initialStatus =
      readNonEmptyString(structured?.status)?.toLowerCase() ?? textOutput?.status ?? null;
    const verdict =
      readNonEmptyString(structured?.verdict)?.toLowerCase() ?? textOutput?.verdict ?? null;
    const resultSummary =
      truncateSingleLine(
        readNonEmptyString(structured?.resultSummary),
        DELEGATION_CARD_LAST_NOTE_MAX_CHARS,
      ) ??
      textOutput?.resultSummary ??
      null;

    // Require at least one anchor field so malformed/empty tool items fall back safely.
    if (!delegationId && !taskId && !botId && !title) {
      return null;
    }

    const callId = readNonEmptyString(rawItem.callId) ?? delegationId ?? taskId ?? "unknown-call";
    const toolStatus = normalizeToolStatus(rawItem.status);

    const rawCallPayload = {
      callId,
      name: effectiveToolName,
      wrapper: effectiveToolName !== candidateName ? candidateName : undefined,
      status: toolStatus,
      input: effectiveInput ?? rawInput ?? null,
      output: rawOutput ?? null,
      error: rawItem.error ?? null,
    };

    const candidate: DelegationCardTimelineData = fitRawCallJsonToTimelineBudget({
      callId,
      toolName: effectiveToolName,
      delegationId,
      taskId,
      botId,
      botName,
      threadId,
      threadTitle,
      intent,
      mode,
      title,
      toolStatus,
      initialStatus,
      verdict,
      resultSummary,
      isError,
      placement: "inline",
      rawCallJson: safeJsonStringify(rawCallPayload, DELEGATION_CARD_RAW_JSON_MAX_CHARS),
    });

    const parsed = DelegationCardTimelineDataSchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseLooseTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    return normalizeFooterCutoffAtMs(value.getTime());
  }
  if (typeof value === "number") {
    return normalizeFooterCutoffAtMs(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseLooseTimestampMs(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function extractToolCallTimestampMs(rawItem: ToolCallItemLike): number | null {
  const metaRec = asRecord(rawItem.metadata);
  const candidates = [
    rawItem.timestamp,
    rawItem.createdAt,
    rawItem.startedAt,
    metaRec?.timestamp,
    metaRec?.createdAt,
    metaRec?.startedAt,
  ];
  let resolved: number | null = null;
  candidates.forEach((candidate) => {
    if (resolved === null) {
      resolved = parseLooseTimestampMs(candidate);
    }
  });
  return resolved;
}

function inferToolStatusFromInitialStatus(
  initialStatus: string | null,
  explicitToolStatus: DelegationToolStatus | null | undefined,
): DelegationToolStatus {
  if (
    explicitToolStatus === "running" ||
    explicitToolStatus === "completed" ||
    explicitToolStatus === "failed" ||
    explicitToolStatus === "canceled"
  ) {
    return explicitToolStatus;
  }
  const normalized = initialStatus?.trim().toLowerCase();
  if (
    normalized === "completed" ||
    normalized === "done" ||
    normalized === "succeeded" ||
    normalized === "ok"
  ) {
    return "completed";
  }
  if (normalized === "failed" || normalized === "error" || normalized === "aborted") {
    return "failed";
  }
  if (normalized === "canceled" || normalized === "cancelled") {
    return "canceled";
  }
  return "running";
}

/**
 * Build a schema-validated, UTF-8 byte-bounded delegation footer card timeline item.
 * Always emits a deterministic `dcard_<delegationId>` ID (with safe fallback) and
 * preserves concise stopword-free titles and redacted `rawCallJson`.
 */
export function buildDelegationFooterCardItem(
  input: BuildDelegationFooterCardInput,
): DelegationCardPluginTimelineItem {
  const delegationId = readNonEmptyString(input.delegationId);
  const taskId = readNonEmptyString(input.taskId);
  const threadId = readNonEmptyString(input.threadId);
  const callId = readNonEmptyString(input.callId) ?? "";
  const toolName = readNonEmptyString(input.toolName) ?? "team_bot_delegate";
  const initialStatus =
    readNonEmptyString(input.initialStatus ?? input.status)?.toLowerCase() ?? null;
  const toolStatus = inferToolStatusFromInitialStatus(initialStatus, input.toolStatus);
  const isError = Boolean(input.isError) || toolStatus === "failed";
  const explicitTitleRaw = readNonEmptyString(input.title);
  const explicitTitle = explicitTitleRaw
    ? (deriveCardTitle(explicitTitleRaw, DELEGATION_CARD_TITLE_MAX_CHARS) ??
      truncateSingleLine(explicitTitleRaw, DELEGATION_CARD_TITLE_MAX_CHARS))
    : null;
  const threadTitle = truncateSingleLine(
    readNonEmptyString(input.threadTitle),
    DELEGATION_CARD_TITLE_MAX_CHARS,
  );
  const taskTitle =
    deriveCardTitle(readNonEmptyString(input.rawTask), DELEGATION_CARD_TITLE_MAX_CHARS) ??
    deriveCardTitle(readNonEmptyString(input.taskSummary), DELEGATION_CARD_TITLE_MAX_CHARS);
  const title = explicitTitle ?? taskTitle ?? threadTitle ?? null;
  const resultSummary = truncateSingleLine(
    readNonEmptyString(input.resultSummary),
    DELEGATION_CARD_LAST_NOTE_MAX_CHARS,
  );

  const rawCallSource =
    typeof input.rawCallJson === "string" && input.rawCallJson.trim().length > 0
      ? sliceWithoutSplitSurrogate(
          redactSecrets(input.rawCallJson.trim()),
          DELEGATION_CARD_RAW_JSON_MAX_CHARS,
        )
      : safeJsonStringify(
          input.rawCall ?? {
            callId,
            name: toolName,
            status: toolStatus,
            input: {
              botId: readNonEmptyString(input.botId),
              title,
              intent: readNonEmptyString(input.intent),
              mode: readNonEmptyString(input.mode),
              task: readNonEmptyString(input.rawTask) ?? readNonEmptyString(input.taskSummary),
            },
            output: {
              delegationId,
              taskId,
              status: initialStatus,
              verdict: readNonEmptyString(input.verdict)?.toLowerCase() ?? null,
              resultSummary,
            },
          },
          DELEGATION_CARD_RAW_JSON_MAX_CHARS,
        );

  const fitted = fitRawCallJsonToTimelineBudget(
    {
      callId,
      toolName,
      delegationId,
      taskId,
      botId: readNonEmptyString(input.botId),
      botName: readNonEmptyString(input.botName),
      threadId,
      threadTitle,
      intent: readNonEmptyString(input.intent),
      mode: readNonEmptyString(input.mode),
      title,
      toolStatus,
      initialStatus,
      verdict: readNonEmptyString(input.verdict)?.toLowerCase() ?? null,
      resultSummary,
      isError,
      placement: "footer",
      rawCallJson: rawCallSource,
    },
    DELEGATION_CARD_TIMELINE_MAX_BYTES,
  );

  const data = DelegationCardTimelineDataSchema.parse(fitted);
  const idSuffix = delegationId || taskId || callId || threadId || "unknown";
  return {
    type: "plugin",
    id: `dcard_${idSuffix}`,
    kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
    version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
    data,
  };
}

function hasStringInIdCollection(
  collection: ReadonlySet<string> | readonly string[] | null | undefined,
  candidate: string | null | undefined,
): boolean {
  const clean = readNonEmptyString(candidate);
  if (!clean || !collection) {
    return false;
  }
  if (typeof (collection as ReadonlySet<string>).has === "function") {
    return (collection as ReadonlySet<string>).has(clean);
  }
  if (Array.isArray(collection)) {
    return collection.some((entry) => typeof entry === "string" && entry.trim() === clean);
  }
  return false;
}

export function isDelegationSupersededByFooterState(params: {
  delegationId: string | null | undefined;
  callId: string | null | undefined;
  footerDelegationIds?: ReadonlySet<string> | readonly string[] | null;
  footerCallIds?: ReadonlySet<string> | readonly string[] | null;
}): boolean {
  if (hasStringInIdCollection(params.footerDelegationIds, params.delegationId)) {
    return true;
  }
  const cleanCallId = readNonEmptyString(params.callId);
  if (
    cleanCallId &&
    cleanCallId !== "unknown-call" &&
    hasStringInIdCollection(params.footerCallIds, cleanCallId)
  ) {
    return true;
  }
  return false;
}

export function transformDelegationToolCallItem(
  rawItem: ToolCallItemLike | null | undefined,
  options?: TransformDelegationToolCallOptions,
): { items: DelegationCardPluginTimelineItem[] } | undefined {
  const data = parseDelegationToolCall(rawItem);
  if (!data) {
    return undefined;
  }
  const explicitRawCallId = readNonEmptyString(rawItem?.callId);
  if (
    isDelegationSupersededByFooterState({
      delegationId: data.delegationId,
      callId: explicitRawCallId ?? data.callId,
      footerDelegationIds: options?.footerDelegationIds,
      footerCallIds: options?.footerCallIds,
    })
  ) {
    return { items: [] };
  }
  const cutoffMs = normalizeFooterCutoffAtMs(options?.footerCutoffAtMs);
  if (rawItem && cutoffMs !== null) {
    const itemTimestampMs = extractToolCallTimestampMs(rawItem);
    if (itemTimestampMs !== null && itemTimestampMs > cutoffMs) {
      return { items: [] };
    }
  }
  const cardAnchor = data.callId || data.delegationId || data.taskId || "unknown";
  return {
    items: [
      {
        type: "plugin",
        id: `delegation-card:${cardAnchor}`,
        kind: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_KIND,
        version: TEAM_COLLAB_DELEGATION_CARD_TIMELINE_VERSION,
        data: {
          ...data,
          placement: "inline",
        },
      },
    ],
  };
}

export function isDelegationCardTerminalStatus(status: DelegationCardStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (typeof iso !== "string" || !iso.trim()) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function formatDelegationElapsed(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  const totalSec = Math.floor(durationMs / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${String(remMins).padStart(2, "0")}m` : `${hours}h`;
}

export function computeDelegationRelativeTime(
  atMs: number | null | undefined,
  nowMs: number,
): DelegationRelativeTimeSpec | null {
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || !Number.isFinite(nowMs)) {
    return null;
  }
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000));
  if (diffSec < 15) {
    return { unit: "just_now" };
  }
  if (diffSec < 60) {
    return { unit: "seconds", value: diffSec };
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return { unit: "minutes", value: diffMin };
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return { unit: "hours", value: diffHours };
  }
  return { unit: "days", value: Math.floor(diffHours / 24) };
}

export function sanitizeSafeHttpUrl(raw: string | null | undefined): string | null {
  return sanitizeProgressPrUrl(raw);
}

function buildPrLabel(url: string, rawLabel: string | null | undefined): string {
  const numMatch = url.match(/\/pulls?\/(\d+)(?:[/?#]|$)/i);
  const trimmed = rawLabel?.trim();
  if (trimmed && trimmed.length <= 24) {
    return trimmed;
  }
  if (numMatch?.[1]) {
    return `PR #${numMatch[1]}`;
  }
  return "PR";
}

function isLikelyPrUrl(url: string): boolean {
  return /\/pulls?\/\d+(?:[/?#]|$)/i.test(url);
}

function extractCanonicalPrLink(
  detail: BotTaskDetail | null,
  fallbackText: string | null,
): DelegationCardPrLink | null {
  if (detail) {
    const deliverables = detail.task.deliverables ?? [];
    const prDeliverable = deliverables.find(
      (item) => item.kind === "pr" && sanitizeSafeHttpUrl(item.ref) !== null,
    );
    if (prDeliverable) {
      const safeUrl = sanitizeSafeHttpUrl(prDeliverable.ref);
      if (safeUrl) {
        return { url: safeUrl, label: buildPrLabel(safeUrl, prDeliverable.label) };
      }
    }

    const urlDeliverable = deliverables.find((item) => {
      if (item.kind !== "url") return false;
      const safeUrl = sanitizeSafeHttpUrl(item.ref);
      return safeUrl !== null && isLikelyPrUrl(safeUrl);
    });
    if (urlDeliverable) {
      const safeUrl = sanitizeSafeHttpUrl(urlDeliverable.ref);
      if (safeUrl) {
        return { url: safeUrl, label: buildPrLabel(safeUrl, urlDeliverable.label) };
      }
    }

    const completedItems = detail.completedItems ?? [];
    const completedPr = completedItems.find((item) => {
      const safeUrl = sanitizeSafeHttpUrl(item.ref);
      if (!safeUrl) return false;
      return item.kind === "pr" || isLikelyPrUrl(safeUrl);
    });
    if (completedPr) {
      const safeUrl = sanitizeSafeHttpUrl(completedPr.ref);
      if (safeUrl) {
        return { url: safeUrl, label: buildPrLabel(safeUrl, completedPr.label) };
      }
    }
  }

  if (fallbackText) {
    const matches = fallbackText.match(/https?:\/\/[^\s<>()"']+/gi) ?? [];
    const matchedPr = matches.find((raw) => {
      const cleaned = raw.replace(/[.,;:!?)]+$/, "");
      const safeUrl = sanitizeSafeHttpUrl(cleaned);
      return safeUrl !== null && isLikelyPrUrl(safeUrl);
    });
    if (matchedPr) {
      const safeUrl = sanitizeSafeHttpUrl(matchedPr.replace(/[.,;:!?)]+$/, ""));
      if (safeUrl) {
        return { url: safeUrl, label: buildPrLabel(safeUrl, null) };
      }
    }
  }

  return null;
}

function findMatchedDelegation(
  data: DelegationCardTimelineData,
  detail: BotTaskDetail | null,
): BotTaskDelegationRun | null {
  if (!detail) {
    return null;
  }
  const allRuns: BotTaskDelegationRun[] = [
    ...(detail.delegations ?? []),
    ...(detail.outboundDelegations ?? []),
  ];
  if (allRuns.length === 0) {
    return null;
  }
  if (data.delegationId) {
    const byId = allRuns.find((run) => run.delegationId === data.delegationId);
    if (byId) {
      return byId;
    }
  }
  const sorted = [...allRuns].sort(
    (a, b) => (parseIsoMs(b.updatedAt) ?? 0) - (parseIsoMs(a.updatedAt) ?? 0),
  );
  return sorted[0] ?? null;
}

function mapRawDelegationStatus(raw: string | null | undefined): DelegationCardStatus | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "completed" || normalized === "succeeded" || normalized === "ok") {
    return "completed";
  }
  if (normalized === "done") {
    return "completed";
  }
  if (normalized === "failed" || normalized === "error" || normalized === "aborted") {
    return "failed";
  }
  if (normalized === "canceled" || normalized === "cancelled") {
    return "cancelled";
  }
  if (normalized === "waiting_permission") {
    return "waiting_approval";
  }
  if (normalized === "needs_input" || normalized === "waiting") {
    return "waiting_input";
  }
  if (normalized === "running" || normalized === "initializing" || normalized === "in_progress") {
    return "running";
  }
  return null;
}

function mapTaskStatus(status: BotTaskStatus): DelegationCardStatus {
  if (status === "done") return "completed";
  if (status === "cancelled") return "cancelled";
  if (status === "blocked") return "failed";
  if (status === "waiting") return "waiting_input";
  return "running";
}

function resolvePendingPermissionCount(detail: BotTaskDetail | null): number {
  if (!detail) {
    return 0;
  }
  const fromProgress = detail.task.progress?.execution.pendingPermissions ?? 0;
  const linkTotal = (detail.task.executionSummary.links ?? []).reduce(
    (sum, link) => sum + (link.pendingPermissions ?? 0),
    0,
  );
  const directLinkTotal = (detail.task.links ?? []).reduce(
    (sum, link) => sum + (link.pendingPermissions ?? 0),
    0,
  );
  return Math.max(fromProgress, linkTotal, directLinkTotal);
}

function extractLastNote(
  data: DelegationCardTimelineData,
  detail: BotTaskDetail | null,
  matchedDelegation: BotTaskDelegationRun | null,
): string | null {
  const fromProgress = truncateSingleLine(
    detail?.task.progress?.self.lastNote?.text,
    DELEGATION_CARD_LAST_NOTE_MAX_CHARS,
  );
  if (fromProgress) {
    return fromProgress;
  }
  const events = detail?.events ?? [];
  const noteEvents = [...events]
    .filter((ev) => ev.eventKind === "progress_note" && ev.summary.trim().length > 0)
    .sort((a, b) => (parseIsoMs(b.createdAt) ?? 0) - (parseIsoMs(a.createdAt) ?? 0));
  if (noteEvents[0]) {
    const cleaned = truncateSingleLine(noteEvents[0].summary, DELEGATION_CARD_LAST_NOTE_MAX_CHARS);
    if (cleaned) {
      return cleaned;
    }
  }
  const fromRun = truncateSingleLine(
    matchedDelegation?.resultSummary,
    DELEGATION_CARD_LAST_NOTE_MAX_CHARS,
  );
  if (fromRun) {
    return fromRun;
  }
  return truncateSingleLine(data.resultSummary, DELEGATION_CARD_LAST_NOTE_MAX_CHARS);
}

function resolveLastActiveAtMs(
  detail: BotTaskDetail | null,
  matchedDelegation: BotTaskDelegationRun | null,
): number | null {
  const candidates: number[] = [];
  const push = (iso: string | null | undefined) => {
    const ms = parseIsoMs(iso);
    if (ms !== null) {
      candidates.push(ms);
    }
  };
  push(matchedDelegation?.updatedAt);
  push(matchedDelegation?.completedAt);
  push(detail?.task.progress?.self.lastNote?.at);
  push(detail?.task.updatedAt);
  push(detail?.task.completedAt);
  (detail?.events ?? []).forEach((ev) => push(ev.createdAt));
  (detail?.task.executionSummary.links ?? []).forEach((link) => {
    push(link.lastActivityAt);
    push(link.lastTerminalAt);
  });
  if (candidates.length === 0) {
    return null;
  }
  return Math.max(...candidates);
}

function findMatchedExecutionLink(
  delegationId: string | null,
  detail: BotTaskDetail | null,
): BotTaskExecutionLinkSummary | null {
  if (!detail) {
    return null;
  }
  const links = detail.task.executionSummary.links ?? [];
  if (links.length === 0) {
    return null;
  }
  if (delegationId) {
    const byTarget = links.find((link) => link.targetId === delegationId);
    if (byTarget) {
      return byTarget;
    }
  }
  const delegationLinks = links.filter(
    (link) => link.kind === "delegation" || link.kind === "dispatch",
  );
  if (delegationLinks.length === 0) {
    return null;
  }
  const sorted = [...delegationLinks].sort(
    (a, b) => (parseIsoMs(b.lastActivityAt) ?? 0) - (parseIsoMs(a.lastActivityAt) ?? 0),
  );
  return sorted[0] ?? null;
}

function resolveFreshnessMs(candidates: Array<string | null | undefined>): number | null {
  let latest: number | null = null;
  candidates.forEach((iso) => {
    const ms = parseIsoMs(iso);
    if (ms !== null && (latest === null || ms > latest)) {
      latest = ms;
    }
  });
  return latest;
}

function isOverrideFresher(
  override: BotDelegationRecord | null,
  liveFreshnessMs: number | null,
): boolean {
  if (!override) {
    return false;
  }
  if (liveFreshnessMs === null) {
    return true;
  }
  const overrideMs = resolveFreshnessMs([override.completedAt, override.updatedAt]);
  if (overrideMs === null) {
    return false;
  }
  return overrideMs > liveFreshnessMs;
}

export function isDelegationLiveDetailAtLeastAsFresh(
  detail: BotTaskDetail,
  override: BotDelegationRecord,
): boolean {
  const matchedLink = findMatchedExecutionLink(override.delegationId, detail);
  const allRuns: BotTaskDelegationRun[] = [
    ...(detail.delegations ?? []),
    ...(detail.outboundDelegations ?? []),
  ];
  const matchedRun = allRuns.find((run) => run.delegationId === override.delegationId) ?? null;
  const liveFreshnessMs = resolveFreshnessMs([
    matchedRun?.completedAt,
    matchedRun?.updatedAt,
    matchedLink?.lastTerminalAt,
    matchedLink?.lastActivityAt,
    detail.task.completedAt,
    detail.task.updatedAt,
  ]);
  return !isOverrideFresher(override, liveFreshnessMs);
}

interface ResolvedCallbackState {
  callbackDelivered: boolean;
  callbackAttempts: number;
  callbackRetryability: BotDelegationCallbackRetryability | null;
  callbackError: string | null;
  callbackNextRetryAtMs: number | null;
  callbackFailed: boolean;
}

function resolveCallbackState(
  matchedLink: BotTaskExecutionLinkSummary | null,
  matchedDelegation: BotTaskDelegationRun | null,
  delegationOverride: BotDelegationRecord | null,
  taskUpdatedAt: string | null,
): ResolvedCallbackState {
  const linkHasCallback = Boolean(
    matchedLink &&
    (matchedLink.callbackDelivered !== undefined ||
      matchedLink.callbackDeliveredAt !== undefined ||
      matchedLink.callbackAttempts !== undefined ||
      matchedLink.callbackLastError !== undefined ||
      matchedLink.callbackRetryability !== undefined ||
      matchedLink.callbackNextRetryAt !== undefined),
  );
  const liveSource = linkHasCallback ? matchedLink : matchedDelegation;
  const liveFreshnessMs = liveSource
    ? resolveFreshnessMs([
        linkHasCallback ? matchedLink?.lastTerminalAt : null,
        linkHasCallback ? matchedLink?.lastActivityAt : null,
        matchedDelegation?.completedAt,
        matchedDelegation?.updatedAt,
        taskUpdatedAt,
      ])
    : null;
  const useOverride = Boolean(
    delegationOverride && (!liveSource || isOverrideFresher(delegationOverride, liveFreshnessMs)),
  );
  const source: {
    callbackDelivered?: boolean;
    callbackDeliveredAt?: string | null;
    callbackAttempts?: number;
    callbackLastError?: string | null;
    callbackRetryability?: BotDelegationCallbackRetryability | null;
    callbackNextRetryAt?: string | null;
  } | null = useOverride ? delegationOverride : liveSource;

  if (!source) {
    return {
      callbackDelivered: false,
      callbackAttempts: 0,
      callbackRetryability: null,
      callbackError: null,
      callbackNextRetryAtMs: null,
      callbackFailed: false,
    };
  }

  const delivered = Boolean(source.callbackDelivered || source.callbackDeliveredAt);
  const attempts =
    typeof source.callbackAttempts === "number" && Number.isFinite(source.callbackAttempts)
      ? Math.max(0, Math.floor(source.callbackAttempts))
      : 0;
  const retryability =
    source.callbackRetryability === "permanent" || source.callbackRetryability === "retryable"
      ? source.callbackRetryability
      : null;
  const rawError = readNonEmptyString(source.callbackLastError);
  const callbackError = truncateSingleLine(rawError, DELEGATION_CARD_LAST_NOTE_MAX_CHARS);
  const callbackNextRetryAtMs = parseIsoMs(source.callbackNextRetryAt);

  const callbackFailed =
    !delivered &&
    (retryability === "permanent" ||
      attempts >= DELEGATION_CALLBACK_FAILURE_THRESHOLD ||
      Boolean(callbackError && callbackNextRetryAtMs === null && retryability !== "retryable"));

  return {
    callbackDelivered: delivered,
    callbackAttempts: attempts,
    callbackRetryability: retryability,
    callbackError,
    callbackNextRetryAtMs,
    callbackFailed,
  };
}

export interface BuildDelegationCardViewModelOptions {
  nowMs: number;
  fetchError?: boolean;
  taskMissing?: boolean;
  hasLivePendingPermission?: boolean;
  delegationOverride?: BotDelegationRecord | null;
}

export function buildDelegationCardViewModel(
  data: DelegationCardTimelineData,
  detail: BotTaskDetail | null,
  options: BuildDelegationCardViewModelOptions,
): DelegationCardViewModel {
  const matchedDelegation = findMatchedDelegation(data, detail);
  const override = options.delegationOverride ?? null;
  const effectiveDelegationId =
    override?.delegationId || matchedDelegation?.delegationId || data.delegationId || null;
  const matchedLink = findMatchedExecutionLink(effectiveDelegationId, detail);
  const pendingPermissionCount = Math.max(
    resolvePendingPermissionCount(detail),
    options.hasLivePendingPermission ? 1 : 0,
  );

  const liveRunFreshnessMs = detail
    ? resolveFreshnessMs([
        matchedDelegation?.completedAt,
        matchedDelegation?.updatedAt,
        matchedLink?.lastTerminalAt,
        matchedLink?.lastActivityAt,
        detail.task.completedAt,
        detail.task.updatedAt,
      ])
    : null;
  const overrideIsFresher = isOverrideFresher(override, liveRunFreshnessMs);
  const freshOverride = overrideIsFresher ? override : null;

  let status: DelegationCardStatus;
  const overrideStatus = mapRawDelegationStatus(freshOverride?.status);
  if (
    overrideStatus === "completed" ||
    overrideStatus === "failed" ||
    overrideStatus === "cancelled"
  ) {
    status = overrideStatus;
  } else if (detail) {
    const runStatus = overrideStatus ?? mapRawDelegationStatus(matchedDelegation?.status);
    const hasWaitingPermLink = (detail.task.executionSummary.links ?? []).some(
      (link) => link.runtimeStatus === "waiting_permission",
    );
    if (pendingPermissionCount > 0 || hasWaitingPermLink || runStatus === "waiting_approval") {
      status = "waiting_approval";
    } else if (
      runStatus === "completed" ||
      runStatus === "failed" ||
      runStatus === "cancelled" ||
      runStatus === "waiting_input"
    ) {
      status = runStatus;
    } else {
      status = mapTaskStatus(detail.task.status);
    }
  } else {
    const fromInitial = overrideStatus ?? mapRawDelegationStatus(data.initialStatus);
    if (pendingPermissionCount > 0) {
      status = "waiting_approval";
    } else if (fromInitial) {
      status = fromInitial;
    } else if (data.toolStatus === "failed" || data.isError) {
      status = "failed";
    } else if (data.toolStatus === "canceled") {
      status = "cancelled";
    } else if (options.fetchError || options.taskMissing || !data.taskId) {
      status = "unknown";
    } else {
      status = "running";
    }
  }

  const isTerminal = isDelegationCardTerminalStatus(status);
  let degradedReason: DelegationCardViewModel["degradedReason"] = null;
  if (!detail && !override && !isTerminal) {
    if (!data.taskId) {
      degradedReason = "missing_task_id";
    } else if (options.fetchError) {
      degradedReason = "fetch_error";
    } else if (options.taskMissing) {
      degradedReason = "task_not_found";
    }
  }
  const isDegraded = degradedReason !== null;

  const startedAtMs =
    parseIsoMs(freshOverride?.createdAt) ??
    parseIsoMs(matchedDelegation?.createdAt) ??
    parseIsoMs(detail?.task.startedAt) ??
    parseIsoMs(detail?.task.createdAt);
  const endedAtMs = isTerminal
    ? (parseIsoMs(freshOverride?.completedAt) ??
      parseIsoMs(matchedDelegation?.completedAt) ??
      parseIsoMs(detail?.task.completedAt) ??
      parseIsoMs(freshOverride?.updatedAt) ??
      parseIsoMs(matchedDelegation?.updatedAt) ??
      parseIsoMs(detail?.task.updatedAt))
    : null;
  const elapsedAnchorMs = endedAtMs ?? options.nowMs;
  const elapsedMs =
    startedAtMs !== null && Number.isFinite(elapsedAnchorMs)
      ? Math.max(0, elapsedAnchorMs - startedAtMs)
      : null;

  const baseLastActiveAtMs = resolveLastActiveAtMs(detail, matchedDelegation);
  const overrideLastActiveMs = parseIsoMs(override?.completedAt) ?? parseIsoMs(override?.updatedAt);
  const lastActiveAtMs =
    baseLastActiveAtMs !== null && overrideLastActiveMs !== null
      ? Math.max(baseLastActiveAtMs, overrideLastActiveMs)
      : (overrideLastActiveMs ?? baseLastActiveAtMs);
  const lastActiveSpec = computeDelegationRelativeTime(lastActiveAtMs, options.nowMs);

  const callbackState = resolveCallbackState(
    matchedLink,
    matchedDelegation,
    override,
    detail?.task.completedAt ?? detail?.task.updatedAt ?? null,
  );
  const stalledMs =
    !isTerminal && status === "running" && lastActiveAtMs !== null && Number.isFinite(options.nowMs)
      ? options.nowMs - lastActiveAtMs
      : null;
  const isStalled = stalledMs !== null && stalledMs >= DELEGATION_STALL_THRESHOLD_MS;
  const stalledMinutes = isStalled ? Math.max(5, Math.floor(stalledMs / 60_000)) : null;

  let healthState: DelegationCardHealthState;
  if (callbackState.callbackFailed) {
    healthState = "callback_failed";
  } else if (isTerminal) {
    healthState = "terminal";
  } else if (status === "waiting_approval" || status === "waiting_input") {
    healthState = "waiting";
  } else if (isStalled) {
    healthState = "stalled";
  } else {
    healthState = "normal";
  }

  const childTasks = detail?.childTasks ?? [];
  const childStepCount = childTasks.length;
  const childStepDoneCount = childTasks.filter(
    (child) => child.status === "done" || child.status === "cancelled",
  ).length;

  const lastNote =
    truncateSingleLine(freshOverride?.resultSummary, DELEGATION_CARD_LAST_NOTE_MAX_CHARS) ??
    extractLastNote(data, detail, matchedDelegation);
  const prFallbackText = [
    freshOverride?.resultSummary,
    matchedDelegation?.resultSummary,
    detail?.task.summary,
    data.resultSummary,
    lastNote,
  ]
    .filter((entry): entry is string => Boolean(entry))
    .join(" ");
  const prLink = extractCanonicalPrLink(detail, prFallbackText || null);

  const targetBotId = freshOverride?.botId || detail?.task.ownerBotId || data.botId || null;
  const botName =
    freshOverride?.botName || detail?.task.ownerBotName || data.botName || targetBotId || "";
  const rawDataTitle = readNonEmptyString(data.title);
  const rawDetailTitle = readNonEmptyString(detail?.task.title);
  const rawThreadTitle = readNonEmptyString(data.threadTitle);
  const cleanedDataTitle = rawDataTitle
    ? (deriveCardTitle(rawDataTitle, DELEGATION_CARD_TITLE_MAX_CHARS) ??
      truncateSingleLine(rawDataTitle, DELEGATION_CARD_TITLE_MAX_CHARS))
    : null;
  const cleanedDetailTitle = rawDetailTitle
    ? (deriveCardTitle(rawDetailTitle, DELEGATION_CARD_TITLE_MAX_CHARS) ??
      truncateSingleLine(rawDetailTitle, DELEGATION_CARD_TITLE_MAX_CHARS))
    : null;
  const cleanedThreadTitle = rawThreadTitle
    ? (deriveCardTitle(rawThreadTitle, DELEGATION_CARD_TITLE_MAX_CHARS) ??
      truncateSingleLine(rawThreadTitle, DELEGATION_CARD_TITLE_MAX_CHARS))
    : null;
  const title =
    (cleanedDataTitle && !isDelegationTitleStopword(cleanedDataTitle) ? cleanedDataTitle : null) ||
    (cleanedDetailTitle && !isDelegationTitleStopword(cleanedDetailTitle)
      ? cleanedDetailTitle
      : null) ||
    (cleanedThreadTitle && !isDelegationTitleStopword(cleanedThreadTitle)
      ? cleanedThreadTitle
      : null) ||
    cleanedDataTitle ||
    cleanedDetailTitle ||
    cleanedThreadTitle ||
    data.taskId ||
    "";
  const threadId =
    freshOverride?.botThreadId ||
    matchedDelegation?.botThreadId ||
    data.threadId ||
    detail?.task.linkedThreads?.[0]?.threadId ||
    detail?.task.sourceThreadId ||
    null;
  const targetAgentId =
    freshOverride?.botAgentId ||
    matchedDelegation?.botAgentId ||
    (detail?.task.executionSummary.links ?? []).find(
      (link) => link.kind === "agent" || link.kind === "delegation" || link.kind === "dispatch",
    )?.targetId ||
    null;
  const targetWorkspaceId =
    freshOverride?.callerWorkspaceId ||
    matchedDelegation?.callerWorkspaceId ||
    (detail?.task.links ?? []).find((link) => Boolean(link.workspaceId))?.workspaceId ||
    null;

  return {
    status,
    healthState,
    stalledMinutes,
    callbackDelivered: callbackState.callbackDelivered,
    callbackAttempts: callbackState.callbackAttempts,
    callbackRetryability: callbackState.callbackRetryability,
    callbackError: callbackState.callbackError,
    callbackNextRetryAtMs: callbackState.callbackNextRetryAtMs,
    isTerminal,
    isDegraded,
    degradedReason,
    botId: targetBotId,
    botName,
    title,
    delegationId: effectiveDelegationId,
    taskId: freshOverride?.taskId || detail?.task.taskId || data.taskId || null,
    threadId,
    threadTitle: data.threadTitle || detail?.task.sourceThread?.title || null,
    targetAgentId,
    targetWorkspaceId,
    intent: freshOverride?.intent || matchedDelegation?.intent || data.intent || null,
    mode: freshOverride?.mode || matchedDelegation?.mode || data.mode || null,
    verdict: freshOverride?.verdict || matchedDelegation?.verdict || data.verdict || null,
    startedAtMs,
    endedAtMs,
    elapsedMs,
    elapsedText: formatDelegationElapsed(elapsedMs),
    lastActiveAtMs,
    lastActiveSpec,
    childStepCount,
    childStepDoneCount,
    lastNote,
    prLink,
    hasTargetThread: Boolean(targetBotId && threadId),
    hasTaskDetail: Boolean(targetBotId && (override?.taskId || detail?.task.taskId || data.taskId)),
  };
}
