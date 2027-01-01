import { redactSecrets, truncateCodePoints } from "./turn-classifier.js";

export const RECIPE_REVIEW_OUTCOMES = ["pass", "rework", "fail"] as const;
export type RecipeReviewOutcome = (typeof RECIPE_REVIEW_OUTCOMES)[number];

export const MAX_SCORE_SCAN_CHARS = 65_536;
export const MAX_SCORE_LINE_CHARS = 1_024;
export const MAX_RECIPE_REF_CHARS = 160;
export const MAX_RECIPE_VERSION_CHARS = 32;
export const MAX_MISS_TAGS = 10;
export const MAX_MISS_TAG_CHARS = 64;
const MAX_RAW_MISS_TAGS_SCAN = 200;
const MAX_RAW_MISS_TAG_SCAN_CHARS = 2_048;

const ADHOC_RECIPE_PREFIX = "adhoc:";
const RECIPE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ADHOC_SHORT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const RECIPE_VERSION_RE = /^v([1-9]\d*)$/;
const SCORE_INT_RE = /^(?:0|[1-9]\d{0,2})$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
export function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      (code >= 127 && code <= 159) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      code === 0x2060 ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}
const SCORE_LINE_PREFIX_RE = /^[ \t]*(?:[-*][ \t]+)?(?:`)?SCORE:[ \t]*(.+)$/;
const MISS_FIELD_PREFIX_RE = /^miss=(.*)$/i;
const MISS_TAG_SPLIT_RE = /[,，]/;
const EMPTY_MISS_TOKENS = new Set(["", "none", "无"]);
const FORBIDDEN_PATH_TOKENS = ["/", "\\", ".."] as const;

/** Extra secret/token patterns beyond `redactSecrets` (aligned with `hub-skill-preflight.ts`). */
export const RECIPE_EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /cdah_(?:env|enroll|pat)_[A-Za-z0-9_-]{6,}/i,
  /(?<![A-Za-z0-9])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/,
  /\b(?:AIza[0-9A-Za-z_-]{20,80}|(?:AKIA|ASIA|AIDA)[0-9A-Z]{16,32}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,255}|github_pat_[A-Za-z0-9_]{20,255}|glpat[-_][A-Za-z0-9_-]{12,255}|gitea_[A-Za-z0-9_-]{12,255}|xox[baprs]-[A-Za-z0-9-]{12,255}|npm_[A-Za-z0-9]{20,255})\b/,
  /\beyJ[A-Za-z0-9_-]{8,512}\.eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,512}\b/,
  /\bBearer[ \t]+(?!\[REDACTED\])[A-Za-z0-9._~+/-]{8,512}={0,4}/i,
  /[A-Za-z0-9_-]{0,64}(?:x-api-key|api-key|x-auth-token|api_key|access_token|refresh_token|secret_key|client_secret|private_key|aws_secret_access_key|password|passwd|token)[ \t]*[:=：][ \t]*["']?(?!\[REDACTED\])[^\s"',;}{]{4,512}/i,
  /(?:postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|https?):\/\/(?!\[REDACTED\]@)[^\s/@?#]{1,256}:[^\s/@?#]{1,256}@/i,
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/,
];

/** Sensitive local/system/credential paths forbidden in score tags and evolution proposals. */
export const RECIPE_SENSITIVE_SYSTEM_PATH_PATTERNS: readonly RegExp[] = [
  /\/Users\/[A-Za-z0-9._-]+/,
  /\/home\/[A-Za-z0-9._-]+/,
  /\/(?:root|etc|var\/lib|private\/etc)\/[^\s"'`,;)]+/,
  /[A-Za-z]:\\Users\\[^\s"'`]+/,
  /~\/\.(?:ssh|paseo|aws|gnupg|config)\b/,
  /\b(?:bots|usage)\.sqlite(?:-wal|-shm)?\b/i,
  /\bsecrets\.json\b/i,
];

/** Internal memory/profile file references forbidden in score tags. */
const SENSITIVE_MEMORY_REF_PATTERNS: readonly RegExp[] = [
  /\bMEMORY\.md\b/i,
  /\bUSER\.md\b/i,
  /(?:^|[^A-Za-z0-9_-])profiles[/\\]/i,
  /(?:^|[^A-Za-z0-9_-])daily[/\\]/i,
  /\bmemory\/(?:daily|archive|private|shared)\b/i,
];

