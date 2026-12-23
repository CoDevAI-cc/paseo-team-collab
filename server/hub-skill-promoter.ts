import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BotIdSchema } from "../shared/bots.js";
import {
  MAX_SKILL_REQUEST_BODY_BYTES,
  MAX_SKILL_SINGLE_FILE_BYTES,
  preflightSkillBundle,
  type SkillPreflightDiagnostic,
  type SkillPreflightFileInput,
} from "../shared/hub-skill-preflight.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import type { BotMemoryStore } from "./bot-memory.js";
import type { BotStore } from "./bot-store.js";
import {
  doesHubMatchBinding,
  extractSafeErrorCode,
  type SyncBaselineStandaloneReason,
} from "./hub-baseline-client.js";
import { loadHubCredentials, type HubCredentialsLoadResult } from "./hub-credentials.js";
import type { UsageLedger } from "./usage-ledger.js";

const DEFAULT_PROMOTE_TIMEOUT_MS = 30_000;
const MAX_HUB_DIAGNOSTICS = 50;
const MAX_SANITIZED_MESSAGE_LENGTH = 300;
const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const HubSkillPromoteSuccessSchema = z.object({
  ok: z.literal(true),
  status: z.string(),
  deduplicated: z.boolean().default(false),
  candidate_id: z.string(),
  staged_skill_id: z.string().nullable().default(null),
  skill_slug: z.string(),
  content_hash: z.string(),
  source_id: z.number().int().positive().nullable().default(null),
  branch: z.string().nullable().default(null),
  commit_sha: z.string().nullable().default(null),
  pr_url: z.string().nullable().default(null),
  pr_number: z.number().int().nullable().default(null),
  manual_hint: z.string().nullable().default(null),
  warnings: z.array(z.string()).default([]),
});

export interface SanitizedHubDiagnostic {
  file: string;
  path: string;
  code: string;
  category: string;
  line?: number;
  message: string;
}

export interface PromoteSkillForBotOptions {
  botId: string;
  botStore: BotStore;
  memoryStore?: BotMemoryStore;
  usageLedger?: UsageLedger;
  memberId?: string | null;
  actorMemberId?: string | null;
  proposalId?: string;
  skillId?: string;
  skillSlug?: string;
  title?: string;
  summary?: string;
  sourceId?: number | null;
  confirmScripts?: boolean;
  prTitle?: string;
  prBody?: string;
  idempotencyKey?: string;
  loadCredentials?: () => HubCredentialsLoadResult;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => Date;
}

export interface PromoteLocalDiagnostic {
  file: string;
  path: string;
  code: string;
  category: string;
  line?: number;
  message: string;
}

export type PromoteSkillForBotResult =
  | { status: "standalone"; reason: SyncBaselineStandaloneReason }
  | { status: "error"; reason: "bot_not_found" | "member_id_required" }
  | {
      status: "blocked_local";
      code: string;
      error: string;
      diagnostics: Array<SkillPreflightDiagnostic | PromoteLocalDiagnostic>;
      categories: string[];
      scriptPaths: string[];
    }
  | { status: "hub_unreachable"; reason: "network" | "timeout" }
  | { status: "invalid_response" }
  | { status: "unauthorized"; httpStatus: 401 }
  | { status: "env_owner_required"; httpStatus: 403; code: "ENV_OWNER_REQUIRED" }
  | { status: "forbidden"; httpStatus: 403; code?: string }
  | { status: "not_found"; httpStatus: 404; code: string }
  | { status: "hub_not_deployed"; httpStatus: 404 }
  | { status: "payload_too_large"; httpStatus: 413; code?: string }
  | {
      status: "conflict";
      httpStatus: 409;
      code?: string;
      candidateId?: string;
      stagedSkillId?: string;
    }
  | {
      status: "rejected_hub";
      httpStatus: 422;
      code?: string;
      candidateId?: string;
      diagnostics: SanitizedHubDiagnostic[];
    }
  | { status: "http_error"; httpStatus: number; code?: string }
  | {
      status: "ok";
      httpStatus: 200 | 202;
      promoteStatus: string;
      deduplicated: boolean;
      candidateId: string;
      stagedSkillId: string | null;
      skillSlug: string;
      contentHash: string;
      sourceId: number | null;
      branch: string | null;
      commitSha: string | null;
      prUrl: string | null;
      prNumber: number | null;
      manualHint: string | null;
      warnings: string[];
    };

function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return resolvedCandidate.startsWith(resolvedRoot + path.sep);
}

