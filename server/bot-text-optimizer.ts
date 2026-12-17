import fs from "node:fs";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { extractProviderSnapshotEntries } from "../shared/bot-model-picker.js";
import {
  canMemberViewBot,
  getDefaultAgentsMarkdown,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
  type BotDefinition,
  type TeamCollabTextOptimizeInput,
  type TeamCollabTextOptimizeOutput,
  type TeamMemberProfile,
  type TextOptimizeFieldKind,
} from "../shared/contracts.js";
import type { BotStore } from "./bot-store.js";

type PaseoApi = PluginHookContext["paseo"];

export interface BotTextOptimizerOptions {
  botStore: BotStore;
  getRosterMembers?: () => readonly TeamMemberProfile[];
  timeoutMs?: number;
  maxConcurrent?: number;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_CONCURRENT = 2;

interface EphemeralOptimizerHandle {
  id?: string;
  workspaceId?: string;
  waitForFinish?: (timeoutMs?: number) => Promise<{
    status?: string;
    lastMessage?: string | null;
    error?: string | null;
  }>;
  archive?: () => Promise<unknown>;
}

const FIELD_GUIDANCE: Record<TextOptimizeFieldKind, string> = {
  bot_soul:
    "Markdown system persona (SOUL.md) defining role identity, communication tone, values, judgment stance, and behavioral boundaries ONLY. Exclude boot routines, step-by-step tool checklists, and repeatable SOPs (those belong in AGENTS.md or SKILL.md) as well as transient session facts/logs (MEMORY.md). Output clean Markdown headings & concise bullet points.",
  bot_agents:
    "Markdown operating manual (AGENTS.md) defining boot routines, collaboration/delegation protocols, tool usage conventions, verification gates, and output format ONLY. Exclude persona/tone essays (SOUL.md), human profile facts (Profile / USER.md), static reference runbooks (knowledge/), and task-specific multi-step SOPs (SKILL.md). Keep rules concrete, ordered, and unambiguous.",
  bot_profile:
    "Markdown human or team collaboration profile (timezone, language, responsibilities, technical stack, communication rules). When Form Context specifies profileTarget='bot_user_override', write ONLY bot-specific overrides for USER.md and do NOT duplicate facts already in the inherited shared profile; otherwise keep it reusable across all bots of that member/team.",
  bot_knowledge:
    "Static, read-only reference knowledge doc under knowledge/*.md (include optional YAML frontmatter with title and when_to_use, followed by crisp factual architecture/runbook sections). Exclude volatile session logs (memory/) and persona or operating rules (SOUL.md / AGENTS.md).",
  bot_core_memory:
    "Curated high-signal core memory (MEMORY.md) injected into every turn. Merge duplicates, remove stale noise, keep crisp bullet points grouped by topic, obey coreMemoryMaxBytes, and do NOT duplicate static rules already defined in SOUL.md or AGENTS.md.",
  bot_memory_note:
    "Detailed project or session Markdown runbook/note under memory/*.md. Keep factual, dated, actionable, and cleanly searchable.",
  bot_skill:
    "Reusable procedural skill document (SKILL.md). Include concise YAML frontmatter (name, description) followed by clear trigger rules, ordered steps, verification checks, and edge cases; avoid duplicating global AGENTS.md policy unless skill-specific.",
  bot_schedule_prompt:
    "Recurring scheduled task prompt for a Team Collab Bot. Specify exact read/inspect tools, conditions, failure handling, notification rule, and expected concise output format.",
  bot_event_prompt:
    "Event-triggered automation prompt template. You MUST preserve supported template placeholders ({workspace}, {agent}, {member}, {summary}, {project}) where appropriate.",
  handoff_note:
    "Engineering workspace handoff summary note for teammates or another AI agent. Emphasize current state, what was verified, blockers/decisions needed, and next concrete step.",
  handoff_annotation:
    "Concise code/workspace handoff annotation (question, todo, or note). Keep direct, factual, and easy for a teammate to act on.",
  generic_text:
    "Technical workspace or bot configuration text. Improve clarity, precision, and structure without inventing fake facts.",
};

function unwrapCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return fenceMatch?.[1] ? fenceMatch[1].trim() : trimmed;
}