/** Sensitive absolute paths and internal memory/credential file references forbidden in score tags. */
const SENSITIVE_PATH_OR_MEMORY_PATTERNS: readonly RegExp[] = [
  ...RECIPE_SENSITIVE_SYSTEM_PATH_PATTERNS,
  ...SENSITIVE_MEMORY_REF_PATTERNS,
];

export type RecipeScoreRejectReason =
  | "empty"
  | "line_too_long"
  | "control_char"
  | "missing_prefix"
  | "invalid_field_count"
  | "invalid_recipe_ref"
  | "invalid_outcome"
  | "invalid_score"
  | "invalid_miss_field";

export interface ParsedRecipeRefFields {
  recipeRef: string;
  recipeId: string;
  recipeVersion: string | null;
  isAdhoc: boolean;
}

export interface ParsedRecipeScore {
  recipeRef: string;
  recipeId: string;
  recipeVersion: string | null;
  isAdhoc: boolean;
  outcome: RecipeReviewOutcome;
  score: number;
  missTags: string[];
  /** Number of raw miss tags dropped due to secrets, sensitive paths, or MEMORY.md references. */
  droppedUnsafeTagCount: number;
  /** True when miss tags were trimmed to `MAX_MISS_TAGS` or `MAX_MISS_TAG_CHARS`. */
  truncated: boolean;
}

export type RecipeScoreParseResult =
  | { ok: true; score: ParsedRecipeScore }
  | { ok: false; reason: RecipeScoreRejectReason };

export interface SanitizedMissTagsResult {
  tags: string[];
  droppedUnsafeCount: number;
  truncated: boolean;
}

export function isRecipeReviewOutcome(raw: unknown): raw is RecipeReviewOutcome {
  return raw === "pass" || raw === "rework" || raw === "fail";
}

export function normalizeRecipeIdForStorage(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RECIPE_REF_CHARS) return null;
  if (hasControlChar(trimmed)) return null;
  for (const token of FORBIDDEN_PATH_TOKENS) {
    if (trimmed.includes(token)) return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "memory.md" || lower === "secrets.json") return null;
  if (lower.startsWith(ADHOC_RECIPE_PREFIX)) {
    const shortName = trimmed.slice(ADHOC_RECIPE_PREFIX.length);
    if (!ADHOC_SHORT_NAME_RE.test(shortName)) return null;
    const shortLower = shortName.toLowerCase();
    if (shortLower === "memory.md" || shortLower === "secrets.json") return null;
    return `${ADHOC_RECIPE_PREFIX}${shortName}`;
  }
  return RECIPE_SLUG_RE.test(trimmed) ? trimmed : null;
}

export function normalizeRecipeVersionForStorage(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RECIPE_VERSION_CHARS) return null;
  if (hasControlChar(trimmed)) return null;
  const m = RECIPE_VERSION_RE.exec(trimmed);
  if (m) {
    const n = Number(m[1]);
    return Number.isSafeInteger(n) && n >= 1 ? `v${n}` : null;
  }
  if (/^[1-9]\d*$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 1 ? `v${n}` : null;
  }
  return null;
}

export function normalizeRecipeDigestForStorage(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return SHA256_HEX_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function normalizeModelTierForStorage(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32 || hasControlChar(trimmed)) return null;
  return /^[a-z0-9._-]+$/i.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function parseScoreRecipeRef(raw: string): ParsedRecipeRefFields | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RECIPE_REF_CHARS) return null;
  if (hasControlChar(trimmed)) return null;
  for (const token of FORBIDDEN_PATH_TOKENS) {
    if (trimmed.includes(token)) return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith(ADHOC_RECIPE_PREFIX)) {
    const shortName = trimmed.slice(ADHOC_RECIPE_PREFIX.length);
    if (!ADHOC_SHORT_NAME_RE.test(shortName)) return null;
    if (shortName.toLowerCase() === "memory.md" || shortName.toLowerCase() === "secrets.json") {
      return null;
    }
    const normalized = `${ADHOC_RECIPE_PREFIX}${shortName}`;
    return {
      recipeRef: normalized,
      recipeId: normalized,
      recipeVersion: null,
      isAdhoc: true,
    };
  }
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0 || trimmed.indexOf("@", atIdx + 1) !== -1) return null;
  const slug = trimmed.slice(0, atIdx);
  const rawVer = trimmed.slice(atIdx + 1);
  if (!RECIPE_SLUG_RE.test(slug) || slug.toLowerCase().startsWith(ADHOC_RECIPE_PREFIX)) {
    return null;
  }
  const verMatch = RECIPE_VERSION_RE.exec(rawVer);
  if (!verMatch) return null;
  const verNum = Number(verMatch[1]);
  if (!Number.isSafeInteger(verNum) || verNum < 1) return null;
  const versionLabel = `v${verNum}`;
  return {
    recipeRef: `${slug}@${versionLabel}`,
    recipeId: slug,
    recipeVersion: versionLabel,
    isAdhoc: false,
  };
}

