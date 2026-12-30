import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseCanonicalPrUrl, type CanonicalPrUrl } from "../shared/forge-links.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import { resolveHostRealCliBinary } from "./host-discovery.js";

const execFileAsync = promisify(execFile);

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_MAX_BUFFER = 256 * 1024;
const DEFAULT_ACTIVITY_PROBE_MAX_BUFFER = 4 * 1024 * 1024;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
// oxlint-disable-next-line no-control-regex -- reject whitespace and ASCII control chars in CLI repo args
const UNSAFE_CLI_ARG_RE = /[\s\x00-\x1f\x7f]/;

export type PrMergeProbeResult =
  | { state: "merged"; mergedAt: string | null; canonicalWebUrl: string }
  | { state: "open" | "closed" | "unknown"; canonicalWebUrl: string; error?: string };

export type PrStateProbeFn = (pr: CanonicalPrUrl) => Promise<PrMergeProbeResult>;

export type PrActivityEventKind = "none" | "ci_failed" | "changes_requested" | "new_comment";

export type PrActivityProbeResult =
  | {
      state: "open";
      canonicalWebUrl: string;
      activityKind: PrActivityEventKind;
      activityEvents: PrActivityEventKind[];
      digest: string;
      headSha: string | null;
      reviewDecision: string | null;
      failedChecks: string[];
      commentCount: number;
      reviewCount: number;
      latestActivityAt: string | null;
      summary: string;
    }
  | {
      state: "merged" | "closed" | "unknown";
      canonicalWebUrl: string;
      activityKind: "none";
      activityEvents: [];
      digest: null;
      mergedAt?: string | null;
      error?: string;
    };

export type PrActivityProbeFn = (pr: CanonicalPrUrl) => Promise<PrActivityProbeResult>;

const MAX_FAILED_CHECK_NAMES = 5;
const MAX_CHECK_NAME_LEN = 80;
const MAX_ACTIVITY_SUMMARY_LEN = 300;
const GH_FAILED_CHECK_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
]);
const GH_FAILED_STATUS_STATES = new Set(["FAILURE", "ERROR", "FAILED"]);
const GT_FAILED_CHECK_STATES = new Set([
  "failure",
  "error",
  "failed",
  "timed_out",
  "cancelled",
  "canceled",
]);
const DECISIVE_REVIEW_STATES = new Set(["CHANGES_REQUESTED", "APPROVED", "DISMISSED"]);

export type PrProbeExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer: number;
  },
) => Promise<{ stdout: string; stderr?: string }>;

export interface PrStateProberOptions {
  excludeDataDir?: string;
  ghBin?: string;
  gtBin?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  execFileFn?: PrProbeExecFileFn;
  resolveCliBinary?: (binaryName: "gh" | "gt") => string | null;
}

function sanitizeProbeError(err: unknown): string {
  let raw: string;
  if (err instanceof Error) {
    raw = err.message;
  } else if (typeof err === "string") {
    raw = err;
  } else {
    raw = String(err ?? "unknown error");
  }
  const singleLine = raw.replace(/\s+/g, " ").trim();
  const redacted = redactSecrets(singleLine);
  return redacted.slice(0, 200) || "unknown error";
}

function isSafeCliSegment(value: string): boolean {
  if (!value || value.startsWith("-")) {
    return false;
  }
  return !UNSAFE_CLI_ARG_RE.test(value);
}

function validatePrCliTarget(pr: CanonicalPrUrl): string | null {
  const numStr = String(pr.number);
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0 || !POSITIVE_INT_RE.test(numStr)) {
    return "Invalid PR number";
  }
  if (!isSafeCliSegment(pr.host) || !isSafeCliSegment(pr.repoPath)) {
    return "Unsafe PR host or repository path";
  }
  return null;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
): Promise<{ stdout: string; stderr?: string }> {
  return execFileAsync(file, [...args], {
    env: options.env,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
  });
}

