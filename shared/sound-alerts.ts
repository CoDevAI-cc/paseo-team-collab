import { z } from "zod";
import type {
  ClientNotificationFilter,
  ClientNotificationFilterEvents,
  HandoffStatus,
  HandoffTargetKind,
  LiveIssueKind,
  TurnNudgeKind,
  TurnStopKind,
} from "./contracts.js";
import {
  buildTriagePermissionSummary,
  isPersistentPermissionAction,
  type PermissionRequestLike,
} from "./permission-view.js";

export const TEAM_COLLAB_SOUND_META_KEY = "team-collab.sound" as const;

export const SOUND_ALERT_EVENT_KINDS = [
  "waiting.permission_tool",
  "waiting.permission_high_risk",
  "waiting.permission_plan",
  "waiting.question_modal",
  "waiting.asks_user",
  "waiting.handoff",
  "task.completed",
  "task.pr_created",
  "task.failed",
  "task.quota",
  "task.live_issue",
] as const;

export const SoundAlertEventKindSchema = z.enum(SOUND_ALERT_EVENT_KINDS);
export type SoundAlertEventKind = z.infer<typeof SoundAlertEventKindSchema>;

export const HIGH_PRIORITY_SOUND_EVENTS: ReadonlySet<SoundAlertEventKind> = new Set([
  "waiting.permission_high_risk",
  "waiting.permission_plan",
  "waiting.question_modal",
]);

export const SOUND_PACK_IDS = ["chime", "marimba", "bell", "minimal", "retro", "warm"] as const;
export const SoundPackIdSchema = z.enum(SOUND_PACK_IDS);
export type SoundPackId = z.infer<typeof SoundPackIdSchema>;

export const SoundWaveformSchema = z.enum(["sine", "triangle", "square"]);
export type SoundWaveform = z.infer<typeof SoundWaveformSchema>;

export const SoundNoteSpecSchema = z.object({
  freqHz: z.number().positive(),
  durationMs: z.number().positive(),
  delayMs: z.number().nonnegative().optional(),
  waveform: SoundWaveformSchema,
  gain: z.number().min(0).max(1).optional(),
  sweepToHz: z.number().positive().optional(),
});
export type SoundNoteSpec = z.infer<typeof SoundNoteSpecSchema>;

export type SoundToneSlot = SoundAlertEventKind | "task.completed.short" | "task.completed.long";
export type SoundToneId = `${SoundPackId}.${SoundToneSlot}` | (string & {});

export const SoundToneSpecSchema = z.object({
  id: z.string().min(1),
  packId: SoundPackIdSchema,
  labelKey: z.string().min(1),
  notes: z.array(SoundNoteSpecSchema).min(1),
});
export type SoundToneSpec = z.infer<typeof SoundToneSpecSchema>;

export interface SoundPackDefinition {
  id: SoundPackId;
  labelKey: string;
  descriptionKey: string;
  defaultWaveform: SoundWaveform;
}

export const SOUND_PACKS: Readonly<Record<SoundPackId, SoundPackDefinition>> = Object.freeze({
  chime: {
    id: "chime",
    labelKey: "sound.pack.chime.label",
    descriptionKey: "sound.pack.chime.description",
    defaultWaveform: "sine",
  },
  marimba: {
    id: "marimba",
    labelKey: "sound.pack.marimba.label",
    descriptionKey: "sound.pack.marimba.description",
    defaultWaveform: "triangle",
  },
  bell: {
    id: "bell",
    labelKey: "sound.pack.bell.label",
    descriptionKey: "sound.pack.bell.description",
    defaultWaveform: "sine",
  },
  minimal: {
    id: "minimal",
    labelKey: "sound.pack.minimal.label",
    descriptionKey: "sound.pack.minimal.description",
    defaultWaveform: "sine",
  },
  retro: {
    id: "retro",
    labelKey: "sound.pack.retro.label",
    descriptionKey: "sound.pack.retro.description",
    defaultWaveform: "square",
  },
  warm: {
    id: "warm",
    labelKey: "sound.pack.warm.label",
    descriptionKey: "sound.pack.warm.description",
    defaultWaveform: "triangle",
  },
});

const SOUND_TONE_SLOTS: readonly SoundToneSlot[] = [
  ...SOUND_ALERT_EVENT_KINDS,
  "task.completed.short",
  "task.completed.long",
];

interface PackSynthesisProfile {
  waveform: SoundWaveform;
  accentWaveform: SoundWaveform;
  pitchScale: number;
  durationScale: number;
  baseGain: number;
}

const PACK_SYNTHESIS_PROFILES: Readonly<Record<SoundPackId, PackSynthesisProfile>> = {
  chime: {
    waveform: "sine",
    accentWaveform: "triangle",
    pitchScale: 1.0,
    durationScale: 1.0,
    baseGain: 0.24,
  },
  marimba: {
    waveform: "triangle",
    accentWaveform: "sine",
    pitchScale: 0.78,
    durationScale: 0.85,
    baseGain: 0.28,
  },
  bell: {
    waveform: "sine",
    accentWaveform: "sine",
    pitchScale: 1.32,
    durationScale: 1.3,
    baseGain: 0.2,
  },
  minimal: {
    waveform: "sine",
    accentWaveform: "sine",
    pitchScale: 0.92,
    durationScale: 0.62,
    baseGain: 0.16,
  },
  retro: {
    waveform: "square",
    accentWaveform: "triangle",
    pitchScale: 1.12,
    durationScale: 0.76,
    baseGain: 0.14,
  },
  warm: {
    waveform: "triangle",
    accentWaveform: "sine",
    pitchScale: 0.68,
    durationScale: 1.18,
    baseGain: 0.25,
  },
};

