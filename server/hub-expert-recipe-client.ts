import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { normalizeHubBaseUrl, type BotHubBinding } from "../shared/bots.js";
import { assertRealpathInside, ensurePrivateDirTreeNoSymlink, type BotStore } from "./bot-store.js";
import {
  doesHubMatchBinding,
  extractSafeErrorCode,
  extractSafeEtag,
  formatIfNoneMatchHeader,
} from "./hub-baseline-client.js";
import {
  loadHubCredentials,
  type HubCredentials,
  type HubCredentialsLoadResult,
} from "./hub-credentials.js";
import { resolveTeamCollabDataDir } from "./secret-store.js";

const DEFAULT_RECIPE_TIMEOUT_MS = 10_000;
const MAX_LOCAL_EXCERPT_BYTES = 1024;
const MAX_CACHE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RESOLVE_BATCH_SIZE = 20;
const CACHE_SCHEMA_VERSION = 1;
const LOCAL_RECIPE_FILENAME = "expert-recipes.md";

export const RECIPE_REF_LABEL_KEY = "recipe" as const;
export const ADHOC_RECIPE_PREFIX = "adhoc:" as const;
export const RECIPE_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ADHOC_SHORT_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const VERSION_LABEL_PATTERN = /^v([1-9]\d*)$/;

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_PATH_TOKENS = ["/", "\\", "..", "\0"] as const;

export const HubExpertRecipeScopeSchema = z.enum(["host", "shared", "team", "member", "bot"]);
export type HubExpertRecipeScope = z.infer<typeof HubExpertRecipeScopeSchema>;

export const HubExpertRecipeStatusSchema = z.enum(["draft", "active", "deprecated", "archived"]);
export type HubExpertRecipeStatus = z.infer<typeof HubExpertRecipeStatusSchema>;

export const HubExpertRecipeVersionStatusSchema = z.enum(["published", "rolled_back"]);

export const HubExpertRecipeSkillRefSchema = z.object({
  skill_id: z.string(),
  skill_name: z.string(),
  skill_version_id: z.string(),
  pinned_version: z.string(),
  bundle_sha256: z.string(),
  intake_scan_id: z.string(),
});
export type HubExpertRecipeSkillRef = z.infer<typeof HubExpertRecipeSkillRefSchema>;

export const HubExpertRecipeModelDefaultsSchema = z
  .object({
    profile: z.string().optional(),
    provider: z.string().optional(),
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    reviewMode: z.union([z.string(), z.boolean()]).optional(),
    virtualModel: z.string().nullable().optional(),
  })
  .strict();
export type HubExpertRecipeModelDefaults = z.infer<typeof HubExpertRecipeModelDefaultsSchema>;

export const HubExpertRecipePermissionTemplateSchema = z.object({
  readonly: z.boolean().optional(),
  leaf: z.boolean().optional(),
  lazyToolConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  requiredCaps: z.array(z.string()).optional(),
  allowInteractiveMode: z.boolean().optional(),
  maxToolCalls: z.number().nullable().optional(),
});
export type HubExpertRecipePermissionTemplate = z.infer<
  typeof HubExpertRecipePermissionTemplateSchema
>;

/** Mirrors P2-2 `PublicAgentRecipeDto` (`6928ef0c`). */
export const HubExpertRecipeDtoSchema = z.object({
  id: z.number().int().positive(),
  recipeId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string(),
  description: z.string().nullable().optional().default(null),
  scope: HubExpertRecipeScopeSchema,
  envId: z.number().int().positive().nullable().optional().default(null),
  envSlug: z.string().nullable().optional().default(null),
  sharedGroupId: z.number().int().positive().nullable().optional().default(null),
  teamSlug: z.string().nullable().optional().default(null),
  ownerUserId: z.number().int().positive().nullable().optional().default(null),
  ownerMemberId: z.string().nullable().optional().default(null),
  ownerBotId: z.string().nullable().optional().default(null),
  activeVersion: z.number().int().positive().nullable().optional().default(null),
  versionLabel: z.string().nullable().optional().default(null),
  recipeRef: z.string().nullable().optional().default(null),
  canaryVersion: z.number().int().positive().nullable().optional().default(null),
  canaryVersionLabel: z.string().nullable().optional().default(null),
  canaryRatio: z.number().optional().default(0),
  status: HubExpertRecipeStatusSchema,
  isArchived: z.boolean().optional().default(false),
  createdAt: z.string().optional().default(""),
  updatedAt: z.string().optional().default(""),
});
export type HubExpertRecipeDto = z.infer<typeof HubExpertRecipeDtoSchema>;

/** Mirrors P2-2 `PublicAgentRecipeVersionDto` (`6928ef0c`). */
export const HubExpertRecipeVersionDtoSchema = z.object({
  id: z.number().int().positive(),
  recipeId: z.number().int().positive(),
  version: z.number().int().positive(),
  versionLabel: z.string().min(1),
  role_prompt_md: z.string(),
  skill_refs: z.array(HubExpertRecipeSkillRefSchema),
  model_defaults: z.record(z.string(), z.unknown()),
  permission_template: z.record(z.string(), z.unknown()),
  rubric: z.record(z.string(), z.unknown()),
  content_sha256: z.unknown().optional(),
  status: HubExpertRecipeVersionStatusSchema.optional().default("published"),
  isYanked: z.boolean().optional().default(false),
  publishedByUserId: z.number().int().positive().nullable().optional().default(null),
  publishedByMemberId: z.string().nullable().optional().default(null),
  publishedAt: z.string().optional().default(""),
  rolledBackAt: z.string().nullable().optional().default(null),
  rolledBackByUserId: z.number().int().positive().nullable().optional().default(null),
  rolledBackByMemberId: z.string().nullable().optional().default(null),
  rollbackReason: z.string().nullable().optional().default(null),
});
export type HubExpertRecipeVersionDto = z.infer<typeof HubExpertRecipeVersionDtoSchema>;

export const HubExpertRecipeDetailResponseSchema = z.object({
  ok: z.literal(true),
  recipe: HubExpertRecipeDtoSchema,
  version: HubExpertRecipeVersionDtoSchema.nullable(),
});
export type HubExpertRecipeDetailResponse = z.infer<typeof HubExpertRecipeDetailResponseSchema>;

export const HubExpertRecipeListResponseSchema = z.object({
  ok: z.literal(true),
  recipes: z.array(HubExpertRecipeDtoSchema),
  total: z.number().int().nonnegative(),
});
export type HubExpertRecipeListResponse = z.infer<typeof HubExpertRecipeListResponseSchema>;