function parseOptimizerOutput(
  rawMessage: string,
  locale?: string,
): {
  optimizedText: string;
  summary: string;
} | null {
  const defaultSummary =
    locale === "zh-CN" ? "已通过 Agent 优化内容" : "Optimized content via Agent";
  const trimmed = rawMessage.trim();
  if (!trimmed) return null;

  const candidates = [trimmed];
  const unfenced = unwrapCodeFence(trimmed);
  if (unfenced !== trimmed) {
    candidates.unshift(unfenced);
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      let optimized = "";
      if (typeof parsed.optimizedText === "string") {
        optimized = parsed.optimizedText.trim();
      } else if (typeof parsed.text === "string") {
        optimized = parsed.text.trim();
      }
      if (optimized) {
        const summary =
          typeof parsed.summary === "string" && parsed.summary.trim()
            ? parsed.summary.trim()
            : defaultSummary;
        return { optimizedText: optimized, summary };
      }
    } catch {
      // Try next candidate
    }
  }

  // Graceful fallback when model outputs direct text without JSON wrapper
  const cleaned = unfenced.trim();
  if (!cleaned) return null;
  return {
    optimizedText: cleaned,
    summary: defaultSummary,
  };
}

function buildOptimizationPrompt(params: {
  input: TeamCollabTextOptimizeInput;
  bot: BotDefinition | null;
  soulMarkdown: string;
  agentsMarkdown: string;
  sharedProfileMarkdown: string;
  userOverrideMarkdown: string;
  coreMemoryMarkdown: string;
  knowledgeIndexText: string;
  skillsIndexText: string;
}): string {
  const {
    input,
    bot,
    soulMarkdown,
    agentsMarkdown,
    sharedProfileMarkdown,
    userOverrideMarkdown,
    coreMemoryMarkdown,
    knowledgeIndexText,
    skillsIndexText,
  } = params;
  const languageHint =
    input.locale === "zh-CN"
      ? "Write optimizedText and summary in natural Simplified Chinese (keeping code identifiers, file paths, placeholders, and technical terms in English)."
      : "Write optimizedText and summary in the same language as currentText/instruction (default English if both are empty).";

  const pushSlice = (lines: string[], header: string, text: string, maxChars: number) => {
    const trimmed = text.trim();
    if (trimmed) {
      lines.push(`${header}:\n${trimmed.slice(0, maxChars)}`);
    }
  };

  const contextLines: string[] = [];
  if (bot) {
    contextLines.push(
      `Bot: ${bot.name} (${bot.id}, scope=${bot.scope}, template=${bot.templateId})`,
    );
    if (bot.guardrails.allowedProjectKeys.length > 0) {
      contextLines.push(`Allowed projects: ${bot.guardrails.allowedProjectKeys.join(", ")}`);
    }
    contextLines.push(`Core memory max bytes: ${bot.memoryPolicy.coreMemoryMaxBytes}`);

    const profileTarget = input.contextHints?.profileTarget?.trim();
    switch (input.fieldKind) {
      case "bot_soul": {
        pushSlice(
          contextLines,
          "Current AGENTS.md (operating manual — do NOT duplicate operational procedures in SOUL.md)",
          agentsMarkdown,
          1200,
        );
        break;
      }
      case "bot_agents": {
        pushSlice(
          contextLines,
          "Current SOUL.md (persona — do NOT duplicate tone/values in AGENTS.md)",
          soulMarkdown,
          1000,
        );
        pushSlice(contextLines, "Current MEMORY.md", coreMemoryMarkdown, 800);
        const combinedProfile = [sharedProfileMarkdown.trim(), userOverrideMarkdown.trim()]
          .filter((part) => part.length > 0)
          .join("\n\n");
        pushSlice(contextLines, "Current Profile / USER.md summary", combinedProfile, 600);
        pushSlice(
          contextLines,
          "Existing Knowledge Index (do NOT duplicate static reference docs)",
          knowledgeIndexText,
          600,
        );
        pushSlice(
          contextLines,
          "Existing Skills Index (do NOT duplicate procedural SOPs)",
          skillsIndexText,
          400,
        );
        break;
      }
      case "bot_profile": {
        if (profileTarget === "bot_user_override") {
          pushSlice(
            contextLines,
            "Inherited Shared Profile (do NOT duplicate these facts in USER.md; keep only bot-specific overrides)",
            sharedProfileMarkdown,
            1000,
          );
          pushSlice(contextLines, "Current SOUL.md", soulMarkdown, 600);
        } else {
          pushSlice(contextLines, "Current SOUL.md", soulMarkdown, 600);
          pushSlice(contextLines, "Current AGENTS.md", agentsMarkdown, 600);
        }
        break;
      }
      case "bot_skill":
      case "bot_knowledge":
      case "bot_schedule_prompt":
      case "bot_event_prompt": {
        pushSlice(contextLines, "Current SOUL.md", soulMarkdown, 800);
        pushSlice(contextLines, "Current AGENTS.md", agentsMarkdown, 1000);
        pushSlice(contextLines, "Existing Knowledge Index", knowledgeIndexText, 600);
        pushSlice(contextLines, "Existing Skills Index", skillsIndexText, 400);
        if (input.fieldKind === "bot_schedule_prompt") {
          pushSlice(contextLines, "Current MEMORY.md", coreMemoryMarkdown, 1200);
        }
        break;
      }
      case "bot_core_memory":
      case "bot_memory_note": {
        pushSlice(contextLines, "Current SOUL.md", soulMarkdown, 600);
        pushSlice(contextLines, "Current AGENTS.md", agentsMarkdown, 800);
        if (input.fieldKind === "bot_core_memory") {
          pushSlice(contextLines, "Current MEMORY.md", coreMemoryMarkdown, 1500);
        }
        break;
      }
      default: {
        pushSlice(contextLines, "Current Bot SOUL summary", soulMarkdown, 1200);
        break;
      }
    }
  }

  if (input.contextHints) {
    const hintPairs = Object.entries(input.contextHints)
      .filter(([k, v]) => k.trim().length > 0 && v.trim().length > 0)
      .map(([k, v]) => `- ${k}: ${v.trim()}`);
    if (hintPairs.length > 0) {
      contextLines.push(`Form Context:\n${hintPairs.join("\n")}`);
    }
  }

  const modeDirective = input.currentText.trim()
    ? "Task: Refine, restructure, and improve the existing Draft below according to User Instruction (if provided), preserving all factual details, credentials placeholders, and intent."
    : "Task: Draft a practical, ready-to-use initial version based on Field Purpose, Context, and User Instruction.";

  return [
    "You are an expert engineering & configuration editor inside Team Collab & Bots.",
    `Field Kind: ${input.fieldKind}`,
    `Field Purpose: ${FIELD_GUIDANCE[input.fieldKind]}`,
    modeDirective,
    languageHint,
    contextLines.length > 0 ? contextLines.join("\n\n") : "",
    input.instruction?.trim() ? `User Instruction:\n${input.instruction.trim()}` : "",
    `Current Draft:\n${input.currentText.trim() ? input.currentText : "(empty)"}`,
    [
      "Output Requirements:",
      '- Return ONLY a valid JSON object with exact keys: {"optimizedText": string, "summary": string}.',
      '- "summary" should briefly state what was improved in 1 short sentence.',
      "- Do NOT invoke external tools, run shell commands, or emit markdown prose outside the JSON object.",
    ].join("\n"),
  ]
    .filter((section) => section.length > 0)
    .join("\n\n");
}

