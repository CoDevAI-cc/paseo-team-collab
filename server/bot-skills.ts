import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BotDefinition, BotSkillSummary } from "../shared/contracts.js";
import type { BotStore } from "./bot-store.js";
import {
  BUILTIN_SKILLS,
  isBuiltinSkillDisabledForBot,
  matchBuiltinSkillToolGroup,
  type BuiltinSkillMatchContext,
} from "./builtin-skills/index.js";

const MAX_DISCOVERED_HOST_SKILLS = 200;
const MAX_INJECTED_SKILLS_PROMPT_BYTES = 16 * 1024;
const PROJECT_SKILL_AGENT_DIRS = new Set([".agents", ".claude", ".codex", ".paseo"]);
const HOST_SKILLS_CACHE_TTL_MS = 10_000;
const HOST_SKILLS_CACHE_MAX_ENTRIES = 64;

interface HostSkillsRootSignature {
  realPath: string;
  mtimeMs: number;
}

interface HostSkillsCacheEntry {
  expiresAt: number;
  rootSignatures: readonly (HostSkillsRootSignature | null)[];
  skills: readonly DiscoveredSkillEntry[];
}

const hostSkillsCache = new Map<string, HostSkillsCacheEntry>();

export function invalidateHostSkillsCache(): void {
  hostSkillsCache.clear();
}

