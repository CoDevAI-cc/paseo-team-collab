import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import {
  CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
  CROSS_HOST_DEFAULT_MAX_ARCHIVE_BYTES,
  CROSS_HOST_LOCAL_REPO_MAX_ARCHIVE_BYTES,
  parseWorkspaceLineageId,
  parseWorkspaceMigratedToMetadata,
  type CrossHostArchiveManifest,
  type CrossHostBranchPlan,
  type CrossHostErrorCode,
  type CrossHostGitFingerprint,
  type CrossHostSourceDigest,
  type CrossHostTargetMode,
  type CrossHostTargetProjectMatch,
} from "../shared/contracts.js";

const execFileAsync = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};

const GIT_CMD_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const HANDOFF_MIRROR_REL = ".paseo/HANDOFF.md";
const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1\n";

export function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isSafeGitRemoteUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-")) return false;
  return !hasControlChar(trimmed);
}

function isSafeGitBranchName(value: string): boolean {
  if (!value || value !== value.trim() || value.startsWith("-") || value === "@") return false;
  if (
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes("//") ||
    value.includes("..") ||
    value.includes("@{") ||
    value.includes("/.") ||
    value.includes(".lock/")
  ) {
    return false;
  }
  if (hasControlChar(value)) return false;
  return !/[\s~^:?*[\\]/.test(value);
}

async function runGit(
  cwd: string,
  args: readonly string[],
  options?: { timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: options?.timeoutMs ?? GIT_CMD_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    encoding: "utf8",
    env: GIT_ENV,
  });
  return { stdout: res.stdout, stderr: res.stderr };
}

async function runGitBuffer(
  cwd: string,
  args: readonly string[],
  options?: { timeoutMs?: number },
): Promise<Buffer> {
  const res = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: options?.timeoutMs ?? GIT_CMD_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    encoding: "buffer",
    env: GIT_ENV,
  });
  return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout);
}

async function runGitWithStdin(
  cwd: string,
  args: readonly string[],
  stdinData: string,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = execFile(
      "git",
      ["-C", cwd, ...args],
      {
        timeout: GIT_CMD_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        encoding: "utf8",
        env: GIT_ENV,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
    child.stdin?.end(stdinData, "utf8");
  });
}

function resolveRealpathFromDeepestAncestor(targetPath: string, depth = 0): string {
  if (depth > 20) {
    throw new SymlinkRejectedError(`Symbolic link chain exceeds max depth: ${targetPath}`);
  }
  let current = path.resolve(targetPath);
  const suffixParts: string[] = [];
  while (true) {
    try {
      const lst = fs.lstatSync(current);
      if (lst.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(current);
          return suffixParts.length > 0 ? path.join(real, ...suffixParts) : real;
        } catch {
          const linkTarget = fs.readlinkSync(current);
          const nextTarget = path.resolve(path.dirname(current), linkTarget);
          return resolveRealpathFromDeepestAncestor(
            suffixParts.length > 0 ? path.join(nextTarget, ...suffixParts) : nextTarget,
            depth + 1,
          );
        }
      }
      const real = fs.realpathSync(current);
      return suffixParts.length > 0 ? path.join(real, ...suffixParts) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return suffixParts.length > 0 ? path.join(current, ...suffixParts) : current;
      }
      suffixParts.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const normRoot = safeRealpath(rootDir);
  const normCandidate = resolveRealpathFromDeepestAncestor(candidatePath);
  if (normCandidate === normRoot) {
    return true;
  }
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate.startsWith(prefix);
}

class SymlinkRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SymlinkRejectedError";
  }
}

function assertNoSymlinkAncestors(rootDir: string, targetPath: string): void {
  const realRoot = safeRealpath(rootDir);
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new SymlinkRejectedError(`Target path escapes root directory: ${targetPath}`);
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let current = realRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i]);
    try {
      const lst = fs.lstatSync(current);
      if (lst.isSymbolicLink()) {
        throw new SymlinkRejectedError(
          `Intermediate directory '${parts.slice(0, i + 1).join("/")}' is a symbolic link.`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Pure-Node POSIX ustar + PAX ('x') tar.gz writer & reader (cross-platform)
// ---------------------------------------------------------------------------

interface TarWriteEntry {
  relPath: string;
  type: "file" | "symlink";
  mode: number;
  mtimeSec?: number;
  data?: Buffer;
  linkTarget?: string;
}

interface TarReadEntry {
  relPath: string;
  type: "file" | "symlink" | "directory";
  mode: number;
  data: Buffer;
  linkTarget: string;
}

function encodeOctal(value: number, width: number): Buffer {
  const oct = Math.max(0, Math.trunc(value)).toString(8);
  const padded = oct.padStart(width - 1, "0").slice(-(width - 1));
  return Buffer.from(`${padded}\0`, "ascii");
}

function writeTarHeaderBlock(params: {
  name: string;
  mode: number;
  size: number;
  mtimeSec: number;
  typeflag: string;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.from(params.name, "utf8");
  nameBytes.copy(header, 0, 0, Math.min(100, nameBytes.length));

  encodeOctal(params.mode & 0o7777, 8).copy(header, 100);
  encodeOctal(0, 8).copy(header, 108); // uid
  encodeOctal(0, 8).copy(header, 116); // gid
  encodeOctal(params.size, 12).copy(header, 124);
  encodeOctal(params.mtimeSec, 12).copy(header, 136);
  header.fill(0x20, 148, 156); // checksum placeholder
  header[156] = params.typeflag.charCodeAt(0);

  if (params.linkname) {
    const linkBytes = Buffer.from(params.linkname, "utf8");
    linkBytes.copy(header, 157, 0, Math.min(100, linkBytes.length));
  }

  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i];
  }
  const cksumStr = checksum.toString(8).padStart(6, "0");
  Buffer.from(`${cksumStr}\0 `, "ascii").copy(header, 148);
  return header;
}

function buildPaxRecord(key: string, value: string): Buffer {
  const suffix = ` ${key}=${value}\n`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  let len = suffixBytes + String(suffixBytes).length;
  while (true) {
    const candidate = `${len}${suffix}`;
    const actualBytes = Buffer.byteLength(candidate, "utf8");
    if (actualBytes === len) {
      return Buffer.from(candidate, "utf8");
    }
    len = actualBytes;
  }
}

function padTarBlock(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function encodeTarGz(entries: readonly TarWriteEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const cleanRel = entry.relPath.replaceAll("\\", "/").replace(/^\/+/, "");
    const data = entry.type === "file" ? (entry.data ?? Buffer.alloc(0)) : Buffer.alloc(0);
    const linkTarget = entry.type === "symlink" ? (entry.linkTarget ?? "") : "";
    const mtimeSec = entry.mtimeSec ?? 0;

    const paxRecords: Buffer[] = [];
    if (Buffer.byteLength(cleanRel, "utf8") > 100) {
      paxRecords.push(buildPaxRecord("path", cleanRel));
    }
    if (linkTarget && Buffer.byteLength(linkTarget, "utf8") > 100) {
      paxRecords.push(buildPaxRecord("linkpath", linkTarget));
    }
    if (paxRecords.length > 0) {
      const paxPayload = Buffer.concat(paxRecords);
      chunks.push(
        writeTarHeaderBlock({
          name: `PaxHeader/${path.posix.basename(cleanRel).slice(0, 60)}`,
          mode: 0o644,
          size: paxPayload.length,
          mtimeSec,
          typeflag: "x",
        }),
      );
      chunks.push(padTarBlock(paxPayload));
    }

    chunks.push(
      writeTarHeaderBlock({
        name: cleanRel,
        mode: entry.mode,
        size: data.length,
        mtimeSec,
        typeflag: entry.type === "symlink" ? "2" : "0",
        linkname: linkTarget || undefined,
      }),
    );
    if (data.length > 0) {
      chunks.push(padTarBlock(data));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 6 });
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx <= offset) break;
    const len = Number.parseInt(buf.subarray(offset, spaceIdx).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || offset + len > buf.length) break;
    const record = buf.subarray(spaceIdx + 1, offset + len - 1).toString("utf8");
    const eqIdx = record.indexOf("=");
    if (eqIdx > 0) {
      out[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
    }
    offset += len;
  }
  return out;
}

function readTarString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zeroIdx = slice.indexOf(0);
  return (zeroIdx >= 0 ? slice.subarray(0, zeroIdx) : slice).toString("utf8");
}

function readTarOctal(buf: Buffer, start: number, len: number): number {
  const raw = readTarString(buf, start, len).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed)) return 0;
  if (parsed < 0) {
    throw new Error(`Invalid negative octal value in tar header: ${raw}`);
  }
  return parsed;
}

function decodeTarGz(gzBuffer: Buffer): TarReadEntry[] {
  const tar = zlib.gunzipSync(gzBuffer);
  const entries: TarReadEntry[] = [];
  let offset = 0;
  let nextPax: Record<string, string> | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) {
      break;
    }

    const rawName = readTarString(header, 0, 100);
    const rawPrefix = readTarString(header, 345, 155);
    const defaultName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const mode = readTarOctal(header, 100, 8);
    const size = readTarOctal(header, 124, 12);
    const typeChar = String.fromCharCode(header[156] || 0x30);
    const defaultLink = readTarString(header, 157, 100);

    const payloadEnd = offset + size;
    if (payloadEnd > tar.length) {
      throw new Error("Corrupt tar archive: truncated entry payload");
    }
    const data = tar.subarray(offset, payloadEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    if (typeChar === "x") {
      nextPax = parsePaxRecords(data);
      continue;
    }
    if (typeChar === "g") {
      continue;
    }

    const relPath = (nextPax?.path ?? defaultName).replaceAll("\\", "/").replace(/^\.\//, "");
    const linkTarget = nextPax?.linkpath ?? defaultLink;
    nextPax = null;

    if (!relPath) continue;
    if (typeChar === "5") {
      entries.push({ relPath, type: "directory", mode, data: Buffer.alloc(0), linkTarget: "" });
    } else if (typeChar === "2") {
      entries.push({ relPath, type: "symlink", mode, data: Buffer.alloc(0), linkTarget });
    } else if (typeChar === "0" || typeChar === "\0") {
      entries.push({
        relPath,
        type: "file",
        mode: mode || 0o644,
        data: Buffer.from(data),
        linkTarget: "",
      });
    }
  }
  return entries;
}

