import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  PluginHandlerContext,
  PluginHookContext,
  PluginHookPayload,
  PluginHookResult,
} from "@getpaseo/plugin/server";
import { extractProviderSnapshotEntries } from "../shared/bot-model-picker.js";
import {
  buildFallbackSemanticSlots,
  buildNamingExtractionPrompt,
  buildNamingOutputSchema,
  computeRuleDigest,
  extractTemplateVariables,
  isInternalNamingAgent,
  MAX_EXPLICIT_AGENT_TITLE_CHARS,
  parseEntityNamingMetadata,
  parseStructuredSemanticSlots,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  renderNamingTemplate,
  rerenderTitleForOwnershipChange,
  resolveEffectiveAgentTitle,
  resolveEffectiveNamingRule,
  sanitizeSingleLineValue,
  TEAM_COLLAB_INTERNAL_META_KEY,
  TEAM_COLLAB_INTERNAL_NAMING_VALUE,
  TEAM_COLLAB_NAMING_META_KEY,
  type BatchNamingWorkspaceStatus,
  type EffectiveNamingRule,
  type EntityNamingMetadata,
  type HostNamingSettings,
  type NamingAvailableModelOption,
  type NamingDaemonProviderEntry,
  type NamingDeliveryChannel,
  type NamingLockedReason,
  type NamingProjectEntry,
  type NamingSourceKind,
  type NamingValuesMap,
  type SemanticNamingSlot,
  type SemanticNamingSlotsValue,
  type TeamCollabNamingApplyAgentOutput,
  type TeamCollabNamingApplyWorkspaceOutput,
  type TeamCollabNamingBatchWorkspacesOutput,
  type TeamCollabNamingPreviewInput,
  type TeamCollabNamingPreviewOutput,
  type TeamCollabNamingStatusOutput,
  type TeamMemberProfile,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import { extractAgentHarnessSnapshot } from "../shared/flow-board-model.js";

const execFileAsync = promisify(execFile);

type PaseoApiType = PluginHandlerContext["paseo"];

const DEFAULT_LLM_TIMEOUT_MS = 15_000;
const DEFAULT_RACE_GUARD_WINDOW_MS = 45_000;
const DEFAULT_RACE_GUARD_PROBE_DELAYS_MS: readonly number[] = [4_000, 12_000, 28_000, 45_000];
const DEFAULT_MAX_RACE_CORRECTIONS = 2;
const DEFAULT_MAX_CONCURRENT_LLM_CALLS = 3;
const DEFAULT_CLI_TIMEOUT_MS = 5_000;
const MAX_INTERNAL_AGENT_TRACKING = 1_000;
const PENDING_CREATION_TOKEN_META_KEY = "team-collab.namingPendingToken";
const PENDING_CREATION_TTL_MS = 5 * 60_000;
const MAX_WORKSPACE_PROJECT_CACHE = 500;
const MAX_AGENTS_LIST_PAGES = 5;

function isAlreadyAutoNamed(naming: EntityNamingMetadata | null | undefined): boolean {
  if (!naming) return false;
  if (naming.locked) return true;
  return Boolean(
    naming.appliedTitle && (naming.status === "named" || naming.status === "degraded"),
  );
}

export type CliExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface NamingManagerOptions {
  getNamingSettings: () => HostNamingSettings;
  getRoster: () => readonly TeamMemberProfile[];
  runWorkspaceMutation: <T>(workspaceId: string, fn: () => Promise<T>) => Promise<T>;
  paseoHome?: string;
  cliLocator?: () => string | null;
  cliExecFile?: CliExecFileFn;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  llmTimeoutMs?: number;
  raceGuardWindowMs?: number;
  raceGuardProbeDelaysMs?: readonly number[];
  maxRaceCorrections?: number;
  maxConcurrentLlmCalls?: number;
  onWorkspaceMutated?: (workspaceId: string) => void;
}

interface PendingWorkspaceCreationContext {
  prompt?: string | null;
  issueText?: string | null;
  prTitle?: string | null;
  branch?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  rootPath?: string | null;
  createdAtMs: number;
}

interface PendingAgentCreationContext {
  prompt?: string | null;
  workspaceId?: string | null;
  cwd?: string | null;
  role?: string | null;
  createdAtMs: number;
}

interface WorkspaceProjectInfo {
  projectId: string | null;
  projectName: string | null;
  rootPath: string | null;
  hasAuthoritativeProjectInfo: boolean;
  initialPrompt?: string | null;
}

interface RaceGuardEntry {
  expectedTitle: string;
  startedAtMs: number;
  correctionsUsed: number;
  timers: Array<ReturnType<typeof setTimeout>>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function isPromptDerivedDefaultTitle(
  title: string | null,
  prompt: string | null | undefined,
): boolean {
  if (!title || !prompt) return false;
  const normTitle = collapseWhitespace(title);
  const normPrompt = collapseWhitespace(prompt);
  if (!normTitle || !normPrompt) return false;
  if (normTitle === normPrompt) return true;
  const firstPromptLine =
    prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (firstPromptLine && normTitle === collapseWhitespace(firstPromptLine)) {
    return true;
  }
  const stripped = normTitle.replace(/(?:\.{3}|…)$/, "").trim();
  return stripped.length >= 16 && normPrompt.startsWith(stripped);
}

function normalizePath(raw: string | null | undefined): string {
  if (!raw) return "";
  try {
    return fs.realpathSync(raw);
  } catch {
    return path.resolve(raw);
  }
}

function isFilesystemRoot(candidate: string): boolean {
  const parsed = path.parse(candidate);
  return candidate === parsed.root || candidate === "/" || candidate === "\\";
}

function isPathWithin(candidate: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isUnsafeNamingCwd(
  candidate: string | null | undefined,
  paseoHome: string | null,
): boolean {
  const trimmed = asNonEmptyString(candidate);
  if (!trimmed) return true;
  const resolved = path.resolve(trimmed);
  if (isFilesystemRoot(trimmed) || isFilesystemRoot(resolved)) {
    return true;
  }
  const worktreeSegmentRe = /(?:^|[\\/])\.paseo[\\/]worktrees(?:[\\/]|$)/i;
  if (worktreeSegmentRe.test(trimmed) || worktreeSegmentRe.test(resolved)) {
    return true;
  }
  const effectivePaseoHome = paseoHome ?? path.join(os.homedir(), ".paseo");
  const worktreesRoot = path.resolve(effectivePaseoHome, "worktrees");
  if (isPathWithin(resolved, worktreesRoot)) {
    return true;
  }
  const normCandidate = normalizePath(trimmed);
  const normWorktrees = normalizePath(worktreesRoot);
  if (isFilesystemRoot(normCandidate) || isPathWithin(normCandidate, normWorktrees)) {
    return true;
  }
  return false;
}

function isUnsupportedOutputSchemaError(value: unknown): boolean {
  let msg = "";
  if (value instanceof Error) {
    msg = value.message;
  } else if (typeof value === "string") {
    msg = value;
  } else if (
    value &&
    typeof value === "object" &&
    "message" in value &&
    typeof (value as { message?: unknown }).message === "string"
  ) {
    msg = (value as { message: string }).message;
  }
  if (!msg) return false;
  const lower = msg.toLowerCase();
  if (lower.includes("prompt.output_schema")) {
    return true;
  }
  return (
    (lower.includes("output_schema") || lower.includes("outputschema")) &&
    (lower.includes("not support") ||
      lower.includes("unsupported") ||
      lower.includes("not implemented"))
  );
}

function formatDateYmd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function defaultLocatePaseoCli(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = asNonEmptyString(env.PASEO_CLI_PATH);
  if (explicit && isExecutableFile(explicit)) {
    return explicit;
  }

  const binaryName = process.platform === "win32" ? "paseo.exe" : "paseo";
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  const home = os.homedir();
  let staticCandidates: string[];
  if (process.platform === "darwin") {
    staticCandidates = [
      path.join(home, ".local", "bin", "paseo"),
      "/opt/homebrew/bin/paseo",
      "/usr/local/bin/paseo",
      "/Applications/Paseo.app/Contents/Resources/bin/paseo",
      path.join(home, "Applications", "Paseo.app", "Contents", "Resources", "bin", "paseo"),
    ];
  } else if (process.platform === "win32") {
    staticCandidates = [
      path.join(home, ".local", "bin", "paseo.exe"),
      path.join(env.LOCALAPPDATA ?? "", "Programs", "Paseo", "resources", "bin", "paseo.exe"),
    ];
  } else {
    staticCandidates = [
      path.join(home, ".local", "bin", "paseo"),
      "/usr/local/bin/paseo",
      "/usr/bin/paseo",
    ];
  }

  for (const candidate of staticCandidates) {
    if (candidate && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractAttachmentsHints(attachments: unknown): {
  issueText: string | null;
  prTitle: string | null;
} {
  if (!Array.isArray(attachments)) {
    return { issueText: null, prTitle: null };
  }
  let issueText: string | null = null;
  let prTitle: string | null = null;
  for (const item of attachments) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    const title = asNonEmptyString(rec.title);
    const num = typeof rec.number === "number" ? `#${rec.number}` : null;
    if ((type === "forge_issue" || type === "github_issue") && !issueText) {
      issueText = num && title ? `${num} ${title}` : (num ?? title);
    } else if ((type === "forge_change_request" || type === "github_pr") && !prTitle) {
      prTitle = num && title ? `${num} ${title}` : title;
      if (!issueText && num) {
        issueText = num;
      }
    } else if (rec.externalResource && typeof rec.externalResource === "object") {
      const ext = rec.externalResource as Record<string, unknown>;
      const extId = asNonEmptyString(ext.identifier);
      const extTitle = asNonEmptyString(ext.title);
      if (!issueText && (extId || extTitle)) {
        issueText = extId && extTitle ? `${extId} ${extTitle}` : (extId ?? extTitle);
      }
    }
  }
  return { issueText, prTitle };
}

function extractIssueFromText(
  title: string | null | undefined,
  branch: string | null | undefined,
): string | null {
  for (const raw of [title, branch]) {
    if (!raw) continue;
    const jira = raw.match(/\b([A-Z]{2,10}-\d+)\b/);
    if (jira?.[1]) return jira[1];
    const hash = raw.match(/#(\d{1,7})\b/);
    if (hash?.[1]) return `#${hash[1]}`;
  }
  return null;
}

function extractFirstPromptFromTimeline(timelinePage: unknown): string | null {
  if (!timelinePage || typeof timelinePage !== "object") {
    return null;
  }
  const page = timelinePage as { entries?: unknown[] };
  if (!Array.isArray(page.entries)) {
    return null;
  }
  for (const entry of page.entries) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    if (rec.type === "user_message" && typeof rec.text === "string" && rec.text.trim()) {
      return rec.text.trim();
    }
    const item = rec.item as Record<string, unknown> | undefined;
    if (item && item.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
      return item.text.trim();
    }
  }
  return null;
}

export class NamingManager {
  private readonly getNamingSettings: () => HostNamingSettings;
  private readonly getRoster: () => readonly TeamMemberProfile[];
  private readonly runWorkspaceMutation: <T>(
    workspaceId: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
  private readonly paseoHome: string | null;
  private readonly cliLocator: () => string | null;
  private readonly cliExecFile: CliExecFileFn;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void;
  private readonly llmTimeoutMs: number;
  private readonly raceGuardWindowMs: number;
  private readonly raceGuardProbeDelaysMs: readonly number[];
  private readonly maxRaceCorrections: number;
  private readonly maxConcurrentLlmCalls: number;
  private readonly onWorkspaceMutated?: (workspaceId: string) => void;

  private readonly internalAgentIds = new Set<string>();
  private readonly pendingWsCreationsByToken = new Map<string, PendingWorkspaceCreationContext>();
  private readonly pendingWsCreationsById = new Map<string, PendingWorkspaceCreationContext>();
  private readonly pendingWsCreationsByCwd = new Map<string, PendingWorkspaceCreationContext>();
  private readonly pendingAgentCreationsById = new Map<string, PendingAgentCreationContext>();
  private readonly pendingAgentCreationsByCwd = new Map<string, PendingAgentCreationContext>();
  private readonly workspaceProjectCache = new Map<string, WorkspaceProjectInfo>();
  private readonly providersWithoutOutputSchema = new Set<string>(["antigravity"]);
  private readonly inFlightNamingKeys = new Set<string>();
  private readonly raceGuardsByWorkspaceId = new Map<string, RaceGuardEntry>();
  private readonly agentMutationQueue = new Map<string, Promise<unknown>>();
  private activeLlmCalls = 0;
  private readonly llmWaitQueue: Array<() => void> = [];
  private disposed = false;

  constructor(options: NamingManagerOptions) {
    this.getNamingSettings = options.getNamingSettings;
    this.getRoster = options.getRoster;
    this.runWorkspaceMutation = options.runWorkspaceMutation;
    this.paseoHome =
      asNonEmptyString(options.paseoHome) ?? asNonEmptyString(process.env.PASEO_HOME);
    this.cliLocator = options.cliLocator ?? (() => defaultLocatePaseoCli());
    this.cliExecFile =
      options.cliExecFile ??
      ((file, args, opts) =>
        execFileAsync(file, [...args], opts) as Promise<{ stdout: string; stderr: string }>);
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));
    this.llmTimeoutMs = options.llmTimeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    this.raceGuardWindowMs = options.raceGuardWindowMs ?? DEFAULT_RACE_GUARD_WINDOW_MS;
    this.raceGuardProbeDelaysMs =
      options.raceGuardProbeDelaysMs ?? DEFAULT_RACE_GUARD_PROBE_DELAYS_MS;
    this.maxRaceCorrections = options.maxRaceCorrections ?? DEFAULT_MAX_RACE_CORRECTIONS;
    this.maxConcurrentLlmCalls = Math.max(
      1,
      options.maxConcurrentLlmCalls ?? DEFAULT_MAX_CONCURRENT_LLM_CALLS,
    );
    this.onWorkspaceMutated = options.onWorkspaceMutated;
  }

  private prunePendingMaps(): void {
    const cutoff = this.now() - PENDING_CREATION_TTL_MS;
    for (const [k, v] of this.pendingWsCreationsByToken.entries()) {
      if (v.createdAtMs < cutoff) this.pendingWsCreationsByToken.delete(k);
    }
    for (const [k, v] of this.pendingWsCreationsById.entries()) {
      if (v.createdAtMs < cutoff) this.pendingWsCreationsById.delete(k);
    }
    for (const [k, v] of this.pendingWsCreationsByCwd.entries()) {
      if (v.createdAtMs < cutoff) this.pendingWsCreationsByCwd.delete(k);
    }
    for (const [k, v] of this.pendingAgentCreationsById.entries()) {
      if (v.createdAtMs < cutoff) this.pendingAgentCreationsById.delete(k);
    }
    for (const [k, v] of this.pendingAgentCreationsByCwd.entries()) {
      if (v.createdAtMs < cutoff) this.pendingAgentCreationsByCwd.delete(k);
    }
  }

  private rememberWorkspaceProject(
    workspaceId: string | null | undefined,
    info: {
      projectId?: string | null;
      projectName?: string | null;
      rootPath?: string | null;
      hasAuthoritativeProjectInfo: boolean;
      initialPrompt?: string | null;
    },
  ): void {
    const wsId = asNonEmptyString(workspaceId);
    if (!wsId) return;
    const existing = this.workspaceProjectCache.get(wsId);
    if (existing?.hasAuthoritativeProjectInfo && !info.hasAuthoritativeProjectInfo) {
      if (info.initialPrompt && !existing.initialPrompt) {
        this.workspaceProjectCache.set(wsId, {
          ...existing,
          initialPrompt: asNonEmptyString(info.initialPrompt),
        });
      }
      return;
    }
    if (!existing && this.workspaceProjectCache.size >= MAX_WORKSPACE_PROJECT_CACHE) {
      const oldest = this.workspaceProjectCache.keys().next().value;
      if (typeof oldest === "string") {
        this.workspaceProjectCache.delete(oldest);
      }
    }
    this.workspaceProjectCache.set(wsId, {
      projectId: asNonEmptyString(info.projectId) ?? existing?.projectId ?? null,
      projectName: asNonEmptyString(info.projectName) ?? existing?.projectName ?? null,
      rootPath: asNonEmptyString(info.rootPath) ?? existing?.rootPath ?? null,
      hasAuthoritativeProjectInfo:
        info.hasAuthoritativeProjectInfo || Boolean(existing?.hasAuthoritativeProjectInfo),
      initialPrompt: asNonEmptyString(info.initialPrompt) ?? existing?.initialPrompt ?? null,
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const guard of this.raceGuardsByWorkspaceId.values()) {
      for (const timer of guard.timers) {
        this.clearTimer(timer);
      }
    }
    this.raceGuardsByWorkspaceId.clear();
    this.pendingWsCreationsByToken.clear();
    this.pendingWsCreationsById.clear();
    this.pendingWsCreationsByCwd.clear();
    this.pendingAgentCreationsById.clear();
    this.pendingAgentCreationsByCwd.clear();
    this.workspaceProjectCache.clear();
    this.providersWithoutOutputSchema.clear();
    this.providersWithoutOutputSchema.add("antigravity");
    this.internalAgentIds.clear();
    this.inFlightNamingKeys.clear();
    while (this.llmWaitQueue.length > 0) {
      const next = this.llmWaitQueue.shift();
      next?.();
    }
  }

  registerInternalAgent(agentId: string): void {
    const trimmed = agentId.trim();
    if (!trimmed) return;
    if (
      this.internalAgentIds.size >= MAX_INTERNAL_AGENT_TRACKING &&
      !this.internalAgentIds.has(trimmed)
    ) {
      const oldest = this.internalAgentIds.values().next().value;
      if (oldest !== undefined) {
        this.internalAgentIds.delete(oldest);
      }
    }
    this.internalAgentIds.add(trimmed);
  }

  forgetAgent(agentId: string): void {
    this.internalAgentIds.delete(agentId);
    this.pendingAgentCreationsById.delete(agentId);
  }

  isInternalAgent(
    agentLike:
      | {
          id?: string | null;
          labels?: Readonly<Record<string, unknown>> | null;
          metadata?: unknown;
        }
      | null
      | undefined,
  ): boolean {
    if (!agentLike) return false;
    if (agentLike.id && this.internalAgentIds.has(agentLike.id)) {
      return true;
    }
    return isInternalNamingAgent(agentLike);
  }

  private async runAgentMutation<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.agentMutationQueue.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = prev.then(() => next);
    this.agentMutationQueue.set(agentId, queued);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.agentMutationQueue.get(agentId) === queued) {
        this.agentMutationQueue.delete(agentId);
      }
    }
  }

  private async withLlmConcurrencyLimit<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeLlmCalls >= this.maxConcurrentLlmCalls) {
      await new Promise<void>((resolve) => {
        this.llmWaitQueue.push(resolve);
      });
    }
    if (this.disposed) {
      throw new Error("NamingManager disposed");
    }
    this.activeLlmCalls += 1;
    try {
      return await fn();
    } finally {
      this.activeLlmCalls = Math.max(0, this.activeLlmCalls - 1);
      const next = this.llmWaitQueue.shift();
      next?.();
    }
  }

  private resolveTeamSlugForOwner(
    owner: WorkspaceOwnerMetadata | null,
    pendingTeamId?: string | null,
  ): string | null {
    if (pendingTeamId) return pendingTeamId;
    if (!owner || owner.kind !== "member") return null;
    const member = this.getRoster().find((m) => m.id === owner.id);
    if (!member?.teams || member.teams.length === 0) return null;
    return member.teams[0] ?? null;
  }

  private buildDeterministicValues(params: {
    owner: WorkspaceOwnerMetadata | null;
    pendingTeamId?: string | null;
    projectName?: string | null;
    branch?: string | null;
    issueText?: string | null;
    role?: string | null;
  }): NamingValuesMap {
    return {
      owner: params.owner?.name ?? params.owner?.id ?? null,
      ownerId: params.owner?.id ?? null,
      team: this.resolveTeamSlugForOwner(params.owner, params.pendingTeamId),
      project: params.projectName ?? null,
      branch: params.branch ?? null,
      issue: params.issueText ?? null,
      role: params.role ?? null,
      date: formatDateYmd(this.now()),
    };
  }

  private async readDaemonConfigProviders(
    paseo: PaseoApiType | null | undefined,
  ): Promise<NamingDaemonProviderEntry[]> {
    if (!paseo?.config?.get) {
      return [];
    }
    try {
      const res = await paseo.config.get();
      const rawProviders = res?.config?.metadataGeneration?.providers;
      if (!Array.isArray(rawProviders)) {
        return [];
      }
      const out: NamingDaemonProviderEntry[] = [];
      for (const item of rawProviders) {
        if (!item || typeof item.provider !== "string" || !item.provider.trim()) {
          continue;
        }
        out.push({
          provider: item.provider.trim(),
          model: asNonEmptyString(item.model),
          thinkingOptionId: asNonEmptyString(item.thinkingOptionId),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private async readAvailableModelsAndProjects(paseo: PaseoApiType | null | undefined): Promise<{
    availableModels: NamingAvailableModelOption[];
    projects: NamingProjectEntry[];
  }> {
    const availableModels: NamingAvailableModelOption[] = [];
    const projects: NamingProjectEntry[] = [];

    if (paseo?.providers?.snapshot) {
      try {
        const snap = await paseo.providers.snapshot();
        const entries = extractProviderSnapshotEntries(
          snap as Parameters<typeof extractProviderSnapshotEntries>[0],
        );
        for (const entry of entries) {
          const provId = asNonEmptyString((entry as { provider?: string }).provider);
          if (!provId) continue;
          const provLabel = asNonEmptyString((entry as { label?: string }).label) ?? provId;
          const models =
            (entry as { models?: Array<{ id?: string; label?: string }> }).models ?? [];
          for (const m of models) {
            const modelId = asNonEmptyString(m?.id);
            if (!modelId) continue;
            availableModels.push({
              provider: provId,
              providerLabel: provLabel,
              model: modelId,
              modelLabel: asNonEmptyString(m?.label) ?? modelId,
            });
          }
        }
      } catch {
        // Ignore provider snapshot error
      }
    }

    if (paseo?.projects?.list) {
      try {
        const res = await paseo.projects.list();
        for (const p of res?.projects ?? []) {
          if (!p || typeof p.projectId !== "string") continue;
          projects.push({
            id: p.projectId,
            displayName: p.projectDisplayName || path.basename(p.projectRootPath || p.projectId),
            rootPath: p.projectRootPath || "",
          });
        }
      } catch {
        // Ignore project list error
      }
    }

    return { availableModels, projects };
  }

  private detectAgentSdkWriteMethod(paseo: PaseoApiType | null | undefined): boolean {
    if (!paseo?.agents?.ref) {
      return false;
    }
    try {
      const probeRef = paseo.agents.ref("probe-agent-capability") as unknown as {
        setTitle?: unknown;
        update?: unknown;
      };
      return typeof probeRef?.setTitle === "function" || typeof probeRef?.update === "function";
    } catch {
      return false;
    }
  }

  async getStatus(paseo: PaseoApiType | null | undefined): Promise<TeamCollabNamingStatusOutput> {
    const sdkSupportsAgentTitle = this.detectAgentSdkWriteMethod(paseo);
    const cliPath = this.cliLocator();
    const cliAvailable = Boolean(cliPath);
    let agentRenameChannel: NamingDeliveryChannel = "metadata_only";
    if (sdkSupportsAgentTitle) {
      agentRenameChannel = "native_sdk";
    } else if (cliAvailable) {
      agentRenameChannel = "cli";
    }

    const [daemonProviders, { availableModels, projects }] = await Promise.all([
      this.readDaemonConfigProviders(paseo),
      this.readAvailableModelsAndProjects(paseo),
    ]);

    return {
      agentRenameChannel,
      cliAvailable,
      cliPathPreview: cliPath,
      sdkSupportsAgentTitle,
      daemonProviders,
      availableModels,
      projects,
    };
  }

  private async resolveSafeNamingCwd(
    paseo: PaseoApiType | null | undefined,
    options: {
      preferredRoots?: ReadonlyArray<string | null | undefined>;
      fallbackCwds?: ReadonlyArray<string | null | undefined>;
      projectId?: string | null;
      projectName?: string | null;
      allowAnyRegisteredProject?: boolean;
    },
  ): Promise<string | null> {
    const pickSafe = (candidates?: ReadonlyArray<string | null | undefined>): string | null => {
      if (!candidates) return null;
      for (const candidate of candidates) {
        const clean = asNonEmptyString(candidate);
        if (clean && !isUnsafeNamingCwd(clean, this.paseoHome)) {
          return clean;
        }
      }
      return null;
    };

    const preferred = pickSafe(options.preferredRoots);
    if (preferred) {
      return preferred;
    }

    const projectId = asNonEmptyString(options.projectId);
    const projectName = asNonEmptyString(options.projectName);
    if ((projectId || projectName || options.allowAnyRegisteredProject) && paseo?.projects?.list) {
      try {
        const listed = await paseo.projects.list();
        const projects = listed?.projects ?? [];
        if (projectId) {
          const byId = projects.find(
            (p) =>
              p?.projectId === projectId && !isUnsafeNamingCwd(p.projectRootPath, this.paseoHome),
          );
          if (byId?.projectRootPath) {
            return byId.projectRootPath.trim();
          }
        }
        if (projectName) {
          const byName = projects.find(
            (p) =>
              (p?.projectDisplayName === projectName ||
                path.basename(p?.projectRootPath || "") === projectName) &&
              !isUnsafeNamingCwd(p?.projectRootPath, this.paseoHome),
          );
          if (byName?.projectRootPath) {
            return byName.projectRootPath.trim();
          }
        }
        if (options.allowAnyRegisteredProject) {
          const firstSafe = projects.find(
            (p) => p?.projectRootPath && !isUnsafeNamingCwd(p.projectRootPath, this.paseoHome),
          );
          if (firstSafe?.projectRootPath) {
            return firstSafe.projectRootPath.trim();
          }
        }
      } catch {
        // Ignore project lookup failure
      }
    }

    if (options.allowAnyRegisteredProject && paseo?.workspaces?.list) {
      try {
        const listed = await paseo.workspaces.list({ page: { limit: 20 } });
        for (const ws of listed?.entries ?? []) {
          if (!ws || ws.archivingAt || ws.background) continue;
          const root = asNonEmptyString(ws.projectRootPath);
          if (root && !isUnsafeNamingCwd(root, this.paseoHome)) {
            return root;
          }
        }
      } catch {
        // Ignore workspace fallback lookup failure
      }
    }

    return pickSafe(options.fallbackCwds);
  }

  private async cleanupInternalNamingResources(params: {
    paseo: PaseoApiType;
    agentId: string;
    handle: {
      workspaceId?: string | null;
      archivedAt?: string | null;
      refresh?: () => Promise<{
        agent?: { workspaceId?: string | null; archivedAt?: string | null } | null;
      } | null>;
      archive?: () => Promise<unknown>;
    } | null;
    sourceWorkspaceId: string | null;
  }): Promise<void> {
    let createdWorkspaceId = asNonEmptyString(params.handle?.workspaceId);
    let archivedAt = params.handle?.archivedAt ?? null;
    let agentExists = Boolean(params.handle);

    if (!createdWorkspaceId || !params.handle) {
      const ref = params.handle?.refresh
        ? params.handle
        : (params.paseo.agents?.ref?.(params.agentId) as
            | {
                refresh?: () => Promise<{
                  agent?: { workspaceId?: string | null; archivedAt?: string | null } | null;
                } | null>;
              }
            | undefined);
      const refreshed = await ref?.refresh?.().catch(() => null);
      if (refreshed?.agent) {
        agentExists = true;
        createdWorkspaceId = asNonEmptyString(refreshed.agent.workspaceId) ?? createdWorkspaceId;
        archivedAt = refreshed.agent.archivedAt ?? archivedAt;
      }
    }

    if (agentExists && !archivedAt) {
      if (typeof params.handle?.archive === "function") {
        await params.handle.archive().catch(() => {});
      } else {
        const ref = params.paseo.agents?.ref?.(params.agentId) as
          | { archive?: () => Promise<unknown> }
          | undefined;
        await ref?.archive?.().catch(() => {});
      }
    }

    // Only archive a transient background workspace created for this naming call; NEVER archive sourceWorkspaceId.
    if (createdWorkspaceId && createdWorkspaceId !== params.sourceWorkspaceId) {
      if (typeof params.paseo.workspaces?.archive === "function") {
        await params.paseo.workspaces.archive(createdWorkspaceId).catch(() => {});
      } else if (typeof params.paseo.workspaces?.ref === "function") {
        const wsRef = params.paseo.workspaces.ref(createdWorkspaceId) as
          | { archive?: () => Promise<unknown> }
          | undefined;
        await wsRef?.archive?.().catch(() => {});
      }
    }
  }

  private async extractSemanticSlotsViaLlm(params: {
    paseo: PaseoApiType | null | undefined;
    rule: EffectiveNamingRule;
    requiredSlots: readonly SemanticNamingSlot[];
    cwd?: string | null;
    workspaceId?: string | null;
    promptText?: string | null;
    projectName?: string | null;
    branch?: string | null;
    issueText?: string | null;
    prTitle?: string | null;
    ownerName?: string | null;
    teamId?: string | null;
    role?: string | null;
  }): Promise<{
    slots: SemanticNamingSlotsValue;
    sourceKind: NamingSourceKind;
    modelUsed: string | null;
    degradedReason: string | null;
  }> {
    const { paseo, rule, requiredSlots } = params;
    const fallback = buildFallbackSemanticSlots(
      {
        prompt: params.promptText,
        issueTitle: params.issueText,
        prTitle: params.prTitle,
        branch: params.branch,
        projectName: params.projectName,
      },
      rule.language,
    );

    const sourceWorkspaceId = asNonEmptyString(params.workspaceId);
    const wsHandle =
      sourceWorkspaceId && paseo?.workspaces?.ref ? paseo.workspaces.ref(sourceWorkspaceId) : null;
    const wsAgents = (
      wsHandle as {
        agents?: { create?: (opts: Record<string, unknown>) => Promise<unknown> };
      } | null
    )?.agents;
    const hasWsAgentCreate = typeof wsAgents?.create === "function";
    const safeCwd =
      params.cwd && !isUnsafeNamingCwd(params.cwd, this.paseoHome) ? params.cwd.trim() : null;

    if (!hasWsAgentCreate && !paseo?.agents?.create) {
      return {
        slots: fallback,
        sourceKind: "fallback",
        modelUsed: null,
        degradedReason: "agents.create unavailable",
      };
    }

    if (!hasWsAgentCreate && !safeCwd) {
      return {
        slots: fallback,
        sourceKind: "fallback",
        modelUsed: null,
        degradedReason: "unsafe_or_missing_cwd",
      };
    }

    let chosenProvider: NamingDaemonProviderEntry | null = null;
    if (rule.modelOverride?.provider) {
      chosenProvider = {
        provider: rule.modelOverride.provider,
        model: rule.modelOverride.model ?? null,
        thinkingOptionId: rule.modelOverride.thinkingOptionId ?? null,
      };
    } else {
      const daemonProviders = await this.readDaemonConfigProviders(paseo);
      chosenProvider = daemonProviders[0] ?? null;
    }

    if (!chosenProvider) {
      return {
        slots: fallback,
        sourceKind: "fallback",
        modelUsed: null,
        degradedReason: "no_naming_model_configured",
      };
    }

    const providerSpec = chosenProvider.model
      ? `${chosenProvider.provider}/${chosenProvider.model}`
      : chosenProvider.provider;

    const basePrompt = buildNamingExtractionPrompt({
      target: rule.target,
      language: rule.language,
      requiredSlots,
      extraInstructions: rule.extraInstructions,
      promptText: params.promptText,
      projectName: params.projectName,
      branch: params.branch,
      issueText: params.issueText,
      prTitle: params.prTitle,
      ownerName: params.ownerName,
      teamId: params.teamId,
      role: params.role,
    });
    const normalizedProv = chosenProvider.provider.trim().toLowerCase();
    const baseProvider = normalizedProv.split("/")[0] ?? normalizedProv;
    // Providers without `prompt.output_schema` support (e.g. antigravity or cached failures)
    // omit outputSchema so `parseStructuredSemanticSlots` parses JSON directly from assistant text.
    const supportsOutputSchema = !this.providersWithoutOutputSchema.has(baseProvider);
    const outputSchema = supportsOutputSchema ? buildNamingOutputSchema(requiredSlots) : undefined;

    type CreatedNamingHandle = {
      id?: string;
      workspaceId?: string | null;
      archivedAt?: string | null;
      refresh?: () => Promise<{
        agent?: { workspaceId?: string | null; archivedAt?: string | null } | null;
      } | null>;
      archive?: () => Promise<unknown>;
      waitForFinish: (timeoutMs?: number) => Promise<{
        status: string;
        lastMessage?: string | null;
        error?: string | null;
      }>;
    };

    const runNamingAttempt = async (schemaToUse?: Record<string, unknown>) => {
      const internalAgentId = crypto.randomUUID();
      this.registerInternalAgent(internalAgentId);
      const effectivePrompt = schemaToUse
        ? basePrompt
        : `${basePrompt}\n- Output ONLY a single valid JSON object with those keys (no commentary).`;
      const sharedAgentOpts = {
        agentId: internalAgentId,
        config: {
          provider: providerSpec,
          ...(chosenProvider.thinkingOptionId
            ? { thinkingOptionId: chosenProvider.thinkingOptionId }
            : {}),
        },
        prompt: effectivePrompt,
        background: true,
        autoArchive: true,
        ...(schemaToUse ? { outputSchema: schemaToUse } : {}),
        labels: {
          [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_NAMING_VALUE,
        },
        metadata: {
          [TEAM_COLLAB_INTERNAL_META_KEY]: TEAM_COLLAB_INTERNAL_NAMING_VALUE,
        },
      };

      let handle: CreatedNamingHandle | null = null;
      try {
        if (hasWsAgentCreate && wsAgents?.create) {
          try {
            handle = (await wsAgents.create(sharedAgentOpts)) as CreatedNamingHandle;
          } catch (wsErr) {
            const msg = wsErr instanceof Error ? wsErr.message : String(wsErr);
            if (msg.includes("has no available directory") && safeCwd && paseo?.agents?.create) {
              handle = (await paseo.agents.create({
                ...sharedAgentOpts,
                cwd: safeCwd,
              })) as CreatedNamingHandle;
            } else {
              throw wsErr;
            }
          }
        } else if (paseo?.agents?.create && safeCwd) {
          handle = (await paseo.agents.create({
            ...sharedAgentOpts,
            cwd: safeCwd,
          })) as CreatedNamingHandle;
        } else {
          throw new Error("unsafe_or_missing_cwd");
        }
        return await handle.waitForFinish(this.llmTimeoutMs);
      } finally {
        if (paseo) {
          const createdAgentId = asNonEmptyString(handle?.id) ?? internalAgentId;
          if (createdAgentId !== internalAgentId) {
            this.registerInternalAgent(createdAgentId);
          }
          await this.cleanupInternalNamingResources({
            paseo,
            agentId: createdAgentId,
            handle,
            sourceWorkspaceId,
          });
        }
      }
    };

    try {
      return await this.withLlmConcurrencyLimit(async () => {
        let result: Awaited<ReturnType<typeof runNamingAttempt>>;
        let retriedWithoutSchema = false;
        try {
          result = await runNamingAttempt(outputSchema);
        } catch (attemptError) {
          if (outputSchema && isUnsupportedOutputSchemaError(attemptError)) {
            this.providersWithoutOutputSchema.add(baseProvider);
            retriedWithoutSchema = true;
            result = await runNamingAttempt(undefined);
          } else {
            throw attemptError;
          }
        }
        if (
          !retriedWithoutSchema &&
          outputSchema &&
          result.status !== "idle" &&
          isUnsupportedOutputSchemaError(result.error)
        ) {
          this.providersWithoutOutputSchema.add(baseProvider);
          result = await runNamingAttempt(undefined);
        }
        if (result.status !== "idle") {
          return {
            slots: fallback,
            sourceKind: "fallback",
            modelUsed: providerSpec,
            degradedReason: result.error ?? `llm_status_${result.status}`,
          };
        }

        const parsed = parseStructuredSemanticSlots(result.lastMessage, requiredSlots);
        if (!parsed) {
          return {
            slots: fallback,
            sourceKind: "fallback",
            modelUsed: providerSpec,
            degradedReason: "invalid_structured_output",
          };
        }

        return {
          slots: parsed,
          sourceKind: "llm",
          modelUsed: providerSpec,
          degradedReason: null,
        };
      });
    } catch (error) {
      return {
        slots: fallback,
        sourceKind: "fallback",
        modelUsed: providerSpec,
        degradedReason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async previewNaming(
    input: TeamCollabNamingPreviewInput,
    paseo: PaseoApiType | null | undefined,
  ): Promise<TeamCollabNamingPreviewOutput> {
    const startMs = this.now();
    const settings = input.settingsDraft ?? this.getNamingSettings();
    const rule = resolveEffectiveNamingRule(
      settings,
      input.target,
      {
        projectId: input.projectId,
        projectName: input.projectName,
        rootPath: input.rootPath,
      },
      { ignoreHostEnabled: true, ignoreTargetEnabled: true },
    );

    const owner: WorkspaceOwnerMetadata | null = input.ownerId
      ? {
          id: input.ownerId,
          name: input.ownerName?.trim() || input.ownerId,
          email: `${input.ownerId}@local`,
          kind: "member",
          assignedAt: new Date(this.now()).toISOString(),
        }
      : null;

    const deterministicValues = this.buildDeterministicValues({
      owner,
      pendingTeamId: input.teamId ?? null,
      projectName: input.projectName ?? null,
      branch: input.branch ?? null,
      issueText: input.issueText ?? null,
      role: input.role ?? null,
    });

    const extraction = extractTemplateVariables(rule.template);
    if (!extraction.requiresLlm) {
      const title = renderNamingTemplate(rule.template, deterministicValues, input.target);
      return {
        title,
        slots: {},
        sourceKind: "deterministic",
        usedLlm: false,
        modelUsed: null,
        durationMs: Math.max(0, this.now() - startMs),
        degradedReason: null,
      };
    }

    const safePreviewCwd = await this.resolveSafeNamingCwd(paseo, {
      preferredRoots: [input.rootPath],
      projectId: input.projectId,
      projectName: input.projectName,
      allowAnyRegisteredProject: true,
    });
    const llmRes = await this.extractSemanticSlotsViaLlm({
      paseo,
      rule,
      requiredSlots: extraction.semanticSlots,
      cwd: safePreviewCwd,
      promptText: input.prompt,
      projectName: input.projectName,
      branch: input.branch,
      issueText: input.issueText,
      ownerName: owner?.name ?? null,
      teamId: this.resolveTeamSlugForOwner(owner, input.teamId ?? null),
      role: input.role,
    });

    const title = renderNamingTemplate(
      rule.template,
      { ...deterministicValues, ...llmRes.slots },
      input.target,
    );

    return {
      title,
      slots: llmRes.slots,
      sourceKind: llmRes.sourceKind,
      usedLlm: true,
      modelUsed: llmRes.modelUsed,
      durationMs: Math.max(0, this.now() - startMs),
      degradedReason: llmRes.degradedReason,
    };
  }

  private cancelWorkspaceRaceGuard(workspaceId: string): void {
    const existing = this.raceGuardsByWorkspaceId.get(workspaceId);
    if (!existing) return;
    for (const timer of existing.timers) {
      this.clearTimer(timer);
    }
    this.raceGuardsByWorkspaceId.delete(workspaceId);
  }

  private isWithinRaceGuardWindow(workspaceId: string): boolean {
    const entry = this.raceGuardsByWorkspaceId.get(workspaceId);
    if (!entry) return false;
    return this.now() - entry.startedAtMs <= this.raceGuardWindowMs;
  }

  private scheduleWorkspaceRaceGuard(
    workspaceId: string,
    expectedTitle: string,
    paseo: PaseoApiType | null | undefined,
  ): void {
    this.cancelWorkspaceRaceGuard(workspaceId);
    if (this.disposed || !paseo?.workspaces?.ref || this.raceGuardProbeDelaysMs.length === 0) {
      return;
    }

    const entry: RaceGuardEntry = {
      expectedTitle,
      startedAtMs: this.now(),
      correctionsUsed: 0,
      timers: [],
    };
    this.raceGuardsByWorkspaceId.set(workspaceId, entry);

    for (const delayMs of this.raceGuardProbeDelaysMs) {
      const timer = this.setTimer(() => {
        if (this.disposed || this.raceGuardsByWorkspaceId.get(workspaceId) !== entry) {
          return;
        }
        void this.verifyWorkspaceRaceGuard(workspaceId, entry, paseo);
      }, delayMs);
      if (typeof (timer as { unref?: () => void })?.unref === "function") {
        (timer as { unref: () => void }).unref();
      }
      entry.timers.push(timer);
    }
  }

  private async verifyWorkspaceRaceGuard(
    workspaceId: string,
    entry: RaceGuardEntry,
    paseo: PaseoApiType,
  ): Promise<void> {
    if (this.disposed || this.raceGuardsByWorkspaceId.get(workspaceId) !== entry) {
      return;
    }
    try {
      await this.runWorkspaceMutation(workspaceId, async () => {
        if (this.disposed || this.raceGuardsByWorkspaceId.get(workspaceId) !== entry) {
          return;
        }
        const handle = paseo.workspaces.ref(workspaceId);
        const snap = (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
        if (!snap || snap.archivingAt) {
          this.cancelWorkspaceRaceGuard(workspaceId);
          return;
        }
        const naming = parseEntityNamingMetadata(snap.metadata);
        if (naming?.locked) {
          this.cancelWorkspaceRaceGuard(workspaceId);
          return;
        }
        const currentTitle = asNonEmptyString(snap.title);
        if (!currentTitle || currentTitle === entry.expectedTitle) {
          return;
        }
        const withinWindow = this.now() - entry.startedAtMs <= this.raceGuardWindowMs;
        if (withinWindow && entry.correctionsUsed < this.maxRaceCorrections) {
          entry.correctionsUsed += 1;
          await handle.setTitle(entry.expectedTitle);
          this.onWorkspaceMutated?.(workspaceId);
          return;
        }
        this.cancelWorkspaceRaceGuard(workspaceId);
      });
    } catch {
      // Ignore transient guard lookup errors
    }
  }

  handleWorkspaceCreateBefore(
    payload: PluginHookPayload<"workspace.create.before">,
    _context: PluginHookContext,
  ): PluginHookResult<"workspace.create.before"> | void {
    const request = payload.request;
    const settings = this.getNamingSettings();

    const sourceRec = request.source as Record<string, unknown>;
    const cwd =
      request.source.kind === "directory" ? request.source.path : asNonEmptyString(sourceRec.cwd);
    const projectId = asNonEmptyString(sourceRec.projectId);
    const projectName = cwd ? path.basename(cwd) : null;
    const branch = asNonEmptyString(sourceRec.branchName) ?? asNonEmptyString(sourceRec.refName);

    const attachmentHints = extractAttachmentsHints(
      (request.agent as { attachments?: unknown } | undefined)?.attachments,
    );
    const prompt =
      asNonEmptyString(request.firstAgentContext?.prompt) ??
      asNonEmptyString(
        (request.agent as { initialPrompt?: unknown; prompt?: unknown } | undefined)?.initialPrompt,
      ) ??
      asNonEmptyString((request.agent as { prompt?: unknown } | undefined)?.prompt);
    const explicitTitle = asNonEmptyString(request.title);
    const issueText =
      attachmentHints.issueText ??
      extractIssueFromText(attachmentHints.prTitle ?? explicitTitle, branch);

    const registerPendingSourceContext = (): string | null => {
      if (!cwd && !projectId && !prompt && !issueText && !attachmentHints.prTitle) {
        return null;
      }
      this.prunePendingMaps();
      const pendingCtx: PendingWorkspaceCreationContext = {
        prompt,
        issueText,
        prTitle: attachmentHints.prTitle,
        branch,
        projectId,
        projectName,
        rootPath: cwd,
        createdAtMs: this.now(),
      };
      const pendingToken = crypto.randomUUID();
      this.pendingWsCreationsByToken.set(pendingToken, pendingCtx);
      const wsId = asNonEmptyString(request.workspaceId);
      if (wsId) {
        this.pendingWsCreationsById.set(wsId, pendingCtx);
      }
      if (cwd) {
        this.pendingWsCreationsByCwd.set(normalizePath(cwd), pendingCtx);
      }
      return pendingToken;
    };

    const isExplicitUserTitle =
      Boolean(explicitTitle) && !isPromptDerivedDefaultTitle(explicitTitle, prompt);
    const rule = resolveEffectiveNamingRule(settings, "workspace", {
      projectId,
      projectName,
      rootPath: cwd,
    });
    const mayMatchWorkspaceOverride = settings.projectOverrides.length > 0 && !projectId && !cwd;

    if (isExplicitUserTitle && explicitTitle && (rule.enabled || mayMatchWorkspaceOverride)) {
      const lockMeta: EntityNamingMetadata = {
        status: "manual_locked",
        locked: true,
        lockedReason: "explicit_create",
        appliedTitle: explicitTitle,
        namedAt: new Date(this.now()).toISOString(),
      };
      const pendingToken =
        settings.enabled || settings.projectOverrides.length > 0
          ? registerPendingSourceContext()
          : null;
      return {
        ...request,
        metadata: {
          ...request.metadata,
          [TEAM_COLLAB_NAMING_META_KEY]: lockMeta,
          ...(pendingToken ? { [PENDING_CREATION_TOKEN_META_KEY]: pendingToken } : {}),
        },
      };
    }

    if (!rule.enabled) {
      const pendingToken =
        settings.enabled || settings.projectOverrides.length > 0
          ? registerPendingSourceContext()
          : null;
      if (pendingToken) {
        return {
          ...request,
          metadata: {
            ...request.metadata,
            [PENDING_CREATION_TOKEN_META_KEY]: pendingToken,
          },
        };
      }
      return;
    }

    const extraction = extractTemplateVariables(rule.template);
    const owner =
      parseWorkspaceOwnerMetadata(request.metadata) ??
      parseWorkspaceOwnerMetadata(request.agent?.metadata);
    const pendingTeam = parseWorkspacePendingTeamMetadata(request.metadata);

    if (!extraction.requiresLlm) {
      const deterministicValues = this.buildDeterministicValues({
        owner,
        pendingTeamId: pendingTeam?.teamId ?? null,
        projectName,
        branch,
        issueText,
      });
      const rendered = renderNamingTemplate(rule.template, deterministicValues, "workspace");
      const pendingToken = registerPendingSourceContext();
      if (rendered) {
        const meta: EntityNamingMetadata = {
          status: "named",
          locked: false,
          appliedTitle: rendered,
          ruleDigest: computeRuleDigest(rule),
          slots: {},
          sourceKind: "deterministic",
          namedAt: new Date(this.now()).toISOString(),
        };
        return {
          ...request,
          title: rendered,
          metadata: {
            ...request.metadata,
            [TEAM_COLLAB_NAMING_META_KEY]: meta,
            ...(pendingToken ? { [PENDING_CREATION_TOKEN_META_KEY]: pendingToken } : {}),
          },
        };
      }
      if (pendingToken) {
        return {
          ...request,
          metadata: {
            ...request.metadata,
            [PENDING_CREATION_TOKEN_META_KEY]: pendingToken,
          },
        };
      }
      return;
    }

    const pendingToken = registerPendingSourceContext();
    if (pendingToken) {
      return {
        ...request,
        metadata: {
          ...request.metadata,
          [PENDING_CREATION_TOKEN_META_KEY]: pendingToken,
        },
      };
    }
  }

  handleWorkspaceCreateAfter(
    payload: PluginHookPayload<"workspace.create.after">,
    context: PluginHookContext,
  ): void {
    const ws = payload.workspace;
    if (!ws?.id) return;

    const pendingToken = asNonEmptyString(ws.metadata?.[PENDING_CREATION_TOKEN_META_KEY]);
    const pending =
      (pendingToken ? this.pendingWsCreationsByToken.get(pendingToken) : undefined) ??
      this.pendingWsCreationsById.get(ws.id) ??
      (ws.cwd ? this.pendingWsCreationsByCwd.get(normalizePath(ws.cwd)) : undefined);
    if (pendingToken) {
      this.pendingWsCreationsByToken.delete(pendingToken);
    }
    this.pendingWsCreationsById.delete(ws.id);
    if (ws.cwd) {
      this.pendingWsCreationsByCwd.delete(normalizePath(ws.cwd));
    }
    if (pending?.rootPath) {
      this.pendingWsCreationsByCwd.delete(normalizePath(pending.rootPath));
    }

    const effectiveProjectId = ws.projectId ?? pending?.projectId ?? null;
    const hasAuthoritativeRoot = Boolean(pending?.rootPath);
    const effectiveRootPath = pending?.rootPath ?? ws.cwd ?? null;
    const effectiveProjectName =
      pending?.projectName ?? (effectiveRootPath ? path.basename(effectiveRootPath) : null);
    this.rememberWorkspaceProject(ws.id, {
      projectId: effectiveProjectId,
      projectName: effectiveProjectName,
      rootPath: effectiveRootPath,
      hasAuthoritativeProjectInfo: hasAuthoritativeRoot,
      initialPrompt: pending?.prompt ?? null,
    });

    const clearPendingTokenMeta = () => {
      if (pendingToken) {
        void context.paseo?.workspaces
          ?.ref?.(ws.id)
          ?.setMetadata?.({ [PENDING_CREATION_TOKEN_META_KEY]: null })
          .catch(() => undefined);
      }
    };

    const existingMeta = parseEntityNamingMetadata(ws.metadata);
    if (existingMeta?.locked) {
      clearPendingTokenMeta();
      return;
    }
    if (isAlreadyAutoNamed(existingMeta) && existingMeta?.appliedTitle) {
      clearPendingTokenMeta();
      if (existingMeta.status === "named") {
        // Deterministic title applied in create.before; protect against async native overwrite
        this.scheduleWorkspaceRaceGuard(ws.id, existingMeta.appliedTitle, context.paseo);
      }
      return;
    }

    const settings = this.getNamingSettings();
    const rule = resolveEffectiveNamingRule(settings, "workspace", {
      projectId: effectiveProjectId,
      projectName: effectiveProjectName,
      rootPath: effectiveRootPath,
    });
    if (!rule.enabled) {
      clearPendingTokenMeta();
      return;
    }

    const hasContext = Boolean(pending?.prompt || pending?.issueText || pending?.prTitle);
    if (!hasContext) {
      clearPendingTokenMeta();
      return;
    }

    void this.applyWorkspaceNaming(ws.id, context.paseo, {
      prompt: pending?.prompt ?? null,
      issueText: pending?.issueText ?? null,
      prTitle: pending?.prTitle ?? null,
      forceOverwriteLocked: false,
      unlock: false,
      skipIfAlreadyNamed: true,
    }).then(
      (res) => {
        if (!res.applied) {
          clearPendingTokenMeta();
        }
      },
      () => {
        clearPendingTokenMeta();
      },
    );
  }

  handleWorkspaceArchiveAfter(workspaceId: string): void {
    this.cancelWorkspaceRaceGuard(workspaceId);
    this.pendingWsCreationsById.delete(workspaceId);
    this.workspaceProjectCache.delete(workspaceId);
  }

  handleAgentCreateBefore(
    payload: PluginHookPayload<"agent.create.before">,
    _context: PluginHookContext,
  ): PluginHookResult<"agent.create.before"> | void {
    const { request } = payload;
    const requestRecord = request as Record<string, unknown>;
    const agentId = asNonEmptyString(requestRecord.agentId);
    const requestLabels =
      requestRecord.labels && typeof requestRecord.labels === "object"
        ? (requestRecord.labels as Record<string, unknown>)
        : null;

    if (
      requestRecord.background === true ||
      requestRecord.internal === true ||
      this.isInternalAgent({ id: agentId, labels: requestLabels, metadata: request.metadata })
    ) {
      if (agentId) {
        this.registerInternalAgent(agentId);
      }
      return;
    }

    const explicitTitle = asNonEmptyString(request.config?.title);
    const settings = this.getNamingSettings();
    const cwd = asNonEmptyString(request.config?.cwd);
    const cachedWsProject = request.workspaceId
      ? this.workspaceProjectCache.get(request.workspaceId)
      : undefined;
    const projectId = cachedWsProject?.projectId ?? null;
    const rootPath = cachedWsProject?.rootPath ?? cwd;
    const projectName = cachedWsProject?.projectName ?? (rootPath ? path.basename(rootPath) : null);
    const rule = resolveEffectiveNamingRule(settings, "agent", {
      projectId,
      rootPath,
      projectName,
    });

    const parentAgentId =
      asNonEmptyString(requestRecord.parentAgentId) ??
      asNonEmptyString(requestRecord.callerAgentId) ??
      asNonEmptyString(requestLabels?.["paseo.parent-agent-id"]);
    const mayMatchProjectOverride =
      settings.projectOverrides.length > 0 &&
      !cachedWsProject?.hasAuthoritativeProjectInfo &&
      Boolean(request.workspaceId);

    if (!rule.enabled && !mayMatchProjectOverride) {
      return;
    }
    if (parentAgentId && !rule.includeSubagents && !mayMatchProjectOverride) {
      return;
    }

    const prompt =
      asNonEmptyString(requestRecord.initialPrompt) ??
      asNonEmptyString(requestRecord.prompt) ??
      cachedWsProject?.initialPrompt ??
      (request.workspaceId
        ? (this.pendingWsCreationsById.get(request.workspaceId)?.prompt ?? null)
        : null) ??
      (cwd ? (this.pendingWsCreationsByCwd.get(normalizePath(cwd))?.prompt ?? null) : null);

    if (explicitTitle && !isPromptDerivedDefaultTitle(explicitTitle, prompt)) {
      const lockMeta: EntityNamingMetadata = {
        status: "manual_locked",
        locked: true,
        lockedReason: "explicit_create",
        appliedTitle: explicitTitle,
        namedAt: new Date(this.now()).toISOString(),
      };
      return {
        ...request,
        metadata: {
          ...request.metadata,
          [TEAM_COLLAB_NAMING_META_KEY]: lockMeta,
        },
      };
    }

    const harness = extractAgentHarnessSnapshot(request.metadata);
    const role = harness?.role ?? asNonEmptyString(requestLabels?.role) ?? null;
    const extraction = extractTemplateVariables(rule.template);

    if (
      rule.enabled &&
      (!parentAgentId || rule.includeSubagents) &&
      !extraction.requiresLlm &&
      !mayMatchProjectOverride
    ) {
      const owner = parseWorkspaceOwnerMetadata(request.metadata);
      const deterministicValues = this.buildDeterministicValues({
        owner,
        projectName,
        role,
      });
      const rendered = renderNamingTemplate(rule.template, deterministicValues, "agent");
      if (rendered) {
        const meta: EntityNamingMetadata = {
          status: "named",
          locked: false,
          appliedTitle: rendered,
          ruleDigest: computeRuleDigest(rule),
          slots: {},
          sourceKind: "deterministic",
          delivery: "native_sdk",
          namedAt: new Date(this.now()).toISOString(),
        };
        return {
          ...request,
          config: {
            ...request.config,
            title: rendered,
          },
          metadata: {
            ...request.metadata,
            [TEAM_COLLAB_NAMING_META_KEY]: meta,
          },
        };
      }
      return;
    }

    if (prompt || mayMatchProjectOverride) {
      this.prunePendingMaps();
      const pendingCtx: PendingAgentCreationContext = {
        prompt,
        workspaceId: request.workspaceId ?? null,
        cwd,
        role,
        createdAtMs: this.now(),
      };
      if (agentId) {
        this.pendingAgentCreationsById.set(agentId, pendingCtx);
      }
      if (cwd) {
        this.pendingAgentCreationsByCwd.set(normalizePath(cwd), pendingCtx);
      }
    }
  }

  handleAgentCreateAfter(
    payload: PluginHookPayload<"agent.create.after">,
    context: PluginHookContext,
  ): void {
    const agent = payload.agent;
    if (!agent?.id) return;
    if (agent.background || this.isInternalAgent({ id: agent.id, metadata: agent.metadata })) {
      return;
    }

    const pending =
      this.pendingAgentCreationsById.get(agent.id) ??
      (agent.cwd ? this.pendingAgentCreationsByCwd.get(normalizePath(agent.cwd)) : undefined);
    this.pendingAgentCreationsById.delete(agent.id);
    if (agent.cwd) {
      this.pendingAgentCreationsByCwd.delete(normalizePath(agent.cwd));
    }

    const existingMeta = parseEntityNamingMetadata(agent.metadata);
    if (isAlreadyAutoNamed(existingMeta)) {
      return;
    }

    const settings = this.getNamingSettings();
    const cachedWsProject = agent.workspaceId
      ? this.workspaceProjectCache.get(agent.workspaceId)
      : undefined;
    const rootPath = cachedWsProject?.rootPath ?? agent.cwd;
    const projectName = cachedWsProject?.projectName ?? (rootPath ? path.basename(rootPath) : null);
    const rule = resolveEffectiveNamingRule(settings, "agent", {
      projectId: cachedWsProject?.projectId ?? null,
      rootPath,
      projectName,
    });
    const mayMatchProjectOverride =
      settings.projectOverrides.length > 0 &&
      !cachedWsProject?.hasAuthoritativeProjectInfo &&
      Boolean(agent.workspaceId);
    if (!rule.enabled && !mayMatchProjectOverride) {
      return;
    }
    if (agent.parentAgentId && !rule.includeSubagents && !mayMatchProjectOverride) {
      return;
    }

    const shouldApplyDeterministicWithOverride =
      mayMatchProjectOverride && Boolean(agent.workspaceId);
    if (pending?.prompt || shouldApplyDeterministicWithOverride) {
      void this.applyAgentNaming(agent.id, context.paseo, {
        prompt: pending?.prompt ?? null,
        forceOverwriteLocked: false,
        unlock: false,
        skipIfAlreadyNamed: true,
      });
    }
  }

  handleAgentTurnPrompt(params: {
    agent: {
      id: string;
      workspaceId: string | null;
      parentAgentId: string | null;
      cwd: string;
      title: string | null;
      background: boolean;
      metadata: Record<string, unknown>;
    };
    prompt: string | null;
    paseo: PaseoApiType | null | undefined;
  }): void {
    const { agent, prompt, paseo } = params;
    if (!agent?.id || agent.background || this.isInternalAgent(agent)) {
      return;
    }
    const cleanPrompt = asNonEmptyString(prompt);
    if (!cleanPrompt) {
      return;
    }

    const settings = this.getNamingSettings();
    if (!settings.enabled && settings.projectOverrides.length === 0) {
      return;
    }

    // 1. Trigger Workspace naming if blank-created and not yet named/locked/degraded.
    // applyWorkspaceNaming / maybeNameBlankWorkspaceOnTurn refreshes wsSnap to resolve projectOverrides accurately.
    if (agent.workspaceId) {
      void this.maybeNameBlankWorkspaceOnTurn(agent.workspaceId, cleanPrompt, paseo);
    }

    // 2. Trigger Agent naming if blank-created and not yet named/locked/degraded.
    const agentNaming = parseEntityNamingMetadata(agent.metadata);
    if (!isAlreadyAutoNamed(agentNaming)) {
      const cachedWsProject = agent.workspaceId
        ? this.workspaceProjectCache.get(agent.workspaceId)
        : undefined;
      const rootPath = cachedWsProject?.rootPath ?? agent.cwd;
      const agRule = resolveEffectiveNamingRule(settings, "agent", {
        projectId: cachedWsProject?.projectId ?? null,
        rootPath,
        projectName: cachedWsProject?.projectName ?? (rootPath ? path.basename(rootPath) : null),
      });
      const mayMatchProjectOverride =
        settings.projectOverrides.length > 0 &&
        !cachedWsProject?.hasAuthoritativeProjectInfo &&
        Boolean(agent.workspaceId);
      if (
        (agRule.enabled && (!agent.parentAgentId || agRule.includeSubagents)) ||
        mayMatchProjectOverride
      ) {
        void this.applyAgentNaming(agent.id, paseo, {
          prompt: cleanPrompt,
          forceOverwriteLocked: false,
          unlock: false,
          skipIfAlreadyNamed: true,
        });
      }
    }
  }

  private async maybeNameBlankWorkspaceOnTurn(
    workspaceId: string,
    prompt: string,
    paseo: PaseoApiType | null | undefined,
  ): Promise<void> {
    if (!paseo?.workspaces?.ref) return;
    try {
      const handle = paseo.workspaces.ref(workspaceId);
      const snap = (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
      if (!snap || snap.archivingAt) return;
      this.rememberWorkspaceProject(workspaceId, {
        projectId: snap.projectId,
        projectName: snap.projectDisplayName,
        rootPath: snap.projectRootPath ?? snap.workspaceDirectory,
        hasAuthoritativeProjectInfo: Boolean(snap.projectRootPath),
      });
      const naming = parseEntityNamingMetadata(snap.metadata);
      if (isAlreadyAutoNamed(naming)) return;
      await this.applyWorkspaceNaming(workspaceId, paseo, {
        prompt,
        forceOverwriteLocked: false,
        unlock: false,
        skipIfAlreadyNamed: true,
      });
    } catch {
      // Ignore turn-triggered workspace lookup error
    }
  }

  async lockWorkspaceTitle(input: {
    workspaceId: string;
    locked: boolean;
    title?: string | null;
    reason?: NamingLockedReason;
    paseo: PaseoApiType | null | undefined;
  }): Promise<{ workspaceId: string; locked: boolean; naming: EntityNamingMetadata | null }> {
    const { workspaceId, locked, title, reason = "manual_rename", paseo } = input;
    if (!paseo?.workspaces?.ref) {
      throw new Error("Workspace API unavailable");
    }

    return this.runWorkspaceMutation(workspaceId, async () => {
      const handle = paseo.workspaces.ref(workspaceId);
      const snap = (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
      if (!snap) {
        throw new Error(`Workspace not found: ${workspaceId}`);
      }
      const existing = parseEntityNamingMetadata(snap.metadata);
      this.cancelWorkspaceRaceGuard(workspaceId);

      if (!locked) {
        await handle.setMetadata({
          [TEAM_COLLAB_NAMING_META_KEY]: null,
        });
        this.onWorkspaceMutated?.(workspaceId);
        return { workspaceId, locked: false, naming: null };
      }

      const nextMeta: EntityNamingMetadata = {
        status: "manual_locked",
        locked: true,
        lockedReason: reason,
        appliedTitle:
          asNonEmptyString(title) ?? asNonEmptyString(snap.title) ?? existing?.appliedTitle ?? null,
        ruleDigest: existing?.ruleDigest ?? null,
        slots: existing?.slots,
        sourceKind: existing?.sourceKind,
        namedAt: new Date(this.now()).toISOString(),
      };
      await handle.setMetadata({
        [TEAM_COLLAB_NAMING_META_KEY]: nextMeta,
      });
      this.onWorkspaceMutated?.(workspaceId);
      return { workspaceId, locked: true, naming: nextMeta };
    });
  }

  async syncWorkspaceOwnershipTitle(
    workspaceId: string,
    paseo: PaseoApiType | null | undefined,
  ): Promise<boolean> {
    if (!paseo?.workspaces?.ref) {
      return false;
    }

    return this.runWorkspaceMutation(workspaceId, async () => {
      const handle = paseo.workspaces.ref(workspaceId);
      const snap = (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
      if (!snap || snap.archivingAt) {
        return false;
      }

      const naming = parseEntityNamingMetadata(snap.metadata);
      if (!naming || naming.locked) {
        return false;
      }

      const settings = this.getNamingSettings();
      const projectName =
        asNonEmptyString(snap.projectDisplayName) ??
        (snap.projectRootPath ? path.basename(snap.projectRootPath) : null);
      const rule = resolveEffectiveNamingRule(settings, "workspace", {
        projectId: snap.projectId,
        projectName,
        rootPath: snap.projectRootPath ?? snap.workspaceDirectory,
      });

      if (!rule.enabled) {
        return false;
      }

      // Detect external manual rename outside the 45s native race guard window
      const currentTitle = asNonEmptyString(snap.title);
      if (
        naming.appliedTitle &&
        currentTitle &&
        currentTitle !== naming.appliedTitle &&
        !this.isWithinRaceGuardWindow(workspaceId)
      ) {
        const lockedMeta: EntityNamingMetadata = {
          ...naming,
          status: "manual_locked",
          locked: true,
          lockedReason: "external_rename",
          appliedTitle: currentTitle,
          namedAt: new Date(this.now()).toISOString(),
        };
        await handle.setMetadata({
          [TEAM_COLLAB_NAMING_META_KEY]: lockedMeta,
        });
        this.cancelWorkspaceRaceGuard(workspaceId);
        this.onWorkspaceMutated?.(workspaceId);
        return false;
      }

      const owner = parseWorkspaceOwnerMetadata(snap.metadata);
      const pendingTeam = parseWorkspacePendingTeamMetadata(snap.metadata);
      const branch = snap.gitRuntime?.currentBranch ?? null;
      const prTitle = snap.githubRuntime?.pullRequest?.title ?? null;
      const prNum = snap.githubRuntime?.pullRequest?.number;
      const issueText =
        (typeof prNum === "number" ? `#${prNum}` : null) ??
        extractIssueFromText(prTitle ?? currentTitle, branch);

      const nextValues = this.buildDeterministicValues({
        owner,
        pendingTeamId: pendingTeam?.teamId ?? null,
        projectName,
        branch,
        issueText,
      });

      const rerendered = rerenderTitleForOwnershipChange({
        template: rule.template,
        namingMeta: naming,
        nextValues,
        target: "workspace",
      });
      if (!rerendered || rerendered === currentTitle) {
        return false;
      }

      await handle.setTitle(rerendered);
      const updatedMeta: EntityNamingMetadata = {
        ...naming,
        appliedTitle: rerendered,
        ruleDigest: computeRuleDigest(rule),
        namedAt: new Date(this.now()).toISOString(),
      };
      await handle.setMetadata({
        [TEAM_COLLAB_NAMING_META_KEY]: updatedMeta,
      });
      if (this.isWithinRaceGuardWindow(workspaceId)) {
        this.scheduleWorkspaceRaceGuard(workspaceId, rerendered, paseo);
      }
      this.onWorkspaceMutated?.(workspaceId);
      return true;
    });
  }

  async applyWorkspaceNaming(
    workspaceId: string,
    paseo: PaseoApiType | null | undefined,
    options?: {
      prompt?: string | null;
      issueText?: string | null;
      prTitle?: string | null;
      forceOverwriteLocked?: boolean;
      unlock?: boolean;
      ignoreEnabledFlags?: boolean;
      skipIfAlreadyNamed?: boolean;
    },
  ): Promise<TeamCollabNamingApplyWorkspaceOutput> {
    if (!paseo?.workspaces?.ref) {
      return {
        workspaceId,
        applied: false,
        skippedReason: "workspace_api_unavailable",
        title: null,
        naming: null,
      };
    }

    const flightKey = `ws:${workspaceId}`;
    if (this.inFlightNamingKeys.has(flightKey)) {
      return {
        workspaceId,
        applied: false,
        skippedReason: "naming_in_flight",
        title: null,
        naming: null,
      };
    }

    this.inFlightNamingKeys.add(flightKey);
    try {
      const handle = paseo.workspaces.ref(workspaceId);
      const initialSnap =
        (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
      if (!initialSnap || initialSnap.archivingAt) {
        return {
          workspaceId,
          applied: false,
          skippedReason: "workspace_not_found",
          title: null,
          naming: null,
        };
      }

      const initialNaming = parseEntityNamingMetadata(initialSnap.metadata);
      if (initialNaming?.locked && !options?.forceOverwriteLocked) {
        return {
          workspaceId,
          applied: false,
          skippedReason: "manual_locked",
          title: initialSnap.title ?? initialNaming.appliedTitle ?? null,
          naming: initialNaming,
        };
      }
      if (options?.skipIfAlreadyNamed && isAlreadyAutoNamed(initialNaming)) {
        return {
          workspaceId,
          applied: false,
          skippedReason: "already_named",
          title: initialSnap.title ?? initialNaming?.appliedTitle ?? null,
          naming: initialNaming,
        };
      }

      const settings = this.getNamingSettings();
      const projectName =
        asNonEmptyString(initialSnap.projectDisplayName) ??
        (initialSnap.projectRootPath ? path.basename(initialSnap.projectRootPath) : null);
      this.rememberWorkspaceProject(workspaceId, {
        projectId: initialSnap.projectId,
        projectName,
        rootPath: initialSnap.projectRootPath ?? initialSnap.workspaceDirectory,
        hasAuthoritativeProjectInfo: Boolean(initialSnap.projectRootPath),
      });
      const rule = resolveEffectiveNamingRule(
        settings,
        "workspace",
        {
          projectId: initialSnap.projectId,
          projectName,
          rootPath: initialSnap.projectRootPath ?? initialSnap.workspaceDirectory,
        },
        options?.ignoreEnabledFlags
          ? { ignoreHostEnabled: true, ignoreTargetEnabled: true }
          : undefined,
      );

      if (!rule.enabled && !options?.ignoreEnabledFlags) {
        return {
          workspaceId,
          applied: false,
          skippedReason: "naming_disabled",
          title: initialSnap.title ?? null,
          naming: initialNaming,
        };
      }

      // Resolve prompt context from explicit option or latest workspace agent timeline if needed
      let promptText = asNonEmptyString(options?.prompt);
      const branch = initialSnap.gitRuntime?.currentBranch ?? null;
      const prTitle =
        asNonEmptyString(options?.prTitle) ??
        asNonEmptyString(initialSnap.githubRuntime?.pullRequest?.title);
      const prNum = initialSnap.githubRuntime?.pullRequest?.number;
      const issueText =
        asNonEmptyString(options?.issueText) ??
        (typeof prNum === "number" ? `#${prNum}` : null) ??
        extractIssueFromText(prTitle ?? initialSnap.title ?? initialSnap.name, branch);

      const extraction = extractTemplateVariables(rule.template);
      if (extraction.requiresLlm && !promptText && !prTitle && !issueText) {
        promptText = await this.findWorkspacePromptContext(
          workspaceId,
          initialSnap.workspaceDirectory ?? initialSnap.projectRootPath,
          paseo,
        );
      }
      if (extraction.requiresLlm && !promptText && !prTitle && !issueText && !branch) {
        return {
          workspaceId,
          applied: false,
          skippedReason: "insufficient_context",
          title: initialSnap.title ?? null,
          naming: initialNaming,
        };
      }

      const owner = parseWorkspaceOwnerMetadata(initialSnap.metadata);
      const pendingTeam = parseWorkspacePendingTeamMetadata(initialSnap.metadata);
      const deterministicValues = this.buildDeterministicValues({
        owner,
        pendingTeamId: pendingTeam?.teamId ?? null,
        projectName,
        branch,
        issueText,
      });

      let slots: SemanticNamingSlotsValue = {};
      let sourceKind: NamingSourceKind = "deterministic";
      let degradedReason: string | null = null;

      if (extraction.requiresLlm) {
        const cachedWsProject = this.workspaceProjectCache.get(workspaceId);
        const safeWsCwd = await this.resolveSafeNamingCwd(paseo, {
          preferredRoots: [
            initialSnap.projectRootPath,
            cachedWsProject?.hasAuthoritativeProjectInfo ? cachedWsProject.rootPath : null,
          ],
          fallbackCwds: [
            initialSnap.workspaceKind !== "worktree" ? initialSnap.workspaceDirectory : null,
          ],
          projectId: initialSnap.projectId,
          projectName,
        });
        const llmRes = await this.extractSemanticSlotsViaLlm({
          paseo,
          rule,
          requiredSlots: extraction.semanticSlots,
          workspaceId,
          cwd: safeWsCwd,
          promptText: promptText ?? prTitle ?? issueText ?? initialSnap.title ?? initialSnap.name,
          projectName,
          branch,
          issueText,
          prTitle,
          ownerName: owner?.name ?? null,
          teamId: this.resolveTeamSlugForOwner(owner, pendingTeam?.teamId ?? null),
        });
        slots = llmRes.slots;
        sourceKind = llmRes.sourceKind;
        degradedReason = llmRes.degradedReason;
      }

      const renderedTitle = renderNamingTemplate(
        rule.template,
        { ...deterministicValues, ...slots },
        "workspace",
      );
      if (!renderedTitle) {
        return {
          workspaceId,
          applied: false,
          skippedReason: "empty_rendered_title",
          title: initialSnap.title ?? null,
          naming: initialNaming,
        };
      }

      return await this.runWorkspaceMutation(workspaceId, async () => {
        const latestSnap =
          (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
        if (!latestSnap || latestSnap.archivingAt) {
          return {
            workspaceId,
            applied: false,
            skippedReason: "workspace_not_found",
            title: null,
            naming: null,
          };
        }

        const latestNaming = parseEntityNamingMetadata(latestSnap.metadata);
        if (latestNaming?.locked && !options?.forceOverwriteLocked) {
          return {
            workspaceId,
            applied: false,
            skippedReason: "manual_locked",
            title: latestSnap.title ?? latestNaming.appliedTitle ?? null,
            naming: latestNaming,
          };
        }
        if (options?.skipIfAlreadyNamed && isAlreadyAutoNamed(latestNaming)) {
          return {
            workspaceId,
            applied: false,
            skippedReason: "already_named",
            title: latestSnap.title ?? latestNaming?.appliedTitle ?? null,
            naming: latestNaming,
          };
        }

        // Re-render once more inside mutex in case owner changed while LLM was running
        const latestOwner = parseWorkspaceOwnerMetadata(latestSnap.metadata);
        const latestPendingTeam = parseWorkspacePendingTeamMetadata(latestSnap.metadata);
        const finalDet = this.buildDeterministicValues({
          owner: latestOwner,
          pendingTeamId: latestPendingTeam?.teamId ?? null,
          projectName,
          branch: latestSnap.gitRuntime?.currentBranch ?? branch,
          issueText,
        });
        const finalTitle =
          renderNamingTemplate(rule.template, { ...finalDet, ...slots }, "workspace") ||
          renderedTitle;

        await handle.setTitle(finalTitle);

        const shouldStayLocked = Boolean(latestNaming?.locked) && options?.unlock === false;
        const resolvedStatus = sourceKind === "fallback" ? "degraded" : "named";
        const nextMeta: EntityNamingMetadata = {
          status: shouldStayLocked ? "manual_locked" : resolvedStatus,
          locked: shouldStayLocked,
          lockedReason: shouldStayLocked ? (latestNaming?.lockedReason ?? "manual_rename") : null,
          appliedTitle: finalTitle,
          ruleDigest: computeRuleDigest(rule),
          slots,
          sourceKind,
          degradedReason,
          namedAt: new Date(this.now()).toISOString(),
        };

        await handle.setMetadata({
          [TEAM_COLLAB_NAMING_META_KEY]: nextMeta,
          ...(latestSnap.metadata?.[PENDING_CREATION_TOKEN_META_KEY] !== undefined
            ? { [PENDING_CREATION_TOKEN_META_KEY]: null }
            : {}),
        });

        if (!shouldStayLocked) {
          this.scheduleWorkspaceRaceGuard(workspaceId, finalTitle, paseo);
        }
        this.onWorkspaceMutated?.(workspaceId);

        return {
          workspaceId,
          applied: true,
          skippedReason: null,
          title: finalTitle,
          naming: nextMeta,
        };
      });
    } finally {
      this.inFlightNamingKeys.delete(flightKey);
    }
  }

  private async findWorkspacePromptContext(
    workspaceId: string,
    workspaceCwd: string | null | undefined,
    paseo: PaseoApiType,
  ): Promise<string | null> {
    if (!paseo.agents?.list || !paseo.agents?.ref) {
      return null;
    }
    try {
      const normWsCwd = workspaceCwd ? normalizePath(workspaceCwd) : "";
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_AGENTS_LIST_PAGES; pageIndex += 1) {
        const listed = await paseo.agents.list(
          cursor ? { page: { limit: 200, cursor } } : { page: { limit: 200 } },
        );
        for (const entry of listed.entries ?? []) {
          const ag =
            (entry as { agent?: Record<string, unknown> }).agent ??
            (entry as Record<string, unknown>);
          if (!ag || typeof ag.id !== "string") continue;
          if (ag.archivedAt || ag.background || this.isInternalAgent(ag as { id: string }))
            continue;
          const agWsId = typeof ag.workspaceId === "string" ? ag.workspaceId : null;
          const agCwd = typeof ag.cwd === "string" ? ag.cwd : null;
          if (
            agWsId !== workspaceId &&
            (!normWsCwd || !agCwd || normalizePath(agCwd) !== normWsCwd)
          ) {
            continue;
          }
          const handle = paseo.agents.ref(ag.id);
          const tl = await handle.timeline
            ?.refetch?.({ direction: "tail", limit: 3, wholeTurns: true })
            .catch(() => null);
          const prompt = extractFirstPromptFromTimeline(tl);
          if (prompt) return prompt;
        }
        const nextCursor =
          listed.pageInfo?.hasMore && listed.pageInfo?.nextCursor
            ? listed.pageInfo.nextCursor
            : null;
        if (!nextCursor || nextCursor === cursor) {
          break;
        }
        cursor = nextCursor;
      }
    } catch {
      // Ignore fallback prompt lookup failure
    }
    return null;
  }

  private async deliverAgentTitle(
    agentId: string,
    title: string,
    paseo: PaseoApiType,
  ): Promise<NamingDeliveryChannel> {
    const safeTitle = title.slice(0, MAX_EXPLICIT_AGENT_TITLE_CHARS);
    const handle = paseo.agents.ref(agentId) as unknown as {
      setTitle?: (title: string) => Promise<unknown>;
      update?: (patch: { name?: string; title?: string }) => Promise<unknown>;
    };

    // Layer 1: Native SDK method if supported in current/future @getpaseo/client
    if (typeof handle?.setTitle === "function") {
      try {
        await handle.setTitle(safeTitle);
        return "native_sdk";
      } catch {
        // Fall through to Layer 2 CLI
      }
    } else if (typeof handle?.update === "function") {
      try {
        await handle.update({ name: safeTitle, title: safeTitle });
        return "native_sdk";
      } catch {
        // Fall through to Layer 2 CLI
      }
    }

    // Layer 2: Host paseo CLI via execFile (no shell; --name=... prevents leading-dash option injection)
    const cliPath = this.cliLocator();
    if (cliPath) {
      const sanitizedArg = sanitizeSingleLineValue(safeTitle) || safeTitle;
      const args: string[] = [];
      if (this.paseoHome) {
        args.push("--home", this.paseoHome);
      }
      args.push("agent", "update", agentId, `--name=${sanitizedArg}`);
      try {
        await this.cliExecFile(cliPath, args, {
          timeout: DEFAULT_CLI_TIMEOUT_MS,
          env: process.env,
        });
        return "cli";
      } catch {
        // Fall through to Layer 3 metadata-only fallback
      }
    }

    // Layer 3: Metadata-only fallback
    return "metadata_only";
  }

  async applyAgentNaming(
    agentId: string,
    paseo: PaseoApiType | null | undefined,
    options?: {
      prompt?: string | null;
      forceOverwriteLocked?: boolean;
      unlock?: boolean;
      ignoreEnabledFlags?: boolean;
      skipIfAlreadyNamed?: boolean;
    },
  ): Promise<TeamCollabNamingApplyAgentOutput> {
    if (!paseo?.agents?.ref) {
      return {
        agentId,
        applied: false,
        skippedReason: "agent_api_unavailable",
        title: null,
        delivery: null,
        naming: null,
      };
    }

    const flightKey = `ag:${agentId}`;
    if (this.inFlightNamingKeys.has(flightKey)) {
      return {
        agentId,
        applied: false,
        skippedReason: "naming_in_flight",
        title: null,
        delivery: null,
        naming: null,
      };
    }

    this.inFlightNamingKeys.add(flightKey);
    try {
      const handle = paseo.agents.ref(agentId);
      const refreshed = await handle.refresh?.().catch(() => null);
      const snap = refreshed?.agent ?? handle.current?.() ?? null;
      if (!snap || snap.archivedAt) {
        return {
          agentId,
          applied: false,
          skippedReason: "agent_not_found",
          title: null,
          delivery: null,
          naming: null,
        };
      }

      if (
        (snap as { background?: boolean }).background ||
        this.isInternalAgent({
          id: snap.id,
          labels: (snap as { labels?: Record<string, string> }).labels,
          metadata: snap.metadata,
        })
      ) {
        return {
          agentId,
          applied: false,
          skippedReason: "internal_or_background_agent",
          title: snap.title ?? null,
          delivery: null,
          naming: null,
        };
      }

      const initialNaming = parseEntityNamingMetadata(snap.metadata);
      if (initialNaming?.locked && !options?.forceOverwriteLocked) {
        return {
          agentId,
          applied: false,
          skippedReason: "manual_locked",
          title: resolveEffectiveAgentTitle(snap.title, snap.metadata),
          delivery: initialNaming.delivery ?? null,
          naming: initialNaming,
        };
      }
      if (options?.skipIfAlreadyNamed && isAlreadyAutoNamed(initialNaming)) {
        return {
          agentId,
          applied: false,
          skippedReason: "already_named",
          title: resolveEffectiveAgentTitle(snap.title, snap.metadata),
          delivery: initialNaming?.delivery ?? null,
          naming: initialNaming,
        };
      }

      let wsSnap: Record<string, unknown> | null = null;
      if (snap.workspaceId && paseo.workspaces?.ref) {
        const wsHandle = paseo.workspaces.ref(snap.workspaceId);
        wsSnap = ((await wsHandle.refresh?.().catch(() => null)) ??
          wsHandle.current?.() ??
          null) as Record<string, unknown> | null;
      }

      const settings = this.getNamingSettings();
      const wsProjectId = asNonEmptyString(wsSnap?.projectId);
      const wsProjectRootPath =
        asNonEmptyString(wsSnap?.projectRootPath) ??
        asNonEmptyString(wsSnap?.workspaceDirectory) ??
        snap.cwd;
      const projectName =
        asNonEmptyString(wsSnap?.projectDisplayName) ??
        asNonEmptyString(refreshed?.project?.projectName) ??
        (wsProjectRootPath ? path.basename(wsProjectRootPath) : null);
      if (snap.workspaceId && wsSnap) {
        this.rememberWorkspaceProject(snap.workspaceId, {
          projectId: wsProjectId,
          projectName,
          rootPath: wsProjectRootPath,
          hasAuthoritativeProjectInfo: Boolean(asNonEmptyString(wsSnap?.projectRootPath)),
        });
      }
      const rule = resolveEffectiveNamingRule(
        settings,
        "agent",
        {
          projectId: wsProjectId,
          projectName,
          rootPath: wsProjectRootPath,
        },
        options?.ignoreEnabledFlags
          ? { ignoreHostEnabled: true, ignoreTargetEnabled: true }
          : undefined,
      );

      if (!rule.enabled && !options?.ignoreEnabledFlags) {
        return {
          agentId,
          applied: false,
          skippedReason: "naming_disabled",
          title: resolveEffectiveAgentTitle(snap.title, snap.metadata),
          delivery: initialNaming?.delivery ?? null,
          naming: initialNaming,
        };
      }
      const snapLabels = (snap as { labels?: Record<string, string> }).labels;
      const snapParentAgentId =
        asNonEmptyString((snap as { parentAgentId?: unknown }).parentAgentId) ??
        asNonEmptyString(snapLabels?.["paseo.parent-agent-id"]);
      if (snapParentAgentId && !rule.includeSubagents && !options?.ignoreEnabledFlags) {
        return {
          agentId,
          applied: false,
          skippedReason: "subagent_excluded",
          title: resolveEffectiveAgentTitle(snap.title, snap.metadata),
          delivery: initialNaming?.delivery ?? null,
          naming: initialNaming,
        };
      }

      let promptText = asNonEmptyString(options?.prompt);
      const extraction = extractTemplateVariables(rule.template);
      if (extraction.requiresLlm && !promptText) {
        const tl = await handle.timeline
          ?.refetch?.({ direction: "tail", limit: 3, wholeTurns: true })
          .catch(() => null);
        promptText = extractFirstPromptFromTimeline(tl);
      }

      const owner =
        parseWorkspaceOwnerMetadata(wsSnap?.metadata) ?? parseWorkspaceOwnerMetadata(snap.metadata);
      const pendingTeam = parseWorkspacePendingTeamMetadata(wsSnap?.metadata);
      const harness = extractAgentHarnessSnapshot(snap.metadata);
      const labels = (snap as { labels?: Record<string, string> }).labels;
      const role = harness?.role ?? asNonEmptyString(labels?.role) ?? null;
      const branch =
        (wsSnap?.gitRuntime as { currentBranch?: string | null } | null)?.currentBranch ?? null;
      const issueText = extractIssueFromText(
        (wsSnap?.title as string | null) ?? snap.title,
        branch,
      );

      if (extraction.requiresLlm && !promptText && !issueText && !branch) {
        return {
          agentId,
          applied: false,
          skippedReason: "insufficient_context",
          title: resolveEffectiveAgentTitle(snap.title, snap.metadata),
          delivery: initialNaming?.delivery ?? null,
          naming: initialNaming,
        };
      }

      const deterministicValues = this.buildDeterministicValues({
        owner,
        pendingTeamId: pendingTeam?.teamId ?? null,
        projectName,
        branch,
        issueText,
        role,
      });

      let slots: SemanticNamingSlotsValue = {};
      let sourceKind: NamingSourceKind = "deterministic";
      let degradedReason: string | null = null;

      if (extraction.requiresLlm) {
        const cachedWsProject = snap.workspaceId
          ? this.workspaceProjectCache.get(snap.workspaceId)
          : undefined;
        const checkout = refreshed?.project?.checkout;
        const isWorktreeWorkspace =
          (wsSnap?.workspaceKind as string | undefined) === "worktree" ||
          Boolean(checkout?.isPaseoOwnedWorktree);
        const safeAgentCwd = await this.resolveSafeNamingCwd(paseo, {
          preferredRoots: [
            asNonEmptyString(wsSnap?.projectRootPath),
            asNonEmptyString(checkout?.mainRepoRoot),
            cachedWsProject?.hasAuthoritativeProjectInfo ? cachedWsProject.rootPath : null,
          ],
          fallbackCwds: [
            checkout && !checkout.isPaseoOwnedWorktree ? asNonEmptyString(checkout.cwd) : null,
            !isWorktreeWorkspace ? asNonEmptyString(wsSnap?.workspaceDirectory) : null,
            !isWorktreeWorkspace ? asNonEmptyString(snap.cwd) : null,
          ],
          projectId: wsProjectId,
          projectName,
        });
        const llmRes = await this.extractSemanticSlotsViaLlm({
          paseo,
          rule,
          requiredSlots: extraction.semanticSlots,
          workspaceId: snap.workspaceId ?? null,
          cwd: safeAgentCwd,
          promptText: promptText ?? snap.title ?? issueText,
          projectName,
          branch,
          issueText,
          ownerName: owner?.name ?? null,
          teamId: this.resolveTeamSlugForOwner(owner, pendingTeam?.teamId ?? null),
          role,
        });
        slots = llmRes.slots;
        sourceKind = llmRes.sourceKind;
        degradedReason = llmRes.degradedReason;
      }

      const renderedTitle = renderNamingTemplate(
        rule.template,
        { ...deterministicValues, ...slots },
        "agent",
      );
      if (!renderedTitle) {
        return {
          agentId,
          applied: false,
          skippedReason: "empty_rendered_title",
          title: resolveEffectiveAgentTitle(snap.title, snap.metadata),
          delivery: initialNaming?.delivery ?? null,
          naming: initialNaming,
        };
      }

      return await this.runAgentMutation(agentId, async () => {
        const latestRefreshed = await handle.refresh?.().catch(() => null);
        const latestSnap = latestRefreshed?.agent ?? handle.current?.() ?? snap;
        const latestNaming = parseEntityNamingMetadata(latestSnap.metadata);
        if (latestNaming?.locked && !options?.forceOverwriteLocked) {
          return {
            agentId,
            applied: false,
            skippedReason: "manual_locked",
            title: resolveEffectiveAgentTitle(latestSnap.title, latestSnap.metadata),
            delivery: latestNaming.delivery ?? null,
            naming: latestNaming,
          };
        }
        if (options?.skipIfAlreadyNamed && isAlreadyAutoNamed(latestNaming)) {
          return {
            agentId,
            applied: false,
            skippedReason: "already_named",
            title: resolveEffectiveAgentTitle(latestSnap.title, latestSnap.metadata),
            delivery: latestNaming?.delivery ?? null,
            naming: latestNaming,
          };
        }
        const delivery = await this.deliverAgentTitle(agentId, renderedTitle, paseo);
        const shouldStayLocked = Boolean(latestNaming?.locked) && options?.unlock === false;
        const resolvedStatus = sourceKind === "fallback" ? "degraded" : "named";

        const nextMeta: EntityNamingMetadata = {
          status: shouldStayLocked ? "manual_locked" : resolvedStatus,
          locked: shouldStayLocked,
          lockedReason: shouldStayLocked ? (latestNaming?.lockedReason ?? "manual_rename") : null,
          appliedTitle: renderedTitle,
          ruleDigest: computeRuleDigest(rule),
          slots,
          sourceKind,
          delivery,
          displayTitle: delivery === "metadata_only" ? renderedTitle : null,
          degradedReason,
          namedAt: new Date(this.now()).toISOString(),
        };

        await handle.setMetadata({
          [TEAM_COLLAB_NAMING_META_KEY]: nextMeta,
        });

        return {
          agentId,
          applied: true,
          skippedReason: null,
          title: renderedTitle,
          delivery,
          naming: nextMeta,
        };
      });
    } finally {
      this.inFlightNamingKeys.delete(flightKey);
    }
  }

  async batchApplyWorkspaceNaming(params: {
    workspaceIds: readonly string[];
    forceOverwriteLocked: boolean;
    paseo: PaseoApiType | null | undefined;
  }): Promise<TeamCollabNamingBatchWorkspacesOutput> {
    const uniqueIds = Array.from(new Set(params.workspaceIds)).slice(0, 200);
    const results: TeamCollabNamingBatchWorkspacesOutput["results"] = [];
    let cursor = 0;
    const workerCount = Math.min(this.maxConcurrentLlmCalls, uniqueIds.length);

    const runWorker = async () => {
      while (cursor < uniqueIds.length) {
        const idx = cursor;
        cursor += 1;
        const workspaceId = uniqueIds[idx];
        if (!workspaceId) continue;

        try {
          const res = await this.applyWorkspaceNaming(workspaceId, params.paseo, {
            forceOverwriteLocked: params.forceOverwriteLocked,
            unlock: params.forceOverwriteLocked,
            ignoreEnabledFlags: true,
          });
          let status: BatchNamingWorkspaceStatus;
          if (res.applied) {
            status = res.naming?.status === "degraded" ? "degraded" : "named";
          } else if (res.skippedReason === "manual_locked") {
            status = "skipped_locked";
          } else if (
            res.skippedReason === "insufficient_context" ||
            res.skippedReason === "empty_rendered_title"
          ) {
            status = "skipped_empty";
          } else {
            status = "failed";
          }
          results[idx] = {
            workspaceId,
            status,
            title: res.title,
            error: res.applied ? null : res.skippedReason,
          };
        } catch (error) {
          results[idx] = {
            workspaceId,
            status: "failed",
            title: null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);

    let succeededCount = 0;
    let degradedCount = 0;
    let skippedLockedCount = 0;
    let skippedEmptyCount = 0;
    let failedCount = 0;

    for (const item of results) {
      if (!item) continue;
      if (item.status === "named") {
        succeededCount += 1;
      } else if (item.status === "degraded") {
        degradedCount += 1;
        succeededCount += 1;
      } else if (item.status === "skipped_locked") {
        skippedLockedCount += 1;
      } else if (item.status === "skipped_empty") {
        skippedEmptyCount += 1;
      } else {
        failedCount += 1;
      }
    }

    return {
      total: results.length,
      succeededCount,
      degradedCount,
      skippedLockedCount,
      skippedEmptyCount,
      failedCount,
      results,
    };
  }
}