function hz(baseHz: number, scale: number): number {
  return Math.round(baseHz * scale * 10) / 10;
}

function ms(baseMs: number, scale: number): number {
  return Math.max(35, Math.round(baseMs * scale));
}

function clampGain(val: number): number {
  return Math.max(0.05, Math.min(0.9, Number(val.toFixed(3))));
}

function buildSlotNotes(packId: SoundPackId, slot: SoundToneSlot): SoundNoteSpec[] {
  const p = PACK_SYNTHESIS_PROFILES[packId];
  const s = p.pitchScale;
  const d = p.durationScale;
  const g = p.baseGain;
  const w = p.waveform;
  const aw = p.accentWaveform;

  switch (slot) {
    case "waiting.permission_tool":
      return [
        {
          freqHz: hz(523.25, s),
          durationMs: ms(85, d),
          delayMs: 0,
          waveform: w,
          gain: clampGain(g),
        },
        {
          freqHz: hz(659.25, s),
          durationMs: ms(110, d),
          delayMs: ms(75, d),
          waveform: w,
          gain: clampGain(g * 1.05),
        },
      ];
    case "waiting.permission_high_risk":
      return [
        {
          freqHz: hz(880, s),
          durationMs: ms(90, d),
          delayMs: 0,
          waveform: aw,
          gain: clampGain(g * 1.3),
          sweepToHz: hz(622.25, s),
        },
        {
          freqHz: hz(932.33, s),
          durationMs: ms(90, d),
          delayMs: ms(115, d),
          waveform: aw,
          gain: clampGain(g * 1.35),
          sweepToHz: hz(659.25, s),
        },
        {
          freqHz: hz(1046.5, s),
          durationMs: ms(140, d),
          delayMs: ms(230, d),
          waveform: aw,
          gain: clampGain(g * 1.4),
        },
      ];
    case "waiting.permission_plan":
      return [
        { freqHz: hz(440, s), durationMs: ms(95, d), delayMs: 0, waveform: w, gain: clampGain(g) },
        {
          freqHz: hz(554.37, s),
          durationMs: ms(95, d),
          delayMs: ms(85, d),
          waveform: w,
          gain: clampGain(g),
        },
        {
          freqHz: hz(659.25, s),
          durationMs: ms(150, d),
          delayMs: ms(170, d),
          waveform: aw,
          gain: clampGain(g * 1.1),
        },
      ];
    case "waiting.question_modal":
      return [
        {
          freqHz: hz(493.88, s),
          durationMs: ms(95, d),
          delayMs: 0,
          waveform: w,
          gain: clampGain(g),
        },
        {
          freqHz: hz(659.25, s),
          durationMs: ms(145, d),
          delayMs: ms(90, d),
          waveform: w,
          gain: clampGain(g * 1.1),
          sweepToHz: hz(783.99, s),
        },
      ];
    case "waiting.asks_user":
      return [
        {
          freqHz: hz(440, s),
          durationMs: ms(80, d),
          delayMs: 0,
          waveform: w,
          gain: clampGain(g * 0.9),
        },
        {
          freqHz: hz(587.33, s),
          durationMs: ms(120, d),
          delayMs: ms(75, d),
          waveform: w,
          gain: clampGain(g),
        },
      ];
    case "waiting.handoff":
      return [
        {
          freqHz: hz(587.33, s),
          durationMs: ms(85, d),
          delayMs: 0,
          waveform: w,
          gain: clampGain(g),
        },
        {
          freqHz: hz(493.88, s),
          durationMs: ms(85, d),
          delayMs: ms(85, d),
          waveform: w,
          gain: clampGain(g * 0.95),
        },
        {
          freqHz: hz(783.99, s),
          durationMs: ms(130, d),
          delayMs: ms(170, d),
          waveform: aw,
          gain: clampGain(g * 1.1),
        },
      ];
    case "task.completed":
      return [
        {
          freqHz: hz(523.25, s),
          durationMs: ms(95, d),
          delayMs: 0,
          waveform: w,
          gain: clampGain(g),
        },
        {
          freqHz: hz(659.25, s),
          durationMs: ms(105, d),
          delayMs: ms(85, d),
          waveform: w,
          gain: clampGain(g * 1.05),
        },
        {
          freqHz: hz(783.99, s),
          durationMs: ms(175, d),
          delayMs: ms(175, d),
          waveform: w,
          gain: clampGain(g * 1.1),
        },
      ];
    case "task.completed.short":
      return [
        {
          freqHz: hz(659.25, s),
          durationMs: ms(65, d),
          delayMs: 0,
          waveform: w,
          gain: clampGain(g * 0.72),
        },
      ];
    case "task.completed.long":
      return [
        {
          freqHz: hz(523.25, s),
          durationMs: ms(100, d),
          delayMs: 0,
          waveform: w,
          gain: clampGain(g),
        },
        {
          freqHz: hz(659.25, s),
          durationMs: ms(100, d),
          delayMs: ms(90, d),
          waveform: w,
          gain: clampGain(g * 1.08),
        },
        {
          freqHz: hz(783.99, s),
          durationMs: ms(110, d),
          delayMs: ms(180, d),
          waveform: aw,
          gain: clampGain(g * 1.15),
        },
        {
          freqHz: hz(1046.5, s),
          durationMs: ms(230, d),
          delayMs: ms(280, d),
          waveform: aw,
          gain: clampGain(g * 1.2),
        },
      ];
    case "task.pr_created":
      return [
        {
          freqHz: hz(587.33, s),
          durationMs: ms(90, d),
          delayMs: 0,
          waveform: w,
          gain: clampGain(g),
        },
        {
          freqHz: hz(739.99, s),
          durationMs: ms(95, d),
          delayMs: ms(80, d),
          waveform: w,
          gain: clampGain(g * 1.08),
        },
        {
          freqHz: hz(880, s),
          durationMs: ms(105, d),
          delayMs: ms(165, d),
          waveform: aw,
          gain: clampGain(g * 1.15),
        },
        {
          freqHz: hz(1174.66, s),
          durationMs: ms(210, d),
          delayMs: ms(260, d),
          waveform: aw,
          gain: clampGain(g * 1.18),
        },
      ];
    case "task.failed":
      return [
        {
          freqHz: hz(440, s),
          durationMs: ms(140, d),
          delayMs: 0,
          waveform: aw,
          gain: clampGain(g * 1.15),
          sweepToHz: hz(329.63, s),
        },
        {
          freqHz: hz(311.13, s),
          durationMs: ms(210, d),
          delayMs: ms(145, d),
          waveform: aw,
          gain: clampGain(g * 1.2),
          sweepToHz: hz(220, s),
        },
      ];
    case "task.quota":
      return [
        {
          freqHz: hz(392, s),
          durationMs: ms(110, d),
          delayMs: 0,
          waveform: aw,
          gain: clampGain(g * 1.05),
        },
        {
          freqHz: hz(349.23, s),
          durationMs: ms(110, d),
          delayMs: ms(135, d),
          waveform: aw,
          gain: clampGain(g * 1.05),
        },
        {
          freqHz: hz(293.66, s),
          durationMs: ms(170, d),
          delayMs: ms(270, d),
          waveform: aw,
          gain: clampGain(g * 1.1),
        },
      ];
    case "task.live_issue":
      return [
        {
          freqHz: hz(698.46, s),
          durationMs: ms(85, d),
          delayMs: 0,
          waveform: aw,
          gain: clampGain(g * 1.15),
        },
        {
          freqHz: hz(493.88, s),
          durationMs: ms(85, d),
          delayMs: ms(100, d),
          waveform: aw,
          gain: clampGain(g * 1.15),
        },
        {
          freqHz: hz(698.46, s),
          durationMs: ms(130, d),
          delayMs: ms(200, d),
          waveform: aw,
          gain: clampGain(g * 1.2),
        },
      ];
  }
}