function assertSafeRelativeExtractPath(rootDir: string, relPath: string): string {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) {
    throw new Error(`Unsafe archive path rejected: ${relPath}`);
  }
  const parts = relPath.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p === ".git")) {
    throw new Error(`Unsafe archive path segment rejected: ${relPath}`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const target = path.resolve(resolvedRoot, ...parts);
  if (!target.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Archive path escapes target directory: ${relPath}`);
  }
  return target;
}

// ---------------------------------------------------------------------------
// Remote URL Normalization & Eligibility / Fingerprint Inspection
// ---------------------------------------------------------------------------

/** Normalizes a Git remote URL into lowercase `<host>/<owner>/<repo>` (or normalized local path). */
export function normalizeGitRemoteUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  const stripGitSuffix = (p: string): string => {
    let out = p.replace(/\/+$/, "");
    if (out.toLowerCase().endsWith(".git")) {
      out = out.slice(0, -4);
    }
    return out.replace(/\/+$/, "");
  };

  // SCP-style remote: [user@]host:owner/repo[.git]
  const scpMatch = trimmed.match(/^(?:[^@:/\s]+@)?([^:/\s]+):(?![/])(.+)$/);
  if (scpMatch && !trimmed.includes("://")) {
    const host = scpMatch[1].toLowerCase();
    const repoPath = stripGitSuffix(scpMatch[2]).replace(/^\/+/, "").toLowerCase();
    if (!host || !repoPath) {
      return null;
    }
    return `${host}/${repoPath}`;
  }

  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "file:") {
        const cleanPath = stripGitSuffix(parsed.pathname).toLowerCase();
        return cleanPath || null;
      }
      const host = parsed.hostname.toLowerCase();
      const repoPath = stripGitSuffix(parsed.pathname).replace(/^\/+/, "").toLowerCase();
      if (!host) {
        return cleanPathFallback(trimmed);
      }
      return repoPath ? `${host}/${repoPath}` : host;
    } catch {
      return null;
    }
  }

  const clean = stripGitSuffix(trimmed).toLowerCase();
  return clean || null;
}

function cleanPathFallback(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  const withoutGit = trimmed.toLowerCase().endsWith(".git") ? trimmed.slice(0, -4) : trimmed;
  return withoutGit.replace(/\/+$/, "").toLowerCase() || null;
}

/** Strips embedded credentials from HTTP/HTTPS URLs while preserving SSH usernames. */
export function sanitizeRemoteUrlForClone(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (!trimmed.includes("://")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    if (parsed.protocol === "ssh:") {
      const userPrefix = parsed.username ? `${parsed.username}@` : "";
      return `${parsed.protocol}//${userPrefix}${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return trimmed;
  } catch {
    return null;
  }
}

export type InspectGitEligibilityResult =
  | {
      ok: true;
      gitTopLevel: string;
      gitDir: string;
      gitCommonDir: string;
      isWorktree: boolean;
      fingerprint: CrossHostGitFingerprint;
      sanitizedRemoteUrls: string[];
    }
  | {
      ok: false;
      errorCode: Extract<
        CrossHostErrorCode,
        "not_git_repository" | "empty_repository_without_commits"
      >;
      message: string;
    };

/** Validates that `cwd` is a non-bare Git worktree with at least one commit and extracts dual fingerprints. */
export async function inspectGitEligibilityAndFingerprint(
  cwd: string | null | undefined,
): Promise<InspectGitEligibilityResult> {
  if (!cwd || !cwd.trim()) {
    return {
      ok: false,
      errorCode: "not_git_repository",
      message: "Workspace directory is missing.",
    };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    return {
      ok: false,
      errorCode: "not_git_repository",
      message: `Directory does not exist: ${cwd}`,
    };
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      errorCode: "not_git_repository",
      message: `Path is not a directory: ${cwd}`,
    };
  }

  let revInfo: string;
  try {
    const res = await runGit(cwd, [
      "rev-parse",
      "--is-inside-work-tree",
      "--is-bare-repository",
      "--show-toplevel",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ]);
    revInfo = res.stdout;
  } catch {
    return {
      ok: false,
      errorCode: "not_git_repository",
      message: `Not a Git repository: ${cwd}`,
    };
  }

  const lines = revInfo.split(/\r?\n/).map((l) => l.trim());
  const isInsideWorkTree = lines[0] === "true";
  const isBare = lines[1] === "true";
  const rawTopLevel = lines[2] || "";
  const rawGitDir = lines[3] || "";
  const rawGitCommonDir = lines[4] || "";

  if (!isInsideWorkTree || isBare || !rawTopLevel) {
    return {
      ok: false,
      errorCode: "not_git_repository",
      message: `Bare or non-worktree directory is not eligible: ${cwd}`,
    };
  }

  const gitTopLevel = safeRealpath(rawTopLevel);
  const gitDir = safeRealpath(rawGitDir || path.join(gitTopLevel, ".git"));
  const gitCommonDir = safeRealpath(rawGitCommonDir || gitDir);
  const isWorktree = gitDir !== gitCommonDir;

  let headSha = "";
  try {
    const headRes = await runGit(gitTopLevel, ["rev-parse", "--verify", "HEAD"]);
    headSha = headRes.stdout.trim();
  } catch {
    return {
      ok: false,
      errorCode: "empty_repository_without_commits",
      message: "Git repository has no commits yet (unborn HEAD).",
    };
  }

  if (!headSha) {
    return {
      ok: false,
      errorCode: "empty_repository_without_commits",
      message: "Git repository has no commits yet (unborn HEAD).",
    };
  }

  const [rootRes, branchRes, remotesRes] = await Promise.all([
    runGit(gitTopLevel, ["rev-list", "--max-parents=0", "HEAD"]),
    runGit(gitTopLevel, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ({
      stdout: "",
    })),
    runGit(gitTopLevel, ["remote"]).catch(() => ({ stdout: "" })),
  ]);

  const rootCommitSha =
    rootRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? headSha;
  const currentBranch = branchRes.stdout.trim() || null;

  const remoteNames = remotesRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const normalizedUrlSet = new Set<string>();
  const sanitizedUrlSet = new Set<string>();
  for (const remoteName of remoteNames) {
    const urlRes = await runGit(gitTopLevel, ["remote", "get-url", "--all", remoteName]).catch(
      () => ({ stdout: "" }),
    );
    for (const rawUrl of urlRes.stdout.split(/\r?\n/)) {
      const trimmed = rawUrl.trim();
      if (!trimmed) continue;
      const norm = normalizeGitRemoteUrl(trimmed);
      if (norm) normalizedUrlSet.add(norm);
      const sanitized = sanitizeRemoteUrlForClone(trimmed);
      if (sanitized) sanitizedUrlSet.add(sanitized);
    }
  }

  const normCwd = safeRealpath(cwd);
  const relRaw = path.relative(gitTopLevel, normCwd).replaceAll("\\", "/");
  const relativeSubdir = relRaw && relRaw !== "." && !relRaw.startsWith("..") ? relRaw : "";

  return {
    ok: true,
    gitTopLevel,
    gitDir,
    gitCommonDir,
    isWorktree,
    fingerprint: {
      normalizedRemoteUrls: Array.from(normalizedUrlSet).sort(),
      rootCommitSha,
      headSha,
      currentBranch,
      relativeSubdir,
      isWorktree,
    },
    sanitizedRemoteUrls: Array.from(sanitizedUrlSet),
  };
}

export interface TargetProjectCandidate {
  projectId: string;
  projectName: string;
  rootPath: string;
}

/** Matches candidate target Git projects against a source repository's dual fingerprint. */
export async function matchTargetProjects(
  sourceFingerprint: CrossHostGitFingerprint,
  candidates: readonly TargetProjectCandidate[],
): Promise<CrossHostTargetProjectMatch[]> {
  const sourceRemoteSet = new Set(sourceFingerprint.normalizedRemoteUrls);
  const matches: CrossHostTargetProjectMatch[] = [];

  for (const candidate of candidates) {
    if (!candidate.rootPath) continue;
    const inspected = await inspectGitEligibilityAndFingerprint(candidate.rootPath);
    if (!inspected.ok) continue;

    const matchedRemoteUrls = inspected.fingerprint.normalizedRemoteUrls.filter((u) =>
      sourceRemoteSet.has(u),
    );
    const rootCommitMatched =
      inspected.fingerprint.rootCommitSha === sourceFingerprint.rootCommitSha;

    if (matchedRemoteUrls.length === 0 && !rootCommitMatched) {
      continue;
    }

    const matchKind =
      rootCommitMatched &&
      (matchedRemoteUrls.length > 0 ||
        (sourceFingerprint.normalizedRemoteUrls.length === 0 &&
          inspected.fingerprint.normalizedRemoteUrls.length === 0))
        ? "exact"
        : "matched";

    matches.push({
      projectId: candidate.projectId,
      projectName: candidate.projectName,
      rootPath: candidate.rootPath,
      matchKind,
      matchedRemoteUrls,
      rootCommitMatched,
    });
  }

  matches.sort((a, b) => {
    if (a.matchKind !== b.matchKind) {
      return a.matchKind === "exact" ? -1 : 1;
    }
    if (a.rootCommitMatched !== b.rootCommitMatched) {
      return a.rootCommitMatched ? -1 : 1;
    }
    if (b.matchedRemoteUrls.length !== a.matchedRemoteUrls.length) {
      return b.matchedRemoteUrls.length - a.matchedRemoteUrls.length;
    }
    return a.projectName.localeCompare(b.projectName);
  });

  return matches;
}

