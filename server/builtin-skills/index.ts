import crypto from "node:crypto";
import {
  TEAM_COLLAB_DELEGATION_SKILL_ID,
  TEAM_COLLAB_DELEGATION_SKILL_MARKDOWN,
  TEAM_COLLAB_DELEGATION_SKILL_VERSION,
} from "./team-collab-delegation.js";
import {
  TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_ID,
  TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_MARKDOWN,
  TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_VERSION,
} from "./team-collab-memory-knowledge.js";
import {
  TEAM_COLLAB_SETUP_SKILL_ID,
  TEAM_COLLAB_SETUP_SKILL_MARKDOWN,
  TEAM_COLLAB_SETUP_SKILL_VERSION,
} from "./team-collab-setup.js";
import {
  TEAM_COLLAB_TASKS_SKILL_ID,
  TEAM_COLLAB_TASKS_SKILL_MARKDOWN,
  TEAM_COLLAB_TASKS_SKILL_VERSION,
} from "./team-collab-tasks.js";

export type BuiltinSkillToolGroup = "always" | "delegation" | "setup";

export interface BuiltinSkillDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly whenToUse: string;
  readonly version: string;
  readonly sha256: string;
  readonly toolGroup: BuiltinSkillToolGroup;
  readonly markdown: string;
  readonly virtualPath: string;
}

export interface BuiltinSkillMatchContext {
  readonly templateId?: string | null;
  readonly enabledBuiltinToolGroups?: readonly string[];
  readonly enabledToolNames?: ReadonlySet<string> | readonly string[];
  readonly isPrimaryPersonalBot?: boolean;
  readonly scope?: string | null;
  readonly allowedDelegateBotIds?: readonly string[];
  readonly isHostAdmin?: boolean;
}

export function computeSkillSha256(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n");
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex");
}

function parseBriefFrontmatter(
  markdown: string,
  fallbackId: string,
): {
  name: string;
  description: string;
  whenToUse: string;
} {
  let name = fallbackId;
  let description = "";
  let whenToUse = "";
  const normalized = markdown.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (match && match[1]) {
    for (const line of match[1].split("\n")) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      let val = line.slice(idx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1).trim();
      }
      if (key === "name" && val) name = val;
      else if (key === "description" && val) description = val;
      else if ((key === "when_to_use" || key === "whentouse") && val) whenToUse = val;
    }
  }
  return { name, description, whenToUse };
}

function defineBuiltinSkill(input: {
  id: string;
  version: string;
  toolGroup: BuiltinSkillToolGroup;
  markdown: string;
}): BuiltinSkillDefinition {
  const normalizedMarkdown = input.markdown.replace(/\r\n/g, "\n");
  const meta = parseBriefFrontmatter(normalizedMarkdown, input.id);
  return {
    id: input.id,
    name: meta.name,
    description: meta.description,
    whenToUse: meta.whenToUse,
    version: input.version,
    sha256: computeSkillSha256(normalizedMarkdown),
    toolGroup: input.toolGroup,
    markdown: normalizedMarkdown,
    virtualPath: `builtin://${input.id}/SKILL.md`,
  };
}

export const BUILTIN_SKILLS: readonly BuiltinSkillDefinition[] = [
  defineBuiltinSkill({
    id: TEAM_COLLAB_DELEGATION_SKILL_ID,
    version: TEAM_COLLAB_DELEGATION_SKILL_VERSION,
    toolGroup: "delegation",
    markdown: TEAM_COLLAB_DELEGATION_SKILL_MARKDOWN,
  }),
  defineBuiltinSkill({
    id: TEAM_COLLAB_TASKS_SKILL_ID,
    version: TEAM_COLLAB_TASKS_SKILL_VERSION,
    toolGroup: "always",
    markdown: TEAM_COLLAB_TASKS_SKILL_MARKDOWN,
  }),
  defineBuiltinSkill({
    id: TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_ID,
    version: TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_VERSION,
    toolGroup: "always",
    markdown: TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_MARKDOWN,
  }),
  defineBuiltinSkill({
    id: TEAM_COLLAB_SETUP_SKILL_ID,
    version: TEAM_COLLAB_SETUP_SKILL_VERSION,
    toolGroup: "setup",
    markdown: TEAM_COLLAB_SETUP_SKILL_MARKDOWN,
  }),
];

const BUILTIN_SKILL_BY_ID = new Map<string, BuiltinSkillDefinition>(
  BUILTIN_SKILLS.map((skill) => [skill.id, skill]),
);

export function getBuiltinSkillById(skillId: string): BuiltinSkillDefinition | null {
  return BUILTIN_SKILL_BY_ID.get(skillId.trim()) ?? null;
}

export function isBuiltinSkillDisabledForBot(
  bot: { disabledBuiltinSkillIds?: readonly string[] } | null | undefined,
  skillId: string,
): boolean {
  const list = bot?.disabledBuiltinSkillIds;
  if (!Array.isArray(list) || list.length === 0) {
    return false;
  }
  return list.includes(skillId);
}

/**
 * Pure matching rule for whether a built-in skill's tool group applies to a bot/session.
 *
 * - `always`: mounted for every bot (lightweight baseline guidance).
 * - `delegation`: mounted only when the bot actually has `team_bot_delegate` or
 *   `bot_dispatch_agent` available (or, when `enabledToolNames` is omitted during
 *   UI/brain summaries, when orchestration/delegation capability is enabled).
 * - `setup`: mounted only for ops/admin/setup contexts; remains readable via
 *   `bot_skill_read` and workbench inspection, and can be synced to host skills.
 */
export function matchBuiltinSkillToolGroup(
  skill: BuiltinSkillDefinition,
  context: BuiltinSkillMatchContext,
): boolean {
  if (skill.toolGroup === "always") {
    return true;
  }

  const groups = new Set(context.enabledBuiltinToolGroups ?? []);
  const hasExplicitToolNames = context.enabledToolNames !== undefined;
  let toolSet: ReadonlySet<string> | null = null;
  if (hasExplicitToolNames) {
    toolSet =
      context.enabledToolNames instanceof Set
        ? context.enabledToolNames
        : new Set(context.enabledToolNames);
  }

  if (skill.toolGroup === "delegation") {
    if (toolSet) {
      return toolSet.has("team_bot_delegate") || toolSet.has("bot_dispatch_agent");
    }
    const isPrimaryDefault = context.scope === "personal" && context.isPrimaryPersonalBot === true;
    const hasAllowlistedDelegates = (context.allowedDelegateBotIds?.length ?? 0) > 0;
    return groups.has("orchestration") || isPrimaryDefault || hasAllowlistedDelegates;
  }

  if (skill.toolGroup === "setup") {
    return context.isHostAdmin === true || context.templateId === "ops" || groups.has("ops");
  }

  return false;
}

export function resolveBuiltinSkillReadResult(
  skillId: string,
  bot?: { disabledBuiltinSkillIds?: readonly string[] } | null,
):
  | { status: "found"; skill: BuiltinSkillDefinition }
  | { status: "disabled"; skill: BuiltinSkillDefinition }
  | { status: "not_found" } {
  const skill = getBuiltinSkillById(skillId);
  if (!skill) {
    return { status: "not_found" };
  }
  if (isBuiltinSkillDisabledForBot(bot, skill.id)) {
    return { status: "disabled", skill };
  }
  return { status: "found", skill };
}