function buildSoundToneCatalog(): Readonly<Record<string, SoundToneSpec>> {
  const catalog: Record<string, SoundToneSpec> = {};
  for (const packId of SOUND_PACK_IDS) {
    for (const slot of SOUND_TONE_SLOTS) {
      const id = `${packId}.${slot}`;
      catalog[id] = {
        id,
        packId,
        labelKey: `sound.tone.${slot}`,
        notes: buildSlotNotes(packId, slot),
      };
    }
  }
  return Object.freeze(catalog);
}

export const SOUND_TONE_CATALOG: Readonly<Record<string, SoundToneSpec>> = buildSoundToneCatalog();

/** Returns the tone specification for a given toneId, or null when unknown. */
export function getToneSpec(toneId: string | null | undefined): SoundToneSpec | null {
  if (typeof toneId !== "string") {
    return null;
  }
  const trimmed = toneId.trim();
  if (!trimmed) {
    return null;
  }
  return SOUND_TONE_CATALOG[trimmed] ?? null;
}

/** Resolves the default tone specification for a pack + eventKind (+ optional completion duration variant). */
export function getDefaultToneForEvent(
  packId: SoundPackId,
  eventKind: SoundAlertEventKind,
  durationVariant: "default" | "short" | "long" = "default",
): SoundToneSpec {
  let slot: SoundToneSlot = eventKind;
  if (eventKind === "task.completed" && durationVariant === "short") {
    slot = "task.completed.short";
  } else if (eventKind === "task.completed" && durationVariant === "long") {
    slot = "task.completed.long";
  }
  return SOUND_TONE_CATALOG[`${packId}.${slot}`] ?? SOUND_TONE_CATALOG[`chime.${eventKind}`];
}

/** Deterministically maps a memberId to one of the 6 built-in sound packs. */
export function resolveDefaultMemberSoundPack(memberId: string | null | undefined): SoundPackId {
  const normalized = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
  if (!normalized || normalized === "system-bot" || normalized === "unclaimed") {
    return "minimal";
  }
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % SOUND_PACK_IDS.length;
  return SOUND_PACK_IDS[index] ?? "chime";
}

const HIGH_RISK_COMMAND_PATTERNS: readonly RegExp[] = [
  /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\b/i,
  /\bgit\s+push\b[^;\n|&]*(?:\s--force\b|\s-f\b)/i,
  /\bgit\s+reset\b[^;\n|&]*--hard\b/i,
  /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
  /\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx)\b/i,
  /\bmkfs\.[a-z0-9]+\b/i,
  /\bdd\s+if=/i,
];

