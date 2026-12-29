import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_SKILLS,
  computeSkillSha256,
  isBuiltinSkillDisabledForBot,
  type BuiltinSkillDefinition,
  type BuiltinSkillToolGroup,
} from "./index.js";

export const BUILTIN_SKILLS_SIDECAR_FILENAME = ".team-collab-builtin.json";

export type BuiltinSkillInstallStatus = "not_installed" | "installed" | "updatable" | "overridden";

export interface BuiltinSkillManagedRecord {
  version: string;
  sha256: string;
  previousSha256s: string[];
  updatedAt: string;
}

export interface BuiltinSkillSidecar {
  schemaVersion: 1;
  managedSkills: Record<string, BuiltinSkillManagedRecord>;
}

export interface BuiltinSkillStatusItem {
  id: string;
  name: string;
  description: string;
  version: string;
  sha256: string;
  toolGroup: BuiltinSkillToolGroup;
  installStatus: BuiltinSkillInstallStatus;
  targetFilePath: string;
  installedSha256: string | null;
  installedVersion: string | null;
  disabled?: boolean;
}

export interface BuiltinSkillStatusResult {
  targetDir: string;
  defaultTargetDir: string;
  skills: BuiltinSkillStatusItem[];
}

export interface BuiltinSkillSkippedItem {
  id: string;
  reason: string;
}

export interface BuiltinSkillInstallResult {
  ok: true;
  targetDir: string;
  installed: string[];
  updated: string[];
  unchanged: string[];
  skipped: BuiltinSkillSkippedItem[];
  skills: BuiltinSkillStatusItem[];
}

export interface BuiltinSkillInstallerOptions {
  homeDir?: string;
  targetDir?: string;
  allowedRoots?: readonly string[];
  allowCustomTarget?: boolean;
  bot?: { disabledBuiltinSkillIds?: readonly string[] } | null;
  onCacheInvalidate?: () => void;
}

export interface InstallBuiltinSkillsOptions extends BuiltinSkillInstallerOptions {
  force?: boolean;
  skillIds?: readonly string[];
  skipIds?: readonly string[];
  nowIso?: string;
}

export function getDefaultBuiltinSkillsTargetDir(homeDir: string = os.homedir()): string {
  return path.join(path.resolve(homeDir), ".agents", "skills");
}

function isPathInsideOrEqual(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  return (
    resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + path.sep)
  );
}

function hasParentTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).some((seg) => seg === "..");
}

function tryLstat(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function tryRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Resolve the canonical path of `targetPath` even when trailing directories do not exist yet,
 * so symlinks anywhere along the existing prefix are caught before comparing against allowed roots.
 */
function resolveRealPathBestEffort(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const directReal = tryRealpath(abs);
  if (directReal) {
    return directReal;
  }
  const missingSegments: string[] = [];
  let cursor = abs;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
    const realParent = tryRealpath(cursor);
    if (realParent) {
      return path.join(realParent, ...missingSegments);
    }
  }
}

function assertNotSymlinkPath(targetPath: string, label: string): void {
  const st = tryLstat(targetPath);
  if (st?.isSymbolicLink()) {
    throw new Error(`Refusing to follow symlink for ${label}: ${targetPath}`);
  }
}

function isDangerousRecordKey(key: string): boolean {
  return key === "__proto__" || key === "prototype" || key === "constructor";
}

const KNOWN_BUILTIN_SKILL_IDS = new Set(BUILTIN_SKILLS.map((s) => s.id));

function createEmptyManagedSkillsMap(): Record<string, BuiltinSkillManagedRecord> {
  return Object.create(null) as Record<string, BuiltinSkillManagedRecord>;
}