export function matchesRecipeSecretPattern(
  candidate: string,
  options?: { rejectRedactedMarker?: boolean },
): boolean {
  const redacted = redactSecrets(candidate);
  if (redacted !== candidate) {
    return true;
  }
  if (options?.rejectRedactedMarker && /\[REDACTED(?:_[A-Z]+)?\]/.test(candidate)) {
    return true;
  }
  for (const pattern of RECIPE_EXTRA_SECRET_PATTERNS) {
    if (pattern.test(candidate)) return true;
  }
  return false;
}

export function matchesRecipeSensitivePathPattern(candidate: string): boolean {
  for (const pattern of RECIPE_SENSITIVE_SYSTEM_PATH_PATTERNS) {
    if (pattern.test(candidate)) return true;
  }
  return false;
}

function matchesUnsafeCandidate(candidate: string): boolean {
  if (matchesRecipeSecretPattern(candidate, { rejectRedactedMarker: true })) {
    return true;
  }
  for (const pattern of SENSITIVE_PATH_OR_MEMORY_PATTERNS) {
    if (pattern.test(candidate)) return true;
  }
  return false;
}

export function decodePercentSegmentsTolerant(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment.replace(/%[0-9A-Fa-f]{2}/g, (byteSeq) => {
        try {
          return decodeURIComponent(byteSeq);
        } catch {
          return byteSeq;
        }
      });
    }
  });
}

function containsUnsafeTagContent(raw: string): boolean {
  if (matchesUnsafeCandidate(raw)) {
    return true;
  }
  if (raw.includes("%")) {
    let current = raw;
    for (let round = 0; round < 2; round += 1) {
      const decoded = decodePercentSegmentsTolerant(current);
      if (decoded === current) {
        break;
      }
      if (hasControlChar(decoded) || matchesUnsafeCandidate(decoded)) {
        return true;
      }
      current = decoded;
    }
  }
  return false;
}

export function sanitizeMissTags(rawTags: readonly string[]): SanitizedMissTagsResult {
  const deduped: string[] = [];
  const seen = new Set<string>();
  let droppedUnsafeCount = 0;
  let truncated = rawTags.length > MAX_RAW_MISS_TAGS_SCAN;
  const scanLimit = Math.min(rawTags.length, MAX_RAW_MISS_TAGS_SCAN);

  for (let i = 0; i < scanLimit; i += 1) {
    const rawItem = rawTags[i];
    if (typeof rawItem !== "string") continue;
    if (rawItem.length > MAX_RAW_MISS_TAG_SCAN_CHARS) {
      droppedUnsafeCount += 1;
      continue;
    }
    const collapsed = rawItem.replace(/\s+/g, " ").trim();
    if (!collapsed) continue;
    if (EMPTY_MISS_TOKENS.has(collapsed.toLowerCase())) continue;
    if (hasControlChar(collapsed) || containsUnsafeTagContent(collapsed)) {
      droppedUnsafeCount += 1;
      continue;
    }
    const bounded = truncateCodePoints(collapsed, MAX_MISS_TAG_CHARS).trim();
    if (!bounded) continue;
    if (bounded.length < collapsed.length) {
      truncated = true;
    }
    const dedupeKey = bounded.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (deduped.length >= MAX_MISS_TAGS) {
      truncated = true;
      break;
    }
    deduped.push(bounded);
  }

  return { tags: deduped, droppedUnsafeCount, truncated };
}