export const HubExpertRecipeResolveItemResultSchema = z.discriminatedUnion("status", [
  z.object({
    recipeRef: z.string(),
    status: z.literal("resolved"),
    recipe: HubExpertRecipeDtoSchema,
    version: HubExpertRecipeVersionDtoSchema.nullable(),
    etag: z.string(),
  }),
  z.object({
    recipeRef: z.string(),
    status: z.enum(["not_found", "digest_mismatch", "version_unavailable", "adhoc_forbidden"]),
    code: z.string(),
    error: z.string(),
  }),
]);
export type HubExpertRecipeResolveItemResult = z.infer<
  typeof HubExpertRecipeResolveItemResultSchema
>;

export const HubExpertRecipeResolveResponseSchema = z.object({
  ok: z.literal(true),
  results: z.array(HubExpertRecipeResolveItemResultSchema),
});
export type HubExpertRecipeResolveResponse = z.infer<typeof HubExpertRecipeResolveResponseSchema>;

const CachedRecipeEntrySchema = z.object({
  schemaVersion: z.literal(CACHE_SCHEMA_VERSION),
  savedAt: z.string(),
  hubUrl: z.string(),
  envId: z.number().int().positive(),
  envSlug: z.string(),
  scope: HubExpertRecipeScopeSchema.nullable(),
  recipeRef: z.string(),
  etag: z.string(),
  recipe: HubExpertRecipeDtoSchema,
  version: HubExpertRecipeVersionDtoSchema,
});
type CachedRecipeEntry = z.infer<typeof CachedRecipeEntrySchema>;

export type ParsedFormalRecipeRef = {
  kind: "formal";
  normalized: string;
  slug: string;
  version: number;
  versionLabel: string;
};

export type ParsedAdhocRecipeRef = {
  kind: "adhoc";
  normalized: string;
  shortName: string;
};

export type ParsedDispatchRecipeRef = ParsedFormalRecipeRef | ParsedAdhocRecipeRef;

export type ParseDispatchRecipeRefResult =
  | { ok: true; ref: ParsedDispatchRecipeRef }
  | { ok: false; reason: "empty" | "invalid_format" | "path_traversal" | "invalid_version" };

export type IntegrityCheckResult =
  | { ok: true; contentSha256: string }
  | {
      ok: false;
      reason:
        | "missing_digest"
        | "invalid_digest"
        | "digest_mismatch"
        | "expected_digest_mismatch"
        | "canonicalize_failed";
    };

export type FetchExpertRecipeDetailResult =
  | {
      kind: "ok";
      status: number;
      body: HubExpertRecipeDetailResponse;
      etag: string | null;
    }
  | { kind: "not_modified"; status: 304; etag: string | null }
  | { kind: "http"; status: number; code?: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "invalid_response" }
  | { kind: "invalid_recipe_ref" }
  | { kind: "member_id_required" };

export type FetchExpertRecipesListResult =
  | { kind: "ok"; status: number; body: HubExpertRecipeListResponse }
  | { kind: "http"; status: number; code?: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "invalid_response" }
  | { kind: "member_id_required" };

export type ResolveExpertRecipesBatchResult =
  | { kind: "ok"; status: number; body: HubExpertRecipeResolveResponse }
  | { kind: "http"; status: number; code?: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "invalid_response" }
  | { kind: "invalid_request" }
  | { kind: "member_id_required" };