function parseJsonObject(stdout: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeOptionalIso(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createPrStateProber(options?: PrStateProberOptions): PrStateProbeFn {
  const execFn = options?.execFileFn ?? defaultExecFile;
  const timeoutMs = Math.max(100, Math.min(30_000, options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  const maxBuffer = Math.max(1024, options?.maxBuffer ?? DEFAULT_PROBE_MAX_BUFFER);
  const resolveBin = (binaryName: "gh" | "gt"): string | null => {
    if (options?.resolveCliBinary) {
      return options.resolveCliBinary(binaryName);
    }
    return resolveHostRealCliBinary(binaryName, {
      explicitBin: binaryName === "gh" ? options?.ghBin : options?.gtBin,
      excludeDataDir: options?.excludeDataDir,
    });
  };

  return async (pr: CanonicalPrUrl): Promise<PrMergeProbeResult> => {
    if (pr.forgeKind !== "github" && pr.forgeKind !== "gitea") {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: `Unsupported forge: ${pr.forgeKind}`,
      };
    }

    const validationError = validatePrCliTarget(pr);
    if (validationError) {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: validationError,
      };
    }

    const binaryName: "gh" | "gt" = pr.forgeKind === "github" ? "gh" : "gt";
    const binPath = resolveBin(binaryName);
    if (!binPath) {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: `CLI binary '${binaryName}' not found`,
      };
    }

    const repoArg =
      pr.forgeKind === "github" && pr.host.toLowerCase() === "github.com"
        ? pr.repoPath
        : `${pr.host}/${pr.repoPath}`;
    if (!isSafeCliSegment(repoArg)) {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: "Unsafe repository argument",
      };
    }

    const args =
      pr.forgeKind === "github"
        ? ["pr", "view", String(pr.number), "--repo", repoArg, "--json", "state,mergedAt,url"]
        : [
            "pr",
            "view",
            String(pr.number),
            "--repo",
            repoArg,
            "--json",
            "state,merged,merged_at,url",
            "--no-input",
          ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
    };

    try {
      const { stdout } = await execFn(binPath, args, { env, timeout: timeoutMs, maxBuffer });
      const data = parseJsonObject(stdout);
      if (!data) {
        return {
          state: "unknown",
          canonicalWebUrl: pr.canonicalWebUrl,
          error: "Invalid JSON output",
        };
      }

      if (pr.forgeKind === "github") {
        const state = typeof data.state === "string" ? data.state.trim().toUpperCase() : "";
        if (state === "MERGED") {
          return {
            state: "merged",
            mergedAt: normalizeOptionalIso(data.mergedAt),
            canonicalWebUrl: pr.canonicalWebUrl,
          };
        }
        if (state === "OPEN") {
          return { state: "open", canonicalWebUrl: pr.canonicalWebUrl };
        }
        if (state === "CLOSED") {
          return { state: "closed", canonicalWebUrl: pr.canonicalWebUrl };
        }
        return {
          state: "unknown",
          canonicalWebUrl: pr.canonicalWebUrl,
          error: `Unexpected GitHub PR state: ${state || "missing"}`,
        };
      }

      const state = typeof data.state === "string" ? data.state.trim().toLowerCase() : "";
      if (data.merged === true) {
        return {
          state: "merged",
          mergedAt: normalizeOptionalIso(data.merged_at),
          canonicalWebUrl: pr.canonicalWebUrl,
        };
      }
      if (state === "open" && data.merged !== true) {
        return { state: "open", canonicalWebUrl: pr.canonicalWebUrl };
      }
      if (state === "closed" && data.merged === false) {
        return { state: "closed", canonicalWebUrl: pr.canonicalWebUrl };
      }
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: `Unexpected Gitea PR state: ${state || "missing"} (merged=${String(data.merged)})`,
      };
    } catch (err) {
      return {
        state: "unknown",
        canonicalWebUrl: pr.canonicalWebUrl,
        error: sanitizeProbeError(err),
      };
    }
  };
}

export async function probePrMergeState(
  pr: CanonicalPrUrl | string,
  options?: PrStateProberOptions,
): Promise<PrMergeProbeResult> {
  const parsed = typeof pr === "string" ? parseCanonicalPrUrl(pr) : pr;
  if (!parsed) {
    return {
      state: "unknown",
      canonicalWebUrl: typeof pr === "string" ? pr : "",
      error: "Invalid or unsupported PR URL",
    };
  }
  return createPrStateProber(options)(parsed);
}