/** Returns true when a shell/tool command matches known destructive or high-risk patterns. */
export function isHighRiskPermissionCommand(command: string | null | undefined): boolean {
  if (typeof command !== "string" || !command.trim()) {
    return false;
  }
  return HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(command));
}

/** Classifies a permission hook request into one of the 4 waiting permission/question sound events. */
export function classifyPermissionSoundEvent(input: {
  request: PermissionRequestLike;
  blockedByGuard?: boolean;
}): SoundAlertEventKind {
  if (input.blockedByGuard) {
    return "waiting.permission_high_risk";
  }
  const summary = buildTriagePermissionSummary(input.request);
  if (summary.kind === "question") {
    return "waiting.question_modal";
  }
  if (summary.kind === "plan") {
    return "waiting.permission_plan";
  }
  const hasSuggestions =
    Array.isArray(input.request.suggestions) && input.request.suggestions.length > 0;
  const hasPersistentAction =
    summary.actions.some((action) => action.isPersistent) ||
    (Array.isArray(input.request.actions) &&
      input.request.actions.some((action) => isPersistentPermissionAction(action)));

  if (
    hasSuggestions ||
    hasPersistentAction ||
    isHighRiskPermissionCommand(summary.command) ||
    isHighRiskPermissionCommand(summary.description) ||
    isHighRiskPermissionCommand(summary.title)
  ) {
    return "waiting.permission_high_risk";
  }
  return "waiting.permission_tool";
}

/** Maps a turn stop classification and PR URL to a sound event kind, or null when silent (canceled). */
export function classifyTurnStopSoundEvent(input: {
  stopKind: TurnStopKind | string;
  prUrl?: string | null;
}): SoundAlertEventKind | null {
  switch (input.stopKind) {
    case "canceled":
      return null;
    case "asks_user":
      return "waiting.asks_user";
    case "quota":
      return "task.quota";
    case "failed":
    case "unfinished":
    case "silent":
      return "task.failed";
    case "completed":
      return typeof input.prUrl === "string" && input.prUrl.trim().length > 0
        ? "task.pr_created"
        : "task.completed";
    default:
      return "task.completed";
  }
}

export const WorkspaceSoundOverrideSchema = z.object({
  muted: z.boolean().optional().catch(undefined),
  packId: SoundPackIdSchema.nullable().optional().catch(undefined),
  completedToneId: z.string().nullable().optional().catch(undefined),
  waitingToneId: z.string().nullable().optional().catch(undefined),
});
export type WorkspaceSoundOverride = z.infer<typeof WorkspaceSoundOverrideSchema>;

export const SoundAlertOwnerKindSchema = z.enum(["member", "bot", "unclaimed"]);
export type SoundAlertOwnerKind = z.infer<typeof SoundAlertOwnerKindSchema>;

export const SoundAlertEventSchema = z.object({
  eventId: z.string().min(1),
  hostId: z.string().min(1),
  hostLabel: z.string().nullable().default(null),
  occurredAt: z.string().min(1),
  eventKind: SoundAlertEventKindSchema,
  workspaceId: z.string().nullable().default(null),
  workspaceName: z.string().nullable().default(null),
  projectName: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  workspaceLabels: z.array(z.string()).default([]),
  workspaceOverride: WorkspaceSoundOverrideSchema.nullable().optional(),
  hostSettingsRevision: z.string().nullable().optional(),
  agentId: z.string().nullable().default(null),
  agentTitle: z.string().nullable().default(null),
  isSubagent: z.boolean().default(false),
  isBackground: z.boolean().default(false),
  agentHarnessRole: z.string().nullable().default(null),
  ownerId: z.string().nullable().default(null),
  ownerName: z.string().nullable().default(null),
  ownerKind: SoundAlertOwnerKindSchema.nullable().default(null),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  prUrl: z.string().nullable().default(null),
  stopKind: z.string().nullable().default(null) as z.ZodType<TurnStopKind | string | null>,
  nudgeKind: z.string().nullable().default(null) as z.ZodType<TurnNudgeKind | string | null>,
  liveIssueKind: z.string().nullable().default(null) as z.ZodType<LiveIssueKind | string | null>,
  handoffStatus: z.string().nullable().default(null) as z.ZodType<HandoffStatus | string | null>,
  handoffTargetKind: z.string().nullable().default(null) as z.ZodType<
    HandoffTargetKind | string | null
  >,
  handoffTargetId: z.string().nullable().default(null),
  handoffTargetTeamId: z.string().nullable().default(null),
});
export type SoundAlertEventPayload = z.infer<typeof SoundAlertEventSchema>;

export const SoundRuleEventScopeSchema = z.union([
  z.enum(["all", "task", "waiting"]),
  SoundAlertEventKindSchema,
]);
export type SoundRuleEventScope = z.infer<typeof SoundRuleEventScopeSchema>;

export const SoundRuleActionSchema = z.enum(["tone", "pack", "mute"]);
export type SoundRuleAction = z.infer<typeof SoundRuleActionSchema>;

export const SoundRuleSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  enabled: z.boolean().catch(true).default(true),
  projects: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  labels: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  roles: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  keywords: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  minDurationMs: z.number().nonnegative().nullable().catch(null).default(null),
  maxDurationMs: z.number().nonnegative().nullable().catch(null).default(null),
  eventScope: SoundRuleEventScopeSchema.catch("all").default("all"),
  action: SoundRuleActionSchema.catch("tone").default("tone"),
  toneId: z.string().nullable().catch(null).optional(),
  packId: SoundPackIdSchema.nullable().catch(null).optional(),
});
export type SoundRule = z.infer<typeof SoundRuleSchema>;

