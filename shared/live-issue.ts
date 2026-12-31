import type { LiveIssue, TodoProgress } from "./contracts.js";

const NORMAL_STUCK_THRESHOLD_MS = 10 * 60_000;
const EXTENDED_STUCK_THRESHOLD_MS = 45 * 60_000;
const LOOP_WINDOW_MS = 5 * 60_000;

const CONTRACT_ERROR_RE =
  /\b(?:not\s+found|no\s+match|multiple\s+matches|not\s+unique|old_string|oldstring|target\s+string|invalid\s+param|invalid\s+argument|schema\s+validation|missing\s+required|does\s+not\s+exist|ambiguous\s+match|mismatch)\b|未找到|匹配多处|参数错误|不存在/i;

const LONG_WAIT_POLLING_PATTERNS: readonly RegExp[] = [
  /\bsleep\s+\d+/i,
  /\bwatch\s+/i,
  /\btail\s+[^|;]*-[a-zA-Z]*[fF]/,
  /\b(?:gh|gt|tea)\b[^|;]*\b(?:run|pr|pull|workflow|actions?)\s+watch\b/i,
  /\b(?:gh|gt)\b[^|;]*\bpr\s+checks\b[^|;]*--watch\b/i,
  /\bgt\b[^|;]*\bworkflow\s+run\b[^|;]*--follow\b/i,
  /\bkubectl\s+(?:logs\s+[^|;]*-f|wait\b|get\s+[^|;]*-w\b)/i,
  /\bdocker\s+(?:logs\s+[^|;]*-f|compose\s+logs\s+[^|;]*-f)/i,
  /\b(?:vitest|jest|tsc|webpack|vite|nodemon)\b[^|;]*(?:--watch\b|-w\b)/i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|watch|serve)\b/i,
  /\bwhile\s+true\b/i,
];

const ASYNC_SUBAGENT_TOOL_NAMES = new Set([
  "invoke_subagent",
  "run_workflow",
  "create_agent",
  "mcp__paseo__create_agent",
  "mcp_paseo_create_agent",
]);

const SCHEDULE_OR_WAIT_TOOL_NAMES = new Set([
  "schedule",
  "create_schedule",
  "sleep",
  "wait",
  "browser_wait",
  "timer",
]);

const READ_TOOL_NAMES = new Set(["read", "read_file", "view_file", "view", "get_file"]);

const READ_PATH_FIELDS = ["filePath", "file_path", "Path", "path", "AbsolutePath"] as const;

const READ_PAGINATION_FIELDS = [
  "StartLine",
  "EndLine",
  "startLine",
  "endLine",
  "start_line",
  "end_line",
  "offset",
  "limit",
  "ByteOffset",
  "byteOffset",
] as const;

function isReadToolCall(name: string, detailType: string): boolean {
  if (detailType === "read") return true;
  if (READ_TOOL_NAMES.has(name)) return true;
  const segments = name.split(/[.:/]|__/);
  const last = segments[segments.length - 1] ?? name;
  return READ_TOOL_NAMES.has(last);
}

function formatPaginationValue(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  return null;
}

function extractReadPaginationKey(
  detail: Record<string, unknown>,
  inputObj: Record<string, unknown> | null,
): string {
  const parts: string[] = [];
  for (const field of READ_PAGINATION_FIELDS) {
    const val = formatPaginationValue(detail[field]) ?? formatPaginationValue(inputObj?.[field]);
    if (val !== null) {
      parts.push(`${field}=${val}`);
    }
  }
  return parts.join("&");
}

function hasRepeatedNonEmptyTarget(calls: readonly ParsedToolCall[]): boolean {
  const seen = new Set<string>();
  for (const call of calls) {
    if (!call.target) continue;
    if (seen.has(call.target)) {
      return true;
    }
    seen.add(call.target);
  }
  return false;
}

function hasAllFailedCommands(calls: readonly ParsedToolCall[]): boolean {
  return calls.length > 0 && calls.every((c) => Boolean(c.command) && c.status === "failed");
}

