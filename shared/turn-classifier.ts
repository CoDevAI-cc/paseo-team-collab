import type { ChangedFilesSummary, TurnNudgeKind, TurnStopKind } from "./contracts.js";
import {
  extractRemoteRepoIdentity,
  isPlaceholderPrUrl,
  matchesWorkspaceGitRemote,
  parseCanonicalPrUrl,
  type CanonicalPrUrl,
} from "./forge-links.js";
export { escapeCsvCell } from "./csv.js";

export function buildStopIssueKey(
  turnId: string | null | undefined,
  fallbackTimestamp: string | null | undefined,
  stopKind: TurnStopKind | string,
): string {
  const anchor = turnId?.trim() || fallbackTimestamp?.trim() || "last";
  return `stop:${anchor}:${stopKind}`;
}

export function parseIsoTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : ms;
}

export function compareIsoTimestamps(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const msA = parseIsoTimestampMs(a);
  const msB = parseIsoTimestampMs(b);
  if (msA !== null && msB !== null) {
    return msA - msB;
  }
  if (msA !== null) {
    return 1;
  }
  if (msB !== null) {
    return -1;
  }
  return (a ?? "").localeCompare(b ?? "");
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const SK_KEY_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const GITLAB_TOKEN_RE = /\bglpat-[A-Za-z0-9_-]{16,}\b/g;
const URL_EMBEDDED_CREDS_RE = /\b(https?:\/\/)([^/\s@:]+):([^/\s@]+)@([^\s]+)/gi;
const INLINE_PASSWORD_RE =
  /((?:临时初始密码|初始密码|临时密码|默认密码|新密码|登录密码|密码|initial\s+password|temp(?:orary)?\s+password|default\s+password|new\s+password|password|passwd)(?:\*{1,2}|["'`])?\s*[:：=](?:\*{1,2}(?=\s|["'`]))?\s*(["'`]?))([A-Za-z0-9!@#$%^&*_+=?.:~/-]{6,})(\2)/gi;
const NON_SECRET_PASSWORD_WORDS = new Set([
  "[redacted]",
  "empty",
  "none",
  "null",
  "true",
  "false",
  "required",
  "optional",
  "default",
  "enabled",
  "disabled",
  "unchanged",
  "changed",
  "missing",
  "invalid",
  "placeholder",
  "configured",
  "unset",
]);

export function redactSecrets(raw: string): string {
  if (!raw) {
    return raw;
  }
  return raw
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]")
    .replace(SK_KEY_RE, "[REDACTED_KEY]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(GITLAB_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(URL_EMBEDDED_CREDS_RE, "$1[REDACTED]@$4")
    .replace(
      INLINE_PASSWORD_RE,
      (full, prefix: string, _openQuote: string, token: string, closeQuote: string) => {
        const normalized = token.replace(/[.:?!]+$/, "").toLowerCase();
        if (NON_SECRET_PASSWORD_WORDS.has(normalized)) {
          return full;
        }
        return `${prefix}[REDACTED]${closeQuote}`;
      },
    );
}

export const TURN_PREVIEW_LIMIT = 240;

export function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) {
    return text;
  }
  return chars.slice(0, maxCodePoints).join("");
}

export function stripMarkdownToPlainText(raw: string): string {
  return raw
    .replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, " $1 ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeTextPreview(
  rawText: string | null | undefined,
  maxCodePoints: number,
  options?: { stripMarkdown?: boolean },
): string | null {
  if (typeof rawText !== "string") {
    return null;
  }
  const redacted = redactSecrets(rawText);
  const cleaned = options?.stripMarkdown
    ? stripMarkdownToPlainText(redacted)
    : redacted.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return null;
  }
  return truncateCodePoints(cleaned, maxCodePoints);
}

const ISO_TIMESTAMP_RE =
  /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/;
const RELATIVE_HOURS_AND_MINS_RE =
  /(?:in|after|resets?\s+in|try\s+again\s+in|retry\s+in)?\s*(\d+)\s*(?:h|hr|hrs|hour|hours)\s*(?:and\s*)?(?:(\d+)\s*(?:m|min|mins|minute|minutes))?/i;
const RELATIVE_MINS_ONLY_RE =
  /(?:in|after|resets?\s+in|try\s+again\s+in|retry\s+in)?\s*(\d+)\s*(?:m|min|mins|minute|minutes)\b/i;
const RELATIVE_ZH_HOURS_RE = /(\d+)\s*小时(?:\s*(\d+)\s*分钟)?\s*后/;
const RELATIVE_ZH_MINS_RE = /(\d+)\s*分钟\s*后/;
const CLOCK_RESET_RE =
  /(?:resets?|reset\s+at|available\s+at|retry\s+at|until)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*(UTC|GMT))?\b/i;

export function parseQuotaResetAt(
  text: string | null | undefined,
  referenceNow: Date | number = Date.now(),
): string | null {
  if (!text) {
    return null;
  }
  const nowMs = referenceNow instanceof Date ? referenceNow.getTime() : referenceNow;

  const isoMatch = text.match(ISO_TIMESTAMP_RE);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  const zhHours = text.match(RELATIVE_ZH_HOURS_RE);
  if (zhHours) {
    const hours = Number(zhHours[1]) || 0;
    const mins = Number(zhHours[2]) || 0;
    if (hours > 0 || mins > 0) {
      return new Date(nowMs + (hours * 60 + mins) * 60_000).toISOString();
    }
  }

  const zhMins = text.match(RELATIVE_ZH_MINS_RE);
  if (zhMins) {
    const mins = Number(zhMins[1]) || 0;
    if (mins > 0) {
      return new Date(nowMs + mins * 60_000).toISOString();
    }
  }

  const relHmMatch = text.match(RELATIVE_HOURS_AND_MINS_RE);
  if (relHmMatch) {
    const hours = Number(relHmMatch[1]) || 0;
    const mins = Number(relHmMatch[2]) || 0;
    if (hours > 0 || mins > 0) {
      return new Date(nowMs + (hours * 60 + mins) * 60_000).toISOString();
    }
  }

  const relMinMatch = text.match(RELATIVE_MINS_ONLY_RE);
  if (relMinMatch) {
    const mins = Number(relMinMatch[1]) || 0;
    if (mins > 0) {
      return new Date(nowMs + mins * 60_000).toISOString();
    }
  }

  const clockMatch = text.match(CLOCK_RESET_RE);
  if (clockMatch) {
    let hour = Number(clockMatch[1]);
    const minute = Number(clockMatch[2]) || 0;
    const meridiem = clockMatch[3]?.toLowerCase();
    const isUtc = Boolean(clockMatch[4]);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      if (meridiem === "pm" && hour < 12) {
        hour += 12;
      } else if (meridiem === "am" && hour === 12) {
        hour = 0;
      }
      const target = new Date(nowMs);
      if (isUtc) {
        target.setUTCHours(hour, minute, 0, 0);
        if (target.getTime() <= nowMs) {
          target.setUTCDate(target.getUTCDate() + 1);
        }
      } else {
        target.setHours(hour, minute, 0, 0);
        if (target.getTime() <= nowMs) {
          target.setDate(target.getDate() + 1);
        }
      }
      return target.toISOString();
    }
  }

  return null;
}

const SIGN_OFF_PATTERNS: readonly RegExp[] = [
  /(?:^|[，,\s])如有(?:其他|任何|更多|什么)?(?:问题|疑问|需要|需求).*?(?:请)?(?:随时)?(?:告诉我|联系我|提问|说)[！!。.?？]*$/i,
  /(?:^|[，,\s])如果(?:你|您)?还(?:需要|有)(?:任何|其他|什么)?(?:帮助|问题|调整|修改).*?(?:请)?(?:随时)?(?:告诉我|提问|说)[！!。.?？]*$/i,
  /(?:^|[，,\s])还有什么(?:我可以帮|需要我帮|其他问题)[的吗？?!！。]*$/i,
  /(?:^|[,\s])let\s+me\s+know\s+if\s+(?:you\s+)?(?:need|have|want)\s+(?:anything\s+else|any\s+(?:other\s+)?questions?|further\s+help|more\s+changes?)[.!?\s]*$/i,
  /(?:^|[,\s])feel\s+free\s+to\s+(?:ask|reach\s+out|let\s+me\s+know)(?:\s+if\s+[^.!?\n]*)?[.!?\s]*$/i,
  /(?:^|[,\s])hope\s+this\s+helps[!.\s]*$/i,
  /(?:^|[,\s])happy\s+to\s+help(?:\s+if\s+[^.!?\n]*)?[.!?\s]*$/i,
  /(?:^|[,\s])don'?t\s+hesitate\s+to\s+ask[^.!?\n]*[.!?\s]*$/i,
];

function stripPoliteSignOff(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return "";
  }
  const paragraphs = trimmed
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  while (paragraphs.length > 0) {
    const last = paragraphs[paragraphs.length - 1];
    const sentences = splitSentences(last);
    while (sentences.length > 0) {
      const current = sentences[sentences.length - 1];
      let strippedSentence = current;
      for (const re of SIGN_OFF_PATTERNS) {
        strippedSentence = strippedSentence.replace(re, "").trim();
      }
      if (!strippedSentence) {
        sentences.pop();
      } else {
        sentences[sentences.length - 1] = strippedSentence;
        break;
      }
    }
    if (sentences.length === 0) {
      paragraphs.pop();
    } else {
      paragraphs[paragraphs.length - 1] = sentences.join(" ");
      break;
    }
  }
  return paragraphs.join("\n\n").trim();
}

function splitSentences(paragraph: string): string[] {
  const parts = paragraph
    .split(/(?<=[。！？!?])\s*|(?<=\.)\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [paragraph.trim()];
}

function extractTailSentences(text: string, maxCount = 3): string[] {
  const stripped = stripPoliteSignOff(text);
  if (!stripped) {
    return [];
  }
  const paragraphs = stripped
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const lastParagraph = paragraphs[paragraphs.length - 1] ?? "";
  const sentences = splitSentences(lastParagraph);
  return sentences.slice(-maxCount);
}

const KEEP_GOING_PATTERNS: readonly RegExp[] = [
  /(?:would\s+you\s+like|want)\s+me\s+to\s+(?:continue|keep\s+going|move\s+on|proceed\s+to\s+(?:the\s+)?next|handle\s+the\s+rest)/i,
  /(?:shall|should)\s+i\s+(?:continue|keep\s+going|move\s+on\s+to|proceed\s+to\s+(?:step|phase|part|the\s+next))/i,
  /(?:继续|接着)(?:处理|执行|推进|做)(?:下一步|下一阶段|剩余|其余|后面的).*?[吗？?]?$/,
  /是否(?:继续|接着)(?:下一步|下一阶段|剩余|执行)/,
  /已完成第.+?[步阶段].*?(?:继续|下一步).*?[吗？?]/,
];

const GO_AHEAD_PATTERNS: readonly RegExp[] = [
  /(?:shall|should)\s+i\s+(?:proceed|go\s+ahead|apply|implement|make\s+these\s+changes|start\s+(?:editing|implementing|modifying))/i,
  /(?:would\s+you\s+like|want)\s+me\s+to\s+(?:proceed|go\s+ahead|apply|implement|make\s+these\s+changes|start)/i,
  /(?:ready\s+for\s+me\s+to|can\s+i\s+go\s+ahead|go\s+ahead\s+and)\b/i,
  /(?:要|需要)我现在(?:开始)?(?:修改|执行|实施|应用|提交|重构).*?[吗？?]/,
  /是否(?:现在)?(?:开始|继续)(?:修改|执行|实施|应用|处理).*?[吗？?]?/,
  /请确认是否(?:继续|开始|应用|执行)/,
];

const EXPLICIT_QUESTION_PATTERNS: readonly RegExp[] = [
  /[?？]\s*$/,
  /(?:请问|请确认|请提供|请告诉|请选择|你倾向|您倾向|您希望|你希望)/,
  /\b(?:which\s+(?:one|option|approach|strategy)|please\s+(?:confirm|clarify|provide|let\s+me\s+know\s+which))\b/i,
];

export interface ReplyNudgeMatch {
  kind: TurnNudgeKind;
  quote: string;
}

export function detectReplyNudge(text: string | null | undefined): ReplyNudgeMatch | null {
  if (!text || !text.trim()) {
    return null;
  }
  const tailSentences = extractTailSentences(text, 3);
  for (let i = tailSentences.length - 1; i >= 0; i -= 1) {
    const sentence = tailSentences[i];
    if (SIGN_OFF_PATTERNS.some((re) => re.test(sentence))) {
      continue;
    }
    if (KEEP_GOING_PATTERNS.some((re) => re.test(sentence))) {
      const quote = sanitizeTextPreview(sentence, 120, { stripMarkdown: true }) ?? "";
      return { kind: "keep-going", quote };
    }
    if (GO_AHEAD_PATTERNS.some((re) => re.test(sentence))) {
      const quote = sanitizeTextPreview(sentence, 120, { stripMarkdown: true }) ?? "";
      return { kind: "go-ahead", quote };
    }
  }
  return null;
}

export function replyAsksUser(text: string | null | undefined): boolean {
  if (!text || !text.trim()) {
    return false;
  }
  if (detectReplyNudge(text)) {
    return true;
  }
  const tailSentences = extractTailSentences(text, 2);
  for (let i = tailSentences.length - 1; i >= 0; i -= 1) {
    const sentence = tailSentences[i];
    if (SIGN_OFF_PATTERNS.some((re) => re.test(sentence))) {
      continue;
    }
    if (EXPLICIT_QUESTION_PATTERNS.some((re) => re.test(sentence))) {
      return true;
    }
  }
  return false;
}

const QUOTA_ERROR_RE =
  /\b(?:rate[\s_-]*limit(?:ed)?|usage[\s_-]*limit|quota[\s_-]*exceeded|too\s+many\s+requests|hit\s+your\s+(?:usage\s+|rate\s+)?limit|credit\s+balance\s+is\s+too\s+low|insufficient_quota|429)\b|额度已(?:用尽|耗尽|达上限)|达到(?:用量|速率|配额)上限|触发限流/i;

const SHORT_REPLY_QUOTA_RE =
  /(?:you(?:'ve|\s+have)?\s+(?:hit|reached)\s+your\s+(?:usage|rate|session|weekly|daily)?\s*limit|(?:usage|rate|api|account)\s+(?:limit|quota)\s+(?:reached|exceeded)|too\s+many\s+requests|credit\s+balance\s+is\s+too\s+low|当前账号.*?(?:额度|配额|速率).*?(?:用尽|耗尽|上限)|已达到(?:用量|配额|调用)上限)/i;

const CODE_WORK_SUMMARY_RE =
  /(?:已新增|已实现|已修复|已补充|单元测试|单测|用例|重构|implemented|added\s+(?:tests?|retry|backoff)|fixed\s+.*?(?:retry|429|rate[\s_-]*limit)|all\s+\d+\s+tests?\s+pass)/i;

export interface ClassifyTurnStopInput {
  outcomeKind: string;
  errorMessage?: string | null;
  assistantText?: string | null;
  toolCallCount?: number;
  hasAssistantMessage?: boolean;
  timelineMissing?: boolean;
  userInterrupted?: boolean;
  referenceNow?: Date | number;
}

export interface TurnStopClassification {
  stopKind: TurnStopKind;
  asksUser: boolean;
  nudgeKind: TurnNudgeKind | null;
  nudgeQuote: string | null;
  quotaResetAt: string | null;
}

export function classifyTurnStop(input: ClassifyTurnStopInput): TurnStopClassification {
  const outcome = (input.outcomeKind || "completed").trim().toLowerCase();
  const errorMsg = input.errorMessage?.trim() ?? "";
  const assistantText = input.assistantText?.trim() ?? "";
  const toolCallCount = input.toolCallCount ?? 0;
  const hasAssistant = input.hasAssistantMessage ?? assistantText.length > 0;

  if (outcome === "canceled" || (outcome === "failed" && input.userInterrupted === true)) {
    return {
      stopKind: "canceled",
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: null,
    };
  }

  if (outcome === "failed") {
    const quotaText = [errorMsg, assistantText].filter(Boolean).join("\n");
    if (QUOTA_ERROR_RE.test(quotaText)) {
      return {
        stopKind: "quota",
        asksUser: false,
        nudgeKind: null,
        nudgeQuote: null,
        quotaResetAt: parseQuotaResetAt(quotaText, input.referenceNow),
      };
    }
    return {
      stopKind: "failed",
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: null,
    };
  }

  // Completed outcome
  if (!hasAssistant) {
    if (input.timelineMissing === true) {
      return {
        stopKind: "completed",
        asksUser: false,
        nudgeKind: null,
        nudgeQuote: null,
        quotaResetAt: null,
      };
    }
    return {
      stopKind: toolCallCount > 0 ? "unfinished" : "silent",
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: null,
    };
  }

  // Short assistant reply declaring quota/rate exhaustion (never misclassify normal code summaries)
  if (
    toolCallCount === 0 &&
    Array.from(assistantText).length <= 320 &&
    SHORT_REPLY_QUOTA_RE.test(assistantText) &&
    !CODE_WORK_SUMMARY_RE.test(assistantText)
  ) {
    return {
      stopKind: "quota",
      asksUser: false,
      nudgeKind: null,
      nudgeQuote: null,
      quotaResetAt: parseQuotaResetAt(assistantText, input.referenceNow),
    };
  }

  const nudge = detectReplyNudge(assistantText);
  const asks = nudge !== null || replyAsksUser(assistantText);
  if (asks) {
    return {
      stopKind: "asks_user",
      asksUser: true,
      nudgeKind: nudge?.kind ?? null,
      nudgeQuote: nudge?.quote ?? null,
      quotaResetAt: null,
    };
  }

  return {
    stopKind: "completed",
    asksUser: false,
    nudgeKind: null,
    nudgeQuote: null,
    quotaResetAt: null,
  };
}

const PR_URL_CANDIDATE_RE = /https?:\/\/[^\s<>()[\]{}"'`\u3000-\u303f\uff00-\uffef]+/gi;

export function extractFirstPrUrl(
  texts: readonly (string | null | undefined)[],
  workspaceRemoteUrls?: readonly string[] | null,
): string | null {
  const hasResolvableRemote =
    Array.isArray(workspaceRemoteUrls) &&
    workspaceRemoteUrls.some((remoteUrl) => extractRemoteRepoIdentity(remoteUrl) !== null);
  for (const raw of texts) {
    if (!raw) continue;
    for (const match of raw.matchAll(PR_URL_CANDIDATE_RE)) {
      const parsed = parseCanonicalPrUrl(match[0]);
      if (!parsed || isPlaceholderPrUrl(parsed.canonicalWebUrl)) {
        continue;
      }
      if (hasResolvableRemote && !matchesWorkspaceGitRemote(parsed, workspaceRemoteUrls)) {
        continue;
      }
      return parsed.canonicalWebUrl;
    }
  }
  return null;
}

const SUCCESSFUL_TOOL_STATUSES = new Set(["completed", "success", "succeeded", "ok"]);

const MCP_PR_CREATE_TOOL_NAMES = new Set([
  "create_pull_request",
  "pull_request_create",
  "create_merge_request",
  "merge_request_create",
  "create_pr",
  "pr_create",
  "create_mr",
  "mr_create",
  "open_pull_request",
  "open_merge_request",
]);

const STRUCTURED_PR_URL_FIELDS = [
  "html_url",
  "web_url",
  "url",
  "prUrl",
  "pr_url",
  "pullRequestUrl",
  "pull_request_url",
  "mergeRequestUrl",
  "merge_request_url",
] as const;

const STRUCTURED_NESTED_KEYS = [
  "data",
  "pull_request",
  "pullRequest",
  "merge_request",
  "mergeRequest",
  "result",
] as const;

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_C_FLAG_RE = /^-[a-z]*c[a-z]*$/i;

const GITEA_API_PULLS_CREATE_RE = /(?:^https?:\/\/[^/]+)?\/?api\/v1\/repos\/[^/]+\/[^/]+\/pulls$/i;
const GITHUB_API_PULLS_CREATE_RE =
  /(?:^https?:\/\/api\.github\.com)?\/?repos\/[^/]+\/[^/]+\/pulls$/i;
const GHE_API_PULLS_CREATE_RE = /(?:^https?:\/\/[^/]+)?\/?api\/v3\/repos\/[^/]+\/[^/]+\/pulls$/i;
const GITLAB_API_MR_CREATE_RE =
  /(?:^https?:\/\/[^/]+)?\/?api\/v4\/projects\/[^/]+\/merge_requests$/i;
const GITLAB_REL_MR_CREATE_RE = /^\/?projects\/[^/]+\/merge_requests$/i;

const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname", "-H"]);
const GH_SHORT_VALUE_FLAGS = ["R", "H"];
const GT_VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "--host",
  "-H",
  "--user",
  "-u",
  "--login",
  "-l",
  "--config",
  "--output",
  "-o",
]);
const GT_SHORT_VALUE_FLAGS = ["R", "H", "u", "l", "o"];
const TEA_VALUE_FLAGS = new Set(["-l", "--login", "-r", "--repo", "-o", "--output"]);
const TEA_SHORT_VALUE_FLAGS = ["l", "r", "o"];
const GLAB_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
const GLAB_SHORT_VALUE_FLAGS = ["R"];
const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir", "-S"]);

const CURL_VALUE_FLAGS = new Set([
  "-H",
  "--header",
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--data-ascii",
  "--json",
  "-F",
  "--form",
  "--form-string",
  "-u",
  "--user",
  "-o",
  "--output",
  "-w",
  "--write-out",
  "-m",
  "--max-time",
  "--connect-timeout",
  "-X",
  "--request",
  "-A",
  "--user-agent",
  "-e",
  "--referer",
  "-b",
  "--cookie",
  "-c",
  "--cookie-jar",
  "-K",
  "--config",
  "-x",
  "--proxy",
  "--cacert",
  "--cert",
  "--key",
  "-T",
  "--upload-file",
  "--resolve",
  "--retry",
  "--retry-delay",
  "--retry-max-time",
  "-E",
]);
const CURL_SHORT_VALUE_FLAGS = [
  "H",
  "d",
  "F",
  "u",
  "o",
  "w",
  "m",
  "X",
  "A",
  "e",
  "b",
  "c",
  "K",
  "x",
  "T",
  "E",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isSuccessfulToolCall(
  item: Record<string, unknown>,
  detail: Record<string, unknown> | null,
  isShell: boolean,
): boolean {
  if (item.isError === true || detail?.isError === true) {
    return false;
  }
  if (isRecord(detail?.output) && detail.output.isError === true) {
    return false;
  }
  if (isRecord(item.output) && item.output.isError === true) {
    return false;
  }
  if (typeof item.status === "string") {
    const status = item.status.trim().toLowerCase();
    if (!SUCCESSFUL_TOOL_STATUSES.has(status)) {
      return false;
    }
  }
  if (
    item.error !== null &&
    item.error !== undefined &&
    item.error !== false &&
    item.error !== ""
  ) {
    return false;
  }
  if (isShell) {
    if (typeof detail?.exitCode === "number" && detail.exitCode !== 0) {
      return false;
    }
    if (typeof item.exitCode === "number" && item.exitCode !== 0) {
      return false;
    }
  }
  return true;
}

function splitShellSubcommands(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) {
      segments.push(trimmed);
    }
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const next = command[i + 1];
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        flush();
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
        flush();
        continue;
      }
    }
    current += ch;
  }
  flush();
  return segments;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const flush = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      if (inDouble && ch !== '"' && ch !== "\\" && ch !== "$" && ch !== "`" && ch !== "\n") {
        current += "\\";
      }
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasToken = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}

