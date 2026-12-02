import { z } from "zod";
import { sanitizeTextPreview, truncateCodePoints } from "./turn-classifier.js";

export const TEAM_COLLAB_NAMING_META_KEY = "team-collab.naming" as const;
export const TEAM_COLLAB_INTERNAL_META_KEY = "team-collab.internal" as const;
export const TEAM_COLLAB_INTERNAL_NAMING_VALUE = "naming" as const;

export const MAX_EXPLICIT_AGENT_TITLE_CHARS = 200 as const;
export const WORKSPACE_TITLE_SOFT_WIDTH = 56 as const;
export const WORKSPACE_TITLE_HARD_CHARS = 120 as const;
export const MAX_NAMING_TEMPLATE_CHARS = 240 as const;
export const MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS = 500 as const;

export const NAMING_LANGUAGES = ["zh-CN", "en", "auto"] as const;
export const NamingLanguageSchema = z.enum(NAMING_LANGUAGES);
export type NamingLanguage = z.infer<typeof NamingLanguageSchema>;

export const NAMING_TARGET_LANGUAGES = ["inherit", "zh-CN", "en", "auto"] as const;
export const NamingTargetLanguageSchema = z.enum(NAMING_TARGET_LANGUAGES);
export type NamingTargetLanguage = z.infer<typeof NamingTargetLanguageSchema>;

export const NAMING_TARGET_KINDS = ["workspace", "agent"] as const;
export const NamingTargetKindSchema = z.enum(NAMING_TARGET_KINDS);
export type NamingTargetKind = z.infer<typeof NamingTargetKindSchema>;

export const NAMING_PRESET_IDS = [
  "action_only",
  "owner_module",
  "owner_action",
  "team_module_action",
  "issue_action",
  "role_action",
] as const;
export const NamingPresetIdSchema = z.enum(NAMING_PRESET_IDS);
export type NamingPresetId = z.infer<typeof NamingPresetIdSchema>;

export const NamingPresetOrCustomSchema = z.union([NamingPresetIdSchema, z.literal("custom")]);
export type NamingPresetOrCustom = z.infer<typeof NamingPresetOrCustomSchema>;

export const DETERMINISTIC_NAMING_VARS = [
  "owner",
  "ownerId",
  "team",
  "project",
  "branch",
  "issue",
  "role",
  "date",
] as const;
export type DeterministicNamingVar = (typeof DETERMINISTIC_NAMING_VARS)[number];

export const SEMANTIC_NAMING_SLOTS = ["action", "module", "summary", "type"] as const;
export type SemanticNamingSlot = (typeof SEMANTIC_NAMING_SLOTS)[number];

export type NamingVariableKey = DeterministicNamingVar | SemanticNamingSlot;

export interface NamingPresetDefinition {
  readonly id: NamingPresetId;
  readonly template: string;
  readonly recommendedFor: readonly NamingTargetKind[];
}

export const NAMING_PRESETS: Readonly<Record<NamingPresetId, NamingPresetDefinition>> =
  Object.freeze({
    action_only: {
      id: "action_only",
      template: "{action}",
      recommendedFor: ["workspace", "agent"],
    },
    owner_module: {
      id: "owner_module",
      template: "[{owner}] {module}",
      recommendedFor: ["workspace"],
    },
    owner_action: {
      id: "owner_action",
      template: "[{owner}] {action}",
      recommendedFor: ["workspace", "agent"],
    },
    team_module_action: {
      id: "team_module_action",
      template: "[{team}] {module} · {action}",
      recommendedFor: ["workspace"],
    },
    issue_action: {
      id: "issue_action",
      template: "{issue} {action}",
      recommendedFor: ["workspace"],
    },
    role_action: {
      id: "role_action",
      template: "[{role}] {action}",
      recommendedFor: ["agent"],
    },
  });

export const NamingModelOverrideSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1).nullable().catch(null).default(null),
  thinkingOptionId: z.string().trim().min(1).nullable().catch(null).default(null),
});
export type NamingModelOverride = z.infer<typeof NamingModelOverrideSchema>;

export const NamingWorkspaceRuleSchema = z.object({
  enabled: z.boolean().catch(true).default(true),
  language: NamingTargetLanguageSchema.catch("inherit").default("inherit"),
  presetId: NamingPresetOrCustomSchema.catch("owner_action").default("owner_action"),
  template: z
    .string()
    .max(MAX_NAMING_TEMPLATE_CHARS)
    .catch("[{owner}] {action}")
    .default("[{owner}] {action}"),
  extraInstructions: z.string().max(MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS).catch("").default(""),
});
export type NamingWorkspaceRule = z.infer<typeof NamingWorkspaceRuleSchema>;