function sanitizeTextForOutput(raw: string, secretCredential: string): string {
  let clean = raw.replace(/\r?\n/g, " ").trim();
  if (secretCredential && clean.includes(secretCredential)) {
    clean = clean.split(secretCredential).join("[REDACTED]");
  }
  clean = clean.replace(/\bcdah_env_[A-Za-z0-9_-]+\b/gi, "[REDACTED]");
  clean = clean.replace(/\bcdah_enroll_[A-Za-z0-9_-]+\b/gi, "[REDACTED]");
  clean = clean.replace(/\bcdah_pat_[A-Za-z0-9_-]+\b/gi, "[REDACTED]");
  clean = redactSecrets(clean);
  if (clean.length > MAX_SANITIZED_MESSAGE_LENGTH) {
    clean = clean.slice(0, MAX_SANITIZED_MESSAGE_LENGTH);
  }
  return clean;
}

function extractSafeStringField(
  body: Record<string, unknown>,
  key: string,
  secretCredential: string,
): string | undefined {
  const val = body[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  if (trimmed.includes("cdah_env_") || trimmed.includes(secretCredential)) return undefined;
  return trimmed;
}

function sanitizeHubDiagnostics(
  rawDiagnostics: unknown,
  secretCredential: string,
): SanitizedHubDiagnostic[] {
  if (!Array.isArray(rawDiagnostics)) {
    return [];
  }
  const out: SanitizedHubDiagnostic[] = [];
  const count = Math.min(rawDiagnostics.length, MAX_HUB_DIAGNOSTICS);
  for (let i = 0; i < count; i += 1) {
    const entry = rawDiagnostics[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const file =
      typeof rec.file === "string"
        ? sanitizeTextForOutput(rec.file, secretCredential).slice(0, 160)
        : "files";
    const diagPath =
      typeof rec.path === "string"
        ? sanitizeTextForOutput(rec.path, secretCredential).slice(0, 160)
        : file;
    const code =
      typeof rec.code === "string"
        ? sanitizeTextForOutput(rec.code, secretCredential).slice(0, 64)
        : "REJECTED";
    const category =
      typeof rec.category === "string"
        ? sanitizeTextForOutput(rec.category, secretCredential).slice(0, 64)
        : "gate_rejected";
    const message =
      typeof rec.message === "string"
        ? sanitizeTextForOutput(rec.message, secretCredential)
        : "Blocked by Hub security gate.";
    const line =
      typeof rec.line === "number" && Number.isSafeInteger(rec.line) && rec.line > 0
        ? rec.line
        : undefined;
    out.push({
      file,
      path: diagPath,
      code,
      category,
      ...(line !== undefined ? { line } : {}),
      message,
    });
  }
  return out;
}

function blockedLocal(
  code: string,
  error: string,
  category: string,
  file = "source",
): Extract<PromoteSkillForBotResult, { status: "blocked_local" }> {
  return {
    status: "blocked_local",
    code,
    error,
    diagnostics: [{ file, path: file, code, category, message: error }],
    categories: [category],
    scriptPaths: [],
  };
}

function readUtf8FileStrict(
  fullPath: string,
): { ok: true; content: string } | { ok: false; code: string; message: string } {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(fullPath);
  } catch {
    return { ok: false, code: "FILE_NOT_FOUND", message: "Skill file could not be accessed." };
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return {
      ok: false,
      code: "INVALID_PATH",
      message: "Symlinks and non-regular files are forbidden in skill bundles.",
    };
  }
  if (lstat.size > MAX_SKILL_SINGLE_FILE_BYTES) {
    return {
      ok: false,
      code: "PAYLOAD_TOO_LARGE",
      message: `Single file exceeds ${MAX_SKILL_SINGLE_FILE_BYTES} bytes limit.`,
    };
  }
  let buf: Buffer;
  try {
    buf = fs.readFileSync(fullPath);
  } catch {
    return { ok: false, code: "FILE_READ_ERROR", message: "Skill file could not be read." };
  }
  if (buf.includes(0)) {
    return {
      ok: false,
      code: "BINARY_FILE_FORBIDDEN",
      message: "Binary files are forbidden in skill bundles.",
    };
  }
  try {
    const content = FATAL_UTF8_DECODER.decode(buf);
    return { ok: true, content };
  } catch {
    return {
      ok: false,
      code: "BINARY_FILE_FORBIDDEN",
      message: "Only valid UTF-8 text files are allowed in skill bundles.",
    };
  }
}

function collectPrivateSkillBundle(
  botStore: BotStore,
  botId: string,
  skillId: string,
):
  | { ok: true; files: SkillPreflightFileInput[] }
  | { ok: false; blocked: Extract<PromoteSkillForBotResult, { status: "blocked_local" }> } {
  const validSkillId = BotIdSchema.safeParse(skillId);
  if (!validSkillId.success) {
    return {
      ok: false,
      blocked: blockedLocal("INVALID_SKILL_ID", "Invalid local skillId.", "invalid_skill_id"),
    };
  }

  const skillsDir = botStore.resolveBotSkillsDir(botId);
  const skillDir = path.join(skillsDir, validSkillId.data);
  if (!isInsideDir(skillsDir, skillDir)) {
    return {
      ok: false,
      blocked: blockedLocal("INVALID_PATH", "Skill directory path is invalid.", "invalid_path"),
    };
  }

  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(skillDir);
  } catch {
    return {
      ok: false,
      blocked: blockedLocal("SKILL_NOT_FOUND", "Local skill directory not found.", "not_found"),
    };
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return {
      ok: false,
      blocked: blockedLocal(
        "INVALID_PATH",
        "Skill directory must be a real directory (symlinks forbidden).",
        "invalid_path",
      ),
    };
  }

  const realSkillDir = fs.realpathSync(skillDir);
  const files: SkillPreflightFileInput[] = [];

  const rootSkillMdPath = path.join(skillDir, "SKILL.md");
  if (!fs.existsSync(rootSkillMdPath)) {
    return {
      ok: false,
      blocked: blockedLocal(
        "MISSING_SKILL_MD",
        "Skill directory is missing root SKILL.md.",
        "missing_skill_md",
        "SKILL.md",
      ),
    };
  }
  const skillMdRead = readUtf8FileStrict(rootSkillMdPath);
  if (!skillMdRead.ok) {
    return {
      ok: false,
      blocked: blockedLocal(skillMdRead.code, skillMdRead.message, "invalid_file", "SKILL.md"),
    };
  }
  if (!isInsideDir(realSkillDir, fs.realpathSync(rootSkillMdPath))) {
    return {
      ok: false,
      blocked: blockedLocal(
        "INVALID_PATH",
        "SKILL.md resolves outside skill directory.",
        "invalid_path",
        "SKILL.md",
      ),
    };
  }
  files.push({ path: "SKILL.md", content: skillMdRead.content });

  const walkSubdir = (
    dirPath: string,
  ): Extract<PromoteSkillForBotResult, { status: "blocked_local" }> | null => {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      const relPosix = path.relative(skillDir, fullPath).replace(/\\/g, "/");
      if (!isInsideDir(skillDir, fullPath)) {
        return blockedLocal(
          "INVALID_PATH",
          "File escapes skill directory.",
          "invalid_path",
          "files",
        );
      }
      const entryLstat = fs.lstatSync(fullPath);
      if (entryLstat.isSymbolicLink()) {
        return blockedLocal(
          "INVALID_PATH",
          "Symlinks are forbidden in skill bundles.",
          "invalid_path",
          relPosix,
        );
      }
      if (entryLstat.isDirectory()) {
        const nestedErr = walkSubdir(fullPath);
        if (nestedErr) return nestedErr;
      } else if (entryLstat.isFile()) {
        const realFile = fs.realpathSync(fullPath);
        if (!isInsideDir(realSkillDir, realFile)) {
          return blockedLocal(
            "INVALID_PATH",
            "Resolved file path escapes skill directory.",
            "invalid_path",
            relPosix,
          );
        }
        const readRes = readUtf8FileStrict(fullPath);
        if (!readRes.ok) {
          return blockedLocal(readRes.code, readRes.message, "invalid_file", relPosix);
        }
        files.push({ path: relPosix, content: readRes.content });
      }
    }
    return null;
  };

  for (const folder of ["references", "scripts"] as const) {
    const subDir = path.join(skillDir, folder);
    if (!fs.existsSync(subDir)) continue;
    const subLstat = fs.lstatSync(subDir);
    if (subLstat.isSymbolicLink() || !subLstat.isDirectory()) {
      return {
        ok: false,
        blocked: blockedLocal(
          "INVALID_PATH",
          `Skill ${folder}/ must be a real directory (symlinks forbidden).`,
          "invalid_path",
          folder,
        ),
      };
    }
    const err = walkSubdir(subDir);
    if (err) {
      return { ok: false, blocked: err };
    }
  }

  return { ok: true, files };
}

