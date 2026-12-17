import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BotDefinition, BotSkillSummary } from "../shared/contracts.js";
import type { BotStore } from "./bot-store.js";

const MAX_DISCOVERED_HOST_SKILLS = 200;
const MAX_INJECTED_SKILLS_PROMPT_BYTES = 16 * 1024;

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
): DiscoveredSkillEntry[] {
  const out: DiscoveredSkillEntry[] = [];
  const seenIds = new Set<string>();

  for (const rawRoot of roots) {
    const resolvedRoot = path.resolve(rawRoot);
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(resolvedRoot);
    } catch {
      continue;
    }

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
        if (!assertSubpathInside(realRoot, realSkillFile)) {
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

export function resolveBotSkills(
  bot: BotDefinition,
  botStore: BotStore,
  hostSkillRoots?: readonly string[],
): { summaries: BotSkillSummary[]; promptBlock: string | null } {
  const enabledHostSet = new Set(bot.enabledHostSkillIds);
  const hostSkills = discoverHostSkills(hostSkillRoots);
  const privateSkills = botStore.listPrivateSkills(bot.id);

  const summaries: BotSkillSummary[] = [];
  const enabledHostEntries: DiscoveredSkillEntry[] = [];

  for (const hostSkill of hostSkills) {
    const enabled = enabledHostSet.has(hostSkill.id);
    summaries.push({
      id: hostSkill.id,
      name: hostSkill.name,
      description: hostSkill.description,
      source: "host",
      filePath: hostSkill.filePath,
      enabled,
    });
    if (enabled) {
      enabledHostEntries.push(hostSkill);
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

  if (enabledHostEntries.length === 0 && privateIndexLines.length === 0) {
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