function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function normalizeReviewState(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const upper = raw.trim().toUpperCase();
  if (upper === "REQUEST_CHANGES") return "CHANGES_REQUESTED";
  if (upper === "COMMENT") return "COMMENTED";
  return upper;
}

function sanitizeActivityText(raw: string, maxLen: number): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  return redactSecrets(singleLine).slice(0, maxLen);
}

function pickLaterIso(current: string | null, candidate: unknown): string | null {
  const normalized = normalizeOptionalIso(candidate);
  if (!normalized) return current;
  const candMs = Date.parse(normalized);
  if (!Number.isFinite(candMs)) return current;
  if (!current) return normalized;
  const currMs = Date.parse(current);
  if (!Number.isFinite(currMs) || candMs > currMs) {
    return normalized;
  }
  return current;
}

function extractEntryAuthorKey(entry: Record<string, unknown>): string | null {
  const candidates = [entry.author, entry.user];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) {
      return cand.trim().toLowerCase();
    }
    if (cand && typeof cand === "object" && !Array.isArray(cand)) {
      const login = (cand as Record<string, unknown>).login;
      if (typeof login === "string" && login.trim()) {
        return login.trim().toLowerCase();
      }
      const username = (cand as Record<string, unknown>).username;
      if (typeof username === "string" && username.trim()) {
        return username.trim().toLowerCase();
      }
    }
  }
  return null;
}

function extractGithubFailedChecks(rollup: unknown): {
  failedChecks: string[];
  latestCheckAt: string | null;
} {
  if (!Array.isArray(rollup)) {
    return { failedChecks: [], latestCheckAt: null };
  }
  const names = new Set<string>();
  let latestCheckAt: string | null = null;
  for (const item of rollup) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const conclusion =
      typeof rec.conclusion === "string" ? rec.conclusion.trim().toUpperCase() : "";
    const state = typeof rec.state === "string" ? rec.state.trim().toUpperCase() : "";
    const failed =
      GH_FAILED_CHECK_CONCLUSIONS.has(conclusion) || GH_FAILED_STATUS_STATES.has(state);
    if (!failed) continue;
    let rawName = "check";
    if (typeof rec.name === "string" && rec.name.trim()) {
      rawName = rec.name;
    } else if (typeof rec.context === "string" && rec.context.trim()) {
      rawName = rec.context;
    }
    const safeName = sanitizeActivityText(rawName, MAX_CHECK_NAME_LEN) || "check";
    names.add(safeName);
    latestCheckAt = pickLaterIso(latestCheckAt, rec.completedAt ?? rec.startedAt ?? rec.createdAt);
  }
  return {
    failedChecks: Array.from(names).sort(compareCodePoints),
    latestCheckAt,
  };
}

function extractGiteaFailedChecks(checks: unknown): {
  failedChecks: string[];
  latestCheckAt: string | null;
} {
  if (!Array.isArray(checks)) {
    return { failedChecks: [], latestCheckAt: null };
  }
  const names = new Set<string>();
  let latestCheckAt: string | null = null;
  for (const item of checks) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const state = typeof rec.state === "string" ? rec.state.trim().toLowerCase() : "";
    if (!GT_FAILED_CHECK_STATES.has(state)) continue;
    const rawName = typeof rec.name === "string" && rec.name.trim() ? rec.name : "check";
    const safeName = sanitizeActivityText(rawName, MAX_CHECK_NAME_LEN) || "check";
    names.add(safeName);
    latestCheckAt = pickLaterIso(latestCheckAt, rec.updated_at ?? rec.created_at);
  }
  return {
    failedChecks: Array.from(names).sort(compareCodePoints),
    latestCheckAt,
  };
}