/** Resolves a deterministic project lock key from an existing repo's `gitCommonDir` or a target clone directory. */
export function resolveProjectLockKey(params: {
  gitCommonDir?: string | null;
  targetPath?: string | null;
}): string {
  if (params.gitCommonDir) {
    return `project:${safeRealpath(params.gitCommonDir)}`;
  }
  const target = params.targetPath?.trim();
  if (!target) {
    return "project:__default__";
  }
  const resolved = path.resolve(target);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  return `project:${path.join(safeRealpath(parent), base)}`;
}

// ---------------------------------------------------------------------------
// Working Tree Status Parsing & TOCTOU Digest
// ---------------------------------------------------------------------------

interface PorcelainEntry {
  xy: string;
  filePath: string;
  origPath?: string;
}

function isManagedHandoffMirrorPath(relPath: string, relativeSubdir: string): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/\/+$/, "");
  if (norm === HANDOFF_MIRROR_REL) {
    return true;
  }
  if (relativeSubdir) {
    const subMirror = `${relativeSubdir.replace(/\/+$/, "")}/${HANDOFF_MIRROR_REL}`;
    if (norm === subMirror) {
      return true;
    }
  }
  return false;
}

function parsePorcelainZ(buf: Buffer, relativeSubdir: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = [];
  let idx = 0;
  while (idx < buf.length) {
    const nulIdx = buf.indexOf(0, idx);
    if (nulIdx < 0) break;
    const token = buf.subarray(idx, nulIdx).toString("utf8");
    idx = nulIdx + 1;
    if (token.length < 4) continue;

    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    let origPath: string | undefined;
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      const nextNul = buf.indexOf(0, idx);
      if (nextNul >= 0) {
        origPath = buf.subarray(idx, nextNul).toString("utf8");
        idx = nextNul + 1;
      }
    }

    if (isManagedHandoffMirrorPath(filePath, relativeSubdir)) {
      continue;
    }
    entries.push({ xy, filePath, origPath });
  }
  return entries;
}

function isEmbeddedGitPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!norm) return false;
  return norm.split("/").includes(".git");
}

function directoryContainsGitDir(dirPath: string): boolean {
  try {
    return fs.existsSync(path.join(dirPath, ".git"));
  } catch {
    return false;
  }
}

export type InspectWorkingTreeDigestResult =
  | {
      ok: true;
      gitTopLevel: string;
      sourceHeadSha: string;
      sourceBranch: string | null;
      workingTreeDigest: string;
      isDirty: boolean;
      dirtyFileCount: number;
      dirtyFiles: string[];
    }
  | {
      ok: false;
      errorCode: Extract<
        CrossHostErrorCode,
        "not_git_repository" | "empty_repository_without_commits"
      >;
      message: string;
    };

export const MAX_DIGEST_UNTRACKED_FULL_READ_BYTES = 16 * 1024 * 1024;

/** Computes a deterministic SHA-256 digest of HEAD, branch, status, diff bytes, and untracked files (excluding `.paseo/HANDOFF.md`). */
export async function inspectWorkingTreeDigest(
  cwd: string,
  options?: { maxUntrackedFullReadBytes?: number },
): Promise<InspectWorkingTreeDigestResult> {
  const eligibility = await inspectGitEligibilityAndFingerprint(cwd);
  if (!eligibility.ok) {
    return eligibility;
  }

  const maxFullReadBytes = Math.max(
    0,
    options?.maxUntrackedFullReadBytes ?? MAX_DIGEST_UNTRACKED_FULL_READ_BYTES,
  );
  const { gitTopLevel, fingerprint } = eligibility;
  const excludeSpec = ":(exclude).paseo/HANDOFF.md";
  const subExcludeSpec = fingerprint.relativeSubdir
    ? `:(exclude)${fingerprint.relativeSubdir}/${HANDOFF_MIRROR_REL}`
    : null;
  const pathspecs = subExcludeSpec
    ? ["--", ".", excludeSpec, subExcludeSpec]
    : ["--", ".", excludeSpec];

  const [statusBuf, stagedDiff, unstagedDiff] = await Promise.all([
    runGitBuffer(gitTopLevel, ["status", "--porcelain", "-z", "-uall"]),
    runGitBuffer(gitTopLevel, ["diff", "--cached", "--binary", "--full-index", ...pathspecs]),
    runGitBuffer(gitTopLevel, ["diff", "--binary", "--full-index", ...pathspecs]),
  ]);

  const entries = parsePorcelainZ(statusBuf, fingerprint.relativeSubdir);
  const hash = crypto.createHash("sha256");
  hash.update(`HEAD:${fingerprint.headSha}\n`);
  hash.update(`BRANCH:${fingerprint.currentBranch ?? ""}\n`);
  for (const entry of entries) {
    hash.update(`STATUS:${entry.xy}:${entry.filePath}:${entry.origPath ?? ""}\n`);
  }
  hash.update(`STAGED_LEN:${stagedDiff.length}\n`);
  hash.update(stagedDiff);
  hash.update(`UNSTAGED_LEN:${unstagedDiff.length}\n`);
  hash.update(unstagedDiff);

  for (const entry of entries) {
    if (entry.xy !== "??") continue;
    const rel = entry.filePath.replace(/\/+$/, "");
    if (!rel || isEmbeddedGitPath(rel)) continue;
    const fullPath = path.resolve(gitTopLevel, rel);
    try {
      const lst = await fs.promises.lstat(fullPath);
      if (lst.isSymbolicLink()) {
        hash.update(`UNTRACKED_LINK:${rel}:${await fs.promises.readlink(fullPath)}\n`);
      } else if (lst.isFile()) {
        if (lst.size > maxFullReadBytes) {
          hash.update(
            `UNTRACKED_FILE_META:${rel}:${lst.mode & 0o777}:${lst.size}:${lst.ino}:${Math.trunc(lst.mtimeMs)}:large_file_meta:\n`,
          );
        } else {
          hash.update(`UNTRACKED_FILE:${rel}:${lst.mode & 0o777}:${lst.size}\n`);
          const stream = fs.createReadStream(fullPath);
          for await (const chunk of stream) {
            hash.update(chunk);
          }
        }
      } else if (lst.isDirectory()) {
        hash.update(`UNTRACKED_DIR:${rel}\n`);
      }
    } catch {
      hash.update(`UNTRACKED_MISSING:${rel}\n`);
    }
  }

  const dirtyFiles = Array.from(
    new Set(entries.map((entry) => entry.filePath.replace(/\/+$/, "")).filter(Boolean)),
  );

  return {
    ok: true,
    gitTopLevel,
    sourceHeadSha: fingerprint.headSha,
    sourceBranch: fingerprint.currentBranch,
    workingTreeDigest: hash.digest("hex"),
    isDirty: entries.length > 0,
    dirtyFileCount: entries.length,
    dirtyFiles,
  };
}

const DEFAULT_BASE_BRANCH_CANDIDATES = [
  "origin/HEAD",
  "origin/main",
  "main",
  "origin/master",
  "master",
] as const;

