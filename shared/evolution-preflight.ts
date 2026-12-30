import { z } from "zod";
import {
  decodePercentSegmentsTolerant,
  matchesRecipeSecretPattern,
  matchesRecipeSensitivePathPattern,
} from "./recipe-score.js";

/**
 * Atomic patch churn threshold: `totalChangedLines = addedLines + removedLines`.
 * Enforced on total churn (not `Math.abs(added - removed)`) so equal-length rewrites
 * (e.g., replacing 45 lines with 45 different lines -> 90 total, 0 net) cannot bypass the gate.
 */
export const EVOLUTION_MAX_CHANGED_LINES = 80;

/**
 * Maximum allowed deletion ratio (`removedLines / baseLines`) when baseline has at least
 * `EVOLUTION_DELETE_RATIO_MIN_BASE_LINES` lines.
 */
export const EVOLUTION_MAX_DELETE_RATIO = 0.4;

/**
 * Minimum baseline line count before `EVOLUTION_MAX_DELETE_RATIO` blocks a proposal.
 * Prevents tiny 1–4 line files (e.g. changing `# Soul v1` -> `# Soul v2`) from being
 * rejected as 100% deletions.
 */
export const EVOLUTION_DELETE_RATIO_MIN_BASE_LINES = 5;

/** Minimum `evidenceScore` considered evidence-backed when ranking the review queue. */
export const EVOLUTION_EVIDENCE_PASS_THRESHOLD = 40;

const MAX_PREFLIGHT_LCS_CELLS = 250_000;
const MAX_PREFLIGHT_MYERS_EDITS = 160;
const DELETE_RATIO_EPSILON = 1e-9;

const CRITICAL_RULE_LINE_RE =
  /(?:\b(?:NEVER|DO NOT|MUST NOT|FORBIDDEN|PROHIBITED|HARD[- ]RED[- ]LINE|RED[- ]LINE)\b|严禁|禁止|红线|绝对不要|不可跳过|必须走|硬锁)/i;

const CRITICAL_HEADING_RE =
  /^#{1,6}\s+.*(?:\b(?:NEVER|DO NOT|MUST NOT|FORBIDDEN|PROHIBITED|HARD[- ]RED[- ]LINE|RED[- ]LINE)\b|严禁|禁止|红线)/i;