function analyzeReviewsAndComments(params: {
  reviewDecisionRaw: unknown;
  reviewsRaw: unknown;
  commentsRaw: unknown;
}): {
  reviewDecision: string | null;
  changesRequested: boolean;
  commentCount: number;
  reviewCount: number;
  commentedReviewCount: number;
  latestCommentAt: string | null;
  latestReviewAt: string | null;
} {
  const normalizedDecision = normalizeReviewState(params.reviewDecisionRaw);
  const reviewDecision = normalizedDecision.length > 0 ? normalizedDecision : null;

  let commentCount = 0;
  let latestCommentAt: string | null = null;
  if (Array.isArray(params.commentsRaw)) {
    for (const item of params.commentsRaw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      commentCount += 1;
      latestCommentAt = pickLaterIso(
        latestCommentAt,
        rec.updatedAt ?? rec.updated_at ?? rec.createdAt ?? rec.created_at,
      );
    }
  }

  let reviewCount = 0;
  let commentedReviewCount = 0;
  let latestReviewAt: string | null = null;
  const latestDecisiveByAuthor = new Map<string, { state: string; tsMs: number; order: number }>();
  if (Array.isArray(params.reviewsRaw)) {
    let order = 0;
    for (const item of params.reviewsRaw) {
      order += 1;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const state = normalizeReviewState(rec.state);
      if (state === "PENDING") continue;
      reviewCount += 1;
      const tsCandidate =
        rec.submittedAt ??
        rec.submitted_at ??
        rec.updatedAt ??
        rec.updated_at ??
        rec.createdAt ??
        rec.created_at;
      latestReviewAt = pickLaterIso(latestReviewAt, tsCandidate);
      const bodyHasContent = typeof rec.body === "string" && rec.body.trim().length > 0;
      if (state === "COMMENTED" || (bodyHasContent && state !== "CHANGES_REQUESTED")) {
        commentedReviewCount += 1;
      }
      if (DECISIVE_REVIEW_STATES.has(state)) {
        const authorKey = extractEntryAuthorKey(rec) ?? `__anon_${order}`;
        const parsedMs =
          typeof tsCandidate === "string" && Number.isFinite(Date.parse(tsCandidate))
            ? Date.parse(tsCandidate)
            : Number.NaN;
        const prev = latestDecisiveByAuthor.get(authorKey);
        const shouldReplace =
          !prev ||
          (Number.isFinite(parsedMs) && Number.isFinite(prev.tsMs)
            ? parsedMs > prev.tsMs || (parsedMs === prev.tsMs && order > prev.order)
            : order > prev.order);
        if (shouldReplace) {
          latestDecisiveByAuthor.set(authorKey, { state, tsMs: parsedMs, order });
        }
      }
    }
  }

  let changesRequested = false;
  if (reviewDecision === "CHANGES_REQUESTED") {
    changesRequested = true;
  } else if (reviewDecision !== "APPROVED") {
    for (const entry of latestDecisiveByAuthor.values()) {
      if (entry.state === "CHANGES_REQUESTED") {
        changesRequested = true;
        break;
      }
    }
  }

  return {
    reviewDecision,
    changesRequested,
    commentCount,
    reviewCount,
    commentedReviewCount,
    latestCommentAt,
    latestReviewAt,
  };
}

function buildOpenPrActivityResult(params: {
  pr: CanonicalPrUrl;
  headSha: string | null;
  reviewDecision: string | null;
  changesRequested: boolean;
  failedChecks: string[];
  commentCount: number;
  reviewCount: number;
  commentedReviewCount: number;
  latestCommentAt: string | null;
  latestReviewAt: string | null;
  latestCheckAt: string | null;
}): Extract<PrActivityProbeResult, { state: "open" }> {
  const activityEvents: PrActivityEventKind[] = [];
  if (params.failedChecks.length > 0) {
    activityEvents.push("ci_failed");
  }
  if (params.changesRequested) {
    activityEvents.push("changes_requested");
  }
  if (params.commentCount > 0 || params.commentedReviewCount > 0) {
    activityEvents.push("new_comment");
  }
  const activityKind: PrActivityEventKind = activityEvents[0] ?? "none";

  let latestActivityAt: string | null = null;
  latestActivityAt = pickLaterIso(latestActivityAt, params.latestCheckAt);
  latestActivityAt = pickLaterIso(latestActivityAt, params.latestReviewAt);
  latestActivityAt = pickLaterIso(latestActivityAt, params.latestCommentAt);

  const normalizedHeadSha =
    params.headSha && params.headSha.trim().length > 0 ? params.headSha.trim().slice(0, 40) : null;
  const allFailedChecks = params.failedChecks;
  const digestPayload = [
    "v1",
    params.pr.canonicalKey,
    normalizedHeadSha ?? "",
    params.reviewDecision ?? "",
    params.changesRequested ? "1" : "0",
    allFailedChecks.join(","),
    String(params.commentCount),
    params.latestCommentAt ?? "",
    String(params.reviewCount),
    String(params.commentedReviewCount),
    params.latestReviewAt ?? "",
  ].join("|");
  const digest = crypto.createHash("sha256").update(digestPayload).digest("hex").slice(0, 16);

  const cappedChecks = allFailedChecks.slice(0, MAX_FAILED_CHECK_NAMES);
  const summaryParts: string[] = [];
  if (allFailedChecks.length > 0) {
    const extra =
      allFailedChecks.length > cappedChecks.length
        ? ` +${allFailedChecks.length - cappedChecks.length} more`
        : "";
    summaryParts.push(`CI failed: ${cappedChecks.join(", ")}${extra}`);
  }
  if (params.changesRequested) {
    summaryParts.push("changes requested");
  }
  if (params.commentCount > 0 || params.commentedReviewCount > 0) {
    summaryParts.push(`comments=${params.commentCount}, reviews=${params.reviewCount}`);
  }
  const rawSummary = summaryParts.length > 0 ? summaryParts.join("; ") : "no actionable activity";
  const summary = sanitizeActivityText(rawSummary, MAX_ACTIVITY_SUMMARY_LEN);

  return {
    state: "open",
    canonicalWebUrl: params.pr.canonicalWebUrl,
    activityKind,
    activityEvents,
    digest,
    headSha: normalizedHeadSha,
    reviewDecision: params.reviewDecision,
    failedChecks: cappedChecks,
    commentCount: params.commentCount,
    reviewCount: params.reviewCount,
    latestActivityAt,
    summary,
  };
}