export const MemberSoundConfigSchema = z.object({
  packId: SoundPackIdSchema.nullable().catch(null).optional(),
  eventTones: z
    .record(z.string(), z.string())
    .catch(() => ({}))
    .default(() => ({})),
});
export type MemberSoundConfig = z.infer<typeof MemberSoundConfigSchema>;

export const ShortTaskSoundModeSchema = z.enum(["normal", "subtle", "mute"]);
export type ShortTaskSoundMode = z.infer<typeof ShortTaskSoundModeSchema>;

export const HostSoundAlertSettingsSchema = z.object({
  shortTaskMaxMs: z.number().int().min(0).max(3_600_000).catch(30_000).default(30_000),
  shortTaskMode: ShortTaskSoundModeSchema.catch("subtle").default("subtle"),
  longTaskMinMs: z.number().int().min(0).max(86_400_000).catch(120_000).default(120_000),
  memberConfigs: z
    .record(z.string(), MemberSoundConfigSchema)
    .catch(() => ({}))
    .default(() => ({})),
  rules: z
    .array(SoundRuleSchema)
    .catch(() => [])
    .default(() => []),
});
export type HostSoundAlertSettings = z.infer<typeof HostSoundAlertSettingsSchema>;

export function cloneDefaultHostSoundAlertSettings(): HostSoundAlertSettings {
  return {
    shortTaskMaxMs: 30_000,
    shortTaskMode: "subtle",
    longTaskMinMs: 120_000,
    memberConfigs: {},
    rules: [],
  };
}

export const DEFAULT_HOST_SOUND_ALERT_SETTINGS: Readonly<HostSoundAlertSettings> = Object.freeze(
  cloneDefaultHostSoundAlertSettings(),
);

export const SoundVoiceModeSchema = z.enum(["self", "owner"]);
export type SoundVoiceMode = z.infer<typeof SoundVoiceModeSchema>;

export const SoundFocusPolicySchema = z.enum(["always", "inactive_workspace", "background_only"]);
export type SoundFocusPolicy = z.infer<typeof SoundFocusPolicySchema>;

export const SoundSubagentPolicySchema = z.enum(["all", "waiting_only", "mute"]);
export type SoundSubagentPolicy = z.infer<typeof SoundSubagentPolicySchema>;

export const SoundScopeModeSchema = z.enum(["follow_notification_filter", "custom"]);
export type SoundScopeMode = z.infer<typeof SoundScopeModeSchema>;

export const SoundCustomScopeSchema = z.object({
  mode: z.enum(["all", "selected"]).catch("all").default("all"),
  ownerIds: z
    .array(z.string())
    .catch(() => [])
    .default(() => []),
  includeUnclaimed: z.boolean().catch(false).default(false),
  includeSystemBot: z.boolean().catch(false).default(false),
});
export type SoundCustomScope = z.infer<typeof SoundCustomScopeSchema>;

export function cloneDefaultSoundCustomScope(): SoundCustomScope {
  return {
    mode: "all",
    ownerIds: [],
    includeUnclaimed: false,
    includeSystemBot: false,
  };
}

export const DeviceSoundPreferencesSchema = z.object({
  enabled: z.boolean().catch(true).default(true),
  volume: z.number().min(0).max(1).catch(0.7).default(0.7),
  muted: z.boolean().catch(false).default(false),
  dndUntil: z.number().finite().nullable().catch(null).default(null),
  voiceMode: SoundVoiceModeSchema.catch("self").default("self"),
  focusPolicy: SoundFocusPolicySchema.catch("inactive_workspace").default("inactive_workspace"),
  subagentPolicy: SoundSubagentPolicySchema.catch("waiting_only").default("waiting_only"),
  cooldownMs: z.number().int().min(0).max(60_000).catch(2000).default(2000),
  scopeMode: SoundScopeModeSchema.catch("follow_notification_filter").default(
    "follow_notification_filter",
  ),
  customScope: SoundCustomScopeSchema.catch(() => cloneDefaultSoundCustomScope()).default(() =>
    cloneDefaultSoundCustomScope(),
  ),
});
export type DeviceSoundPreferences = z.infer<typeof DeviceSoundPreferencesSchema>;

export function cloneDefaultDeviceSoundPreferences(): DeviceSoundPreferences {
  return {
    enabled: true,
    volume: 0.7,
    muted: false,
    dndUntil: null,
    voiceMode: "self",
    focusPolicy: "inactive_workspace",
    subagentPolicy: "waiting_only",
    cooldownMs: 2000,
    scopeMode: "follow_notification_filter",
    customScope: cloneDefaultSoundCustomScope(),
  };
}

export const DEFAULT_DEVICE_SOUND_PREFERENCES: Readonly<DeviceSoundPreferences> = Object.freeze({
  ...cloneDefaultDeviceSoundPreferences(),
  customScope: Object.freeze(cloneDefaultSoundCustomScope()),
});

/** Parses `team-collab.sound` from a workspace metadata map or raw override object. */
export function parseWorkspaceSoundOverrideMetadata(raw: unknown): WorkspaceSoundOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const candidate =
    TEAM_COLLAB_SOUND_META_KEY in raw
      ? (raw as Record<string, unknown>)[TEAM_COLLAB_SOUND_META_KEY]
      : raw;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const parsed = WorkspaceSoundOverrideSchema.safeParse(candidate);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

