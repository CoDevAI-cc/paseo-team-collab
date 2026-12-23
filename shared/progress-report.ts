import { z } from "zod";
import { BotIdSchema } from "./bots.js";
import { redactSecrets } from "./turn-classifier.js";

export const TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND = "team-collab-progress-report" as const;
export const TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION = 1 as const;
export const PROGRESS_REPORT_MAX_BYTES = 128 * 1024;
export const PROGRESS_REPORT_LATEST_FILENAME = "progress-latest.md" as const;
export const PROGRESS_REPORT_FILENAME_RE = /^progress-[a-z0-9][a-z0-9_-]{0,63}\.md$/;

export const PROGRESS_REPORT_LIMITS = {
  title: 18,
  statusLabel: 10,
  done: 26,
  current: 28,
  next: 24,
  pendingDecisionSummary: 40,
  items: 12,
} as const;

export const ProgressReportStatusToneSchema = z.enum([
  "neutral",
  "info",
  "success",
  "warning",
  "danger",
]);
export type ProgressReportStatusTone = z.infer<typeof ProgressReportStatusToneSchema>;

export function truncateProgressText(
  raw: string | null | undefined,
  maxCodePoints: number,
): string {
  if (typeof raw !== "string" || maxCodePoints <= 0) {
    return "";
  }
  const redacted = redactSecrets(raw);
  const cleaned = redacted.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return "";
  }
  const chars = Array.from(cleaned);
  if (chars.length <= maxCodePoints) {
    return cleaned;
  }
  if (maxCodePoints === 1) {
    return "…";
  }
  return `${chars.slice(0, maxCodePoints - 1).join("")}…`;
}

export function sanitizeProgressPrUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\r") || trimmed.includes("\n") || trimmed.includes("\0")) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return trimmed;
  } catch {
    return null;
  }
}

function formatUtcTimestampKey(nowMs: number): string {
  const d = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

export function sanitizeProgressReportKey(
  raw: string | null | undefined,
  nowMs = Date.now(),
): string {
  const fallback = formatUtcTimestampKey(nowMs);
  if (typeof raw !== "string") {
    return fallback;
  }
  let candidate = raw.trim().toLowerCase();
  if (candidate.startsWith("progress-")) {
    candidate = candidate.slice("progress-".length);
  }
  if (candidate.endsWith(".md")) {
    candidate = candidate.slice(0, -".md".length);
  }
  candidate = candidate
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[_-]+/, "")
    .replace(/[_-]+$/, "");
  if (!candidate || !/^[a-z0-9]/.test(candidate)) {
    return fallback;
  }
  const sliced = candidate.slice(0, 64).replace(/[_-]+$/, "");
  if (!sliced || !PROGRESS_REPORT_FILENAME_RE.test(`progress-${sliced}.md`)) {
    return "latest";
  }
  return sliced;
}

export function normalizeProgressReportFileName(raw: string | null | undefined): string {
  if (raw === undefined || raw === null) {
    return PROGRESS_REPORT_LATEST_FILENAME;
  }
  if (
    typeof raw !== "string" ||
    raw.includes("..") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("\0")
  ) {
    throw new Error("Invalid progress report filename");
  }
  const trimmed = raw.trim();
  if (!trimmed || !PROGRESS_REPORT_FILENAME_RE.test(trimmed)) {
    throw new Error(`Invalid progress report filename: ${trimmed}`);
  }
  return trimmed;
}

export const ProgressReportItemSchema = z.object({
  title: z.string().min(1),
  statusLabel: z.string().min(1),
  statusTone: ProgressReportStatusToneSchema.catch("info").default("info"),
  done: z.string().default(""),
  current: z.string().default(""),
  next: z.string().default(""),
  prLabel: z.string().nullable().optional().default(null),
  prUrl: z
    .string()
    .nullable()
    .optional()
    .transform((v) => sanitizeProgressPrUrl(v)),
  taskId: z.string().trim().min(1).max(64).nullable().optional().default(null),
});
export type ProgressReportItem = z.infer<typeof ProgressReportItemSchema>;

