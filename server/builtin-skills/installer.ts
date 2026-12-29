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

export function resolveValidatedTargetDir(options?: BuiltinSkillInstallerOptions): {
  targetDir: string;
  defaultTargetDir: string;
} {
  const homeDir = options?.homeDir?.trim() ? path.resolve(options.homeDir) : os.homedir();
  const defaultTargetDir = getDefaultBuiltinSkillsTargetDir(homeDir);
  const rawTarget = options?.targetDir?.trim();

  if (!rawTarget) {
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
    const allowed = allowedRoots.some((root) => isPathInsideOrEqual(root, resolvedTarget));
    if (!allowed) {
      throw new Error(
        `Target directory is not inside an allowed host skills root: ${resolvedTarget}`,
      );
    }
  }

  return { targetDir: resolvedTarget, defaultTargetDir };
}

function readSidecar(targetDir: string): BuiltinSkillSidecar {
  const sidecarPath = path.join(targetDir, BUILTIN_SKILLS_SIDECAR_FILENAME);
  try {
    const raw = fs.readFileSync(sidecarPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return { schemaVersion: 1, managedSkills: {} };
    }
    const rec = parsed as Record<string, unknown>;
    const rawManaged = rec.managedSkills;
    if (!rawManaged || typeof rawManaged !== "object") {
      return { schemaVersion: 1, managedSkills: {} };
    }
    const managedSkills: Record<string, BuiltinSkillManagedRecord> = {};
    for (const [skillId, entry] of Object.entries(rawManaged as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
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
    return { schemaVersion: 1, managedSkills: {} };
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o644 });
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
  const targetFilePath = path.join(targetDir, skill.id, "SKILL.md");
  const managed = sidecar.managedSkills[skill.id];
  const disabled = bot ? isBuiltinSkillDisabledForBot(bot, skill.id) : undefined;

  let existingContent: string | null = null;
  try {
    const st = fs.statSync(targetFilePath);
    if (st.isFile()) {
      existingContent = fs.readFileSync(targetFilePath, "utf8");
    }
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
      installStatus: "not_installed",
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
  const installed: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const skipped: BuiltinSkillSkippedItem[] = [];
  let wroteAnyFile = false;
  let sidecarDirty = false;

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
        sidecarDirty = true;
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

    writeFileAtomic(status.targetFilePath, skill.markdown);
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
    sidecarDirty = true;
  }

  if (sidecarDirty) {
    writeFileAtomic(
      path.join(targetDir, BUILTIN_SKILLS_SIDECAR_FILENAME),
      `${JSON.stringify(sidecar, null, 2)}\n`,
    );
  }

  if (wroteAnyFile) {
    options?.onCacheInvalidate?.();
  }

  const skills = BUILTIN_SKILLS.map((skill) =>
    inspectSkillStatus(skill, targetDir, sidecar, options?.bot),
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
