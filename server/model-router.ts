import fs from "node:fs";
import path from "node:path";
import {
  extractProviderModeCapabilities,
  extractProviderSnapshotEntries,
  findProviderModelOption,
  mapProviderSnapshotToCatalog,
  normalizeProviderModelOptions,
  type BotProviderCatalogEntry,
  type ProviderModeCapabilities,
  type RawHostProviderSnapshot,
} from "../shared/bot-model-picker.js";
import {
  bumpRoutingTier,
  cloneDefaultHostModelRoutingSettings,
  evaluateUnattendedChildModeGuard,
  formatRoutingDecisionSummary,
  getBotModePermissivenessRank,
  inferProviderFamily,
  isReadonlyModeCapability,
  matchRoutingScenario,
  NOOP_BUDGET_ROUTING_ADVISOR,
  RepoTeamCollabConfigSchema,
  resolveCatalogEntryTiers,
  resolveDefaultFirstByteTimeoutSec,
  resolveOrderedTierModels,
  resolveReadonlyModeCandidates,
  ROUTING_TIERS,
  splitBotProviderSpec,
  TEAM_COLLAB_ROUTING_META_KEY,
  type AgentRoutingMetadata,
  type BotDefinition,
  type BotRoutingPresetOverride,
  type BotUnattendedModeGuard,
  type BotWritePolicy,
  type BudgetRoutingAdvisor,
  type BudgetRoutingAdvisorDecision,
  type HostModelRoutingSettings,
  type RepoTeamCollabConfig,
  type ReviewMode,
  type RoutingCandidateSource,
  type RoutingCandidateTraceEntry,
  type RoutingCapabilityRequirement,
  type RoutingCatalogEntry,
  type RoutingFallbackCandidate,
  type RoutingLoadBalanceMode,
  type RoutingPreset,
  type RoutingReadonlyCapabilityLevel,
  type RoutingRiskLevel,
  type RoutingTier,
  type RoutingTierModels,
  type RoutingTriggerSource,
  type UnattendedChildModeGuardResult,
} from "../shared/contracts.js";
import {
  recommendModelPool,
  type PricingResolverLike,
  type RecommendModelPoolResult,
} from "./model-pool-recommender.js";
import {
  normalizeCircuitProviderKey,
  normalizeModelSpecKey,
  ProviderCircuitBreaker,
  resolveProviderHardLimitFromMap,
  type CandidateConcurrencySnapshot,
  type RoutingFailoverManager,
} from "./routing-failover.js";

const DEFAULT_SNAPSHOT_TTL_MS = 30_000;
const DEFAULT_SNAPSHOT_TIMEOUT_MS = 2_000;
const MAX_REPO_CONFIG_CACHE_ENTRIES = 200;
const MAX_REPO_WALK_DEPTH = 32;
const MAX_ACTIVE_ROUTING_ENTRIES = 500;
const MAX_LAZY_TOOL_CONFIG_CHARS = 128;
const MAX_GLOB_PATTERN_CHARS = 512;
const MAX_GLOB_TARGET_CHARS = 512;

const ROUTING_TIER_RANK: Readonly<Record<RoutingTier, number>> = {
  fast: 0,
  standard: 1,
  plan: 2,
  review: 2,
  max: 3,
};

const LAZY_TOOL_CONFIG_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export interface LazyToolConfigValidationResult {
  readonly ok: boolean;
  readonly value?: string;
  readonly error?: string;
}

/** Validates relative `LAZY_TOOL_CONFIG` identifiers/paths and rejects traversal or shell characters. */
export function sanitizeLazyToolConfig(
  raw: string | null | undefined,
): LazyToolConfigValidationResult {
  if (raw === null || raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "lazyToolConfig must be a string." };
  }
  // Reject control chars and null bytes before trimming.
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return { ok: false, error: "lazyToolConfig contains invalid control characters." };
    }
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "lazyToolConfig must not be empty." };
  }
  if (trimmed.length > MAX_LAZY_TOOL_CONFIG_CHARS) {
    return {
      ok: false,
      error: `lazyToolConfig exceeds ${MAX_LAZY_TOOL_CONFIG_CHARS} characters.`,
    };
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || trimmed.includes("\\")) {
    return { ok: false, error: "lazyToolConfig must be a relative POSIX path or name." };
  }
  if (trimmed.includes("..")) {
    return { ok: false, error: "lazyToolConfig must not contain '..'." };
  }
  if (!LAZY_TOOL_CONFIG_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: "lazyToolConfig contains disallowed characters or shell metacharacters.",
    };
  }
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { ok: false, error: "lazyToolConfig contains invalid path segments." };
  }
  return { ok: true, value: trimmed };
}

function normalizeRelativeMatchPath(raw: string): string | null {
  if (typeof raw !== "string" || raw.includes("\0")) {
    return null;
  }
  const cleaned = raw.replaceAll("\\", "/").trim().replace(/^\.\//, "").replace(/^\/+/, "");
  if (!cleaned) {
    return null;
  }
  const segments = cleaned.split("/");
  if (segments.some((seg) => seg === "..")) {
    return null;
  }
  return segments.filter((seg) => seg.length > 0 && seg !== ".").join("/");
}

type GlobToken =
  | { readonly kind: "globstar_dir" }
  | { readonly kind: "globstar" }
  | { readonly kind: "star" }
  | { readonly kind: "qmark" }
  | { readonly kind: "char"; readonly ch: string };

function tokenizeGlobPattern(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      let runLen = 1;
      while (i + runLen < pattern.length && pattern[i + runLen] === "*") {
        runLen += 1;
      }
      if (runLen >= 2) {
        if (pattern[i + runLen] === "/") {
          tokens.push({ kind: "globstar_dir" });
          i += runLen + 1;
        } else {
          tokens.push({ kind: "globstar" });
          i += runLen;
        }
      } else {
        tokens.push({ kind: "star" });
        i += 1;
      }
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
    } else {
      tokens.push({ kind: "char", ch });
      i += 1;
    }
  }
  return tokens;
}

function matchGlobTokens(tokens: readonly GlobToken[], target: string): boolean {
  const n = target.length;
  let prev = new Uint8Array(n + 1);
  prev[0] = 1;

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t]!;
    const next = new Uint8Array(n + 1);
    if (tok.kind === "char") {
      for (let j = 0; j < n; j += 1) {
        if (prev[j] && target[j] === tok.ch) {
          next[j + 1] = 1;
        }
      }
    } else if (tok.kind === "qmark") {
      for (let j = 0; j < n; j += 1) {
        if (prev[j] && target[j] !== "/") {
          next[j + 1] = 1;
        }
      }
    } else if (tok.kind === "star") {
      for (let j = 0; j <= n; j += 1) {
        if (prev[j]) {
          next[j] = 1;
        }
        if (j > 0 && next[j - 1] && target[j - 1] !== "/") {
          next[j] = 1;
        }
      }
    } else if (tok.kind === "globstar") {
      let seen = 0;
      for (let j = 0; j <= n; j += 1) {
        if (prev[j]) {
          seen = 1;
        }
        next[j] = seen;
      }
    } else {
      // globstar_dir matches zero or more directory prefixes ending in "/"
      let seen = 0;
      for (let j = 0; j <= n; j += 1) {
        if (prev[j]) {
          next[j] = 1;
          seen = 1;
        }
        if (j > 0 && seen && target[j - 1] === "/") {
          next[j] = 1;
        }
      }
    }
    prev = next;
  }

  return prev[n] === 1;
}

/** Matches target paths against repository `highRiskPaths` in linear/DP time, rejecting `..`, null bytes, and oversized inputs. */
export function matchesHighRiskPaths(
  targetPaths: readonly string[] | undefined,
  highRiskPaths: readonly string[] | undefined,
): string[] {
  if (!targetPaths?.length || !highRiskPaths?.length) {
    return [];
  }
  const normalizedPatterns: Array<{ norm: string; tokens: GlobToken[] | null }> = [];
  for (const rawPattern of highRiskPaths) {
    const norm = normalizeRelativeMatchPath(rawPattern);
    if (!norm || norm.length > MAX_GLOB_PATTERN_CHARS) continue;
    const isGlob = norm.includes("*") || norm.includes("?");
    normalizedPatterns.push({
      norm: norm.replace(/\/+$/, ""),
      tokens: isGlob ? tokenizeGlobPattern(norm) : null,
    });
  }
  if (normalizedPatterns.length === 0) {
    return [];
  }

  const matched: string[] = [];
  for (const rawTarget of targetPaths) {
    const normTarget = normalizeRelativeMatchPath(rawTarget);
    if (!normTarget || normTarget.length > MAX_GLOB_TARGET_CHARS) continue;
    const isHit = normalizedPatterns.some((pat) => {
      if (pat.tokens) {
        return matchGlobTokens(pat.tokens, normTarget);
      }
      return normTarget === pat.norm || normTarget.startsWith(`${pat.norm}/`);
    });
    if (isHit) {
      matched.push(rawTarget);
    }
  }
  return matched;
}

interface RepoConfigCacheEntry {
  repoRoot: string | null;
  configPath: string | null;
  mtimeMs: number | null;
  config: RepoTeamCollabConfig | null;
}

/** Loads `<repo>/.paseo/team-collab.json` walking up to `.git`, cached by `cwd + mtimeMs` (<= 200 entries). */
export class RepoTeamCollabConfigLoader {
  private readonly cache = new Map<string, RepoConfigCacheEntry>();
  private readCountForTest = 0;

  get fileReadCount(): number {
    return this.readCountForTest;
  }

  private findRepoRoot(startDir: string): string | null {
    let current = path.resolve(startDir);
    for (let depth = 0; depth < MAX_REPO_WALK_DEPTH; depth += 1) {
      const gitMarker = path.join(current, ".git");
      try {
        fs.lstatSync(gitMarker);
        return current;
      } catch {
        // Continue walking upward
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      current = parent;
    }
    return null;
  }

  private setCacheEntry(key: string, entry: RepoConfigCacheEntry): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= MAX_REPO_CONFIG_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, entry);
  }

  load(cwd: string | null | undefined): RepoTeamCollabConfig | null {
    if (!cwd || typeof cwd !== "string" || cwd.includes("\0")) {
      return null;
    }
    const normalizedCwd = path.resolve(cwd);
    const cached = this.cache.get(normalizedCwd);
    const repoRoot = cached?.repoRoot ?? this.findRepoRoot(normalizedCwd);
    if (!repoRoot) {
      this.setCacheEntry(normalizedCwd, {
        repoRoot: null,
        configPath: null,
        mtimeMs: null,
        config: null,
      });
      return null;
    }

    const configPath = path.join(repoRoot, ".paseo", "team-collab.json");
    let stat: fs.Stats | null = null;
    try {
      const lstat = fs.lstatSync(configPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        this.setCacheEntry(normalizedCwd, { repoRoot, configPath, mtimeMs: null, config: null });
        return null;
      }
      stat = lstat;
    } catch {
      this.setCacheEntry(normalizedCwd, { repoRoot, configPath, mtimeMs: null, config: null });
      return null;
    }

    if (cached && cached.configPath === configPath && cached.mtimeMs === stat.mtimeMs) {
      // Refresh LRU/FIFO insertion order
      this.setCacheEntry(normalizedCwd, cached);
      return cached.config;
    }

    try {
      this.readCountForTest += 1;
      const rawText = fs.readFileSync(configPath, "utf8");
      const rawJson = JSON.parse(rawText) as unknown;
      if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
        this.setCacheEntry(normalizedCwd, {
          repoRoot,
          configPath,
          mtimeMs: stat.mtimeMs,
          config: null,
        });
        return null;
      }
      const parsed = RepoTeamCollabConfigSchema.safeParse(rawJson);
      const config = parsed.success ? parsed.data : null;
      this.setCacheEntry(normalizedCwd, { repoRoot, configPath, mtimeMs: stat.mtimeMs, config });
      return config;
    } catch {
      this.setCacheEntry(normalizedCwd, {
        repoRoot,
        configPath,
        mtimeMs: stat.mtimeMs,
        config: null,
      });
      return null;
    }
  }

  clear(): void {
    this.cache.clear();
  }
}