export function resolveValidatedTargetDir(options?: BuiltinSkillInstallerOptions): {
  targetDir: string;
  defaultTargetDir: string;
} {
  const homeDir = options?.homeDir?.trim() ? path.resolve(options.homeDir) : os.homedir();
  const defaultTargetDir = getDefaultBuiltinSkillsTargetDir(homeDir);
  const rawTarget = options?.targetDir?.trim();

  if (!rawTarget) {
    assertNotSymlinkPath(defaultTargetDir, "target directory");
    return { targetDir: defaultTargetDir, defaultTargetDir };
  }
  if (rawTarget.includes("\0")) {
    throw new Error("Invalid target directory: contains null byte");
  }
  if (hasParentTraversalSegment(rawTarget)) {
    throw new Error(`Invalid target directory (path traversal rejected): ${rawTarget}`);
  }

  const resolvedTarget = path.resolve(rawTarget);
  const parsedRoot = path.parse(resolvedTarget).root;
  if (resolvedTarget === parsedRoot) {
    throw new Error(`Invalid target directory (filesystem root rejected): ${resolvedTarget}`);
  }

  if (!options?.allowCustomTarget) {
    const allowedRoots =
      options?.allowedRoots && options.allowedRoots.length > 0
        ? options.allowedRoots.map((root) => path.resolve(root))
        : [
            path.join(homeDir, ".agents", "skills"),
            path.join(homeDir, ".claude", "skills"),
            path.join(homeDir, ".codex", "skills"),
            path.join(homeDir, ".paseo", "skills"),
          ];
    assertNotSymlinkPath(resolvedTarget, "target directory");
    const realTarget = resolveRealPathBestEffort(resolvedTarget);
    const exactMatch = allowedRoots.some((root) => {
      const realRoot = resolveRealPathBestEffort(root);
      return resolvedTarget === root && realTarget === realRoot;
    });
    if (!exactMatch) {
      throw new Error(
        `Target directory must exactly match an allowed host skills root: ${resolvedTarget}`,
      );
    }
  } else {
    assertNotSymlinkPath(resolvedTarget, "target directory");
  }

  return { targetDir: resolvedTarget, defaultTargetDir };
}

function readSidecar(targetDir: string): BuiltinSkillSidecar {
  const targetStat = tryLstat(targetDir);
  if (targetStat?.isSymbolicLink()) {
    return { schemaVersion: 1, managedSkills: createEmptyManagedSkillsMap() };
  }
  const sidecarPath = path.join(targetDir, BUILTIN_SKILLS_SIDECAR_FILENAME);
  const sidecarStat = tryLstat(sidecarPath);
  if (!sidecarStat || sidecarStat.isSymbolicLink() || !sidecarStat.isFile()) {
    return { schemaVersion: 1, managedSkills: createEmptyManagedSkillsMap() };
  }
  try {
    const raw = fs.readFileSync(sidecarPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { schemaVersion: 1, managedSkills: createEmptyManagedSkillsMap() };
    }
    const rec = parsed as Record<string, unknown>;
    const rawManaged = rec.managedSkills;
    if (!rawManaged || typeof rawManaged !== "object" || Array.isArray(rawManaged)) {
      return { schemaVersion: 1, managedSkills: createEmptyManagedSkillsMap() };
    }
    const managedSkills = createEmptyManagedSkillsMap();
    for (const [skillId, entry] of Object.entries(rawManaged as Record<string, unknown>)) {
      if (isDangerousRecordKey(skillId) || !KNOWN_BUILTIN_SKILL_IDS.has(skillId)) {
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.sha256 !== "string" || typeof e.version !== "string") continue;
      const previousSha256s = Array.isArray(e.previousSha256s)
        ? e.previousSha256s.filter((v): v is string => typeof v === "string" && v.length > 0)
        : [];
      managedSkills[skillId] = {
        version: e.version,
        sha256: e.sha256,
        previousSha256s,
        updatedAt: typeof e.updatedAt === "string" ? e.updatedAt : "",
      };
    }
    return { schemaVersion: 1, managedSkills };
  } catch {
    return { schemaVersion: 1, managedSkills: createEmptyManagedSkillsMap() };
  }
}

function writeFileAtomic(filePath: string, content: string, targetRootDir?: string): void {
  const dir = path.dirname(filePath);
  if (targetRootDir) {
    assertNotSymlinkPath(targetRootDir, "target directory");
  }
  assertNotSymlinkPath(dir, "skill directory");
  assertNotSymlinkPath(filePath, "target file");

  fs.mkdirSync(dir, { recursive: true });
  assertNotSymlinkPath(dir, "skill directory");
  assertNotSymlinkPath(filePath, "target file");

  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o644 });
    // Re-check right before rename so symlink swaps cannot redirect the write.
    assertNotSymlinkPath(filePath, "target file");
    fs.renameSync(tempPath, filePath);
    try {
      fs.chmodSync(filePath, 0o644);
    } catch {
      // Ignore chmod failures on filesystems that disallow it.
    }
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

