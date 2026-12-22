import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  BOT_AVATAR_MAX_BYTES,
  BOT_CORE_MEMORY_DEFAULT_MAX_BYTES,
  BotDefinitionSchema,
  BotIdSchema,
  BotMcpServerEntrySchema,
  classifyMemoryRelPath,
  normalizeHubBaseUrl,
  type BotDefinition,
  type BotKnowledgeDocSummary,
  type BotKnowledgeScope,
  type BotMcpServerEntry,
  type BotMemoryDocSummary,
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

export function normalizeArchiveMemoryRelPath(rawRelPath: string): string {
  const cleaned = rawRelPath.replace(/\\/g, "/").trim().replace(/^\/+/, "").replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\0")) {
    throw new Error(`Invalid archive memory path: ${rawRelPath}`);
  }
  const withPrefix = cleaned.startsWith("memory/") ? cleaned : `memory/${cleaned}`;
  const withExt = withPrefix.endsWith(".md") ? withPrefix : `${withPrefix}.md`;
  if (!/^memory\/[a-zA-Z0-9._/-]+\.md$/.test(withExt)) {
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
  const cleaned = rawRelPath.replace(/\\/g, "/").trim().replace(/^\/+/, "").replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\0")) {
    throw new Error(`Invalid knowledge path: ${rawRelPath}`);
  }
  const withPrefix = cleaned.startsWith("knowledge/") ? cleaned : `knowledge/${cleaned}`;
  const withExt = withPrefix.endsWith(".md") ? withPrefix : `${withPrefix}.md`;
  if (!/^knowledge\/[a-zA-Z0-9._/-]+\.md$/.test(withExt)) {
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

export class BotStore {
  readonly dataDir: string;
  readonly botsRootDir: string;
  readonly profilesRootDir: string;
  readonly sharedKnowledgeDir: string;
  readonly registryPath: string;
  private registryCache: CachedRegistry | null = null;

  constructor(options?: { dataDir?: string }) {
    this.dataDir = resolveTeamCollabDataDir(options?.dataDir);
    this.botsRootDir = path.join(this.dataDir, "bots");
    this.profilesRootDir = path.join(this.dataDir, "profiles");
    this.sharedKnowledgeDir = path.join(this.dataDir, "knowledge", "shared");
    this.registryPath = path.join(this.botsRootDir, "bots-registry.json");
    ensurePrivateDir(this.botsRootDir);
    ensurePrivateDir(this.profilesRootDir);
    ensurePrivateDir(path.join(this.profilesRootDir, "members"));
    ensurePrivateDir(path.join(this.profilesRootDir, "teams"));
    ensurePrivateDir(this.sharedKnowledgeDir);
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
    const memoryDir = this.resolveBotMemoryDir(botId);
    const knowledgeDir = this.resolveBotKnowledgeDir(botId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    ensurePrivateDir(botDir);
    ensurePrivateDir(memoryDir);
    ensurePrivateDir(knowledgeDir);
    ensurePrivateDir(skillsDir);

    const soulPath = path.join(botDir, "SOUL.md");
    if (!fs.existsSync(soulPath)) {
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
    bot: Omit<BotDefinition, "routingPolicy"> & { routingPolicy?: BotRoutingPolicy | null },
  ): BotDefinition {
    const rawCandidate = { ...bot };
    if (rawCandidate.routingPolicy === null) {
      delete rawCandidate.routingPolicy;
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
    updater: (
      current: BotDefinition,
    ) => Omit<BotDefinition, "routingPolicy"> & { routingPolicy?: BotRoutingPolicy | null },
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

  readSoul(botId: string): string {
    const botDir = this.resolveBotDir(botId);
    const soulPath = path.join(botDir, "SOUL.md");
    try {
      return fs.readFileSync(soulPath, "utf8");
    } catch {
      return "";
    }
  }

  writeSoul(botId: string, markdown: string): void {
    const botDir = this.ensureBotDir(botId);
    writeFileAtomicSecure(path.join(botDir, "SOUL.md"), markdown, 0o600);
  }

  readAgents(botId: string): { content: string; exists: boolean } {
    const botDir = this.resolveBotDir(botId);
    const agentsPath = path.join(botDir, "AGENTS.md");
    try {
      const lstat = fs.lstatSync(agentsPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return { content: "", exists: false };
      }
      return { content: fs.readFileSync(agentsPath, "utf8"), exists: true };
    } catch {
      return { content: "", exists: false };
    }
  }

  writeAgents(botId: string, markdown: string): void {
    const botDir = this.ensureBotDir(botId);
    writeFileAtomicSecure(path.join(botDir, "AGENTS.md"), markdown, 0o600);
  }

  readUserOverride(botId: string): string {
    const botDir = this.resolveBotDir(botId);
    const userPath = path.join(botDir, "USER.md");
    try {
      const lstat = fs.lstatSync(userPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return "";
      }
      return fs.readFileSync(userPath, "utf8");
    } catch {
      return "";
    }
  }

  writeUserOverride(botId: string, markdown: string): void {
    const botDir = this.ensureBotDir(botId);
    writeFileAtomicSecure(path.join(botDir, "USER.md"), markdown, 0o600);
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

  readCoreMemory(botId: string): { content: string; bytes: number; updatedAt: string } {
    const botDir = this.resolveBotDir(botId);
    const memoryPath = path.join(botDir, "MEMORY.md");
    try {
      const stat = fs.statSync(memoryPath);
      const content = fs.readFileSync(memoryPath, "utf8");
      return {
        content,
        bytes: Buffer.byteLength(content, "utf8"),
        updatedAt: stat.mtime.toISOString(),
      };
    } catch {
      return { content: "", bytes: 0, updatedAt: new Date(0).toISOString() };
    }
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
    const botDir = this.ensureBotDir(botId);
    const memoryPath = path.join(botDir, "MEMORY.md");
    writeFileAtomicSecure(memoryPath, markdown, 0o600);
    const stat = fs.statSync(memoryPath);
    return { bytes, updatedAt: stat.mtime.toISOString() };
  }

  listArchiveMemories(
    botId: string,
    filter?: { includePrivate?: boolean; allowedPrivateMemberId?: string | null },
  ): BotMemoryDocSummary[] {
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    if (!fs.existsSync(memoryDir)) {
      return [];
    }
    const includePrivate = filter?.includePrivate !== false;
    const allowedPrivateOwner = filter?.allowedPrivateMemberId
      ? filter.allowedPrivateMemberId.trim().toLowerCase()
      : null;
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
          const raw = fs.readFileSync(fullPath, "utf8");
          const firstLine = raw
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length > 0);
          out.push({
            relPath,
            bytes: stat.size,
            updatedAt: stat.mtime.toISOString(),
            scope: classified.scope,
            ownerMemberId: classified.ownerMemberId,
            ...(firstLine ? { snippet: firstLine.slice(0, 140) } : {}),
          });
        }
      }
    };
    walk(memoryDir);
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

  private resolveKnowledgeTarget(
    scope: BotKnowledgeScope,
    relPath: string,
    botId?: string,
  ): { rootDir: string; normalized: string; targetPath: string } {
    const normalized = normalizeKnowledgeRelPath(relPath);
    const subRel = normalized.slice("knowledge/".length);
    if (scope === "shared") {
      ensurePrivateDir(this.sharedKnowledgeDir);
      return {
        rootDir: this.sharedKnowledgeDir,
        normalized,
        targetPath: assertSubpathInside(
          this.sharedKnowledgeDir,
          path.join(this.sharedKnowledgeDir, subRel),
        ),
      };
    }
    if (!botId) {
      throw new Error("botId is required for bot-scoped knowledge");
    }
    const knowledgeDir = this.resolveBotKnowledgeDir(botId);
    ensurePrivateDir(knowledgeDir);
    return {
      rootDir: knowledgeDir,
      normalized,
      targetPath: assertSubpathInside(knowledgeDir, path.join(knowledgeDir, subRel)),
    };
  }

  private listKnowledgeInDir(scope: BotKnowledgeScope, rootDir: string): BotKnowledgeDocSummary[] {
    if (!fs.existsSync(rootDir)) {
      return [];
    }
    const out: BotKnowledgeDocSummary[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = assertSubpathInside(rootDir, path.join(dir, entry.name));
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          walk(fullPath);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          const stat = fs.statSync(fullPath);
          const subRel = path.relative(rootDir, fullPath).replace(/\\/g, "/");
          const relPath = `knowledge/${subRel}`;
          const raw = fs.readFileSync(fullPath, "utf8");
          const meta = parseKnowledgeFrontmatter(raw, relPath);
          out.push({
            scope,
            relPath,
            title: meta.title,
            whenToUse: meta.whenToUse,
            bytes: Buffer.byteLength(raw, "utf8"),
            updatedAt: stat.mtime.toISOString(),
            ...(meta.snippet ? { snippet: meta.snippet } : {}),
          });
        }
      }
    };
    walk(rootDir);
    out.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return out;
  }

  listSharedKnowledge(): BotKnowledgeDocSummary[] {
    return this.listKnowledgeInDir("shared", this.sharedKnowledgeDir);
  }

  listBotKnowledge(botId: string): BotKnowledgeDocSummary[] {
    return this.listKnowledgeInDir("bot", this.resolveBotKnowledgeDir(botId));
  }

  readKnowledgeDoc(
    scope: BotKnowledgeScope,
    relPath: string,
    botId?: string,
  ): {
    scope: BotKnowledgeScope;
    relPath: string;
    title: string;
    whenToUse: string;
    content: string;
    updatedAt: string;
  } | null {
    const { normalized, targetPath } = this.resolveKnowledgeTarget(scope, relPath, botId);
    try {
      const lstat = fs.lstatSync(targetPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return null;
      }
      const stat = fs.statSync(targetPath);
      const content = fs.readFileSync(targetPath, "utf8");
      const meta = parseKnowledgeFrontmatter(content, normalized);
      return {
        scope,
        relPath: normalized,
        title: meta.title,
        whenToUse: meta.whenToUse,
        content,
        updatedAt: stat.mtime.toISOString(),
      };
    } catch {
      return null;
    }
  }

  writeKnowledgeDoc(
    scope: BotKnowledgeScope,
    relPath: string,
    markdown: string,
    botId?: string,
  ): BotKnowledgeDocSummary {
    if (scope === "bot" && botId) {
      this.ensureBotDir(botId);
    }
    const { normalized, targetPath } = this.resolveKnowledgeTarget(scope, relPath, botId);
    ensurePrivateDir(path.dirname(targetPath));
    writeFileAtomicSecure(targetPath, markdown, 0o600);
    const stat = fs.statSync(targetPath);
    const meta = parseKnowledgeFrontmatter(markdown, normalized);
    return {
      scope,
      relPath: normalized,
      title: meta.title,
      whenToUse: meta.whenToUse,
      bytes: Buffer.byteLength(markdown, "utf8"),
      updatedAt: stat.mtime.toISOString(),
      ...(meta.snippet ? { snippet: meta.snippet } : {}),
    };
  }

  deleteKnowledgeDoc(scope: BotKnowledgeScope, relPath: string, botId?: string): boolean {
    const { targetPath } = this.resolveKnowledgeTarget(scope, relPath, botId);
    if (!fs.existsSync(targetPath)) {
      return false;
    }
    fs.rmSync(targetPath, { force: true });
    return true;
  }

  readArchiveMemory(
    botId: string,
    relPath: string,
  ): { relPath: string; content: string; bytes: number; updatedAt: string } | null {
    const normalized = normalizeArchiveMemoryRelPath(relPath);
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    const target = assertSubpathInside(memoryDir, path.join(botDir, normalized));
    try {
      const stat = fs.statSync(target);
      const content = fs.readFileSync(target, "utf8");
      return {
        relPath: normalized,
        content,
        bytes: Buffer.byteLength(content, "utf8"),
        updatedAt: stat.mtime.toISOString(),
      };
    } catch {
      return null;
    }
  }

  writeArchiveMemory(
    botId: string,
    relPath: string,
    markdown: string,
  ): { relPath: string; bytes: number; updatedAt: string } {
    const normalized = normalizeArchiveMemoryRelPath(relPath);
    const botDir = this.ensureBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    const target = assertSubpathInside(memoryDir, path.join(botDir, normalized));
    ensurePrivateDir(path.dirname(target));
    writeFileAtomicSecure(target, markdown, 0o600);
    const stat = fs.statSync(target);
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
    const target = assertSubpathInside(memoryDir, path.join(botDir, normalized));
    if (!fs.existsSync(target)) {
      return false;
    }
    fs.rmSync(target, { force: true });
    return true;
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
    return `data:${detected.mime};base64,${rawBuf.toString("base64")}`;
  }

  readAvatarDataUri(botId: string): string | null {
    const botDir = this.resolveBotDir(botId);
    for (const ext of AVATAR_EXT_CANDIDATES) {
      const candidate = path.join(botDir, `avatar${ext}`);
      try {
        if (!fs.existsSync(candidate)) continue;
        const buf = fs.readFileSync(candidate);
        if (buf.length === 0 || buf.length > BOT_AVATAR_MAX_BYTES) continue;
        const mime = AVATAR_MIME_BY_EXT[ext] ?? "image/png";
        return `data:${mime};base64,${buf.toString("base64")}`;
      } catch {
        // Try next candidate
      }
    }
    return null;
  }

  deleteBotDir(botId: string): void {
    const botDir = this.resolveBotDir(botId);
    if (fs.existsSync(botDir)) {
      fs.rmSync(botDir, { recursive: true, force: true });
    }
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