/** Collects committed files changed on the current feature branch (falling back to HEAD) while excluding `.paseo/HANDOFF.md`. */
export async function collectBranchChangedFiles(
  workspaceDir: string | null | undefined,
  options?: { maxFiles?: number },
): Promise<string[]> {
  if (!workspaceDir || !workspaceDir.trim()) {
    return [];
  }
  const maxFiles = Math.max(1, Math.min(options?.maxFiles ?? 30, 100));
  try {
    const branchRes = await runGit(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"], {
      timeoutMs: 1_500,
    }).catch(() => null);
    const currentBranch = branchRes?.stdout.trim() ?? "";
    if (
      !currentBranch ||
      currentBranch === "HEAD" ||
      currentBranch === "main" ||
      currentBranch === "master"
    ) {
      return [];
    }

    let baseRef: string | null = null;
    for (const candidate of DEFAULT_BASE_BRANCH_CANDIDATES) {
      if (candidate === currentBranch) continue;
      const verified = await runGit(workspaceDir, ["rev-parse", "--verify", "--quiet", candidate], {
        timeoutMs: 1_500,
      }).catch(() => null);
      if (verified?.stdout.trim()) {
        baseRef = candidate;
        break;
      }
    }

    let diffOut = "";
    let comparedAgainstBase = false;
    if (baseRef) {
      const mergeBaseRes = await runGit(workspaceDir, ["merge-base", baseRef, "HEAD"], {
        timeoutMs: 1_500,
      }).catch(() => null);
      const mergeBase = mergeBaseRes?.stdout.trim();
      if (mergeBase && /^[0-9a-f]{40,64}$/i.test(mergeBase)) {
        const diffRes = await runGit(
          workspaceDir,
          [
            "-c",
            "core.quotepath=false",
            "diff",
            "--name-only",
            "-z",
            `${mergeBase}..HEAD`,
            "--",
            ".",
            ":(exclude).paseo/HANDOFF.md",
          ],
          { timeoutMs: 1_500 },
        ).catch(() => null);
        if (diffRes !== null) {
          comparedAgainstBase = true;
          diffOut = diffRes.stdout;
        }
      }
    }

    if (!comparedAgainstBase) {
      const headDiff = await runGit(
        workspaceDir,
        [
          "-c",
          "core.quotepath=false",
          "diff-tree",
          "--root",
          "-m",
          "--first-parent",
          "--no-commit-id",
          "--name-only",
          "-z",
          "-r",
          "HEAD",
          "--",
          ".",
          ":(exclude).paseo/HANDOFF.md",
        ],
        { timeoutMs: 1_500 },
      ).catch(() => null);
      diffOut = headDiff?.stdout ?? "";
    }

    const files: string[] = [];
    const seen = new Set<string>();
    for (const rawEntry of diffOut.split("\0")) {
      const file = rawEntry.trim();
      if (!file || seen.has(file)) continue;
      seen.add(file);
      files.push(file);
      if (files.length >= maxFiles) break;
    }
    return files;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Preflight Branch & Reuse Planning
// ---------------------------------------------------------------------------

export interface CandidateWorkspaceForLanding {
  workspaceId: string;
  workspaceDirectory?: string | null;
  branch?: string | null;
  archivingAt?: string | null;
  metadata?: unknown;
  hasActiveAgents?: boolean;
  hasActiveTerminals?: boolean;
}

export interface PlanTargetBranchLandingInput {
  targetProjectRoot: string | null;
  requestedBranch: string;
  sourceHeadSha: string;
  lineageId?: string | null;
  transferId: string;
  existingWorkspaces: readonly CandidateWorkspaceForLanding[];
}

async function listCheckedOutWorktrees(repoRoot: string): Promise<Map<string, string>> {
  // Map<branchName, realWorktreePath>
  const map = new Map<string, string>();
  try {
    const { stdout } = await runGit(repoRoot, ["worktree", "list", "--porcelain"]);
    let currentPath: string | null = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        currentPath = safeRealpath(line.slice("worktree ".length).trim());
      } else if (line.startsWith("branch ") && currentPath) {
        const ref = line.slice("branch ".length).trim();
        if (ref.startsWith("refs/heads/")) {
          map.set(ref.slice("refs/heads/".length), currentPath);
        }
      } else if (line.trim() === "") {
        currentPath = null;
      }
    }
  } catch {
    // Ignore worktree list failures
  }
  return map;
}

async function gitRefExists(repoRoot: string, refName: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(repoRoot, ["rev-parse", "--verify", refName]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function isCommitAncestor(
  repoRoot: string,
  ancestorSha: string,
  descendantSha: string,
): Promise<"ancestor" | "diverged" | "unknown_object"> {
  if (ancestorSha === descendantSha) {
    return "ancestor";
  }
  const hasDescendant = await gitRefExists(repoRoot, `${descendantSha}^{commit}`);
  if (!hasDescendant) {
    return "unknown_object";
  }
  try {
    await runGit(repoRoot, ["merge-base", "--is-ancestor", ancestorSha, descendantSha]);
    return "ancestor";
  } catch {
    return "diverged";
  }
}

function buildSuffixCandidate(baseBranch: string, transferId: string, attempt = 0): string {
  const suffixTag = crypto.createHash("sha1").update(transferId).digest("hex").slice(0, 4);
  return attempt === 0
    ? `${baseBranch}-handoff-${suffixTag}`
    : `${baseBranch}-handoff-${suffixTag}-${attempt}`;
}

async function pickUniqueSuffixBranch(
  repoRoot: string,
  baseBranch: string,
  transferId: string,
  checkedOutMap: ReadonlyMap<string, string>,
): Promise<string> {
  for (let i = 0; i < 32; i += 1) {
    const candidate = buildSuffixCandidate(baseBranch, transferId, i);
    const refSha = await gitRefExists(repoRoot, `refs/heads/${candidate}`);
    if (!refSha && !checkedOutMap.has(candidate)) {
      return candidate;
    }
  }
  return `${baseBranch}-handoff-${crypto.randomBytes(3).toString("hex")}`;
}

export async function collectTargetRepoRefs(
  repoRoot: string,
  candidateBranches: readonly (string | null | undefined)[] = [],
): Promise<{ targetKnownBranchShas: string[]; targetHeadSha: string | null }> {
  const normRoot = safeRealpath(repoRoot);
  let targetHeadSha: string | null = null;
  const seenBranches = new Set<string>();
  for (const rawBranch of candidateBranches) {
    const branch = rawBranch?.trim();
    if (!branch || seenBranches.has(branch)) continue;
    seenBranches.add(branch);
    const sha = await gitRefExists(normRoot, `refs/heads/${branch}`);
    if (sha && /^[0-9a-f]{40,64}$/i.test(sha)) {
      targetHeadSha = sha;
      break;
    }
  }

  const refsOut = await runGit(normRoot, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(objectname)",
    "refs/heads",
    "refs/remotes",
  ]).catch(() => ({ stdout: "" }));

  const shaSet = new Set<string>();
  if (targetHeadSha) {
    shaSet.add(targetHeadSha);
  }
  for (const line of refsOut.stdout.split(/\r?\n/)) {
    const sha = line.trim();
    if (!sha || !/^[0-9a-f]{40,64}$/i.test(sha)) continue;
    shaSet.add(sha);
    if (shaSet.size >= 100) {
      break;
    }
  }

  return {
    targetKnownBranchShas: Array.from(shaSet),
    targetHeadSha,
  };
}

/** Plans safe branch landing (`create | fast_forward | reuse_lineage | suffix`) on target project. */
export async function planTargetBranchLanding(
  input: PlanTargetBranchLandingInput,
): Promise<CrossHostBranchPlan> {
  const trimmedRequested = input.requestedBranch.trim();
  const requestedBranch = isSafeGitBranchName(trimmedRequested) ? trimmedRequested : "handoff";
  if (!input.targetProjectRoot) {
    return {
      resolution: "create",
      requestedBranch,
      resolvedBranch: requestedBranch,
      reusedWorkspaceId: null,
      reusedWorkspacePath: null,
      reason: "New project clone target",
    };
  }

  const repoRoot = safeRealpath(input.targetProjectRoot);
  const checkedOutByBranch = await listCheckedOutWorktrees(repoRoot);
  const checkedOutPath = checkedOutByBranch.get(requestedBranch) ?? null;

  if (checkedOutPath) {
    const normCheckedOut = safeRealpath(checkedOutPath);
    const matchingWs = input.existingWorkspaces.find(
      (ws) =>
        !ws.archivingAt &&
        Boolean(ws.workspaceDirectory) &&
        safeRealpath(ws.workspaceDirectory!) === normCheckedOut,
    );

    if (matchingWs && input.lineageId) {
      const wsLineage = parseWorkspaceLineageId(matchingWs.metadata);
      const wsMigrated = parseWorkspaceMigratedToMetadata(matchingWs.metadata);
      const dirExists = fs.existsSync(normCheckedOut);
      if (
        wsLineage === input.lineageId &&
        wsMigrated !== null &&
        dirExists &&
        !matchingWs.hasActiveAgents &&
        !matchingWs.hasActiveTerminals
      ) {
        const digest = await inspectWorkingTreeDigest(normCheckedOut);
        if (digest.ok && !digest.isDirty && digest.sourceBranch === requestedBranch) {
          const relation = await isCommitAncestor(
            repoRoot,
            digest.sourceHeadSha,
            input.sourceHeadSha,
          );
          if (relation !== "diverged") {
            return {
              resolution: "reuse_lineage",
              requestedBranch,
              resolvedBranch: requestedBranch,
              reusedWorkspaceId: matchingWs.workspaceId,
              reusedWorkspacePath: normCheckedOut,
              reason:
                "Matching unarchived migrated-out workspace with same lineageId is clean and eligible for fast-forward reuse.",
            };
          }
        }
      }
    }

    const suffixBranch = await pickUniqueSuffixBranch(
      repoRoot,
      requestedBranch,
      input.transferId,
      checkedOutByBranch,
    );
    return {
      resolution: "suffix",
      requestedBranch,
      resolvedBranch: suffixBranch,
      reusedWorkspaceId: null,
      reusedWorkspacePath: null,
      reason: `Branch '${requestedBranch}' is already checked out at ${normCheckedOut}`,
    };
  }

  const existingSha = await gitRefExists(repoRoot, `refs/heads/${requestedBranch}`);
  if (!existingSha) {
    return {
      resolution: "create",
      requestedBranch,
      resolvedBranch: requestedBranch,
      reusedWorkspaceId: null,
      reusedWorkspacePath: null,
      reason: `Branch '${requestedBranch}' does not exist on target yet.`,
    };
  }

  const relation = await isCommitAncestor(repoRoot, existingSha, input.sourceHeadSha);
  if (relation === "diverged") {
    const suffixBranch = await pickUniqueSuffixBranch(
      repoRoot,
      requestedBranch,
      input.transferId,
      checkedOutByBranch,
    );
    return {
      resolution: "suffix",
      requestedBranch,
      resolvedBranch: suffixBranch,
      reusedWorkspaceId: null,
      reusedWorkspacePath: null,
      reason: `Existing branch '${requestedBranch}' has diverged local commits on target.`,
    };
  }

  return {
    resolution: "fast_forward",
    requestedBranch,
    resolvedBranch: requestedBranch,
    reusedWorkspaceId: null,
    reusedWorkspacePath: null,
    reason: `Branch '${requestedBranch}' can fast-forward cleanly.`,
  };
}

// ---------------------------------------------------------------------------
// Submodule & LFS Guards + Hybrid Packaging Export
// ---------------------------------------------------------------------------

async function detectDirtySubmodule(topLevel: string): Promise<string | null> {
  const gitmodulesPath = path.join(topLevel, ".gitmodules");
  let hasSubmodules = fs.existsSync(gitmodulesPath);

  if (!hasSubmodules) {
    const stageOut = await runGit(topLevel, ["ls-files", "--stage"]).catch(() => ({ stdout: "" }));
    hasSubmodules = stageOut.stdout.split(/\r?\n/).some((line) => line.startsWith("160000 "));
  }
  if (!hasSubmodules) {
    return null;
  }

  // Check staged/unstaged gitlink changes
  const diffRaw = await runGit(topLevel, ["diff", "--raw", "--cached", "HEAD"]).catch(() => ({
    stdout: "",
  }));
  const unstagedRaw = await runGit(topLevel, ["diff", "--raw"]).catch(() => ({ stdout: "" }));
  for (const line of [...diffRaw.stdout.split(/\r?\n/), ...unstagedRaw.stdout.split(/\r?\n/)]) {
    if (/\b160000\b/.test(line)) {
      return `Submodule gitlink change detected: ${line.trim()}`;
    }
  }

  // Check initialized submodules for dirty working tree or +/U status
  const subStatus = await runGit(topLevel, ["submodule", "status", "--recursive"]).catch(() => ({
    stdout: "",
  }));
  for (const line of subStatus.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const prefix = line[0];
    if (prefix === "+" || prefix === "U") {
      return `Submodule has uncommitted or conflicted state: ${line.trim()}`;
    }
    const parts = line.slice(1).trim().split(/\s+/);
    const subRelPath = parts[1];
    if (subRelPath) {
      const subFull = path.join(topLevel, subRelPath);
      if (fs.existsSync(path.join(subFull, ".git"))) {
        const innerStatus = await runGit(subFull, ["status", "--porcelain"]).catch(() => ({
          stdout: "",
        }));
        if (innerStatus.stdout.trim().length > 0) {
          return `Submodule '${subRelPath}' has dirty working tree changes.`;
        }
      }
    }
  }

  return null;
}

function looksLikeLfsPointerFile(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size > 1024) {
      return false;
    }
    const content = fs.readFileSync(filePath, "utf8");
    return content.startsWith(LFS_POINTER_PREFIX) && content.includes("\noid sha256:");
  } catch {
    return false;
  }
}

