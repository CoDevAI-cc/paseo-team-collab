import fs from "node:fs";
import path from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { extractProviderSnapshotEntries } from "../shared/bot-model-picker.js";
import {
  canMemberViewBot,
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
    "Markdown system persona (SOUL.md) defining role identity, communication tone, values, and behavioral boundaries. Output clean Markdown headings & concise bullet points.",
  bot_agents:
    "Markdown operating manual (AGENTS.md) defining boot routines, collaboration rules, tool usage conventions, and output format. Keep rules concrete, ordered, and unambiguous.",
  bot_profile:
    "Markdown human or team collaboration profile (preferences, timezone, responsibilities, technical stack, communication rules). Keep concise and factual.",
  bot_knowledge:
    "Read-only reference knowledge doc (include optional YAML frontmatter with title and when_to_use, followed by crisp factual architecture/runbook sections).",
  bot_core_memory:
    "Curated core memory (MEMORY.md) injected into every prompt. Merge duplicates, remove stale noise, keep crisp bullet points grouped by topic, and obey the byte limit.",
  bot_memory_note:
    "Detailed Markdown runbook or project knowledge note under memory/*.md. Keep factual, actionable, and cleanly structured.",
  bot_skill:
    "Agent skill document (SKILL.md). Include concise YAML frontmatter (name, description) followed by clear step-by-step trigger rules, checks, and edge cases.",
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
  coreMemoryMarkdown: string;
}): string {
  const { input, bot, soulMarkdown, coreMemoryMarkdown } = params;
  const languageHint =
    input.locale === "zh-CN"
      ? "Write optimizedText and summary in natural Simplified Chinese (keeping code identifiers, file paths, placeholders, and technical terms in English)."
      : "Write optimizedText and summary in the same language as currentText/instruction (default English if both are empty).";

  const contextLines: string[] = [];
  if (bot) {
    contextLines.push(
      `Bot: ${bot.name} (${bot.id}, scope=${bot.scope}, template=${bot.templateId})`,
    );
    if (bot.guardrails.allowedProjectKeys.length > 0) {
      contextLines.push(`Allowed projects: ${bot.guardrails.allowedProjectKeys.join(", ")}`);
    }
    contextLines.push(`Core memory max bytes: ${bot.memoryPolicy.coreMemoryMaxBytes}`);
    if (input.fieldKind !== "bot_soul" && soulMarkdown.trim()) {
      contextLines.push(`Current Bot SOUL summary:\n${soulMarkdown.trim().slice(0, 1200)}`);
    }
    if (input.fieldKind === "bot_core_memory" || input.fieldKind === "bot_schedule_prompt") {
      if (coreMemoryMarkdown.trim()) {
        contextLines.push(`Current MEMORY.md:\n${coreMemoryMarkdown.trim().slice(0, 1500)}`);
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
    "You are an expert engineering & configuration editor inside Team Collab.",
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
    let coreMemoryMarkdown = "";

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
      coreMemoryMarkdown = this.botStore.readCoreMemory(bot.id).content;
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
      coreMemoryMarkdown,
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