/** Normalizes a workspace sound override for metadata persistence, returning null when empty. */
export function serializeWorkspaceSoundOverrideMetadata(
  override: WorkspaceSoundOverride | null | undefined,
): WorkspaceSoundOverride | null {
  if (!override || typeof override !== "object") {
    return null;
  }
  const out: WorkspaceSoundOverride = {};
  if (typeof override.muted === "boolean") {
    out.muted = override.muted;
  }
  if (override.packId && SOUND_PACK_IDS.includes(override.packId)) {
    out.packId = override.packId;
  }
  const completed =
    typeof override.completedToneId === "string" ? override.completedToneId.trim() : "";
  if (completed) {
    out.completedToneId = completed;
  }
  const waiting = typeof override.waitingToneId === "string" ? override.waitingToneId.trim() : "";
  if (waiting) {
    out.waitingToneId = waiting;
  }
  if (
    out.muted === undefined &&
    out.packId === undefined &&
    out.completedToneId === undefined &&
    out.waitingToneId === undefined
  ) {
    return null;
  }
  return out;
}

function splitRuleTokens(values: readonly string[]): string[] {
  const tokens: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed) {
        tokens.push(trimmed);
      }
    }
  }
  return tokens;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesProjectPattern(projectName: string, pattern: string): boolean {
  const normPattern = pattern.trim();
  if (!normPattern) return false;
  if (normPattern.includes("*") || normPattern.includes("?")) {
    return globToRegExp(normPattern).test(projectName);
  }
  return projectName.toLowerCase().includes(normPattern.toLowerCase());
}

function matchesRuleEventScope(
  scope: SoundRuleEventScope,
  eventKind: SoundAlertEventKind,
): boolean {
  if (scope === "all") return true;
  if (scope === "task") return eventKind.startsWith("task.");
  if (scope === "waiting") return eventKind.startsWith("waiting.");
  return scope === eventKind;
}

/** Returns true when an enabled SoundRule matches every configured dimension of the event. */
export function matchesSoundRule(rule: SoundRule, event: SoundAlertEventPayload): boolean {
  if (rule.enabled === false) {
    return false;
  }
  if (!matchesRuleEventScope(rule.eventScope, event.eventKind)) {
    return false;
  }

  const projectTokens = splitRuleTokens(rule.projects ?? []);
  if (projectTokens.length > 0) {
    const project = event.projectName?.trim() ?? "";
    if (!project || !projectTokens.some((token) => matchesProjectPattern(project, token))) {
      return false;
    }
  }

  const labelTokens = splitRuleTokens(rule.labels ?? []).map((l) => l.toLowerCase());
  if (labelTokens.length > 0) {
    const eventLabels = (event.workspaceLabels ?? []).map((l) => l.trim().toLowerCase());
    if (!labelTokens.some((token) => eventLabels.includes(token))) {
      return false;
    }
  }

  const roleTokens = splitRuleTokens(rule.roles ?? []).map((r) => r.toLowerCase());
  if (roleTokens.length > 0) {
    const role = event.agentHarnessRole?.trim().toLowerCase() ?? "";
    if (!role || !roleTokens.includes(role)) {
      return false;
    }
  }

  const keywordTokens = splitRuleTokens(rule.keywords ?? []).map((k) => k.toLowerCase());
  if (keywordTokens.length > 0) {
    const haystacks = [event.branch, event.agentTitle, event.workspaceName]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s) => s.toLowerCase());
    if (!keywordTokens.some((kw) => haystacks.some((h) => h.includes(kw)))) {
      return false;
    }
  }

  if (rule.minDurationMs !== null && rule.minDurationMs !== undefined) {
    if (event.durationMs === null || event.durationMs === undefined) {
      return false;
    }
    if (event.durationMs < rule.minDurationMs) {
      return false;
    }
  }

  if (rule.maxDurationMs !== null && rule.maxDurationMs !== undefined) {
    if (event.durationMs === null || event.durationMs === undefined) {
      return false;
    }
    if (event.durationMs > rule.maxDurationMs) {
      return false;
    }
  }

  return true;
}

export interface SoundAlertCooldownState {
  lastPlayedAtMs?: number | null;
  lastPlayedByEventKind?: Partial<Record<SoundAlertEventKind, number>> | null;
  lastCompletedAtMs?: number | null;
}

export interface ResolveSoundAlertDecisionInput {
  event: SoundAlertEventPayload;
  hostSettings?: HostSoundAlertSettings | null;
  devicePrefs?: DeviceSoundPreferences | null;
  defaultMemberId?: string | null;
  memberTeams?: readonly string[] | null;
  notificationFilter?: ClientNotificationFilter | null;
  workspaceOverride?: WorkspaceSoundOverride | null;
  isAppFocused?: boolean;
  isActiveWorkspace?: boolean;
  nowMs?: number;
  cooldownState?: SoundAlertCooldownState | null;
}

export type SoundAlertDecisionReason =
  | "play"
  | "disabled"
  | "muted"
  | "dnd"
  | "filtered"
  | "subagent_suppressed"
  | "workspace_muted"
  | "app_focused"
  | "active_workspace_focused"
  | "cooldown"
  | "rule_muted"
  | "short_task_muted";

export interface SoundAlertDecision {
  shouldPlay: boolean;
  reason: SoundAlertDecisionReason;
  toneId: SoundToneId | null;
  packId: SoundPackId | null;
  volume: number;
  resolvedMemberId: string;
  bypassedQuietRule: boolean;
  eventKind: SoundAlertEventKind;
}