function baseBinName(token: string): string {
  const parts = token.split(/[\\/]/);
  return (parts[parts.length - 1] ?? token).toLowerCase();
}

function matchesAttachedShortFlag(token: string, shortFlags: readonly string[]): boolean {
  if (!token.startsWith("-") || token.startsWith("--") || token.length < 3) {
    return false;
  }
  return shortFlags.includes(token[1]);
}

function hasHelpOrDryRunFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      break;
    }
    if (arg === "--help" || arg === "--dry-run") {
      return true;
    }
    if (arg === "-h") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        return true;
      }
    }
  }
  return false;
}

function hasExplicitPostMethod(args: readonly string[]): boolean {
  let method: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      break;
    }
    if (arg === "-X" || arg === "--method" || arg === "--request") {
      const next = args[i + 1];
      if (next) {
        method = next.toUpperCase();
        i += 1;
      }
      continue;
    }
    if (/^-X.+/.test(arg)) {
      method = arg.slice(2).toUpperCase();
      continue;
    }
    if (arg.startsWith("--method=")) {
      method = arg.slice("--method=".length).toUpperCase();
      continue;
    }
    if (arg.startsWith("--request=")) {
      method = arg.slice("--request=".length).toUpperCase();
    }
  }
  return method === "POST";
}

function isApiCreateEndpoint(rawTarget: string): boolean {
  const cleaned = rawTarget
    .trim()
    .replace(/^["']|["']$/g, "")
    .split(/[?#]/, 1)[0]
    ?.replace(/\/+$/, "");
  if (!cleaned) {
    return false;
  }
  return (
    GITEA_API_PULLS_CREATE_RE.test(cleaned) ||
    GITHUB_API_PULLS_CREATE_RE.test(cleaned) ||
    GHE_API_PULLS_CREATE_RE.test(cleaned) ||
    GITLAB_API_MR_CREATE_RE.test(cleaned) ||
    GITLAB_REL_MR_CREATE_RE.test(cleaned)
  );
}

function collectPositionalsWithIndices(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  shortValueFlags: readonly string[],
): Array<{ value: string; index: number }> {
  const positionals: Array<{ value: string; index: number }> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      break;
    }
    if (valueFlags.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      continue;
    }
    if (matchesAttachedShortFlag(arg, shortValueFlags)) {
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    positionals.push({ value: arg, index: i });
  }
  return positionals;
}

function collectPositionals(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  shortValueFlags: readonly string[],
): string[] {
  return collectPositionalsWithIndices(args, valueFlags, shortValueFlags).map((p) => p.value);
}

function matchesApiCliCreate(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  shortValueFlags: readonly string[],
): boolean {
  if (!hasExplicitPostMethod(args)) {
    return false;
  }
  const mergedValueFlags = new Set([
    ...valueFlags,
    "-X",
    "--method",
    "--request",
    "-f",
    "-F",
    "--field",
    "--raw-field",
    "--input",
    "--header",
  ]);
  const mergedShortFlags = [...new Set([...shortValueFlags, "X", "f", "F"])];
  const positionals = collectPositionals(args, mergedValueFlags, mergedShortFlags);
  return positionals.some((pos) => isApiCreateEndpoint(pos));
}

function matchesCurlPrCreate(args: readonly string[]): boolean {
  if (!hasExplicitPostMethod(args)) {
    return false;
  }
  const urlCandidates: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      for (const rest of args.slice(i + 1)) {
        urlCandidates.push(rest);
      }
      break;
    }
    if (arg === "--url") {
      const next = args[i + 1];
      if (next) {
        urlCandidates.push(next);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--url=")) {
      urlCandidates.push(arg.slice("--url=".length));
      continue;
    }
    if (CURL_VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--") && arg.includes("=")) {
      continue;
    }
    if (matchesAttachedShortFlag(arg, CURL_SHORT_VALUE_FLAGS)) {
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    urlCandidates.push(arg);
  }
  return urlCandidates.some((url) => isApiCreateEndpoint(url));
}

function segmentMatchesPrCreate(
  segment: string,
  depth: number,
): { matched: boolean; precededByOtherSubcommand: boolean } {
  const noMatch = { matched: false, precededByOtherSubcommand: false };
  const directMatch = { matched: true, precededByOtherSubcommand: false };
  if (depth > 3) {
    return noMatch;
  }
  const tokens = tokenizeShellSegment(segment);
  let idx = 0;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (ENV_ASSIGNMENT_RE.test(tok)) {
      idx += 1;
      continue;
    }
    const base = baseBinName(tok);
    if (base === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const envTok = tokens[idx];
        if (ENV_ASSIGNMENT_RE.test(envTok)) {
          idx += 1;
          continue;
        }
        if (ENV_VALUE_FLAGS.has(envTok)) {
          idx += 2;
          continue;
        }
        if (envTok.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "command") {
      idx += 1;
      while (idx < tokens.length && /^-[pvV]+$/.test(tokens[idx])) {
        idx += 1;
      }
      continue;
    }
    if (base === "nohup" || base === "rtk") {
      idx += 1;
      continue;
    }
    if (base === "time") {
      idx += 1;
      if (tokens[idx] === "-p") {
        idx += 1;
      }
      continue;
    }
    if (base === "sh" || base === "bash" || base === "zsh") {
      let shellArgIdx = idx + 1;
      while (shellArgIdx < tokens.length && tokens[shellArgIdx].startsWith("-")) {
        if (SHELL_C_FLAG_RE.test(tokens[shellArgIdx]) && tokens[shellArgIdx + 1]) {
          return isPrCreateShellCommandInner(tokens[shellArgIdx + 1], depth + 1);
        }
        shellArgIdx += 1;
      }
      return noMatch;
    }
    break;
  }

  if (idx >= tokens.length) {
    return noMatch;
  }
  const bin = baseBinName(tokens[idx]);
  const args = tokens.slice(idx + 1);
  if (hasHelpOrDryRunFlag(args)) {
    return noMatch;
  }

  if (bin === "gh") {
    const positionals = collectPositionalsWithIndices(args, GH_VALUE_FLAGS, GH_SHORT_VALUE_FLAGS);
    if (positionals[0]?.value === "pr" && positionals[1]?.value === "create") {
      return directMatch;
    }
    if (positionals[0]?.value === "api") {
      return matchesApiCliCreate(
        args.slice(positionals[0].index + 1),
        GH_VALUE_FLAGS,
        GH_SHORT_VALUE_FLAGS,
      )
        ? directMatch
        : noMatch;
    }
    return noMatch;
  }

  if (bin === "gt") {
    const positionals = collectPositionalsWithIndices(args, GT_VALUE_FLAGS, GT_SHORT_VALUE_FLAGS);
    const first = positionals[0]?.value;
    if (
      (first === "pr" || first === "pulls" || first === "pull") &&
      positionals[1]?.value === "create"
    ) {
      return directMatch;
    }
    if (first === "api") {
      return matchesApiCliCreate(
        args.slice(positionals[0].index + 1),
        GT_VALUE_FLAGS,
        GT_SHORT_VALUE_FLAGS,
      )
        ? directMatch
        : noMatch;
    }
    return noMatch;
  }

  if (bin === "tea") {
    const positionals = collectPositionals(args, TEA_VALUE_FLAGS, TEA_SHORT_VALUE_FLAGS);
    const matched =
      (positionals[0] === "pr" || positionals[0] === "pulls" || positionals[0] === "pull") &&
      positionals[1] === "create";
    return matched ? directMatch : noMatch;
  }

  if (bin === "glab") {
    const positionals = collectPositionalsWithIndices(
      args,
      GLAB_VALUE_FLAGS,
      GLAB_SHORT_VALUE_FLAGS,
    );
    if (positionals[0]?.value === "mr" && positionals[1]?.value === "create") {
      return directMatch;
    }
    if (positionals[0]?.value === "api") {
      return matchesApiCliCreate(
        args.slice(positionals[0].index + 1),
        GLAB_VALUE_FLAGS,
        GLAB_SHORT_VALUE_FLAGS,
      )
        ? directMatch
        : noMatch;
    }
    return noMatch;
  }

  if (bin === "curl") {
    return matchesCurlPrCreate(args) ? directMatch : noMatch;
  }

  return noMatch;
}

function isPrCreateShellCommandInner(
  command: string,
  depth: number,
): { matched: boolean; precededByOtherSubcommand: boolean } {
  const segments = splitShellSubcommands(command);
  let lastMatchedIdx = -1;
  let lastInnerPreceded = false;
  for (let i = 0; i < segments.length; i += 1) {
    const res = segmentMatchesPrCreate(segments[i], depth);
    if (res.matched) {
      lastMatchedIdx = i;
      lastInnerPreceded = res.precededByOtherSubcommand;
    }
  }
  return {
    matched: lastMatchedIdx >= 0,
    precededByOtherSubcommand: lastMatchedIdx > 0 || lastInnerPreceded,
  };
}

function isPrCreateShellCommand(command: string): {
  matched: boolean;
  precededByOtherSubcommand: boolean;
} {
  if (!command.trim()) {
    return { matched: false, precededByOtherSubcommand: false };
  }
  return isPrCreateShellCommandInner(command, 0);
}

function normalizeMcpToolName(rawName: string): string {
  const leaf = rawName.split(/(?:__|[:/.])/).pop() ?? rawName;
  const snake = leaf
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replaceAll("-", "_")
    .toLowerCase();
  return snake.replace(/^(?:github|gitea|gitlab|forgejo|mcp|git)_/, "");
}

function isMcpPrCreateToolCall(
  item: Record<string, unknown>,
  detail: Record<string, unknown> | null,
  depth = 0,
): boolean {
  const rawName = typeof item.name === "string" ? item.name.trim() : "";
  if (!rawName) {
    return false;
  }
  const leafLower = (rawName.split(/(?:__|[:/.])/).pop() ?? rawName).toLowerCase();
  if (leafLower === "invoke_proxy_tool" && depth < 1) {
    const detailInput = isRecord(detail?.input) ? detail.input : null;
    const itemInput = isRecord(item.input) ? item.input : null;
    const proxyName =
      (typeof detailInput?.proxy_tool_name === "string" && detailInput.proxy_tool_name) ||
      (typeof itemInput?.proxy_tool_name === "string" && itemInput.proxy_tool_name) ||
      "";
    if (!proxyName) {
      return false;
    }
    return isMcpPrCreateToolCall({ name: proxyName }, null, depth + 1);
  }
  return MCP_PR_CREATE_TOOL_NAMES.has(normalizeMcpToolName(rawName));
}

function acceptCanonicalPr(
  rawUrl: string,
  workspaceRemoteUrls: readonly string[] | null | undefined,
): CanonicalPrUrl | null {
  const parsed = parseCanonicalPrUrl(rawUrl);
  if (!parsed || isPlaceholderPrUrl(parsed.canonicalWebUrl)) {
    return null;
  }
  if (
    workspaceRemoteUrls &&
    workspaceRemoteUrls.some((remoteUrl) => extractRemoteRepoIdentity(remoteUrl) !== null)
  ) {
    if (!matchesWorkspaceGitRemote(parsed, workspaceRemoteUrls)) {
      return null;
    }
  }
  return parsed;
}

function collectPlainTextPrMatches(
  text: string,
  workspaceRemoteUrls: readonly string[] | null | undefined,
): CanonicalPrUrl[] {
  const matches: CanonicalPrUrl[] = [];
  for (const match of text.matchAll(PR_URL_CANDIDATE_RE)) {
    const accepted = acceptCanonicalPr(match[0], workspaceRemoteUrls);
    if (accepted) {
      matches.push(accepted);
    }
  }
  return matches;
}

function tryParseStructuredJson(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function extractCanonicalPrFromStructured(
  value: unknown,
  workspaceRemoteUrls: readonly string[] | null | undefined,
  pickLast: boolean,
  depth = 0,
): { foundStructuredObject: boolean; pr: CanonicalPrUrl | null } {
  if (depth > 4 || value === null || value === undefined) {
    return { foundStructuredObject: false, pr: null };
  }
  if (typeof value === "string") {
    const parsedJson = tryParseStructuredJson(value);
    if (parsedJson !== undefined) {
      return extractCanonicalPrFromStructured(parsedJson, workspaceRemoteUrls, pickLast, depth + 1);
    }
    return { foundStructuredObject: false, pr: null };
  }
  if (Array.isArray(value)) {
    let sawObject = false;
    const textBlocks: string[] = [];
    for (const el of value) {
      if (isRecord(el) && el.type === "text" && typeof el.text === "string") {
        const nested = extractCanonicalPrFromStructured(
          el.text,
          workspaceRemoteUrls,
          pickLast,
          depth + 1,
        );
        if (nested.pr) {
          return { foundStructuredObject: true, pr: nested.pr };
        }
        if (nested.foundStructuredObject) {
          sawObject = true;
        } else {
          textBlocks.push(el.text);
        }
        continue;
      }
      const nested = extractCanonicalPrFromStructured(el, workspaceRemoteUrls, pickLast, depth + 1);
      if (nested.pr) {
        return { foundStructuredObject: true, pr: nested.pr };
      }
      if (nested.foundStructuredObject) {
        sawObject = true;
      }
    }
    if (textBlocks.length > 0) {
      const plainMatches = collectPlainTextPrMatches(textBlocks.join("\n"), workspaceRemoteUrls);
      if (plainMatches.length > 0) {
        const chosen = pickLast ? plainMatches[plainMatches.length - 1] : plainMatches[0];
        return { foundStructuredObject: true, pr: chosen };
      }
    }
    return { foundStructuredObject: sawObject, pr: null };
  }
  if (!isRecord(value)) {
    return { foundStructuredObject: false, pr: null };
  }

  for (const field of STRUCTURED_PR_URL_FIELDS) {
    const rawVal = value[field];
    if (typeof rawVal === "string") {
      const accepted = acceptCanonicalPr(rawVal, workspaceRemoteUrls);
      if (accepted) {
        return { foundStructuredObject: true, pr: accepted };
      }
    }
  }
  for (const nestedKey of STRUCTURED_NESTED_KEYS) {
    if (nestedKey in value) {
      const nested = extractCanonicalPrFromStructured(
        value[nestedKey],
        workspaceRemoteUrls,
        pickLast,
        depth + 1,
      );
      if (nested.pr) {
        return { foundStructuredObject: true, pr: nested.pr };
      }
    }
  }
  if (Array.isArray(value.content)) {
    const fromContent = extractCanonicalPrFromStructured(
      value.content,
      workspaceRemoteUrls,
      pickLast,
      depth + 1,
    );
    if (fromContent.pr) {
      return { foundStructuredObject: true, pr: fromContent.pr };
    }
  }
  return { foundStructuredObject: true, pr: null };
}

function extractCanonicalPrFromToolOutput(
  item: Record<string, unknown>,
  detail: Record<string, unknown> | null,
  options: { workspaceRemoteUrls?: readonly string[] | null; pickLast: boolean },
): CanonicalPrUrl | null {
  const candidates: unknown[] = [
    detail?.output,
    detail?.text,
    detail?.result,
    item.output,
    item.result,
  ];
  let sawStructuredObject = false;

  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) {
      continue;
    }
    const structured = extractCanonicalPrFromStructured(
      candidate,
      options.workspaceRemoteUrls,
      options.pickLast,
    );
    if (structured.pr) {
      return structured.pr;
    }
    if (structured.foundStructuredObject) {
      sawStructuredObject = true;
    }
  }

  if (sawStructuredObject) {
    return null;
  }

  const textMatches: CanonicalPrUrl[] = [];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      textMatches.push(...collectPlainTextPrMatches(candidate, options.workspaceRemoteUrls));
    }
  }
  if (textMatches.length === 0) {
    return null;
  }
  return options.pickLast ? textMatches[textMatches.length - 1] : textMatches[0];
}