function statHostSkillsRoot(rawRoot: string): HostSkillsRootSignature | null {
  const realPath = tryRealpath(path.resolve(rawRoot));
  if (!realPath) {
    return null;
  }
  try {
    const st = fs.statSync(realPath);
    if (!st.isDirectory()) {
      return null;
    }
    return { realPath, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function rootSignaturesMatch(
  a: readonly (HostSkillsRootSignature | null)[],
  b: readonly (HostSkillsRootSignature | null)[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const sa = a[i];
    const sb = b[i];
    if (sa === null || sb === null) {
      if (sa !== sb) return false;
      continue;
    }
    if (sa.realPath !== sb.realPath || sa.mtimeMs !== sb.mtimeMs) {
      return false;
    }
  }
  return true;
}

export interface DiscoverHostSkillsOptions {
  homeDir?: string;
  trustedRoots?: readonly string[];
}

export interface DiscoveredSkillEntry {
  id: string;
  name: string;
  description: string;
  filePath: string;
}

export function getDefaultHostSkillRoots(homeDir: string = os.homedir()): string[] {
  return [
    path.join(homeDir, ".agents", "skills"),
    path.join(homeDir, ".claude", "skills"),
    path.join(homeDir, ".codex", "skills"),
    path.join(homeDir, ".paseo", "skills"),
  ];
}

function assertSubpathInside(rootDir: string, candidatePath: string): string | null {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(resolvedRoot + path.sep)
  ) {
    return null;
  }
  return resolvedCandidate;
}

function tryRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isInsideProjectsSkillDir(realHomeDir: string, realSkillFile: string): boolean {
  const projectsRoot = path.join(realHomeDir, "projects");
  if (!assertSubpathInside(projectsRoot, realSkillFile)) {
    return false;
  }
  const rel = path.relative(projectsRoot, realSkillFile);
  const parts = rel.split(path.sep);
  // Require <repo>[/<subpath>...]/(.agents|.claude|.codex|.paseo)/skills/<skillDir>/SKILL.md
  if (parts.length < 5) {
    return false;
  }
  const fileName = parts[parts.length - 1];
  const skillDir = parts[parts.length - 2];
  const skillsFolder = parts[parts.length - 3];
  const agentFolder = parts[parts.length - 4];
  if (
    fileName !== "SKILL.md" ||
    !skillDir ||
    skillDir === "." ||
    skillDir === ".." ||
    skillsFolder !== "skills" ||
    !agentFolder ||
    !PROJECT_SKILL_AGENT_DIRS.has(agentFolder)
  ) {
    return false;
  }
  const repoSegments = parts.slice(0, parts.length - 4);
  return repoSegments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function isAllowedHostSkillTarget(
  realSkillFile: string,
  validRoots: readonly string[],
  trustedRoots: readonly string[],
  realHomeDir: string | null,
): boolean {
  if (path.basename(realSkillFile) !== "SKILL.md") {
    return false;
  }
  if (validRoots.some((root) => assertSubpathInside(root, realSkillFile) !== null)) {
    return true;
  }
  if (trustedRoots.some((root) => assertSubpathInside(root, realSkillFile) !== null)) {
    return true;
  }
  if (realHomeDir && isInsideProjectsSkillDir(realHomeDir, realSkillFile)) {
    return true;
  }
  return false;
}

export function parseSkillFrontmatter(
  markdown: string,
  fallbackId: string,
): { name: string; description: string; whenToUse?: string; alwaysLoad?: boolean } {
  let name = fallbackId;
  let description = "";
  let whenToUse = "";
  let alwaysLoad = false;

  const normalized = markdown.replace(/\r\n/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (fmMatch && fmMatch[1]) {
    const lines = fmMatch[1].split("\n");
    for (const line of lines) {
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
      if (key === "name" && val) {
        name = val.slice(0, 120);
      } else if (key === "description" && val) {
        description = val.slice(0, 400);
      } else if ((key === "when_to_use" || key === "whentouse") && val) {
        whenToUse = val.slice(0, 400);
      } else if ((key === "always_load" || key === "alwaysload") && val.toLowerCase() === "true") {
        alwaysLoad = true;
      }
    }
  }

  if (!description) {
    const body = fmMatch ? normalized.slice(fmMatch[0].length) : normalized;
    const bodyLines = body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const nonHeadingLine = bodyLines.find((line) => !line.startsWith("#"));
    const fallbackLine = bodyLines[0] ? bodyLines[0].replace(/^#+\s*/, "").trim() : "";
    const chosenLine = nonHeadingLine ?? fallbackLine;
    if (chosenLine) {
      description = chosenLine.slice(0, 240);
    }
  }

  return {
    name,
    description,
    ...(whenToUse ? { whenToUse } : {}),
    ...(alwaysLoad ? { alwaysLoad: true } : {}),
  };
}

export function discoverHostSkills(
  roots: readonly string[] = getDefaultHostSkillRoots(),
  options?: DiscoverHostSkillsOptions,
): DiscoveredSkillEntry[] {
  const normalizedRoots = roots.map((rawRoot) => path.resolve(rawRoot));
  const rawHomeDir = options?.homeDir ?? os.homedir();
  const trimmedHomeDir = rawHomeDir.trim();
  const normalizedHomeDir = trimmedHomeDir ? path.resolve(trimmedHomeDir) : "";
  const normalizedTrustedRoots = (options?.trustedRoots ?? [])
    .map((rawTrustedRoot) => rawTrustedRoot.trim())
    .filter(Boolean)
    .map((rawTrustedRoot) => path.resolve(rawTrustedRoot))
    .sort();
  const cacheKey = JSON.stringify({
    roots: normalizedRoots,
    homeDir: normalizedHomeDir,
    trustedRoots: normalizedTrustedRoots,
  });

  const nowMs = Date.now();
  const rootSignatures = normalizedRoots.map((root) => statHostSkillsRoot(root));
  const cached = hostSkillsCache.get(cacheKey);
  if (
    cached &&
    nowMs < cached.expiresAt &&
    rootSignaturesMatch(cached.rootSignatures, rootSignatures)
  ) {
    // Refresh insertion order for simple bounded eviction.
    hostSkillsCache.delete(cacheKey);
    hostSkillsCache.set(cacheKey, cached);
    return cached.skills.map((entry) => ({ ...entry }));
  }

  const out: DiscoveredSkillEntry[] = [];
  const seenIds = new Set<string>();

  const validRoots: string[] = [];
  for (const sig of rootSignatures) {
    if (sig) {
      validRoots.push(sig.realPath);
    }
  }

  const realHomeDir = normalizedHomeDir ? tryRealpath(normalizedHomeDir) : null;

  const trustedRoots: string[] = [];
  if (realHomeDir) {
    const defaultVendorRoot = tryRealpath(path.join(realHomeDir, ".agents", "vendor"));
    if (defaultVendorRoot) {
      trustedRoots.push(defaultVendorRoot);
    }
  }
  for (const resolvedTrustedRoot of normalizedTrustedRoots) {
    const realTrustedRoot = tryRealpath(resolvedTrustedRoot);
    if (realTrustedRoot) {
      trustedRoots.push(realTrustedRoot);
    }
  }

  for (const realRoot of validRoots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= MAX_DISCOVERED_HOST_SKILLS) {
        break;
      }
      const id = entry.name.trim();
      if (!id || seenIds.has(id) || id.startsWith(".")) {
        continue;
      }
      const skillDir = path.join(realRoot, id);
      const skillFile = path.join(skillDir, "SKILL.md");

      try {
        const realSkillFile = fs.realpathSync(skillFile);
        if (!isAllowedHostSkillTarget(realSkillFile, validRoots, trustedRoots, realHomeDir)) {
          continue;
        }
        const stat = fs.statSync(realSkillFile);
        if (!stat.isFile()) {
          continue;
        }
        const rawMarkdown = fs.readFileSync(realSkillFile, "utf8");
        const parsed = parseSkillFrontmatter(rawMarkdown, id);
        seenIds.add(id);
        out.push({
          id,
          name: parsed.name,
          description: parsed.description,
          filePath: realSkillFile,
        });
      } catch {
        // Ignore missing or unreadable SKILL.md
      }
    }
  }

  if (hostSkillsCache.size >= HOST_SKILLS_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of hostSkillsCache) {
      if (entry.expiresAt <= nowMs) {
        hostSkillsCache.delete(key);
      }
    }
    while (hostSkillsCache.size >= HOST_SKILLS_CACHE_MAX_ENTRIES) {
      const oldestKey = hostSkillsCache.keys().next().value;
      if (oldestKey === undefined) break;
      hostSkillsCache.delete(oldestKey);
    }
  }
  hostSkillsCache.set(cacheKey, {
    expiresAt: nowMs + HOST_SKILLS_CACHE_TTL_MS,
    rootSignatures,
    skills: out.map((entry) => ({ ...entry })),
  });

  return out;
}

function stripFrontmatter(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!fmMatch) {
    return normalized.trim();
  }
  return normalized.slice(fmMatch[0].length).trim();
}

export interface ResolveBotSkillsOptions {
  /**
   * Optional explicit set of tool names actually mounted for this session.
   * When provided, `delegation` built-in skills bind only if `team_bot_delegate`
   * or `bot_dispatch_agent` is present.
   */
  enabledToolNames?: ReadonlySet<string> | readonly string[];
  /**
   * Optional flag indicating the session/actor is a host admin (enables `setup` built-in skill).
   */
  isHostAdmin?: boolean;
}

/**
 * Resolve effective skills for a bot.
 *
 * Layering & precedence (highest -> lowest):
 * 1. Bot private skills (`skills/<id>/SKILL.md`, `source: "private"`) — override host & builtin.
 * 2. Enabled host skills (`~/.agents/skills/<id>/SKILL.md`, etc., `source: "host"`) — override builtin.
 * 3. Read-only built-in baseline skills (`source: "builtin"`, auto-mounted by toolGroup unless disabled).
 *
 * Note: This repository only stores `private` and `host` skills (no `team`/`member` skill store);
 * the 4-layer hierarchy (`host -> team -> member -> bot`) applies to `knowledge/` only.
 */
export function resolveBotSkills(
  bot: BotDefinition,
  botStore: BotStore,
  hostSkillRoots?: readonly string[],
  options?: ResolveBotSkillsOptions,
): { summaries: BotSkillSummary[]; promptBlock: string | null } {
  const enabledHostSet = new Set(bot.enabledHostSkillIds);
  const hostSkills = discoverHostSkills(hostSkillRoots);
  const privateSkills = botStore.listPrivateSkills(bot.id);

  const summaries: BotSkillSummary[] = [];
  const enabledHostEntries: DiscoveredSkillEntry[] = [];
  const privateIdSet = new Set(privateSkills.map((priv) => priv.id));
  const enabledHostIdSet = new Set<string>();

  for (const hostSkill of hostSkills) {
    const enabled = enabledHostSet.has(hostSkill.id);
    const shadowedByPrivate = privateIdSet.has(hostSkill.id);
    summaries.push({
      id: hostSkill.id,
      name: hostSkill.name,
      description: hostSkill.description,
      source: "host",
      filePath: hostSkill.filePath,
      enabled,
    });
    if (enabled && !shadowedByPrivate) {
      enabledHostEntries.push(hostSkill);
      enabledHostIdSet.add(hostSkill.id);
    }
  }

  const privateIndexLines: string[] = [];
  const alwaysLoadBlocks: string[] = [];
  for (const priv of privateSkills) {
    const parsed = parseSkillFrontmatter(priv.markdown, priv.id);
    const bundle = botStore.listPrivateSkillBundleFiles(bot.id, priv.id);
    summaries.push({
      id: priv.id,
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
      ...(parsed.alwaysLoad ? { alwaysLoad: true } : {}),
      source: "private",
      filePath: priv.filePath,
      enabled: true,
      ...(bundle.referenceFiles.length > 0 ? { referenceFiles: bundle.referenceFiles } : {}),
      ...(bundle.scriptFiles.length > 0 ? { scriptFiles: bundle.scriptFiles } : {}),
    });

    let descPart = "";
    if (parsed.whenToUse) {
      descPart = ` — when: ${parsed.whenToUse}`;
    } else if (parsed.description) {
      descPart = ` — ${parsed.description}`;
    }
    const metaBadges: string[] = [];
    if (bundle.referenceFiles.length > 0) {
      metaBadges.push(`refs: ${bundle.referenceFiles.length}`);
    }
    if (bundle.scriptFiles.length > 0) {
      metaBadges.push(`scripts: ${bundle.scriptFiles.length}`);
    }
    const badgeText = metaBadges.length > 0 ? ` (${metaBadges.join(", ")})` : "";
    privateIndexLines.push(`- ${parsed.name} (${priv.id})${descPart}${badgeText}`);

    if (parsed.alwaysLoad) {
      const body = stripFrontmatter(priv.markdown);
      if (body) {
        alwaysLoadBlocks.push(`### Always-Loaded Skill: ${parsed.name} (${priv.id})\n${body}`);
      }
    }
  }

  const matchContext: BuiltinSkillMatchContext = {
    templateId: bot.templateId,
    enabledBuiltinToolGroups: bot.enabledBuiltinToolGroups,
    enabledToolNames: options?.enabledToolNames,
    isPrimaryPersonalBot: bot.isPrimaryPersonalBot,
    scope: bot.scope,
    allowedDelegateBotIds: bot.allowedDelegateBotIds,
    isHostAdmin: options?.isHostAdmin,
  };

  const builtinIndexLines: string[] = [];
  for (const builtin of BUILTIN_SKILLS) {
    const disabled = isBuiltinSkillDisabledForBot(bot, builtin.id);
    const shadowed = privateIdSet.has(builtin.id) || enabledHostIdSet.has(builtin.id);
    const groupMatched = matchBuiltinSkillToolGroup(builtin, matchContext);
    const effectiveEnabled = !disabled && !shadowed && groupMatched;
    summaries.push({
      id: builtin.id,
      name: builtin.name,
      description: builtin.description,
      whenToUse: builtin.whenToUse,
      source: "builtin",
      filePath: builtin.virtualPath,
      enabled: effectiveEnabled,
      builtinVersion: builtin.version,
      builtinToolGroup: builtin.toolGroup,
      builtinDisabled: disabled,
    });
    if (effectiveEnabled) {
      let descPart = "";
      if (builtin.whenToUse) {
        descPart = ` — when: ${builtin.whenToUse}`;
      } else if (builtin.description) {
        descPart = ` — ${builtin.description}`;
      }
      builtinIndexLines.push(
        `- ${builtin.name} (${builtin.id})${descPart} [v${builtin.version}, ${builtin.toolGroup}]`,
      );
    }
  }

  if (
    enabledHostEntries.length === 0 &&
    privateIndexLines.length === 0 &&
    builtinIndexLines.length === 0
  ) {
    return { summaries, promptBlock: null };
  }

  const lines: string[] = ["[Bot Skills]"];
  if (enabledHostEntries.length > 0) {
    lines.push(
      "Enabled host skills (read the referenced SKILL.md file before applying specialized procedures):",
    );
    for (const hs of enabledHostEntries) {
      const descPart = hs.description ? ` — ${hs.description}` : "";
      lines.push(`- ${hs.name} (${hs.id})${descPart} [${hs.filePath}]`);
    }
  }

  if (privateIndexLines.length > 0) {
    if (enabledHostEntries.length > 0) {
      lines.push("");
    }
    lines.push(
      "Private skill packages (call bot_skill_read(skillId, relPath?) to load SKILL.md or references/*.md on demand):",
    );
    lines.push(...privateIndexLines);
  }

  if (builtinIndexLines.length > 0) {
    if (enabledHostEntries.length > 0 || privateIndexLines.length > 0) {
      lines.push("");
    }
    lines.push(
      "Built-in baseline skills (call bot_skill_read(skillId) to load SKILL.md on demand):",
    );
    lines.push(...builtinIndexLines);
  }

  if (alwaysLoadBlocks.length > 0) {
    lines.push("");
    lines.push(...alwaysLoadBlocks);
  }

  let promptText = lines.join("\n");
  if (Buffer.byteLength(promptText, "utf8") > MAX_INJECTED_SKILLS_PROMPT_BYTES) {
    const sliced = Buffer.from(promptText, "utf8")
      .subarray(0, MAX_INJECTED_SKILLS_PROMPT_BYTES)
      .toString("utf8");
    promptText = `${sliced}\n...(truncated)`;
  }

  return { summaries, promptBlock: promptText };
}