function resolveEventOwnerMemberId(event: SoundAlertEventPayload): string {
  const ownerId = event.ownerId?.trim();
  if (ownerId) {
    return ownerId;
  }
  if (event.ownerKind === "bot") {
    return "system-bot";
  }
  return "unclaimed";
}

function resolveTargetMemberId(
  voiceMode: SoundVoiceMode,
  defaultMemberId: string | null | undefined,
  event: SoundAlertEventPayload,
): string {
  const eventOwner = resolveEventOwnerMemberId(event);
  if (voiceMode === "owner") {
    return eventOwner;
  }
  const selfId = defaultMemberId?.trim();
  return selfId || eventOwner;
}

function isNotificationEventEnabled(
  events: ClientNotificationFilterEvents | undefined,
  eventKind: SoundAlertEventKind,
): boolean {
  if (!events) {
    return true;
  }
  switch (eventKind) {
    case "waiting.permission_tool":
    case "waiting.permission_high_risk":
    case "waiting.permission_plan":
    case "waiting.question_modal":
      return events.agentPermission !== false;
    case "waiting.asks_user":
    case "task.completed":
    case "task.pr_created":
      return events.agentFinished !== false;
    case "task.failed":
    case "task.quota":
    case "task.live_issue":
      return events.agentError !== false;
    case "waiting.handoff":
      return events.plugin !== false;
  }
}

function passesMemberScope(params: {
  scope: {
    mode: "all" | "selected";
    ownerIds: readonly string[];
    includeUnclaimed: boolean;
    includeSystemBot: boolean;
  };
  event: SoundAlertEventPayload;
  defaultMemberId: string | null | undefined;
  memberTeams: readonly string[] | null | undefined;
}): boolean {
  const { scope, event, defaultMemberId, memberTeams } = params;
  if (scope.mode === "all") {
    return true;
  }

  if (event.eventKind === "waiting.handoff") {
    if (event.handoffTargetKind === "member" && event.handoffTargetId) {
      const targetId = event.handoffTargetId.trim();
      if (
        (defaultMemberId && targetId === defaultMemberId.trim()) ||
        scope.ownerIds.includes(targetId)
      ) {
        return true;
      }
    }
    if (event.handoffTargetKind === "team" && event.handoffTargetTeamId) {
      const targetTeam = event.handoffTargetTeamId.trim().toLowerCase();
      const normalizedTeams = (memberTeams ?? []).map((t) => t.trim().toLowerCase());
      if (targetTeam && normalizedTeams.includes(targetTeam)) {
        return true;
      }
    }
  }

  const ownerId = event.ownerId?.trim() || null;
  if (event.ownerKind === "bot" || ownerId === "system-bot") {
    return scope.includeSystemBot || scope.ownerIds.includes("system-bot");
  }
  if (!ownerId || ownerId === "unclaimed" || event.ownerKind === "unclaimed") {
    return scope.includeUnclaimed;
  }
  return scope.ownerIds.includes(ownerId);
}