async function detectLfsUnsupported(
  topLevel: string,
  entries: readonly PorcelainEntry[],
): Promise<string | null> {
  // 1. Check .gitattributes files for filter=lfs
  const attrFiles = await runGit(topLevel, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ".gitattributes",
    "**/.gitattributes",
  ]).catch(() => ({ stdout: "" }));
  const attrPaths = attrFiles.stdout.split("\0").filter(Boolean);
  let hasLfsFilterRule = false;
  for (const rel of attrPaths) {
    try {
      const content = fs.readFileSync(path.join(topLevel, rel), "utf8");
      if (/filter=lfs\b/.test(content)) {
        hasLfsFilterRule = true;
        break;
      }
    } catch {
      // Ignore unreadable file
    }
  }

  if (hasLfsFilterRule) {
    const candidateFiles = entries
      .map((e) => e.filePath.replace(/\/+$/, ""))
      .filter((f) => Boolean(f) && !isEmbeddedGitPath(f));
    if (candidateFiles.length > 0) {
      const checkAttrOut = await runGitWithStdin(
        topLevel,
        ["check-attr", "filter", "--stdin", "-z"],
        candidateFiles.join("\0") + "\0",
      ).catch(() => "");
      const tokens = checkAttrOut.split("\0");
      for (let i = 0; i + 2 < tokens.length; i += 3) {
        if (tokens[i + 1] === "filter" && tokens[i + 2] === "lfs") {
          return `File '${tokens[i]}' uses Git LFS filter which is unsupported for cross-host handoff.`;
        }
      }
    }
  }

  // 2. Check modified/untracked files or tracked files when .gitattributes mentions LFS for unresolved LFS pointer content
  for (const entry of entries) {
    const rel = entry.filePath.replace(/\/+$/, "");
    if (!rel || isEmbeddedGitPath(rel)) continue;
    if (looksLikeLfsPointerFile(path.join(topLevel, rel))) {
      return `Unresolved Git LFS pointer detected at '${rel}'.`;
    }
  }

  if (hasLfsFilterRule) {
    const trackedOut = await runGit(topLevel, ["ls-files", "-z"]).catch(() => ({ stdout: "" }));
    for (const rel of trackedOut.stdout.split("\0").filter(Boolean).slice(0, 500)) {
      if (looksLikeLfsPointerFile(path.join(topLevel, rel))) {
        return `Unresolved Git LFS pointer detected at '${rel}'.`;
      }
    }
  }

  return null;
}

export interface ExportGitPackageInput {
  workspaceDir: string;
  exportDir: string;
  transferId: string;
  exportId: string;
  lineageId: string;
  sourceHostId: string;
  sourceHostLabel?: string;
  sourceWorkspaceId: string;
  sourceWorkspaceTitle?: string;
  sourceWorkspaceKind?: string;
  targetMode?: CrossHostTargetMode;
  targetKnownBranchShas?: readonly string[];
  targetHeadSha?: string | null;
  maxArchiveBytes?: number;
  chunkSizeBytes?: number;
}

interface InternalArchiveMetadata {
  protocolVersion: 1;
  sanitizedRemoteUrls: string[];
  isLocalOnlyRepo: boolean;
  isFullBundle: boolean;
  hasBundle: boolean;
  hasStagedPatch: boolean;
  hasUnstagedPatch: boolean;
  hasUntrackedArchive: boolean;
  sourceHeadSha: string;
  sourceBranch: string | null;
  relativeSubdir: string;
}

export type ExportGitPackageResult =
  | {
      ok: true;
      manifest: CrossHostArchiveManifest;
      archivePath: string | null;
      gitTopLevel: string;
      gitCommonDir: string;
    }
  | {
      ok: false;
      errorCode: CrossHostErrorCode;
      message: string;
    };

function sha256File(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let sizeBytes = 0;
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      sizeBytes += buf.length;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({ sha256: hash.digest("hex"), sizeBytes });
    });
  });
}

