import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  formatOverflowPointer,
  isSafeOverflowFileName,
  OVERFLOW_DIR_NAME,
  parseOverflowPointer,
  RESULT_SURFACE_LIMITS,
  settleResultText,
  type ResultSurface,
} from "../shared/result-settlement.js";
import { redactSecrets } from "../shared/turn-classifier.js";

const SAFE_SCOPE_KEY_RE = /[^a-zA-Z0-9_-]+/g;

export function resolveResultOverflowDir(botsRootDir: string): string {
  return path.join(botsRootDir, OVERFLOW_DIR_NAME);
}

export const DEFAULT_RESULT_OVERFLOW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_RESULT_OVERFLOW_MAX_FILES = 500;
export const DEFAULT_RESULT_OVERFLOW_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

export interface CleanupResultOverflowResult {
  scanned: number;
  deletedExpired: number;
  deletedOverLimit: number;
  skippedUnsafe: number;
  errors: number;
  freedBytes: number;
}

export function cleanupResultOverflowDir(params: {
  overflowDir: string;
  nowMs?: number;
  maxAgeMs?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
}): CleanupResultOverflowResult {
  const result: CleanupResultOverflowResult = {
    scanned: 0,
    deletedExpired: 0,
    deletedOverLimit: 0,
    skippedUnsafe: 0,
    errors: 0,
    freedBytes: 0,
  };
  if (typeof params.overflowDir !== "string" || !params.overflowDir.trim()) {
    return result;
  }
  const nowMs = params.nowMs ?? Date.now();
  const maxAgeMs =
    typeof params.maxAgeMs === "number" && Number.isFinite(params.maxAgeMs) && params.maxAgeMs >= 0
      ? params.maxAgeMs
      : DEFAULT_RESULT_OVERFLOW_MAX_AGE_MS;
  const maxFiles =
    typeof params.maxFiles === "number" && Number.isFinite(params.maxFiles) && params.maxFiles >= 0
      ? Math.floor(params.maxFiles)
      : DEFAULT_RESULT_OVERFLOW_MAX_FILES;
  const maxTotalBytes =
    typeof params.maxTotalBytes === "number" &&
    Number.isFinite(params.maxTotalBytes) &&
    params.maxTotalBytes >= 0
      ? Math.floor(params.maxTotalBytes)
      : DEFAULT_RESULT_OVERFLOW_MAX_TOTAL_BYTES;

  const resolvedRoot = path.resolve(params.overflowDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(resolvedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return result;
    }
    result.errors += 1;
    return result;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    result.skippedUnsafe += 1;
    return result;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
  } catch {
    result.errors += 1;
    return result;
  }

  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  const survivors: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
  let totalBytes = 0;

  for (const entry of entries) {
    const name = entry.name;
    if (
      !name ||
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("\0")
    ) {
      result.skippedUnsafe += 1;
      continue;
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      result.skippedUnsafe += 1;
      continue;
    }
    const candidatePath = path.resolve(resolvedRoot, name);
    if (!candidatePath.startsWith(rootPrefix)) {
      result.skippedUnsafe += 1;
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidatePath);
    } catch {
      result.errors += 1;
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      result.skippedUnsafe += 1;
      continue;
    }
    result.scanned += 1;

    if (nowMs - stat.mtimeMs > maxAgeMs) {
      try {
        fs.unlinkSync(candidatePath);
        result.deletedExpired += 1;
        result.freedBytes += stat.size;
      } catch {
        result.errors += 1;
      }
      continue;
    }

    survivors.push({ filePath: candidatePath, mtimeMs: stat.mtimeMs, size: stat.size });
    totalBytes += stat.size;
  }

  if (survivors.length > maxFiles || totalBytes > maxTotalBytes) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs || a.filePath.localeCompare(b.filePath));
    let remainingCount = survivors.length;
    for (const file of survivors) {
      if (remainingCount <= maxFiles && totalBytes <= maxTotalBytes) {
        break;
      }
      remainingCount -= 1;
      try {
        fs.unlinkSync(file.filePath);
        result.deletedOverLimit += 1;
        result.freedBytes += file.size;
        totalBytes = Math.max(0, totalBytes - file.size);
      } catch {
        result.errors += 1;
      }
    }
  }

  return result;
}