export interface ProviderParamAdaptInput {
  readonly providerSpec: string;
  readonly requestedModeId?: string | null;
  readonly requestedThinkingOptionId?: string | null;
  readonly writePolicy: BotWritePolicy;
  readonly unattendedGuardAction: BotUnattendedModeGuard;
  readonly allowInteractiveOverride?: boolean;
  readonly readonly?: boolean;
  readonly catalog: readonly BotProviderCatalogEntry[];
  readonly modeCapabilities: ProviderModeCapabilities | null;
}

export interface ProviderParamAdaptResult {
  readonly providerSpec: string;
  readonly providerId: string;
  readonly modelId?: string;
  readonly modeId?: string;
  readonly modeCandidates: Array<string | undefined>;
  readonly modeStripped: boolean;
  readonly modeGuard: UnattendedChildModeGuardResult;
  readonly thinkingOptionId?: string;
  readonly thinkingStripped: boolean;
  readonly thinkingMappedFrom?: string;
}

/**
 * Resolves a provider's read-only enforcement level from explicit `providerReadonlySupport`
 * overrides first, then from host-reported snapshot modes. Returns `null` when modes are
 * unknown/empty or include interactive approval modes (e.g., `default`/`ask`).
 */
export function resolveProviderReadonlyCapability(
  providerSpec: string,
  providerReadonlySupport: Readonly<Record<string, RoutingReadonlyCapabilityLevel>> | undefined,
  modeCapabilities: ProviderModeCapabilities | null | undefined,
  context?: {
    readonly writePolicy?: BotWritePolicy;
    readonly unattendedGuardAction?: BotUnattendedModeGuard;
    readonly requestedModeId?: string | null;
  },
): RoutingReadonlyCapabilityLevel | null {
  const cleanSpec = providerSpec.trim();
  const providerId = splitBotProviderSpec(cleanSpec).provider ?? cleanSpec;
  if (providerReadonlySupport) {
    if (Object.prototype.hasOwnProperty.call(providerReadonlySupport, cleanSpec)) {
      return providerReadonlySupport[cleanSpec]!;
    }
    const specKey = normalizeModelSpecKey(cleanSpec);
    if (specKey) {
      for (const [rawKey, level] of Object.entries(providerReadonlySupport)) {
        if (normalizeModelSpecKey(rawKey) === specKey) {
          return level;
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(providerReadonlySupport, providerId)) {
      return providerReadonlySupport[providerId]!;
    }
    const provKey = normalizeCircuitProviderKey(providerId);
    if (provKey) {
      for (const [rawKey, level] of Object.entries(providerReadonlySupport)) {
        if (!rawKey.includes("/") && normalizeCircuitProviderKey(rawKey) === provKey) {
          return level;
        }
      }
    }
  }

  const modes = modeCapabilities?.modes;
  if (!Array.isArray(modes) || modes.length === 0) {
    return null;
  }
  if (modes.some((m) => isReadonlyModeCapability(m))) {
    return "native_readonly_mode";
  }
  const allUnattendedOrAuto = modes.every((m) => {
    if (m.isUnattended === true) {
      return true;
    }
    const rank = getBotModePermissivenessRank(m.id);
    return rank !== null && rank >= 3;
  });
  if (allUnattendedOrAuto) {
    return "prompt_only";
  }
  // Mixed-mode provider with no native read-only mode: if unattended coercion would promote
  // default/requested mode to a writable unattended mode, reject as prompt_only.
  const guardCheck = evaluateUnattendedChildModeGuard({
    writePolicy: context?.writePolicy ?? "safe-auto",
    guardAction: context?.unattendedGuardAction ?? "coerce",
    requestedModeId: context?.requestedModeId ?? null,
    capabilities: modeCapabilities,
    readonly: false,
  });
  if (guardCheck.outcome === "coerce" && guardCheck.effectiveModeId) {
    return "prompt_only";
  }
  return null;
}

/** Normalizes provider/model, strips unsupported `modeId` (e.g. `pi`), adapts `thinkingOptionId`, and enforces unattended/read-only mode guards. */
export function adaptProviderParams(input: ProviderParamAdaptInput): ProviderParamAdaptResult {
  const split = splitBotProviderSpec(input.providerSpec);
  const providerId = split.provider ?? input.providerSpec.trim();
  const modelId = split.model;
  const requestedModeId = input.requestedModeId?.trim() || null;
  const requestedThinking = input.requestedThinkingOptionId?.trim() || null;
  const isReadonly = input.readonly === true;

  const hasEmptyModes =
    Array.isArray(input.modeCapabilities?.modes) && input.modeCapabilities.modes.length === 0;

  let modeGuard: UnattendedChildModeGuardResult;
  let modeCandidates: Array<string | undefined>;
  let modeStripped = false;

  if (hasEmptyModes) {
    modeStripped = Boolean(requestedModeId);
    modeGuard = evaluateUnattendedChildModeGuard({
      writePolicy: input.writePolicy,
      guardAction: input.unattendedGuardAction,
      requestedModeId: null,
      capabilities: input.modeCapabilities,
      allowInteractiveOverride: input.allowInteractiveOverride,
      readonly: isReadonly,
    });
    modeCandidates = [undefined];
  } else {
    const readonlyCandidates = isReadonly
      ? resolveReadonlyModeCandidates(input.modeCapabilities)
      : [];
    const requestedCap = requestedModeId
      ? input.modeCapabilities?.modes?.find((m) => m.id === requestedModeId)
      : undefined;
    const requestedIsReadonly = Boolean(
      requestedModeId && isReadonlyModeCapability(requestedCap ?? { id: requestedModeId }),
    );
    const effectiveRequestedMode =
      isReadonly && !requestedIsReadonly && readonlyCandidates.length > 0
        ? readonlyCandidates[0]!
        : requestedModeId;

    modeGuard = evaluateUnattendedChildModeGuard({
      writePolicy: input.writePolicy,
      guardAction: input.unattendedGuardAction,
      requestedModeId: effectiveRequestedMode,
      capabilities: input.modeCapabilities,
      allowInteractiveOverride: input.allowInteractiveOverride,
      readonly: isReadonly,
    });
    if (isReadonly && (requestedIsReadonly || readonlyCandidates.length > 0)) {
      const preferredReadonly = effectiveRequestedMode ?? readonlyCandidates[0];
      // Do NOT append `undefined` fallback when enforcing read-only mode, otherwise
      // unsupported-mode retries would silently fall back to the provider's writable default mode.
      modeCandidates = [
        ...(preferredReadonly ? [preferredReadonly] : []),
        ...readonlyCandidates.filter((id) => id !== preferredReadonly),
      ];
    } else if (modeGuard.outcome === "coerce" && modeGuard.effectiveModeId) {
      modeCandidates = [
        modeGuard.effectiveModeId,
        ...modeGuard.candidates.filter((id) => id !== modeGuard.effectiveModeId),
        undefined,
      ];
    } else {
      modeCandidates = [effectiveRequestedMode ?? undefined];
    }
  }

  let effectiveThinking: string | undefined = requestedThinking ?? undefined;
  let thinkingStripped = false;
  let thinkingMappedFrom: string | undefined;

  if (requestedThinking && input.catalog.length > 0) {
    const provEntry = input.catalog.find((entry) => entry.provider === providerId);
    let modelOption = modelId ? findProviderModelOption(input.catalog, providerId, modelId) : null;
    if (!modelOption && !modelId && provEntry) {
      const options = normalizeProviderModelOptions(provEntry);
      modelOption =
        options.find((item) => item.isDefault && !item.legacy) ??
        options.find((item) => !item.legacy) ??
        options[0] ??
        null;
    }

    if (modelOption) {
      const thinkingOptions = modelOption.thinkingOptions ?? [];
      if (thinkingOptions.length === 0) {
        effectiveThinking = undefined;
        thinkingStripped = true;
      } else if (!thinkingOptions.some((opt) => opt.id === requestedThinking)) {
        const defaultId =
          (modelOption.defaultThinkingOptionId &&
          thinkingOptions.some((opt) => opt.id === modelOption.defaultThinkingOptionId)
            ? modelOption.defaultThinkingOptionId
            : null) ??
          thinkingOptions.find((opt) => opt.isDefault)?.id ??
          null;
        if (defaultId) {
          thinkingMappedFrom = requestedThinking;
          effectiveThinking = defaultId;
        } else {
          effectiveThinking = undefined;
          thinkingStripped = true;
        }
      }
    }
  }

  return {
    providerSpec: input.providerSpec.trim(),
    providerId,
    ...(modelId ? { modelId } : {}),
    ...(modeCandidates[0] ? { modeId: modeCandidates[0] } : {}),
    modeCandidates,
    modeStripped,
    modeGuard,
    ...(effectiveThinking ? { thinkingOptionId: effectiveThinking } : {}),
    thinkingStripped,
    ...(thinkingMappedFrom ? { thinkingMappedFrom } : {}),
  };
}

interface ProviderSnapshotCacheEntry {
  paseo: unknown;
  fetchedAtMs: number;
  catalog: BotProviderCatalogEntry[];
  modesByProvider: Map<string, ProviderModeCapabilities>;
}

async function withTimeoutResult<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ readonly timedOut: boolean; readonly value: T | null }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise).then(
        (value) => ({ timedOut: false, value }),
        () => ({ timedOut: false, value: null }),
      ),
      new Promise<{ readonly timedOut: boolean; readonly value: T | null }>((resolve) => {
        timer = setTimeout(
          () => {
            resolve({ timedOut: true, value: null });
          },
          Math.max(1, timeoutMs),
        );
        const maybeTimer = timer as unknown as { unref?: () => void };
        if (typeof maybeTimer?.unref === "function") {
          maybeTimer.unref();
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface ModelRouterPricingService extends PricingResolverLike {
  getLastFetchedAt?: () => string | null;
}

export interface ModelRouterOptions {
  readonly getHostModelRoutingSettings?: () => HostModelRoutingSettings | undefined;
  readonly budgetAdvisor?: BudgetRoutingAdvisor;
  readonly repoConfigLoader?: RepoTeamCollabConfigLoader;
  readonly circuitBreaker?: ProviderCircuitBreaker;
  readonly routingFailover?: RoutingFailoverManager;
  readonly modelsDevPricing?: ModelRouterPricingService;
  readonly hasConcurrencyCapacity?: (
    providerSpec: string,
    excludeAgentId?: string | null,
  ) => boolean;
  readonly snapshotTtlMs?: number;
  readonly snapshotTimeoutMs?: number;
}

export interface ModelRouteResolveInput {
  readonly bot: BotDefinition;
  readonly paseo?:
    | {
        readonly providers?: {
          readonly snapshot?: () => Promise<unknown>;
        };
      }
    | null
    | undefined;
  readonly cwd?: string | null;
  readonly explicitProvider?: string | null;
  readonly explicitModeId?: string | null;
  readonly explicitThinkingOptionId?: string | null;
  readonly allowInteractiveOverride?: boolean;
  readonly profile?: string | null;
  readonly scenario?: string | null;
  readonly recipeId?: string | null;
  readonly labels?: Readonly<Record<string, string | undefined>> | null;
  readonly tags?: readonly string[] | null;
  readonly triggerSource?: RoutingTriggerSource;
  readonly tierOverride?: RoutingTier | null;
  readonly risk?: RoutingRiskLevel;
  readonly targetPaths?: readonly string[];
  readonly producerProvider?: string | null;
  readonly producerFamily?: string | null;
  readonly readonly?: boolean;
  readonly leaf?: boolean;
  readonly lazyToolConfig?: string | null;
  readonly requiredCaps?: readonly RoutingCapabilityRequirement[];
  readonly reviewMode?: ReviewMode | null;
  readonly dailySpentUsd?: number;
  readonly fallbackDefaultProvider?: string | null;
  readonly excludeProviders?: readonly string[];
  readonly excludeAgentId?: string | null;
  readonly plannedProviderOverride?: string | null;
}

export type ModelRouterResolveInput = ModelRouteResolveInput;

export type CandidateTraceEntry = RoutingCandidateTraceEntry;

export type ModelRouteFailureReason =
  | "heterogeneous_unavailable"
  | "invalid_lazy_tool_config"
  | "capability_unavailable"
  | "readonly_unsupported"
  | "circuit_open"
  | "mode_blocked";

export type ModelRouteResolveResult =
  | {
      readonly ok: true;
      readonly decision: AgentRoutingMetadata;
      readonly adapted: ProviderParamAdaptResult;
      readonly repoConfig: RepoTeamCollabConfig | null;
      readonly summary: string;
      readonly firstByteTimeoutSec: number;
    }
  | {
      readonly ok: false;
      readonly reason: ModelRouteFailureReason;
      readonly message: string;
      readonly modeGuard?: UnattendedChildModeGuardResult;
    };

export interface ModelRoutePreviewInput extends ModelRouteResolveInput {
  readonly draftSettings?: HostModelRoutingSettings;
}

export interface ModelRoutePreviewResult {
  readonly ok: boolean;
  readonly decision?: AgentRoutingMetadata;
  readonly summary?: string;
  readonly failureReason?: ModelRouteFailureReason;
  readonly failureMessage?: string;
  readonly loadBalanceMode: RoutingLoadBalanceMode;
  readonly trace: CandidateTraceEntry[];
}

interface CandidateSpec {
  provider: string;
  thinkingOptionId?: string;
  source: RoutingCandidateSource;
  sameTier: boolean;
}

interface EvaluatedCandidate {
  readonly cand: CandidateSpec;
  readonly originalIndex: number;
  readonly family: string;
  readonly concurrency: CandidateConcurrencySnapshot;
}

function compareByLowestLoad(a: EvaluatedCandidate, b: EvaluatedCandidate): number {
  if (a.concurrency.occupancyRatio !== b.concurrency.occupancyRatio) {
    return a.concurrency.occupancyRatio - b.concurrency.occupancyRatio;
  }
  if (a.concurrency.modelActive !== b.concurrency.modelActive) {
    return a.concurrency.modelActive - b.concurrency.modelActive;
  }
  if (a.concurrency.providerActive !== b.concurrency.providerActive) {
    return a.concurrency.providerActive - b.concurrency.providerActive;
  }
  return a.originalIndex - b.originalIndex;
}

function formatActiveCap(conc: CandidateConcurrencySnapshot): string {
  const cap = conc.modelHardLimit ?? conc.modelSoftLimit ?? conc.providerHardLimit;
  return cap !== null ? `${conc.modelActive}/${cap}` : `${conc.modelActive}/inf`;
}

function toTraceConcurrency(conc: CandidateConcurrencySnapshot) {
  return {
    providerActive: conc.providerActive,
    providerHardLimit: conc.providerHardLimit,
    modelActive: conc.modelActive,
    modelSoftLimit: conc.modelSoftLimit,
    modelHardLimit: conc.modelHardLimit,
    hardLimited: conc.hardLimited,
    softSaturated: conc.softSaturated,
    occupancyRatio: conc.occupancyRatio,
  };
}

function normalizePositiveLimitLocal(raw: number | null | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return null;
  }
  return Math.max(1, Math.trunc(raw));
}

function mergePresetWithOverride(
  base: RoutingPreset,
  override: BotRoutingPresetOverride | undefined,
): RoutingPreset {
  const defaultTimeout = resolveDefaultFirstByteTimeoutSec(base.id);
  if (!override) {
    return {
      ...base,
      ...(base.preferredModels !== undefined ? { preferredModels: [...base.preferredModels] } : {}),
      fallbackChain: [...base.fallbackChain],
      ...(base.disallowedFallbacks !== undefined
        ? { disallowedFallbacks: [...base.disallowedFallbacks] }
        : {}),
      requiredCaps: [...base.requiredCaps],
      firstByteTimeoutSec: base.firstByteTimeoutSec ?? defaultTimeout,
    };
  }
  const primary = override.primary !== undefined ? override.primary : base.primary;
  const preferredModels =
    override.preferredModels !== undefined ? override.preferredModels : base.preferredModels;
  const thinkingOptionId =
    override.thinkingOptionId !== undefined ? override.thinkingOptionId : base.thinkingOptionId;
  const disallowedFallbacks =
    override.disallowedFallbacks !== undefined
      ? override.disallowedFallbacks
      : base.disallowedFallbacks;
  const escalationTarget =
    override.escalationTarget !== undefined ? override.escalationTarget : base.escalationTarget;
  const lazyToolConfig =
    override.lazyToolConfig !== undefined ? override.lazyToolConfig : base.lazyToolConfig;
  const softMaxToolCalls =
    override.softMaxToolCalls !== undefined ? override.softMaxToolCalls : base.softMaxToolCalls;
  const maxToolCalls =
    override.maxToolCalls !== undefined ? override.maxToolCalls : base.maxToolCalls;
  const incrementalSoftMaxToolCalls =
    override.incrementalSoftMaxToolCalls !== undefined
      ? override.incrementalSoftMaxToolCalls
      : base.incrementalSoftMaxToolCalls;
  const incrementalMaxToolCalls =
    override.incrementalMaxToolCalls !== undefined
      ? override.incrementalMaxToolCalls
      : base.incrementalMaxToolCalls;
  const maxTurns = override.maxTurns !== undefined ? override.maxTurns : base.maxTurns;
  const stepDownOnPlanApprove =
    override.stepDownOnPlanApprove !== undefined
      ? override.stepDownOnPlanApprove
      : base.stepDownOnPlanApprove;
  return {
    id: base.id,
    tier: override.tier ?? base.tier,
    loadBalanceMode: override.loadBalanceMode ?? base.loadBalanceMode ?? "priority",
    ...(primary !== undefined ? { primary } : {}),
    ...(preferredModels !== undefined ? { preferredModels: [...preferredModels] } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    fallbackChain:
      override.fallbackChain !== undefined ? [...override.fallbackChain] : [...base.fallbackChain],
    ...(disallowedFallbacks !== undefined ? { disallowedFallbacks: [...disallowedFallbacks] } : {}),
    ...(escalationTarget !== undefined ? { escalationTarget } : {}),
    readonly: override.readonly ?? base.readonly,
    leaf: override.leaf ?? base.leaf,
    ...(lazyToolConfig !== undefined ? { lazyToolConfig } : {}),
    requiredCaps:
      override.requiredCaps !== undefined ? [...override.requiredCaps] : [...base.requiredCaps],
    heterogeneous: override.heterogeneous ?? base.heterogeneous,
    firstByteTimeoutSec: override.firstByteTimeoutSec ?? base.firstByteTimeoutSec ?? defaultTimeout,
    ...(softMaxToolCalls !== undefined ? { softMaxToolCalls } : {}),
    ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
    ...(incrementalSoftMaxToolCalls !== undefined ? { incrementalSoftMaxToolCalls } : {}),
    ...(incrementalMaxToolCalls !== undefined ? { incrementalMaxToolCalls } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(stepDownOnPlanApprove !== undefined ? { stepDownOnPlanApprove } : {}),
  };
}

interface ParsedModelSpecParts {
  readonly lower: string;
  readonly provider: string;
  readonly model: string;
  readonly modelTail: string;
}

function parseModelSpecParts(raw: string): ParsedModelSpecParts {
  const lower = raw.trim().toLowerCase();
  const slashIdx = lower.indexOf("/");
  if (slashIdx > 0 && slashIdx < lower.length - 1) {
    const provider = lower.slice(0, slashIdx).trim();
    const model = lower.slice(slashIdx + 1).trim();
    const lastSlash = model.lastIndexOf("/");
    const modelTail = lastSlash >= 0 ? model.slice(lastSlash + 1) : model;
    return { lower, provider, model, modelTail };
  }
  return { lower, provider: lower, model: lower, modelTail: lower };
}

function scorePreferredPatternMatch(pattern: string, candidateSpec: string): number {
  const pat = parseModelSpecParts(pattern);
  const cand = parseModelSpecParts(candidateSpec);
  if (!pat.lower || !cand.lower) {
    return 0;
  }
  if (cand.lower === pat.lower) {
    return 100;
  }
  if (pat.lower.includes("/")) {
    if (cand.provider === pat.provider) {
      if (cand.model === pat.model) {
        return 100;
      }
      if (cand.model === pat.modelTail || cand.model.endsWith(`/${pat.modelTail}`)) {
        return 85;
      }
      if (cand.model.includes(pat.modelTail)) {
        return 65;
      }
      return 0;
    }
    return cand.model === pat.model ? 40 : 0;
  }
  if (cand.model === pat.lower || cand.provider === pat.lower) {
    return 90;
  }
  if (cand.model.endsWith(`/${pat.lower}`) || cand.model.endsWith(`-${pat.lower}`)) {
    return 70;
  }
  if (cand.model.includes(pat.lower)) {
    return 50;
  }
  return 0;
}

function matchesAnyModelPattern(
  candidateSpec: string,
  patterns: readonly string[] | undefined,
): boolean {
  if (!patterns || patterns.length === 0) {
    return false;
  }
  for (const pat of patterns) {
    if (scorePreferredPatternMatch(pat, candidateSpec) > 0) {
      return true;
    }
  }
  return false;
}

function collectKnownAvailableSpecs(
  catalog: Readonly<Record<string, RoutingCatalogEntry>>,
  snapshotCatalog: readonly BotProviderCatalogEntry[],
): string[] {
  const availabilityByProvider = new Map<string, boolean>();
  for (const entry of snapshotCatalog) {
    availabilityByProvider.set(entry.provider, entry.available);
  }
  const seen = new Set<string>();
  const specs: string[] = [];
  const pushSpec = (raw: string) => {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) {
      return;
    }
    seen.add(clean);
    specs.push(clean);
  };

  for (const [catalogKey, entry] of Object.entries(catalog)) {
    if (!entry || entry.enabled === false) {
      continue;
    }
    const provId = splitBotProviderSpec(catalogKey).provider ?? catalogKey;
    if (availabilityByProvider.get(provId) === false) {
      continue;
    }
    pushSpec(catalogKey);
  }
  for (const entry of snapshotCatalog) {
    if (!entry.available) {
      continue;
    }
    if (entry.models.length === 0) {
      if (catalog[entry.provider]?.enabled === false) continue;
      pushSpec(entry.provider);
      continue;
    }
    for (const modelId of entry.models) {
      const cleanModel = modelId.trim();
      if (!cleanModel) continue;
      const spec = entry.provider.includes("/")
        ? entry.provider
        : `${entry.provider}/${cleanModel}`;
      if (catalog[spec]?.enabled === false) continue;
      pushSpec(spec);
    }
  }
  return specs;
}

function findMatchingKnownSpecs(
  patterns: readonly string[] | undefined,
  knownSpecs: readonly string[],
): string[] {
  if (!patterns || patterns.length === 0 || knownSpecs.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const pattern of patterns) {
    const matches: Array<{ spec: string; score: number; index: number }> = [];
    for (let idx = 0; idx < knownSpecs.length; idx += 1) {
      const spec = knownSpecs[idx]!;
      if (seen.has(spec)) continue;
      const s = scorePreferredPatternMatch(pattern, spec);
      if (s > 0) {
        matches.push({ spec, score: s, index: idx });
      }
    }
    matches.sort((a, b) => b.score - a.score || a.index - b.index);
    for (const item of matches) {
      seen.add(item.spec);
      out.push(item.spec);
    }
  }
  return out;
}

function lookupCatalogEntry(
  providerSpec: string,
  catalog: Readonly<Record<string, RoutingCatalogEntry>>,
): RoutingCatalogEntry | undefined {
  const trimmed = providerSpec.trim();
  if (!trimmed) {
    return undefined;
  }
  const providerId = splitBotProviderSpec(trimmed).provider ?? trimmed;
  if (catalog[trimmed]) {
    return catalog[trimmed];
  }
  const modelSpecKey = normalizeModelSpecKey(trimmed);
  if (modelSpecKey) {
    for (const [key, entry] of Object.entries(catalog)) {
      if (normalizeModelSpecKey(key) === modelSpecKey) {
        return entry;
      }
    }
  }
  if (catalog[providerId]) {
    return catalog[providerId];
  }
  const providerKey = normalizeCircuitProviderKey(trimmed);
  if (providerKey) {
    for (const [key, entry] of Object.entries(catalog)) {
      if (!key.includes("/") && normalizeCircuitProviderKey(key) === providerKey) {
        return entry;
      }
    }
  }
  return undefined;
}

function lookupCatalogCaps(
  providerSpec: string,
  catalog: Readonly<Record<string, RoutingCatalogEntry>>,
): { found: boolean; caps: Record<string, boolean | undefined> } {
  const entry = lookupCatalogEntry(providerSpec, catalog);
  if (!entry) {
    return { found: false, caps: {} };
  }
  return { found: true, caps: entry.caps as Record<string, boolean | undefined> };
}

function isCatalogPresetExcluded(
  providerSpec: string,
  presetId: string,
  catalog: Readonly<Record<string, RoutingCatalogEntry>>,
): boolean {
  const entry = lookupCatalogEntry(providerSpec, catalog);
  if (!entry || !entry.excludePresets || entry.excludePresets.length === 0) {
    return false;
  }
  return entry.excludePresets.includes(presetId);
}

function isPoolSettingsEmpty(hostSettings: HostModelRoutingSettings): boolean {
  if (Object.keys(hostSettings.catalog ?? {}).length > 0) {
    return false;
  }
  return ROUTING_TIERS.every((tier) => (hostSettings.tierModels?.[tier]?.length ?? 0) === 0);
}

function matchesRequiredCaps(
  providerSpec: string,
  requiredCaps: readonly RoutingCapabilityRequirement[],
  catalog: Readonly<Record<string, RoutingCatalogEntry>>,
): boolean {
  if (requiredCaps.length === 0) {
    return true;
  }
  const hasCatalogEntries = Object.keys(catalog).length > 0;
  const lookup = lookupCatalogCaps(providerSpec, catalog);
  if (!lookup.found) {
    return !hasCatalogEntries;
  }
  for (const cap of requiredCaps) {
    if (lookup.caps[cap] !== true) {
      return false;
    }
  }
  return true;
}

function sortFallbackChain(chain: readonly RoutingFallbackCandidate[]): RoutingFallbackCandidate[] {
  const peerFirst: RoutingFallbackCandidate[] = [];
  const tierDown: RoutingFallbackCandidate[] = [];
  for (const item of chain) {
    if (item.strategy === "tier_down") {
      tierDown.push(item);
    } else {
      peerFirst.push(item);
    }
  }
  return [...peerFirst, ...tierDown];
}

function buildBotProviderSpec(bot: BotDefinition): string | null {
  const prov = bot.provider?.trim();
  if (!prov) {
    return null;
  }
  const model = bot.model?.trim();
  if (model && !prov.includes("/")) {
    return `${prov}/${model}`;
  }
  return prov;
}

export class ModelRouter {
  private readonly getHostSettings: () => HostModelRoutingSettings;
  private readonly budgetAdvisor: BudgetRoutingAdvisor;
  private readonly repoConfigLoader: RepoTeamCollabConfigLoader;
  private readonly circuitBreaker: ProviderCircuitBreaker;
  private readonly routingFailover?: RoutingFailoverManager;
  private readonly modelsDevPricing?: ModelRouterPricingService;
  private readonly customHasConcurrencyCapacity?: (
    providerSpec: string,
    excludeAgentId?: string | null,
  ) => boolean;
  private readonly snapshotTtlMs: number;
  private readonly snapshotTimeoutMs: number;
  private snapshotCache: ProviderSnapshotCacheEntry | null = null;
  private recommendedPoolCache: {
    snapshotFetchedAtMs: number;
    pricingFetchedAt: string | null;
    pool: RecommendModelPoolResult;
  } | null = null;
  private readonly activeRoutingByAgentId = new Map<string, AgentRoutingMetadata>();

  constructor(options?: ModelRouterOptions) {
    this.getHostSettings = () =>
      options?.getHostModelRoutingSettings?.() ?? cloneDefaultHostModelRoutingSettings();
    this.budgetAdvisor = options?.budgetAdvisor ?? NOOP_BUDGET_ROUTING_ADVISOR;
    this.repoConfigLoader = options?.repoConfigLoader ?? new RepoTeamCollabConfigLoader();
    this.modelsDevPricing = options?.modelsDevPricing;
    this.routingFailover = options?.routingFailover;
    this.circuitBreaker =
      options?.circuitBreaker ??
      options?.routingFailover?.getCircuitBreaker() ??
      new ProviderCircuitBreaker({
        getSettings: () => this.getHostSettings().circuitBreaker,
      });
    this.customHasConcurrencyCapacity = options?.hasConcurrencyCapacity;
    this.snapshotTtlMs = options?.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
    this.snapshotTimeoutMs = options?.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS;
  }

  getCircuitBreaker(): ProviderCircuitBreaker {
    return this.circuitBreaker;
  }

  getBudgetAdvisor(): BudgetRoutingAdvisor {
    return this.budgetAdvisor;
  }

  resolveEffectivePreset(bot: BotDefinition, presetId: string): RoutingPreset | null {
    const cleanId = presetId.trim();
    if (!cleanId) {
      return null;
    }
    const hostSettings = this.getHostSettings();
    const hasHostPreset = Object.prototype.hasOwnProperty.call(hostSettings.presets, cleanId);
    const botOverride = bot.routingPolicy?.presetOverrides?.[cleanId];
    if (!hasHostPreset && !botOverride) {
      return null;
    }
    const fallbackBase: RoutingPreset = {
      id: cleanId,
      tier: hostSettings.presets.impl?.tier ?? "standard",
      loadBalanceMode: "priority",
      fallbackChain: [],
      readonly: false,
      leaf: true,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: resolveDefaultFirstByteTimeoutSec(cleanId),
    };
    const basePreset = hasHostPreset
      ? hostSettings.presets[cleanId]!
      : { ...fallbackBase, id: cleanId };
    return mergePresetWithOverride(basePreset, botOverride);
  }

  loadRepoConfig(cwd: string | null | undefined): RepoTeamCollabConfig | null {
    return this.repoConfigLoader.load(cwd);
  }

  registerActiveRouting(agentId: string, metadata: AgentRoutingMetadata): void {
    const cleanId = agentId.trim();
    if (!cleanId) return;
    if (this.activeRoutingByAgentId.has(cleanId)) {
      this.activeRoutingByAgentId.delete(cleanId);
    } else if (this.activeRoutingByAgentId.size >= MAX_ACTIVE_ROUTING_ENTRIES) {
      const oldestKey = this.activeRoutingByAgentId.keys().next().value;
      if (oldestKey !== undefined) {
        this.activeRoutingByAgentId.delete(oldestKey);
      }
    }
    this.activeRoutingByAgentId.set(cleanId, metadata);
  }

  getActiveRouting(agentId: string | null | undefined): AgentRoutingMetadata | null {
    if (!agentId) return null;
    return this.activeRoutingByAgentId.get(agentId.trim()) ?? null;
  }

  forgetActiveRouting(agentId: string | null | undefined): void {
    if (!agentId) return;
    this.activeRoutingByAgentId.delete(agentId.trim());
  }

  clear(): void {
    this.snapshotCache = null;
    this.recommendedPoolCache = null;
    this.activeRoutingByAgentId.clear();
    this.repoConfigLoader.clear();
    this.circuitBreaker.clear();
  }

  private resolveCandidateFamily(
    providerSpec: string,
    catalog: Readonly<Record<string, RoutingCatalogEntry>>,
  ): string {
    const trimmed = providerSpec.trim();
    if (!trimmed) {
      return "unknown";
    }
    const split = splitBotProviderSpec(trimmed);
    const providerId = split.provider ?? trimmed;
    const modelId = split.model ?? "";
    const exactEntry = catalog[trimmed];
    if (exactEntry?.family?.trim() && exactEntry.family.trim().toLowerCase() !== "unknown") {
      return exactEntry.family.trim().toLowerCase();
    }
    const providerEntry = catalog[providerId];
    if (providerEntry?.family?.trim() && providerEntry.family.trim().toLowerCase() !== "unknown") {
      return providerEntry.family.trim().toLowerCase();
    }
    const pricingEntry = modelId
      ? this.modelsDevPricing?.resolve(providerId, modelId)?.entry
      : undefined;
    if (pricingEntry?.family?.trim()) {
      return pricingEntry.family.trim().toLowerCase();
    }
    if (pricingEntry?.providerId?.trim()) {
      return pricingEntry.providerId.trim().toLowerCase();
    }
    return inferProviderFamily(trimmed, catalog);
  }

  private getCandidateConcurrencySnapshot(
    providerSpec: string,
    catalogEntry: RoutingCatalogEntry | undefined,
    excludeAgentId: string | null | undefined,
    hostSettings: HostModelRoutingSettings,
  ): CandidateConcurrencySnapshot {
    let snapshot: CandidateConcurrencySnapshot;
    if (this.routingFailover) {
      snapshot = this.routingFailover.getCandidateConcurrency(
        providerSpec,
        catalogEntry ?? null,
        excludeAgentId,
        hostSettings.providerConcurrencyLimits,
      );
    } else {
      const providerKey = normalizeCircuitProviderKey(providerSpec) ?? "";
      const modelSpecKey = normalizeModelSpecKey(providerSpec) ?? providerKey;
      const providerHardLimit = resolveProviderHardLimitFromMap(
        providerSpec,
        hostSettings.providerConcurrencyLimits,
      );
      const modelHardLimit = normalizePositiveLimitLocal(catalogEntry?.hardConcurrencyLimit);
      const rawSoftLimit = normalizePositiveLimitLocal(catalogEntry?.softConcurrencyLimit);
      let effectiveSoft: number | null = rawSoftLimit;
      if (effectiveSoft !== null && modelHardLimit !== null) {
        effectiveSoft = Math.min(effectiveSoft, modelHardLimit);
      }
      snapshot = {
        providerKey,
        modelSpecKey,
        providerActive: 0,
        providerHardLimit,
        modelActive: 0,
        modelSoftLimit: effectiveSoft,
        modelHardLimit,
        hardLimited: false,
        softSaturated: false,
        occupancyRatio: 0,
      };
    }

    if (
      this.customHasConcurrencyCapacity &&
      !this.customHasConcurrencyCapacity(providerSpec, excludeAgentId)
    ) {
      return {
        ...snapshot,
        hardLimited: true,
      };
    }
    return snapshot;
  }

  private resolveEffectivePool(
    hostSettings: HostModelRoutingSettings,
    snapshotState: {
      catalog: BotProviderCatalogEntry[];
      fetchedAtMs: number;
    },
    allowCache = true,
  ): {
    catalog: Readonly<Record<string, RoutingCatalogEntry>>;
    tierModels: RoutingTierModels;
    usingRecommendedPool: boolean;
  } {
    if (!isPoolSettingsEmpty(hostSettings) || snapshotState.catalog.length === 0) {
      return {
        catalog: hostSettings.catalog,
        tierModels: hostSettings.tierModels,
        usingRecommendedPool: false,
      };
    }

    const pricingFetchedAt = this.modelsDevPricing?.getLastFetchedAt?.() ?? null;
    if (
      allowCache &&
      this.recommendedPoolCache &&
      snapshotState.fetchedAtMs > 0 &&
      this.recommendedPoolCache.snapshotFetchedAtMs === snapshotState.fetchedAtMs &&
      this.recommendedPoolCache.pricingFetchedAt === pricingFetchedAt
    ) {
      return {
        catalog: this.recommendedPoolCache.pool.catalog,
        tierModels: this.recommendedPoolCache.pool.tierModels,
        usingRecommendedPool: true,
      };
    }

    const pool = recommendModelPool({
      snapshotCatalog: snapshotState.catalog,
      pricingResolver: this.modelsDevPricing,
    });
    if (allowCache && snapshotState.fetchedAtMs > 0) {
      this.recommendedPoolCache = {
        snapshotFetchedAtMs: snapshotState.fetchedAtMs,
        pricingFetchedAt,
        pool,
      };
    }
    return {
      catalog: pool.catalog,
      tierModels: pool.tierModels,
      usingRecommendedPool: true,
    };
  }

  private async readSnapshotCache(
    paseo: ModelRouteResolveInput["paseo"],
    allowCacheUpdate = true,
  ): Promise<{
    catalog: BotProviderCatalogEntry[];
    modesByProvider: Map<string, ProviderModeCapabilities>;
    fetchedAtMs: number;
  }> {
    const providersObj = paseo?.providers;
    const snapshotFn = providersObj?.snapshot;
    if (!paseo || !providersObj || typeof snapshotFn !== "function") {
      return { catalog: [], modesByProvider: new Map(), fetchedAtMs: 0 };
    }
    const nowMs = Date.now();
    if (
      this.snapshotCache &&
      this.snapshotCache.paseo === paseo &&
      nowMs - this.snapshotCache.fetchedAtMs < this.snapshotTtlMs
    ) {
      return {
        catalog: this.snapshotCache.catalog,
        modesByProvider: this.snapshotCache.modesByProvider,
        fetchedAtMs: this.snapshotCache.fetchedAtMs,
      };
    }

    const snapRes = await withTimeoutResult(
      Promise.resolve().then(() => snapshotFn.call(providersObj)),
      this.snapshotTimeoutMs,
    );
    if (snapRes.timedOut || !snapRes.value) {
      return { catalog: [], modesByProvider: new Map(), fetchedAtMs: 0 };
    }

    const rawSnapshot = snapRes.value as RawHostProviderSnapshot;
    const entries = extractProviderSnapshotEntries(rawSnapshot);
    const catalog = mapProviderSnapshotToCatalog(rawSnapshot);
    const modesByProvider = new Map<string, ProviderModeCapabilities>();
    for (const entry of entries) {
      const providerId = entry.provider?.trim() || entry.id?.trim() || "";
      if (!providerId) continue;
      modesByProvider.set(providerId, extractProviderModeCapabilities(entry));
    }

    let fetchedAtMs = 0;
    if (catalog.length > 0 || modesByProvider.size > 0) {
      fetchedAtMs = Date.now();
      if (allowCacheUpdate) {
        this.snapshotCache = {
          paseo,
          fetchedAtMs,
          catalog,
          modesByProvider,
        };
      }
    }

    return { catalog, modesByProvider, fetchedAtMs };
  }

  async resolve(input: ModelRouteResolveInput): Promise<ModelRouteResolveResult> {
    const outcome = await this.resolveInternal(input, { dryRun: false });
    return outcome.result;
  }

  /** Zero-side-effect dry-run evaluation against live concurrency & circuit states with full filter trace. */
  async resolvePreview(input: ModelRoutePreviewInput): Promise<ModelRoutePreviewResult> {
    const outcome = await this.resolveInternal(input, {
      hostSettingsOverride: input.draftSettings,
      dryRun: true,
    });
    if (outcome.result.ok) {
      return {
        ok: true,
        decision: outcome.result.decision,
        summary: outcome.result.summary,
        loadBalanceMode: outcome.loadBalanceMode,
        trace: outcome.trace,
      };
    }
    return {
      ok: false,
      failureReason: outcome.result.reason,
      failureMessage: outcome.result.message,
      loadBalanceMode: outcome.loadBalanceMode,
      trace: outcome.trace,
    };
  }

  private async resolveInternal(
    input: ModelRouteResolveInput,
    options: {
      readonly hostSettingsOverride?: HostModelRoutingSettings;
      readonly dryRun: boolean;
    },
  ): Promise<{
    readonly result: ModelRouteResolveResult;
    readonly loadBalanceMode: RoutingLoadBalanceMode;
    readonly trace: CandidateTraceEntry[];
  }> {
    const hostSettings = options.hostSettingsOverride ?? this.getHostSettings();
    const repoConfig = this.repoConfigLoader.load(input.cwd);
    const triggerSource: RoutingTriggerSource = input.triggerSource ?? "dispatch";
    const risk: RoutingRiskLevel = input.risk ?? "normal";

    const explicitProfile = input.profile?.trim() || "";
    const scenarioMatch = matchRoutingScenario({
      scenarios: hostSettings.scenarios,
      scenario: input.scenario,
      recipeId: input.recipeId,
      labels: input.labels,
      tags: input.tags,
    });
    const matchedScenario = scenarioMatch.rule;

    let presetId: string;
    let triggerTierOverride: RoutingTier | undefined;

    if (explicitProfile) {
      presetId = explicitProfile;
    } else if (
      matchedScenario?.presetId &&
      Object.prototype.hasOwnProperty.call(hostSettings.presets, matchedScenario.presetId)
    ) {
      presetId = matchedScenario.presetId;
    } else if (triggerSource === "scheduled") {
      presetId = hostSettings.presets.scheduled ? "scheduled" : "impl";
      triggerTierOverride = hostSettings.triggerRules.scheduledTier;
    } else if (triggerSource === "background") {
      if (hostSettings.presets.background) {
        presetId = "background";
      } else if (
        hostSettings.presets.scheduled &&
        hostSettings.presets.scheduled.tier === hostSettings.triggerRules.backgroundTier
      ) {
        presetId = "scheduled";
      } else {
        presetId = "impl";
      }
      triggerTierOverride = hostSettings.triggerRules.backgroundTier;
    } else if (input.bot.routingPolicy?.defaultPresetId?.trim()) {
      presetId = input.bot.routingPolicy.defaultPresetId.trim();
    } else {
      presetId = "impl";
    }

    const fallbackBasePreset: RoutingPreset = {
      id: presetId,
      tier: hostSettings.presets.impl?.tier ?? "standard",
      loadBalanceMode: "priority",
      fallbackChain: [],
      readonly: false,
      leaf: true,
      requiredCaps: [],
      heterogeneous: false,
      firstByteTimeoutSec: resolveDefaultFirstByteTimeoutSec(presetId),
    };
    const hasPreset = Object.prototype.hasOwnProperty.call(hostSettings.presets, presetId);
    const rawBasePreset = hasPreset
      ? hostSettings.presets[presetId]!
      : {
          ...fallbackBasePreset,
          id: presetId,
        };
    const botOverride = input.bot.routingPolicy?.presetOverrides?.[presetId];
    const mergedPreset = mergePresetWithOverride(rawBasePreset, botOverride);
    if (triggerTierOverride && !botOverride?.tier && !explicitProfile) {
      mergedPreset.tier = triggerTierOverride;
      if (!botOverride?.primary && rawBasePreset.tier !== triggerTierOverride) {
        delete mergedPreset.primary;
      }
    }

    const loadBalanceMode: RoutingLoadBalanceMode = mergedPreset.loadBalanceMode ?? "priority";
    const readonlyFlag =
      Boolean(input.readonly ?? mergedPreset.readonly) || matchedScenario?.readonly === true;
    const effectiveHeterogeneous = Boolean(
      mergedPreset.heterogeneous || matchedScenario?.heterogeneous,
    );
    const leafFlag = input.leaf ?? mergedPreset.leaf;
    const rawLazyToolConfig =
      input.lazyToolConfig !== undefined ? input.lazyToolConfig : mergedPreset.lazyToolConfig;
    const lazyConfigCheck = sanitizeLazyToolConfig(rawLazyToolConfig);
    if (!lazyConfigCheck.ok) {
      return {
        result: {
          ok: false,
          reason: "invalid_lazy_tool_config",
          message: lazyConfigCheck.error ?? "Invalid lazyToolConfig.",
        },
        loadBalanceMode,
        trace: [],
      };
    }

    const requiredCaps = Array.from(
      new Set<RoutingCapabilityRequirement>([
        ...mergedPreset.requiredCaps,
        ...(matchedScenario?.requiredCaps ?? []),
        ...(input.requiredCaps ?? []),
      ]),
    );

    const reasonParts: string[] = [`preset:${presetId}`];
    if (matchedScenario) {
      reasonParts.push(`scenario:${matchedScenario.id}`);
    } else if (scenarioMatch.unknownExplicitScenario) {
      reasonParts.push(`scenario_unknown:${scenarioMatch.unknownExplicitScenario}`);
    }
    if (
      explicitProfile &&
      !Object.prototype.hasOwnProperty.call(hostSettings.presets, explicitProfile)
    ) {
      reasonParts.push(`unknown_profile:${explicitProfile}`);
    }
    let effectiveTier: RoutingTier = mergedPreset.tier;
    if (input.tierOverride) {
      effectiveTier = input.tierOverride;
      reasonParts.push(`tier_override:${effectiveTier}`);
    } else if (matchedScenario?.tier) {
      effectiveTier = matchedScenario.tier;
      reasonParts.push(`scenario_tier:${effectiveTier}`);
    }

    const matchedHighRiskPaths = matchesHighRiskPaths(input.targetPaths, repoConfig?.highRiskPaths);
    if (
      hostSettings.triggerRules.highRiskBumpOneTier &&
      (risk === "high" || matchedHighRiskPaths.length > 0)
    ) {
      const bumped = bumpRoutingTier(effectiveTier, 1);
      if (bumped !== effectiveTier) {
        effectiveTier = bumped;
        reasonParts.push(
          matchedHighRiskPaths.length > 0
            ? `high_risk_path_bump:${effectiveTier}`
            : `high_risk_bump:${effectiveTier}`,
        );
      }
    }

    let budgetDecision: BudgetRoutingAdvisorDecision = { forbidEscalation: false };
    try {
      budgetDecision = this.budgetAdvisor.evaluate({
        botId: input.bot.id,
        triggerSource,
        dailySpentUsd: input.dailySpentUsd ?? 0,
        dailyBudgetUsd: input.bot.guardrails.dailyBudgetUsd,
        requestedTier: effectiveTier,
        isEscalation: triggerSource === "escalation",
      });
    } catch {
      budgetDecision = { forbidEscalation: false };
    }
    if (
      budgetDecision.downgradeToTier &&
      ROUTING_TIER_RANK[budgetDecision.downgradeToTier] < ROUTING_TIER_RANK[effectiveTier]
    ) {
      effectiveTier = budgetDecision.downgradeToTier;
      reasonParts.push(
        budgetDecision.reason?.trim()
          ? `budget_downgrade:${effectiveTier}(${budgetDecision.reason.trim()})`
          : `budget_downgrade:${effectiveTier}`,
      );
    }

    const snapshotState = await this.readSnapshotCache(input.paseo, !options.dryRun);
    const effectivePool = this.resolveEffectivePool(
      hostSettings,
      snapshotState,
      !options.dryRun && !options.hostSettingsOverride,
    );
    const effectiveCatalog = effectivePool.catalog;
    const effectiveTierModels = effectivePool.tierModels;
    const knownAvailableSpecs = collectKnownAvailableSpecs(effectiveCatalog, snapshotState.catalog);

    const candidates: CandidateSpec[] = [];
    const seenProviders = new Set<string>();
    const pushCandidate = (spec: CandidateSpec) => {
      const cleaned = spec.provider.trim();
      if (!cleaned || seenProviders.has(cleaned)) return;
      seenProviders.add(cleaned);
      candidates.push({ ...spec, provider: cleaned });
    };

    const explicitProvider = input.explicitProvider?.trim() || "";
    if (explicitProvider) {
      pushCandidate({ provider: explicitProvider, source: "explicit", sameTier: true });
    }

    // L3 scenario preferredModels are prepended ahead of L2 tierModels as same-tier priority items.
    if (matchedScenario && matchedScenario.preferredModels.length > 0 && !explicitProvider) {
      const scenarioThinking = matchedScenario.thinkingOptionId?.trim() || undefined;
      for (const rawPattern of matchedScenario.preferredModels) {
        const pattern = rawPattern.trim();
        if (!pattern) continue;
        const matchedSpecs = findMatchingKnownSpecs([pattern], knownAvailableSpecs);
        if (matchedSpecs.length > 0) {
          for (const spec of matchedSpecs) {
            pushCandidate({
              provider: spec,
              thinkingOptionId: scenarioThinking,
              source: "scenario",
              sameTier: true,
            });
          }
        } else if (pattern.includes("/")) {
          pushCandidate({
            provider: pattern,
            thinkingOptionId: scenarioThinking,
            source: "scenario",
            sameTier: true,
          });
        }
      }
    }

    const pushPreferredMatchesForPreset = (preset: RoutingPreset) => {
      const matched = findMatchingKnownSpecs(preset.preferredModels, knownAvailableSpecs);
      for (const spec of matched) {
        pushCandidate({
          provider: spec,
          thinkingOptionId: preset.thinkingOptionId,
          source: "tier_match",
          sameTier: true,
        });
      }
    };

    const orderedTierSpecs = resolveOrderedTierModels(effectiveTier, {
      catalog: effectiveCatalog,
      tierModels: effectiveTierModels,
    });

    const addTierMatchedCandidates = () => {
      const matchingTierPresets: RoutingPreset[] = [];
      for (const preset of Object.values(hostSettings.presets)) {
        const effective = mergePresetWithOverride(
          preset,
          input.bot.routingPolicy?.presetOverrides?.[preset.id],
        );
        if (effective.tier === effectiveTier) {
          matchingTierPresets.push(effective);
          if (effective.primary?.trim()) {
            pushCandidate({
              provider: effective.primary.trim(),
              thinkingOptionId: effective.thinkingOptionId,
              source: "tier_match",
              sameTier: true,
            });
          }
        }
      }
      const tierPreferredPatterns = matchingTierPresets.flatMap((p) => p.preferredModels ?? []);
      const catalogHasExplicitOverride =
        !effectivePool.usingRecommendedPool &&
        orderedTierSpecs.length > 0 &&
        !orderedTierSpecs.some((key) => matchesAnyModelPattern(key, tierPreferredPatterns));

      if (catalogHasExplicitOverride) {
        for (const catalogKey of orderedTierSpecs) {
          pushCandidate({ provider: catalogKey, source: "tier_match", sameTier: true });
        }
        for (const preset of matchingTierPresets) {
          pushPreferredMatchesForPreset(preset);
        }
      } else {
        for (const preset of matchingTierPresets) {
          pushPreferredMatchesForPreset(preset);
        }
        for (const catalogKey of orderedTierSpecs) {
          pushCandidate({ provider: catalogKey, source: "tier_match", sameTier: true });
        }
      }
    };

    if (effectiveTier !== mergedPreset.tier && !explicitProvider) {
      addTierMatchedCandidates();
    }

    const primarySpec = mergedPreset.primary?.trim();
    if (primarySpec) {
      const primaryEntry = lookupCatalogEntry(primarySpec, effectiveCatalog);
      const primaryBelongsToEffectiveTier =
        effectiveTier === mergedPreset.tier ||
        (primaryEntry ? resolveCatalogEntryTiers(primaryEntry).includes(effectiveTier) : false) ||
        orderedTierSpecs.includes(primarySpec);
      pushCandidate({
        provider: primarySpec,
        thinkingOptionId: mergedPreset.thinkingOptionId,
        source: "preset_primary",
        sameTier: primaryBelongsToEffectiveTier,
      });
    }
    if (effectiveTier === mergedPreset.tier && !explicitProvider) {
      const presetPreferredPatterns = mergedPreset.preferredModels ?? [];
      const catalogExplicitlyOverridesPreset =
        !effectivePool.usingRecommendedPool &&
        orderedTierSpecs.length > 0 &&
        !orderedTierSpecs.some((key) => matchesAnyModelPattern(key, presetPreferredPatterns));

      if (!catalogExplicitlyOverridesPreset) {
        pushPreferredMatchesForPreset(mergedPreset);
      }
      addTierMatchedCandidates();
      if (catalogExplicitlyOverridesPreset) {
        pushPreferredMatchesForPreset(mergedPreset);
      }
    }

    for (const fb of sortFallbackChain(mergedPreset.fallbackChain)) {
      const fbClean = fb.provider.trim();
      if (!fbClean) continue;
      const isSameTier = fb.strategy !== "tier_down";
      if (knownAvailableSpecs.includes(fbClean)) {
        pushCandidate({
          provider: fbClean,
          thinkingOptionId: fb.thinkingOptionId,
          source: "fallback",
          sameTier: isSameTier,
        });
        continue;
      }
      const matchedFb = findMatchingKnownSpecs([fbClean], knownAvailableSpecs);
      if (matchedFb.length > 0) {
        for (const spec of matchedFb) {
          pushCandidate({
            provider: spec,
            thinkingOptionId: fb.thinkingOptionId,
            source: "fallback",
            sameTier: isSameTier,
          });
        }
        continue;
      }
      // Skip bare model preference names (no "/") when host snapshot/catalog already reports providers
      if (!fbClean.includes("/") && snapshotState.catalog.length > 0) {
        continue;
      }
      pushCandidate({
        provider: fbClean,
        thinkingOptionId: fb.thinkingOptionId,
        source: "fallback",
        sameTier: isSameTier,
      });
    }

    const botProviderSpec = buildBotProviderSpec(input.bot);
    if (input.fallbackDefaultProvider?.trim()) {
      pushCandidate({
        provider: input.fallbackDefaultProvider.trim(),
        source: "default",
        sameTier: false,
      });
    }
    if (botProviderSpec) {
      pushCandidate({
        provider: botProviderSpec,
        thinkingOptionId: input.bot.thinkingOptionId,
        source: "default",
        sameTier: false,
      });
    }
    const firstAvailableSnap = snapshotState.catalog.find((entry) => entry.available);
    if (firstAvailableSnap) {
      const firstModel = firstAvailableSnap.models[0];
      pushCandidate({
        provider:
          firstModel && !firstAvailableSnap.provider.includes("/")
            ? `${firstAvailableSnap.provider}/${firstModel}`
            : firstAvailableSnap.provider,
        source: "default",
        sameTier: false,
      });
    }
    if (candidates.length === 0) {
      return {
        result: {
          ok: false,
          reason: "capability_unavailable",
          message: `No provider candidates available for preset '${presetId}'. Configure the model pool or ensure the host reports available providers.`,
        },
        loadBalanceMode,
        trace: [],
      };
    }

    const traceBySpec = new Map<string, CandidateTraceEntry>();
    const familyBySpec = new Map<string, string>();
    for (const cand of candidates) {
      familyBySpec.set(cand.provider, this.resolveCandidateFamily(cand.provider, effectiveCatalog));
    }

    const buildOrderedTrace = (): CandidateTraceEntry[] =>
      candidates
        .map((cand) => traceBySpec.get(cand.provider))
        .filter((entry): entry is CandidateTraceEntry => Boolean(entry));

    // Stage 1: disabled / excludePresets / disallowedFallbacks / readonlySupport / requiredCaps
    const disallowedPatterns = mergedPreset.disallowedFallbacks ?? [];
    const readonlyGuardMode = hostSettings.readonlyGuardMode ?? "strict";
    const stage1Survivors: CandidateSpec[] = [];
    let firstAllowedProvider: string | undefined;
    let eliminatedForReadonlyUnsupported = 0;
    let eliminatedForMissingCaps = 0;
    const warnedReadonlyProviders = new Set<string>();
    for (const cand of candidates) {
      const family = familyBySpec.get(cand.provider) ?? "unknown";
      const catalogEntry = lookupCatalogEntry(cand.provider, effectiveCatalog);
      if (cand.source !== "explicit" && catalogEntry?.enabled === false) {
        traceBySpec.set(cand.provider, {
          spec: cand.provider,
          source: cand.source,
          sameTier: cand.sameTier,
          family,
          status: "eliminated",
          stage: 1,
          reason: "disabled",
        });
        continue;
      }
      if (
        cand.source !== "explicit" &&
        isCatalogPresetExcluded(cand.provider, presetId, effectiveCatalog)
      ) {
        traceBySpec.set(cand.provider, {
          spec: cand.provider,
          source: cand.source,
          sameTier: cand.sameTier,
          family,
          status: "eliminated",
          stage: 1,
          reason: "exclude_preset",
        });
        continue;
      }
      if (
        disallowedPatterns.length > 0 &&
        matchesAnyModelPattern(cand.provider, disallowedPatterns)
      ) {
        traceBySpec.set(cand.provider, {
          spec: cand.provider,
          source: cand.source,
          sameTier: cand.sameTier,
          family,
          status: "eliminated",
          stage: 1,
          reason: "disallowed_fallback",
        });
        continue;
      }
      if (readonlyFlag) {
        const candProviderId = splitBotProviderSpec(cand.provider).provider ?? cand.provider;
        const readonlyLevel = resolveProviderReadonlyCapability(
          cand.provider,
          hostSettings.providerReadonlySupport,
          snapshotState.modesByProvider.get(candProviderId) ?? null,
          {
            writePolicy: input.bot.guardrails.writePolicy,
            unattendedGuardAction: input.bot.guardrails.unattendedChildModeGuard ?? "coerce",
            requestedModeId: input.explicitModeId ?? null,
          },
        );
        if (readonlyLevel === "prompt_only") {
          if (readonlyGuardMode !== "warn") {
            eliminatedForReadonlyUnsupported += 1;
            traceBySpec.set(cand.provider, {
              spec: cand.provider,
              source: cand.source,
              sameTier: cand.sameTier,
              family,
              status: "eliminated",
              stage: 1,
              reason: "readonly_unsupported",
            });
            continue;
          }
          if (!warnedReadonlyProviders.has(cand.provider)) {
            warnedReadonlyProviders.add(cand.provider);
            reasonParts.push(`readonly_warn:${cand.provider}`);
          }
        }
      }
      if (!firstAllowedProvider) {
        firstAllowedProvider = cand.provider;
      }
      if (!matchesRequiredCaps(cand.provider, requiredCaps, effectiveCatalog)) {
        eliminatedForMissingCaps += 1;
        traceBySpec.set(cand.provider, {
          spec: cand.provider,
          source: cand.source,
          sameTier: cand.sameTier,
          family,
          status: "eliminated",
          stage: 1,
          reason: "missing_caps",
        });
        continue;
      }
      stage1Survivors.push(cand);
    }

    if (stage1Survivors.length === 0) {
      if (readonlyFlag && eliminatedForReadonlyUnsupported > 0 && eliminatedForMissingCaps === 0) {
        return {
          result: {
            ok: false,
            reason: "readonly_unsupported",
            message: `No candidate supports read-only enforcement for '${presetId}' under readonlyGuardMode='${readonlyGuardMode}'. Configure a provider with native read-only mode or explicitly set providerReadonlySupport.`,
          },
          loadBalanceMode,
          trace: buildOrderedTrace(),
        };
      }
      return {
        result: {
          ok: false,
          reason: "capability_unavailable",
          message:
            requiredCaps.length > 0
              ? `No candidate satisfies required capabilities or preset constraints for '${presetId}' (${requiredCaps.join(", ")}).`
              : `No candidate satisfies preset constraints for '${presetId}'.`,
        },
        loadBalanceMode,
        trace: buildOrderedTrace(),
      };
    }

    const hasPlannedOverride = Boolean(
      input.plannedProviderOverride?.trim() &&
      !matchesAnyModelPattern(input.plannedProviderOverride.trim(), disallowedPatterns),
    );
    let plannedProvider =
      (hasPlannedOverride ? input.plannedProviderOverride!.trim() : undefined) ||
      firstAllowedProvider ||
      stage1Survivors[0]!.provider;

    // Stage 2: live availability / exact or bare excludeProviders / circuit breaker / hard concurrency limit ONLY
    const snapshotByProvider = new Map<string, BotProviderCatalogEntry>();
    const selectableModelsByProvider = new Map<string, Set<string>>();
    for (const entry of snapshotState.catalog) {
      snapshotByProvider.set(entry.provider, entry);
      if (entry.available) {
        const opts = normalizeProviderModelOptions(entry);
        const ids = new Set<string>();
        for (const opt of opts) {
          if (opt.isSelectable !== false && opt.id.trim()) {
            ids.add(opt.id.trim().toLowerCase());
          }
        }
        if (ids.size === 0) {
          for (const rawId of entry.models) {
            const clean = rawId.trim().toLowerCase();
            if (clean) ids.add(clean);
          }
        }
        selectableModelsByProvider.set(entry.provider, ids);
      }
    }

    const excludedModelSpecs = new Set<string>();
    const excludedBareProviders = new Set<string>();
    for (const rawExcluded of input.excludeProviders ?? []) {
      const trimmedExcl = rawExcluded.trim();
      if (!trimmedExcl) continue;
      if (trimmedExcl.includes("/")) {
        const modelKey = normalizeModelSpecKey(trimmedExcl);
        if (modelKey) {
          excludedModelSpecs.add(modelKey);
        }
      } else {
        const provKey = normalizeCircuitProviderKey(trimmedExcl);
        if (provKey) {
          excludedBareProviders.add(provKey);
        }
      }
    }

    let plannedCircuitOpen = this.circuitBreaker.isOpen(plannedProvider);
    const plannedConcurrency = this.getCandidateConcurrencySnapshot(
      plannedProvider,
      lookupCatalogEntry(plannedProvider, effectiveCatalog),
      input.excludeAgentId,
      hostSettings,
    );
    let plannedConcurrencyLimited = plannedConcurrency.hardLimited;

    const stage2Survivors: EvaluatedCandidate[] = [];
    for (let idx = 0; idx < stage1Survivors.length; idx += 1) {
      const cand = stage1Survivors[idx]!;
      const family = familyBySpec.get(cand.provider) ?? "unknown";
      const catalogEntry = lookupCatalogEntry(cand.provider, effectiveCatalog);
      const split = splitBotProviderSpec(cand.provider);
      const provId = split.provider ?? cand.provider;
      const modelIdLower = split.model?.trim().toLowerCase() ?? "";
      const circuitOpen = this.circuitBreaker.isOpen(cand.provider);
      const concurrency = this.getCandidateConcurrencySnapshot(
        cand.provider,
        catalogEntry,
        input.excludeAgentId,
        hostSettings,
      );

      if (snapshotByProvider.size > 0) {
        const snapEntry = snapshotByProvider.get(provId);
        if (snapEntry && !snapEntry.available) {
          traceBySpec.set(cand.provider, {
            spec: cand.provider,
            source: cand.source,
            sameTier: cand.sameTier,
            family,
            status: "eliminated",
            stage: 2,
            reason: "provider_unavailable",
            circuitOpen,
            concurrency: toTraceConcurrency(concurrency),
          });
          continue;
        }
        if (snapEntry && snapEntry.available && modelIdLower) {
          const selectable = selectableModelsByProvider.get(provId);
          if (
            selectable &&
            selectable.size > 0 &&
            !selectable.has(modelIdLower) &&
            cand.source !== "explicit" &&
            catalogEntry?.source !== "manual"
          ) {
            traceBySpec.set(cand.provider, {
              spec: cand.provider,
              source: cand.source,
              sameTier: cand.sameTier,
              family,
              status: "eliminated",
              stage: 2,
              reason: "model_unavailable",
              circuitOpen,
              concurrency: toTraceConcurrency(concurrency),
            });
            continue;
          }
        }
      }

      const candProviderKey = normalizeCircuitProviderKey(cand.provider);
      const candModelSpecKey = normalizeModelSpecKey(cand.provider);
      if (
        (candProviderKey && excludedBareProviders.has(candProviderKey)) ||
        (candModelSpecKey && excludedModelSpecs.has(candModelSpecKey))
      ) {
        traceBySpec.set(cand.provider, {
          spec: cand.provider,
          source: cand.source,
          sameTier: cand.sameTier,
          family,
          status: "eliminated",
          stage: 2,
          reason: "excluded",
          circuitOpen,
          concurrency: toTraceConcurrency(concurrency),
        });
        continue;
      }

      if (circuitOpen) {
        traceBySpec.set(cand.provider, {
          spec: cand.provider,
          source: cand.source,
          sameTier: cand.sameTier,
          family,
          status: "eliminated",
          stage: 2,
          reason: "circuit_open",
          circuitOpen: true,
          concurrency: toTraceConcurrency(concurrency),
        });
        continue;
      }

      if (concurrency.hardLimited) {
        traceBySpec.set(cand.provider, {
          spec: cand.provider,
          source: cand.source,
          sameTier: cand.sameTier,
          family,
          status: "eliminated",
          stage: 2,
          reason: "hard_concurrency_limit",
          circuitOpen: false,
          concurrency: toTraceConcurrency(concurrency),
        });
        continue;
      }

      stage2Survivors.push({
        cand,
        originalIndex: idx,
        family,
        concurrency,
      });
    }

    if (stage2Survivors.length === 0) {
      return {
        result: {
          ok: false,
          reason: "circuit_open",
          message: `All candidate providers for preset '${presetId}' are unavailable, circuit-open, hard concurrency-limited, or excluded.`,
        },
        loadBalanceMode,
        trace: buildOrderedTrace(),
      };
    }

    // Re-anchor plannedProvider when Stage 2 eliminates a non-overridden plan purely as unavailable on this host,
    // so review high_risk_bump:max does not emit bogus fallback alerts for models the host does not offer.
    const plannedTrace = traceBySpec.get(plannedProvider);
    if (
      !hasPlannedOverride &&
      plannedTrace &&
      plannedTrace.source !== "explicit" &&
      plannedTrace.status === "eliminated" &&
      plannedTrace.stage === 2 &&
      (plannedTrace.reason === "provider_unavailable" ||
        plannedTrace.reason === "model_unavailable")
    ) {
      const nextPlannable = stage1Survivors.find((cand) => {
        const entry = traceBySpec.get(cand.provider);
        return (
          !entry ||
          entry.status !== "eliminated" ||
          entry.stage !== 2 ||
          (entry.reason !== "provider_unavailable" && entry.reason !== "model_unavailable")
        );
      });
      if (nextPlannable) {
        plannedProvider = nextPlannable.provider;
        plannedCircuitOpen = this.circuitBreaker.isOpen(plannedProvider);
        plannedConcurrencyLimited = this.getCandidateConcurrencySnapshot(
          plannedProvider,
          lookupCatalogEntry(plannedProvider, effectiveCatalog),
          input.excludeAgentId,
          hostSettings,
        ).hardLimited;
      }
    }

    // Stage 3: Heterogeneous cross-family exclusion
    const producerProvider = input.producerProvider?.trim() || undefined;
    const producerFamily =
      input.producerFamily?.trim().toLowerCase() ||
      (producerProvider
        ? this.resolveCandidateFamily(producerProvider, effectiveCatalog)
        : undefined);

    let selectionPool: EvaluatedCandidate[] = stage2Survivors;
    let heterogeneousDegraded = false;
    const needsHeterogeneousCheck =
      effectiveHeterogeneous && Boolean(producerProvider || producerFamily);

    if (needsHeterogeneousCheck) {
      const producerProviderId = producerProvider
        ? (splitBotProviderSpec(producerProvider).provider ?? producerProvider).toLowerCase()
        : "";
      const producerLower = producerProvider?.toLowerCase() ?? "";
      const heteroPool = stage2Survivors.filter((item) => {
        const candProviderId = (
          splitBotProviderSpec(item.cand.provider).provider ?? item.cand.provider
        ).toLowerCase();
        const candLower = item.cand.provider.toLowerCase();
        const diffProvider = !producerProvider
          ? true
          : candProviderId !== producerProviderId && candLower !== producerLower;
        const diffFamily = !producerFamily ? true : item.family !== producerFamily;
        return diffProvider && diffFamily;
      });
      if (heteroPool.length > 0) {
        const heteroSet = new Set(heteroPool.map((item) => item.cand.provider));
        for (const item of stage2Survivors) {
          if (!heteroSet.has(item.cand.provider)) {
            traceBySpec.set(item.cand.provider, {
              spec: item.cand.provider,
              source: item.cand.source,
              sameTier: item.cand.sameTier,
              family: item.family,
              status: "eliminated",
              stage: 3,
              reason: "same_family_or_provider",
              circuitOpen: false,
              concurrency: toTraceConcurrency(item.concurrency),
            });
          }
        }
        selectionPool = heteroPool;
        reasonParts.push("heterogeneous_selected");
      } else if (hostSettings.allowHeterogeneousDegradation !== false) {
        const diffFamilyFallback = producerFamily
          ? stage2Survivors.filter((item) => item.family !== producerFamily)
          : [];
        if (diffFamilyFallback.length > 0) {
          const diffSet = new Set(diffFamilyFallback.map((item) => item.cand.provider));
          for (const item of stage2Survivors) {
            if (!diffSet.has(item.cand.provider)) {
              traceBySpec.set(item.cand.provider, {
                spec: item.cand.provider,
                source: item.cand.source,
                sameTier: item.cand.sameTier,
                family: item.family,
                status: "eliminated",
                stage: 3,
                reason: "same_family",
                circuitOpen: false,
                concurrency: toTraceConcurrency(item.concurrency),
              });
            }
          }
          selectionPool = diffFamilyFallback;
        } else {
          selectionPool = stage2Survivors;
        }
        heterogeneousDegraded = true;
        reasonParts.push("heterogeneous_degraded");
      } else {
        for (const item of stage2Survivors) {
          traceBySpec.set(item.cand.provider, {
            spec: item.cand.provider,
            source: item.cand.source,
            sameTier: item.cand.sameTier,
            family: item.family,
            status: "eliminated",
            stage: 3,
            reason: "same_family_or_provider",
            circuitOpen: false,
            concurrency: toTraceConcurrency(item.concurrency),
          });
        }
        return {
          result: {
            ok: false,
            reason: "heterogeneous_unavailable",
            message: `No heterogeneous review candidate available outside producer '${producerProvider ?? producerFamily ?? "unknown"}'.`,
          },
          loadBalanceMode,
          trace: buildOrderedTrace(),
        };
      }
    } else if (effectiveHeterogeneous) {
      reasonParts.push("heterogeneous_skipped:no_producer");
    }

    // Stage 4: loadBalanceMode selection (same-tier isolation: soft saturation NEVER downgrades to tier_down/default)
    const sameTierPool = selectionPool.filter((item) => item.cand.sameTier);
    const activePool = sameTierPool.length > 0 ? sameTierPool : selectionPool;
    const topCandidate = activePool[0]!;

    let selectedEval: EvaluatedCandidate = topCandidate;
    let loadBalanceFallbackUsed = false;

    if (loadBalanceMode === "overflow") {
      const unsaturated = activePool.find((item) => !item.concurrency.softSaturated);
      if (unsaturated) {
        selectedEval = unsaturated;
        if (selectedEval !== topCandidate) {
          loadBalanceFallbackUsed = true;
          reasonParts.push(
            `concurrency_overflow:${topCandidate.cand.provider}->${selectedEval.cand.provider}`,
          );
        }
      } else {
        const sorted = [...activePool].sort(compareByLowestLoad);
        selectedEval = sorted[0]!;
        if (selectedEval !== topCandidate) {
          loadBalanceFallbackUsed = true;
        }
        reasonParts.push(
          `concurrency_overflow:saturated->${selectedEval.cand.provider}(active=${formatActiveCap(selectedEval.concurrency)})`,
        );
      }
    } else if (loadBalanceMode === "least_loaded") {
      const sorted = [...activePool].sort(compareByLowestLoad);
      selectedEval = sorted[0]!;
      if (selectedEval !== topCandidate) {
        loadBalanceFallbackUsed = true;
      }
      reasonParts.push(
        `least_loaded:${selectedEval.cand.provider}(active=${formatActiveCap(selectedEval.concurrency)})`,
      );
    }

    const activePoolSet = new Set(activePool.map((item) => item.cand.provider));
    for (const item of selectionPool) {
      if (item === selectedEval) {
        traceBySpec.set(item.cand.provider, {
          spec: item.cand.provider,
          source: item.cand.source,
          sameTier: item.cand.sameTier,
          family: item.family,
          status: "selected",
          stage: 4,
          reason: "selected",
          circuitOpen: false,
          concurrency: toTraceConcurrency(item.concurrency),
        });
      } else if (!activePoolSet.has(item.cand.provider)) {
        traceBySpec.set(item.cand.provider, {
          spec: item.cand.provider,
          source: item.cand.source,
          sameTier: item.cand.sameTier,
          family: item.family,
          status: "standby",
          stage: 4,
          reason: "lower_tier_preserved",
          circuitOpen: false,
          concurrency: toTraceConcurrency(item.concurrency),
        });
      } else {
        let standbyReason = "lower_priority";
        if (loadBalanceMode === "overflow" && item.concurrency.softSaturated) {
          standbyReason = "soft_saturated";
        } else if (loadBalanceMode === "least_loaded") {
          standbyReason = "higher_load";
        }
        traceBySpec.set(item.cand.provider, {
          spec: item.cand.provider,
          source: item.cand.source,
          sameTier: item.cand.sameTier,
          family: item.family,
          status: "standby",
          stage: 4,
          reason: standbyReason,
          circuitOpen: false,
          concurrency: toTraceConcurrency(item.concurrency),
        });
      }
    }

    const selected = selectedEval.cand;
    if (plannedCircuitOpen) {
      reasonParts.push(`circuit_open:${plannedProvider}`);
    }
    if (plannedConcurrencyLimited) {
      reasonParts.push(`concurrency_limit:${plannedProvider}`);
    }
    const fallbackUsed =
      plannedCircuitOpen ||
      plannedConcurrencyLimited ||
      heterogeneousDegraded ||
      loadBalanceFallbackUsed ||
      selected.provider !== plannedProvider;
    if (
      selected.provider !== plannedProvider &&
      !heterogeneousDegraded &&
      !plannedCircuitOpen &&
      !plannedConcurrencyLimited &&
      !loadBalanceFallbackUsed
    ) {
      reasonParts.push("fallback");
    }

    const selectedSplit = splitBotProviderSpec(selected.provider);
    const selectedProviderId = selectedSplit.provider ?? selected.provider;
    const selectedModelId = selectedSplit.model;
    const selectedModeCaps = snapshotState.modesByProvider.get(selectedProviderId) ?? null;
    const selectedModelOption = selectedModelId
      ? findProviderModelOption(snapshotState.catalog, selectedProviderId, selectedModelId)
      : null;
    const snapshotDefaultThinking =
      selectedModelOption?.defaultThinkingOptionId?.trim() ||
      selectedModelOption?.thinkingOptions?.find((opt) => opt.isDefault)?.id?.trim() ||
      undefined;
    // Thinking priority (Decision 2B):
    // 1. explicitThinkingOptionId -> 2. scenario.thinkingOptionId ->
    // 3. fallbackChain item thinkingOptionId -> 4. catalog[selected].thinkingOptionId ->
    // 5. mergedPreset.thinkingOptionId -> 6. snapshot defaultThinkingOptionId
    const fallbackThinking = selected.source === "fallback" ? selected.thinkingOptionId : undefined;
    const candidateThinking =
      selected.source !== "fallback" ? selected.thinkingOptionId : undefined;
    const scenarioThinking = matchedScenario?.thinkingOptionId?.trim() || undefined;
    const catalogThinking =
      lookupCatalogEntry(selected.provider, effectiveCatalog)?.thinkingOptionId?.trim() ||
      undefined;
    const requestedThinking =
      input.explicitThinkingOptionId?.trim() ||
      scenarioThinking ||
      fallbackThinking ||
      catalogThinking ||
      mergedPreset.thinkingOptionId ||
      snapshotDefaultThinking ||
      candidateThinking;

    const adapted = adaptProviderParams({
      providerSpec: selected.provider,
      requestedModeId: input.explicitModeId ?? null,
      requestedThinkingOptionId: requestedThinking ?? null,
      writePolicy: input.bot.guardrails.writePolicy,
      unattendedGuardAction: input.bot.guardrails.unattendedChildModeGuard ?? "coerce",
      allowInteractiveOverride: input.allowInteractiveOverride === true,
      readonly: readonlyFlag,
      catalog: snapshotState.catalog,
      modeCapabilities: selectedModeCaps,
    });

    if (adapted.modeGuard.outcome === "block") {
      return {
        result: {
          ok: false,
          reason: "mode_blocked",
          message: `Blocked interactive mode '${adapted.modeGuard.requestedModeId ?? "default"}' on unattended child agent (${adapted.modeGuard.reason}). Supported unattended candidates: ${adapted.modeGuard.candidates.join(", ") || "none"}. Set allowInteractiveMode=true only when human confirmation is required.`,
          modeGuard: adapted.modeGuard,
        },
        loadBalanceMode,
        trace: buildOrderedTrace(),
      };
    }

    const resolvedTimeoutSec =
      mergedPreset.firstByteTimeoutSec ?? resolveDefaultFirstByteTimeoutSec(presetId);
    const reviewMode = input.reviewMode ?? undefined;
    const isIncrementalReview = reviewMode === "incremental";
    const effectiveMaxToolCalls =
      isIncrementalReview && mergedPreset.incrementalMaxToolCalls !== undefined
        ? mergedPreset.incrementalMaxToolCalls
        : mergedPreset.maxToolCalls;
    const rawEffectiveSoftToolCalls =
      isIncrementalReview && mergedPreset.incrementalSoftMaxToolCalls !== undefined
        ? mergedPreset.incrementalSoftMaxToolCalls
        : mergedPreset.softMaxToolCalls;
    const effectiveSoftMaxToolCalls =
      rawEffectiveSoftToolCalls !== undefined &&
      (effectiveMaxToolCalls === undefined || rawEffectiveSoftToolCalls <= effectiveMaxToolCalls)
        ? rawEffectiveSoftToolCalls
        : undefined;
    const effectiveMaxTurns = mergedPreset.maxTurns;
    const decision: AgentRoutingMetadata = {
      presetId,
      tier: effectiveTier,
      plannedProvider,
      actualProvider: selected.provider,
      providerFamily: selectedEval.family,
      ...(adapted.thinkingOptionId ? { thinkingOptionId: adapted.thinkingOptionId } : {}),
      ...(adapted.modeId ? { modeId: adapted.modeId } : {}),
      readonly: readonlyFlag,
      leaf: leafFlag,
      ...(lazyConfigCheck.value ? { lazyToolConfig: lazyConfigCheck.value } : {}),
      heterogeneous: effectiveHeterogeneous,
      heterogeneousDegraded,
      fallbackUsed,
      reason: reasonParts.join(", ").slice(0, 400),
      triggerSource,
      risk,
      ...(producerProvider ? { producerProvider } : {}),
      ...(producerFamily ? { producerFamily } : {}),
      firstByteTimeoutSec: resolvedTimeoutSec,
      ...(effectiveSoftMaxToolCalls !== undefined
        ? { softMaxToolCalls: effectiveSoftMaxToolCalls }
        : {}),
      ...(effectiveMaxToolCalls !== undefined ? { maxToolCalls: effectiveMaxToolCalls } : {}),
      ...(effectiveMaxTurns !== undefined ? { maxTurns: effectiveMaxTurns } : {}),
      ...(reviewMode !== undefined ? { reviewMode } : {}),
      decidedAt: new Date().toISOString(),
    };

    return {
      result: {
        ok: true,
        decision,
        adapted,
        repoConfig,
        summary: formatRoutingDecisionSummary(decision),
        firstByteTimeoutSec: resolvedTimeoutSec,
      },
      loadBalanceMode,
      trace: buildOrderedTrace(),
    };
  }
}

export interface AgentProviderNoticeLike {
  readonly type?: string;
  readonly message?: string;
}

export interface SameProviderSwitchAgentRefLike {
  readonly setModel?: (modelId: string | null) => Promise<unknown> | unknown;
  readonly setThinkingOption?: (
    thinkingOptionId: string | null,
  ) => Promise<AgentProviderNoticeLike | null | void> | AgentProviderNoticeLike | null | void;
  readonly setOptions?: (options: {
    model?: string | null;
    thinkingOptionId?: string | null;
  }) => Promise<AgentProviderNoticeLike | null | void> | AgentProviderNoticeLike | null | void;
  readonly setMode?: (
    modeId: string,
  ) => Promise<AgentProviderNoticeLike | null | void> | AgentProviderNoticeLike | null | void;
  readonly setMetadata?: (metadata: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface ApplySameProviderModelSwitchParams {
  readonly agentId: string;
  readonly modelId?: string | null;
  readonly thinkingOptionId?: string | null;
  readonly modeId?: string | null;
  readonly nextDecision: AgentRoutingMetadata;
  readonly modelRouter?: ModelRouter;
}

export type ApplySameProviderModelSwitchResult =
  | { readonly ok: true; readonly via: "setModel" | "setOptions"; readonly metadataSynced: boolean }
  | { readonly ok: false; readonly error: string };

function extractNoticeError(res: unknown): string | null {
  if (!res || typeof res !== "object") {
    return null;
  }
  const rec = res as { type?: unknown; message?: unknown };
  if (rec.type === "error") {
    return typeof rec.message === "string" && rec.message.trim()
      ? rec.message.trim()
      : "Provider rejected model switch option.";
  }
  return null;
}

/** Applies an in-place same-provider switch via Paseo 0.22+ `setModel`/`setThinkingOption` or fallback `setOptions`. */
export async function applySameProviderModelSwitch(
  agentRef: SameProviderSwitchAgentRefLike | null | undefined,
  params: ApplySameProviderModelSwitchParams,
): Promise<ApplySameProviderModelSwitchResult> {
  if (!agentRef) {
    return { ok: false, error: "Agent handle is unavailable." };
  }

  let via: "setModel" | "setOptions";
  try {
    if (typeof agentRef.setModel === "function") {
      if (typeof params.modelId === "string" && params.modelId.trim()) {
        const noticeErr = extractNoticeError(await agentRef.setModel(params.modelId.trim()));
        if (noticeErr) {
          return { ok: false, error: noticeErr };
        }
      } else if (
        params.modelId === null ||
        (params.thinkingOptionId === undefined && !params.modeId)
      ) {
        const noticeErr = extractNoticeError(await agentRef.setModel(null));
        if (noticeErr) {
          return { ok: false, error: noticeErr };
        }
      }
      if (typeof agentRef.setThinkingOption === "function") {
        const noticeErr = extractNoticeError(
          await agentRef.setThinkingOption(params.thinkingOptionId ?? null),
        );
        if (noticeErr) {
          return { ok: false, error: noticeErr };
        }
      }
      via = "setModel";
    } else if (typeof agentRef.setOptions === "function") {
      const opts: { model?: string | null; thinkingOptionId?: string | null } = {};
      if (typeof params.modelId === "string" && params.modelId.trim()) {
        opts.model = params.modelId.trim();
      } else if (params.modelId === null) {
        opts.model = null;
      }
      if (params.thinkingOptionId !== undefined) {
        opts.thinkingOptionId = params.thinkingOptionId;
      }
      if (Object.keys(opts).length === 0) {
        opts.model = null;
      }
      const noticeErr = extractNoticeError(await agentRef.setOptions(opts));
      if (noticeErr) {
        return { ok: false, error: noticeErr };
      }
      via = "setOptions";
    } else {
      return {
        ok: false,
        error: "Host agent handle supports neither setModel nor setOptions.",
      };
    }

    if (params.modeId?.trim() && typeof agentRef.setMode === "function") {
      const noticeErr = extractNoticeError(await agentRef.setMode(params.modeId.trim()));
      if (noticeErr) {
        return { ok: false, error: noticeErr };
      }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  let metadataSynced = false;
  if (typeof agentRef.setMetadata === "function") {
    try {
      await agentRef.setMetadata({
        [TEAM_COLLAB_ROUTING_META_KEY]: JSON.stringify(params.nextDecision),
      });
      metadataSynced = true;
    } catch {
      metadataSynced = false;
    }
  }
  params.modelRouter?.registerActiveRouting(params.agentId, params.nextDecision);
  return { ok: true, via, metadataSynced };
}