export interface FetchExpertRecipeDetailOptions {
  hub: HubCredentials;
  recipeRef: string;
  memberId: string;
  scope?: HubExpertRecipeScope;
  teamSlug?: string;
  botId?: string;
  version?: string;
  expectedDetailDigest?: string;
  ifNoneMatch?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface FetchExpertRecipesListOptions {
  hub: HubCredentials;
  memberId: string;
  scope?: HubExpertRecipeScope;
  teamSlug?: string;
  botId?: string;
  status?: HubExpertRecipeStatus;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ResolveExpertRecipesBatchItemInput {
  recipeRef: string;
  scope?: HubExpertRecipeScope;
  teamSlug?: string;
  botId?: string;
  version?: string;
  expectedDetailDigest?: string;
}

export interface ResolveExpertRecipesBatchOptions {
  hub: HubCredentials;
  memberId: string;
  refs: readonly ResolveExpertRecipesBatchItemInput[];
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type ExpertRecipeSource = "hub" | "cache" | "local" | "fallback";

export interface ResolveExpertRecipeWithCacheOptions {
  recipeRef: string;
  memberId?: string | null;
  scope?: HubExpertRecipeScope;
  teamSlug?: string | null;
  botId?: string | null;
  expectedDetailDigest?: string;
  dataDir?: string;
  botStore?: BotStore;
  hubBinding?: BotHubBinding | null;
  localKnowledgeRoots?: readonly string[];
  loadCredentials?: () => HubCredentialsLoadResult;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => Date;
}

export interface ResolveExpertRecipeWithCacheResult {
  ok: boolean;
  status:
    | "resolved"
    | "local_fallback"
    | "fallback"
    | "invalid_ref"
    | "digest_mismatch"
    | "version_unavailable";
  recipeRef: string;
  source: ExpertRecipeSource;
  notModified: boolean;
  contentSha256: string | null;
  etag: string | null;
  recipe: HubExpertRecipeDto | null;
  version: HubExpertRecipeVersionDto | null;
  suggestedModelDefaults: HubExpertRecipeModelDefaults | null;
  permissionTemplate: HubExpertRecipePermissionTemplate | null;
  localExcerpt: string | null;
  fallbackReason: string | null;
  warning: string | null;
}

function hasPathTraversalToken(raw: string): boolean {
  for (const token of FORBIDDEN_PATH_TOKENS) {
    if (raw.includes(token)) {
      return true;
    }
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Non-finite number in recipe payload");
    }
    return value;
  }
  if (typeof value === "undefined") {
    return undefined;
  }
  if (typeof value !== "object") {
    throw new Error(`Unsupported value type in recipe payload: ${typeof value}`);
  }
  if (seen.has(value)) {
    throw new Error("Circular reference in recipe payload");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const normalized = canonicalizeValue(item, seen);
        return normalized === undefined ? null : normalized;
      });
    }
    if (!isPlainObject(value)) {
      throw new Error("Only plain JSON objects are allowed in recipe payload");
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        throw new Error(`Forbidden key "${key}" in recipe payload`);
      }
      const normalized = canonicalizeValue(value[key], seen);
      if (normalized !== undefined) {
        Object.defineProperty(out, key, {
          value: normalized,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Computes canonical SHA-256 hex digest matching P2-2
 * `computeRecipeContentSha256` (`expert-recipe-repository.ts`, commit `6928ef0c`).
 */
export function computeRecipeContentSha256(payload: {
  role_prompt_md: string;
  skill_refs: readonly Record<string, unknown>[];
  model_defaults: Record<string, unknown>;
  permission_template: Record<string, unknown>;
  rubric: Record<string, unknown>;
}): string {
  const canonical = canonicalizeValue(
    {
      model_defaults: payload.model_defaults,
      permission_template: payload.permission_template,
      role_prompt_md: payload.role_prompt_md,
      rubric: payload.rubric,
      skill_refs: payload.skill_refs,
    },
    new WeakSet(),
  );
  return crypto.createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a.toLowerCase(), "utf8");
  const bufB = Buffer.from(b.toLowerCase(), "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyRecipeVersionIntegrity(
  version: Pick<
    HubExpertRecipeVersionDto,
    "role_prompt_md" | "skill_refs" | "model_defaults" | "permission_template" | "rubric"
  > & { content_sha256?: unknown },
  expectedDetailDigest?: string,
): IntegrityCheckResult {
  const rawDeclared = version.content_sha256;
  if (rawDeclared === undefined || rawDeclared === null) {
    return { ok: false, reason: "missing_digest" };
  }
  if (typeof rawDeclared !== "string") {
    return { ok: false, reason: "invalid_digest" };
  }
  const declared = rawDeclared.trim();
  if (!declared) {
    return { ok: false, reason: "missing_digest" };
  }
  if (!SHA256_HEX_PATTERN.test(declared)) {
    return { ok: false, reason: "invalid_digest" };
  }
  let computed: string;
  try {
    computed = computeRecipeContentSha256(version);
  } catch {
    return { ok: false, reason: "canonicalize_failed" };
  }
  if (!timingSafeHexEqual(declared, computed)) {
    return { ok: false, reason: "digest_mismatch" };
  }
  if (expectedDetailDigest !== undefined) {
    const trimmedExpected = expectedDetailDigest.trim();
    if (!SHA256_HEX_PATTERN.test(trimmedExpected)) {
      return { ok: false, reason: "invalid_digest" };
    }
    if (!timingSafeHexEqual(computed, trimmedExpected)) {
      return { ok: false, reason: "expected_digest_mismatch" };
    }
  }
  return { ok: true, contentSha256: computed.toLowerCase() };
}

export function parseDispatchRecipeRef(raw: string): ParseDispatchRecipeRefResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "invalid_format" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty" };
  }
  if (hasPathTraversalToken(trimmed) || /[\r\n\t]/.test(trimmed)) {
    return { ok: false, reason: "path_traversal" };
  }

  if (trimmed.toLowerCase().startsWith(ADHOC_RECIPE_PREFIX)) {
    const shortName = trimmed.slice(ADHOC_RECIPE_PREFIX.length);
    if (!ADHOC_SHORT_NAME_PATTERN.test(shortName)) {
      return { ok: false, reason: "invalid_format" };
    }
    return {
      ok: true,
      ref: {
        kind: "adhoc",
        normalized: `${ADHOC_RECIPE_PREFIX}${shortName}`,
        shortName,
      },
    };
  }

  const parts = trimmed.split("@");
  if (parts.length !== 2) {
    return { ok: false, reason: "invalid_format" };
  }
  const [rawSlug, rawVersion] = parts;
  if (!rawSlug || !rawVersion || !RECIPE_SLUG_PATTERN.test(rawSlug)) {
    return { ok: false, reason: "invalid_format" };
  }
  if (rawSlug.toLowerCase().startsWith(ADHOC_RECIPE_PREFIX)) {
    return { ok: false, reason: "invalid_format" };
  }
  const versionMatch = VERSION_LABEL_PATTERN.exec(rawVersion);
  if (!versionMatch) {
    return { ok: false, reason: "invalid_version" };
  }
  const version = Number(versionMatch[1]);
  if (!Number.isSafeInteger(version) || version < 1) {
    return { ok: false, reason: "invalid_version" };
  }
  const versionLabel = `v${version}`;
  return {
    ok: true,
    ref: {
      kind: "formal",
      normalized: `${rawSlug}@${versionLabel}`,
      slug: rawSlug,
      version,
      versionLabel,
    },
  };
}

export function validateFormalRecipeRef(raw: string): ParsedFormalRecipeRef | null {
  const parsed = parseDispatchRecipeRef(raw);
  if (!parsed.ok || parsed.ref.kind !== "formal") {
    return null;
  }
  return parsed.ref;
}

export function resolveExpertRecipeCacheRoot(dataDir?: string): string {
  return path.join(resolveTeamCollabDataDir(dataDir), "cache", "expert-recipes");
}

function buildCacheScopeSegment(params: {
  hubUrl: string;
  envId: number;
  envSlug: string;
  scope?: HubExpertRecipeScope;
  teamSlug?: string | null;
  memberId?: string | null;
  botId?: string | null;
}): string {
  const normalizedHubUrl = normalizeHubBaseUrl(params.hubUrl) ?? params.hubUrl.trim();
  const safeScope = params.scope ?? "auto";
  const canonical = JSON.stringify({
    hubUrl: normalizedHubUrl,
    envId: params.envId,
    envSlug: params.envSlug.trim(),
    scope: safeScope,
    teamSlug: params.teamSlug?.trim() ?? "",
    memberId: params.memberId?.trim() ?? "",
    botId: params.botId?.trim() ?? "",
  });
  const hash = crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
  return `e${params.envId}_${safeScope}_${hash}`;
}

function readRegularFileNoSymlink(
  rootDir: string,
  filePath: string,
  maxBytes: number,
): { kind: "ok"; content: string } | { kind: "missing" } | { kind: "rejected"; reason: string } {
  try {
    assertRealpathInside(rootDir, filePath);
  } catch {
    return { kind: "rejected", reason: "path_or_symlink_rejected" };
  }

  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing" };
    }
    return { kind: "rejected", reason: "stat_failed" };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { kind: "rejected", reason: "symlink_or_non_file" };
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      return { kind: "rejected", reason: "symlink_or_non_file" };
    }
    if (fstat.size > maxBytes) {
      return { kind: "rejected", reason: "file_too_large" };
    }
    const content = fs.readFileSync(fd, "utf8");
    return { kind: "ok", content };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing" };
    }
    if (code === "ELOOP") {
      return { kind: "rejected", reason: "symlink_or_non_file" };
    }
    return { kind: "rejected", reason: "read_failed" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function writeCacheFileAtomicNoSymlink(
  baseRoot: string,
  targetPath: string,
  content: string,
): { ok: true } | { ok: false; reason: string } {
  if (Buffer.byteLength(content, "utf8") > MAX_CACHE_FILE_BYTES) {
    return { ok: false, reason: "file_too_large" };
  }
  let parentDir: string;
  try {
    const dataDir = path.dirname(path.dirname(baseRoot));
    const resolvedBase = path.resolve(baseRoot);
    // Verify dataDir/cache and dataDir/cache/expert-recipes are not symlinks before creating.
    assertRealpathInside(dataDir, resolvedBase);
    try {
      const baseStat = fs.lstatSync(resolvedBase);
      if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
        return { ok: false, reason: "path_or_symlink_rejected" };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
      fs.mkdirSync(resolvedBase, { recursive: true, mode: 0o700 });
      assertRealpathInside(dataDir, resolvedBase);
    }
    parentDir = path.dirname(targetPath);
    ensurePrivateDirTreeNoSymlink(resolvedBase, parentDir);
    assertRealpathInside(resolvedBase, targetPath);
  } catch {
    return { ok: false, reason: "path_or_symlink_rejected" };
  }

  // Reject existing symlink at target path before writing temp file.
  try {
    const existing = fs.lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return { ok: false, reason: "symlink_or_non_file" };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { ok: false, reason: "stat_failed" };
    }
  }

  const nonce = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(parentDir, `.${path.basename(targetPath)}.tmp.${process.pid}.${nonce}`);
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, openFlags, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore chmod error on unsupported filesystems
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    // Re-check target path immediately before rename.
    assertRealpathInside(baseRoot, targetPath);
    try {
      const existing = fs.lstatSync(targetPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        fs.unlinkSync(tmpPath);
        return { ok: false, reason: "symlink_or_non_file" };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
    fs.renameSync(tmpPath, targetPath);
    return { ok: true };
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    return { ok: false, reason: "write_failed" };
  }
}

function doesRecipeVersionMatchRef(
  recipe: HubExpertRecipeDto,
  version: HubExpertRecipeVersionDto,
  parsedRef: ParsedFormalRecipeRef,
): boolean {
  return (
    recipe.slug === parsedRef.slug &&
    version.version === parsedRef.version &&
    version.versionLabel === parsedRef.versionLabel &&
    version.recipeId === recipe.id
  );
}

function resolveScopedCacheFilePath(params: {
  dataDir?: string;
  hubUrl: string;
  envId: number;
  envSlug: string;
  recipeRef: ParsedFormalRecipeRef;
  scope?: HubExpertRecipeScope;
  teamSlug?: string | null;
  memberId?: string | null;
  botId?: string | null;
}): { cacheRoot: string; filePath: string } {
  const cacheRoot = resolveExpertRecipeCacheRoot(params.dataDir);
  const scopeSegment = buildCacheScopeSegment({
    hubUrl: params.hubUrl,
    envId: params.envId,
    envSlug: params.envSlug,
    scope: params.scope,
    teamSlug: params.teamSlug,
    memberId: params.memberId,
    botId: params.botId,
  });
  const fileName = `${params.recipeRef.normalized}.json`;
  return {
    cacheRoot,
    filePath: path.join(cacheRoot, scopeSegment, fileName),
  };
}

function readCachedRecipe(params: {
  dataDir?: string;
  hubUrl: string;
  envId: number;
  envSlug: string;
  recipeRef: ParsedFormalRecipeRef;
  scope?: HubExpertRecipeScope;
  teamSlug?: string | null;
  memberId?: string | null;
  botId?: string | null;
  expectedDetailDigest?: string;
}):
  | { kind: "hit"; entry: CachedRecipeEntry; contentSha256: string }
  | { kind: "miss" }
  | { kind: "rejected"; reason: string } {
  const normalizedHubUrl = normalizeHubBaseUrl(params.hubUrl);
  if (!normalizedHubUrl) {
    return { kind: "rejected", reason: "invalid_hub_url" };
  }
  const { cacheRoot, filePath } = resolveScopedCacheFilePath({
    ...params,
    hubUrl: normalizedHubUrl,
  });
  try {
    const dataDir = resolveTeamCollabDataDir(params.dataDir);
    assertRealpathInside(dataDir, cacheRoot);
  } catch {
    return { kind: "rejected", reason: "path_or_symlink_rejected" };
  }
  const raw = readRegularFileNoSymlink(cacheRoot, filePath, MAX_CACHE_FILE_BYTES);
  if (raw.kind === "missing") {
    return { kind: "miss" };
  }
  if (raw.kind === "rejected") {
    return raw;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw.content);
  } catch {
    return { kind: "rejected", reason: "corrupt_cache_json" };
  }
  const parsed = CachedRecipeEntrySchema.safeParse(parsedJson);
  if (!parsed.success) {
    return { kind: "rejected", reason: "invalid_cache_schema" };
  }
  const cachedHubUrl = normalizeHubBaseUrl(parsed.data.hubUrl);
  const expectedScope = params.scope ?? null;
  if (
    cachedHubUrl !== normalizedHubUrl ||
    parsed.data.envId !== params.envId ||
    parsed.data.envSlug !== params.envSlug ||
    parsed.data.scope !== expectedScope ||
    parsed.data.recipeRef !== params.recipeRef.normalized
  ) {
    return { kind: "rejected", reason: "cache_scope_mismatch" };
  }
  if (!doesRecipeVersionMatchRef(parsed.data.recipe, parsed.data.version, params.recipeRef)) {
    return { kind: "rejected", reason: "cache_ref_mismatch" };
  }
  if (parsed.data.version.isYanked || parsed.data.version.status !== "published") {
    return { kind: "rejected", reason: "cached_version_unavailable" };
  }
  const integrity = verifyRecipeVersionIntegrity(parsed.data.version, params.expectedDetailDigest);
  if (!integrity.ok) {
    return { kind: "rejected", reason: `cache_${integrity.reason}` };
  }
  if (
    !SHA256_HEX_PATTERN.test(parsed.data.etag) ||
    !timingSafeHexEqual(parsed.data.etag, integrity.contentSha256)
  ) {
    return { kind: "rejected", reason: "cache_etag_mismatch" };
  }
  return { kind: "hit", entry: parsed.data, contentSha256: integrity.contentSha256 };
}