export function buildSafeOverflowFileName(scopeKey: string, redactedContent: string): string {
  const cleaned = scopeKey
    .replace(SAFE_SCOPE_KEY_RE, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  const prefix = cleaned || "result";
  const hash8 = crypto
    .createHash("sha256")
    .update(redactedContent, "utf8")
    .digest("hex")
    .slice(0, 8);
  return `${prefix}-${hash8}.md`;
}

function resolveContainedFilePath(overflowDir: string, fileName: string): string | null {
  if (!isSafeOverflowFileName(fileName)) {
    return null;
  }
  const resolvedRoot = path.resolve(overflowDir);
  const resolvedTarget = path.resolve(resolvedRoot, fileName);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (!resolvedTarget.startsWith(rootPrefix)) {
    return null;
  }
  return resolvedTarget;
}

export type WriteResultOverflowResult =
  | {
      ok: true;
      fileName: string;
      relativePath: string;
      filePath: string;
      charLength: number;
      byteLength: number;
    }
  | {
      ok: false;
      error: string;
    };

export function writeResultOverflow(params: {
  overflowDir: string;
  scopeKey: string;
  content: string;
  alreadyRedacted?: boolean;
}): WriteResultOverflowResult {
  let tmpPath: string | null = null;
  try {
    const safeContent = params.alreadyRedacted ? params.content : redactSecrets(params.content);
    const fileName = buildSafeOverflowFileName(params.scopeKey, safeContent);
    const resolvedDir = path.resolve(params.overflowDir);
    const filePath = resolveContainedFilePath(resolvedDir, fileName);
    if (!filePath) {
      return { ok: false, error: "Resolved overflow path escaped overflow directory." };
    }
    fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(resolvedDir, 0o700);

    tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, safeContent, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    tmpPath = null;
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Temp file was already created and chmod'd to 0o600 before rename.
    }

    return {
      ok: true,
      fileName,
      relativePath: `${OVERFLOW_DIR_NAME}/${fileName}`,
      filePath,
      charLength: safeContent.length,
      byteLength: Buffer.byteLength(safeContent, "utf8"),
    };
  } catch (err) {
    if (tmpPath) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore temp file cleanup errors
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

export function readResultOverflow(overflowDir: string, pointerOrFileName: string): string | null {
  if (typeof overflowDir !== "string" || !overflowDir.trim()) {
    return null;
  }
  if (typeof pointerOrFileName !== "string" || !pointerOrFileName.trim()) {
    return null;
  }

  const parsed = parseOverflowPointer(pointerOrFileName);
  let candidateFileName: string | null = parsed?.fileName ?? null;
  if (!candidateFileName) {
    const trimmed = pointerOrFileName.trim();
    const prefix = `${OVERFLOW_DIR_NAME}/`;
    const rawName = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
    candidateFileName = isSafeOverflowFileName(rawName) ? rawName : null;
  }
  if (!candidateFileName) {
    return null;
  }

  const filePath = resolveContainedFilePath(overflowDir, candidateFileName);
  if (!filePath) {
    return null;
  }

  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return null;
    }
    return fs.readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

export interface SettleDelegationOverflowResult {
  text: string;
  fullRedacted: string;
  overflowFileName: string | null;
  overflowPath: string | null;
  overflowDegraded: boolean;
  originalLength: number;
}

export function settleDelegationResultWithOverflow(params: {
  raw: string | null | undefined;
  scopeKey: string;
  overflowDir?: string | null;
  surface?: ResultSurface;
  maxChars?: number;
}): SettleDelegationOverflowResult {
  const surface: ResultSurface = params.surface ?? "delegationSummary";
  const maxChars = params.maxChars ?? RESULT_SURFACE_LIMITS[surface];
  const trimmed = typeof params.raw === "string" ? params.raw.trim() : "";
  if (!trimmed) {
    return {
      text: "",
      fullRedacted: "",
      overflowFileName: null,
      overflowPath: null,
      overflowDegraded: false,
      originalLength: 0,
    };
  }

  const fullRedacted = redactSecrets(trimmed);
  if (fullRedacted.length <= maxChars) {
    return {
      text: fullRedacted,
      fullRedacted,
      overflowFileName: null,
      overflowPath: null,
      overflowDegraded: false,
      originalLength: fullRedacted.length,
    };
  }

  const overflowDir = typeof params.overflowDir === "string" ? params.overflowDir.trim() : "";
  if (!overflowDir) {
    const degradedText =
      settleResultText(fullRedacted, {
        surface,
        maxChars,
        overflowDegraded: true,
      }) ?? "";
    return {
      text: degradedText,
      fullRedacted,
      overflowFileName: null,
      overflowPath: null,
      overflowDegraded: true,
      originalLength: fullRedacted.length,
    };
  }

  const writeRes = writeResultOverflow({
    overflowDir,
    scopeKey: params.scopeKey,
    content: fullRedacted,
    alreadyRedacted: true,
  });
  if (!writeRes.ok) {
    const degradedText =
      settleResultText(fullRedacted, {
        surface,
        maxChars,
        overflowDegraded: true,
      }) ?? "";
    return {
      text: degradedText,
      fullRedacted,
      overflowFileName: null,
      overflowPath: null,
      overflowDegraded: true,
      originalLength: fullRedacted.length,
    };
  }

  const pointer = formatOverflowPointer(writeRes.fileName, fullRedacted.length);
  const settledText =
    settleResultText(fullRedacted, {
      surface,
      maxChars,
      overflowPointer: pointer,
    }) ?? "";
  return {
    text: settledText,
    fullRedacted,
    overflowFileName: writeRes.fileName,
    overflowPath: writeRes.filePath,
    overflowDegraded: false,
    originalLength: fullRedacted.length,
  };
}
