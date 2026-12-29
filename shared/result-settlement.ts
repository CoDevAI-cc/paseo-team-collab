import {
  redactSecrets,
  stripMarkdownToPlainText,
  truncateCodePoints,
  TURN_PREVIEW_LIMIT,
} from "./turn-classifier.js";

export const OVERFLOW_DIR_NAME = "result-overflow";

export const SAFE_OVERFLOW_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.md$/;

const OVERFLOW_POINTER_RE =
  /\.\.\.\[truncated(?:\s+\((\d+)\s+chars\))?\s*·\s*full output:\s*result-overflow\/([^\]\s]+)\]\s*$/;

const DEFAULT_TRUNCATED_SUFFIX = "\n...[truncated]";
const DEGRADED_TRUNCATED_SUFFIX = "\n...[truncated; overflow unavailable]";
const TRUNCATED_MARKER_END_RE =
  /\.\.\.\[truncated(?:;\s*overflow unavailable|\s+\(\d+\s+chars\)\s*·\s*full output:\s*result-overflow\/[^\]\s]+)?\]\s*$/;

export function hasTruncatedResultMarker(text: string | null | undefined): boolean {
  if (typeof text !== "string" || !text) {
    return false;
  }
  return TRUNCATED_MARKER_END_RE.test(text);
}

export const RESULT_SURFACE_LIMITS = {
  turnPreview: TURN_PREVIEW_LIMIT,
  delegationSummary: 6000,
  dispatchRecordSummary: 2000,
  dispatchCallbackSummary: 1200,
  triggerRunSummary: 400,
  triggerEventSummary: 240,
  delegationListSnippet: 140,
} as const;

export type ResultSurface = keyof typeof RESULT_SURFACE_LIMITS;

export interface ResultTextCandidates {
  assistantText?: string | null;
  resultText?: string | null;
  resultSummary?: string | null;
  errorMessage?: string | null;
}

export interface ResolveResultTextOptions {
  preferError?: boolean;
}

export interface ParsedOverflowPointer {
  fileName: string;
  relativePath: string;
  originalChars: number | null;
}

export interface SettleResultTextOptions {
  surface: ResultSurface;
  maxChars?: number;
  stripMarkdown?: boolean;
  singleLine?: boolean;
  overflowPointer?: string | null;
  overflowDegraded?: boolean;
}

interface SurfaceDefaults {
  stripMarkdown: boolean;
  singleLine: boolean;
  unit: "chars" | "codePoints";
  appendTruncatedMarker: boolean;
}

const SURFACE_DEFAULTS: Readonly<Record<ResultSurface, SurfaceDefaults>> = {
  turnPreview: {
    stripMarkdown: true,
    singleLine: true,
    unit: "codePoints",
    appendTruncatedMarker: false,
  },
  delegationSummary: {
    stripMarkdown: false,
    singleLine: false,
    unit: "chars",
    appendTruncatedMarker: true,
  },
  dispatchRecordSummary: {
    stripMarkdown: false,
    singleLine: false,
    unit: "chars",
    appendTruncatedMarker: false,
  },
  dispatchCallbackSummary: {
    stripMarkdown: false,
    singleLine: false,
    unit: "chars",
    appendTruncatedMarker: false,
  },
  triggerRunSummary: {
    stripMarkdown: false,
    singleLine: true,
    unit: "codePoints",
    appendTruncatedMarker: false,
  },
  triggerEventSummary: {
    stripMarkdown: false,
    singleLine: true,
    unit: "chars",
    appendTruncatedMarker: false,
  },
  delegationListSnippet: {
    stripMarkdown: false,
    singleLine: true,
    unit: "chars",
    appendTruncatedMarker: false,
  },
};

function nonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return value.trim().length > 0 ? value : null;
}

/**
 * Single canonical field precedence for settled turn/delegation text.
 * Default order: assistantText > resultText > resultSummary > errorMessage.
 * When preferError is true (e.g. failed scheduled runs), errorMessage wins first.
 */