function extractModelDefaultsSuggestion(
  raw: Record<string, unknown>,
): HubExpertRecipeModelDefaults | null {
  const parsed = HubExpertRecipeModelDefaultsSchema.safeParse(raw);
  if (!parsed.success) {
    // Pick only known safe fields without leaking arbitrary unvalidated keys.
    const candidate: Record<string, unknown> = {};
    if (typeof raw.profile === "string") candidate.profile = raw.profile;
    if (typeof raw.provider === "string") candidate.provider = raw.provider;
    if (typeof raw.modeId === "string") candidate.modeId = raw.modeId;
    if (typeof raw.thinkingOptionId === "string") candidate.thinkingOptionId = raw.thinkingOptionId;
    if (typeof raw.reviewMode === "string" || typeof raw.reviewMode === "boolean") {
      candidate.reviewMode = raw.reviewMode;
    }
    if (raw.virtualModel === null || typeof raw.virtualModel === "string") {
      candidate.virtualModel = raw.virtualModel;
    }
    return Object.keys(candidate).length > 0 ? (candidate as HubExpertRecipeModelDefaults) : null;
  }
  return Object.keys(parsed.data).length > 0 ? parsed.data : null;
}

function extractPermissionTemplateSummary(
  raw: Record<string, unknown>,
): HubExpertRecipePermissionTemplate | null {
  const candidate: Record<string, unknown> = {};
  if (typeof raw.readonly === "boolean") candidate.readonly = raw.readonly;
  if (typeof raw.leaf === "boolean") candidate.leaf = raw.leaf;
  if (raw.lazyToolConfig === null || isPlainObject(raw.lazyToolConfig)) {
    candidate.lazyToolConfig = raw.lazyToolConfig;
  }
  if (Array.isArray(raw.requiredCaps) && raw.requiredCaps.every((v) => typeof v === "string")) {
    candidate.requiredCaps = raw.requiredCaps;
  }
  if (typeof raw.allowInteractiveMode === "boolean") {
    candidate.allowInteractiveMode = raw.allowInteractiveMode;
  }
  if (
    raw.maxToolCalls === null ||
    (typeof raw.maxToolCalls === "number" && Number.isFinite(raw.maxToolCalls))
  ) {
    candidate.maxToolCalls = raw.maxToolCalls;
  }
  const parsed = HubExpertRecipePermissionTemplateSchema.safeParse(candidate);
  if (!parsed.success) {
    return null;
  }
  return Object.keys(parsed.data).length > 0 ? parsed.data : null;
}