function toRelativeDisplayPath(filePath: string, workspaceCwd?: string | null): string {
  const normFile = filePath.replaceAll("\\", "/").trim();
  if (!workspaceCwd) {
    return normFile;
  }
  const normRoot = workspaceCwd.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normRoot && normFile.startsWith(`${normRoot}/`)) {
    return normFile.slice(normRoot.length + 1);
  }
  return normFile;
}

export function readTimelineEntries(rawTimeline: unknown): Record<string, unknown>[] {
  if (!rawTimeline || typeof rawTimeline !== "object") {
    return [];
  }
  let list: unknown[] = [];
  if (Array.isArray(rawTimeline)) {
    list = rawTimeline;
  } else if (
    "entries" in rawTimeline &&
    Array.isArray((rawTimeline as { entries: unknown }).entries)
  ) {
    list = (rawTimeline as { entries: unknown[] }).entries;
  } else if ("items" in rawTimeline && Array.isArray((rawTimeline as { items: unknown }).items)) {
    list = (rawTimeline as { items: unknown[] }).items;
  }
  return list.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"));
}

export function unwrapTimelineItem(entry: Record<string, unknown>): Record<string, unknown> {
  if (entry.item && typeof entry.item === "object") {
    return entry.item as Record<string, unknown>;
  }
  return entry;
}