/** Exports Git bundle, binary staged/unstaged patches, and filtered untracked tar.gz into a single archive. */
export async function exportGitPackageToDir(
  input: ExportGitPackageInput,
): Promise<ExportGitPackageResult> {
  const eligibility = await inspectGitEligibilityAndFingerprint(input.workspaceDir);
  if (!eligibility.ok) {
    return eligibility;
  }

  const { gitTopLevel, gitCommonDir, fingerprint, sanitizedRemoteUrls } = eligibility;
  const excludeSpec = ":(exclude).paseo/HANDOFF.md";
  const subExcludeSpec = fingerprint.relativeSubdir
    ? `:(exclude)${fingerprint.relativeSubdir}/${HANDOFF_MIRROR_REL}`
    : null;
  const pathspecs = subExcludeSpec
    ? ["--", ".", excludeSpec, subExcludeSpec]
    : ["--", ".", excludeSpec];

  const statusBuf = await runGitBuffer(gitTopLevel, ["status", "--porcelain", "-z", "-uall"]);
  const statusEntries = parsePorcelainZ(statusBuf, fingerprint.relativeSubdir);

  const dirtySubmodule = await detectDirtySubmodule(gitTopLevel);
  if (dirtySubmodule) {
    return {
      ok: false,
      errorCode: "submodule_dirty_unsupported",
      message: dirtySubmodule,
    };
  }

  const lfsProblem = await detectLfsUnsupported(gitTopLevel, statusEntries);
  if (lfsProblem) {
    return {
      ok: false,
      errorCode: "lfs_unsupported",
      message: lfsProblem,
    };
  }

  const digestRes = await inspectWorkingTreeDigest(input.workspaceDir);
  if (!digestRes.ok) {
    return digestRes;
  }

  const sourceDigest: CrossHostSourceDigest = {
    sourceHeadSha: digestRes.sourceHeadSha,
    sourceBranch: digestRes.sourceBranch,
    workingTreeDigest: digestRes.workingTreeDigest,
    isDirty: digestRes.isDirty,
    dirtyFileCount: digestRes.dirtyFileCount,
    capturedAt: new Date().toISOString(),
  };

  const chunkSizeBytes = Math.min(
    CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES,
    Math.max(1024, input.chunkSizeBytes ?? CROSS_HOST_DEFAULT_CHUNK_SIZE_BYTES),
  );
  const isLocalOnlyRepo = fingerprint.normalizedRemoteUrls.length === 0;
  const effectiveMaxBytes =
    input.maxArchiveBytes ??
    (input.targetMode === "new_project" && isLocalOnlyRepo
      ? CROSS_HOST_LOCAL_REPO_MAX_ARCHIVE_BYTES
      : CROSS_HOST_DEFAULT_MAX_ARCHIVE_BYTES);

  const knownShas = Array.from(
    new Set(
      (input.targetKnownBranchShas ?? [])
        .map((s) => s.trim())
        .filter((s) => /^[0-9a-f]{40,64}$/i.test(s)),
    ),
  );
  const targetAlreadyHasHead =
    input.targetMode !== "new_project" &&
    (input.targetHeadSha === fingerprint.headSha || knownShas.includes(fingerprint.headSha));

  const createdAt = new Date().toISOString();
  if (!digestRes.isDirty && targetAlreadyHasHead) {
    const manifest: CrossHostArchiveManifest = {
      exportId: input.exportId,
      transferId: input.transferId,
      lineageId: input.lineageId,
      sourceHostId: input.sourceHostId,
      ...(input.sourceHostLabel ? { sourceHostLabel: input.sourceHostLabel } : {}),
      sourceWorkspaceId: input.sourceWorkspaceId,
      ...(input.sourceWorkspaceTitle ? { sourceWorkspaceTitle: input.sourceWorkspaceTitle } : {}),
      ...(input.sourceWorkspaceKind ? { sourceWorkspaceKind: input.sourceWorkspaceKind } : {}),
      fingerprint,
      sourceDigest,
      fastPath: true,
      hasBundle: false,
      hasStagedPatch: false,
      hasUnstagedPatch: false,
      hasUntrackedArchive: false,
      untrackedCount: 0,
      archiveSizeBytes: 0,
      archiveSha256: null,
      chunkSizeBytes,
      totalChunks: 0,
      createdAt,
    };
    return {
      ok: true,
      manifest,
      archivePath: null,
      gitTopLevel,
      gitCommonDir,
    };
  }

  fs.mkdirSync(input.exportDir, { recursive: true, mode: 0o700 });
  const packageEntries: TarWriteEntry[] = [];

  // 1. Collect untracked files with strict exclusion & symlink guard
  const untrackedEntries: TarWriteEntry[] = [];
  const realGitTopLevel = safeRealpath(gitTopLevel);
  for (const entry of statusEntries) {
    if (entry.xy !== "??") continue;
    const rel = entry.filePath.replaceAll("\\", "/").replace(/\/+$/, "");
    if (!rel || isEmbeddedGitPath(rel)) continue;
    const fullPath = path.resolve(realGitTopLevel, rel);
    if (!fullPath.startsWith(realGitTopLevel + path.sep)) continue;
    if (!isInsideRoot(realGitTopLevel, path.dirname(fullPath))) {
      return {
        ok: false,
        errorCode: "symlink_rejected",
        message: `Untracked path '${rel}' traverses a symlink outside the repository worktree.`,
      };
    }

    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(fullPath);
    } catch {
      continue;
    }

    if (lst.isDirectory()) {
      // Git emits `?? nested/` for untracked directories containing a `.git` repo
      if (directoryContainsGitDir(fullPath)) {
        continue;
      }
      continue;
    }

    if (lst.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(fullPath);
      const resolvedLinkTarget = path.resolve(path.dirname(fullPath), linkTarget);
      let realLinkTarget: string;
      try {
        realLinkTarget = fs.realpathSync(resolvedLinkTarget);
      } catch {
        realLinkTarget = resolvedLinkTarget;
      }
      if (path.isAbsolute(linkTarget) || !isInsideRoot(gitTopLevel, realLinkTarget)) {
        return {
          ok: false,
          errorCode: "symlink_rejected",
          message: `Untracked symlink '${rel}' points outside the repository worktree.`,
        };
      }
      untrackedEntries.push({
        relPath: rel,
        type: "symlink",
        mode: 0o777,
        mtimeSec: Math.trunc(lst.mtimeMs / 1000),
        linkTarget,
      });
      continue;
    }

    if (lst.isFile()) {
      untrackedEntries.push({
        relPath: rel,
        type: "file",
        mode: lst.mode & 0o777,
        mtimeSec: Math.trunc(lst.mtimeMs / 1000),
        data: fs.readFileSync(fullPath),
      });
    }
  }

  let hasUntrackedArchive = false;
  if (untrackedEntries.length > 0) {
    const untrackedGz = encodeTarGz(untrackedEntries);
    hasUntrackedArchive = true;
    packageEntries.push({
      relPath: "untracked.tar.gz",
      type: "file",
      mode: 0o600,
      data: untrackedGz,
    });
  }

  // 2. Staged & unstaged patches (--binary --full-index)
  const [stagedPatchBuf, unstagedPatchBuf] = await Promise.all([
    runGitBuffer(gitTopLevel, ["diff", "--cached", "--binary", "--full-index", ...pathspecs]),
    runGitBuffer(gitTopLevel, ["diff", "--binary", "--full-index", ...pathspecs]),
  ]);

  const hasStagedPatch = stagedPatchBuf.length > 0;
  if (hasStagedPatch) {
    packageEntries.push({
      relPath: "staged.patch",
      type: "file",
      mode: 0o600,
      data: stagedPatchBuf,
    });
  }

  const hasUnstagedPatch = unstagedPatchBuf.length > 0;
  if (hasUnstagedPatch) {
    packageEntries.push({
      relPath: "unstaged.patch",
      type: "file",
      mode: 0o600,
      data: unstagedPatchBuf,
    });
  }

  // 3. Git bundle (incremental against known SHAs, or full bundle for local-only new project)
  let hasBundle = false;
  let isFullBundle = false;
  const bundlePath = path.join(input.exportDir, "repo.bundle");

  const validNegations: string[] = [];
  if (input.targetMode !== "new_project" && knownShas.length > 0) {
    for (const sha of knownShas) {
      const exists = await gitRefExists(gitTopLevel, `${sha}^{commit}`);
      if (exists) {
        validNegations.push(`^${sha}`);
      }
    }
  } else if (input.targetMode === "new_project" && !isLocalOnlyRepo) {
    const remoteRefsOut = await runGit(gitTopLevel, [
      "for-each-ref",
      "--format=%(objectname)",
      "refs/remotes",
    ]).catch(() => ({ stdout: "" }));
    for (const sha of remoteRefsOut.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)) {
      validNegations.push(`^${sha}`);
    }
  }

  const bundleRefArgs = fingerprint.currentBranch
    ? ["HEAD", `refs/heads/${fingerprint.currentBranch}`]
    : ["HEAD"];

  let shouldCreateBundle = true;
  if (validNegations.length > 0) {
    const missingCountRes = await runGit(gitTopLevel, [
      "rev-list",
      "--count",
      "HEAD",
      ...validNegations,
    ]).catch(() => ({ stdout: "1" }));
    const missingCount = Number.parseInt(missingCountRes.stdout.trim(), 10);
    if (missingCount === 0) {
      shouldCreateBundle = false;
    }
  } else {
    isFullBundle = true;
  }

  if (shouldCreateBundle) {
    try {
      await runGit(gitTopLevel, [
        "bundle",
        "create",
        bundlePath,
        ...bundleRefArgs,
        ...validNegations,
      ]);
      hasBundle = true;
      packageEntries.push({
        relPath: "repo.bundle",
        type: "file",
        mode: 0o600,
        data: fs.readFileSync(bundlePath),
      });
    } finally {
      fs.rmSync(bundlePath, { force: true });
    }
  }

  const internalMeta: InternalArchiveMetadata = {
    protocolVersion: 1,
    sanitizedRemoteUrls,
    isLocalOnlyRepo,
    isFullBundle,
    hasBundle,
    hasStagedPatch,
    hasUnstagedPatch,
    hasUntrackedArchive,
    sourceHeadSha: fingerprint.headSha,
    sourceBranch: fingerprint.currentBranch,
    relativeSubdir: fingerprint.relativeSubdir,
  };
  packageEntries.push({
    relPath: "manifest.json",
    type: "file",
    mode: 0o600,
    data: Buffer.from(JSON.stringify(internalMeta), "utf8"),
  });

  const archivePath = path.join(input.exportDir, "package.tar.gz");
  const archiveBytes = encodeTarGz(packageEntries);
  if (archiveBytes.length > effectiveMaxBytes) {
    return {
      ok: false,
      errorCode: "archive_size_exceeded",
      message: `Export archive size (${archiveBytes.length} bytes) exceeds limit (${effectiveMaxBytes} bytes).`,
    };
  }

  fs.writeFileSync(archivePath, archiveBytes, { mode: 0o600 });
  const { sha256, sizeBytes } = await sha256File(archivePath);
  const totalChunks = sizeBytes === 0 ? 0 : Math.ceil(sizeBytes / chunkSizeBytes);

  const manifest: CrossHostArchiveManifest = {
    exportId: input.exportId,
    transferId: input.transferId,
    lineageId: input.lineageId,
    sourceHostId: input.sourceHostId,
    ...(input.sourceHostLabel ? { sourceHostLabel: input.sourceHostLabel } : {}),
    sourceWorkspaceId: input.sourceWorkspaceId,
    ...(input.sourceWorkspaceTitle ? { sourceWorkspaceTitle: input.sourceWorkspaceTitle } : {}),
    ...(input.sourceWorkspaceKind ? { sourceWorkspaceKind: input.sourceWorkspaceKind } : {}),
    fingerprint,
    sourceDigest,
    fastPath: false,
    hasBundle,
    hasStagedPatch,
    hasUnstagedPatch,
    hasUntrackedArchive,
    untrackedCount: untrackedEntries.length,
    archiveSizeBytes: sizeBytes,
    archiveSha256: sha256,
    chunkSizeBytes,
    totalChunks,
    createdAt,
  };

  return {
    ok: true,
    manifest,
    archivePath,
    gitTopLevel,
    gitCommonDir,
  };
}

// ---------------------------------------------------------------------------
// Target Archive Extraction, New Project Clone, Bundle Import, Apply & Rollback
// ---------------------------------------------------------------------------