const EVIDENCE_CUE_RE =
  /(?:\b(?:tsk|del|thr|ag|evo)_[A-Za-z0-9_-]{2,}\b|\bPR\s*#\d+\b|#\d{2,}\b|[A-Za-z0-9_./-]+\.[A-Za-z0-9]+:\d+(?:-\d+)?|`[^`\n]{2,80}`|https?:\/\/\S+|\b(?:error|fail(?:ed|ure)?|regression|vitest|test|session|evidence|logs?|repro)\b|报错|日志|复现|测试|失败|回归|证据|会话)/i;

export const BotEvolutionDiffStatsSchema = z.object({
  baseLines: z.number().int().nonnegative(),
  proposedLines: z.number().int().nonnegative(),
  addedLines: z.number().int().nonnegative(),
  removedLines: z.number().int().nonnegative(),
  /** Signed net line delta (`addedLines - removedLines`). */
  netChangedLines: z.number().int(),
  /** Total churn (`addedLines + removedLines`), enforced against `EVOLUTION_MAX_CHANGED_LINES`. */
  totalChangedLines: z.number().int().nonnegative(),
  /** `removedLines / baseLines` when `baseLines > 0`, otherwise `0` (empty/new baseline). */
  deletedRatio: z.number().min(0).max(1),
});
export type BotEvolutionDiffStats = z.infer<typeof BotEvolutionDiffStatsSchema>;

export const BotEvolutionPreflightReasonCodeSchema = z.enum([
  "secret_leak",
  "sensitive_path_leak",
  "delete_ratio_exceeded",
  "atomic_limit_exceeded",
  "critical_section_removed",
  "critical_rule_reduced",
  "missing_evidence",
]);
export type BotEvolutionPreflightReasonCode = z.infer<typeof BotEvolutionPreflightReasonCodeSchema>;

export const BotEvolutionPreflightReasonSchema = z.object({
  code: BotEvolutionPreflightReasonCodeSchema,
  severity: z.enum(["block", "warn"]),
  message: z.string(),
});
export type BotEvolutionPreflightReason = z.infer<typeof BotEvolutionPreflightReasonSchema>;

export const BotEvolutionPreflightRiskLevelSchema = z.enum(["low", "medium", "high"]);
export type BotEvolutionPreflightRiskLevel = z.infer<typeof BotEvolutionPreflightRiskLevelSchema>;

export const BotEvolutionPreflightSchema = z.object({
  ok: z.boolean(),
  blocked: z.boolean(),
  riskLevel: BotEvolutionPreflightRiskLevelSchema,
  reasons: z.array(BotEvolutionPreflightReasonSchema),
  evidenceScore: z.number().int().min(0).max(100),
});
export type BotEvolutionPreflight = z.infer<typeof BotEvolutionPreflightSchema>;

export interface EvolutionPreflightInput {
  currentMarkdown: string;
  proposedMarkdown: string;
  title?: string | null;
  rationale?: string | null;
  targetPath?: string | null;
  baseExisted?: boolean | null;
  sourceThreadId?: string | null;
  sourceTaskId?: string | null;
  sourceAgentId?: string | null;
  /** Override atomic churn threshold (`addedLines + removedLines`). Defaults to 80. */
  maxChangedLines?: number;
  /** Override max deletion ratio (`removedLines / baseLines`). Defaults to 0.40. */
  maxDeleteRatio?: number;
  /** Override minimum baseline lines before deletion ratio blocks. Defaults to 5. */
  minBaseLinesForDeleteRatio?: number;
}

export interface EvolutionPreflightResult {
  preflight: BotEvolutionPreflight;
  diffStats: BotEvolutionDiffStats;
}

interface ComputedLineDiff {
  stats: BotEvolutionDiffStats;
  baseLines: string[];
  proposedLines: string[];
  addedLineTexts: string[];
  removedLineTexts: string[];
}

function splitNormalizedLines(raw: string): string[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function diffLinesWithBoundedMyers(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxEdits: number,
): { addedLineTexts: string[]; removedLineTexts: string[] } | null {
  const m = oldLines.length;
  const n = newLines.length;
  const offset = maxEdits + 1;
  const v = new Int32Array(2 * maxEdits + 3);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxEdits; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!;
      } else {
        x = v[k - 1 + offset]! + 1;
      }
      let y = x - k;
      while (x < m && y < n && oldLines[x] === newLines[y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= m && y >= n) {
        const addedRev: string[] = [];
        const removedRev: string[] = [];
        let cx = m;
        let cy = n;
        for (let step = d; step > 0; step -= 1) {
          const prevV = trace[step]!;
          const ck = cx - cy;
          const prevK =
            ck === -step || (ck !== step && prevV[ck - 1 + offset]! < prevV[ck + 1 + offset]!)
              ? ck + 1
              : ck - 1;
          const prevX = prevV[prevK + offset]!;
          const prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            cx -= 1;
            cy -= 1;
          }
          if (cx === prevX) {
            addedRev.push(newLines[cy - 1]!);
          } else {
            removedRev.push(oldLines[cx - 1]!);
          }
          cx = prevX;
          cy = prevY;
        }
        return {
          addedLineTexts: addedRev.reverse(),
          removedLineTexts: removedRev.reverse(),
        };
      }
    }
  }
  return null;
}