export function resolveResultText(
  candidates: ResultTextCandidates,
  options?: ResolveResultTextOptions,
): string | null {
  const ordered = options?.preferError
    ? [
        candidates.errorMessage,
        candidates.assistantText,
        candidates.resultText,
        candidates.resultSummary,
      ]
    : [
        candidates.assistantText,
        candidates.resultText,
        candidates.resultSummary,
        candidates.errorMessage,
      ];
  return ordered.map(nonEmptyString).find((value) => value !== null) ?? null;
}

export function isSafeOverflowFileName(fileName: string): boolean {
  if (!fileName || fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
    return false;
  }
  return SAFE_OVERFLOW_FILE_RE.test(fileName);
}

export function formatOverflowPointer(fileName: string, originalChars: number): string {
  const safeCount = Math.max(0, Math.floor(originalChars));
  return `\n\n...[truncated (${safeCount} chars) · full output: ${OVERFLOW_DIR_NAME}/${fileName}]`;
}

export function parseOverflowPointer(
  text: string | null | undefined,
): ParsedOverflowPointer | null {
  if (typeof text !== "string" || !text) {
    return null;
  }
  const match = OVERFLOW_POINTER_RE.exec(text);
  if (!match) {
    return null;
  }
  const fileName = match[2] ?? "";
  if (!isSafeOverflowFileName(fileName)) {
    return null;
  }
  const rawChars = match[1];
  const originalChars = rawChars ? Number.parseInt(rawChars, 10) : null;
  return {
    fileName,
    relativePath: `${OVERFLOW_DIR_NAME}/${fileName}`,
    originalChars:
      typeof originalChars === "number" && Number.isFinite(originalChars) ? originalChars : null,
  };
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (maxLen <= 0) {
    return "";
  }
  if (text.length <= maxLen) {
    return text;
  }
  const sliced = text.slice(0, maxLen);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return sliced.slice(0, -1);
  }
  return sliced;
}

/**
 * Redacts secrets on the full text before any Markdown stripping, whitespace
 * collapsing, truncation, or overflow pointer attachment.
 */
export function settleResultText(
  raw: string | null | undefined,
  options: SettleResultTextOptions,
): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const defaults = SURFACE_DEFAULTS[options.surface];
  const limit = options.maxChars ?? RESULT_SURFACE_LIMITS[options.surface];
  const stripMarkdown = options.stripMarkdown ?? defaults.stripMarkdown;
  const singleLine = options.singleLine ?? defaults.singleLine;

  const redacted = redactSecrets(raw);
  let cleaned: string;
  if (stripMarkdown) {
    cleaned = stripMarkdownToPlainText(redacted);
  } else if (singleLine) {
    cleaned = redacted.replace(/\s+/g, " ").trim();
  } else {
    cleaned = redacted.trim();
  }
  if (!cleaned) {
    return null;
  }

  if (limit <= 0) {
    return "";
  }

  if (options.overflowPointer) {
    if (cleaned.length <= limit) {
      return cleaned;
    }
    const pointer = options.overflowPointer;
    if (pointer.length >= limit) {
      return sliceUtf16Safe(pointer, limit);
    }
    return `${sliceUtf16Safe(cleaned, limit - pointer.length)}${pointer}`;
  }

  if (defaults.unit === "codePoints") {
    return truncateCodePoints(cleaned, limit);
  }

  if (cleaned.length <= limit) {
    return cleaned;
  }

  if (options.overflowDegraded) {
    if (DEGRADED_TRUNCATED_SUFFIX.length >= limit) {
      return sliceUtf16Safe(cleaned, limit);
    }
    return `${sliceUtf16Safe(cleaned, limit - DEGRADED_TRUNCATED_SUFFIX.length)}${DEGRADED_TRUNCATED_SUFFIX}`;
  }

  if (defaults.appendTruncatedMarker) {
    if (DEFAULT_TRUNCATED_SUFFIX.length >= limit) {
      return sliceUtf16Safe(cleaned, limit);
    }
    return `${sliceUtf16Safe(cleaned, limit - DEFAULT_TRUNCATED_SUFFIX.length)}${DEFAULT_TRUNCATED_SUFFIX}`;
  }

  return sliceUtf16Safe(cleaned, limit);
}