/** Extracts `package.tar.gz` safely into `extractDir` and returns parsed internal metadata if present. */
export function extractGitPackageArchive(
  archivePath: string,
  extractDir: string,
): { meta: InternalArchiveMetadata | null } {
  fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
  const gzBytes = fs.readFileSync(archivePath);
  const entries = decodeTarGz(gzBytes);
  let meta: InternalArchiveMetadata | null = null;

  for (const entry of entries) {
    const targetPath = assertSafeRelativeExtractPath(extractDir, entry.relPath);
    if (entry.type === "file") {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(targetPath, entry.data, { mode: 0o600 });
      if (entry.relPath === "manifest.json") {
        try {
          meta = JSON.parse(entry.data.toString("utf8")) as InternalArchiveMetadata;
        } catch {
          meta = null;
        }
      }
    }
  }
  return { meta };
}

export interface CloneAndPrepareTargetRepoInput {
  archivePath?: string | null;
  targetDir: string;
  remoteUrls?: readonly string[];
}

export type CloneAndPrepareTargetRepoResult =
  | {
      ok: true;
      repoRoot: string;
      clonedFromBundle: boolean;
    }
  | {
      ok: false;
      errorCode: Extract<CrossHostErrorCode, "target_path_conflict" | "transfer_failed">;
      message: string;
    };