function isScheduleOrWaitToolName(name: string | null | undefined): boolean {
  if (!name) return false;
  const lower = name.trim().toLowerCase();
  if (SCHEDULE_OR_WAIT_TOOL_NAMES.has(lower)) return true;
  const segments = lower.split(/[.:/]|__/);
  const last = segments[segments.length - 1] ?? lower;
  return SCHEDULE_OR_WAIT_TOOL_NAMES.has(last);
}

function isAsyncSubagentTool(call: ParsedToolCall | null | undefined): boolean {
  if (!call) {
    return false;
  }
  return call.detailType === "sub_agent" || ASYNC_SUBAGENT_TOOL_NAMES.has(call.name);
}

export function isLongWaitOrPollingCommand(command: string | null | undefined): boolean {
  if (!command || !command.trim()) {
    return false;
  }
  return LONG_WAIT_POLLING_PATTERNS.some((re) => re.test(command));
}

interface ParsedToolCall {
  name: string;
  status: string;
  detailType: string;
  target: string;
  command: string | null;
  errorText: string;
  timestampMs: number | null;
}

function unwrapEntry(raw: unknown): {
  item: Record<string, unknown>;
  timestampMs: number | null;
} | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const item =
    obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : obj;
  let rawTs: string | null = null;
  if (typeof obj.timestamp === "string") {
    rawTs = obj.timestamp;
  } else if (typeof item.timestamp === "string") {
    rawTs = item.timestamp;
  }
  const parsedTs = rawTs ? Date.parse(rawTs) : Number.NaN;
  return {
    item,
    timestampMs: Number.isNaN(parsedTs) ? null : parsedTs,
  };
}

function stringifyError(err: unknown): string {
  if (typeof err === "string") {
    return err;
  }
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string") {
      return rec.message;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return "";
    }
  }
  return "";
}

function extractToolCall(raw: unknown): ParsedToolCall | null {
  const unwrapped = unwrapEntry(raw);
  if (!unwrapped || unwrapped.item.type !== "tool_call") {
    return null;
  }
  const item = unwrapped.item;
  const name =
    typeof item.name === "string" && item.name.trim() ? item.name.trim().toLowerCase() : "unknown";
  const status = typeof item.status === "string" ? item.status : "unknown";
  const detail =
    item.detail && typeof item.detail === "object"
      ? (item.detail as Record<string, unknown>)
      : null;
  const detailType = typeof detail?.type === "string" ? detail.type : "";
  const command = typeof detail?.command === "string" ? detail.command.trim() : null;
  const detailInput =
    detail?.input && typeof detail.input === "object" && !Array.isArray(detail.input)
      ? (detail.input as Record<string, unknown>)
      : null;

  let target = "";
  if (command) {
    target = command.replace(/\s+/g, " ");
  } else if (typeof detail?.filePath === "string") {
    target = detail.filePath.trim();
    if (detail && isReadToolCall(name, detailType)) {
      const rangeKey = extractReadPaginationKey(detail, detailInput);
      if (rangeKey) {
        target = `${target}#${rangeKey}`;
      }
    }
  } else if (typeof detail?.query === "string") {
    target = detail.query.trim();
  } else if (typeof detail?.url === "string") {
    target = detail.url.trim();
  } else if (detail && "input" in detail) {
    if (detailInput && isReadToolCall(name, detailType)) {
      let inputPath = "";
      for (const field of READ_PATH_FIELDS) {
        const rawPath = detailInput[field];
        if (typeof rawPath === "string" && rawPath.trim()) {
          inputPath = rawPath.trim();
          break;
        }
      }
      if (inputPath) {
        const rangeKey = extractReadPaginationKey(detail, detailInput);
        target = rangeKey ? `${inputPath}#${rangeKey}` : inputPath;
      }
    }
    if (!target) {
      try {
        target = JSON.stringify(detail.input).slice(0, 160);
      } catch {
        target = "";
      }
    }
  }

  return {
    name,
    status,
    detailType,
    target,
    command,
    errorText: stringifyError(item.error),
    timestampMs: unwrapped.timestampMs,
  };
}

function simpleStableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isWithinLoopWindow(calls: readonly ParsedToolCall[]): boolean {
  const first = calls[0]?.timestampMs;
  const last = calls[calls.length - 1]?.timestampMs;
  if (first !== null && first !== undefined && last !== null && last !== undefined) {
    return last - first <= LOOP_WINDOW_MS;
  }
  return true;
}