function readLocalExpertRecipesFallback(params: {
  slug: string;
  recipeRef: string;
  dataDir?: string;
  botStore?: BotStore;
  botId?: string | null;
  teamSlug?: string | null;
  localKnowledgeRoots?: readonly string[];
}): { found: boolean; excerpt: string | null } {
  const roots: string[] = [];
  if (params.localKnowledgeRoots) {
    roots.push(...params.localKnowledgeRoots);
  }
  if (params.botStore) {
    const botId = params.botId?.trim();
    if (botId) {
      try {
        roots.push(params.botStore.resolveBotKnowledgeDir(botId));
      } catch {
        // Ignore invalid botId
      }
    }
    const teamSlug = params.teamSlug?.trim();
    if (teamSlug) {
      try {
        roots.push(params.botStore.resolveTeamKnowledgeDir(teamSlug));
      } catch {
        // Ignore invalid teamSlug
      }
    }
    try {
      roots.push(params.botStore.resolveHostKnowledgeDir());
    } catch {
      // Ignore host knowledge resolution failure
    }
  }
  const baseDataDir = params.botStore?.dataDir ?? resolveTeamCollabDataDir(params.dataDir);
  roots.push(path.join(baseDataDir, "knowledge"));

  const seen = new Set<string>();
  for (const root of roots) {
    const resolvedRoot = path.resolve(root);
    if (seen.has(resolvedRoot)) {
      continue;
    }
    seen.add(resolvedRoot);
    const filePath = path.join(resolvedRoot, LOCAL_RECIPE_FILENAME);
    const readRes = readRegularFileNoSymlink(resolvedRoot, filePath, 512 * 1024);
    if (readRes.kind !== "ok") {
      continue;
    }
    const lines = readRes.content.split(/\r?\n/);
    const matchIndex = lines.findIndex(
      (line) => line.includes(params.recipeRef) || line.includes(params.slug),
    );
    if (matchIndex >= 0) {
      const start = Math.max(0, matchIndex - 1);
      const end = Math.min(lines.length, matchIndex + 6);
      const excerpt = lines.slice(start, end).join("\n").trim().slice(0, MAX_LOCAL_EXCERPT_BYTES);
      return { found: true, excerpt };
    }
  }
  return { found: false, excerpt: null };
}

function appendCommonQueryParams(
  search: URLSearchParams,
  params: {
    memberId: string;
    hub: HubCredentials;
    scope?: HubExpertRecipeScope;
    teamSlug?: string;
    botId?: string;
  },
): void {
  search.set("memberId", params.memberId.trim());
  // P2-2 (`6928ef0c`) enforces ENV scoping via `envId`/`envSlug` (+ `scope=host`) rather than `host=ENV`.
  search.set("envId", String(params.hub.envId));
  search.set("envSlug", params.hub.envSlug);
  if (params.scope) {
    search.set("scope", params.scope);
  }
  if (params.teamSlug?.trim()) {
    search.set("teamSlug", params.teamSlug.trim());
  }
  if (params.botId?.trim()) {
    search.set("botId", params.botId.trim());
  }
}

type HubRequestResult =
  | {
      kind: "response";
      status: number;
      ok: boolean;
      etag: string | null;
      json: unknown;
      jsonValid: boolean;
    }
  | { kind: "timeout" }
  | { kind: "network" }
  | { kind: "invalid_response" };

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (/^\d+$/.test(trimmed)) {
      const declared = Number(trimmed);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel?.().catch(() => {});
        controller.abort();
        return { ok: false };
      }
    }
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (controller.signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      onAbort = () => reject(new Error("aborted"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      while (true) {
        const { done, value } = await Promise.race([reader.read(), abortPromise]);
        if (done) {
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            controller.abort();
            return { ok: false };
          }
          chunks.push(value);
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      if (onAbort) {
        controller.signal.removeEventListener("abort", onAbort);
      }
      reader.releaseLock?.();
    }
    if (chunks.length === 0) {
      return { ok: true, text: "" };
    }
    return { ok: true, text: Buffer.concat(chunks, totalBytes).toString("utf8") };
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false };
  }
  return { ok: true, text };
}