export function extractMessageText(item: Record<string, unknown>): string | null {
  if (typeof item.text === "string" && item.text.trim()) {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    const blocks = item.content
      .filter((b): b is { type: string; text: string } =>
        Boolean(
          b &&
          typeof b === "object" &&
          (b as { type?: unknown }).type === "text" &&
          typeof (b as { text?: unknown }).text === "string",
        ),
      )
      .map((b) => b.text);
    if (blocks.length > 0) {
      return blocks.join(" ");
    }
  }
  return null;
}

export function hasTurnIdInTimeline(
  rawTimeline: unknown,
  turnId: string | null | undefined,
): boolean {
  const cleanTurnId = typeof turnId === "string" ? turnId.trim() : "";
  if (!cleanTurnId) {
    return false;
  }
  const allEntries = readTimelineEntries(rawTimeline);
  return allEntries.some(
    (entry) => typeof entry.turnId === "string" && entry.turnId === cleanTurnId,
  );
}

export interface ExtractTurnArtifactsOptions {
  workspaceRemoteUrls?: readonly string[] | null;
}

export interface ExtractedTurnArtifacts {
  promptPreview: string | null;
  promptExtractText: string | null;
  assistantText: string | null;
  resultSummary: string | null;
  changedFiles: ChangedFilesSummary | null;
  toolCallCount: number;
  hasAssistantMessage: boolean;
  turnMatched: boolean;
  prUrl: string | null;
  createdPrUrl: string | null;
  createdPrKey: string | null;
  errorMessage: string | null;
}