/** Clones a remote repo (or full bundle fallback) into `targetDir` and detaches HEAD immediately. */
export async function cloneAndPrepareTargetRepo(
  input: CloneAndPrepareTargetRepoInput,
): Promise<CloneAndPrepareTargetRepoResult> {
  const targetDir = path.resolve(input.targetDir);
  if (fs.existsSync(targetDir)) {
    const entries = fs.readdirSync(targetDir);
    if (entries.length > 0) {
      return {
        ok: false,
        errorCode: "target_path_conflict",
        message: `Target project path already exists and is not empty: ${targetDir}`,
      };
    }
  }

  const parentDir = path.dirname(targetDir);
  fs.mkdirSync(parentDir, { recursive: true });

  let meta: InternalArchiveMetadata | null = null;
  let bundleTempDir: string | null = null;
  let bundleFilePath: string | null = null;

  if (input.archivePath && fs.existsSync(input.archivePath)) {
    bundleTempDir = fs.mkdtempSync(path.join(parentDir, ".team-collab-clone-"));
    try {
      const extracted = extractGitPackageArchive(input.archivePath, bundleTempDir);
      meta = extracted.meta;
      const candidateBundle = path.join(bundleTempDir, "repo.bundle");
      if (fs.existsSync(candidateBundle)) {
        bundleFilePath = candidateBundle;
      }
    } catch (err) {
      fs.rmSync(bundleTempDir, { recursive: true, force: true });
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const remoteCandidates = Array.from(
    new Set(
      [...(input.remoteUrls ?? []), ...(meta?.sanitizedRemoteUrls ?? [])]
        .map((u) => (typeof u === "string" ? u.trim() : ""))
        .filter((u) => isSafeGitRemoteUrl(u)),
    ),
  );

  let cloned = false;
  let clonedFromBundle = false;
  let lastError: string | null = null;

  try {
    for (const remoteUrl of remoteCandidates) {
      try {
        await execFileAsync("git", ["clone", "--", remoteUrl, targetDir], {
          timeout: 60_000,
          maxBuffer: GIT_MAX_BUFFER_BYTES,
          encoding: "utf8",
          env: GIT_ENV,
        });
        cloned = true;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    }

    if (!cloned && bundleFilePath) {
      try {
        await execFileAsync("git", ["clone", "--", bundleFilePath, targetDir], {
          timeout: 60_000,
          maxBuffer: GIT_MAX_BUFFER_BYTES,
          encoding: "utf8",
          env: GIT_ENV,
        });
        cloned = true;
        clonedFromBundle = true;
        // Remove temporary local bundle origin if repo originally had no remotes
        if (meta?.isLocalOnlyRepo) {
          await runGit(targetDir, ["remote", "remove", "origin"]).catch(() => {});
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    }

    if (!cloned) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: lastError || "Unable to clone target repository from remotes or bundle.",
      };
    }

    // Release default checked-out branch immediately so Paseo worktree checkout never collides
    await runGit(targetDir, ["checkout", "--detach", "HEAD"]);

    return {
      ok: true,
      repoRoot: safeRealpath(targetDir),
      clonedFromBundle,
    };
  } finally {
    if (bundleTempDir) {
      fs.rmSync(bundleTempDir, { recursive: true, force: true });
    }
  }
}

export interface ImportBundleRefsInput {
  repoRoot: string;
  archivePath?: string | null;
  extractDir?: string | null;
  resolvedBranch: string;
  sourceHeadSha: string;
  transferId: string;
}

export type ImportBundleRefsResult =
  | {
      ok: true;
      createdBranch: string | null;
      previousBranchSha: string | null;
      extractDir: string | null;
    }
  | {
      ok: false;
      errorCode: CrossHostErrorCode;
      message: string;
    };

/** Imports bundle commits into `repoRoot` and prepares `refs/heads/<resolvedBranch>` before `workspaces.create`. */
export async function importBundleRefsToRepo(
  input: ImportBundleRefsInput,
): Promise<ImportBundleRefsResult> {
  if (!isSafeGitBranchName(input.resolvedBranch)) {
    return {
      ok: false,
      errorCode: "transfer_failed",
      message: `Refusing invalid target branch name '${input.resolvedBranch}'.`,
    };
  }

  const repoRoot = safeRealpath(input.repoRoot);
  let extractDir = input.extractDir ? path.resolve(input.extractDir) : null;

  if (input.archivePath && fs.existsSync(input.archivePath)) {
    extractDir ??= fs.mkdtempSync(path.join(path.dirname(input.archivePath), "extract-"));
    extractGitPackageArchive(input.archivePath, extractDir);
  }

  const bundlePath = extractDir ? path.join(extractDir, "repo.bundle") : null;
  const tempRef = `refs/team-collab/import-${input.transferId.replace(/[^a-zA-Z0-9._-]/g, "_")}`;

  if (bundlePath && fs.existsSync(bundlePath)) {
    const listHeads = await runGit(repoRoot, ["bundle", "list-heads", bundlePath]).catch(() => ({
      stdout: "",
    }));
    const bundleRefLine = listHeads.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    const sourceRefInBundle = bundleRefLine ? bundleRefLine.split(/\s+/)[1] || "HEAD" : "HEAD";
    if (sourceRefInBundle.startsWith("-") || hasControlChar(sourceRefInBundle)) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Refusing invalid bundle ref '${sourceRefInBundle}'.`,
      };
    }
    await runGit(repoRoot, [
      "fetch",
      "--no-tags",
      "--",
      bundlePath,
      `${sourceRefInBundle}:${tempRef}`,
    ]);
  }

  try {
    const hasHeadObj = await gitRefExists(repoRoot, `${input.sourceHeadSha}^{commit}`);
    if (!hasHeadObj) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Target repository is missing source commit ${input.sourceHeadSha} after bundle import.`,
      };
    }

    const branchRef = `refs/heads/${input.resolvedBranch}`;
    const existingBranchSha = await gitRefExists(repoRoot, branchRef);

    const checkedOutMap = await listCheckedOutWorktrees(repoRoot);
    const isCheckedOut = checkedOutMap.has(input.resolvedBranch);

    if (!existingBranchSha) {
      await runGit(repoRoot, ["branch", "--", input.resolvedBranch, input.sourceHeadSha]);
      return {
        ok: true,
        createdBranch: input.resolvedBranch,
        previousBranchSha: null,
        extractDir,
      };
    }

    if (!isCheckedOut && existingBranchSha !== input.sourceHeadSha) {
      const relation = await isCommitAncestor(repoRoot, existingBranchSha, input.sourceHeadSha);
      if (relation === "diverged") {
        return {
          ok: false,
          errorCode: "transfer_failed",
          message: `Refusing to overwrite diverged target branch '${input.resolvedBranch}'.`,
        };
      }
      await runGit(repoRoot, ["branch", "-f", "--", input.resolvedBranch, input.sourceHeadSha]);
    }

    return {
      ok: true,
      createdBranch: null,
      previousBranchSha: existingBranchSha,
      extractDir,
    };
  } finally {
    await runGit(repoRoot, ["update-ref", "-d", tempRef]).catch(() => {});
  }
}

export interface ApplyGitPackageInput {
  worktreePath: string;
  extractDir?: string | null;
  manifest: CrossHostArchiveManifest;
  resolution: CrossHostBranchPlan["resolution"];
}

export type ApplyGitPackageResult =
  | { ok: true }
  | { ok: false; errorCode: CrossHostErrorCode; message: string };

/** Applies fast-forward update (for `reuse_lineage`), untracked tar.gz, staged patch, and unstaged patch to target worktree. */
export async function applyGitPackageToWorktree(
  input: ApplyGitPackageInput,
): Promise<ApplyGitPackageResult> {
  const worktreeTop = safeRealpath(input.worktreePath);

  if (input.resolution === "reuse_lineage") {
    const currentHead = await gitRefExists(worktreeTop, "HEAD");
    if (!currentHead) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: "Reused worktree has no valid HEAD.",
      };
    }
    const relation = await isCommitAncestor(
      worktreeTop,
      currentHead,
      input.manifest.sourceDigest.sourceHeadSha,
    );
    if (relation !== "ancestor") {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: "Reused worktree HEAD is not an ancestor of incoming source commit.",
      };
    }
    if (currentHead !== input.manifest.sourceDigest.sourceHeadSha) {
      await runGit(worktreeTop, ["merge", "--ff-only", input.manifest.sourceDigest.sourceHeadSha]);
    }
  }

  if (!input.extractDir || input.manifest.fastPath) {
    return { ok: true };
  }

  const stagedPatch = path.join(input.extractDir, "staged.patch");
  const hasStaged = input.manifest.hasStagedPatch && fs.existsSync(stagedPatch);
  const unstagedPatch = path.join(input.extractDir, "unstaged.patch");
  const hasUnstaged = input.manifest.hasUnstagedPatch && fs.existsSync(unstagedPatch);

  if (hasStaged) {
    try {
      await runGit(worktreeTop, [
        "-c",
        "core.autocrlf=false",
        "apply",
        "--check",
        "--index",
        "--binary",
        stagedPatch,
      ]);
    } catch (err) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Staged patch pre-check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else if (hasUnstaged) {
    try {
      await runGit(worktreeTop, [
        "-c",
        "core.autocrlf=false",
        "apply",
        "--check",
        "--binary",
        unstagedPatch,
      ]);
    } catch (err) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Unstaged patch pre-check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 1. Extract untracked files first
  const untrackedArchive = path.join(input.extractDir, "untracked.tar.gz");
  if (input.manifest.hasUntrackedArchive && fs.existsSync(untrackedArchive)) {
    const realWorktreeTop = safeRealpath(worktreeTop);
    const entries = decodeTarGz(fs.readFileSync(untrackedArchive));
    try {
      for (const entry of entries) {
        const targetPath = assertSafeRelativeExtractPath(realWorktreeTop, entry.relPath);
        assertNoSymlinkAncestors(realWorktreeTop, targetPath);
        const parentDir = path.dirname(targetPath);

        if (entry.type === "directory") {
          try {
            const existing = fs.lstatSync(targetPath);
            if (existing.isSymbolicLink()) {
              throw new SymlinkRejectedError(
                `Target directory '${entry.relPath}' is an existing symbolic link.`,
              );
            }
            if (!existing.isDirectory()) {
              fs.rmSync(targetPath, { recursive: true, force: true });
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
              throw err;
            }
          }
          fs.mkdirSync(targetPath, { recursive: true });
          if (!isInsideRoot(realWorktreeTop, safeRealpath(targetPath))) {
            throw new SymlinkRejectedError(
              `Extracted directory '${entry.relPath}' resolves outside worktree.`,
            );
          }
          continue;
        }

        fs.mkdirSync(parentDir, { recursive: true });
        if (!isInsideRoot(realWorktreeTop, safeRealpath(parentDir))) {
          throw new SymlinkRejectedError(
            `Parent directory of '${entry.relPath}' resolves outside worktree.`,
          );
        }

        try {
          fs.lstatSync(targetPath);
          fs.rmSync(targetPath, { recursive: true, force: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        }

        if (entry.type === "symlink") {
          if (path.isAbsolute(entry.linkTarget)) {
            throw new SymlinkRejectedError(
              `Refusing absolute symlink in untracked archive: ${entry.relPath}`,
            );
          }
          const resolvedDest = path.resolve(parentDir, entry.linkTarget);
          if (!isInsideRoot(realWorktreeTop, resolvedDest)) {
            throw new SymlinkRejectedError(
              `Refusing escaping symlink in untracked archive: ${entry.relPath}`,
            );
          }
          fs.symlinkSync(entry.linkTarget, targetPath);
        } else {
          fs.writeFileSync(targetPath, entry.data, { mode: entry.mode || 0o644 });
          try {
            fs.chmodSync(targetPath, entry.mode || 0o644);
          } catch {
            // Ignore chmod failures on non-POSIX filesystems
          }
        }
      }
    } catch (err) {
      if (err instanceof SymlinkRejectedError) {
        return {
          ok: false,
          errorCode: "symlink_rejected",
          message: err.message,
        };
      }
      throw err;
    }
  }

  // 2. Apply staged patch to index & working tree
  if (hasStaged) {
    try {
      await runGit(worktreeTop, [
        "-c",
        "core.autocrlf=false",
        "apply",
        "--index",
        "--binary",
        stagedPatch,
      ]);
    } catch (err) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Failed to apply staged patch: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 3. Apply unstaged patch to working tree
  if (hasUnstaged) {
    try {
      await runGit(worktreeTop, ["-c", "core.autocrlf=false", "apply", "--binary", unstagedPatch]);
    } catch (err) {
      return {
        ok: false,
        errorCode: "transfer_failed",
        message: `Failed to apply unstaged patch: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { ok: true };
}

export interface WorktreeRollbackBaseline {
  prevHeadSha: string | null;
  prevUntrackedPaths: Set<string>;
  prevHandoffMirror: Buffer | null;
}

/** Captures a reused worktree's HEAD, untracked paths, and `.paseo/HANDOFF.md` before landing changes. */
export async function captureWorktreeRollbackBaseline(
  worktreePath: string,
): Promise<WorktreeRollbackBaseline> {
  const worktreeTop = safeRealpath(worktreePath);
  const prevHeadSha = await gitRefExists(worktreeTop, "HEAD");
  const statusBuf = await runGitBuffer(worktreeTop, ["status", "--porcelain", "-z", "-uall"]).catch(
    () => Buffer.alloc(0),
  );
  const entries = parsePorcelainZ(statusBuf, "");
  const prevUntrackedPaths = new Set<string>();
  for (const entry of entries) {
    if (entry.xy === "??") {
      const rel = entry.filePath.replaceAll("\\", "/").replace(/\/+$/, "");
      if (rel) prevUntrackedPaths.add(rel);
    }
  }
  const mirrorPath = path.join(worktreeTop, HANDOFF_MIRROR_REL);
  let prevHandoffMirror: Buffer | null = null;
  if (fs.existsSync(mirrorPath)) {
    try {
      prevHandoffMirror = fs.readFileSync(mirrorPath);
    } catch {
      prevHandoffMirror = null;
    }
  }
  return { prevHeadSha, prevUntrackedPaths, prevHandoffMirror };
}

/** Restores a reused worktree back to its captured HEAD, untracked set, and `.paseo/HANDOFF.md` on failure. */
export async function rollbackReusedWorktree(
  worktreePath: string,
  baseline: WorktreeRollbackBaseline,
): Promise<void> {
  const worktreeTop = safeRealpath(worktreePath);
  if (baseline.prevHeadSha) {
    await runGit(worktreeTop, ["reset", "--hard", baseline.prevHeadSha]).catch(() => {});
  }

  const statusBuf = await runGitBuffer(worktreeTop, ["status", "--porcelain", "-z", "-uall"]).catch(
    () => Buffer.alloc(0),
  );
  const entries = parsePorcelainZ(statusBuf, "");
  for (const entry of entries) {
    if (entry.xy !== "??") continue;
    const rel = entry.filePath.replaceAll("\\", "/").replace(/\/+$/, "");
    if (!rel || baseline.prevUntrackedPaths.has(rel) || isEmbeddedGitPath(rel)) {
      continue;
    }
    const full = path.resolve(worktreeTop, rel);
    if (!full.startsWith(worktreeTop + path.sep)) continue;
    fs.rmSync(full, { recursive: true, force: true });
    let parent = path.dirname(full);
    while (parent !== worktreeTop && parent.startsWith(worktreeTop + path.sep)) {
      try {
        if (fs.readdirSync(parent).length === 0) {
          fs.rmdirSync(parent);
          parent = path.dirname(parent);
        } else {
          break;
        }
      } catch {
        break;
      }
    }
  }

  const mirrorPath = path.join(worktreeTop, HANDOFF_MIRROR_REL);
  if (baseline.prevHandoffMirror !== null) {
    fs.mkdirSync(path.dirname(mirrorPath), { recursive: true });
    fs.writeFileSync(mirrorPath, baseline.prevHandoffMirror);
  } else if (fs.existsSync(mirrorPath)) {
    fs.rmSync(mirrorPath, { force: true });
    try {
      const mirrorDir = path.dirname(mirrorPath);
      if (fs.readdirSync(mirrorDir).length === 0) {
        fs.rmdirSync(mirrorDir);
      }
    } catch {
      // Ignore cleanup failure
    }
  }
}

export interface RollbackGitLandingInput {
  repoRoot?: string | null;
  createdWorktreePath?: string | null;
  createdBranch?: string | null;
  rollbackBranchName?: string | null;
  previousBranchSha?: string | null;
  createdCloneDir?: string | null;
}

/** Cleans up newly created worktree, temporary branch refs, or newly cloned project directory on failure. */
export async function rollbackGitLanding(input: RollbackGitLandingInput): Promise<void> {
  if (input.repoRoot && input.createdWorktreePath) {
    await runGit(input.repoRoot, [
      "worktree",
      "remove",
      "--force",
      input.createdWorktreePath,
    ]).catch(() => {});
    if (fs.existsSync(input.createdWorktreePath)) {
      fs.rmSync(input.createdWorktreePath, { recursive: true, force: true });
    }
    await runGit(input.repoRoot, ["worktree", "prune"]).catch(() => {});
  }

  if (input.repoRoot) {
    const restoreBranch = input.rollbackBranchName?.trim() || input.createdBranch?.trim() || null;
    if (input.previousBranchSha && restoreBranch && isSafeGitBranchName(restoreBranch)) {
      await runGit(input.repoRoot, [
        "branch",
        "-f",
        "--",
        restoreBranch,
        input.previousBranchSha,
      ]).catch(() => {});
    } else if (input.createdBranch && isSafeGitBranchName(input.createdBranch)) {
      await runGit(input.repoRoot, ["branch", "-D", "--", input.createdBranch]).catch(() => {});
    }
  }

  if (input.createdCloneDir && fs.existsSync(input.createdCloneDir)) {
    fs.rmSync(input.createdCloneDir, { recursive: true, force: true });
  }
}