export function serializeMissTagsForStorage(tags: readonly string[]): string | null {
  return tags.length > 0 ? JSON.stringify(tags) : null;
}

export function parseMissTagsFromStorage(raw: unknown): string[] | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const sanitized = sanitizeMissTags(
      parsed.filter((item): item is string => typeof item === "string"),
    );
    return sanitized.tags.length > 0 ? sanitized.tags : null;
  } catch {
    return null;
  }
}

export function parseRecipeScoreLine(rawLine: string): RecipeScoreParseResult {
  if (typeof rawLine !== "string") return { ok: false, reason: "empty" };
  const line = rawLine.replace(/\r$/, "");
  if (!line.trim()) return { ok: false, reason: "empty" };
  if (line.length > MAX_SCORE_LINE_CHARS) return { ok: false, reason: "line_too_long" };
  if (hasControlChar(line)) return { ok: false, reason: "control_char" };

  const prefixMatch = SCORE_LINE_PREFIX_RE.exec(line);
  if (!prefixMatch || !prefixMatch[1]) {
    return { ok: false, reason: "missing_prefix" };
  }
  let body = prefixMatch[1].trim();
  const hasLeadingTick = /^[ \t]*(?:[-*][ \t]+)?`SCORE:/.test(line);
  if (hasLeadingTick && body.endsWith("`")) {
    body = body.slice(0, -1).trim();
  }

  const parts = body.split("|").map((part) => part.trim());
  if (parts.length !== 4) {
    return { ok: false, reason: "invalid_field_count" };
  }

  const recipeFields = parseScoreRecipeRef(parts[0]!);
  if (!recipeFields) {
    return { ok: false, reason: "invalid_recipe_ref" };
  }

  const outcomeRaw = parts[1]!.toLowerCase();
  if (!isRecipeReviewOutcome(outcomeRaw)) {
    return { ok: false, reason: "invalid_outcome" };
  }

  const scoreRaw = parts[2]!;
  if (!SCORE_INT_RE.test(scoreRaw)) {
    return { ok: false, reason: "invalid_score" };
  }
  const scoreValue = Number(scoreRaw);
  if (!Number.isInteger(scoreValue) || scoreValue < 0 || scoreValue > 100) {
    return { ok: false, reason: "invalid_score" };
  }

  const missMatch = MISS_FIELD_PREFIX_RE.exec(parts[3]!);
  if (!missMatch) {
    return { ok: false, reason: "invalid_miss_field" };
  }
  const rawMissBody = (missMatch[1] ?? "").trim();
  const rawMissTokens = EMPTY_MISS_TOKENS.has(rawMissBody.toLowerCase())
    ? []
    : rawMissBody.split(MISS_TAG_SPLIT_RE);
  const missResult = sanitizeMissTags(rawMissTokens);

  return {
    ok: true,
    score: {
      recipeRef: recipeFields.recipeRef,
      recipeId: recipeFields.recipeId,
      recipeVersion: recipeFields.recipeVersion,
      isAdhoc: recipeFields.isAdhoc,
      outcome: outcomeRaw,
      score: scoreValue,
      missTags: missResult.tags,
      droppedUnsafeTagCount: missResult.droppedUnsafeCount,
      truncated: missResult.truncated,
    },
  };
}

/**
 * Scans a bounded slice of text and returns the **last valid** `SCORE:` line.
 * Multi-line inputs resolve unambiguously to the final valid scoring line.
 */
export function extractLatestRecipeScore(text: string): ParsedRecipeScore | null {
  if (typeof text !== "string" || !text) return null;
  let bounded = text;
  if (text.length > MAX_SCORE_SCAN_CHARS) {
    const cutIdx = text.length - MAX_SCORE_SCAN_CHARS;
    bounded = text.slice(cutIdx);
    const prevChar = text[cutIdx - 1];
    if (prevChar !== "\n" && prevChar !== "\r") {
      const firstNewline = bounded.indexOf("\n");
      if (firstNewline === -1) return null;
      bounded = bounded.slice(firstNewline + 1);
    }
  }
  const lines = bounded.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.includes("SCORE:")) continue;
    const parsed = parseRecipeScoreLine(line);
    if (parsed.ok) {
      return parsed.score;
    }
  }
  return null;
}