export const NamingAgentRuleSchema = z.object({
  enabled: z.boolean().catch(true).default(true),
  inheritWorkspaceRule: z.boolean().catch(false).default(false),
  language: NamingTargetLanguageSchema.catch("inherit").default("inherit"),
  presetId: NamingPresetOrCustomSchema.catch("role_action").default("role_action"),
  template: z
    .string()
    .max(MAX_NAMING_TEMPLATE_CHARS)
    .catch("[{role}] {action}")
    .default("[{role}] {action}"),
  extraInstructions: z.string().max(MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS).catch("").default(""),
  includeSubagents: z.boolean().catch(false).default(false),
});
export type NamingAgentRule = z.infer<typeof NamingAgentRuleSchema>;

export function cloneDefaultWorkspaceNamingRule(): NamingWorkspaceRule {
  return {
    enabled: true,
    language: "inherit",
    presetId: "owner_action",
    template: "[{owner}] {action}",
    extraInstructions: "",
  };
}

export function cloneDefaultAgentNamingRule(): NamingAgentRule {
  return {
    enabled: true,
    inheritWorkspaceRule: false,
    language: "inherit",
    presetId: "role_action",
    template: "[{role}] {action}",
    extraInstructions: "",
    includeSubagents: false,
  };
}

export const NamingProjectWorkspaceOverrideSchema = z.object({
  enabled: z.boolean().nullable().catch(null).default(null),
  language: NamingTargetLanguageSchema.catch("inherit").default("inherit"),
  presetId: NamingPresetOrCustomSchema.nullable().catch(null).default(null),
  template: z.string().max(MAX_NAMING_TEMPLATE_CHARS).nullable().catch(null).default(null),
  extraInstructions: z
    .string()
    .max(MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS)
    .nullable()
    .catch(null)
    .default(null),
});
export type NamingProjectWorkspaceOverride = z.infer<typeof NamingProjectWorkspaceOverrideSchema>;

export const NamingProjectAgentOverrideSchema = z.object({
  enabled: z.boolean().nullable().catch(null).default(null),
  inheritWorkspaceRule: z.boolean().nullable().catch(null).default(null),
  language: NamingTargetLanguageSchema.catch("inherit").default("inherit"),
  presetId: NamingPresetOrCustomSchema.nullable().catch(null).default(null),
  template: z.string().max(MAX_NAMING_TEMPLATE_CHARS).nullable().catch(null).default(null),
  extraInstructions: z
    .string()
    .max(MAX_NAMING_EXTRA_INSTRUCTIONS_CHARS)
    .nullable()
    .catch(null)
    .default(null),
  includeSubagents: z.boolean().nullable().catch(null).default(null),
});
export type NamingProjectAgentOverride = z.infer<typeof NamingProjectAgentOverrideSchema>;

function defaultProjectWorkspaceOverride(): NamingProjectWorkspaceOverride {
  return {
    enabled: null,
    language: "inherit",
    presetId: null,
    template: null,
    extraInstructions: null,
  };
}

function defaultProjectAgentOverride(): NamingProjectAgentOverride {
  return {
    enabled: null,
    inheritWorkspaceRule: null,
    language: "inherit",
    presetId: null,
    template: null,
    extraInstructions: null,
    includeSubagents: null,
  };
}

export const NamingProjectOverrideSchema = z.object({
  id: z.string().trim().min(1),
  projectId: z.string().trim().min(1).nullable().catch(null).default(null),
  projectName: z.string().trim().min(1).nullable().catch(null).default(null),
  rootPath: z.string().trim().min(1).nullable().catch(null).default(null),
  enabled: z.boolean().nullable().catch(null).default(null),
  language: NamingTargetLanguageSchema.catch("inherit").default("inherit"),
  modelOverride: NamingModelOverrideSchema.nullable().catch(null).default(null),
  workspace: NamingProjectWorkspaceOverrideSchema.catch(() =>
    defaultProjectWorkspaceOverride(),
  ).default(() => defaultProjectWorkspaceOverride()),
  agent: NamingProjectAgentOverrideSchema.catch(() => defaultProjectAgentOverride()).default(() =>
    defaultProjectAgentOverride(),
  ),
});
export type NamingProjectOverride = z.infer<typeof NamingProjectOverrideSchema>;

export const HostNamingSettingsSchema = z.object({
  enabled: z.boolean().catch(false).default(false),
  language: NamingLanguageSchema.catch("zh-CN").default("zh-CN"),
  modelOverride: NamingModelOverrideSchema.nullable().catch(null).default(null),
  workspace: NamingWorkspaceRuleSchema.catch(() => cloneDefaultWorkspaceNamingRule()).default(() =>
    cloneDefaultWorkspaceNamingRule(),
  ),
  agent: NamingAgentRuleSchema.catch(() => cloneDefaultAgentNamingRule()).default(() =>
    cloneDefaultAgentNamingRule(),
  ),
  projectOverrides: z
    .array(NamingProjectOverrideSchema)
    .catch(() => [])
    .default(() => []),
});
export type HostNamingSettings = z.infer<typeof HostNamingSettingsSchema>;

export function cloneDefaultHostNamingSettings(): HostNamingSettings {
  return {
    enabled: false,
    language: "zh-CN",
    modelOverride: null,
    workspace: cloneDefaultWorkspaceNamingRule(),
    agent: cloneDefaultAgentNamingRule(),
    projectOverrides: [],
  };
}