async function fetchGiteaChecks(
  execFn: PrProbeExecFileFn,
  binPath: string,
  prNumber: number,
  repoArg: string,
  env: NodeJS.ProcessEnv,
  timeout: number,
  maxBuffer: number,
): Promise<unknown[] | null> {
  const args = [
    "pr",
    "checks",
    String(prNumber),
    "--repo",
    repoArg,
    "--json",
    "name,state,updated_at",
    "--no-input",
  ];
  let stdout: string;
  try {
    const res = await execFn(binPath, args, { env, timeout, maxBuffer });
    stdout = res.stdout;
  } catch (err) {
    const errObj = err as { code?: unknown; stdout?: unknown } | null;
    if (
      errObj &&
      (errObj.code === 1 || errObj.code === 8) &&
      typeof errObj.stdout === "string" &&
      errObj.stdout.trim().length > 0
    ) {
      stdout = errObj.stdout;
    } else {
      return null;
    }
  }
  try {
    const parsed = JSON.parse(stdout) as unknown;
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function createPrActivityProber(options?: PrStateProberOptions): PrActivityProbeFn {
  const execFn = options?.execFileFn ?? defaultExecFile;
  const timeoutMs = Math.max(100, Math.min(30_000, options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  const maxBuffer = Math.max(1024, options?.maxBuffer ?? DEFAULT_ACTIVITY_PROBE_MAX_BUFFER);
  const resolveBin = (binaryName: "gh" | "gt"): string | null => {
    if (options?.resolveCliBinary) {
      return options.resolveCliBinary(binaryName);
    }
    return resolveHostRealCliBinary(binaryName, {
      explicitBin: binaryName === "gh" ? options?.ghBin : options?.gtBin,
      excludeDataDir: options?.excludeDataDir,
    });
  };

  return async (pr: CanonicalPrUrl): Promise<PrActivityProbeResult> => {
    const inactive = (
      state: "merged" | "closed" | "unknown",
      extra?: { mergedAt?: string | null; error?: string },
    ): PrActivityProbeResult => ({
      state,
      canonicalWebUrl: pr.canonicalWebUrl,
      activityKind: "none",
      activityEvents: [],
      digest: null,
      ...(extra?.mergedAt !== undefined ? { mergedAt: extra.mergedAt } : {}),
      ...(extra?.error ? { error: extra.error } : {}),
    });

    if (pr.forgeKind !== "github" && pr.forgeKind !== "gitea") {
      return inactive("unknown", { error: `Unsupported forge: ${pr.forgeKind}` });
    }

    const validationError = validatePrCliTarget(pr);
    if (validationError) {
      return inactive("unknown", { error: validationError });
    }

    const binaryName: "gh" | "gt" = pr.forgeKind === "github" ? "gh" : "gt";
    const binPath = resolveBin(binaryName);
    if (!binPath) {
      return inactive("unknown", { error: `CLI binary '${binaryName}' not found` });
    }

    const repoArg =
      pr.forgeKind === "github" && pr.host.toLowerCase() === "github.com"
        ? pr.repoPath
        : `${pr.host}/${pr.repoPath}`;
    if (!isSafeCliSegment(repoArg)) {
      return inactive("unknown", { error: "Unsafe repository argument" });
    }

    const args =
      pr.forgeKind === "github"
        ? [
            "pr",
            "view",
            String(pr.number),
            "--repo",
            repoArg,
            "--json",
            "state,mergedAt,url,headRefOid,reviewDecision,statusCheckRollup,reviews,comments",
          ]
        : [
            "pr",
            "view",
            String(pr.number),
            "--repo",
            repoArg,
            "--json",
            "state,merged,merged_at,url,head_sha,review_decision,reviews,comments",
            "--no-input",
          ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GH_PROMPT_DISABLED: "1",
    };

    try {
      const { stdout } = await execFn(binPath, args, { env, timeout: timeoutMs, maxBuffer });
      const data = parseJsonObject(stdout);
      if (!data) {
        return inactive("unknown", { error: "Invalid JSON output" });
      }

      if (pr.forgeKind === "github") {
        const state = typeof data.state === "string" ? data.state.trim().toUpperCase() : "";
        if (state === "MERGED") {
          return inactive("merged", { mergedAt: normalizeOptionalIso(data.mergedAt) });
        }
        if (state === "CLOSED") {
          return inactive("closed");
        }
        if (state !== "OPEN") {
          return inactive("unknown", {
            error: `Unexpected GitHub PR state: ${state || "missing"}`,
          });
        }
        const { failedChecks, latestCheckAt } = extractGithubFailedChecks(data.statusCheckRollup);
        const rc = analyzeReviewsAndComments({
          reviewDecisionRaw: data.reviewDecision,
          reviewsRaw: data.reviews,
          commentsRaw: data.comments,
        });
        return buildOpenPrActivityResult({
          pr,
          headSha: typeof data.headRefOid === "string" ? data.headRefOid : null,
          ...rc,
          failedChecks,
          latestCheckAt,
        });
      }

      const state = typeof data.state === "string" ? data.state.trim().toLowerCase() : "";
      if (data.merged === true) {
        return inactive("merged", { mergedAt: normalizeOptionalIso(data.merged_at) });
      }
      if (state === "closed" && data.merged === false) {
        return inactive("closed");
      }
      if (!(state === "open" && data.merged !== true)) {
        return inactive("unknown", {
          error: `Unexpected Gitea PR state: ${state || "missing"} (merged=${String(data.merged)})`,
        });
      }

      const giteaChecksRaw = await fetchGiteaChecks(
        execFn,
        binPath,
        pr.number,
        repoArg,
        env,
        timeoutMs,
        maxBuffer,
      );
      const { failedChecks, latestCheckAt } = extractGiteaFailedChecks(giteaChecksRaw);
      const rc = analyzeReviewsAndComments({
        reviewDecisionRaw: data.review_decision,
        reviewsRaw: data.reviews,
        commentsRaw: data.comments,
      });
      return buildOpenPrActivityResult({
        pr,
        headSha: typeof data.head_sha === "string" ? data.head_sha : null,
        ...rc,
        failedChecks,
        latestCheckAt,
      });
    } catch (err) {
      return inactive("unknown", { error: sanitizeProbeError(err) });
    }
  };
}

export async function probePrActivityDigest(
  pr: CanonicalPrUrl | string,
  options?: PrStateProberOptions,
): Promise<PrActivityProbeResult> {
  const parsed = typeof pr === "string" ? parseCanonicalPrUrl(pr) : pr;
  if (!parsed) {
    return {
      state: "unknown",
      canonicalWebUrl: typeof pr === "string" ? pr : "",
      activityKind: "none",
      activityEvents: [],
      digest: null,
      error: "Invalid or unsupported PR URL",
    };
  }
  return createPrActivityProber(options)(parsed);
}