export const ProgressReportTimelineCardDataSchema = z.object({
  botId: BotIdSchema,
  reportKey: z.string().trim().min(1).max(64),
  fileName: z.string().regex(PROGRESS_REPORT_FILENAME_RE),
  title: z.string().min(1),
  generatedAt: z.string().min(1),
  pendingDecisionCount: z.number().int().nonnegative().default(0),
  pendingDecisionSummary: z.string().nullable().optional().default(null),
  items: z.array(ProgressReportItemSchema).max(PROGRESS_REPORT_LIMITS.items),
});
export type ProgressReportTimelineCardData = z.infer<typeof ProgressReportTimelineCardDataSchema>;

export const ProgressReportItemInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  statusLabel: z.string().trim().min(1).max(80),
  statusTone: ProgressReportStatusToneSchema.optional().default("info"),
  done: z.string().max(400).optional().default(""),
  current: z.string().max(400).optional().default(""),
  next: z.string().max(400).optional().default(""),
  prLabel: z.string().trim().max(80).nullable().optional(),
  prUrl: z.string().max(2048).nullable().optional(),
  taskId: z.string().trim().min(1).max(64).nullable().optional(),
});
export type ProgressReportItemInput = z.input<typeof ProgressReportItemInputSchema>;

export const BotReportProgressToolInputSchema = z.object({
  reportKey: z.string().trim().min(1).max(64).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  pendingDecisionCount: z.number().int().min(0).max(999).optional().default(0),
  pendingDecisionSummary: z.string().trim().max(400).nullable().optional(),
  items: z.array(ProgressReportItemInputSchema).min(1).max(50),
  verificationSummary: z.string().max(8000).optional(),
  upcomingPlan: z.string().max(8000).optional(),
  markdown: z.string().optional(),
});
export type BotReportProgressToolInput = z.input<typeof BotReportProgressToolInputSchema>;

export interface BuildProgressReportCardDataInput {
  botId: string;
  reportKey: string;
  fileName: string;
  title?: string | null;
  generatedAt: string;
  pendingDecisionCount?: number;
  pendingDecisionSummary?: string | null;
  items: readonly ProgressReportItemInput[];
}

export function buildProgressReportTimelineCardData(
  input: BuildProgressReportCardDataInput,
): ProgressReportTimelineCardData {
  const safeKey = sanitizeProgressReportKey(input.reportKey);
  const safeFileName = normalizeProgressReportFileName(input.fileName);
  const rawTitle = input.title?.trim() || "进展报告";
  const normalizedTitle =
    truncateProgressText(rawTitle, PROGRESS_REPORT_LIMITS.title) || "进展报告";
  const pendingCount =
    typeof input.pendingDecisionCount === "number" && Number.isFinite(input.pendingDecisionCount)
      ? Math.max(0, Math.trunc(input.pendingDecisionCount))
      : 0;
  const pendingSummary = truncateProgressText(
    input.pendingDecisionSummary,
    PROGRESS_REPORT_LIMITS.pendingDecisionSummary,
  );

  const normalizedItems = input.items.slice(0, PROGRESS_REPORT_LIMITS.items).map((item) => {
    const safePrUrl = sanitizeProgressPrUrl(item.prUrl);
    const prLabelText = safePrUrl ? truncateProgressText(item.prLabel || "PR", 16) : null;
    const itemTitle = truncateProgressText(item.title, PROGRESS_REPORT_LIMITS.title) || "-";
    const statusLabel =
      truncateProgressText(item.statusLabel, PROGRESS_REPORT_LIMITS.statusLabel) || "-";
    return {
      title: itemTitle,
      statusLabel,
      statusTone: item.statusTone ?? "info",
      done: truncateProgressText(item.done, PROGRESS_REPORT_LIMITS.done),
      current: truncateProgressText(item.current, PROGRESS_REPORT_LIMITS.current),
      next: truncateProgressText(item.next, PROGRESS_REPORT_LIMITS.next),
      prLabel: prLabelText || null,
      prUrl: safePrUrl,
      taskId: item.taskId?.trim() || null,
    };
  });

  return ProgressReportTimelineCardDataSchema.parse({
    botId: input.botId,
    reportKey: safeKey,
    fileName: safeFileName,
    title: normalizedTitle,
    generatedAt: input.generatedAt,
    pendingDecisionCount: pendingCount,
    pendingDecisionSummary: pendingSummary || null,
    items: normalizedItems,
  });
}