export const DEFAULT_HOST_NAMING_SETTINGS: Readonly<HostNamingSettings> = Object.freeze({
  enabled: false,
  language: "zh-CN",
  modelOverride: null,
  workspace: Object.freeze(cloneDefaultWorkspaceNamingRule()),
  agent: Object.freeze(cloneDefaultAgentNamingRule()),
  projectOverrides: Object.freeze([]) as unknown as NamingProjectOverride[],
});

export const NamingDeliveryChannelSchema = z.enum(["native_sdk", "cli", "metadata_only"]);
export type NamingDeliveryChannel = z.infer<typeof NamingDeliveryChannelSchema>;

export const NamingEntityStatusSchema = z.enum(["named", "degraded", "manual_locked"]);
export type NamingEntityStatus = z.infer<typeof NamingEntityStatusSchema>;

export const NamingLockedReasonSchema = z.enum([
  "explicit_create",
  "manual_rename",
  "external_rename",
]);
export type NamingLockedReason = z.infer<typeof NamingLockedReasonSchema>;

export const NamingSourceKindSchema = z.enum(["llm", "deterministic", "fallback"]);
export type NamingSourceKind = z.infer<typeof NamingSourceKindSchema>;

export const SemanticNamingSlotsValueSchema = z.object({
  action: z.string().nullable().optional(),
  module: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  type: z.string().nullable().optional(),
});
export type SemanticNamingSlotsValue = z.infer<typeof SemanticNamingSlotsValueSchema>;

export const EntityNamingMetadataSchema = z.object({
  status: NamingEntityStatusSchema,
  locked: z.boolean().default(false),
  lockedReason: NamingLockedReasonSchema.nullable().optional(),
  appliedTitle: z.string().nullable().default(null),
  ruleDigest: z.string().nullable().optional(),
  slots: SemanticNamingSlotsValueSchema.optional(),
  sourceKind: NamingSourceKindSchema.optional(),
  delivery: NamingDeliveryChannelSchema.optional(),
  displayTitle: z.string().nullable().optional(),
  degradedReason: z.string().nullable().optional(),
  namedAt: z.string().min(1),
});
export type EntityNamingMetadata = z.infer<typeof EntityNamingMetadataSchema>;

export function parseEntityNamingMetadata(raw: unknown): EntityNamingMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate =
    TEAM_COLLAB_NAMING_META_KEY in raw
      ? (raw as Record<string, unknown>)[TEAM_COLLAB_NAMING_META_KEY]
      : raw;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const parsed = EntityNamingMetadataSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export interface NamingVariableExtraction {
  readonly allKeys: readonly string[];
  readonly deterministicKeys: readonly DeterministicNamingVar[];
  readonly semanticSlots: readonly SemanticNamingSlot[];
  readonly unknownKeys: readonly string[];
  readonly requiresLlm: boolean;
}

const DETERMINISTIC_VAR_SET: ReadonlySet<string> = new Set(DETERMINISTIC_NAMING_VARS);
const SEMANTIC_SLOT_SET: ReadonlySet<string> = new Set(SEMANTIC_NAMING_SLOTS);
const TEMPLATE_VAR_RE = /\{([a-zA-Z0-9_]+)\}/g;

export function extractTemplateVariables(template: string): NamingVariableExtraction {
  const seen = new Set<string>();
  const allKeys: string[] = [];
  const deterministicKeys: DeterministicNamingVar[] = [];
  const semanticSlots: SemanticNamingSlot[] = [];
  const unknownKeys: string[] = [];

  for (const match of template.matchAll(TEMPLATE_VAR_RE)) {
    const key = match[1];
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    allKeys.push(key);
    if (DETERMINISTIC_VAR_SET.has(key)) {
      deterministicKeys.push(key as DeterministicNamingVar);
    } else if (SEMANTIC_SLOT_SET.has(key)) {
      semanticSlots.push(key as SemanticNamingSlot);
    } else {
      unknownKeys.push(key);
    }
  }

  return {
    allKeys,
    deterministicKeys,
    semanticSlots,
    unknownKeys,
    requiresLlm: semanticSlots.length > 0,
  };
}

export function templateUsesOwnershipVars(template: string): boolean {
  const vars = extractTemplateVariables(template);
  return vars.deterministicKeys.some(
    (key) => key === "owner" || key === "ownerId" || key === "team",
  );
}

export interface EffectiveNamingRule {
  readonly target: NamingTargetKind;
  readonly enabled: boolean;
  readonly language: NamingLanguage;
  readonly presetId: NamingPresetOrCustom;
  readonly template: string;
  readonly extraInstructions: string;
  readonly includeSubagents: boolean;
  readonly modelOverride: NamingModelOverride | null;
  readonly matchedOverrideId: string | null;
  readonly inheritedFromWorkspace: boolean;
}

export interface ProjectLookupContext {
  readonly projectId?: string | null;
  readonly projectName?: string | null;
  readonly rootPath?: string | null;
}

