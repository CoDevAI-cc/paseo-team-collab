import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  BOT_AVATAR_MAX_BYTES,
  BOT_CORE_MEMORY_DEFAULT_MAX_BYTES,
  BOT_SOUL_MAX_BYTES,
  BotDefinitionSchema,
  BotIdSchema,
  BotKnowledgeScopeEnumSchema,
  BotMcpServerEntrySchema,
  classifyMemoryRelPath,
  normalizeBotKnowledgeScope,
  normalizeHubBaseUrl,
  TeamMemberIdSchema,
  TeamSlugSchema,
  type BotDefinition,
  type BotKnowledgeDocSummary,
  type BotKnowledgeScope,
  type BotKnowledgeScopeInput,
  type BotMcpServerEntry,
  type BotMemoryDocSummary,
  type BotQuickAction,
  type BotRoutingPolicy,
} from "../shared/contracts.js";
import {
  ensurePrivateDir,
  resolveTeamCollabDataDir,
  writeFileAtomicSecure,
} from "./secret-store.js";

const AVATAR_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const AVATAR_EXT_CANDIDATES = [".png", ".webp", ".jpg", ".gif"] as const;

interface BotRegistryFilePayload {
  version: 1;
  bots: BotDefinition[];
  mcpTemplates: BotMcpServerEntry[];
}

interface CachedRegistry {
  mtimeMs: number;
  size: number;
  payload: BotRegistryFilePayload;
}

interface CachedArchiveMemorySummary {
  mtimeMs: number;
  size: number;
  updatedAt: string;
  snippet?: string;
}

interface CachedKnowledgeFileSummary {
  mtimeMs: number;
  size: number;
  title: string;
  whenToUse: string;
  bytes: number;
  updatedAt: string;
  snippet?: string;
}

function pruneStatCacheForDir(
  cache: Map<string, unknown>,
  dirPath: string,
  seenPaths?: ReadonlySet<string>,
): void {
  const resolvedPrefix = `${path.resolve(dirPath)}${path.sep}`;
  for (const key of cache.keys()) {
    if (key.startsWith(resolvedPrefix) && (!seenPaths || !seenPaths.has(key))) {
      cache.delete(key);
    }
  }
}

const HUB_BASELINE_SNAPSHOT_FILENAME = "hub-baseline-snapshot.json";

export const HubBaselineSnapshotSkillSchema = z.object({
  skill_id: z.string().nullable().default(null),
  skill_name: z.string(),
  version_policy: z.string(),
  pinned_version: z.string().nullable().default(null),
  resolved_version: z.string().nullable().default(null),
  source: z.string().nullable().default(null),
});
export type HubBaselineSnapshotSkill = z.infer<typeof HubBaselineSnapshotSkillSchema>;

export const HubBaselineSnapshotKnowledgeLoadoutSchema = z.object({
  code_graph_ids: z.array(z.string()).default([]),
  wiki_ids: z.array(z.string()).default([]),
  auto_mount_mcp: z.boolean().default(false),
  inject_index_summary: z.boolean().default(false),
});
export type HubBaselineSnapshotKnowledgeLoadout = z.infer<
  typeof HubBaselineSnapshotKnowledgeLoadoutSchema
>;

export const HubBaselineSnapshotSchema = z.object({
  version: z.literal(1),
  hubUrl: z
    .string()
    .trim()
    .max(1024)
    .refine((val) => normalizeHubBaseUrl(val) !== null, "Invalid Hub URL")
    .transform((val) => normalizeHubBaseUrl(val)!),
  envId: z.number().int().positive(),
  envSlug: z.string().trim().min(1).max(64),
  blueprintId: z.string().trim().min(1).max(128),
  resolvedBlueprintId: z.number().int().positive(),
  blueprintSlug: z.string().trim().min(1).max(128),
  blueprintName: z.string().trim().min(1).max(200),
  blueprintContentSha256: z.string().trim().min(1).max(128),
  detailContentSha256: z.string().trim().min(1).max(128),
  styleContentSha256: z.string().trim().min(1).max(128).nullable().catch(null).default(null),
  syncedAt: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((val) => !Number.isNaN(Date.parse(val)), "Invalid ISO timestamp"),
  soul: z.string(),
  agents: z.string(),
  skills: z.array(HubBaselineSnapshotSkillSchema).default([]),
  knowledgeLoadout: HubBaselineSnapshotKnowledgeLoadoutSchema,
});
export type HubBaselineSnapshot = z.infer<typeof HubBaselineSnapshotSchema>;

function assertSubpathInside(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error(`Refusing path outside root directory: ${candidatePath}`);
  }
  return resolvedCandidate;
}

export function assertRealpathInside(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = assertSubpathInside(resolvedRoot, candidatePath);

  let realRoot: string;
  let rootExists = false;
  try {
    const rootStat = fs.lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory root: ${rootDir}`);
    }
    realRoot = fs.realpathSync(resolvedRoot);
    rootExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
    let ancestor = path.dirname(resolvedRoot);
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        break;
      }
      ancestor = parent;
    }
    realRoot = path.join(fs.realpathSync(ancestor), path.relative(ancestor, resolvedRoot));
  }

  const rel = path.relative(resolvedRoot, resolvedCandidate);
  let current = resolvedRoot;
  let lastExisting: string | null = rootExists ? resolvedRoot : null;
  if (rel) {
    const segments = rel.split(path.sep).filter((seg) => seg.length > 0);
    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const segStat = fs.lstatSync(current);
        if (segStat.isSymbolicLink()) {
          throw new Error(`Refusing symlink in path: ${candidatePath}`);
        }
        lastExisting = current;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          break;
        }
        throw err;
      }
    }
  }

  if (lastExisting !== null) {
    const realExisting = fs.realpathSync(lastExisting);
    const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    if (realExisting !== realRoot && !realExisting.startsWith(realRootPrefix)) {
      throw new Error(`Refusing realpath outside root directory: ${candidatePath}`);
    }
  }

  return resolvedCandidate;
}

export function ensurePrivateDirTreeNoSymlink(baseRoot: string, leafDir: string): void {
  const resolvedBase = path.resolve(baseRoot);
  const resolvedLeaf = assertRealpathInside(resolvedBase, leafDir);
  const rel = path.relative(resolvedBase, resolvedLeaf);
  if (rel) {
    let cur = resolvedBase;
    const segments = rel.split(path.sep).filter((seg) => seg.length > 0);
    for (const seg of segments) {
      cur = path.join(cur, seg);
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Refusing symlink or non-directory path: ${cur}`);
        }
        try {
          fs.chmodSync(cur, 0o700);
        } catch {
          // Ignore chmod error on platforms without POSIX permission bits
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
        fs.mkdirSync(cur, { mode: 0o700 });
        try {
          fs.chmodSync(cur, 0o700);
        } catch {
          // Ignore chmod error on platforms without POSIX permission bits
        }
      }
    }
  }
  assertRealpathInside(resolvedBase, resolvedLeaf);
}

function isRegularFileOrMissing(filePath: string): "file" | "missing" | "other" {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink in path: ${filePath}`);
    }
    return st.isFile() ? "file" : "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return "missing";
    }
    throw err;
  }
}

function detectImageFormatFromBytes(
  buf: Buffer,
): { ext: ".png" | ".jpg" | ".webp" | ".gif"; mime: string } | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: ".png", mime: "image/png" };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: ".jpg", mime: "image/jpeg" };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "GIF8") {
    return { ext: ".gif", mime: "image/gif" };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: ".webp", mime: "image/webp" };
  }
  return null;
}

export const ARCHIVE_CORE_MEMORY_WRITE_ERROR =
  'Use target="core" to write root MEMORY.md (cannot write archive copy at memory/MEMORY.md).';

export const BOT_MEMORY_SNAPSHOT_DIR_NAME = ".memory-snapshots";
export const BOT_MEMORY_SNAPSHOT_MAX_PER_FILE = 10;

let memorySnapshotSeq = 0;

export function assertSoulMaxBytes(
  markdown: string,
  maxBytes: number = BOT_SOUL_MAX_BYTES,
): number {
  const bytes = Buffer.byteLength(markdown, "utf8");
  if (bytes > maxBytes) {
    throw new Error(
      `SOUL.md exceeds maxBytes (${bytes} > ${maxBytes}) / SOUL.md 超出字节上限（当前 ${bytes} 字节，上限 ${maxBytes} 字节）`,
    );
  }
  return bytes;
}

export function isReservedCoreMemoryArchivePath(normalizedRelPath: string): boolean {
  const posixNormalized = path.posix.normalize(normalizedRelPath.replace(/\\/g, "/")).toLowerCase();
  return posixNormalized === "memory/memory.md";
}

export function normalizeArchiveMemoryRelPath(rawRelPath: string): string {
  if (typeof rawRelPath !== "string") {
    throw new Error(`Invalid archive memory path: ${String(rawRelPath)}`);
  }
  if (rawRelPath.includes("\0") || rawRelPath.includes("\\")) {
    throw new Error(`Invalid archive memory path: ${rawRelPath}`);
  }
  const trimmed = rawRelPath.trim();
  if (!trimmed || trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Invalid archive memory path: ${rawRelPath}`);
  }
  const cleaned = trimmed.replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\0")) {
    throw new Error(`Invalid archive memory path: ${rawRelPath}`);
  }
  const withPrefix = cleaned.startsWith("memory/") ? cleaned : `memory/${cleaned}`;
  const withExt = withPrefix.endsWith(".md") ? withPrefix : `${withPrefix}.md`;
  if (!/^memory\/[a-zA-Z0-9._/-]+\.md$/.test(withExt)) {
    throw new Error(`Invalid archive memory filename: ${rawRelPath}`);
  }
  // Keep reserved core-memory aliases (e.g. memory/./MEMORY.md, memory//MEMORY.md)
  // canonicalized so write guards return ARCHIVE_CORE_MEMORY_WRITE_ERROR.
  if (isReservedCoreMemoryArchivePath(withExt)) {
    return path.posix.normalize(withExt);
  }
  if (cleaned.endsWith("/") || withExt.includes("//")) {
    throw new Error(`Invalid archive memory path: ${rawRelPath}`);
  }
  for (const seg of withExt.split("/")) {
    if (!seg || seg === "." || seg === ".." || seg === ".md") {
      throw new Error(`Invalid archive memory path: ${rawRelPath}`);
    }
  }
  if (
    !/^memory\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+\.md$/.test(withExt) ||
    path.posix.normalize(withExt) !== withExt ||
    !withExt.startsWith("memory/")
  ) {
    throw new Error(`Invalid archive memory filename: ${rawRelPath}`);
  }
  return withExt;
}