function isWithinCooldown(
  eventKind: SoundAlertEventKind,
  cooldownMs: number,
  nowMs: number,
  cooldownState: SoundAlertCooldownState | null | undefined,
): boolean {
  if (cooldownMs <= 0 || !cooldownState) {
    return false;
  }
  const sameKindMs = cooldownState.lastPlayedByEventKind?.[eventKind];
  if (typeof sameKindMs === "number" && nowMs >= sameKindMs && nowMs - sameKindMs < cooldownMs) {
    return true;
  }
  if (
    (eventKind === "task.completed" || eventKind === "task.pr_created") &&
    typeof cooldownState.lastCompletedAtMs === "number" &&
    nowMs >= cooldownState.lastCompletedAtMs &&
    nowMs - cooldownState.lastCompletedAtMs < cooldownMs
  ) {
    return true;
  }
  if (
    cooldownState.lastPlayedByEventKind === undefined &&
    cooldownState.lastCompletedAtMs === undefined &&
    typeof cooldownState.lastPlayedAtMs === "number" &&
    nowMs >= cooldownState.lastPlayedAtMs &&
    nowMs - cooldownState.lastPlayedAtMs < cooldownMs
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves whether a sound alert should play and which tone/pack/volume to use
 * following the strict 7-step precedence chain.
 */
export function resolveSoundAlertDecision(
  input: ResolveSoundAlertDecisionInput,
): SoundAlertDecision {
  const event = input.event;
  const eventKind = event.eventKind;
  const prefs = input.devicePrefs ?? DEFAULT_DEVICE_SOUND_PREFERENCES;
  const host = input.hostSettings ?? DEFAULT_HOST_SOUND_ALERT_SETTINGS;
  const nowMs = input.nowMs ?? Date.now();
  const volume = Math.max(0, Math.min(1, Number.isFinite(prefs.volume) ? prefs.volume : 0.7));
  const resolvedMemberId = resolveTargetMemberId(prefs.voiceMode, input.defaultMemberId, event);
  const isHighPriority = HIGH_PRIORITY_SOUND_EVENTS.has(eventKind);

  const reject = (
    reason: SoundAlertDecisionReason,
    bypassedQuietRule = false,
  ): SoundAlertDecision => ({
    shouldPlay: false,
    reason,
    toneId: null,
    packId: null,
    volume,
    resolvedMemberId,
    bypassedQuietRule,
    eventKind,
  });

  // 1. Device master gate
  if (prefs.enabled === false) {
    return reject("disabled");
  }
  if (prefs.muted === true) {
    return reject("muted");
  }
  if (typeof prefs.dndUntil === "number" && prefs.dndUntil > nowMs) {
    return reject("dnd");
  }

  // 2. Member scope & event filter
  const activeFilter =
    prefs.scopeMode === "follow_notification_filter"
      ? (input.notificationFilter ?? {
          mode: "all",
          ownerIds: [],
          includeUnclaimed: false,
          includeSystemBot: false,
          events: {
            agentFinished: true,
            agentPermission: true,
            agentError: true,
            terminal: true,
            plugin: true,
          },
        })
      : prefs.customScope;

  if (
    prefs.scopeMode === "follow_notification_filter" &&
    !isNotificationEventEnabled(input.notificationFilter?.events, eventKind)
  ) {
    return reject("filtered");
  }

  if (
    !passesMemberScope({
      scope: activeFilter,
      event,
      defaultMemberId: input.defaultMemberId,
      memberTeams: input.memberTeams,
    })
  ) {
    return reject("filtered");
  }

  // 3. Subagent / background noise reduction
  if (event.isSubagent || event.isBackground) {
    if (prefs.subagentPolicy === "mute") {
      return reject("subagent_suppressed");
    }
    if (prefs.subagentPolicy === "waiting_only" && eventKind.startsWith("task.")) {
      return reject("subagent_suppressed");
    }
  }

  // 4. Workspace explicit mute override
  if (input.workspaceOverride?.muted === true) {
    return reject("workspace_muted");
  }

  // 5. Focus suppression gate
  const isAppFocused = input.isAppFocused === true;
  const isActiveWorkspace = input.isActiveWorkspace === true;
  let bypassedQuietRule = false;

  if (prefs.focusPolicy === "background_only" && isAppFocused) {
    return reject("app_focused");
  }
  if (prefs.focusPolicy === "inactive_workspace" && isAppFocused && isActiveWorkspace) {
    if (!isHighPriority) {
      return reject("active_workspace_focused");
    }
    bypassedQuietRule = true;
  }

  // 6. Concurrency cooldown deduplication
  if (isWithinCooldown(eventKind, prefs.cooldownMs, nowMs, input.cooldownState)) {
    if (!isHighPriority) {
      return reject("cooldown", bypassedQuietRule);
    }
    bypassedQuietRule = true;
  }

  const play = (toneId: SoundToneId, packId: SoundPackId): SoundAlertDecision => ({
    shouldPlay: true,
    reason: "play",
    toneId,
    packId,
    volume,
    resolvedMemberId,
    bypassedQuietRule,
    eventKind,
  });

  // 7(a). Workspace override sound source
  const wsOverride = input.workspaceOverride;
  if (wsOverride) {
    if (eventKind.startsWith("waiting.") && wsOverride.waitingToneId) {
      const spec = getToneSpec(wsOverride.waitingToneId);
      if (spec) {
        return play(spec.id, spec.packId);
      }
    }
    if (eventKind.startsWith("task.") && wsOverride.completedToneId) {
      const spec = getToneSpec(wsOverride.completedToneId);
      if (spec) {
        return play(spec.id, spec.packId);
      }
    }
    if (wsOverride.packId) {
      const spec = getDefaultToneForEvent(wsOverride.packId, eventKind);
      return play(spec.id, spec.packId);
    }
  }

  // 7(b). Structured task rules
  for (const rule of host.rules ?? []) {
    if (!matchesSoundRule(rule, event)) {
      continue;
    }
    if (rule.action === "mute") {
      return reject("rule_muted", bypassedQuietRule);
    }
    if (rule.action === "tone" && rule.toneId) {
      const spec = getToneSpec(rule.toneId);
      if (spec) {
        return play(spec.id, spec.packId);
      }
    }
    if (rule.action === "pack" && rule.packId) {
      const spec = getDefaultToneForEvent(rule.packId, eventKind);
      return play(spec.id, spec.packId);
    }
  }

  // 7(c). Duration tiering (task.completed only, when not overridden by (a) or (b))
  let durationVariant: "default" | "short" | "long" = "default";
  if (
    eventKind === "task.completed" &&
    event.durationMs !== null &&
    event.durationMs !== undefined
  ) {
    if (host.shortTaskMaxMs > 0 && event.durationMs < host.shortTaskMaxMs) {
      if (host.shortTaskMode === "mute") {
        return reject("short_task_muted", bypassedQuietRule);
      }
      if (host.shortTaskMode === "subtle") {
        durationVariant = "short";
      }
    } else if (host.longTaskMinMs > 0 && event.durationMs >= host.longTaskMinMs) {
      durationVariant = "long";
    }
  }

  // 7(d). Target member configuration -> pack -> deterministic default pack
  const memberCfg = host.memberConfigs?.[resolvedMemberId];
  if (durationVariant === "default") {
    const customToneId = memberCfg?.eventTones?.[eventKind];
    if (customToneId) {
      const spec = getToneSpec(customToneId);
      if (spec) {
        return play(spec.id, spec.packId);
      }
    }
  }
  const memberPack = memberCfg?.packId ?? resolveDefaultMemberSoundPack(resolvedMemberId);
  const spec = getDefaultToneForEvent(memberPack, eventKind, durationVariant);
  return play(spec.id, spec.packId);
}
