import fs from "node:fs";
import path from "node:path";
import {
  BOT_AVATAR_MAX_BYTES,
  BOT_CORE_MEMORY_DEFAULT_MAX_BYTES,
  BotDefinitionSchema,
  BotIdSchema,
  BotMcpServerEntrySchema,
  type BotDefinition,
  type BotMcpServerEntry,
  type BotMemoryDocSummary,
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

export class BotStore {
  readonly dataDir: string;
  readonly botsRootDir: string;
  readonly registryPath: string;
  private registryCache: CachedRegistry | null = null;

  constructor(options?: { dataDir?: string }) {
    this.dataDir = resolveTeamCollabDataDir(options?.dataDir);
    this.botsRootDir = path.join(this.dataDir, "bots");
    this.registryPath = path.join(this.botsRootDir, "bots-registry.json");
    ensurePrivateDir(this.botsRootDir);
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

  resolveBotSkillsDir(botId: string): string {
    const botDir = this.resolveBotDir(botId);
    return assertSubpathInside(botDir, path.join(botDir, "skills"));
  }

  ensureBotDir(botId: string, initialSoul = "", initialCoreMemory = ""): string {
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    const skillsDir = this.resolveBotSkillsDir(botId);
    ensurePrivateDir(botDir);
    ensurePrivateDir(memoryDir);
    ensurePrivateDir(skillsDir);

    const soulPath = path.join(botDir, "SOUL.md");
    if (!fs.existsSync(soulPath)) {
      writeFileAtomicSecure(soulPath, initialSoul, 0o600);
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

  upsertBot(bot: BotDefinition): BotDefinition {
    const valid = BotDefinitionSchema.parse(bot);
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

  listArchiveMemories(botId: string): BotMemoryDocSummary[] {
    const botDir = this.resolveBotDir(botId);
    const memoryDir = this.resolveBotMemoryDir(botId);
    if (!fs.existsSync(memoryDir)) {
      return [];
    }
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
          const raw = fs.readFileSync(fullPath, "utf8");
          const firstLine = raw
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length > 0);
          out.push({
            relPath,
            bytes: stat.size,
            updatedAt: stat.mtime.toISOString(),
            ...(firstLine ? { snippet: firstLine.slice(0, 140) } : {}),
          });
        }
      }
    };
    walk(memoryDir);
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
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
}