function inspectSkillStatus(
  skill: BuiltinSkillDefinition,
  targetDir: string,
  sidecar: BuiltinSkillSidecar,
  bot?: { disabledBuiltinSkillIds?: readonly string[] } | null,
): BuiltinSkillStatusItem {
  const skillDir = path.join(targetDir, skill.id);
  const targetFilePath = path.join(skillDir, "SKILL.md");
  const managed = sidecar.managedSkills[skill.id];
  const disabled = bot ? isBuiltinSkillDisabledForBot(bot, skill.id) : undefined;

  const skillDirStat = tryLstat(skillDir);
  if (skillDirStat?.isSymbolicLink()) {
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version,
      sha256: skill.sha256,
      toolGroup: skill.toolGroup,
      installStatus: "overridden",
      targetFilePath,
      installedSha256: null,
      installedVersion: null,
      ...(disabled !== undefined ? { disabled } : {}),
    };
  }

  const fileStat = tryLstat(targetFilePath);
  if (!fileStat) {
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version,
      sha256: skill.sha256,
      toolGroup: skill.toolGroup,
      installStatus: "not_installed",
      targetFilePath,
      installedSha256: null,
      installedVersion: null,
      ...(disabled !== undefined ? { disabled } : {}),
    };
  }

  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version,
      sha256: skill.sha256,
      toolGroup: skill.toolGroup,
      installStatus: "overridden",
      targetFilePath,
      installedSha256: null,
      installedVersion: null,
      ...(disabled !== undefined ? { disabled } : {}),
    };
  }

  let existingContent: string | null = null;
  try {
    existingContent = fs.readFileSync(targetFilePath, "utf8");
  } catch {
    existingContent = null;
  }

  if (existingContent === null) {
    return {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version,
      sha256: skill.sha256,
      toolGroup: skill.toolGroup,
      installStatus: "overridden",
      targetFilePath,
      installedSha256: null,
      installedVersion: null,
      ...(disabled !== undefined ? { disabled } : {}),
    };
  }

  const installedSha256 = computeSkillSha256(existingContent);
  let installStatus: BuiltinSkillInstallStatus;
  if (installedSha256 === skill.sha256) {
    installStatus = "installed";
  } else if (
    managed &&
    (managed.sha256 === installedSha256 || managed.previousSha256s.includes(installedSha256))
  ) {
    installStatus = "updatable";
  } else {
    installStatus = "overridden";
  }

  let installedVersion: string | null = null;
  if (installStatus === "installed") {
    installedVersion = skill.version;
  } else if (installStatus === "updatable") {
    installedVersion = managed?.version ?? null;
  }

  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    version: skill.version,
    sha256: skill.sha256,
    toolGroup: skill.toolGroup,
    installStatus,
    targetFilePath,
    installedSha256,
    installedVersion,
    ...(disabled !== undefined ? { disabled } : {}),
  };
}

export function getBuiltinSkillsStatus(
  options?: BuiltinSkillInstallerOptions,
): BuiltinSkillStatusResult {
  const { targetDir, defaultTargetDir } = resolveValidatedTargetDir(options);
  const sidecar = readSidecar(targetDir);
  const skills = BUILTIN_SKILLS.map((skill) =>
    inspectSkillStatus(skill, targetDir, sidecar, options?.bot),
  );
  return {
    targetDir,
    defaultTargetDir,
    skills,
  };
}

function recordManagedVersion(
  sidecar: BuiltinSkillSidecar,
  skill: BuiltinSkillDefinition,
  previousSha256: string | null,
  nowIso: string,
): void {
  const existing = sidecar.managedSkills[skill.id];
  const prevSet = new Set<string>(existing?.previousSha256s ?? []);
  if (existing?.sha256 && existing.sha256 !== skill.sha256) {
    prevSet.add(existing.sha256);
  }
  if (previousSha256 && previousSha256 !== skill.sha256) {
    prevSet.add(previousSha256);
  }
  sidecar.managedSkills[skill.id] = {
    version: skill.version,
    sha256: skill.sha256,
    previousSha256s: Array.from(prevSet).slice(-16),
    updatedAt: nowIso,
  };
}