export interface DetectLiveIssueInput {
  entries: readonly unknown[];
  nowMs?: number;
  turnStartedAtMs?: number | null;
  lastActivityAtMs?: number | null;
  activeChildCount?: number;
  hasPendingPermission?: boolean;
}

export function detectLiveIssue(input: DetectLiveIssueInput): LiveIssue | null {
  const nowMs = input.nowMs ?? Date.now();
  const detectedAt = new Date(nowMs).toISOString();

  // Extract tool calls from tail entries (keep only current turn after last user_message)
  let tailStart = 0;
  for (let i = input.entries.length - 1; i >= 0; i -= 1) {
    const unwrapped = unwrapEntry(input.entries[i]);
    if (unwrapped?.item.type === "user_message") {
      tailStart = i + 1;
      break;
    }
  }
  const currentEntries = input.entries.slice(tailStart);

  const toolCalls: ParsedToolCall[] = [];
  let latestEntryTsMs: number | null = null;

  for (const entry of currentEntries) {
    const unwrapped = unwrapEntry(entry);
    if (unwrapped?.timestampMs !== null && unwrapped?.timestampMs !== undefined) {
      if (latestEntryTsMs === null || unwrapped.timestampMs > latestEntryTsMs) {
        latestEntryTsMs = unwrapped.timestampMs;
      }
    }
    const call = extractToolCall(entry);
    if (call) {
      toolCalls.push(call);
    }
  }

  // 1. Consecutive parameter/contract failures on the same tool (>= 3)
  if (toolCalls.length >= 3) {
    const last = toolCalls[toolCalls.length - 1];
    if (last.status === "failed" && CONTRACT_ERROR_RE.test(last.errorText)) {
      let streak = 1;
      for (let i = toolCalls.length - 2; i >= 0; i -= 1) {
        const prev = toolCalls[i];
        if (
          prev.name === last.name &&
          prev.status === "failed" &&
          CONTRACT_ERROR_RE.test(prev.errorText)
        ) {
          streak += 1;
        } else {
          break;
        }
      }
      const windowCalls = toolCalls.slice(toolCalls.length - streak);
      if (streak >= 3 && isWithinLoopWindow(windowCalls)) {
        return {
          kind: "looping",
          key: `loop:contract:${last.name}`,
          toolName: last.name,
          repeatCount: streak,
          silentMs: null,
          summary: `${last.name} failed ${streak}x with parameter/match error`,
          detectedAt,
        };
      }
    }
  }

  // 2. Identical repeated calls (same tool + canonical target >= 4)
  if (toolCalls.length >= 4) {
    const last = toolCalls[toolCalls.length - 1];
    if (last.target.length > 0) {
      let streak = 1;
      for (let i = toolCalls.length - 2; i >= 0; i -= 1) {
        const prev = toolCalls[i];
        if (prev.name === last.name && prev.target === last.target) {
          streak += 1;
        } else {
          break;
        }
      }
      const windowCalls = toolCalls.slice(toolCalls.length - streak);
      if (streak >= 4 && isWithinLoopWindow(windowCalls)) {
        return {
          kind: "looping",
          key: `loop:repeat:${last.name}:${simpleStableHash(last.target)}`,
          toolName: last.name,
          repeatCount: streak,
          silentMs: null,
          summary: `${last.name} repeated identical call ${streak}x`,
          detectedAt,
        };
      }
    }
  }

  // 3. Ping-pong A-B-A-B-A-B alternation (>= 6 calls, 3 full pairs)
  if (toolCalls.length >= 6) {
    const tail6 = toolCalls.slice(-6);
    const a = tail6[0].name;
    const b = tail6[1].name;
    const isPingPong =
      a !== b &&
      tail6[2].name === a &&
      tail6[3].name === b &&
      tail6[4].name === a &&
      tail6[5].name === b;
    if (isPingPong && isWithinLoopWindow(tail6)) {
      const hasScheduleOrWaitTool = isScheduleOrWaitToolName(a) || isScheduleOrWaitToolName(b);
      const aCommands = tail6.filter((c) => c.name === a && c.command);
      const bCommands = tail6.filter((c) => c.name === b && c.command);
      const hasOnlyPollingCommands =
        (aCommands.length === 3 &&
          aCommands.every((c) => c.status !== "failed" && isLongWaitOrPollingCommand(c.command))) ||
        (bCommands.length === 3 &&
          bCommands.every((c) => c.status !== "failed" && isLongWaitOrPollingCommand(c.command)));
      const aCalls = [tail6[0], tail6[2], tail6[4]];
      const bCalls = [tail6[1], tail6[3], tail6[5]];
      const isRepeatedOrFailing =
        (hasRepeatedNonEmptyTarget(aCalls) && hasRepeatedNonEmptyTarget(bCalls)) ||
        hasAllFailedCommands(aCalls) ||
        hasAllFailedCommands(bCalls);
      if (!hasScheduleOrWaitTool && !hasOnlyPollingCommands && isRepeatedOrFailing) {
        const pairKey = a < b ? `${a}+${b}` : `${b}+${a}`;
        return {
          kind: "looping",
          key: `loop:pingpong:${pairKey}`,
          toolName: `${a}/${b}`,
          repeatCount: 6,
          silentMs: null,
          summary: `Ping-pong between ${a} and ${b} (6 calls)`,
          detectedAt,
        };
      }
    }
  }

  // 4. Stuck silence detection (exempt pending permission & active subagents)
  if (input.hasPendingPermission) {
    return null;
  }

  let runningTool: ParsedToolCall | null = null;
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    if (toolCalls[i].status === "running") {
      runningTool = toolCalls[i];
      break;
    }
  }
  const lastTool = toolCalls.length > 0 ? toolCalls[toolCalls.length - 1] : null;
  const isWaitingSubagent =
    (input.activeChildCount ?? 0) > 0 ||
    isAsyncSubagentTool(runningTool) ||
    (!runningTool &&
      lastTool !== null &&
      lastTool.status !== "failed" &&
      isAsyncSubagentTool(lastTool));
  const isPollingCommand = Boolean(
    runningTool?.command && isLongWaitOrPollingCommand(runningTool.command),
  );

  const referenceActivityMs =
    latestEntryTsMs ?? input.lastActivityAtMs ?? input.turnStartedAtMs ?? null;
  if (referenceActivityMs === null) {
    return null;
  }
  const silentMs = Math.max(0, nowMs - referenceActivityMs);

  if (isWaitingSubagent || isPollingCommand) {
    if (silentMs >= EXTENDED_STUCK_THRESHOLD_MS) {
      const mins = Math.round(silentMs / 60_000);
      return {
        kind: "stuck",
        key: "stuck:45m",
        toolName: runningTool?.name ?? null,
        repeatCount: null,
        silentMs,
        summary: `No progress for ${mins}m`,
        detectedAt,
      };
    }
    return null;
  }

  if (silentMs >= NORMAL_STUCK_THRESHOLD_MS) {
    const mins = Math.round(silentMs / 60_000);
    return {
      kind: "stuck",
      key: "stuck:10m",
      toolName: runningTool?.name ?? null,
      repeatCount: null,
      silentMs,
      summary: `No progress for ${mins}m`,
      detectedAt,
    };
  }

  return null;
}

export function extractTodoProgress(entries: readonly unknown[]): TodoProgress | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const unwrapped = unwrapEntry(entries[i]);
    if (!unwrapped || unwrapped.item.type !== "todo") {
      continue;
    }
    const rawItems = unwrapped.item.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      continue;
    }
    let total = 0;
    let completed = 0;
    let inProgress = 0;
    let activeText: string | null = null;

    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const obj = rawItem as Record<string, unknown>;
      total += 1;
      const status = typeof obj.status === "string" ? obj.status : null;
      const isDone = obj.completed === true || status === "completed";
      if (isDone) {
        completed += 1;
      } else if (status === "in_progress") {
        inProgress += 1;
        if (!activeText) {
          const activeForm =
            typeof obj.activeForm === "string" && obj.activeForm.trim()
              ? obj.activeForm.trim()
              : null;
          const text = typeof obj.text === "string" && obj.text.trim() ? obj.text.trim() : null;
          activeText = activeForm ?? text;
        }
      }
    }

    if (total === 0) {
      return null;
    }
    return { total, completed, inProgress, activeText };
  }
  return null;
}