function buildKnowledgeSkillBundle(params: {
  botStore: BotStore;
  botId: string;
  targetPath: string;
  slug: string;
  title: string;
  summary: string;
  proposalScope?: unknown;
}):
  | { ok: true; files: SkillPreflightFileInput[] }
  | { ok: false; blocked: Extract<PromoteSkillForBotResult, { status: "blocked_local" }> } {
  if (params.proposalScope !== undefined && params.proposalScope !== null) {
    const normalizedScope =
      typeof params.proposalScope === "string" ? params.proposalScope.trim().toLowerCase() : "";
    if (normalizedScope !== "bot") {
      return {
        ok: false,
        blocked: blockedLocal(
          "FORBIDDEN_TARGET",
          "Only bot-scoped knowledge proposals can be promoted as skills.",
          "forbidden_target",
        ),
      };
    }
  }
  const rawRel = params.targetPath
    .replace(/\\/g, "/")
    .trim()
    .replace(/^\/+/, "")
    .replace(/^\.\//, "");
  if (!rawRel || rawRel.includes("..") || rawRel.includes("\0")) {
    return {
      ok: false,
      blocked: blockedLocal("INVALID_PATH", "Knowledge proposal path is invalid.", "invalid_path"),
    };
  }
  const lower = rawRel.toLowerCase();
  if (
    lower === "memory.md" ||
    lower === "user.md" ||
    lower.startsWith("memory/") ||
    lower.startsWith("profiles/")
  ) {
    return {
      ok: false,
      blocked: blockedLocal(
        "FORBIDDEN_TARGET",
        "Private memory and profile files cannot be promoted.",
        "forbidden_target",
      ),
    };
  }

  const withPrefix = rawRel.startsWith("knowledge/") ? rawRel : `knowledge/${rawRel}`;
  const lowerWithPrefix = withPrefix.toLowerCase();
  if (
    lowerWithPrefix === "knowledge/members" ||
    lowerWithPrefix.startsWith("knowledge/members/") ||
    lowerWithPrefix === "knowledge/teams" ||
    lowerWithPrefix.startsWith("knowledge/teams/") ||
    lowerWithPrefix === "knowledge/host" ||
    lowerWithPrefix.startsWith("knowledge/host/") ||
    lowerWithPrefix === "knowledge/shared" ||
    lowerWithPrefix.startsWith("knowledge/shared/")
  ) {
    return {
      ok: false,
      blocked: blockedLocal(
        "FORBIDDEN_TARGET",
        "Scoped knowledge directories (members/teams/host/shared) cannot be promoted directly to Hub.",
        "forbidden_target",
      ),
    };
  }
  if (!lowerWithPrefix.endsWith(".md")) {
    return {
      ok: false,
      blocked: blockedLocal(
        "DISALLOWED_FILE_TYPE",
        "Only Markdown knowledge documents can be promoted.",
        "disallowed_file_type",
      ),
    };
  }

  const knowledgeRoot = params.botStore.resolveBotKnowledgeDir(params.botId);
  const subRel = withPrefix.slice("knowledge/".length);
  const fullPath = path.join(knowledgeRoot, subRel);
  if (!isInsideDir(knowledgeRoot, fullPath)) {
    return {
      ok: false,
      blocked: blockedLocal(
        "INVALID_PATH",
        "Knowledge document path escapes bot knowledge directory.",
        "invalid_path",
      ),
    };
  }

  const readRes = readUtf8FileStrict(fullPath);
  if (!readRes.ok) {
    return {
      ok: false,
      blocked: blockedLocal(readRes.code, readRes.message, "invalid_file", "references"),
    };
  }
  if (
    !fs.existsSync(knowledgeRoot) ||
    !isInsideDir(fs.realpathSync(knowledgeRoot), fs.realpathSync(fullPath))
  ) {
    return {
      ok: false,
      blocked: blockedLocal(
        "INVALID_PATH",
        "Resolved knowledge document escapes bot knowledge directory.",
        "invalid_path",
      ),
    };
  }

  const rawBase = path.posix.basename(withPrefix, ".md");
  const safeBase =
    rawBase
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "reference";
  const refPath = `references/${safeBase}.md`;
  const cleanTitle = params.title.trim() || params.slug;
  const cleanDescription = (params.summary.trim() || cleanTitle).replace(/\r?\n/g, " ");
  const skillMd = [
    "---",
    `name: ${params.slug}`,
    `description: ${JSON.stringify(cleanDescription)}`,
    "---",
    "",
    `# ${cleanTitle}`,
    "",
    cleanDescription,
    "",
    "## References",
    "",
    `- Read \`${refPath}\` for the promoted knowledge guide.`,
    "",
  ].join("\n");

  return {
    ok: true,
    files: [
      { path: "SKILL.md", content: skillMd },
      { path: refPath, content: readRes.content },
    ],
  };
}

function recordPromoteAudit(
  usageLedger: UsageLedger | undefined,
  params: {
    botId: string;
    botName: string;
    actorMemberId?: string | null;
    timestamp: string;
    outcome: string;
    sourceKind: "proposal" | "skill";
    proposalId?: string;
    skillId?: string;
    skillSlug?: string;
    fileCount?: number;
    hasScripts?: boolean;
    sourceId?: number | null;
    code?: string;
    candidateId?: string;
    prUrl?: string | null;
  },
): void {
  try {
    usageLedger?.recordAuditEvent({
      timestamp: params.timestamp,
      category: "policy_change",
      action: "bot.hub.skill_promote",
      riskLevel: params.outcome === "ok" ? "info" : "medium",
      actorSource: params.actorMemberId ? "plugin_rpc" : "system",
      actorId: params.actorMemberId ?? `bot:${params.botId}`,
      actorName: params.botName,
      summary: `Bot '${params.botId}' Hub skill promote outcome: ${params.outcome}`,
      detail: JSON.stringify({
        outcome: params.outcome,
        sourceKind: params.sourceKind,
        proposalId: params.proposalId ?? null,
        skillId: params.skillId ?? null,
        skillSlug: params.skillSlug ?? null,
        fileCount: params.fileCount ?? 0,
        hasScripts: Boolean(params.hasScripts),
        sourceId: params.sourceId ?? null,
        code: params.code ?? null,
        candidateId: params.candidateId ?? null,
        prUrl: params.prUrl ?? null,
      }),
    });
  } catch {
    // Ignore audit persistence failure
  }
}

export async function promoteSkillForBot(
  options: PromoteSkillForBotOptions,
): Promise<PromoteSkillForBotResult> {
  const {
    botId,
    botStore,
    memoryStore,
    usageLedger,
    memberId,
    actorMemberId,
    proposalId,
    skillId,
    skillSlug,
    title,
    summary,
    sourceId,
    confirmScripts = false,
    prTitle,
    prBody,
    idempotencyKey,
    loadCredentials = loadHubCredentials,
    fetchImpl,
    signal,
    timeoutMs = DEFAULT_PROMOTE_TIMEOUT_MS,
    now = () => new Date(),
  } = options;

  const hasProposal = Boolean(proposalId?.trim());
  const hasSkill = Boolean(skillId?.trim());
  if (hasProposal === hasSkill) {
    return blockedLocal(
      "INVALID_SOURCE_SELECTION",
      "Provide exactly one of proposalId or skillId.",
      "invalid_source_selection",
    );
  }

  const bot = botStore.getBot(botId);
  if (!bot) {
    return { status: "error", reason: "bot_not_found" };
  }

  let resolvedSourceKind: "proposal" | "skill";
  let resolvedSkillId: string | undefined;
  let resolvedSlug: string;
  let resolvedTitle = title?.trim() ?? "";
  let resolvedSummary = summary?.trim() ?? "";
  let collectedFiles: SkillPreflightFileInput[];

  if (hasProposal) {
    resolvedSourceKind = "proposal";
    const trimmedProposalId = proposalId!.trim();
    const proposal = memoryStore?.getEvolutionProposal(trimmedProposalId) ?? null;
    if (!proposal || proposal.botId !== bot.id) {
      return blockedLocal(
        "PROPOSAL_NOT_FOUND",
        "Evolution proposal not found on this bot.",
        "proposal_not_found",
      );
    }
    if (proposal.status !== "accepted") {
      return blockedLocal(
        "PROPOSAL_NOT_ACCEPTED",
        "Only accepted evolution proposals can be promoted.",
        "proposal_not_accepted",
      );
    }
    if (proposal.target !== "private_skill" && proposal.target !== "knowledge") {
      return blockedLocal(
        "FORBIDDEN_TARGET",
        "Only private_skill and knowledge proposals can be promoted.",
        "forbidden_target",
      );
    }
    if (!resolvedTitle) resolvedTitle = proposal.title;
    if (!resolvedSummary) resolvedSummary = proposal.rationale;

    if (proposal.target === "private_skill") {
      if (!proposal.skillId) {
        return blockedLocal(
          "INVALID_SKILL_ID",
          "Accepted private_skill proposal is missing skillId.",
          "invalid_skill_id",
        );
      }
      resolvedSkillId = proposal.skillId;
      resolvedSlug = skillSlug?.trim() || proposal.skillId;
      const collected = collectPrivateSkillBundle(botStore, bot.id, proposal.skillId);
      if (!collected.ok) {
        recordPromoteAudit(usageLedger, {
          botId: bot.id,
          botName: bot.name,
          actorMemberId,
          timestamp: now().toISOString(),
          outcome: "blocked_local",
          sourceKind: resolvedSourceKind,
          proposalId: trimmedProposalId,
          skillId: resolvedSkillId,
          skillSlug: resolvedSlug,
          code: collected.blocked.code,
        });
        return collected.blocked;
      }
      collectedFiles = collected.files;
    } else {
      const targetPath = proposal.targetPath?.trim() ?? "";
      if (!targetPath) {
        return blockedLocal(
          "INVALID_PATH",
          "Accepted knowledge proposal is missing targetPath.",
          "invalid_path",
        );
      }
      const fallbackSlug =
        path.posix
          .basename(targetPath.replace(/\\/g, "/"), ".md")
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
          .replace(/^-+|-+$/g, "") || "knowledge-guide";
      resolvedSlug = skillSlug?.trim() || fallbackSlug;
      if (!SKILL_SLUG_PATTERN.test(resolvedSlug) || resolvedSlug.includes("..")) {
        return blockedLocal(
          "INVALID_SKILL_SLUG",
          "Invalid skill_slug for promotion.",
          "invalid_skill_slug",
        );
      }
      const collected = buildKnowledgeSkillBundle({
        botStore,
        botId: bot.id,
        targetPath,
        slug: resolvedSlug,
        title: resolvedTitle,
        summary: resolvedSummary,
        proposalScope: Reflect.get(proposal, "scope") ?? Reflect.get(proposal, "knowledgeScope"),
      });
      if (!collected.ok) {
        recordPromoteAudit(usageLedger, {
          botId: bot.id,
          botName: bot.name,
          actorMemberId,
          timestamp: now().toISOString(),
          outcome: "blocked_local",
          sourceKind: resolvedSourceKind,
          proposalId: trimmedProposalId,
          skillSlug: resolvedSlug,
          code: collected.blocked.code,
        });
        return collected.blocked;
      }
      collectedFiles = collected.files;
    }
  } else {
    resolvedSourceKind = "skill";
    resolvedSkillId = skillId!.trim();
    resolvedSlug = skillSlug?.trim() || resolvedSkillId;
    const collected = collectPrivateSkillBundle(botStore, bot.id, resolvedSkillId);
    if (!collected.ok) {
      recordPromoteAudit(usageLedger, {
        botId: bot.id,
        botName: bot.name,
        actorMemberId,
        timestamp: now().toISOString(),
        outcome: "blocked_local",
        sourceKind: resolvedSourceKind,
        skillId: resolvedSkillId,
        skillSlug: resolvedSlug,
        code: collected.blocked.code,
      });
      return collected.blocked;
    }
    collectedFiles = collected.files;
  }

  if (
    !SKILL_SLUG_PATTERN.test(resolvedSlug) ||
    resolvedSlug.includes("/") ||
    resolvedSlug.includes("\\") ||
    resolvedSlug.includes("..")
  ) {
    return blockedLocal(
      "INVALID_SKILL_SLUG",
      "Invalid skill_slug for promotion.",
      "invalid_skill_slug",
    );
  }

  // Run local preflight STRICTLY before reading credentials or making any network call.
  const preflight = preflightSkillBundle({
    files: collectedFiles,
    confirmScripts,
    metadataTexts: [
      { label: "title", text: resolvedTitle || undefined },
      { label: "summary", text: resolvedSummary || undefined },
      { label: "pr_title", text: prTitle?.trim() || undefined },
      { label: "pr_body", text: prBody?.trim() || undefined },
    ],
  });
  if (!preflight.ok) {
    recordPromoteAudit(usageLedger, {
      botId: bot.id,
      botName: bot.name,
      actorMemberId,
      timestamp: now().toISOString(),
      outcome: "blocked_local",
      sourceKind: resolvedSourceKind,
      proposalId: proposalId?.trim(),
      skillId: resolvedSkillId,
      skillSlug: resolvedSlug,
      fileCount: collectedFiles.length,
      sourceId: sourceId ?? null,
      code: preflight.code,
    });
    return {
      status: "blocked_local",
      code: preflight.code,
      error: preflight.error,
      diagnostics: preflight.diagnostics,
      categories: preflight.categories,
      scriptPaths: preflight.scriptPaths,
    };
  }

  const credResult = loadCredentials();
  if (!credResult.ok) {
    return {
      status: "standalone",
      reason: credResult.reason === "file_missing" ? "no_credentials" : "invalid_credentials",
    };
  }
  const binding = bot.hubBinding;
  if (binding?.state === "detached") {
    return { status: "standalone", reason: "detached" };
  }
  if (binding && !doesHubMatchBinding(credResult.hub, binding)) {
    return { status: "standalone", reason: "binding_mismatch" };
  }
  const effectiveMemberId = memberId?.trim() || bot.ownerMemberId.trim();
  if (!effectiveMemberId) {
    return { status: "error", reason: "member_id_required" };
  }

  // Construct Hub .strict() payload — NEVER include undeclared fields, member_id, or direct_push.
  const requestBody: Record<string, unknown> = {
    memberId: effectiveMemberId,
    bot_id: bot.id,
    skill_slug: resolvedSlug,
    include_scripts_acknowledged: Boolean(confirmScripts),
    files: preflight.files.map((f) => ({ path: f.path, content: f.content })),
  };
  if (resolvedTitle) requestBody.title = resolvedTitle.slice(0, 200);
  if (resolvedSummary) requestBody.summary = resolvedSummary.slice(0, 2000);
  if (prTitle?.trim()) requestBody.pr_title = prTitle.trim().slice(0, 256);
  if (prBody?.trim()) requestBody.pr_body = prBody.trim().slice(0, 16000);
  if (typeof sourceId === "number" && Number.isSafeInteger(sourceId) && sourceId > 0) {
    requestBody.source_id = sourceId;
    requestBody.publish_mode = "pull_request";
  }

  if ("scope" in requestBody || "scopeId" in requestBody) {
    return blockedLocal(
      "FORBIDDEN_TARGET",
      "Hub promote payload must not include scope or scopeId.",
      "forbidden_target",
    );
  }
  for (const file of preflight.files) {
    const normalizedPath = file.path.replace(/\\/g, "/").trim().replace(/^\/+/, "").toLowerCase();
    if (normalizedPath === "knowledge" || normalizedPath.startsWith("knowledge/")) {
      return blockedLocal(
        "FORBIDDEN_TARGET",
        "Raw knowledge/*.md paths cannot be sent to Hub skill promote endpoint.",
        "forbidden_target",
        file.path,
      );
    }
  }

  const bodyText = JSON.stringify(requestBody);
  if (Buffer.byteLength(bodyText, "utf8") > MAX_SKILL_REQUEST_BODY_BYTES) {
    return blockedLocal(
      "PAYLOAD_TOO_LARGE",
      `Serialized request body exceeds ${MAX_SKILL_REQUEST_BODY_BYTES} bytes limit.`,
      "request_body_too_large",
      "files",
    );
  }

  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const baseUrl = credResult.hub.hubUrl.replace(/\/+$/, "");
  const url = `${baseUrl}/api/agent-hub/env-daemon/team-bots/skills/promote`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credResult.hub.envCredential}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  // oxlint-disable-next-line no-control-regex -- intentional CR/LF/NUL stripping for HTTP header
  const safeIdemKey = idempotencyKey?.replace(/[\r\n\0]/g, "").trim();
  if (safeIdemKey) {
    headers["Idempotency-Key"] = safeIdemKey.slice(0, 128);
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    controller.abort();
  };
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

  let response: Response;
  try {
    response = await effectiveFetch(url, {
      method: "POST",
      headers,
      body: bodyText,
      redirect: "error",
      signal: controller.signal,
    });
  } catch {
    const reason = timedOut ? "timeout" : "network";
    recordPromoteAudit(usageLedger, {
      botId: bot.id,
      botName: bot.name,
      actorMemberId,
      timestamp: now().toISOString(),
      outcome: "hub_unreachable",
      sourceKind: resolvedSourceKind,
      proposalId: proposalId?.trim(),
      skillId: resolvedSkillId,
      skillSlug: resolvedSlug,
      fileCount: preflight.files.length,
      hasScripts: preflight.hasScripts,
      sourceId: sourceId ?? null,
      code: reason,
    });
    return { status: "hub_unreachable", reason };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }

  const rawJson: unknown = await response.json().catch(() => null);
  const timestamp = now().toISOString();

  if (response.status === 200 || response.status === 202) {
    const parsed = HubSkillPromoteSuccessSchema.safeParse(rawJson);
    if (!parsed.success) {
      return { status: "invalid_response" };
    }
    const d = parsed.data;
    const safeHint = d.manual_hint
      ? sanitizeTextForOutput(d.manual_hint, credResult.hub.envCredential)
      : null;
    const safeWarnings = d.warnings.map((w) =>
      sanitizeTextForOutput(w, credResult.hub.envCredential),
    );
    recordPromoteAudit(usageLedger, {
      botId: bot.id,
      botName: bot.name,
      actorMemberId,
      timestamp,
      outcome: "ok",
      sourceKind: resolvedSourceKind,
      proposalId: proposalId?.trim(),
      skillId: resolvedSkillId,
      skillSlug: d.skill_slug,
      fileCount: preflight.files.length,
      hasScripts: preflight.hasScripts,
      sourceId: d.source_id,
      candidateId: d.candidate_id,
      prUrl: d.pr_url,
    });
    return {
      status: "ok",
      httpStatus: response.status,
      promoteStatus: d.status,
      deduplicated: d.deduplicated,
      candidateId: d.candidate_id,
      stagedSkillId: d.staged_skill_id,
      skillSlug: d.skill_slug,
      contentHash: d.content_hash,
      sourceId: d.source_id,
      branch: d.branch,
      commitSha: d.commit_sha,
      prUrl: d.pr_url,
      prNumber: d.pr_number,
      manualHint: safeHint,
      warnings: safeWarnings,
    };
  }

  const errRecord =
    typeof rawJson === "object" && rawJson !== null && !Array.isArray(rawJson)
      ? (rawJson as Record<string, unknown>)
      : {};
  const code = extractSafeErrorCode(rawJson, credResult.hub.envCredential);
  const candidateId = extractSafeStringField(
    errRecord,
    "candidate_id",
    credResult.hub.envCredential,
  );
  const stagedSkillId = extractSafeStringField(
    errRecord,
    "staged_skill_id",
    credResult.hub.envCredential,
  );

  recordPromoteAudit(usageLedger, {
    botId: bot.id,
    botName: bot.name,
    actorMemberId,
    timestamp,
    outcome: `http_${response.status}`,
    sourceKind: resolvedSourceKind,
    proposalId: proposalId?.trim(),
    skillId: resolvedSkillId,
    skillSlug: resolvedSlug,
    fileCount: preflight.files.length,
    hasScripts: preflight.hasScripts,
    sourceId: sourceId ?? null,
    code,
    candidateId,
  });

  if (response.status === 401) {
    return { status: "unauthorized", httpStatus: 401 };
  }
  if (response.status === 403) {
    if (code === "ENV_OWNER_REQUIRED") {
      return { status: "env_owner_required", httpStatus: 403, code: "ENV_OWNER_REQUIRED" };
    }
    return code
      ? { status: "forbidden", httpStatus: 403, code }
      : { status: "forbidden", httpStatus: 403 };
  }
  if (response.status === 404) {
    if (code === "SOURCE_NOT_FOUND") {
      return { status: "not_found", httpStatus: 404, code: "SOURCE_NOT_FOUND" };
    }
    return { status: "hub_not_deployed", httpStatus: 404 };
  }
  if (response.status === 413) {
    return code
      ? { status: "payload_too_large", httpStatus: 413, code }
      : { status: "payload_too_large", httpStatus: 413 };
  }
  if (response.status === 409) {
    return {
      status: "conflict",
      httpStatus: 409,
      ...(code ? { code } : {}),
      ...(candidateId ? { candidateId } : {}),
      ...(stagedSkillId ? { stagedSkillId } : {}),
    };
  }
  if (response.status === 422) {
    return {
      status: "rejected_hub",
      httpStatus: 422,
      ...(code ? { code } : {}),
      ...(candidateId ? { candidateId } : {}),
      diagnostics: sanitizeHubDiagnostics(errRecord.diagnostics, credResult.hub.envCredential),
    };
  }
  return code
    ? { status: "http_error", httpStatus: response.status, code }
    : { status: "http_error", httpStatus: response.status };
}