function normalizePathKey(raw: string | null | undefined): string {
  if (typeof raw !== "string") {
    return "";
  }
  return raw.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export function findMatchingProjectOverride(
  settings: HostNamingSettings,
  project: ProjectLookupContext | null | undefined,
): NamingProjectOverride | null {
  if (
    !project ||
    !Array.isArray(settings.projectOverrides) ||
    settings.projectOverrides.length === 0
  ) {
    return null;
  }
  const targetId = project.projectId?.trim().toLowerCase() ?? "";
  const targetRoot = normalizePathKey(project.rootPath);
  const targetName = project.projectName?.trim().toLowerCase() ?? "";

  if (targetId) {
    const byId = settings.projectOverrides.find(
      (item) => item.projectId?.trim().toLowerCase() === targetId,
    );
    if (byId) return byId;
  }
  if (targetRoot) {
    const byRoot = settings.projectOverrides.find(
      (item) => normalizePathKey(item.rootPath) === targetRoot,
    );
    if (byRoot) return byRoot;
  }
  if (targetName) {
    const byName = settings.projectOverrides.find(
      (item) => item.projectName?.trim().toLowerCase() === targetName,
    );
    if (byName) return byName;
  }
  return null;
}

export function resolveEffectiveNamingRule(
  settings: HostNamingSettings,
  target: NamingTargetKind,
  project?: ProjectLookupContext | null,
  options?: { ignoreHostEnabled?: boolean; ignoreTargetEnabled?: boolean },
): EffectiveNamingRule {
  const override = findMatchingProjectOverride(settings, project);

  const rootEnabled = override?.enabled ?? settings.enabled;
  const hostLang =
    override && override.language !== "inherit" ? override.language : settings.language;
  const modelOverride = override?.modelOverride ?? settings.modelOverride ?? null;

  const wsRule: NamingWorkspaceRule = {
    enabled: override?.workspace.enabled ?? settings.workspace.enabled,
    language:
      override?.workspace.language && override.workspace.language !== "inherit"
        ? override.workspace.language
        : settings.workspace.language,
    presetId: override?.workspace.presetId ?? settings.workspace.presetId,
    template: override?.workspace.template ?? settings.workspace.template,
    extraInstructions:
      override?.workspace.extraInstructions ?? settings.workspace.extraInstructions,
  };

  if (target === "workspace") {
    const effectiveLang = wsRule.language === "inherit" ? hostLang : wsRule.language;
    const enabled =
      (options?.ignoreHostEnabled ? true : rootEnabled) &&
      (options?.ignoreTargetEnabled ? true : wsRule.enabled);
    return {
      target: "workspace",
      enabled,
      language: effectiveLang,
      presetId: wsRule.presetId,
      template: wsRule.template.trim() || "[{owner}] {action}",
      extraInstructions: wsRule.extraInstructions.trim(),
      includeSubagents: false,
      modelOverride,
      matchedOverrideId: override?.id ?? null,
      inheritedFromWorkspace: false,
    };
  }

  const agRule: NamingAgentRule = {
    enabled: override?.agent.enabled ?? settings.agent.enabled,
    inheritWorkspaceRule:
      override?.agent.inheritWorkspaceRule ?? settings.agent.inheritWorkspaceRule,
    language:
      override?.agent.language && override.agent.language !== "inherit"
        ? override.agent.language
        : settings.agent.language,
    presetId: override?.agent.presetId ?? settings.agent.presetId,
    template: override?.agent.template ?? settings.agent.template,
    extraInstructions: override?.agent.extraInstructions ?? settings.agent.extraInstructions,
    includeSubagents: override?.agent.includeSubagents ?? settings.agent.includeSubagents,
  };

  const inherited = agRule.inheritWorkspaceRule;
  const chosenLang = inherited ? wsRule.language : agRule.language;
  const effectiveLang = chosenLang === "inherit" ? hostLang : chosenLang;
  const template = inherited
    ? wsRule.template.trim() || "[{owner}] {action}"
    : agRule.template.trim() || "[{role}] {action}";
  const extraInstructions = inherited
    ? wsRule.extraInstructions.trim()
    : agRule.extraInstructions.trim();

  const enabled =
    (options?.ignoreHostEnabled ? true : rootEnabled) &&
    (options?.ignoreTargetEnabled ? true : agRule.enabled);

  return {
    target: "agent",
    enabled,
    language: effectiveLang,
    presetId: inherited ? wsRule.presetId : agRule.presetId,
    template,
    extraInstructions,
    includeSubagents: agRule.includeSubagents,
    modelOverride,
    matchedOverrideId: override?.id ?? null,
    inheritedFromWorkspace: inherited,
  };
}

export function computeRuleDigest(
  rule: Pick<EffectiveNamingRule, "target" | "language" | "template" | "extraInstructions">,
): string {
  const input = `${rule.target}|${rule.language}|${rule.template}|${rule.extraInstructions}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export type NamingValuesMap = Partial<Record<NamingVariableKey, string | null | undefined>>;

function stripControlChars(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? " " : ch;
  }
  return out;
}

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
];
const TRAILING_PUNCT_RE = /[。.!！?？;；,，、:：]+$/;
const SEPARATOR_CHARS = "·—–\\-/|:：,，、";
const CONSECUTIVE_SEPS_RE = new RegExp(`(?:\\s*[${SEPARATOR_CHARS}]\\s*){2,}`, "g");
const LEADING_SEPS_RE = new RegExp(`^(?:\\s*[${SEPARATOR_CHARS}]\\s*)+`);
const TRAILING_SEPS_RE = new RegExp(`(?:\\s*[${SEPARATOR_CHARS}]\\s*)+$`);
const BRACKET_PAIRS: ReadonlyArray<{ open: string; close: string }> = [
  { open: "[", close: "]" },
  { open: "(", close: ")" },
  { open: "【", close: "】" },
  { open: "（", close: "）" },
  { open: "<", close: ">" },
  { open: "〈", close: "〉" },
];

export function measureTitleVisualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0xff ? 2 : 1;
  }
  return width;
}

export function truncateByVisualWidth(
  text: string,
  maxVisualWidth: number,
  maxCodePoints: number,
): string {
  const chars = Array.from(text);
  const out: string[] = [];
  let width = 0;
  let exceeded = false;
  for (const ch of chars) {
    if (out.length >= maxCodePoints) {
      exceeded = true;
      break;
    }
    const chWidth = (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    if (width + chWidth > maxVisualWidth) {
      exceeded = true;
      break;
    }
    out.push(ch);
    width += chWidth;
  }
  let joined = out.join("");
  if (exceeded && /[A-Za-z0-9]$/.test(joined)) {
    const nextChar = chars[out.length] ?? "";
    if (/[A-Za-z0-9]/.test(nextChar)) {
      const lastSpace = joined.lastIndexOf(" ");
      if (lastSpace > Math.floor(joined.length * 0.4)) {
        joined = joined.slice(0, lastSpace);
      }
    }
  }
  return joined.trimEnd();
}

export function sanitizeSingleLineValue(raw: string | null | undefined): string {
  if (typeof raw !== "string") {
    return "";
  }
  let cleaned = stripControlChars(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return "";
  }
  let stripped = true;
  while (stripped && cleaned.length >= 2) {
    stripped = false;
    for (const [left, right] of QUOTE_PAIRS) {
      if (cleaned.startsWith(left) && cleaned.endsWith(right)) {
        cleaned = cleaned.slice(left.length, cleaned.length - right.length).trim();
        stripped = true;
        break;
      }
    }
  }
  cleaned = cleaned.replace(TRAILING_PUNCT_RE, "").trim();
  return cleaned;
}

export function sanitizeGeneratedTitle(raw: string, target: NamingTargetKind): string {
  let cleaned = stripControlChars(raw)
    .replace(/\s+/g, " ")
    .replace(LEADING_SEPS_RE, "")
    .replace(TRAILING_SEPS_RE, "")
    .trim();

  cleaned = sanitizeSingleLineValue(cleaned);
  cleaned = cleaned.replace(LEADING_SEPS_RE, "").replace(TRAILING_SEPS_RE, "").trim();

  if (!cleaned) {
    return "";
  }

  const hardLimit =
    target === "agent" ? MAX_EXPLICIT_AGENT_TITLE_CHARS : WORKSPACE_TITLE_HARD_CHARS;
  return truncateCodePoints(cleaned, hardLimit).trim();
}

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function protectToken(index: number): string {
  return `\uE001${index}\uE002`;
}

function cleanBracketInner(inner: string): string {
  return inner
    .replace(CONSECUTIVE_SEPS_RE, (match) => {
      const firstSep = match.match(new RegExp(`[${SEPARATOR_CHARS}]`))?.[0] ?? "·";
      return firstSep === ":" || firstSep === "：" ? `${firstSep} ` : ` ${firstSep} `;
    })
    .replace(LEADING_SEPS_RE, "")
    .replace(TRAILING_SEPS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

const EMPTY_SLOT_SENTINEL = "\uE000";
const PROTECTED_TOKEN_RE = /\uE001(\d+)\uE002/g;
const SENTINEL_BETWEEN_SEPS_RE = new RegExp(
  `\\s*[${SEPARATOR_CHARS}]\\s*${EMPTY_SLOT_SENTINEL}\\s*[${SEPARATOR_CHARS}]\\s*`,
  "g",
);
const SENTINEL_BEFORE_SEP_RE = new RegExp(
  `${EMPTY_SLOT_SENTINEL}+\\s*[${SEPARATOR_CHARS}]\\s*`,
  "g",
);
const SEP_BEFORE_SENTINEL_RE = new RegExp(
  `\\s*[${SEPARATOR_CHARS}]\\s*${EMPTY_SLOT_SENTINEL}+`,
  "g",
);
const EMPTY_SENTINELS_RE = new RegExp(EMPTY_SLOT_SENTINEL, "g");

function replacePlaceholdersProtected(
  segment: string,
  values: Readonly<Record<string, string>>,
  protectedValues: string[],
): { rendered: string; hadPlaceholder: boolean; hadNonEmptyValue: boolean } {
  let hadPlaceholder = false;
  let hadNonEmptyValue = false;
  const rendered = segment.replace(TEMPLATE_VAR_RE, (_full, key: string) => {
    hadPlaceholder = true;
    const val = values[key] ?? "";
    if (val.length > 0) {
      hadNonEmptyValue = true;
      const idx = protectedValues.push(val) - 1;
      return protectToken(idx);
    }
    return "";
  });
  return { rendered, hadPlaceholder, hadNonEmptyValue };
}

function renderTemplatePass(
  template: string,
  normalizedValues: Readonly<Record<string, string>>,
  target: NamingTargetKind,
): string {
  let working = template;
  const protectedValues: string[] = [];

  // Strip bracketed segments whose placeholders all resolve to empty strings
  for (const pair of BRACKET_PAIRS) {
    const openEsc = escapeRegexLiteral(pair.open);
    const closeEsc = escapeRegexLiteral(pair.close);
    const re = new RegExp(`${openEsc}([^${openEsc}${closeEsc}]*)${closeEsc}`, "g");
    working = working.replace(re, (_match, inner: string) => {
      const replaced = replacePlaceholdersProtected(inner, normalizedValues, protectedValues);
      if (replaced.hadPlaceholder && !replaced.hadNonEmptyValue) {
        return EMPTY_SLOT_SENTINEL;
      }
      const cleanedInner = cleanBracketInner(replaced.rendered);
      if (!cleanedInner) {
        return EMPTY_SLOT_SENTINEL;
      }
      return `${pair.open}${cleanedInner}${pair.close}`;
    });
  }

  // Replace remaining placeholders outside brackets with sentinel when empty,
  // or protected token when non-empty so variable internals (e.g. https:// or --) are preserved.
  working = working.replace(TEMPLATE_VAR_RE, (_full, key: string) => {
    const val = normalizedValues[key] ?? "";
    if (val.length > 0) {
      const idx = protectedValues.push(val) - 1;
      return protectToken(idx);
    }
    return EMPTY_SLOT_SENTINEL;
  });

  // Remove separators attached to missing placeholders without touching literal separators or variable internals
  working = working
    .replace(SENTINEL_BETWEEN_SEPS_RE, (match) => {
      const firstSep = match.match(new RegExp(`[${SEPARATOR_CHARS}]`))?.[0] ?? "·";
      return firstSep === ":" || firstSep === "：" ? `${firstSep} ` : ` ${firstSep} `;
    })
    .replace(SENTINEL_BEFORE_SEP_RE, " ")
    .replace(SEP_BEFORE_SENTINEL_RE, " ")
    .replace(EMPTY_SENTINELS_RE, "")
    .replace(CONSECUTIVE_SEPS_RE, (match) => {
      const firstSep = match.match(new RegExp(`[${SEPARATOR_CHARS}]`))?.[0] ?? "·";
      return firstSep === ":" || firstSep === "：" ? `${firstSep} ` : ` ${firstSep} `;
    });

  // Restore protected variable values verbatim
  working = working.replace(PROTECTED_TOKEN_RE, (_m, idxStr: string) => {
    const idx = Number(idxStr);
    return protectedValues[idx] ?? "";
  });

  return sanitizeGeneratedTitle(working, target);
}

export function renderNamingTemplate(
  template: string,
  rawValues: NamingValuesMap,
  target: NamingTargetKind,
): string {
  const normalizedValues: Record<string, string> = {};
  for (const key of [...DETERMINISTIC_NAMING_VARS, ...SEMANTIC_NAMING_SLOTS]) {
    normalizedValues[key] = sanitizeSingleLineValue(rawValues[key]);
  }

  let title = renderTemplatePass(template, normalizedValues, target);

  // Soft width trim for Workspace when semantic slots pushed the rendered title past ~28 chars / 56 width
  if (
    target === "workspace" &&
    measureTitleVisualWidth(title) > WORKSPACE_TITLE_SOFT_WIDTH &&
    (normalizedValues.action || normalizedValues.summary || normalizedValues.module)
  ) {
    const trimmedValues: Record<string, string> = { ...normalizedValues };
    let currentTitle = title;
    for (const slotKey of ["summary", "action", "module"] as const) {
      const excess = measureTitleVisualWidth(currentTitle) - WORKSPACE_TITLE_SOFT_WIDTH;
      if (excess <= 0) {
        break;
      }
      const currentVal = trimmedValues[slotKey];
      if (!currentVal) continue;
      const slotWidth = measureTitleVisualWidth(currentVal);
      if (slotWidth > 12) {
        const targetSlotWidth = Math.max(12, slotWidth - excess);
        trimmedValues[slotKey] = truncateByVisualWidth(
          currentVal,
          targetSlotWidth,
          currentVal.length,
        );
        const candidate = renderTemplatePass(template, trimmedValues, target);
        if (candidate) {
          currentTitle = candidate;
        }
      }
    }

    if (currentTitle) {
      title = currentTitle;
    }
  }

  return title;
}

export function rerenderTitleForOwnershipChange(params: {
  template: string;
  namingMeta: EntityNamingMetadata | null | undefined;
  nextValues: NamingValuesMap;
  target: NamingTargetKind;
}): string | null {
  const { template, namingMeta, nextValues, target } = params;
  if (!namingMeta || namingMeta.locked) {
    return null;
  }
  if (!templateUsesOwnershipVars(template)) {
    return null;
  }
  const mergedValues: NamingValuesMap = {
    ...nextValues,
    action: namingMeta.slots?.action ?? nextValues.action ?? null,
    module: namingMeta.slots?.module ?? nextValues.module ?? null,
    summary: namingMeta.slots?.summary ?? nextValues.summary ?? null,
    type: namingMeta.slots?.type ?? nextValues.type ?? null,
  };
  const extracted = extractTemplateVariables(template);
  if (
    extracted.semanticSlots.some((slot) => {
      const v = mergedValues[slot];
      return typeof v !== "string" || v.trim().length === 0;
    })
  ) {
    // Missing semantic slots: cannot safely zero-token rerender without inventing missing slot
    return null;
  }
  const rendered = renderNamingTemplate(template, mergedValues, target);
  return rendered || null;
}

export interface FallbackSemanticContext {
  prompt?: string | null;
  issueTitle?: string | null;
  prTitle?: string | null;
  branch?: string | null;
  projectName?: string | null;
}

export function buildFallbackSemanticSlots(
  context: FallbackSemanticContext,
  language: NamingLanguage,
): SemanticNamingSlotsValue {
  const isBareIssueNumber = (raw: string | null | undefined): boolean =>
    typeof raw === "string" && /^(?:#\d+|[A-Z]{2,10}-\d+)$/i.test(raw.trim());

  const candidates = [
    !isBareIssueNumber(context.issueTitle) ? context.issueTitle : null,
    context.prTitle,
    context.prompt,
    context.issueTitle,
    context.branch,
  ];
  let primaryLine = "";
  for (const raw of candidates) {
    const preview = sanitizeTextPreview(raw, 120, { stripMarkdown: true });
    if (preview) {
      // Take first sentence / clause
      const firstSentence = preview.split(/[\r\n。.!！?？]/)[0]?.trim() || preview;
      primaryLine = sanitizeSingleLineValue(firstSentence);
      if (primaryLine) break;
    }
  }

  if (!primaryLine && context.projectName) {
    primaryLine = sanitizeSingleLineValue(context.projectName);
  }

  const branchName = sanitizeSingleLineValue(context.branch);
  const inferType = (): string => {
    const haystack = `${branchName} ${primaryLine}`.toLowerCase();
    const isZh =
      language === "zh-CN" || (language === "auto" && /[\u4e00-\u9fff]/.test(primaryLine));
    if (/\b(fix|bug|hotfix|error|crash|timeout|fail)\b|修复|报错|超时|故障/.test(haystack)) {
      return isZh ? "修复" : "Fix";
    }
    if (/\b(refactor|clean|simplify|rename)\b|重构|整理|优化/.test(haystack)) {
      return isZh ? "重构" : "Refactor";
    }
    if (/\b(docs?|readme|guide)\b|文档/.test(haystack)) {
      return isZh ? "文档" : "Docs";
    }
    if (/\b(test|spec|qa|verify)\b|测试/.test(haystack)) {
      return isZh ? "测试" : "Test";
    }
    return isZh ? "开发" : "Feat";
  };

  const action = primaryLine
    ? truncateByVisualWidth(primaryLine, WORKSPACE_TITLE_SOFT_WIDTH, 80)
    : null;
  const moduleName = branchName
    ? sanitizeSingleLineValue(branchName.replace(/^[a-z]+\//i, "").replace(/[-_]+/g, " "))
    : sanitizeSingleLineValue(context.projectName);

  return {
    action,
    module: moduleName ? truncateByVisualWidth(moduleName, 24, 36) : action,
    summary: action,
    type: inferType(),
  };
}

export function buildNamingOutputSchema(
  requiredSlots: readonly SemanticNamingSlot[],
): Record<string, unknown> {
  const slots = requiredSlots.length > 0 ? requiredSlots : (["action"] as const);
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const slot of slots) {
    required.push(slot);
    if (slot === "action") {
      properties.action = {
        type: "string",
        description: "Concise verb + noun task title (single line, no trailing punctuation)",
      };
    } else if (slot === "module") {
      properties.module = {
        type: "string",
        description: "Short feature or system module name (1-4 words)",
      };
    } else if (slot === "summary") {
      properties.summary = {
        type: "string",
        description: "Ultra-concise single-line summary of the task",
      };
    } else if (slot === "type") {
      properties.type = {
        type: "string",
        description: "Short task category label (e.g., Fix/Feat/Refactor or 修复/新增/重构)",
      };
    }
  }

  return {
    type: "object",
    additionalProperties: false,
    properties,
    required,
  };
}

export interface NamingPromptBuildInput {
  target: NamingTargetKind;
  language: NamingLanguage;
  requiredSlots: readonly SemanticNamingSlot[];
  extraInstructions?: string | null;
  promptText?: string | null;
  projectName?: string | null;
  branch?: string | null;
  issueText?: string | null;
  prTitle?: string | null;
  ownerName?: string | null;
  teamId?: string | null;
  role?: string | null;
}

export function buildNamingExtractionPrompt(input: NamingPromptBuildInput): string {
  let langRule: string;
  if (input.language === "zh-CN") {
    langRule =
      "Output natural Simplified Chinese (zh-CN), while ALWAYS keeping technical proper nouns, library/product names, HTTP/RPC terms, and code identifiers verbatim in English (e.g. '修复 OAuth 回调超时').";
  } else if (input.language === "en") {
    langRule =
      "Output concise natural English, keeping technical terms and code identifiers exact.";
  } else {
    langRule =
      "Follow the primary language of the user prompt (Simplified Chinese or English), while ALWAYS keeping technical proper nouns and code identifiers verbatim in English.";
  }

  const lines: string[] = [
    `Extract structured naming slots for a Paseo ${input.target} title.`,
    langRule,
    `Hard rules:`,
    `- Single line plain text per field. No quotes, no markdown, no trailing period/punctuation.`,
    `- Keep 'action' concise (verb + noun, ideally <= 14 Chinese chars or <= 7 English words).`,
    `- Keep 'module' short (1-3 words / <= 8 Chinese chars).`,
    `- Required JSON keys: ${input.requiredSlots.join(", ")}.`,
  ];

  const extra = input.extraInstructions?.trim();
  if (extra) {
    lines.push(`User custom naming instructions: ${extra}`);
  }

  lines.push("Context:");
  if (input.projectName) lines.push(`- Project: ${input.projectName}`);
  if (input.branch) lines.push(`- Branch: ${input.branch}`);
  if (input.issueText) lines.push(`- Issue: ${input.issueText}`);
  if (input.prTitle) lines.push(`- PR: ${input.prTitle}`);
  if (input.ownerName) lines.push(`- Owner: ${input.ownerName}`);
  if (input.teamId) lines.push(`- Team: ${input.teamId}`);
  if (input.role) lines.push(`- Agent Role: ${input.role}`);

  const promptPreview = sanitizeTextPreview(input.promptText, 1200, { stripMarkdown: false });
  if (promptPreview) {
    lines.push(`- Task Prompt: ${promptPreview}`);
  }

  return lines.join("\n");
}

export function parseStructuredSemanticSlots(
  rawText: string | null | undefined,
  requiredSlots: readonly SemanticNamingSlot[],
): SemanticNamingSlotsValue | null {
  if (typeof rawText !== "string") {
    return null;
  }
  let candidate = rawText.trim();
  if (!candidate) {
    return null;
  }
  const fenceMatch = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    candidate = fenceMatch[1].trim();
  }
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidate = candidate.slice(firstBrace, lastBrace + 1);
  }
  try {
    const parsedJson = JSON.parse(candidate) as unknown;
    const checked = SemanticNamingSlotsValueSchema.safeParse(parsedJson);
    if (!checked.success) {
      return null;
    }
    const out: SemanticNamingSlotsValue = {};
    let hasAtLeastOne = false;
    for (const slot of SEMANTIC_NAMING_SLOTS) {
      const val = sanitizeSingleLineValue(checked.data[slot]);
      if (val) {
        out[slot] = val;
        if (requiredSlots.includes(slot)) {
          hasAtLeastOne = true;
        }
      }
    }
    return hasAtLeastOne || requiredSlots.length === 0 ? out : null;
  } catch {
    return null;
  }
}

export function resolveEffectiveAgentTitle(
  nativeTitle: string | null | undefined,
  metadata: unknown,
): string | null {
  const naming = parseEntityNamingMetadata(metadata);
  const cleanNative =
    typeof nativeTitle === "string" && nativeTitle.trim() ? nativeTitle.trim() : null;
  if (naming?.delivery === "metadata_only" && naming.displayTitle && naming.displayTitle.trim()) {
    return naming.displayTitle.trim();
  }
  return cleanNative ?? (naming?.appliedTitle?.trim() || null);
}

export function isInternalNamingAgent(agentLike: {
  labels?: Readonly<Record<string, unknown>> | null;
  metadata?: unknown;
}): boolean {
  if (
    agentLike.labels &&
    agentLike.labels[TEAM_COLLAB_INTERNAL_META_KEY] === TEAM_COLLAB_INTERNAL_NAMING_VALUE
  ) {
    return true;
  }
  if (
    agentLike.metadata &&
    typeof agentLike.metadata === "object" &&
    !Array.isArray(agentLike.metadata) &&
    (agentLike.metadata as Record<string, unknown>)[TEAM_COLLAB_INTERNAL_META_KEY] ===
      TEAM_COLLAB_INTERNAL_NAMING_VALUE
  ) {
    return true;
  }
  return false;
}