async function performHubRequest(params: {
  url: string;
  method: "GET" | "POST";
  hub: HubCredentials;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}): Promise<HubRequestResult> {
  const {
    url,
    method,
    hub,
    headers: extraHeaders,
    body,
    signal,
    timeoutMs = DEFAULT_RECIPE_TIMEOUT_MS,
    maxBytes = MAX_CACHE_FILE_BYTES,
    fetchImpl,
  } = params;
  const normalizedBaseUrl = normalizeHubBaseUrl(hub.hubUrl);
  if (!normalizedBaseUrl || !url.startsWith(`${normalizedBaseUrl}/`)) {
    return { kind: "invalid_response" };
  }
  const effectiveFetch = fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await effectiveFetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${hub.envCredential}`,
        Accept: "application/json",
        ...extraHeaders,
      },
      ...(body !== undefined ? { body } : {}),
      redirect: "error",
      signal: controller.signal,
    });
    const etag = extractSafeEtag(response.headers.get("etag"), hub.envCredential);
    if (response.status === 304) {
      return {
        kind: "response",
        status: 304,
        ok: false,
        etag,
        json: null,
        jsonValid: true,
      };
    }
    const readRes = await readBoundedResponseBytes(response, maxBytes, controller);
    if (!readRes.ok) {
      return { kind: "invalid_response" };
    }
    let json: unknown = null;
    let jsonValid = false;
    try {
      json = JSON.parse(readRes.text);
      jsonValid = true;
    } catch {
      jsonValid = false;
    }
    return {
      kind: "response",
      status: response.status,
      ok: response.ok,
      etag,
      json,
      jsonValid,
    };
  } catch {
    return timedOut ? { kind: "timeout" } : { kind: "network" };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function fetchExpertRecipesList(
  options: FetchExpertRecipesListOptions,
): Promise<FetchExpertRecipesListResult> {
  const memberId = options.memberId.trim();
  if (!memberId) {
    return { kind: "member_id_required" };
  }
  const baseUrl = normalizeHubBaseUrl(options.hub.hubUrl);
  if (!baseUrl) {
    return { kind: "invalid_response" };
  }
  const search = new URLSearchParams();
  appendCommonQueryParams(search, {
    memberId,
    hub: options.hub,
    scope: options.scope,
    teamSlug: options.teamSlug,
    botId: options.botId,
  });
  if (options.status) {
    search.set("status", options.status);
  }
  if (options.limit !== undefined) {
    search.set("limit", String(options.limit));
  }
  if (options.offset !== undefined) {
    search.set("offset", String(options.offset));
  }
  const url = `${baseUrl}/api/agent-hub/env-daemon/team-bots/expert-recipes?${search.toString()}`;

  const req = await performHubRequest({
    url,
    method: "GET",
    hub: options.hub,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });
  if (req.kind !== "response") {
    return req;
  }

  if (!req.ok) {
    const code = extractSafeErrorCode(req.json, options.hub.envCredential);
    return code ? { kind: "http", status: req.status, code } : { kind: "http", status: req.status };
  }

  if (!req.jsonValid) {
    return { kind: "invalid_response" };
  }
  const parsed = HubExpertRecipeListResponseSchema.safeParse(req.json);
  if (!parsed.success) {
    return { kind: "invalid_response" };
  }
  return { kind: "ok", status: req.status, body: parsed.data };
}

export async function fetchExpertRecipeDetail(
  options: FetchExpertRecipeDetailOptions,
): Promise<FetchExpertRecipeDetailResult> {
  const memberId = options.memberId.trim();
  if (!memberId) {
    return { kind: "member_id_required" };
  }
  const parsedRef = validateFormalRecipeRef(options.recipeRef);
  if (!parsedRef) {
    return { kind: "invalid_recipe_ref" };
  }

  const baseUrl = normalizeHubBaseUrl(options.hub.hubUrl);
  if (!baseUrl) {
    return { kind: "invalid_response" };
  }
  const search = new URLSearchParams();
  appendCommonQueryParams(search, {
    memberId,
    hub: options.hub,
    scope: options.scope,
    teamSlug: options.teamSlug,
    botId: options.botId,
  });
  if (options.version?.trim()) {
    search.set("version", options.version.trim());
  }
  if (options.expectedDetailDigest?.trim()) {
    search.set("expectedDetailDigest", options.expectedDetailDigest.trim());
  }

  const url = `${baseUrl}/api/agent-hub/env-daemon/team-bots/expert-recipes/${encodeURIComponent(parsedRef.normalized)}?${search.toString()}`;
  const headers: Record<string, string> = {};
  const trimmedEtag = options.ifNoneMatch?.trim() ?? "";
  if (trimmedEtag) {
    headers["If-None-Match"] = formatIfNoneMatchHeader(trimmedEtag);
  }

  const req = await performHubRequest({
    url,
    method: "GET",
    hub: options.hub,
    headers,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });
  if (req.kind !== "response") {
    return req;
  }

  if (req.status === 304) {
    return {
      kind: "not_modified",
      status: 304,
      etag: req.etag,
    };
  }

  if (!req.ok) {
    const code = extractSafeErrorCode(req.json, options.hub.envCredential);
    return code ? { kind: "http", status: req.status, code } : { kind: "http", status: req.status };
  }

  if (!req.jsonValid) {
    return { kind: "invalid_response" };
  }
  const parsed = HubExpertRecipeDetailResponseSchema.safeParse(req.json);
  if (!parsed.success) {
    return { kind: "invalid_response" };
  }

  return {
    kind: "ok",
    status: req.status,
    body: parsed.data,
    etag: req.etag,
  };
}

export async function resolveExpertRecipesBatch(
  options: ResolveExpertRecipesBatchOptions,
): Promise<ResolveExpertRecipesBatchResult> {
  const memberId = options.memberId.trim();
  if (!memberId) {
    return { kind: "member_id_required" };
  }
  if (options.refs.length < 1 || options.refs.length > MAX_RESOLVE_BATCH_SIZE) {
    return { kind: "invalid_request" };
  }

  const refsPayload: Array<Record<string, unknown>> = [];
  for (const item of options.refs) {
    if (!validateFormalRecipeRef(item.recipeRef)) {
      return { kind: "invalid_request" };
    }
    const entry: Record<string, unknown> = {
      recipeRef: item.recipeRef.trim(),
      envId: options.hub.envId,
      envSlug: options.hub.envSlug,
    };
    if (item.scope) entry.scope = item.scope;
    if (item.teamSlug?.trim()) entry.teamSlug = item.teamSlug.trim();
    if (item.botId?.trim()) entry.botId = item.botId.trim();
    if (item.version?.trim()) entry.version = item.version.trim();
    if (item.expectedDetailDigest?.trim()) {
      entry.expectedDetailDigest = item.expectedDetailDigest.trim();
    }
    refsPayload.push(entry);
  }

  const baseUrl = normalizeHubBaseUrl(options.hub.hubUrl);
  if (!baseUrl) {
    return { kind: "invalid_response" };
  }
  const url = `${baseUrl}/api/agent-hub/env-daemon/team-bots/expert-recipes/resolve`;

  const req = await performHubRequest({
    url,
    method: "POST",
    hub: options.hub,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memberId, refs: refsPayload }),
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });
  if (req.kind !== "response") {
    return req;
  }

  if (!req.ok) {
    const code = extractSafeErrorCode(req.json, options.hub.envCredential);
    return code ? { kind: "http", status: req.status, code } : { kind: "http", status: req.status };
  }

  if (!req.jsonValid) {
    return { kind: "invalid_response" };
  }
  const parsed = HubExpertRecipeResolveResponseSchema.safeParse(req.json);
  if (!parsed.success) {
    return { kind: "invalid_response" };
  }
  return { kind: "ok", status: req.status, body: parsed.data };
}

function buildFallbackResult(params: {
  recipeRef: ParsedFormalRecipeRef;
  fallbackReason: string;
  warning: string;
  dataDir?: string;
  botStore?: BotStore;
  botId?: string | null;
  teamSlug?: string | null;
  localKnowledgeRoots?: readonly string[];
  cachedHit?: { entry: CachedRecipeEntry; contentSha256: string } | null;
  notModified?: boolean;
}): ResolveExpertRecipeWithCacheResult {
  if (params.cachedHit) {
    const { entry, contentSha256 } = params.cachedHit;
    return {
      ok: true,
      status: "resolved",
      recipeRef: params.recipeRef.normalized,
      source: "cache",
      notModified: params.notModified ?? false,
      contentSha256,
      etag: entry.etag,
      recipe: entry.recipe,
      version: entry.version,
      suggestedModelDefaults: extractModelDefaultsSuggestion(entry.version.model_defaults),
      permissionTemplate: extractPermissionTemplateSummary(entry.version.permission_template),
      localExcerpt: null,
      fallbackReason: params.notModified ? null : params.fallbackReason,
      warning: params.notModified ? null : params.warning,
    };
  }

  const localFallback = readLocalExpertRecipesFallback({
    slug: params.recipeRef.slug,
    recipeRef: params.recipeRef.normalized,
    dataDir: params.dataDir,
    botStore: params.botStore,
    botId: params.botId,
    teamSlug: params.teamSlug,
    localKnowledgeRoots: params.localKnowledgeRoots,
  });

  if (localFallback.found) {
    return {
      ok: true,
      status: "local_fallback",
      recipeRef: params.recipeRef.normalized,
      source: "local",
      notModified: false,
      contentSha256: null,
      etag: null,
      recipe: null,
      version: null,
      suggestedModelDefaults: null,
      permissionTemplate: null,
      localExcerpt: localFallback.excerpt,
      fallbackReason: params.fallbackReason,
      warning: `${params.warning}; fell back to local expert-recipes.md`,
    };
  }

  return {
    ok: true,
    status: "fallback",
    recipeRef: params.recipeRef.normalized,
    source: "fallback",
    notModified: false,
    contentSha256: null,
    etag: null,
    recipe: null,
    version: null,
    suggestedModelDefaults: null,
    permissionTemplate: null,
    localExcerpt: null,
    fallbackReason: params.fallbackReason,
    warning: `${params.warning}; proceeding without Hub recipe content`,
  };
}

/**
 * Resolves a formal `<recipeId>@v<N>` recipe using read-only Hub conditional fetch,
 * strict SHA-256 verification, symlink-safe disk cache, and silent fallback:
 * Hub -> verified cache -> local `knowledge/expert-recipes.md` -> safe fallback notice.
 *
 * Tampered `content_sha256` or `expectedDetailDigest` mismatches are explicitly rejected
 * and never overwrite existing cache entries.
 */
export async function resolveExpertRecipeWithCache(
  options: ResolveExpertRecipeWithCacheOptions,
): Promise<ResolveExpertRecipeWithCacheResult> {
  const parsedRef = validateFormalRecipeRef(options.recipeRef);
  if (!parsedRef) {
    return {
      ok: false,
      status: "invalid_ref",
      recipeRef: typeof options.recipeRef === "string" ? options.recipeRef.trim() : "",
      source: "fallback",
      notModified: false,
      contentSha256: null,
      etag: null,
      recipe: null,
      version: null,
      suggestedModelDefaults: null,
      permissionTemplate: null,
      localExcerpt: null,
      fallbackReason: "invalid_ref",
      warning: "Recipe reference must match '<recipeId>@v<N>' without path traversal tokens",
    };
  }

  const effectiveDataDir = options.botStore?.dataDir ?? options.dataDir;
  const effectiveTeamSlug = options.teamSlug?.trim() || undefined;
  const effectiveBotId = options.botId?.trim() || undefined;
  const effectiveMemberId = options.memberId?.trim() || undefined;
  const loadCredentials = options.loadCredentials ?? loadHubCredentials;
  const now = options.now ?? (() => new Date());

  const makeFailureResult = (
    status: "invalid_ref" | "digest_mismatch" | "version_unavailable",
    fallbackReason: string,
    warning: string,
  ): ResolveExpertRecipeWithCacheResult => ({
    ok: false,
    status,
    recipeRef: parsedRef.normalized,
    source: "fallback",
    notModified: false,
    contentSha256: null,
    etag: null,
    recipe: null,
    version: null,
    suggestedModelDefaults: null,
    permissionTemplate: null,
    localExcerpt: null,
    fallbackReason,
    warning,
  });

  const fallback = (
    fallbackReason: string,
    warning: string,
    hit: { entry: CachedRecipeEntry; contentSha256: string } | null = null,
    notModified = false,
  ): ResolveExpertRecipeWithCacheResult =>
    buildFallbackResult({
      recipeRef: parsedRef,
      fallbackReason,
      warning,
      dataDir: effectiveDataDir,
      botStore: options.botStore,
      botId: effectiveBotId,
      teamSlug: effectiveTeamSlug,
      localKnowledgeRoots: options.localKnowledgeRoots,
      cachedHit: hit,
      notModified,
    });

  // Check bot binding before reading any Hub-scoped cache to avoid cross-Hub/env cache leakage.
  if (options.hubBinding?.state === "detached") {
    return fallback("hub_detached", "Bot Hub binding is detached", null);
  }

  const credResult = loadCredentials();
  if (
    credResult.ok &&
    options.hubBinding &&
    !doesHubMatchBinding(credResult.hub, options.hubBinding)
  ) {
    return fallback("binding_mismatch", "Hub credentials do not match bot binding", null);
  }

  let cacheIdentity: { hubUrl: string; envId: number; envSlug: string } | null = null;
  if (credResult.ok) {
    cacheIdentity = {
      hubUrl: credResult.hub.hubUrl,
      envId: credResult.hub.envId,
      envSlug: credResult.hub.envSlug,
    };
  } else if (options.hubBinding?.state === "attached") {
    cacheIdentity = {
      hubUrl: options.hubBinding.hubUrl,
      envId: options.hubBinding.envId,
      envSlug: options.hubBinding.envSlug,
    };
  }

  const cacheRead = cacheIdentity
    ? readCachedRecipe({
        dataDir: effectiveDataDir,
        hubUrl: cacheIdentity.hubUrl,
        envId: cacheIdentity.envId,
        envSlug: cacheIdentity.envSlug,
        recipeRef: parsedRef,
        scope: options.scope,
        teamSlug: effectiveTeamSlug,
        memberId: effectiveMemberId,
        botId: effectiveBotId,
        expectedDetailDigest: options.expectedDetailDigest,
      })
    : ({ kind: "miss" } as const);

  const cachedHit = cacheRead.kind === "hit" ? cacheRead : null;
  const cacheRejectNote =
    cacheRead.kind === "rejected" ? ` (cache skipped: ${cacheRead.reason})` : "";

  if (!credResult.ok) {
    const reason = credResult.reason === "file_missing" ? "no_credentials" : "invalid_credentials";
    return fallback(reason, `Hub unavailable (${reason})${cacheRejectNote}`, cachedHit);
  }

  if (!effectiveMemberId) {
    return fallback(
      "member_id_required",
      `memberId is required to query Hub recipes${cacheRejectNote}`,
      cachedHit,
    );
  }

  const fetchResult = await fetchExpertRecipeDetail({
    hub: credResult.hub,
    recipeRef: parsedRef.normalized,
    memberId: effectiveMemberId,
    scope: options.scope,
    teamSlug: effectiveTeamSlug,
    botId: effectiveBotId,
    expectedDetailDigest: options.expectedDetailDigest,
    ifNoneMatch: cachedHit?.contentSha256 ?? undefined,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });

  if (fetchResult.kind === "not_modified") {
    if (!cachedHit) {
      return fallback("unexpected_304", "Hub returned 304 without a valid local cache entry", null);
    }
    if (
      fetchResult.etag !== null &&
      (!SHA256_HEX_PATTERN.test(fetchResult.etag) ||
        !timingSafeHexEqual(fetchResult.etag, cachedHit.contentSha256))
    ) {
      return makeFailureResult(
        "digest_mismatch",
        "etag_digest_mismatch",
        "Hub 304 ETag does not match cached recipe content_sha256",
      );
    }
    return fallback("", "", cachedHit, true);
  }

  if (fetchResult.kind === "timeout" || fetchResult.kind === "network") {
    return fallback(
      fetchResult.kind,
      `Hub unreachable (${fetchResult.kind})${cacheRejectNote}`,
      cachedHit,
    );
  }

  if (fetchResult.kind === "http") {
    if (fetchResult.status === 409 && fetchResult.code === "DIGEST_MISMATCH") {
      return makeFailureResult(
        "digest_mismatch",
        "DIGEST_MISMATCH",
        "Hub rejected recipe expectedDetailDigest (409 DIGEST_MISMATCH)",
      );
    }
    if (fetchResult.status === 409 && fetchResult.code === "VERSION_UNAVAILABLE") {
      return makeFailureResult(
        "version_unavailable",
        "VERSION_UNAVAILABLE",
        "Requested recipe version is rolled back or unavailable",
      );
    }
    const reason = fetchResult.code
      ? `http_${fetchResult.status}_${fetchResult.code}`
      : `http_${fetchResult.status}`;
    return fallback(
      reason,
      `Hub returned HTTP ${fetchResult.status}${fetchResult.code ? ` (${fetchResult.code})` : ""}${cacheRejectNote}`,
      cachedHit,
    );
  }

  if (fetchResult.kind !== "ok") {
    return fallback(
      fetchResult.kind,
      `Hub returned unusable response (${fetchResult.kind})${cacheRejectNote}`,
      cachedHit,
    );
  }

  const { recipe, version } = fetchResult.body;
  if (!version) {
    return fallback(
      "version_missing",
      `Recipe '${parsedRef.normalized}' has no published version on Hub`,
      cachedHit,
    );
  }
  if (!doesRecipeVersionMatchRef(recipe, version, parsedRef)) {
    return makeFailureResult(
      "digest_mismatch",
      "recipe_ref_mismatch",
      `Refused Hub recipe '${parsedRef.normalized}': returned payload does not match requested slug/version/recipeId`,
    );
  }
  if (version.isYanked || version.status !== "published") {
    return makeFailureResult(
      "version_unavailable",
      "version_unavailable",
      `Recipe version '${parsedRef.normalized}' is yanked or not published`,
    );
  }

  const integrity = verifyRecipeVersionIntegrity(version, options.expectedDetailDigest);
  if (!integrity.ok) {
    return makeFailureResult(
      "digest_mismatch",
      integrity.reason,
      `Refused Hub recipe '${parsedRef.normalized}': integrity check failed (${integrity.reason})`,
    );
  }

  if (
    fetchResult.etag !== null &&
    (!SHA256_HEX_PATTERN.test(fetchResult.etag) ||
      !timingSafeHexEqual(fetchResult.etag, integrity.contentSha256))
  ) {
    return makeFailureResult(
      "digest_mismatch",
      "etag_digest_mismatch",
      `Refused Hub recipe '${parsedRef.normalized}': ETag does not match content_sha256`,
    );
  }

  const normalizedHubUrl = normalizeHubBaseUrl(credResult.hub.hubUrl) ?? credResult.hub.hubUrl;
  const normalizedEtag = integrity.contentSha256;
  const cacheEntry: CachedRecipeEntry = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    savedAt: now().toISOString(),
    hubUrl: normalizedHubUrl,
    envId: credResult.hub.envId,
    envSlug: credResult.hub.envSlug,
    scope: options.scope ?? null,
    recipeRef: parsedRef.normalized,
    etag: normalizedEtag,
    recipe,
    version: {
      ...version,
      content_sha256: integrity.contentSha256,
    },
  };

  const { cacheRoot, filePath } = resolveScopedCacheFilePath({
    dataDir: effectiveDataDir,
    hubUrl: normalizedHubUrl,
    envId: credResult.hub.envId,
    envSlug: credResult.hub.envSlug,
    recipeRef: parsedRef,
    scope: options.scope,
    teamSlug: effectiveTeamSlug,
    memberId: effectiveMemberId,
    botId: effectiveBotId,
  });
  const writeRes = writeCacheFileAtomicNoSymlink(
    cacheRoot,
    filePath,
    JSON.stringify(cacheEntry, null, 2),
  );

  return {
    ok: true,
    status: "resolved",
    recipeRef: parsedRef.normalized,
    source: "hub",
    notModified: false,
    contentSha256: integrity.contentSha256,
    etag: normalizedEtag,
    recipe,
    version: cacheEntry.version,
    suggestedModelDefaults: extractModelDefaultsSuggestion(version.model_defaults),
    permissionTemplate: extractPermissionTemplateSummary(version.permission_template),
    localExcerpt: null,
    fallbackReason: null,
    warning: writeRes.ok
      ? null
      : `Recipe resolved from Hub, but cache write skipped (${writeRes.reason})`,
  };
}

export function formatRecipeDispatchSummary(meta: {
  recipe: string;
  source: "adhoc" | ExpertRecipeSource;
  notModified?: boolean;
  contentSha256?: string | null;
  suggestedModelDefaults?: HubExpertRecipeModelDefaults | null;
  warning?: string | null;
}): string {
  const parts = [
    `recipe=${meta.recipe}`,
    `source=${meta.source}${meta.notModified ? "(304)" : ""}`,
  ];
  if (meta.contentSha256) {
    parts.push(`sha256=${meta.contentSha256.slice(0, 12)}`);
  }
  if (meta.suggestedModelDefaults?.profile) {
    parts.push(`suggestedProfile=${meta.suggestedModelDefaults.profile}`);
  } else if (meta.suggestedModelDefaults?.provider) {
    parts.push(`suggestedProvider=${meta.suggestedModelDefaults.provider}`);
  }
  if (meta.warning) {
    parts.push(`note=${meta.warning}`);
  }
  return parts.join(" ");
}