export class BotTextOptimizer {
  private readonly botStore: BotStore;
  private readonly getRosterMembers?: () => readonly TeamMemberProfile[];
  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private inFlight = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(options: BotTextOptimizerOptions) {
    this.botStore = options.botStore;
    this.getRosterMembers = options.getRosterMembers;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  }

  private ensureOptimizerDir(): string {
    const dir = path.join(this.botStore.botsRootDir, "_optimizer");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private async withConcurrencyLimit<T>(task: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
      });
    }
    this.inFlight += 1;
    try {
      return await task();
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
      const next = this.waitQueue.shift();
      if (next) {
        next();
      }
    }
  }

  private async resolveProviderSpec(
    bot: BotDefinition | null,
    paseo: PaseoApi | null | undefined,
  ): Promise<string> {
    if (bot?.provider?.trim()) {
      if (bot.model?.trim() && !bot.provider.includes("/")) {
        return `${bot.provider.trim()}/${bot.model.trim()}`;
      }
      return bot.provider.trim();
    }
    if (paseo?.providers?.snapshot) {
      try {
        const snap = await paseo.providers.snapshot();
        const entries = extractProviderSnapshotEntries(
          snap as Parameters<typeof extractProviderSnapshotEntries>[0],
        );
        const available =
          entries.find((e) => e.provider && e.enabled !== false && e.status !== "unavailable") ??
          entries.find((e) => Boolean(e.provider));
        if (available?.provider) {
          const firstModel = available.models?.find((m) => m?.id)?.id;
          return firstModel && !available.provider.includes("/")
            ? `${available.provider}/${firstModel}`
            : available.provider;
        }
      } catch {
        // Fall through to default
      }
    }
    return "claude";
  }

  async optimize(
    input: TeamCollabTextOptimizeInput,
    paseo: PaseoApi | null | undefined,
  ): Promise<TeamCollabTextOptimizeOutput> {
    let bot: BotDefinition | null = null;
    let soulMarkdown = "";
    let agentsMarkdown = "";
    let sharedProfileMarkdown = "";
    let userOverrideMarkdown = "";
    let coreMemoryMarkdown = "";
    let knowledgeIndexText = "";
    let skillsIndexText = "";

    if (input.botId) {
      bot = this.botStore.getBot(input.botId);
      if (!bot) {
        return {
          ok: false,
          optimizedText: input.currentText,
          summary: "",
          providerUsed: null,
          error: `Bot '${input.botId}' not found`,
        };
      }
      const actor = input.actorMemberId ?? null;
      const actorNeedle = actor?.trim().toLowerCase() ?? "";
      const memberTeams =
        actorNeedle && this.getRosterMembers
          ? (this.getRosterMembers().find((m) => m.id.trim().toLowerCase() === actorNeedle)
              ?.teams ?? [])
          : [];
      if (!canMemberViewBot(bot, actor, memberTeams)) {
        throw new Error(`Permission denied: member cannot access bot '${bot.id}'`);
      }
      soulMarkdown = this.botStore.readSoul(bot.id);
      const agentsFile = this.botStore.readAgents(bot.id);
      agentsMarkdown = agentsFile.exists
        ? agentsFile.content
        : getDefaultAgentsMarkdown(bot.templateId, input.locale);
      try {
        sharedProfileMarkdown =
          bot.scope === "team"
            ? this.botStore.readTeamProfile(bot.teamSlug?.trim() || "default").markdown
            : this.botStore.readMemberProfile(bot.ownerMemberId).markdown;
      } catch {
        sharedProfileMarkdown = "";
      }
      userOverrideMarkdown = this.botStore.readUserOverride(bot.id);
      coreMemoryMarkdown = this.botStore.readCoreMemory(bot.id).content;

      try {
        const kMode = bot.knowledgePolicy?.mode ?? "local";
        const kLines: string[] = [];
        if (kMode !== "hub") {
          const sharedDocs =
            bot.knowledgePolicy?.includeHostShared === false
              ? []
              : this.botStore.listSharedKnowledge();
          const botDocs = this.botStore.listBotKnowledge(bot.id);
          for (const doc of [...sharedDocs, ...botDocs].slice(0, 12)) {
            const detail = doc.whenToUse || doc.title;
            kLines.push(`- [${doc.scope}] ${doc.relPath}${detail ? ` — ${detail}` : ""}`);
          }
        }
        knowledgeIndexText = kLines.join("\n");
      } catch {
        knowledgeIndexText = "";
      }

      try {
        const sLines: string[] = [];
        const privSkills = this.botStore.listPrivateSkills(bot.id);
        for (const sk of privSkills.slice(0, 10)) {
          sLines.push(`- [private] ${sk.id}`);
        }
        for (const hostSkillId of bot.enabledHostSkillIds.slice(0, 10)) {
          sLines.push(`- [host] ${hostSkillId}`);
        }
        skillsIndexText = sLines.join("\n");
      } catch {
        skillsIndexText = "";
      }
    }

    if (!paseo?.agents?.create) {
      return {
        ok: false,
        optimizedText: input.currentText,
        summary: "",
        providerUsed: null,
        error: "Paseo agents.create is unavailable on this host",
      };
    }

    const providerSpec = await this.resolveProviderSpec(bot, paseo);
    const prompt = buildOptimizationPrompt({
      input,
      bot,
      soulMarkdown,
      agentsMarkdown,
      sharedProfileMarkdown,
      userOverrideMarkdown,
      coreMemoryMarkdown,
      knowledgeIndexText,
      skillsIndexText,
    });
    const optimizerDir = this.ensureOptimizerDir();

    return this.withConcurrencyLimit(async () => {
      let handle: EphemeralOptimizerHandle | null = null;

      try {
        handle = (await paseo.agents.create({
          cwd: optimizerDir,
          title: "Team Collab Text Optimizer",
          background: true,
          autoArchive: true,
          prompt,
          config: { provider: providerSpec },
          labels: {
            [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
          },
          metadata: {
            [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
          },
        } as unknown as Parameters<
          NonNullable<PaseoApi["agents"]>["create"]
        >[0])) as unknown as EphemeralOptimizerHandle;

        if (!handle || typeof handle.waitForFinish !== "function") {
          return {
            ok: false,
            optimizedText: input.currentText,
            summary: "",
            providerUsed: providerSpec,
            error: "Optimizer agent handle lacks waitForFinish()",
          };
        }

        const result = await handle.waitForFinish(this.timeoutMs);
        if (result.status && result.status !== "idle") {
          return {
            ok: false,
            optimizedText: input.currentText,
            summary: "",
            providerUsed: providerSpec,
            error: result.error ?? `Optimizer agent finished with status '${result.status}'`,
          };
        }

        const parsed = parseOptimizerOutput(result.lastMessage ?? "", input.locale);
        if (!parsed) {
          return {
            ok: false,
            optimizedText: input.currentText,
            summary: "",
            providerUsed: providerSpec,
            error: result.error ?? "Optimizer returned empty output",
          };
        }

        return {
          ok: true,
          optimizedText: parsed.optimizedText,
          summary: parsed.summary,
          providerUsed: providerSpec,
          error: null,
        };
      } catch (err) {
        return {
          ok: false,
          optimizedText: input.currentText,
          summary: "",
          providerUsed: providerSpec,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (handle?.archive) {
          await handle.archive().catch(() => {});
        }
        if (handle?.workspaceId) {
          if (paseo.workspaces?.ref) {
            await paseo.workspaces
              .ref(handle.workspaceId)
              .setMetadata({
                [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_OPTIMIZER_VALUE,
              })
              .catch(() => {});
          }
          const workspacesApi = paseo.workspaces as
            | (NonNullable<PaseoApi["workspaces"]> & {
                archive?: (workspaceId: string) => Promise<unknown>;
              })
            | undefined;
          if (typeof workspacesApi?.archive === "function") {
            await workspacesApi.archive(handle.workspaceId).catch(() => {});
          } else if (typeof workspacesApi?.ref === "function") {
            const wsRef = workspacesApi.ref(handle.workspaceId) as
              | { archive?: () => Promise<unknown> }
              | undefined;
            await wsRef?.archive?.().catch(() => {});
          }
        }
      }
    });
  }
}