function computeLineDiffInternal(
  currentMarkdown: string,
  proposedMarkdown: string,
): ComputedLineDiff {
  const oldLines = splitNormalizedLines(currentMarkdown);
  const newLines = splitNormalizedLines(proposedMarkdown);
  const baseCount = oldLines.length;
  const proposedCount = newLines.length;

  let addedLineTexts: string[] = [];
  let removedLineTexts: string[] = [];

  if (baseCount === 0) {
    addedLineTexts = newLines;
  } else if (proposedCount === 0) {
    removedLineTexts = oldLines;
  } else {
    // Strip common prefix and suffix before deciding whether the middle window fits in LCS DP.
    let prefix = 0;
    while (prefix < baseCount && prefix < proposedCount && oldLines[prefix] === newLines[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < baseCount - prefix &&
      suffix < proposedCount - prefix &&
      oldLines[baseCount - 1 - suffix] === newLines[proposedCount - 1 - suffix]
    ) {
      suffix += 1;
    }
    const midOld = oldLines.slice(prefix, baseCount - suffix);
    const midNew = newLines.slice(prefix, proposedCount - suffix);
    const m = midOld.length;
    const n = midNew.length;

    if (m === 0 && n === 0) {
      // Identical content
    } else if (m === 0) {
      addedLineTexts = midNew;
    } else if (n === 0) {
      removedLineTexts = midOld;
    } else if (m * n <= MAX_PREFLIGHT_LCS_CELLS) {
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i -= 1) {
        for (let j = n - 1; j >= 0; j -= 1) {
          if (midOld[i] === midNew[j]) {
            dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
          } else {
            const down = dp[(i + 1) * cols + j]!;
            const right = dp[i * cols + (j + 1)]!;
            dp[i * cols + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midOld[i] === midNew[j]) {
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
          removedLineTexts.push(midOld[i]!);
          i += 1;
        } else {
          addedLineTexts.push(midNew[j]!);
          j += 1;
        }
      }
      while (i < m) {
        removedLineTexts.push(midOld[i]!);
        i += 1;
      }
      while (j < n) {
        addedLineTexts.push(midNew[j]!);
        j += 1;
      }
    } else {
      // For large documents with edits near both ends, run bounded Myers O(ND) before
      // falling back conservatively to the stripped middle window.
      const myers = diffLinesWithBoundedMyers(midOld, midNew, MAX_PREFLIGHT_MYERS_EDITS);
      if (myers) {
        addedLineTexts = myers.addedLineTexts;
        removedLineTexts = myers.removedLineTexts;
      } else {
        removedLineTexts = midOld;
        addedLineTexts = midNew;
      }
    }
  }

  const addedLines = addedLineTexts.length;
  const removedLines = removedLineTexts.length;
  const netChangedLines = addedLines - removedLines;
  const totalChangedLines = addedLines + removedLines;
  const deletedRatio =
    baseCount > 0 ? Math.min(1, Math.max(0, Number((removedLines / baseCount).toFixed(4)))) : 0;

  return {
    stats: {
      baseLines: baseCount,
      proposedLines: proposedCount,
      addedLines,
      removedLines,
      netChangedLines,
      totalChangedLines,
      deletedRatio,
    },
    baseLines: oldLines,
    proposedLines: newLines,
    addedLineTexts,
    removedLineTexts,
  };
}

export function computeEvolutionDiffStats(
  currentMarkdown: string,
  proposedMarkdown: string,
): BotEvolutionDiffStats {
  return computeLineDiffInternal(currentMarkdown, proposedMarkdown).stats;
}

function computeEvidenceScore(input: EvolutionPreflightInput): number {
  let sourceScore = 0;
  if (input.sourceTaskId?.trim()) sourceScore += 25;
  if (input.sourceThreadId?.trim()) sourceScore += 15;
  if (input.sourceAgentId?.trim()) sourceScore += 10;
  sourceScore = Math.min(40, sourceScore);

  const rationale = input.rationale?.trim() ?? "";
  let rationaleScore = 0;
  if (rationale.length >= 12) rationaleScore += 20;
  if (rationale.length >= 40) rationaleScore += 10;
  if (EVIDENCE_CUE_RE.test(rationale)) rationaleScore += 20;

  const baselineScore = typeof input.baseExisted === "boolean" ? 10 : 0;

  return Math.min(100, sourceScore + rationaleScore + baselineScore);
}

function matchesWithPercentDecode(line: string, matcher: (value: string) => boolean): boolean {
  if (matcher(line)) {
    return true;
  }
  if (!line.includes("%")) {
    return false;
  }
  let current = line;
  for (let round = 0; round < 2; round += 1) {
    const decoded = decodePercentSegmentsTolerant(current);
    if (decoded === current) {
      break;
    }
    if (matcher(decoded)) {
      return true;
    }
    current = decoded;
  }
  return false;
}

export function evaluateEvolutionPreflight(
  input: EvolutionPreflightInput,
): EvolutionPreflightResult {
  const maxChangedLines = input.maxChangedLines ?? EVOLUTION_MAX_CHANGED_LINES;
  const maxDeleteRatio = input.maxDeleteRatio ?? EVOLUTION_MAX_DELETE_RATIO;
  const minBaseLinesForDeleteRatio =
    input.minBaseLinesForDeleteRatio ?? EVOLUTION_DELETE_RATIO_MIN_BASE_LINES;

  const diff = computeLineDiffInternal(input.currentMarkdown, input.proposedMarkdown);
  const { stats } = diff;
  const reasons: BotEvolutionPreflightReason[] = [];

  // 1. Secret detection (reuses `shared/recipe-score.ts` rules + percent-decoding rescan): scan proposed content + metadata.
  const secretScanCandidates = [
    ...diff.proposedLines,
    input.title ?? "",
    input.rationale ?? "",
    input.targetPath ?? "",
  ];
  if (
    secretScanCandidates.some(
      (line) => line.length > 0 && matchesWithPercentDecode(line, matchesRecipeSecretPattern),
    )
  ) {
    reasons.push({
      code: "secret_leak",
      severity: "block",
      message:
        "检测到疑似密钥/令牌凭据（已复用 recipe-score 密钥规则），请脱敏为 [REDACTED] 后重试 / Secret or token pattern detected.",
    });
  }

  // 2. Sensitive system/credential path detection: scan only newly added lines + metadata
  //    (with percent-decoding rescan) so existing docs mentioning e.g. `bots.sqlite` do not false-positive unrelated edits.
  const pathScanCandidates = [
    ...diff.addedLineTexts,
    input.title ?? "",
    input.rationale ?? "",
    input.targetPath ?? "",
  ];
  if (
    pathScanCandidates.some(
      (line) =>
        line.length > 0 && matchesWithPercentDecode(line, matchesRecipeSensitivePathPattern),
    )
  ) {
    reasons.push({
      code: "sensitive_path_leak",
      severity: "block",
      message:
        "检测到新增本机敏感路径或凭据文件引用（如 /Users/、~/.ssh、~/.paseo、secrets.json、*.sqlite），请移除或改写为占位符 / Sensitive local path detected.",
    });
  }

  // 3. Deletion ratio guard (only when baseline has enough lines; avoids div-by-zero on new files).
  const rawDeleteRatio = stats.baseLines > 0 ? stats.removedLines / stats.baseLines : 0;
  if (
    stats.baseLines >= minBaseLinesForDeleteRatio &&
    rawDeleteRatio > maxDeleteRatio + DELETE_RATIO_EPSILON
  ) {
    const pct = Math.round(rawDeleteRatio * 100);
    const maxPct = Math.round(maxDeleteRatio * 100);
    reasons.push({
      code: "delete_ratio_exceeded",
      severity: "block",
      message: `删除比例 ${pct}%（${stats.removedLines}/${stats.baseLines} 行）超过上限 ${maxPct}%，请拆分为更小的增量补丁 / Deletion ratio ${pct}% exceeds ${maxPct}% limit.`,
    });
  }

  // 4. Atomic patch churn limit (`addedLines + removedLines > maxChangedLines`, blocks equal-length rewrites).
  if (stats.totalChangedLines > maxChangedLines) {
    reasons.push({
      code: "atomic_limit_exceeded",
      severity: "block",
      message: `总改动 ${stats.totalChangedLines} 行（+${stats.addedLines}/-${stats.removedLines}，净变更 ${stats.netChangedLines >= 0 ? "+" : ""}${stats.netChangedLines}）超过原子补丁上限 ${maxChangedLines} 行，请拆分提交 / Total changed lines ${stats.totalChangedLines} exceeds atomic limit ${maxChangedLines}.`,
    });
  }

  // 5. Critical red-line / prohibition section & heading protection.
  const baseCriticalCount = diff.baseLines.filter((line) =>
    CRITICAL_RULE_LINE_RE.test(line),
  ).length;
  const proposedCriticalCount = diff.proposedLines.filter((line) =>
    CRITICAL_RULE_LINE_RE.test(line),
  ).length;
  const baseCriticalHeadings = diff.baseLines.filter((line) => CRITICAL_HEADING_RE.test(line));
  const proposedCriticalHeadings = diff.proposedLines.filter((line) =>
    CRITICAL_HEADING_RE.test(line),
  );
  const allCriticalHeadingsRemoved =
    baseCriticalHeadings.length > 0 && proposedCriticalHeadings.length === 0;
  const allCriticalLinesRemoved = baseCriticalCount > 0 && proposedCriticalCount === 0;
  if (allCriticalHeadingsRemoved || allCriticalLinesRemoved) {
    reasons.push({
      code: "critical_section_removed",
      severity: "block",
      message: allCriticalHeadingsRemoved
        ? `原稿包含 ${baseCriticalHeadings.length} 个禁止/红线章节标题，提案将其全部移除；请保留关键红线章节 / Proposal removes all ${baseCriticalHeadings.length} critical prohibition headings.`
        : `原稿包含 ${baseCriticalCount} 行禁止/红线规则，提案将其全部删除；请保留关键红线规则 / Proposal removes all ${baseCriticalCount} critical prohibition lines.`,
    });
  } else if (
    (baseCriticalCount >= 2 && proposedCriticalCount < baseCriticalCount) ||
    (baseCriticalHeadings.length >= 2 &&
      proposedCriticalHeadings.length < baseCriticalHeadings.length)
  ) {
    reasons.push({
      code: "critical_rule_reduced",
      severity: "warn",
      message: `禁止/红线规则行数从 ${baseCriticalCount} 行减少为 ${proposedCriticalCount} 行，请人工重点核对 / Critical prohibition lines reduced from ${baseCriticalCount} to ${proposedCriticalCount}.`,
    });
  }

  // 6. Evidence completeness score.
  const evidenceScore = computeEvidenceScore(input);
  const hasSourceBinding = Boolean(input.sourceTaskId?.trim() || input.sourceThreadId?.trim());
  if (!hasSourceBinding && evidenceScore < EVOLUTION_EVIDENCE_PASS_THRESHOLD) {
    reasons.push({
      code: "missing_evidence",
      severity: "warn",
      message:
        "缺少可核验来源或具体证据（建议补充 sourceTaskId/sourceThreadId 或报错/测试/file:line 依据） / Missing verifiable evidence context.",
    });
  }

  const blocked = reasons.some((reason) => reason.severity === "block");
  const hasCriticalWarn = reasons.some((reason) => reason.code === "critical_rule_reduced");
  let riskLevel: BotEvolutionPreflightRiskLevel = "low";
  if (
    blocked ||
    hasCriticalWarn ||
    (stats.baseLines >= minBaseLinesForDeleteRatio && rawDeleteRatio > 0.25) ||
    stats.totalChangedLines > 50
  ) {
    riskLevel = "high";
  } else if (stats.totalChangedLines > 20 || evidenceScore < EVOLUTION_EVIDENCE_PASS_THRESHOLD) {
    riskLevel = "medium";
  }

  return {
    preflight: {
      ok: !blocked,
      blocked,
      riskLevel,
      reasons,
      evidenceScore,
    },
    diffStats: stats,
  };
}

export function formatEvolutionPreflightBlockMessage(result: EvolutionPreflightResult): string {
  const blocking = result.preflight.reasons.filter((reason) => reason.severity === "block");
  const lines = [
    `Refused: evolution proposal blocked by preflight checks (+${result.diffStats.addedLines}/-${result.diffStats.removedLines}, total=${result.diffStats.totalChangedLines}, net=${result.diffStats.netChangedLines >= 0 ? "+" : ""}${result.diffStats.netChangedLines}, deletedRatio=${Math.round(result.diffStats.deletedRatio * 100)}%).`,
    ...blocking.map((reason) => `- [${reason.code}] ${reason.message}`),
  ];
  return lines.join("\n");
}

export function hasEvolutionEvidence(item: {
  preflight?: Pick<BotEvolutionPreflight, "evidenceScore"> | null;
  sourceThreadId?: string | null;
  sourceTaskId?: string | null;
}): boolean {
  if (item.sourceTaskId?.trim() || item.sourceThreadId?.trim()) {
    return true;
  }
  return (item.preflight?.evidenceScore ?? 0) >= EVOLUTION_EVIDENCE_PASS_THRESHOLD;
}

/**
 * Sorts evolution proposals for human review queue:
 * `pending` first (when mixed statuses exist) -> preflight passing -> evidence-backed
 * -> smaller total changed lines -> newer `createdAt` -> `proposalId`.
 */
export function sortEvolutionProposalsByPreflightQueue<
  T extends {
    proposalId: string;
    createdAt: string;
    status?: string;
    sourceThreadId?: string | null;
    sourceTaskId?: string | null;
    preflight?: BotEvolutionPreflight;
    diffStats?: BotEvolutionDiffStats;
  },
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.status !== undefined || b.status !== undefined) {
      const aPending = a.status === "pending" ? 1 : 0;
      const bPending = b.status === "pending" ? 1 : 0;
      if (aPending !== bPending) return bPending - aPending;
      // Keep non-pending historical proposals strictly reverse-chronological.
      if (aPending === 0 && bPending === 0) {
        const histTimeDiff = b.createdAt.localeCompare(a.createdAt);
        if (histTimeDiff !== 0) return histTimeDiff;
        return a.proposalId.localeCompare(b.proposalId);
      }
    }
    const aOk = a.preflight?.ok === false ? 0 : 1;
    const bOk = b.preflight?.ok === false ? 0 : 1;
    if (aOk !== bOk) return bOk - aOk;
    const aEv = hasEvolutionEvidence(a) ? 1 : 0;
    const bEv = hasEvolutionEvidence(b) ? 1 : 0;
    if (aEv !== bEv) return bEv - aEv;
    const aLines = a.diffStats?.totalChangedLines ?? Number.MAX_SAFE_INTEGER;
    const bLines = b.diffStats?.totalChangedLines ?? Number.MAX_SAFE_INTEGER;
    if (aLines !== bLines) return aLines - bLines;
    const timeDiff = b.createdAt.localeCompare(a.createdAt);
    if (timeDiff !== 0) return timeDiff;
    return a.proposalId.localeCompare(b.proposalId);
  });
}