export function installBuiltinSkills(
  options?: InstallBuiltinSkillsOptions,
): BuiltinSkillInstallResult {
  const { targetDir } = resolveValidatedTargetDir(options);
  const force = options?.force === true;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const knownIds = new Set(BUILTIN_SKILLS.map((s) => s.id));

  const filterOnly =
    options?.skillIds && options.skillIds.length > 0
      ? new Set(options.skillIds.map((id) => id.trim()).filter(Boolean))
      : null;
  if (filterOnly) {
    for (const id of filterOnly) {
      if (!knownIds.has(id)) {
        throw new Error(`Unknown built-in skill id: ${id}`);
      }
    }
  }
  const skipSet = new Set((options?.skipIds ?? []).map((id) => id.trim()).filter(Boolean));

  const sidecar = readSidecar(targetDir);
  const sidecarUpdates = new Map<string, BuiltinSkillManagedRecord>();
  const installed: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const skipped: BuiltinSkillSkippedItem[] = [];
  let wroteAnyFile = false;

  for (const skill of BUILTIN_SKILLS) {
    if (filterOnly && !filterOnly.has(skill.id)) {
      skipped.push({ id: skill.id, reason: "filtered_out" });
      continue;
    }
    if (skipSet.has(skill.id)) {
      skipped.push({ id: skill.id, reason: "skipped_by_option" });
      continue;
    }

    const status = inspectSkillStatus(skill, targetDir, sidecar, options?.bot);
    const skillDir = path.join(targetDir, skill.id);
    if (!isPathInsideOrEqual(targetDir, skillDir)) {
      throw new Error(`Refusing to write outside target directory: ${skillDir}`);
    }

    if (status.installStatus === "installed") {
      unchanged.push(skill.id);
      if (sidecar.managedSkills[skill.id]?.sha256 !== skill.sha256) {
        recordManagedVersion(sidecar, skill, null, nowIso);
        sidecarUpdates.set(skill.id, sidecar.managedSkills[skill.id]!);
      }
      continue;
    }

    if (status.installStatus === "overridden" && !force) {
      skipped.push({
        id: skill.id,
        reason: "overridden_by_custom_skill",
      });
      continue;
    }

    writeFileAtomic(status.targetFilePath, skill.markdown, targetDir);
    wroteAnyFile = true;

    if (status.installStatus === "not_installed") {
      installed.push(skill.id);
      recordManagedVersion(sidecar, skill, null, nowIso);
    } else {
      updated.push(skill.id);
      recordManagedVersion(
        sidecar,
        skill,
        status.installStatus === "updatable" ? status.installedSha256 : null,
        nowIso,
      );
    }
    sidecarUpdates.set(skill.id, sidecar.managedSkills[skill.id]!);
  }

  let finalSidecar = sidecar;
  if (sidecarUpdates.size > 0) {
    const sidecarPath = path.join(targetDir, BUILTIN_SKILLS_SIDECAR_FILENAME);
    assertNotSymlinkPath(sidecarPath, "builtin skills sidecar");
    // Re-read latest sidecar from disk and merge only this run's entries to avoid clobbering concurrent writes.
    const latestSidecar = readSidecar(targetDir);
    for (const [id, record] of sidecarUpdates) {
      const existing = latestSidecar.managedSkills[id];
      const mergedPrev = new Set<string>([
        ...(existing?.previousSha256s ?? []),
        ...record.previousSha256s,
      ]);
      if (existing?.sha256 && existing.sha256 !== record.sha256) {
        mergedPrev.add(existing.sha256);
      }
      latestSidecar.managedSkills[id] = {
        ...record,
        previousSha256s: Array.from(mergedPrev).slice(-16),
      };
    }
    writeFileAtomic(sidecarPath, `${JSON.stringify(latestSidecar, null, 2)}\n`, targetDir);
    finalSidecar = latestSidecar;
  }

  if (wroteAnyFile) {
    options?.onCacheInvalidate?.();
  }

  const skills = BUILTIN_SKILLS.map((skill) =>
    inspectSkillStatus(skill, targetDir, finalSidecar, options?.bot),
  );

  return {
    ok: true,
    targetDir,
    installed,
    updated,
    unchanged,
    skipped,
    skills,
  };
}