export function normalizeProfileId(rawId: string): string {
  const cleaned = rawId.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(cleaned)) {
    throw new Error(`Invalid profile id: ${rawId}`);
  }
  return cleaned;
}

export function normalizeKnowledgeRelPath(rawRelPath: string): string {
  if (typeof rawRelPath !== "string") {
    throw new Error(`Invalid knowledge path: ${String(rawRelPath)}`);
  }
  if (rawRelPath.includes("\0")) {
    throw new Error(`Invalid knowledge path: ${rawRelPath}`);
  }
  const trimmed = rawRelPath.trim();
  if (!trimmed) {
    throw new Error(`Invalid knowledge path: ${rawRelPath}`);
  }
  const mapped = trimmed.replace(/\\/g, "/");
  if (
    mapped.startsWith("/") ||
    mapped.endsWith("/") ||
    mapped.includes("//") ||
    mapped.includes("..")
  ) {
    throw new Error(`Invalid knowledge path: ${rawRelPath}`);
  }
  const segments = mapped.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Invalid knowledge path: ${rawRelPath}`);
    }
  }
  if (mapped === "knowledge" || mapped === ".md" || mapped === "knowledge/.md") {
    throw new Error(`Invalid knowledge filename: ${rawRelPath}`);
  }
  const withPrefix = mapped.startsWith("knowledge/") ? mapped : `knowledge/${mapped}`;
  const withExt = withPrefix.endsWith(".md") ? withPrefix : `${withPrefix}.md`;
  if (!/^knowledge\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+\.md$/.test(withExt)) {
    throw new Error(`Invalid knowledge filename: ${rawRelPath}`);
  }
  for (const seg of withExt.split("/")) {
    if (!seg || seg === "." || seg === ".." || seg === ".md") {
      throw new Error(`Invalid knowledge filename: ${rawRelPath}`);
    }
  }
  if (path.posix.normalize(withExt) !== withExt || !withExt.startsWith("knowledge/")) {
    throw new Error(`Invalid knowledge filename: ${rawRelPath}`);
  }
  return withExt;
}

export function normalizeSkillReferenceRelPath(rawRelPath: string): string {
  const cleaned = rawRelPath.replace(/\\/g, "/").trim().replace(/^\/+/, "").replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\0")) {
    throw new Error(`Invalid skill file path: ${rawRelPath}`);
  }
  if (cleaned === "scripts" || cleaned.startsWith("scripts/") || cleaned.includes("/scripts/")) {
    throw new Error("Modifying skill scripts/ is prohibited");
  }
  const withPrefix = cleaned.startsWith("references/") ? cleaned : `references/${cleaned}`;
  const withExt = withPrefix.endsWith(".md") ? withPrefix : `${withPrefix}.md`;
  if (!/^references\/(?:[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+\.md$/.test(withExt)) {
    throw new Error(`Invalid skill reference path: ${rawRelPath}`);
  }
  return withExt;
}

export function parseKnowledgeFrontmatter(
  markdown: string,
  fallbackRelPath: string,
): { title: string; whenToUse: string; snippet: string } {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const baseName = path.basename(fallbackRelPath, ".md") || "knowledge";
  let title = baseName;
  let whenToUse = "";

  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (fmMatch?.[1]) {
    for (const line of fmMatch[1].split("\n")) {
      const colonIdx = line.indexOf(":");
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      let val = line.slice(colonIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1).trim();
      }
      if (key === "title" && val) {
        title = val.slice(0, 120);
      } else if ((key === "when_to_use" || key === "whentouse" || key === "description") && val) {
        whenToUse = val.slice(0, 300);
      }
    }
  }

  const body = fmMatch ? normalized.slice(fmMatch[0].length) : normalized;
  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const headingLine = lines.find((line) => line.startsWith("#"));
  if (title === baseName && headingLine) {
    title =
      headingLine
        .replace(/^#+\s*/, "")
        .trim()
        .slice(0, 120) || baseName;
  }
  const snippetSource =
    lines.find((line) => !line.startsWith("#")) ??
    (lines[0] ? lines[0].replace(/^#+\s*/, "").trim() : "");

  return {
    title,
    whenToUse,
    snippet: snippetSource.slice(0, 140),
  };
}

function normalizeBotStoreDataDir(customDataDir?: string): string {
  const resolved = resolveTeamCollabDataDir(customDataDir);
  try {
    const real = fs.realpathSync(resolved);
    const st = fs.lstatSync(real);
    if (!st.isDirectory()) {
      throw new Error(`Refusing non-directory dataDir: ${resolved}`);
    }
    return real;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
    try {
      const linkStat = fs.lstatSync(resolved);
      if (linkStat.isSymbolicLink()) {
        throw new Error(`Refusing dangling symlink dataDir: ${resolved}`);
      }
      if (!linkStat.isDirectory()) {
        throw new Error(`Refusing non-directory dataDir: ${resolved}`);
      }
    } catch (lerr) {
      if ((lerr as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw lerr;
      }
    }
    return resolved;
  }
}

export class BotStore {
  readonly dataDir: string;
  readonly botsRootDir: string;
  readonly profilesRootDir: string;
  readonly knowledgeRootDir: string;
  readonly hostKnowledgeDir: string;
  readonly sharedKnowledgeDir: string;
  readonly teamKnowledgeRootDir: string;
  readonly memberKnowledgeRootDir: string;
  readonly registryPath: string;
  private registryCache: CachedRegistry | null = null;
  private readonly archiveMemoryStatCache = new Map<string, CachedArchiveMemorySummary>();
  private readonly knowledgeFileStatCache = new Map<string, CachedKnowledgeFileSummary>();
  private readonly avatarDataUriCache = new Map<
    string,
    {
      filePath: string | null;
      mtimeMs: number;
      ctimeMs: number;
      ino: number;
      size: number;
      dataUri: string | null;
    }
  >();
  private static readonly AVATAR_CACHE_MAX_ENTRIES = 256;

  constructor(options?: { dataDir?: string }) {
    this.dataDir = normalizeBotStoreDataDir(options?.dataDir);
    this.botsRootDir = path.join(this.dataDir, "bots");
    this.profilesRootDir = path.join(this.dataDir, "profiles");
    this.knowledgeRootDir = path.join(this.dataDir, "knowledge");
    this.hostKnowledgeDir = path.join(this.knowledgeRootDir, "host");
    this.sharedKnowledgeDir = path.join(this.knowledgeRootDir, "shared");
    this.teamKnowledgeRootDir = path.join(this.knowledgeRootDir, "teams");
    this.memberKnowledgeRootDir = path.join(this.knowledgeRootDir, "members");
    this.registryPath = path.join(this.botsRootDir, "bots-registry.json");
    ensurePrivateDir(this.botsRootDir);
    ensurePrivateDir(this.profilesRootDir);
    ensurePrivateDir(path.join(this.profilesRootDir, "members"));
    ensurePrivateDir(path.join(this.profilesRootDir, "teams"));
    ensurePrivateDir(this.knowledgeRootDir);
    ensurePrivateDir(this.hostKnowledgeDir);
    ensurePrivateDir(this.teamKnowledgeRootDir);
    ensurePrivateDir(this.memberKnowledgeRootDir);
  }

  resolveHostKnowledgeDir(): string {
    return assertSubpathInside(this.knowledgeRootDir, this.hostKnowledgeDir);
  }

  resolveTeamKnowledgeDir(teamSlug: string): string {
    const validTeamSlug = TeamSlugSchema.parse(teamSlug);
    return assertSubpathInside(
      this.teamKnowledgeRootDir,
      path.join(this.teamKnowledgeRootDir, validTeamSlug),
    );
  }

  resolveMemberKnowledgeDir(memberId: string): string {
    const validMemberId = TeamMemberIdSchema.parse(memberId);
    return assertSubpathInside(
      this.memberKnowledgeRootDir,
      path.join(this.memberKnowledgeRootDir, validMemberId),
    );
  }

  resolveBotDir(botId: string): string {
    const validId = BotIdSchema.parse(botId);
    const candidate = path.join(this.botsRootDir, validId);
    return assertSubpathInside(this.botsRootDir, candidate);
  }

  resolveBotMemoryDir(botId: string): string {
    const botDir = this.resolveBotDir(botId);
    return assertSubpathInside(botDir, path.join(botDir, "memory"));
  }

  resolveBotMemorySnapshotsDir(botId: string): string {
    const botDir = this.resolveBotDir(botId);
    return assertSubpathInside(botDir, path.join(botDir, BOT_MEMORY_SNAPSHOT_DIR_NAME));
  }

  private resolveMemorySnapshotBucket(
    botId: string,
    relPath: string,
  ): {
    botDir: string;
    snapshotsDir: string;
    bucketDir: string;
    canonicalRelPath: string;
  } {
    if (typeof relPath !== "string" || !relPath.trim()) {
      throw new Error(`Invalid memory snapshot path: ${String(relPath)}`);
    }
    if (relPath.includes("\0") || relPath.includes("\\")) {
      throw new Error(`Invalid memory snapshot path: ${relPath}`);
    }
    let canonicalRelPath: string;
    if (relPath === "MEMORY.md") {
      canonicalRelPath = "MEMORY.md";
    } else {
      const normalized = normalizeArchiveMemoryRelPath(relPath);
      if (isReservedCoreMemoryArchivePath(normalized)) {
        throw new Error(ARCHIVE_CORE_MEMORY_WRITE_ERROR);
      }
      canonicalRelPath = path.posix.normalize(normalized);
      if (!canonicalRelPath.startsWith("memory/") || canonicalRelPath.includes("..")) {
        throw new Error(`Invalid memory snapshot path: ${relPath}`);
      }
    }

    const botDir = this.resolveBotDir(botId);
    const snapshotsDir = this.resolveBotMemorySnapshotsDir(botId);
    assertRealpathInside(botDir, snapshotsDir);

    const hashHex = crypto
      .createHash("sha256")
      .update(canonicalRelPath, "utf8")
      .digest("hex")
      .slice(0, 16);
    const slug =
      canonicalRelPath
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 40) || "doc";
    const bucketKey = `${slug}--${hashHex}`;

    const classified = classifyMemoryRelPath(canonicalRelPath);
    let bucketDir: string;
    if (classified.scope === "private") {
      const ownerId = classified.ownerMemberId ?? "";
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(ownerId) || ownerId === "." || ownerId === "..") {
        throw new Error(`Invalid private memory owner segment in path: ${relPath}`);
      }
      bucketDir = path.join(snapshotsDir, "private", ownerId, bucketKey);
    } else {
      bucketDir = path.join(snapshotsDir, "shared", bucketKey);
    }

    const verifiedBucketDir = assertRealpathInside(
      botDir,
      assertRealpathInside(snapshotsDir, bucketDir),
    );
    return { botDir, snapshotsDir, bucketDir: verifiedBucketDir, canonicalRelPath };
  }

  saveMemorySnapshot(
    botId: string,
    relPath: string,
    previousContent: string,
    options?: { maxSnapshots?: number },
  ): { snapshotPath: string; relPath: string; bytes: number; createdAt: string } {
    const { botDir, snapshotsDir, bucketDir, canonicalRelPath } = this.resolveMemorySnapshotBucket(
      botId,
      relPath,
    );
    const maxSnapshots = Math.max(
      1,
      Math.floor(options?.maxSnapshots ?? BOT_MEMORY_SNAPSHOT_MAX_PER_FILE),
    );

    ensurePrivateDirTreeNoSymlink(botDir, bucketDir);
    assertRealpathInside(botDir, snapshotsDir);
    assertRealpathInside(snapshotsDir, bucketDir);

    const nowMs = Date.now();
    memorySnapshotSeq = (memorySnapshotSeq + 1) % 0x1000000;
    const seqHex = memorySnapshotSeq.toString(16).padStart(6, "0");
    const randHex = crypto.randomBytes(3).toString("hex");
    const filename = `${String(nowMs).padStart(15, "0")}-${seqHex}-${randHex}.md`;
    const snapshotPath = assertRealpathInside(snapshotsDir, path.join(bucketDir, filename));

    writeFileAtomicSecure(snapshotPath, previousContent, 0o600);

    // Re-verify post-write containment and regular-file type.
    const verifiedPath = assertRealpathInside(
      botDir,
      assertRealpathInside(snapshotsDir, snapshotPath),
    );
    const writtenStat = fs.lstatSync(verifiedPath);
    if (writtenStat.isSymbolicLink() || !writtenStat.isFile()) {
      throw new Error(`Refusing non-regular or symlink memory snapshot file: ${verifiedPath}`);
    }

    // Best-effort rolling prune inside this file's bucket directory.
    try {
      const entries = fs
        .readdirSync(bucketDir, { withFileTypes: true })
        .filter((entry) => !entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a));
      for (const staleName of entries.slice(maxSnapshots)) {
        const stalePath = assertRealpathInside(bucketDir, path.join(bucketDir, staleName));
        try {
          const st = fs.lstatSync(stalePath);
          if (!st.isSymbolicLink() && st.isFile()) {
            fs.unlinkSync(stalePath);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw err;
          }
        }
      }
    } catch {
      // Snapshot is already persisted; keep write succeeding if stale-prune hits transient error.
    }

    return {
      snapshotPath: verifiedPath,
      relPath: canonicalRelPath,
      bytes: Buffer.byteLength(previousContent, "utf8"),
      createdAt: new Date(nowMs).toISOString(),
    };
  }

  resolveBotKnowledgeDir(botId: string): string {
    const botDir = this.resolveBotDir(botId);
    return assertSubpathInside(botDir, path.join(botDir, "knowledge"));
  }

  resolveBotSkillsDir(botId: string): string {
    const botDir = this.resolveBotDir(botId);
    return assertSubpathInside(botDir, path.join(botDir, "skills"));
  }

  ensureBotDir(
    botId: string,
    initialSoul = "",
    initialCoreMemory = "",
    initialAgents?: string,
  ): string {
    const botDir = this.resolveBotDir(botId);
    const soulPath = path.join(botDir, "SOUL.md");
    const shouldWriteInitialSoul = !fs.existsSync(soulPath);
    if (shouldWriteInitialSoul) {
      assertSoulMaxBytes(initialSoul);
    }

    const memoryDir = this.resolveBotMemoryDir(botId);
    const knowledgeDir = this.resolveBotKnowledgeDir(botId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    ensurePrivateDir(botDir);
    ensurePrivateDir(memoryDir);
    ensurePrivateDir(knowledgeDir);
    ensurePrivateDir(skillsDir);

    if (shouldWriteInitialSoul) {
      writeFileAtomicSecure(soulPath, initialSoul, 0o600);
    }

    const agentsPath = path.join(botDir, "AGENTS.md");
    if (initialAgents !== undefined && !fs.existsSync(agentsPath)) {
      writeFileAtomicSecure(agentsPath, initialAgents, 0o600);
    }

    const memoryPath = path.join(botDir, "MEMORY.md");
    if (!fs.existsSync(memoryPath)) {
      writeFileAtomicSecure(memoryPath, initialCoreMemory, 0o600);
    }
    return botDir;
  }

  readRegistry(): BotRegistryFilePayload {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.registryPath);
    } catch {
      this.registryCache = null;
      return { version: 1, bots: [], mcpTemplates: [] };
    }

    if (
      this.registryCache &&
      this.registryCache.mtimeMs === stat.mtimeMs &&
      this.registryCache.size === stat.size
    ) {
      return {
        version: 1,
        bots: structuredClone(this.registryCache.payload.bots),
        mcpTemplates: structuredClone(this.registryCache.payload.mcpTemplates),
      };
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.registryPath, "utf8")) as {
        bots?: unknown[];
        mcpTemplates?: unknown[];
      };
      const bots: BotDefinition[] = [];
      const seenBots = new Set<string>();
      for (const rawBot of Array.isArray(parsed?.bots) ? parsed.bots : []) {
        const res = BotDefinitionSchema.safeParse(rawBot);
        if (res.success && !seenBots.has(res.data.id)) {
          seenBots.add(res.data.id);
          bots.push(res.data);
        }
      }

      const mcpTemplates: BotMcpServerEntry[] = [];
      const seenTemplates = new Set<string>();
      for (const rawTpl of Array.isArray(parsed?.mcpTemplates) ? parsed.mcpTemplates : []) {
        const res = BotMcpServerEntrySchema.safeParse(rawTpl);
        if (res.success && !seenTemplates.has(res.data.id)) {
          seenTemplates.add(res.data.id);
          mcpTemplates.push(res.data);
        }
      }

      const payload: BotRegistryFilePayload = { version: 1, bots, mcpTemplates };
      this.registryCache = { mtimeMs: stat.mtimeMs, size: stat.size, payload };
      return structuredClone(payload);
    } catch {
      this.registryCache = null;
      return { version: 1, bots: [], mcpTemplates: [] };
    }
  }

  writeRegistry(bots: readonly BotDefinition[], mcpTemplates: readonly BotMcpServerEntry[]): void {
    const payload: BotRegistryFilePayload = {
      version: 1,
      bots: [...bots],
      mcpTemplates: [...mcpTemplates],
    };
    this.registryCache = null;
    writeFileAtomicSecure(this.registryPath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  }

  seedRegistryIfEmpty(
    seedBots: readonly BotDefinition[] | undefined,
    seedTemplates: readonly BotMcpServerEntry[] | undefined,
  ): void {
    const safeBots = Array.isArray(seedBots) ? seedBots : [];
    const safeTemplates = Array.isArray(seedTemplates) ? seedTemplates : [];
    if (fs.existsSync(this.registryPath)) {
      return;
    }
    if (safeBots.length === 0 && safeTemplates.length === 0) {
      return;
    }
    this.writeRegistry(safeBots, safeTemplates);
  }

  listBots(): BotDefinition[] {
    return this.readRegistry().bots;
  }

  getBot(botId: string): BotDefinition | null {
    const validId = BotIdSchema.safeParse(botId);
    if (!validId.success) {
      return null;
    }
    return this.readRegistry().bots.find((b) => b.id === validId.data) ?? null;
  }

  upsertBot(
    bot: Omit<BotDefinition, "routingPolicy" | "quickActions"> & {
      routingPolicy?: BotRoutingPolicy | null;
      quickActions?: BotQuickAction[] | null;
    },
  ): BotDefinition {
    const rawCandidate = { ...bot };
    if (rawCandidate.routingPolicy === null) {
      delete rawCandidate.routingPolicy;
    }
    if (rawCandidate.quickActions === null) {
      rawCandidate.quickActions = [];
    }
    const parsed = BotDefinitionSchema.parse(rawCandidate);
    const normalized =
      parsed.scope === "team" && parsed.isPrimaryPersonalBot
        ? BotDefinitionSchema.parse({ ...parsed, isPrimaryPersonalBot: false })
        : parsed;
    const valid =
      normalized.isPrimaryPersonalBot && normalized.hidden
        ? BotDefinitionSchema.parse({ ...normalized, hidden: false })
        : normalized;
    const current = this.readRegistry();
    const idx = current.bots.findIndex((b) => b.id === valid.id);
    const nextBots = [...current.bots];
    if (idx === -1) {
      nextBots.push(valid);
    } else {
      nextBots[idx] = valid;
    }
    this.writeRegistry(nextBots, current.mcpTemplates);
    return valid;
  }

  patchBot(
    botId: string,
    updater: (current: BotDefinition) => Omit<BotDefinition, "routingPolicy" | "quickActions"> & {
      routingPolicy?: BotRoutingPolicy | null;
      quickActions?: BotQuickAction[] | null;
    },
  ): BotDefinition | null {
    const validId = BotIdSchema.safeParse(botId);
    if (!validId.success) {
      return null;
    }
    const current = this.readRegistry();
    const idx = current.bots.findIndex((b) => b.id === validId.data);
    if (idx === -1) {
      return null;
    }
    const existing = current.bots[idx]!;
    const candidate = { ...updater(existing), id: existing.id };
    if (candidate.routingPolicy === null) {
      delete candidate.routingPolicy;
    }
    if (candidate.quickActions === null) {
      candidate.quickActions = [];
    }
    const parsed = BotDefinitionSchema.parse(candidate);
    const normalized =
      parsed.scope === "team" && parsed.isPrimaryPersonalBot
        ? BotDefinitionSchema.parse({ ...parsed, isPrimaryPersonalBot: false })
        : parsed;
    const valid =
      normalized.isPrimaryPersonalBot && normalized.hidden
        ? BotDefinitionSchema.parse({ ...normalized, hidden: false })
        : normalized;
    const nextBots = [...current.bots];
    nextBots[idx] = valid;
    this.writeRegistry(nextBots, current.mcpTemplates);
    return valid;
  }

  setBotRoutingPolicy(botId: string, routingPolicy: BotRoutingPolicy | null): BotDefinition | null {
    return this.patchBot(botId, (current) => ({
      ...current,
      routingPolicy,
      updatedAt: new Date().toISOString(),
    }));
  }

  upsertBotWithPrimaryExclusivity(bot: BotDefinition): {
    bot: BotDefinition;
    demotedBotIds: string[];
  } {
    const parsed = BotDefinitionSchema.parse(bot);
    const normalized =
      parsed.scope === "team" && parsed.isPrimaryPersonalBot
        ? BotDefinitionSchema.parse({ ...parsed, isPrimaryPersonalBot: false })
        : parsed;
    const valid =
      normalized.isPrimaryPersonalBot && normalized.hidden
        ? BotDefinitionSchema.parse({ ...normalized, hidden: false })
        : normalized;
    const current = this.readRegistry();
    const ownerKey = valid.ownerMemberId.trim().toLowerCase();
    const demotedBotIds: string[] = [];
    const nextBots: BotDefinition[] = [];
    let replaced = false;

    for (const existing of current.bots) {
      if (existing.id === valid.id) {
        nextBots.push(valid);
        replaced = true;
        continue;
      }
      if (
        valid.isPrimaryPersonalBot &&
        existing.scope === "personal" &&
        existing.ownerMemberId.trim().toLowerCase() === ownerKey &&
        existing.isPrimaryPersonalBot
      ) {
        demotedBotIds.push(existing.id);
        nextBots.push({
          ...existing,
          isPrimaryPersonalBot: false,
          updatedAt: valid.updatedAt,
        });
        continue;
      }
      nextBots.push(existing);
    }

    if (!replaced) {
      nextBots.push(valid);
    }
    this.writeRegistry(nextBots, current.mcpTemplates);
    return { bot: valid, demotedBotIds };
  }

  clearPrimaryPersonalBotForMember(memberId: string, updatedAt?: string): string[] {
    const memberKey = memberId.trim().toLowerCase();
    if (!memberKey) {
      return [];
    }
    const current = this.readRegistry();
    const demotedBotIds: string[] = [];
    const nextUpdatedAt = updatedAt ?? new Date().toISOString();
    const nextBots = current.bots.map((existing) => {
      if (
        existing.scope === "personal" &&
        existing.ownerMemberId.trim().toLowerCase() === memberKey &&
        existing.isPrimaryPersonalBot === true
      ) {
        demotedBotIds.push(existing.id);
        return {
          ...existing,
          isPrimaryPersonalBot: false,
          updatedAt: nextUpdatedAt,
        };
      }
      return existing;
    });
    if (demotedBotIds.length > 0) {
      this.writeRegistry(nextBots, current.mcpTemplates);
    }
    return demotedBotIds;
  }

  removeBotRecord(botId: string): boolean {
    const current = this.readRegistry();
    const nextBots = current.bots.filter((b) => b.id !== botId);
    if (nextBots.length === current.bots.length) {
      return false;
    }
    this.writeRegistry(nextBots, current.mcpTemplates);
    return true;
  }

  listMcpTemplates(): BotMcpServerEntry[] {
    return this.readRegistry().mcpTemplates;
  }

  upsertMcpTemplate(template: BotMcpServerEntry): BotMcpServerEntry[] {
    const valid = BotMcpServerEntrySchema.parse(template);
    const current = this.readRegistry();
    const next = [...current.mcpTemplates];
    const idx = next.findIndex((item) => item.id === valid.id);
    if (idx === -1) {
      next.push(valid);
    } else {
      next[idx] = valid;
    }
    this.writeRegistry(current.bots, next);
    return next;
  }

  removeMcpTemplate(templateId: string): { removed: boolean; templates: BotMcpServerEntry[] } {
    const current = this.readRegistry();
    const next = current.mcpTemplates.filter((item) => item.id !== templateId);
    const removed = next.length !== current.mcpTemplates.length;
    if (removed) {
      this.writeRegistry(current.bots, next);
    }
    return { removed, templates: next };
  }

  private readBotRootFileWithMeta(
    botId: string,
    filename: "SOUL.md" | "AGENTS.md" | "USER.md",
  ): { content: string; exists: boolean } {
    const botDir = this.resolveBotDir(botId);
    const filePath = assertSubpathInside(botDir, path.join(botDir, filename));
    try {
      const lstat = fs.lstatSync(filePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return { content: "", exists: false };
      }
      return { content: fs.readFileSync(filePath, "utf8"), exists: true };
    } catch {
      return { content: "", exists: false };
    }
  }

  private deleteBotRootFile(botId: string, filename: "SOUL.md" | "AGENTS.md" | "USER.md"): boolean {
    const botDir = this.resolveBotDir(botId);
    const filePath = assertSubpathInside(botDir, path.join(botDir, filename));
    try {
      const lstat = fs.lstatSync(filePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new Error(`Refusing non-regular or symlink bot file: ${filePath}`);
      }
      fs.unlinkSync(filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  readSoulWithMeta(botId: string): { content: string; exists: boolean } {
    return this.readBotRootFileWithMeta(botId, "SOUL.md");
  }

  readSoul(botId: string): string {
    return this.readSoulWithMeta(botId).content;
  }

  writeSoul(botId: string, markdown: string, maxBytes: number = BOT_SOUL_MAX_BYTES): void {
    assertSoulMaxBytes(markdown, maxBytes);
    const botDir = this.ensureBotDir(botId);
    writeFileAtomicSecure(path.join(botDir, "SOUL.md"), markdown, 0o600);
  }

  deleteSoul(botId: string): boolean {
    return this.deleteBotRootFile(botId, "SOUL.md");
  }

  readAgents(botId: string): { content: string; exists: boolean } {
    return this.readBotRootFileWithMeta(botId, "AGENTS.md");
  }

  writeAgents(botId: string, markdown: string): void {
    const botDir = this.ensureBotDir(botId);
    writeFileAtomicSecure(path.join(botDir, "AGENTS.md"), markdown, 0o600);
  }

  deleteAgents(botId: string): boolean {
    return this.deleteBotRootFile(botId, "AGENTS.md");
  }

  readUserOverrideWithMeta(botId: string): { content: string; exists: boolean } {
    return this.readBotRootFileWithMeta(botId, "USER.md");
  }

  readUserOverride(botId: string): string {
    return this.readUserOverrideWithMeta(botId).content;
  }

  writeUserOverride(botId: string, markdown: string): void {
    const botDir = this.ensureBotDir(botId);
    writeFileAtomicSecure(path.join(botDir, "USER.md"), markdown, 0o600);
  }

  deleteUserOverride(botId: string): boolean {
    return this.deleteBotRootFile(botId, "USER.md");
  }

  private resolveProfilePath(scope: "member" | "team", targetId: string): string {
    const normalized = normalizeProfileId(targetId);
    const subDir = scope === "member" ? "members" : "teams";
    const dir = assertSubpathInside(this.profilesRootDir, path.join(this.profilesRootDir, subDir));
    ensurePrivateDir(dir);
    return assertSubpathInside(dir, path.join(dir, `${normalized}.md`));
  }

  readProfile(
    scope: "member" | "team",
    targetId: string,
  ): { markdown: string; updatedAt: string | null } {
    const filePath = this.resolveProfilePath(scope, targetId);
    try {
      const lstat = fs.lstatSync(filePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return { markdown: "", updatedAt: null };
      }
      const stat = fs.statSync(filePath);
      return {
        markdown: fs.readFileSync(filePath, "utf8"),
        updatedAt: stat.mtime.toISOString(),
      };
    } catch {
      return { markdown: "", updatedAt: null };
    }
  }

  writeProfile(
    scope: "member" | "team",
    targetId: string,
    markdown: string,
  ): { markdown: string; updatedAt: string } {
    const filePath = this.resolveProfilePath(scope, targetId);
    writeFileAtomicSecure(filePath, markdown, 0o600);
    const stat = fs.statSync(filePath);
    return { markdown, updatedAt: stat.mtime.toISOString() };
  }

  readMemberProfile(memberId: string): { markdown: string; updatedAt: string | null } {
    return this.readProfile("member", memberId);
  }

  writeMemberProfile(memberId: string, markdown: string): { markdown: string; updatedAt: string } {
    return this.writeProfile("member", memberId, markdown);
  }

  readTeamProfile(teamSlug: string): { markdown: string; updatedAt: string | null } {
    return this.readProfile("team", teamSlug);
  }

  writeTeamProfile(teamSlug: string, markdown: string): { markdown: string; updatedAt: string } {
    return this.writeProfile("team", teamSlug, markdown);
  }

  readCoreMemoryWithMeta(
    botId: string,
    options?: { rejectSymlink?: boolean },
  ): { content: string; bytes: number; updatedAt: string; exists: boolean } {
    const botDir = this.resolveBotDir(botId);
    const memoryPath = assertRealpathInside(botDir, path.join(botDir, "MEMORY.md"));
    try {
      const stat = fs.lstatSync(memoryPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        if (options?.rejectSymlink) {
          throw new Error(`Refusing non-regular or symlink MEMORY.md file: ${memoryPath}`);
        }
        return { content: "", bytes: 0, updatedAt: new Date(0).toISOString(), exists: false };
      }
      const content = fs.readFileSync(memoryPath, "utf8");
      return {
        content,
        bytes: Buffer.byteLength(content, "utf8"),
        updatedAt: stat.mtime.toISOString(),
        exists: true,
      };
    } catch (err) {
      if (options?.rejectSymlink && (err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
      return { content: "", bytes: 0, updatedAt: new Date(0).toISOString(), exists: false };
    }
  }

  readCoreMemory(botId: string): { content: string; bytes: number; updatedAt: string } {
    const { content, bytes, updatedAt } = this.readCoreMemoryWithMeta(botId);
    return { content, bytes, updatedAt };
  }

  writeCoreMemory(
    botId: string,
    markdown: string,
    maxBytes: number = BOT_CORE_MEMORY_DEFAULT_MAX_BYTES,
  ): { bytes: number; updatedAt: string } {
    const bytes = Buffer.byteLength(markdown, "utf8");
    if (bytes > maxBytes) {
      throw new Error(`MEMORY.md exceeds maxBytes (${bytes} > ${maxBytes})`);
    }
    const existingBotDir = this.resolveBotDir(botId);
    const existingMemoryPath = assertRealpathInside(
      existingBotDir,
      path.join(existingBotDir, "MEMORY.md"),
    );
    if (isRegularFileOrMissing(existingMemoryPath) === "other") {
      throw new Error(`Refusing non-regular MEMORY.md path: ${existingMemoryPath}`);
    }
    const botDir = this.ensureBotDir(botId);
    const memoryPath = assertRealpathInside(botDir, path.join(botDir, "MEMORY.md"));
    if (isRegularFileOrMissing(memoryPath) === "other") {
      throw new Error(`Refusing non-regular MEMORY.md path: ${memoryPath}`);
    }
    writeFileAtomicSecure(memoryPath, markdown, 0o600);
    const verifiedPath = assertRealpathInside(botDir, memoryPath);
    const stat = fs.lstatSync(verifiedPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing non-regular or symlink MEMORY.md path: ${verifiedPath}`);
    }
    return { bytes, updatedAt: stat.mtime.toISOString() };
  }

  listArchiveMemories(
    botId: string,
    filter?: { includePrivate?: boolean; allowedPrivateMemberId?: string | null },
  ): BotMemoryDocSummary[] {
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    if (!fs.existsSync(memoryDir)) {
      pruneStatCacheForDir(this.archiveMemoryStatCache, memoryDir);
      return [];
    }
    const includePrivate = filter?.includePrivate !== false;
    const allowedPrivateOwner = filter?.allowedPrivateMemberId
      ? filter.allowedPrivateMemberId.trim().toLowerCase()
      : null;
    const seenPaths = new Set<string>();
    const out: BotMemoryDocSummary[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = assertSubpathInside(memoryDir, path.join(dir, entry.name));
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          seenPaths.add(fullPath);
          const stat = fs.statSync(fullPath);
          const relPath = path.relative(botDir, fullPath).replace(/\\/g, "/");
          const classified = classifyMemoryRelPath(relPath);
          if (classified.scope === "private") {
            if (!includePrivate) {
              continue;
            }
            if (allowedPrivateOwner && classified.ownerMemberId !== allowedPrivateOwner) {
              continue;
            }
          }
          const cached = this.archiveMemoryStatCache.get(fullPath);
          let updatedAt: string;
          let snippet: string | undefined;
          if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            updatedAt = cached.updatedAt;
            snippet = cached.snippet;
          } else {
            const raw = fs.readFileSync(fullPath, "utf8");
            const firstLine = raw
              .split(/\r?\n/)
              .map((line) => line.trim())
              .find((line) => line.length > 0);
            updatedAt = stat.mtime.toISOString();
            snippet = firstLine ? firstLine.slice(0, 140) : undefined;
            this.archiveMemoryStatCache.set(fullPath, {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              updatedAt,
              ...(snippet ? { snippet } : {}),
            });
          }
          out.push({
            relPath,
            bytes: stat.size,
            updatedAt,
            scope: classified.scope,
            ownerMemberId: classified.ownerMemberId,
            ...(snippet ? { snippet } : {}),
          });
        }
      }
    };
    walk(memoryDir);
    pruneStatCacheForDir(this.archiveMemoryStatCache, memoryDir, seenPaths);
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
  }

  readRecentDailyMemories(
    botId: string,
    days: number,
  ): Array<{ relPath: string; date: string; content: string; updatedAt: string }> {
    const boundedDays = Math.max(0, Math.min(30, Math.floor(days)));
    if (boundedDays <= 0) {
      return [];
    }
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    const dailyDir = assertSubpathInside(memoryDir, path.join(memoryDir, "daily"));
    if (!fs.existsSync(dailyDir)) {
      return [];
    }
    const entries: Array<{ relPath: string; date: string; content: string; updatedAt: string }> =
      [];
    for (const dirent of fs.readdirSync(dailyDir, { withFileTypes: true })) {
      if (dirent.isSymbolicLink() || !dirent.isFile() || !dirent.name.endsWith(".md")) {
        continue;
      }
      const fullPath = assertSubpathInside(dailyDir, path.join(dailyDir, dirent.name));
      const stat = fs.statSync(fullPath);
      const relPath = path.relative(botDir, fullPath).replace(/\\/g, "/");
      entries.push({
        relPath,
        date: dirent.name.replace(/\.md$/i, ""),
        content: fs.readFileSync(fullPath, "utf8"),
        updatedAt: stat.mtime.toISOString(),
      });
    }
    entries.sort((a, b) => b.date.localeCompare(a.date));
    return entries.slice(0, boundedDays);
  }

  readExpiredDailyMemories(
    botId: string,
    options: { olderThanDays: number; nowMs?: number },
  ): Array<{ relPath: string; date: string; content: string; updatedAt: string }> {
    if (
      typeof options.olderThanDays !== "number" ||
      !Number.isFinite(options.olderThanDays) ||
      options.olderThanDays < 0
    ) {
      throw new RangeError(
        `olderThanDays must be a finite non-negative number (received ${String(options.olderThanDays)})`,
      );
    }
    const olderThanDays = Math.floor(options.olderThanDays);
    const now = new Date(options.nowMs ?? Date.now());
    const todayUtcDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    const dailyDir = assertRealpathInside(
      botDir,
      assertSubpathInside(memoryDir, path.join(memoryDir, "daily")),
    );
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(dailyDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return [];
      }
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Refusing non-regular or symlink daily memory directory: ${dailyDir}`);
    }

    const dailyFileRe = /^(\d{4})-(\d{2})-(\d{2})\.md$/i;
    const msPerDay = 86_400_000;
    const entries: Array<{ relPath: string; date: string; content: string; updatedAt: string }> =
      [];
    for (const dirent of fs.readdirSync(dailyDir, { withFileTypes: true })) {
      if (dirent.isSymbolicLink() || !dirent.isFile()) {
        continue;
      }
      const match = dailyFileRe.exec(dirent.name);
      if (!match) {
        continue;
      }
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const fileUtcDayMs = Date.UTC(year, month - 1, day);
      const parsed = new Date(fileUtcDayMs);
      if (
        parsed.getUTCFullYear() !== year ||
        parsed.getUTCMonth() !== month - 1 ||
        parsed.getUTCDate() !== day
      ) {
        continue;
      }
      const ageDays = (todayUtcDayMs - fileUtcDayMs) / msPerDay;
      if (ageDays <= olderThanDays) {
        continue;
      }
      const fullPath = assertRealpathInside(
        dailyDir,
        assertSubpathInside(dailyDir, path.join(dailyDir, dirent.name)),
      );
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      const relPath = path.relative(botDir, fullPath).replace(/\\/g, "/");
      entries.push({
        relPath,
        date: `${match[1]}-${match[2]}-${match[3]}`,
        content: fs.readFileSync(fullPath, "utf8"),
        updatedAt: stat.mtime.toISOString(),
      });
    }
    entries.sort((a, b) => a.date.localeCompare(b.date));
    return entries;
  }

  private resolveKnowledgeScope(
    scopeInput: BotKnowledgeScopeInput,
    scopeId?: string,
  ): { scope: BotKnowledgeScope; scopeId: string | null; rootDir: string } {
    const scope = BotKnowledgeScopeEnumSchema.parse(normalizeBotKnowledgeScope(scopeInput));
    if (scope === "host") {
      if (scopeId !== undefined && scopeId.trim().length > 0) {
        throw new Error("scopeId is not allowed for host-scoped knowledge");
      }
      return { scope: "host", scopeId: null, rootDir: this.resolveHostKnowledgeDir() };
    }
    if (typeof scopeId !== "string" || !scopeId.trim()) {
      throw new Error(`scopeId is required for ${scope}-scoped knowledge`);
    }
    if (scope === "team") {
      const validId = TeamSlugSchema.parse(scopeId);
      return { scope: "team", scopeId: validId, rootDir: this.resolveTeamKnowledgeDir(validId) };
    }
    if (scope === "member") {
      const validId = TeamMemberIdSchema.parse(scopeId);
      return {
        scope: "member",
        scopeId: validId,
        rootDir: this.resolveMemberKnowledgeDir(validId),
      };
    }
    const validBotId = BotIdSchema.parse(scopeId);
    return { scope: "bot", scopeId: validBotId, rootDir: this.resolveBotKnowledgeDir(validBotId) };
  }

  private readKnowledgeFileInRoot(
    rootDir: string,
    subRel: string,
  ): { content: string; updatedAt: string } | null {
    assertRealpathInside(this.dataDir, rootDir);
    const targetPath = assertRealpathInside(rootDir, path.join(rootDir, subRel));
    const kind = isRegularFileOrMissing(targetPath);
    if (kind !== "file") {
      return null;
    }
    const stat = fs.statSync(targetPath);
    const content = fs.readFileSync(targetPath, "utf8");
    return { content, updatedAt: stat.mtime.toISOString() };
  }

  private unlinkKnowledgeFileInRoot(rootDir: string, subRel: string): boolean {
    assertRealpathInside(this.dataDir, rootDir);
    const targetPath = assertRealpathInside(rootDir, path.join(rootDir, subRel));
    const kind = isRegularFileOrMissing(targetPath);
    if (kind !== "file") {
      return false;
    }
    try {
      fs.unlinkSync(targetPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  private listKnowledgeInDir(
    scope: BotKnowledgeScope,
    rootDir: string,
    scopeId?: string,
  ): BotKnowledgeDocSummary[] {
    assertRealpathInside(this.dataDir, rootDir);
    if (!fs.existsSync(rootDir)) {
      pruneStatCacheForDir(this.knowledgeFileStatCache, rootDir);
      return [];
    }
    assertRealpathInside(rootDir, rootDir);
    const seenPaths = new Set<string>();
    const out: BotKnowledgeDocSummary[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
          continue;
        }
        const fullPath = assertRealpathInside(rootDir, path.join(dir, entry.name));
        let st: fs.Stats;
        try {
          st = fs.lstatSync(fullPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            continue;
          }
          throw err;
        }
        if (st.isSymbolicLink()) {
          continue;
        }
        if (st.isDirectory()) {
          walk(fullPath);
        } else if (st.isFile() && entry.name.endsWith(".md")) {
          seenPaths.add(fullPath);
          const subRel = path.relative(rootDir, fullPath).replace(/\\/g, "/");
          const relPath = `knowledge/${subRel}`;
          const cached = this.knowledgeFileStatCache.get(fullPath);
          let title: string;
          let whenToUse: string;
          let bytes: number;
          let updatedAt: string;
          let snippet: string | undefined;
          if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
            title = cached.title;
            whenToUse = cached.whenToUse;
            bytes = cached.bytes;
            updatedAt = cached.updatedAt;
            snippet = cached.snippet;
          } else {
            const raw = fs.readFileSync(fullPath, "utf8");
            const meta = parseKnowledgeFrontmatter(raw, relPath);
            title = meta.title;
            whenToUse = meta.whenToUse;
            bytes = Buffer.byteLength(raw, "utf8");
            updatedAt = st.mtime.toISOString();
            snippet = meta.snippet;
            this.knowledgeFileStatCache.set(fullPath, {
              mtimeMs: st.mtimeMs,
              size: st.size,
              title,
              whenToUse,
              bytes,
              updatedAt,
              ...(snippet ? { snippet } : {}),
            });
          }
          out.push({
            scope,
            ...(scopeId !== undefined ? { scopeId } : {}),
            relPath,
            title,
            whenToUse,
            bytes,
            updatedAt,
            ...(snippet ? { snippet } : {}),
          });
        }
      }
    };
    walk(rootDir);
    pruneStatCacheForDir(this.knowledgeFileStatCache, rootDir, seenPaths);
    out.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return out;
  }

  listHostKnowledge(): BotKnowledgeDocSummary[] {
    const hostDocs = this.listKnowledgeInDir("host", this.resolveHostKnowledgeDir());
    const seen = new Set(hostDocs.map((doc) => doc.relPath));
    assertRealpathInside(this.dataDir, this.sharedKnowledgeDir);
    if (!fs.existsSync(this.sharedKnowledgeDir)) {
      return hostDocs;
    }
    const legacyDocs = this.listKnowledgeInDir("host", this.sharedKnowledgeDir);
    const merged = [...hostDocs];
    for (const doc of legacyDocs) {
      if (!seen.has(doc.relPath)) {
        seen.add(doc.relPath);
        merged.push(doc);
      }
    }
    merged.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return merged;
  }

  listSharedKnowledge(): BotKnowledgeDocSummary[] {
    return this.listHostKnowledge();
  }

  listTeamKnowledge(teamSlug: string): BotKnowledgeDocSummary[] {
    const validTeamSlug = TeamSlugSchema.parse(teamSlug);
    return this.listKnowledgeInDir(
      "team",
      this.resolveTeamKnowledgeDir(validTeamSlug),
      validTeamSlug,
    );
  }

  listMemberKnowledge(memberId: string): BotKnowledgeDocSummary[] {
    const validMemberId = TeamMemberIdSchema.parse(memberId);
    return this.listKnowledgeInDir(
      "member",
      this.resolveMemberKnowledgeDir(validMemberId),
      validMemberId,
    );
  }

  listBotKnowledge(botId: string): BotKnowledgeDocSummary[] {
    const validBotId = BotIdSchema.parse(botId);
    return this.listKnowledgeInDir("bot", this.resolveBotKnowledgeDir(validBotId), validBotId);
  }

  listKnowledgeByScope(
    scopeInput: BotKnowledgeScopeInput,
    scopeId?: string,
  ): BotKnowledgeDocSummary[] {
    const resolved = this.resolveKnowledgeScope(scopeInput, scopeId);
    if (resolved.scope === "host") {
      return this.listHostKnowledge();
    }
    return this.listKnowledgeInDir(resolved.scope, resolved.rootDir, resolved.scopeId ?? undefined);
  }

  readKnowledgeDoc(
    scopeInput: BotKnowledgeScopeInput,
    relPath: string,
    scopeId?: string,
  ): {
    scope: BotKnowledgeScope;
    scopeId: string | null;
    relPath: string;
    title: string;
    whenToUse: string;
    content: string;
    updatedAt: string;
  } | null {
    const resolved = this.resolveKnowledgeScope(scopeInput, scopeId);
    const normalized = normalizeKnowledgeRelPath(relPath);
    const subRel = normalized.slice("knowledge/".length);

    let loaded = this.readKnowledgeFileInRoot(resolved.rootDir, subRel);
    if (loaded === null && resolved.scope === "host") {
      loaded = this.readKnowledgeFileInRoot(this.sharedKnowledgeDir, subRel);
    }
    if (loaded === null) {
      return null;
    }
    const meta = parseKnowledgeFrontmatter(loaded.content, normalized);
    return {
      scope: resolved.scope,
      scopeId: resolved.scopeId,
      relPath: normalized,
      title: meta.title,
      whenToUse: meta.whenToUse,
      content: loaded.content,
      updatedAt: loaded.updatedAt,
    };
  }

  writeKnowledgeDoc(
    scopeInput: BotKnowledgeScopeInput,
    relPath: string,
    markdown: string,
    scopeId?: string,
  ): BotKnowledgeDocSummary {
    const resolved = this.resolveKnowledgeScope(scopeInput, scopeId);
    const normalized = normalizeKnowledgeRelPath(relPath);
    const subRel = normalized.slice("knowledge/".length);

    if (resolved.scope === "bot") {
      assertRealpathInside(this.dataDir, this.resolveBotDir(resolved.scopeId!));
      assertRealpathInside(this.dataDir, resolved.rootDir);
      this.ensureBotDir(resolved.scopeId!);
    }

    ensurePrivateDirTreeNoSymlink(this.dataDir, resolved.rootDir);
    const targetPath = assertRealpathInside(resolved.rootDir, path.join(resolved.rootDir, subRel));
    ensurePrivateDirTreeNoSymlink(resolved.rootDir, path.dirname(targetPath));

    try {
      const existingStat = fs.lstatSync(targetPath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new Error(`Refusing non-regular or symlink knowledge target: ${targetPath}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }

    assertRealpathInside(resolved.rootDir, targetPath);
    writeFileAtomicSecure(targetPath, markdown, 0o600);
    const stat = fs.statSync(targetPath);

    if (resolved.scope === "host") {
      try {
        const sharedRootStat = fs.lstatSync(this.sharedKnowledgeDir);
        if (!sharedRootStat.isSymbolicLink() && sharedRootStat.isDirectory()) {
          assertRealpathInside(this.dataDir, this.sharedKnowledgeDir);
          const sharedTarget = assertRealpathInside(
            this.sharedKnowledgeDir,
            path.join(this.sharedKnowledgeDir, subRel),
          );
          const sharedFileStat = fs.lstatSync(sharedTarget);
          if (sharedFileStat.isFile() && !sharedFileStat.isSymbolicLink()) {
            fs.unlinkSync(sharedTarget);
          }
        }
      } catch {
        // Ignore ENOENT, legacy symlinks, dirs, or cleanup errors after host/ write succeeded
      }
    }

    const meta = parseKnowledgeFrontmatter(markdown, normalized);
    return {
      scope: resolved.scope,
      ...(resolved.scopeId !== null ? { scopeId: resolved.scopeId } : {}),
      relPath: normalized,
      title: meta.title,
      whenToUse: meta.whenToUse,
      bytes: Buffer.byteLength(markdown, "utf8"),
      updatedAt: stat.mtime.toISOString(),
      ...(meta.snippet ? { snippet: meta.snippet } : {}),
    };
  }

  deleteKnowledgeDoc(
    scopeInput: BotKnowledgeScopeInput,
    relPath: string,
    scopeId?: string,
  ): boolean {
    const resolved = this.resolveKnowledgeScope(scopeInput, scopeId);
    const normalized = normalizeKnowledgeRelPath(relPath);
    const subRel = normalized.slice("knowledge/".length);

    if (resolved.scope === "host") {
      assertRealpathInside(this.dataDir, resolved.rootDir);
      assertRealpathInside(resolved.rootDir, path.join(resolved.rootDir, subRel));
      assertRealpathInside(this.dataDir, this.sharedKnowledgeDir);
      if (fs.existsSync(this.sharedKnowledgeDir)) {
        assertRealpathInside(this.sharedKnowledgeDir, path.join(this.sharedKnowledgeDir, subRel));
      }
      const deletedHost = this.unlinkKnowledgeFileInRoot(resolved.rootDir, subRel);
      const deletedShared = this.unlinkKnowledgeFileInRoot(this.sharedKnowledgeDir, subRel);
      return deletedHost || deletedShared;
    }

    return this.unlinkKnowledgeFileInRoot(resolved.rootDir, subRel);
  }

  moveKnowledgeDoc(params: {
    fromScope: BotKnowledgeScopeInput;
    fromScopeId?: string;
    fromRelPath: string;
    toScope: BotKnowledgeScopeInput;
    toScopeId?: string;
    toRelPath?: string;
    overwrite?: boolean;
  }): { doc: BotKnowledgeDocSummary; overwritten: boolean } {
    const fromResolved = this.resolveKnowledgeScope(params.fromScope, params.fromScopeId);
    const toResolved = this.resolveKnowledgeScope(params.toScope, params.toScopeId);
    const fromNormalized = normalizeKnowledgeRelPath(params.fromRelPath);
    const toNormalized = normalizeKnowledgeRelPath(params.toRelPath ?? params.fromRelPath);

    if (
      fromResolved.scope === toResolved.scope &&
      (fromResolved.scopeId ?? null) === (toResolved.scopeId ?? null) &&
      fromNormalized === toNormalized
    ) {
      const targetLabel = `${fromResolved.scope}${fromResolved.scopeId ? `:${fromResolved.scopeId}` : ""}/${fromNormalized}`;
      throw new Error(
        `Invalid knowledge move (400): source and destination are identical (${targetLabel})`,
      );
    }

    const sourceDoc = this.readKnowledgeDoc(
      fromResolved.scope,
      fromNormalized,
      fromResolved.scopeId ?? undefined,
    );
    if (sourceDoc === null) {
      const fromLabel = `${fromResolved.scope}${fromResolved.scopeId ? `:${fromResolved.scopeId}` : ""}/${fromNormalized}`;
      throw new Error(`Knowledge document not found (404): ${fromLabel}`);
    }

    const existingTarget = this.readKnowledgeDoc(
      toResolved.scope,
      toNormalized,
      toResolved.scopeId ?? undefined,
    );
    if (existingTarget !== null && params.overwrite !== true) {
      const toLabel = `${toResolved.scope}${toResolved.scopeId ? `:${toResolved.scopeId}` : ""}/${toNormalized}`;
      throw new Error(`Knowledge target already exists (409 conflict): ${toLabel}`);
    }

    // Write target atomically (0o600) first; only delete source after write succeeds.
    const savedDoc = this.writeKnowledgeDoc(
      toResolved.scope,
      toNormalized,
      sourceDoc.content,
      toResolved.scopeId ?? undefined,
    );
    this.deleteKnowledgeDoc(fromResolved.scope, fromNormalized, fromResolved.scopeId ?? undefined);
    return {
      doc: savedDoc,
      overwritten: existingTarget !== null,
    };
  }

  readArchiveMemory(
    botId: string,
    relPath: string,
    options?: { rejectSymlink?: boolean },
  ): { relPath: string; content: string; bytes: number; updatedAt: string } | null {
    const normalized = normalizeArchiveMemoryRelPath(relPath);
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    const target = assertRealpathInside(
      botDir,
      assertSubpathInside(memoryDir, path.join(botDir, normalized)),
    );
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        if (options?.rejectSymlink) {
          throw new Error(`Refusing non-regular or symlink archive memory file: ${target}`);
        }
        return null;
      }
      const content = fs.readFileSync(target, "utf8");
      return {
        relPath: normalized,
        content,
        bytes: Buffer.byteLength(content, "utf8"),
        updatedAt: stat.mtime.toISOString(),
      };
    } catch (err) {
      if (options?.rejectSymlink && (err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
      return null;
    }
  }

  writeArchiveMemory(
    botId: string,
    relPath: string,
    markdown: string,
  ): { relPath: string; bytes: number; updatedAt: string } {
    const normalized = normalizeArchiveMemoryRelPath(relPath);
    if (isReservedCoreMemoryArchivePath(normalized)) {
      throw new Error(ARCHIVE_CORE_MEMORY_WRITE_ERROR);
    }
    const existingBotDir = this.resolveBotDir(botId);
    const existingMemoryDir = this.resolveBotMemoryDir(botId);
    assertRealpathInside(
      existingBotDir,
      assertSubpathInside(existingMemoryDir, path.join(existingBotDir, normalized)),
    );
    const botDir = this.ensureBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    const target = assertRealpathInside(
      botDir,
      assertSubpathInside(memoryDir, path.join(botDir, normalized)),
    );
    ensurePrivateDirTreeNoSymlink(botDir, path.dirname(target));
    if (isRegularFileOrMissing(target) === "other") {
      throw new Error(`Refusing non-regular archive memory path: ${target}`);
    }
    writeFileAtomicSecure(target, markdown, 0o600);
    const verifiedTarget = assertRealpathInside(botDir, assertSubpathInside(memoryDir, target));
    const stat = fs.lstatSync(verifiedTarget);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing non-regular or symlink archive memory file: ${verifiedTarget}`);
    }
    return {
      relPath: normalized,
      bytes: Buffer.byteLength(markdown, "utf8"),
      updatedAt: stat.mtime.toISOString(),
    };
  }

  deleteArchiveMemory(botId: string, relPath: string): boolean {
    const normalized = normalizeArchiveMemoryRelPath(relPath);
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    const target = assertRealpathInside(
      botDir,
      assertSubpathInside(memoryDir, path.join(botDir, normalized)),
    );
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Refusing non-regular or symlink archive memory file: ${target}`);
      }
      fs.unlinkSync(target);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  saveAvatarDataUri(botId: string, dataUri: string | null): string | null {
    const botDir = this.ensureBotDir(botId);
    if (dataUri === null) {
      for (const ext of AVATAR_EXT_CANDIDATES) {
        const existing = path.join(botDir, `avatar${ext}`);
        if (fs.existsSync(existing)) {
          fs.rmSync(existing, { force: true });
        }
      }
      this.avatarDataUriCache.delete(botId);
      return null;
    }
    const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
      dataUri.trim(),
    );
    if (!match) {
      throw new Error("Avatar must be a valid base64 PNG/JPEG/WEBP/GIF data URI");
    }
    const rawBuf = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
    if (rawBuf.length === 0 || rawBuf.length > BOT_AVATAR_MAX_BYTES) {
      throw new Error(`Avatar exceeds size limit (${rawBuf.length} > ${BOT_AVATAR_MAX_BYTES})`);
    }
    const detected = detectImageFormatFromBytes(rawBuf);
    if (!detected) {
      throw new Error("Uploaded avatar bytes do not match a valid PNG/JPEG/WEBP/GIF image");
    }
    const target = assertSubpathInside(botDir, path.join(botDir, `avatar${detected.ext}`));
    const tmpPath = `${target}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, rawBuf, { mode: 0o600 });
    fs.renameSync(tmpPath, target);
    for (const ext of AVATAR_EXT_CANDIDATES) {
      if (ext === detected.ext) continue;
      const existing = path.join(botDir, `avatar${ext}`);
      if (fs.existsSync(existing)) {
        fs.rmSync(existing, { force: true });
      }
    }
    this.avatarDataUriCache.delete(botId);
    return `data:${detected.mime};base64,${rawBuf.toString("base64")}`;
  }

  readAvatarDataUri(botId: string): string | null {
    const botDir = this.resolveBotDir(botId);
    let foundPath: string | null = null;
    let foundExt: string | null = null;
    let foundMtimeMs = -1;
    let foundCtimeMs = -1;
    let foundIno = -1;
    let foundSize = -1;

    for (const ext of AVATAR_EXT_CANDIDATES) {
      const candidate = path.join(botDir, `avatar${ext}`);
      try {
        const stat = fs.lstatSync(candidate);
        if (
          stat.isSymbolicLink() ||
          !stat.isFile() ||
          stat.size === 0 ||
          stat.size > BOT_AVATAR_MAX_BYTES
        ) {
          continue;
        }
        foundPath = candidate;
        foundExt = ext;
        foundMtimeMs = stat.mtimeMs;
        foundCtimeMs = stat.ctimeMs;
        foundIno = stat.ino;
        foundSize = stat.size;
        break;
      } catch {
        // Missing or unreadable candidate; continue checking other extensions
      }
    }

    const cached = this.avatarDataUriCache.get(botId);
    if (
      cached &&
      cached.filePath === foundPath &&
      cached.mtimeMs === foundMtimeMs &&
      cached.ctimeMs === foundCtimeMs &&
      cached.ino === foundIno &&
      cached.size === foundSize
    ) {
      return cached.dataUri;
    }

    let dataUri: string | null = null;
    if (foundPath && foundExt) {
      try {
        const buf = fs.readFileSync(foundPath);
        if (buf.length === 0 || buf.length > BOT_AVATAR_MAX_BYTES) {
          this.avatarDataUriCache.delete(botId);
          return null;
        }
        const mime = AVATAR_MIME_BY_EXT[foundExt] ?? "image/png";
        dataUri = `data:${mime};base64,${buf.toString("base64")}`;
      } catch {
        // Do not poison cache on transient read errors
        this.avatarDataUriCache.delete(botId);
        return null;
      }
    }

    if (
      !this.avatarDataUriCache.has(botId) &&
      this.avatarDataUriCache.size >= BotStore.AVATAR_CACHE_MAX_ENTRIES
    ) {
      const oldestKey = this.avatarDataUriCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.avatarDataUriCache.delete(oldestKey);
      }
    }
    this.avatarDataUriCache.set(botId, {
      filePath: foundPath,
      mtimeMs: foundMtimeMs,
      ctimeMs: foundCtimeMs,
      ino: foundIno,
      size: foundSize,
      dataUri,
    });
    return dataUri;
  }

  deleteBotDir(botId: string): void {
    const botDir = this.resolveBotDir(botId);
    if (fs.existsSync(botDir)) {
      fs.rmSync(botDir, { recursive: true, force: true });
    }
    this.avatarDataUriCache.delete(botId);
    pruneStatCacheForDir(this.archiveMemoryStatCache, botDir);
    pruneStatCacheForDir(this.knowledgeFileStatCache, botDir);
  }

  listPrivateSkills(botId: string): Array<{ id: string; filePath: string; markdown: string }> {
    const skillsDir = this.resolveBotSkillsDir(botId);
    if (!fs.existsSync(skillsDir)) {
      return [];
    }
    const entries: Array<{ id: string; filePath: string; markdown: string }> = [];
    for (const dirent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (dirent.isSymbolicLink() || !dirent.isDirectory()) {
        continue;
      }
      const validId = BotIdSchema.safeParse(dirent.name);
      if (!validId.success) {
        continue;
      }
      const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validId.data));
      const skillFile = assertSubpathInside(skillDir, path.join(skillDir, "SKILL.md"));
      try {
        const lstat = fs.lstatSync(skillFile);
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          continue;
        }
        const markdown = fs.readFileSync(skillFile, "utf8");
        entries.push({
          id: validId.data,
          filePath: skillFile,
          markdown,
        });
      } catch {
        // Ignore unreadable or missing SKILL.md
      }
    }
    entries.sort((a, b) => a.id.localeCompare(b.id));
    return entries;
  }

  readPrivateSkill(botId: string, skillId: string): string | null {
    const validSkillId = BotIdSchema.parse(skillId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validSkillId));
    const skillFile = assertSubpathInside(skillDir, path.join(skillDir, "SKILL.md"));
    try {
      const lstat = fs.lstatSync(skillFile);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return null;
      }
      return fs.readFileSync(skillFile, "utf8");
    } catch {
      return null;
    }
  }

  writePrivateSkill(botId: string, skillId: string, markdown: string): string {
    const validSkillId = BotIdSchema.parse(skillId);
    this.ensureBotDir(botId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validSkillId));
    ensurePrivateDir(skillDir);
    const skillFile = assertSubpathInside(skillDir, path.join(skillDir, "SKILL.md"));
    writeFileAtomicSecure(skillFile, markdown, 0o600);
    return skillFile;
  }

  deletePrivateSkill(botId: string, skillId: string): boolean {
    const validSkillId = BotIdSchema.parse(skillId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validSkillId));
    if (!fs.existsSync(skillDir)) {
      return false;
    }
    fs.rmSync(skillDir, { recursive: true, force: true });
    return true;
  }

  deletePrivateSkillMainFile(botId: string, skillId: string): boolean {
    const validSkillId = BotIdSchema.parse(skillId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validSkillId));
    const skillFile = assertSubpathInside(skillDir, path.join(skillDir, "SKILL.md"));
    try {
      const lstat = fs.lstatSync(skillFile);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new Error(`Refusing non-regular or symlink skill file: ${skillFile}`);
      }
      fs.unlinkSync(skillFile);
      try {
        if (fs.readdirSync(skillDir).length === 0) {
          fs.rmdirSync(skillDir);
        }
      } catch {
        // Keep dir if non-empty or already removed
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  private collectSkillSubfiles(skillDir: string, folderName: "references" | "scripts"): string[] {
    const subDir = assertSubpathInside(skillDir, path.join(skillDir, folderName));
    if (!fs.existsSync(subDir)) {
      return [];
    }
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
          continue;
        }
        const fullPath = assertSubpathInside(subDir, path.join(dir, entry.name));
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile()) {
          const rel = path.relative(skillDir, fullPath).replace(/\\/g, "/");
          out.push(rel);
        }
      }
    };
    walk(subDir);
    out.sort((a, b) => a.localeCompare(b));
    return out;
  }

  listPrivateSkillBundleFiles(
    botId: string,
    skillId: string,
  ): { referenceFiles: string[]; scriptFiles: string[] } {
    const validSkillId = BotIdSchema.parse(skillId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validSkillId));
    if (!fs.existsSync(skillDir)) {
      return { referenceFiles: [], scriptFiles: [] };
    }
    return {
      referenceFiles: this.collectSkillSubfiles(skillDir, "references").filter((rel) =>
        rel.endsWith(".md"),
      ),
      scriptFiles: this.collectSkillSubfiles(skillDir, "scripts"),
    };
  }

  readPrivateSkillReference(botId: string, skillId: string, relPath: string): string | null {
    const validSkillId = BotIdSchema.parse(skillId);
    const normalized = normalizeSkillReferenceRelPath(relPath);
    const skillsDir = this.resolveBotSkillsDir(botId);
    const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validSkillId));
    const targetFile = assertSubpathInside(skillDir, path.join(skillDir, normalized));
    try {
      const lstat = fs.lstatSync(targetFile);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return null;
      }
      return fs.readFileSync(targetFile, "utf8");
    } catch {
      return null;
    }
  }

  writePrivateSkillReference(
    botId: string,
    skillId: string,
    relPath: string,
    markdown: string,
  ): string {
    const validSkillId = BotIdSchema.parse(skillId);
    const normalized = normalizeSkillReferenceRelPath(relPath);
    this.ensureBotDir(botId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validSkillId));
    const targetFile = assertSubpathInside(skillDir, path.join(skillDir, normalized));
    ensurePrivateDir(path.dirname(targetFile));
    writeFileAtomicSecure(targetFile, markdown, 0o600);
    return targetFile;
  }

  deletePrivateSkillReference(botId: string, skillId: string, relPath: string): boolean {
    const validSkillId = BotIdSchema.parse(skillId);
    const normalized = normalizeSkillReferenceRelPath(relPath);
    const skillsDir = this.resolveBotSkillsDir(botId);
    const skillDir = assertSubpathInside(skillsDir, path.join(skillsDir, validSkillId));
    const targetFile = assertSubpathInside(skillDir, path.join(skillDir, normalized));
    if (!fs.existsSync(targetFile)) {
      return false;
    }
    fs.rmSync(targetFile, { force: true });
    return true;
  }

  readHubBaselineSnapshot(botId: string): HubBaselineSnapshot | null {
    const validId = BotIdSchema.safeParse(botId);
    if (!validId.success) {
      return null;
    }
    const botDir = this.resolveBotDir(validId.data);
    const snapshotPath = assertSubpathInside(
      botDir,
      path.join(botDir, HUB_BASELINE_SNAPSHOT_FILENAME),
    );
    try {
      const lstat = fs.lstatSync(snapshotPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return null;
      }
      const rawJson: unknown = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
      const parsed = HubBaselineSnapshotSchema.safeParse(rawJson);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  writeHubBaselineSnapshot(botId: string, snapshot: HubBaselineSnapshot): HubBaselineSnapshot {
    const parsed = HubBaselineSnapshotSchema.parse(snapshot);
    const botDir = this.ensureBotDir(botId);
    const snapshotPath = assertSubpathInside(
      botDir,
      path.join(botDir, HUB_BASELINE_SNAPSHOT_FILENAME),
    );
    writeFileAtomicSecure(snapshotPath, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
    return parsed;
  }
}
