import { computeProposalLineDiff, type ProposalDiffLine } from "./bots.js";

export type ThreeWayMergeStatus = "unchanged" | "clean" | "conflict";

export interface ThreeWayMergeConflict {
  index: number;
  baseLines: string[];
  localLines: string[];
  remoteLines: string[];
  startLineInMerged: number;
}

export interface ThreeWayMergeInput {
  base: string | null;
  local: string;
  remote: string;
  localLabel?: string;
  remoteLabel?: string;
}

export interface ThreeWayMergeResult {
  status: ThreeWayMergeStatus;
  merged: string;
  changedFromLocal: boolean;
  hasConflicts: boolean;
  conflicts: ThreeWayMergeConflict[];
  diffFromLocal: ProposalDiffLine[];
}

interface DiffHunk {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
}

const MAX_LCS_PAIRS = 2_000_000;
const CONFLICT_MARKER_RE = /^(?:<{7}|>{7})(?:[ \t].*)?$/m;

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function splitLinesLossless(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function pushConflictBlock(
  outLines: string[],
  conflicts: ThreeWayMergeConflict[],
  baseLines: string[],
  localLines: string[],
  remoteLines: string[],
  localLabel: string,
  remoteLabel: string,
): void {
  const startLineInMerged = outLines.length + 1;
  outLines.push(`<<<<<<< ${localLabel}`);
  for (let i = 0; i < localLines.length; i += 1) {
    outLines.push(localLines[i]!);
  }
  outLines.push("=======");
  for (let i = 0; i < remoteLines.length; i += 1) {
    outLines.push(remoteLines[i]!);
  }
  outLines.push(`>>>>>>> ${remoteLabel}`);
  conflicts.push({
    index: conflicts.length,
    baseLines,
    localLines,
    remoteLines,
    startLineInMerged,
  });
}

function buildWholeFileConflict(
  baseLines: string[],
  localText: string,
  remoteText: string,
  localLabel: string,
  remoteLabel: string,
): ThreeWayMergeResult {
  const localLines = splitLinesLossless(localText);
  const remoteLines = splitLinesLossless(remoteText);
  const outLines: string[] = [];
  const conflicts: ThreeWayMergeConflict[] = [];
  pushConflictBlock(
    outLines,
    conflicts,
    baseLines,
    localLines,
    remoteLines,
    localLabel,
    remoteLabel,
  );
  const merged = outLines.join("\n");
  return {
    status: "conflict",
    merged,
    changedFromLocal: merged !== localText,
    hasConflicts: true,
    conflicts,
    diffFromLocal: computeProposalLineDiff(localText, merged),
  };
}

/**
 * Returns true if the text contains unresolved conflict boundary markers (`<<<<<<<` or `>>>>>>>`).
 * Deliberately ignores standalone `=======` lines to avoid false positives on Markdown Setext headings.
 */
export function hasUnresolvedConflictMarkers(text: string): boolean {
  return CONFLICT_MARKER_RE.test(normalizeLineEndings(text));
}

function computeDiffHunks(
  baseLines: readonly string[],
  targetLines: readonly string[],
): DiffHunk[] | null {
  let prefix = 0;
  while (
    prefix < baseLines.length &&
    prefix < targetLines.length &&
    baseLines[prefix] === targetLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < baseLines.length - prefix &&
    suffix < targetLines.length - prefix &&
    baseLines[baseLines.length - 1 - suffix] === targetLines[targetLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const m = baseLines.length - prefix - suffix;
  const n = targetLines.length - prefix - suffix;
  if (m === 0 && n === 0) {
    return [];
  }
  if (m === 0) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix,
        replacement: targetLines.slice(prefix, prefix + n),
      },
    ];
  }
  if (n === 0) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + m,
        replacement: [],
      },
    ];
  }
  if (m * n > MAX_LCS_PAIRS) {
    return null;
  }

  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i -= 1) {
    const baseLine = baseLines[prefix + i];
    const rowOffset = i * cols;
    const nextRowOffset = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (baseLine === targetLines[prefix + j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
      } else {
        const down = dp[nextRowOffset + j]!;
        const right = dp[rowOffset + j + 1]!;
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const hunks: DiffHunk[] = [];
  let i = 0;
  let j = 0;
  let hunkStart: number | null = null;
  let hunkReplacement: string[] = [];

  while (i < m && j < n) {
    if (baseLines[prefix + i] === targetLines[prefix + j]) {
      if (hunkStart !== null) {
        hunks.push({
          baseStart: prefix + hunkStart,
          baseEnd: prefix + i,
          replacement: hunkReplacement,
        });
        hunkStart = null;
        hunkReplacement = [];
      }
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      if (hunkStart === null) {
        hunkStart = i;
      }
      i += 1;
    } else {
      if (hunkStart === null) {
        hunkStart = i;
      }
      hunkReplacement.push(targetLines[prefix + j]!);
      j += 1;
    }
  }

  if (i < m || j < n) {
    if (hunkStart === null) {
      hunkStart = i;
    }
    while (j < n) {
      hunkReplacement.push(targetLines[prefix + j]!);
      j += 1;
    }
    hunks.push({
      baseStart: prefix + hunkStart,
      baseEnd: prefix + m,
      replacement: hunkReplacement,
    });
  } else if (hunkStart !== null) {
    hunks.push({
      baseStart: prefix + hunkStart,
      baseEnd: prefix + i,
      replacement: hunkReplacement,
    });
  }

  return hunks;
}

function hunksOverlap(a: DiffHunk, b: DiffHunk): boolean {
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
    return a.baseStart === b.baseStart;
  }
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

function applyHunksToSlice(
  baseLines: readonly string[],
  winStart: number,
  winEnd: number,
  hunks: readonly DiffHunk[],
  fromIdx: number,
  toIdx: number,
): string[] {
  const out: string[] = [];
  let cursor = winStart;
  for (let idx = fromIdx; idx < toIdx; idx += 1) {
    const hunk = hunks[idx]!;
    while (cursor < hunk.baseStart) {
      out.push(baseLines[cursor]!);
      cursor += 1;
    }
    for (let k = 0; k < hunk.replacement.length; k += 1) {
      out.push(hunk.replacement[k]!);
    }
    cursor = hunk.baseEnd;
  }
  while (cursor < winEnd) {
    out.push(baseLines[cursor]!);
    cursor += 1;
  }
  return out;
}

export function threeWayMergeMarkdown(input: ThreeWayMergeInput): ThreeWayMergeResult {
  const normBase = input.base === null ? null : normalizeLineEndings(input.base);
  const normLocal = normalizeLineEndings(input.local);
  const normRemote = normalizeLineEndings(input.remote);
  const localLabel = input.localLabel ?? "LOCAL";
  const remoteLabel = input.remoteLabel ?? "HUB";

  if (normLocal === normRemote) {
    return {
      status: "unchanged",
      merged: normLocal,
      changedFromLocal: false,
      hasConflicts: false,
      conflicts: [],
      diffFromLocal: computeProposalLineDiff(normLocal, normLocal),
    };
  }

  if (normBase === null) {
    if (normLocal.trim() === "") {
      return {
        status: "clean",
        merged: normRemote,
        changedFromLocal: true,
        hasConflicts: false,
        conflicts: [],
        diffFromLocal: computeProposalLineDiff(normLocal, normRemote),
      };
    }
    return buildWholeFileConflict([], normLocal, normRemote, localLabel, remoteLabel);
  }

  if (normRemote === normBase) {
    return {
      status: "unchanged",
      merged: normLocal,
      changedFromLocal: false,
      hasConflicts: false,
      conflicts: [],
      diffFromLocal: computeProposalLineDiff(normLocal, normLocal),
    };
  }

  if (normLocal === normBase) {
    return {
      status: "clean",
      merged: normRemote,
      changedFromLocal: true,
      hasConflicts: false,
      conflicts: [],
      diffFromLocal: computeProposalLineDiff(normLocal, normRemote),
    };
  }

  const baseLines = splitLinesLossless(normBase);
  const localLines = splitLinesLossless(normLocal);
  const remoteLines = splitLinesLossless(normRemote);

  const localHunks = computeDiffHunks(baseLines, localLines);
  const remoteHunks = computeDiffHunks(baseLines, remoteLines);
  if (localHunks === null || remoteHunks === null) {
    return buildWholeFileConflict(baseLines, normLocal, normRemote, localLabel, remoteLabel);
  }

  const outLines: string[] = [];
  const conflicts: ThreeWayMergeConflict[] = [];
  let cursor = 0;
  let li = 0;
  let ri = 0;

  while (li < localHunks.length || ri < remoteHunks.length) {
    const nextLocal = li < localHunks.length ? localHunks[li]! : null;
    const nextRemote = ri < remoteHunks.length ? remoteHunks[ri]! : null;

    if (nextLocal && nextRemote && hunksOverlap(nextLocal, nextRemote)) {
      const clusterLocalStart = li;
      const clusterRemoteStart = ri;
      li += 1;
      ri += 1;
      let winStart =
        nextLocal.baseStart < nextRemote.baseStart ? nextLocal.baseStart : nextRemote.baseStart;
      let winEnd = nextLocal.baseEnd > nextRemote.baseEnd ? nextLocal.baseEnd : nextRemote.baseEnd;

      let expanded = true;
      while (expanded) {
        expanded = false;
        if (li < localHunks.length) {
          const cand = localHunks[li]!;
          if (
            cand.baseStart < winEnd ||
            (cand.baseStart === cand.baseEnd && cand.baseStart === winEnd && winStart === winEnd)
          ) {
            if (cand.baseEnd > winEnd) winEnd = cand.baseEnd;
            li += 1;
            expanded = true;
          }
        }
        if (ri < remoteHunks.length) {
          const cand = remoteHunks[ri]!;
          if (
            cand.baseStart < winEnd ||
            (cand.baseStart === cand.baseEnd && cand.baseStart === winEnd && winStart === winEnd)
          ) {
            if (cand.baseEnd > winEnd) winEnd = cand.baseEnd;
            ri += 1;
            expanded = true;
          }
        }
      }

      while (cursor < winStart) {
        outLines.push(baseLines[cursor]!);
        cursor += 1;
      }

      const baseSlice = baseLines.slice(winStart, winEnd);
      const localSlice = applyHunksToSlice(
        baseLines,
        winStart,
        winEnd,
        localHunks,
        clusterLocalStart,
        li,
      );
      const remoteSlice = applyHunksToSlice(
        baseLines,
        winStart,
        winEnd,
        remoteHunks,
        clusterRemoteStart,
        ri,
      );

      if (arraysEqual(localSlice, remoteSlice)) {
        for (let k = 0; k < localSlice.length; k += 1) {
          outLines.push(localSlice[k]!);
        }
      } else {
        pushConflictBlock(
          outLines,
          conflicts,
          baseSlice,
          localSlice,
          remoteSlice,
          localLabel,
          remoteLabel,
        );
      }
      cursor = winEnd;
      continue;
    }

    let chosen: DiffHunk;
    if (nextLocal && !nextRemote) {
      chosen = nextLocal;
      li += 1;
    } else if (!nextLocal && nextRemote) {
      chosen = nextRemote;
      ri += 1;
    } else if (nextLocal!.baseStart < nextRemote!.baseStart) {
      chosen = nextLocal!;
      li += 1;
    } else if (nextRemote!.baseStart < nextLocal!.baseStart) {
      chosen = nextRemote!;
      ri += 1;
    } else if (nextLocal!.baseStart === nextLocal!.baseEnd) {
      chosen = nextLocal!;
      li += 1;
    } else {
      chosen = nextRemote!;
      ri += 1;
    }

    while (cursor < chosen.baseStart) {
      outLines.push(baseLines[cursor]!);
      cursor += 1;
    }
    for (let k = 0; k < chosen.replacement.length; k += 1) {
      outLines.push(chosen.replacement[k]!);
    }
    cursor = chosen.baseEnd;
  }

  while (cursor < baseLines.length) {
    outLines.push(baseLines[cursor]!);
    cursor += 1;
  }

  const merged = outLines.join("\n");
  const hasConflicts = conflicts.length > 0;
  const changedFromLocal = merged !== normLocal;
  let status: ThreeWayMergeStatus = "unchanged";
  if (hasConflicts) {
    status = "conflict";
  } else if (changedFromLocal) {
    status = "clean";
  }

  return {
    status,
    merged,
    changedFromLocal,
    hasConflicts,
    conflicts,
    diffFromLocal: computeProposalLineDiff(normLocal, merged),
  };
}