export function extractTurnArtifacts(
  rawTimeline: unknown,
  turnId: string | null,
  workspaceCwd?: string | null,
  options?: ExtractTurnArtifactsOptions,
): ExtractedTurnArtifacts {
  const allEntries = readTimelineEntries(rawTimeline);
  const cleanTurnId = typeof turnId === "string" ? turnId.trim() : "";
  const workspaceRemoteUrls = options?.workspaceRemoteUrls ?? null;

  let selectedEntries: Record<string, unknown>[] = [];
  if (cleanTurnId) {
    selectedEntries = allEntries.filter(
      (entry) => typeof entry.turnId === "string" && entry.turnId === cleanTurnId,
    );
  } else if (allEntries.length > 0) {
    // Fallback only when turnId is absent: take entries from the last user_message onward
    let lastUserIdx = -1;
    for (let i = allEntries.length - 1; i >= 0; i -= 1) {
      const item = unwrapTimelineItem(allEntries[i]);
      if (item.type === "user_message") {
        lastUserIdx = i;
        break;
      }
    }
    selectedEntries = lastUserIdx >= 0 ? allEntries.slice(lastUserIdx) : allEntries;
  }
  const turnMatched = selectedEntries.length > 0;

  let latestUserText: string | null = null;
  const assistantTexts: string[] = [];
  const shellPrCandidateTexts: string[] = [];
  const assistantPrCandidateTexts: string[] = [];
  let createdPr: CanonicalPrUrl | null = null;
  let errorMessage: string | null = null;

  let toolCallCount = 0;
  let editCount = 0;
  let shellCount = 0;
  const changedFileSet = new Set<string>();

  for (const entry of selectedEntries) {
    const item = unwrapTimelineItem(entry);
    const itemType = item.type;

    if (itemType === "user_message") {
      const text = extractMessageText(item);
      if (text) {
        latestUserText = text;
      }
      continue;
    }

    if (itemType === "assistant_message") {
      const text = extractMessageText(item);
      if (text) {
        assistantTexts.push(text);
        assistantPrCandidateTexts.push(text);
      }
      continue;
    }

    if (itemType === "error" && typeof item.message === "string" && item.message.trim()) {
      errorMessage = item.message.trim();
      continue;
    }

    if (itemType === "tool_call") {
      toolCallCount += 1;
      const detail =
        item.detail && typeof item.detail === "object"
          ? (item.detail as Record<string, unknown>)
          : null;
      const detailType = typeof detail?.type === "string" ? detail.type : "";
      const toolName = typeof item.name === "string" ? item.name.toLowerCase() : "";
      const isShell = detailType === "shell" || toolName === "bash" || toolName === "shell";

      if (isShell) {
        shellCount += 1;
        if (typeof detail?.output === "string") {
          shellPrCandidateTexts.push(detail.output);
        }
        if (!createdPr && isSuccessfulToolCall(item, detail, true)) {
          let command = "";
          if (typeof detail?.command === "string") {
            command = detail.command;
          } else if (typeof item.command === "string") {
            command = item.command;
          }
          const cmdMatch = isPrCreateShellCommand(command);
          if (cmdMatch.matched) {
            createdPr = extractCanonicalPrFromToolOutput(item, detail, {
              workspaceRemoteUrls,
              pickLast: cmdMatch.precededByOtherSubcommand,
            });
          }
        }
      } else {
        if (
          !createdPr &&
          isSuccessfulToolCall(item, detail, false) &&
          isMcpPrCreateToolCall(item, detail)
        ) {
          createdPr = extractCanonicalPrFromToolOutput(item, detail, {
            workspaceRemoteUrls,
            pickLast: false,
          });
        }
        if (
          detailType === "edit" ||
          detailType === "write" ||
          toolName.includes("edit") ||
          toolName.includes("write") ||
          toolName.includes("replace") ||
          toolName.includes("patch")
        ) {
          editCount += 1;
          let rawPath: string | null = null;
          if (typeof detail?.filePath === "string") {
            rawPath = detail.filePath;
          } else if (typeof detail?.path === "string") {
            rawPath = detail.path;
          }
          if (rawPath && rawPath.trim()) {
            changedFileSet.add(toRelativeDisplayPath(rawPath, workspaceCwd));
          }
        }
      }
    }
  }

  const finalAssistantText =
    assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1] : null;
  const allFiles = Array.from(changedFileSet);
  const changedFiles: ChangedFilesSummary | null =
    allFiles.length > 0 || editCount > 0 || shellCount > 0
      ? {
          files: allFiles.slice(0, 8),
          totalFiles: allFiles.length,
          editCount,
          shellCount,
        }
      : null;

  return {
    promptPreview: sanitizeTextPreview(latestUserText, 100),
    promptExtractText: sanitizeTextPreview(latestUserText, 400),
    assistantText: finalAssistantText,
    resultSummary: sanitizeTextPreview(finalAssistantText, TURN_PREVIEW_LIMIT, {
      stripMarkdown: true,
    }),
    changedFiles,
    toolCallCount,
    hasAssistantMessage: assistantTexts.length > 0,
    turnMatched,
    prUrl:
      createdPr?.canonicalWebUrl ??
      extractFirstPrUrl(shellPrCandidateTexts, workspaceRemoteUrls) ??
      extractFirstPrUrl(assistantPrCandidateTexts, workspaceRemoteUrls),
    createdPrUrl: createdPr?.canonicalWebUrl ?? null,
    createdPrKey: createdPr?.canonicalKey ?? null,
    errorMessage,
  };
}
