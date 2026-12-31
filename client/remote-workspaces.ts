import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Platform } from "react-native";
import type { PluginAgentSnapshot, PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  getPaseoClient,
  useAgents,
  useHosts,
  useProjects,
  useWorkspaces,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  filterMergedPrPromptsByNotificationFilter,
  reconcileAuthoritativeMergeTransitions,
  type MergedPullRequestPromptCandidate,
  type TrackedPullRequestBaseline,
} from "../shared/batch-archive.js";
import {
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  isManagedBotDirectory,
  isManagedBotMetadata,
  parseEntityNamingMetadata,
  parseWorkspaceColorMetadata,
  parseWorkspaceDispatchedBotMetadata,
  parseWorkspaceIconMetadata,
  parseWorkspaceLineageId,
  parseWorkspaceMigratedToMetadata,
  parseWorkspaceNoteMetadata,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  parseWorkspaceSoundOverrideMetadata,
  sanitizeWorkspaceColorInput,
  sanitizeWorkspaceIconInput,
  sanitizeWorkspaceNoteInput,
  serializeWorkspaceSoundOverrideMetadata,
  SavedSidebarViewSchema,
  TEAM_COLLAB_COLOR_META_KEY,
  TEAM_COLLAB_ICON_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  TEAM_COLLAB_NOTE_META_KEY,
  TEAM_COLLAB_SOUND_META_KEY,
  type BudgetStatusEntry,
  type CacheWarmthEntry,
  type IdentityColorName,
  type LiveIssueKind,
  type MemberTodayBrief,
  type MigratedToMetadata,
  type PendingTeamMetadata,
  type SavedSidebarView,
  type SidebarBotCatalogEntry,
  type TeamCollabPolicies,
  type TeamCollabTriageSnapshotOutput,
  type TeamCollabWorkspaceAssignOutput,
  type TeamMemberProfile,
  type TodoProgress,
  type TurnStopKind,
  type WorkspaceBotSummaryBrief,
  type WorkspaceGuardState,
  type WorkspaceHandoffBrief,
  type WorkspaceInteractionBrief,
  type WorkspaceOwnerMetadata,
  type WorkspaceSoundOverride,
  type WorkspaceUsageBrief,
} from "../shared/contracts.js";
import {
  extractAgentHarnessSnapshot,
  type FlowBoardAgentInput,
} from "../shared/flow-board-model.js";
import {
  getVisibleSavedViews,
  mergeSavedViewsAcrossHosts,
  pruneSavedViewsToLimit,
} from "../shared/faceted-filters.js";
import {
  extractActiveServicePorts,
  extractWorkspaceChangeRequest,
  extractWorkspaceLinkedIssues,
} from "../shared/forge-links.js";
import { normalizeWorkspaceLabelKey } from "../shared/identity-palette.js";
import {
  deepJsonEqual,
  makeWorkspaceKey,
  resolveWorkspaceBotAttribution,
  resolveWorkspaceTopUrgencyBadge,
  stringArraysEqual,
  type SidebarAgentStatus,
  type SidebarWorkspaceItem,
  type SidebarWorkspaceTriageSummary,
} from "../shared/sidebar-model.js";
import {
  fetchFederatedTriageSnapshot,
  type FederatedTriageResult,
} from "./federated-observability.js";
import {
  getTeamCollabHostEntry,
  getTeamCollabHosts,
  refreshHostSnapshot,
  setPreferredSnapshotActorMemberId,
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
  type TeamCollabHostEntry,
} from "./host-registry.js";
import {
  ensureMemberPrefsSyncSubscription,
  reconcileMemberPrefsForSession,
} from "./member-prefs-sync.js";
import {
  ensureHostNotificationFilterStatus,
  getHostNotificationFiltersSnapshot,
  subscribeHostNotificationFilters,
} from "./sound-engine.js";
import {
  getDeviceReaderId,
  isSidebarDevicePreferencesReady,
  isWebDocumentHidden,
  readLocalHostIds,
  subscribeDevicePrefsReady,
  useSidebarPreferenceSelector,
} from "./web.js";
import {
  getLiveWorkspaceRecord,
  getRosterRefreshVersion,
  subscribeLiveWorkspaces,
  useRosterRefreshVersion,
} from "./workspace-store.js";

export type IdentityColor = IdentityColorName;

type PaseoClientInstance = ReturnType<typeof getPaseoClient>;
export type PaseoWorkspaceEntry = Awaited<
  ReturnType<PaseoClientInstance["workspaces"]["list"]>
>["entries"][number];

const SAVED_VIEWS_CACHE_STORAGE_KEY = "team-collab.saved-views-cache.v1" as const;

interface ProviderOptionEntry {
  id: string;
  label: string;
}

interface ProviderModelEntry {
  id: string;
  label: string;
  aliases?: string[];
  thinkingOptions?: ProviderOptionEntry[];
  thinkingSet?: number;
}

interface ProviderDescriptorEntry {
  provider: string;
  label?: string;
  models?: ProviderModelEntry[];
}

interface ProviderSnapshotShape {
  entries?: ProviderDescriptorEntry[];
  compactSnapshot?: {
    entries?: ProviderDescriptorEntry[];
    thinkingSets?: Array<{ options?: ProviderOptionEntry[] }>;
  };
}

interface ResolvedProviderCatalog {
  label: string | null;
  models: Map<string, { label: string; thinking: Map<string, string> }>;
}

export interface ProjectedWorkspaceMeta {
  id: string;
  hostId: string;
  title: string;
  defaultName: string;
  projectId: string;
  projectName: string;
  projectKind: PluginWorkspaceSnapshot["projectKind"];
  branch: string | null;
  directory: string;
  kind: PluginWorkspaceSnapshot["kind"];
  indicator: PluginWorkspaceSnapshot["indicator"];
  labels: readonly string[];
  createdAt: string | null;
  lastPromptAt: string | null;
  statusEnteredAt: string | null;
  diffStat?: PluginWorkspaceSnapshot["diffStat"];
}

export interface ProjectedAgentMeta {
  id: string;
  parentAgentId: string | null;
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  status: PluginAgentSnapshot["status"];
  attentionReason: PluginAgentSnapshot["attentionReason"];
  lastActivityAt: string;
  updatedAt: string;
  createdAt: string;
  owner: WorkspaceOwnerMetadata | null;
  backgroundWorkCount?: number;
  currentModeId?: string | null;
  agentHarnessRole?: string | null;
  agentHarnessPhase?: string | null;
  agentHarnessTier?: string | null;
}

export interface AggregatedAgentInfo {
  agentStatus: SidebarAgentStatus;
  runningAgentCount: number;
  runningMainCount: number;
  runningSubagentCount: number;
  runningAgents?: readonly { provider: string | null; model: string | null; isSubagent: boolean }[];
  provider: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  lastActivityAtMs: number;
  fallbackOwner: WorkspaceOwnerMetadata | null;
  backgroundWorkCount: number;
  currentModeId: string | null;
}

interface OptimisticOwnerEntry {
  owner: WorkspaceOwnerMetadata | null;
  pendingTeam?: PendingTeamMetadata | null;
  isWorktree?: boolean;
  updatedAtMs: number;
}

interface OptimisticNoteEntry {
  note: string | null;
  updatedAtMs: number;
  seq: number;
  inFlight: boolean;
}

interface OptimisticFieldEntry<Value> {
  value: Value;
  updatedAtMs: number;
  seq: number;
  inFlight: boolean;
}

interface OptimisticMigratedToEntry {
  migratedTo: MigratedToMetadata | null;
  lineageId?: string | null;
  updatedAtMs: number;
}

const optimisticOwnersByKey = new Map<string, OptimisticOwnerEntry>();
const optimisticMigratedToByKey = new Map<string, OptimisticMigratedToEntry>();
const optimisticNotesByKey = new Map<string, OptimisticNoteEntry>();
const optimisticIconsByKey = new Map<string, OptimisticFieldEntry<string | null>>();
const optimisticColorsByKey = new Map<string, OptimisticFieldEntry<IdentityColorName | null>>();
const optimisticSoundOverridesByKey = new Map<
  string,
  OptimisticFieldEntry<WorkspaceSoundOverride | null>
>();
let nextOptimisticNoteSeq = 0;
let nextOptimisticAppearanceSeq = 0;
let nextOptimisticSoundSeq = 0;

let cachedSavedViews: SavedSidebarView[] = [];
let hydratedSavedViewsFromStorage = false;

let authoritativePrBaselineByKey = new Map<string, TrackedPullRequestBaseline>();
const activeMergedPrPromptsByKey = new Map<string, MergedPullRequestPromptCandidate>();
const dismissedMergedPrKeys = new Set<string>();
const EMPTY_MERGED_PR_PROMPTS: readonly MergedPullRequestPromptCandidate[] = Object.freeze([]);
let mergedPrPromptsSnapshot: readonly MergedPullRequestPromptCandidate[] = EMPTY_MERGED_PR_PROMPTS;
const mergedPrPromptListeners = new Set<() => void>();

function emitMergedPrPromptChange(): void {
  for (const listener of mergedPrPromptListeners) {
    listener();
  }
}

function subscribeMergedPrPrompts(listener: () => void): () => void {
  mergedPrPromptListeners.add(listener);
  return () => {
    mergedPrPromptListeners.delete(listener);
  };
}

function getMergedPrPromptsSnapshot(): readonly MergedPullRequestPromptCandidate[] {
  return mergedPrPromptsSnapshot;
}

function mergedPrPromptListsEqual(
  a: readonly MergedPullRequestPromptCandidate[],
  b: readonly MergedPullRequestPromptCandidate[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const itemA = a[i].item;
    const itemB = b[i].item;
    const crA = a[i].changeRequest;
    const crB = b[i].changeRequest;
    if (
      a[i].dismissKey !== b[i].dismissKey ||
      crA.url !== crB.url ||
      crA.state !== crB.state ||
      crA.number !== crB.number ||
      crA.forgeKind !== crB.forgeKind ||
      crA.isAuthoritative !== crB.isAuthoritative
    ) {
      return false;
    }
    if (itemA === itemB) {
      continue;
    }
    if (
      itemA.key !== itemB.key ||
      itemA.hostId !== itemB.hostId ||
      itemA.workspaceId !== itemB.workspaceId ||
      itemA.title !== itemB.title ||
      itemA.agentStatus !== itemB.agentStatus ||
      itemA.runningAgentCount !== itemB.runningAgentCount ||
      (itemA.triage?.runningCount ?? null) !== (itemB.triage?.runningCount ?? null) ||
      (itemA.triage?.delegatedRunningCount ?? null) !==
        (itemB.triage?.delegatedRunningCount ?? null) ||
      itemA.gitStateKnown !== itemB.gitStateKnown ||
      itemA.gitDirty !== itemB.gitDirty ||
      (itemA.gitAhead ?? 0) !== (itemB.gitAhead ?? 0) ||
      itemA.projectKind !== itemB.projectKind ||
      itemA.isWorktree !== itemB.isWorktree ||
      itemA.teamCollabEnabledOnHost !== itemB.teamCollabEnabledOnHost ||
      (itemA.owner?.id ?? null) !== (itemB.owner?.id ?? null) ||
      (itemA.naming?.locked ?? false) !== (itemB.naming?.locked ?? false) ||
      (itemA.naming?.status ?? null) !== (itemB.naming?.status ?? null) ||
      (itemA.changeRequest?.isAuthoritative ?? null) !==
        (itemB.changeRequest?.isAuthoritative ?? null) ||
      (itemA.changeRequest?.state ?? null) !== (itemB.changeRequest?.state ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function updateMergedPrPromptsSnapshot(
  nextPrompts: readonly MergedPullRequestPromptCandidate[],
): readonly MergedPullRequestPromptCandidate[] {
  if (!mergedPrPromptListsEqual(mergedPrPromptsSnapshot, nextPrompts)) {
    mergedPrPromptsSnapshot =
      nextPrompts.length === 0 ? EMPTY_MERGED_PR_PROMPTS : Object.freeze([...nextPrompts]);
    emitMergedPrPromptChange();
  }
  return mergedPrPromptsSnapshot;
}

const optimisticListeners = new Set<() => void>();
let optimisticVersion = 0;

function emitOptimisticChange(): void {
  optimisticVersion += 1;
  for (const listener of optimisticListeners) {
    listener();
  }
}

function subscribeOptimisticOwners(listener: () => void): () => void {
  optimisticListeners.add(listener);
  return () => {
    optimisticListeners.delete(listener);
  };
}

export function setOptimisticCrossHostOwner(
  hostId: string,
  workspaceId: string,
  owner: WorkspaceOwnerMetadata | null,
  isWorktree?: boolean,
  pendingTeam?: PendingTeamMetadata | null,
): void {
  const key = makeWorkspaceKey(hostId, workspaceId);
  const nextEntry: OptimisticOwnerEntry = {
    owner,
    isWorktree,
    updatedAtMs: Date.now(),
  };
  if (pendingTeam !== undefined) {
    nextEntry.pendingTeam = pendingTeam;
  } else if (owner !== null) {
    nextEntry.pendingTeam = null;
  }
  optimisticOwnersByKey.set(key, nextEntry);
  emitOptimisticChange();
}

export function setOptimisticCrossHostMigratedTo(
  hostId: string,
  workspaceId: string,
  migratedTo: MigratedToMetadata | null,
  lineageId?: string | null,
): void {
  const key = makeWorkspaceKey(hostId, workspaceId);
  optimisticMigratedToByKey.set(key, {
    migratedTo,
    lineageId,
    updatedAtMs: Date.now(),
  });
  emitOptimisticChange();
}

export async function assignCrossHostWorkspace(
  hostId: string,
  workspaceId: string,
  memberId: string | null,
): Promise<TeamCollabWorkspaceAssignOutput> {
  const entry = getTeamCollabHostEntry(hostId);
  if (!entry) {
    throw new Error(`Team Collab is not active on host ${hostId}`);
  }
  const result = await entry.assignWorkspace(workspaceId, memberId);
  setOptimisticCrossHostOwner(hostId, workspaceId, result.owner, result.isWorktree, null);
  void refreshHostSnapshot(hostId, [workspaceId]).catch(() => {
    // Snapshot will reconcile on next periodic tick if immediate refresh fails
  });
  return result;
}

export function resolveEffectiveWorkspaceNote(
  hostId: string,
  workspaceId: string,
  metadata?: unknown,
): string | null {
  const key = makeWorkspaceKey(hostId, workspaceId);
  const optimistic = optimisticNotesByKey.get(key);
  if (optimistic !== undefined) {
    return optimistic.note;
  }
  const sourceMeta =
    metadata !== undefined
      ? metadata
      : remoteHostStates.get(hostId)?.workspaces.get(workspaceId)?.metadata;
  return parseWorkspaceNoteMetadata(sourceMeta);
}

export async function saveCrossHostWorkspaceNote(
  hostId: string,
  workspaceId: string,
  rawNote: string | null,
): Promise<string | null> {
  const sanitized = sanitizeWorkspaceNoteInput(rawNote);
  const key = makeWorkspaceKey(hostId, workspaceId);
  const previousOptimistic = optimisticNotesByKey.get(key);
  const seq = ++nextOptimisticNoteSeq;

  optimisticNotesByKey.set(key, {
    note: sanitized,
    updatedAtMs: Date.now(),
    seq,
    inFlight: true,
  });
  emitOptimisticChange();

  try {
    const customClient = customClientConnect ? customClientConnect(hostId) : null;
    if (customClient?.workspaces.ref) {
      await customClient.workspaces
        .ref(workspaceId)
        .setMetadata({ [TEAM_COLLAB_NOTE_META_KEY]: sanitized });
    } else {
      await getPaseoClient(hostId)
        .workspaces.ref(workspaceId)
        .setMetadata({ [TEAM_COLLAB_NOTE_META_KEY]: sanitized });
    }

    const current = optimisticNotesByKey.get(key);
    if (current && current.seq === seq) {
      const liveWs = remoteHostStates.get(hostId)?.workspaces.get(workspaceId);
      if (liveWs && parseWorkspaceNoteMetadata(liveWs.metadata) === sanitized) {
        optimisticNotesByKey.delete(key);
      } else {
        optimisticNotesByKey.set(key, {
          note: sanitized,
          updatedAtMs: Date.now(),
          seq,
          inFlight: false,
        });
      }
      emitOptimisticChange();
    }
    return sanitized;
  } catch (error) {
    const current = optimisticNotesByKey.get(key);
    if (current && current.seq === seq) {
      if (previousOptimistic && !previousOptimistic.inFlight) {
        optimisticNotesByKey.set(key, { ...previousOptimistic, inFlight: false });
      } else {
        optimisticNotesByKey.delete(key);
      }
      emitOptimisticChange();
    }
    throw error;
  }
}

export function resolveEffectiveWorkspaceIcon(
  hostId: string,
  workspaceId: string,
  metadata?: unknown,
): string | null {
  const key = makeWorkspaceKey(hostId, workspaceId);
  const optimistic = optimisticIconsByKey.get(key);
  if (optimistic !== undefined) {
    return optimistic.value;
  }
  const sourceMeta =
    metadata !== undefined
      ? metadata
      : remoteHostStates.get(hostId)?.workspaces.get(workspaceId)?.metadata;
  return parseWorkspaceIconMetadata(sourceMeta);
}

export function resolveEffectiveWorkspaceColor(
  hostId: string,
  workspaceId: string,
  metadata?: unknown,
): IdentityColorName | null {
  const key = makeWorkspaceKey(hostId, workspaceId);
  const optimistic = optimisticColorsByKey.get(key);
  if (optimistic !== undefined) {
    return optimistic.value;
  }
  const sourceMeta =
    metadata !== undefined
      ? metadata
      : remoteHostStates.get(hostId)?.workspaces.get(workspaceId)?.metadata;
  return parseWorkspaceColorMetadata(sourceMeta);
}

export interface WorkspaceAppearancePatch {
  readonly icon?: string | null;
  readonly color?: IdentityColorName | null;
}

export interface SavedWorkspaceAppearanceResult {
  readonly icon?: string | null;
  readonly color?: IdentityColorName | null;
}

export async function saveCrossHostWorkspaceAppearance(
  hostId: string,
  workspaceId: string,
  patch: WorkspaceAppearancePatch,
): Promise<SavedWorkspaceAppearanceResult> {
  const hasIcon = Object.prototype.hasOwnProperty.call(patch, "icon");
  const hasColor = Object.prototype.hasOwnProperty.call(patch, "color");
  if (!hasIcon && !hasColor) {
    return {};
  }

  const sanitizedIcon = hasIcon ? sanitizeWorkspaceIconInput(patch.icon) : undefined;
  const sanitizedColor = hasColor ? sanitizeWorkspaceColorInput(patch.color) : undefined;

  const key = makeWorkspaceKey(hostId, workspaceId);
  const prevIconOptimistic = hasIcon ? optimisticIconsByKey.get(key) : undefined;
  const prevColorOptimistic = hasColor ? optimisticColorsByKey.get(key) : undefined;
  const seq = ++nextOptimisticAppearanceSeq;
  const now = Date.now();

  const metadataPatch: Record<string, string | null> = {};
  if (hasIcon) {
    metadataPatch[TEAM_COLLAB_ICON_META_KEY] = sanitizedIcon ?? null;
    optimisticIconsByKey.set(key, {
      value: sanitizedIcon ?? null,
      updatedAtMs: now,
      seq,
      inFlight: true,
    });
  }
  if (hasColor) {
    metadataPatch[TEAM_COLLAB_COLOR_META_KEY] = sanitizedColor ?? null;
    optimisticColorsByKey.set(key, {
      value: sanitizedColor ?? null,
      updatedAtMs: now,
      seq,
      inFlight: true,
    });
  }
  emitOptimisticChange();

  try {
    const customClient = customClientConnect ? customClientConnect(hostId) : null;
    if (customClient?.workspaces.ref) {
      await customClient.workspaces.ref(workspaceId).setMetadata(metadataPatch);
    } else {
      await getPaseoClient(hostId).workspaces.ref(workspaceId).setMetadata(metadataPatch);
    }

    const liveWs = remoteHostStates.get(hostId)?.workspaces.get(workspaceId);
    let changed = false;

    if (hasIcon) {
      const currentIcon = optimisticIconsByKey.get(key);
      if (currentIcon && currentIcon.seq === seq) {
        if (liveWs && parseWorkspaceIconMetadata(liveWs.metadata) === (sanitizedIcon ?? null)) {
          optimisticIconsByKey.delete(key);
        } else {
          optimisticIconsByKey.set(key, {
            value: sanitizedIcon ?? null,
            updatedAtMs: Date.now(),
            seq,
            inFlight: false,
          });
        }
        changed = true;
      }
    }

    if (hasColor) {
      const currentColor = optimisticColorsByKey.get(key);
      if (currentColor && currentColor.seq === seq) {
        if (liveWs && parseWorkspaceColorMetadata(liveWs.metadata) === (sanitizedColor ?? null)) {
          optimisticColorsByKey.delete(key);
        } else {
          optimisticColorsByKey.set(key, {
            value: sanitizedColor ?? null,
            updatedAtMs: Date.now(),
            seq,
            inFlight: false,
          });
        }
        changed = true;
      }
    }

    if (changed) {
      emitOptimisticChange();
    }

    return {
      ...(hasIcon ? { icon: sanitizedIcon ?? null } : {}),
      ...(hasColor ? { color: sanitizedColor ?? null } : {}),
    };
  } catch (error) {
    let rolledBack = false;

    if (hasIcon) {
      const currentIcon = optimisticIconsByKey.get(key);
      if (currentIcon && currentIcon.seq === seq) {
        if (prevIconOptimistic && !prevIconOptimistic.inFlight) {
          optimisticIconsByKey.set(key, { ...prevIconOptimistic, inFlight: false });
        } else {
          optimisticIconsByKey.delete(key);
        }
        rolledBack = true;
      }
    }

    if (hasColor) {
      const currentColor = optimisticColorsByKey.get(key);
      if (currentColor && currentColor.seq === seq) {
        if (prevColorOptimistic && !prevColorOptimistic.inFlight) {
          optimisticColorsByKey.set(key, { ...prevColorOptimistic, inFlight: false });
        } else {
          optimisticColorsByKey.delete(key);
        }
        rolledBack = true;
      }
    }

    if (rolledBack) {
      emitOptimisticChange();
    }
    throw error;
  }
}

function soundOverridesEqual(
  a: WorkspaceSoundOverride | null | undefined,
  b: WorkspaceSoundOverride | null | undefined,
): boolean {
  const normA = serializeWorkspaceSoundOverrideMetadata(a);
  const normB = serializeWorkspaceSoundOverrideMetadata(b);
  if (!normA && !normB) return true;
  if (!normA || !normB) return false;
  return (
    normA.muted === normB.muted &&
    normA.packId === normB.packId &&
    normA.completedToneId === normB.completedToneId &&
    normA.waitingToneId === normB.waitingToneId
  );
}

export function getPendingOptimisticWorkspaceSoundOverride(
  hostId: string,
  workspaceId: string,
): { hasPending: boolean; value: WorkspaceSoundOverride | null } {
  const key = makeWorkspaceKey(hostId, workspaceId);
  const optimistic = optimisticSoundOverridesByKey.get(key);
  if (
    optimistic !== undefined &&
    (optimistic.inFlight || Date.now() - optimistic.updatedAtMs < 3_000)
  ) {
    return { hasPending: true, value: optimistic.value };
  }
  return { hasPending: false, value: null };
}

export function resolveEffectiveWorkspaceSoundOverride(
  hostId: string,
  workspaceId: string,
  metadata?: unknown,
): WorkspaceSoundOverride | null {
  const key = makeWorkspaceKey(hostId, workspaceId);
  const optimistic = optimisticSoundOverridesByKey.get(key);
  if (optimistic !== undefined) {
    return optimistic.value;
  }
  if (metadata !== undefined) {
    return serializeWorkspaceSoundOverrideMetadata(parseWorkspaceSoundOverrideMetadata(metadata));
  }
  const remoteMeta = remoteHostStates.get(hostId)?.workspaces.get(workspaceId)?.metadata;
  if (remoteMeta !== undefined) {
    return serializeWorkspaceSoundOverrideMetadata(parseWorkspaceSoundOverrideMetadata(remoteMeta));
  }
  const live = getLiveWorkspaceRecord(workspaceId);
  return live?.soundOverride ? serializeWorkspaceSoundOverrideMetadata(live.soundOverride) : null;
}

export async function saveCrossHostWorkspaceSoundOverride(
  hostId: string,
  workspaceId: string,
  override: WorkspaceSoundOverride | null,
): Promise<WorkspaceSoundOverride | null> {
  const normalized = serializeWorkspaceSoundOverrideMetadata(override);
  const key = makeWorkspaceKey(hostId, workspaceId);
  const previousOptimistic = optimisticSoundOverridesByKey.get(key);
  const seq = ++nextOptimisticSoundSeq;

  optimisticSoundOverridesByKey.set(key, {
    value: normalized,
    updatedAtMs: Date.now(),
    seq,
    inFlight: true,
  });
  emitOptimisticChange();

  try {
    const customClient = customClientConnect ? customClientConnect(hostId) : null;
    if (customClient?.workspaces.ref) {
      await customClient.workspaces
        .ref(workspaceId)
        .setMetadata({ [TEAM_COLLAB_SOUND_META_KEY]: normalized });
    } else {
      await getPaseoClient(hostId)
        .workspaces.ref(workspaceId)
        .setMetadata({ [TEAM_COLLAB_SOUND_META_KEY]: normalized });
    }

    const current = optimisticSoundOverridesByKey.get(key);
    if (current && current.seq === seq) {
      const liveWs = remoteHostStates.get(hostId)?.workspaces.get(workspaceId);
      const liveParsed = liveWs
        ? serializeWorkspaceSoundOverrideMetadata(
            parseWorkspaceSoundOverrideMetadata(liveWs.metadata),
          )
        : undefined;
      if (liveWs && soundOverridesEqual(liveParsed, normalized)) {
        optimisticSoundOverridesByKey.delete(key);
      } else {
        optimisticSoundOverridesByKey.set(key, {
          value: normalized,
          updatedAtMs: Date.now(),
          seq,
          inFlight: false,
        });
      }
      emitOptimisticChange();
    }
    return normalized;
  } catch (error) {
    const current = optimisticSoundOverridesByKey.get(key);
    if (current && current.seq === seq) {
      if (previousOptimistic && !previousOptimistic.inFlight) {
        optimisticSoundOverridesByKey.set(key, { ...previousOptimistic, inFlight: false });
      } else {
        optimisticSoundOverridesByKey.delete(key);
      }
      emitOptimisticChange();
    }
    throw error;
  }
}

export function useWorkspaceSoundOverride(
  hostId: string | null,
  workspaceId: string | null,
  metadata?: unknown,
): WorkspaceSoundOverride | null {
  useSyncExternalStore(
    subscribeOptimisticOwners,
    () => optimisticVersion,
    () => optimisticVersion,
  );
  useSyncExternalStore(
    subscribeLiveWorkspaces,
    () => (workspaceId ? (getLiveWorkspaceRecord(workspaceId)?.soundOverride ?? null) : null),
    () => (workspaceId ? (getLiveWorkspaceRecord(workspaceId)?.soundOverride ?? null) : null),
  );
  if (!hostId || !workspaceId) {
    return null;
  }
  return resolveEffectiveWorkspaceSoundOverride(hostId, workspaceId, metadata);
}

function getWebStorageForSavedViews(): {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
} | null {
  if (Platform.OS !== "web") {
    return null;
  }
  try {
    const candidate = (
      globalThis as {
        localStorage?: {
          getItem(key: string): string | null;
          setItem(key: string, value: string): void;
        };
      }
    ).localStorage;
    return candidate && typeof candidate.getItem === "function" ? candidate : null;
  } catch {
    return null;
  }
}

function parseSavedViewsFromWebStorage(): SavedSidebarView[] {
  const storage = getWebStorageForSavedViews();
  if (!storage) {
    return [];
  }
  try {
    const raw = storage.getItem(SAVED_VIEWS_CACHE_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const validated: SavedSidebarView[] = [];
    for (const entry of parsed) {
      const check = SavedSidebarViewSchema.safeParse(entry);
      if (check.success) {
        validated.push(check.data);
      }
    }
    return pruneSavedViewsToLimit(mergeSavedViewsAcrossHosts([validated]), 50);
  } catch {
    return [];
  }
}

function readSavedViewsCachePure(): readonly SavedSidebarView[] {
  if (hydratedSavedViewsFromStorage) {
    return cachedSavedViews;
  }
  return parseSavedViewsFromWebStorage();
}

function savedViewListsEqual(
  a: readonly SavedSidebarView[],
  b: readonly SavedSidebarView[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].updatedAt !== b[i].updatedAt ||
      (a[i].deletedAt ?? null) !== (b[i].deletedAt ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function ensureSavedViewsCacheHydrated(): SavedSidebarView[] {
  if (!hydratedSavedViewsFromStorage) {
    hydratedSavedViewsFromStorage = true;
    cachedSavedViews = parseSavedViewsFromWebStorage();
  }
  return cachedSavedViews;
}

function persistSavedViewsCache(views: readonly SavedSidebarView[]): void {
  cachedSavedViews = [...views];
  hydratedSavedViewsFromStorage = true;
  const storage = getWebStorageForSavedViews();
  if (storage) {
    try {
      storage.setItem(SAVED_VIEWS_CACHE_STORAGE_KEY, JSON.stringify(cachedSavedViews));
    } catch {
      // Ignore storage quota rejections
    }
  }
}

export async function saveCrossHostSavedViews(
  nextViews: readonly SavedSidebarView[],
): Promise<SavedSidebarView[]> {
  const previousCached = [...ensureSavedViewsCacheHydrated()];
  const hostEntries = getTeamCollabHosts();
  const currentMerged = mergeSavedViewsAcrossHosts([
    previousCached,
    ...hostEntries.map((h) => h.latestSnapshot?.savedViews ?? []),
  ]);

  const incomingById = new Map<string, SavedSidebarView>();
  for (const view of nextViews) {
    if (view && view.id) {
      incomingById.set(view.id, view);
    }
  }

  const nowIso = new Date().toISOString();
  const autoTombstones: SavedSidebarView[] = [];
  for (const existing of currentMerged) {
    if (!existing.deletedAt && !incomingById.has(existing.id)) {
      autoTombstones.push({
        ...existing,
        updatedAt: nowIso,
        deletedAt: nowIso,
      });
    }
  }

  const mergedPayload = pruneSavedViewsToLimit(
    mergeSavedViewsAcrossHosts([currentMerged, nextViews, autoTombstones]),
    50,
  );

  persistSavedViewsCache(mergedPayload);
  emitOptimisticChange();

  const capableHosts = hostEntries.filter((h) => Boolean(h.hostId && h.saveSavedViews));
  if (capableHosts.length === 0) {
    return getVisibleSavedViews(mergedPayload);
  }

  const settled = await Promise.allSettled(
    capableHosts.map((h) => h.saveSavedViews!(mergedPayload)),
  );

  const serverLists: SavedSidebarView[][] = [];
  let firstError: unknown = null;
  for (const res of settled) {
    if (res.status === "fulfilled") {
      serverLists.push(res.value.savedViews);
    } else if (firstError === null) {
      firstError = res.reason;
    }
  }

  if (serverLists.length === 0 && firstError !== null) {
    persistSavedViewsCache(previousCached);
    emitOptimisticChange();
    throw firstError;
  }

  const reconciled = pruneSavedViewsToLimit(
    mergeSavedViewsAcrossHosts([mergedPayload, ...serverLists]),
    50,
  );
  persistSavedViewsCache(reconciled);
  emitOptimisticChange();
  return getVisibleSavedViews(reconciled);
}

export function reconcileModuleMergedPrPrompts(
  items: readonly SidebarWorkspaceItem[],
): readonly MergedPullRequestPromptCandidate[] {
  const { nextMap, promptCandidates } = reconcileAuthoritativeMergeTransitions(
    authoritativePrBaselineByKey,
    items,
    dismissedMergedPrKeys,
  );
  authoritativePrBaselineByKey = nextMap;

  for (const candidate of promptCandidates) {
    activeMergedPrPromptsByKey.set(candidate.dismissKey, candidate);
  }

  const itemsByKey = new Map<string, SidebarWorkspaceItem>();
  for (const item of items) {
    itemsByKey.set(item.key, item);
  }

  for (const [dismissKey, existing] of Array.from(activeMergedPrPromptsByKey.entries())) {
    if (dismissedMergedPrKeys.has(dismissKey) || dismissedMergedPrKeys.has(existing.item.key)) {
      activeMergedPrPromptsByKey.delete(dismissKey);
      continue;
    }
    const liveItem = itemsByKey.get(existing.item.key);
    if (!liveItem) {
      activeMergedPrPromptsByKey.delete(dismissKey);
      continue;
    }
    const liveCr = liveItem.changeRequest;
    if (
      liveCr &&
      liveCr.isAuthoritative &&
      liveCr.state !== "merged" &&
      liveCr.state !== "unknown"
    ) {
      activeMergedPrPromptsByKey.delete(dismissKey);
      continue;
    }
    activeMergedPrPromptsByKey.set(dismissKey, {
      ...existing,
      item: liveItem,
      changeRequest: liveCr ?? existing.changeRequest,
    });
  }

  return updateMergedPrPromptsSnapshot(Array.from(activeMergedPrPromptsByKey.values()));
}

export function dismissMergedPrPrompt(promptKey: string): void {
  const trimmed = promptKey.trim();
  if (!trimmed) {
    return;
  }
  dismissedMergedPrKeys.add(trimmed);
  activeMergedPrPromptsByKey.delete(trimmed);
  for (const [key, candidate] of Array.from(activeMergedPrPromptsByKey.entries())) {
    if (candidate.item.key === trimmed) {
      activeMergedPrPromptsByKey.delete(key);
    }
  }
  updateMergedPrPromptsSnapshot(Array.from(activeMergedPrPromptsByKey.values()));
  emitOptimisticChange();
}

export const WORKSPACE_LIST_PAGE_LIMIT = 200;
const MAX_WORKSPACE_PAGINATION_PAGES = 20;
const RECONNECT_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000, 30_000] as const;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

export interface RemoteWorkspacePageInfo {
  hasMore: boolean;
  nextCursor: string | null;
  prevCursor?: string | null;
}

export interface RemoteWorkspaceListPage {
  entries: PaseoWorkspaceEntry[];
  pageInfo?: RemoteWorkspacePageInfo;
}

export interface RemoteWorkspaceSubscriptionObserver {
  snapshot(snapshot: { entries: PaseoWorkspaceEntry[]; pageInfo?: RemoteWorkspacePageInfo }): void;
  update(message: { readonly type: string; readonly payload?: unknown }): void;
  error?(error: unknown): void;
}

export interface RemoteWorkspaceSubscriptionHandle {
  subscribe(observer: RemoteWorkspaceSubscriptionObserver): () => void;
  release(): Promise<void>;
}

export interface RemoteWorkspaceSubscribedListPage extends RemoteWorkspaceListPage {
  subscription: RemoteWorkspaceSubscriptionHandle;
}

export interface RemoteWorkspaceHostClient {
  readonly workspaces: {
    list(options: {
      subscribe: Record<string, never>;
      page: { limit: number; cursor?: string };
    }): Promise<RemoteWorkspaceSubscribedListPage>;
    list(options: { page: { limit: number; cursor?: string } }): Promise<RemoteWorkspaceListPage>;
    ref?(workspaceId: string): {
      setMetadata(patch: Record<string, unknown>): Promise<void>;
    };
  };
  readonly providers: {
    snapshot(): Promise<unknown>;
    subscribe(handler: () => void): () => void;
  };
}

export type RemoteHostClientConnect = (hostId: string) => RemoteWorkspaceHostClient;

let customClientConnect: RemoteHostClientConnect | null = null;

function resolveHostClient(hostId: string): RemoteWorkspaceHostClient {
  if (customClientConnect) {
    return customClientConnect(hostId);
  }
  return getPaseoClient(hostId);
}

type WorkspaceStreamUpdatePayload =
  | { readonly kind: "upsert"; readonly workspace: PaseoWorkspaceEntry }
  | { readonly kind: "remove" | "delete"; readonly id: string };

function isWorkspaceStreamUpdatePayload(payload: unknown): payload is WorkspaceStreamUpdatePayload {
  if (!payload || typeof payload !== "object") {
    return false;
  }
  const candidate = payload as Record<string, unknown>;
  if (candidate.kind === "upsert") {
    const ws = candidate.workspace;
    return Boolean(ws && typeof ws === "object" && typeof (ws as { id?: unknown }).id === "string");
  }
  if (candidate.kind === "remove" || candidate.kind === "delete") {
    return typeof candidate.id === "string";
  }
  return false;
}

interface HostWorkspaceSubscriptionState {
  workspaces: Map<string, PaseoWorkspaceEntry>;
  upsertedIdsSinceSnapshot: Set<string>;
  deletedIdsSinceSnapshot: Set<string>;
  snapshotEpoch: number;
  disposed: boolean;
  stop: () => void;
}

const remoteHostStates = new Map<string, HostWorkspaceSubscriptionState>();
const reconnectTimersByHost = new Map<string, ReturnType<typeof setTimeout>>();
const reconnectAttemptsByHost = new Map<string, number>();
let watchedHostIds = new Set<string>();
let activeConsumerCount = 0;

const remoteWorkspaceListeners = new Set<() => void>();
let remoteWorkspaceVersion = 0;
let remoteNotifyScheduled = false;

function flushRemoteWorkspaceNotifications(): void {
  if (!remoteNotifyScheduled) {
    return;
  }
  remoteNotifyScheduled = false;
  remoteWorkspaceVersion += 1;
  for (const listener of remoteWorkspaceListeners) {
    listener();
  }
}

function notifyRemoteWorkspaces(): void {
  if (remoteNotifyScheduled) {
    return;
  }
  remoteNotifyScheduled = true;
  queueMicrotask(flushRemoteWorkspaceNotifications);
}

function subscribeRemoteWorkspaces(listener: () => void): () => void {
  remoteWorkspaceListeners.add(listener);
  return () => {
    remoteWorkspaceListeners.delete(listener);
  };
}

const providerCatalogsByHost = new Map<string, Map<string, ResolvedProviderCatalog>>();
const providerUnsubByHost = new Map<string, () => void>();
const providerListeners = new Set<() => void>();
let providerCatalogVersion = 0;

function notifyProviderCatalogs(): void {
  providerCatalogVersion += 1;
  for (const listener of providerListeners) {
    listener();
  }
}

function subscribeProviderCatalogs(listener: () => void): () => void {
  providerListeners.add(listener);
  return () => {
    providerListeners.delete(listener);
  };
}

function clearHostReconnectTimer(hostId: string): void {
  const timer = reconnectTimersByHost.get(hostId);
  if (timer !== undefined) {
    clearTimeout(timer);
    reconnectTimersByHost.delete(hostId);
  }
}

function cleanupHostProviderCatalog(hostId: string): void {
  const unsub = providerUnsubByHost.get(hostId);
  providerUnsubByHost.delete(hostId);
  const removedCatalog = providerCatalogsByHost.delete(hostId);
  if (unsub) {
    try {
      unsub();
    } catch (error) {
      console.warn(`[TeamCollab] Failed to unsubscribe provider catalog on host ${hostId}:`, error);
    }
  }
  if (removedCatalog) {
    notifyProviderCatalogs();
  }
}

function scheduleHostReconnect(hostId: string): void {
  clearHostReconnectTimer(hostId);
  if (activeConsumerCount <= 0 || !watchedHostIds.has(hostId)) {
    return;
  }
  const attempt = reconnectAttemptsByHost.get(hostId) ?? 0;
  const delayIndex = Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1);
  const delayMs = RECONNECT_BACKOFF_MS[delayIndex];
  reconnectAttemptsByHost.set(hostId, attempt + 1);

  const timer = setTimeout(() => {
    reconnectTimersByHost.delete(hostId);
    if (activeConsumerCount <= 0 || !watchedHostIds.has(hostId)) {
      return;
    }
    if (!remoteHostStates.has(hostId)) {
      watchHostWorkspaces(hostId);
    }
  }, delayMs);
  reconnectTimersByHost.set(hostId, timer);
}

async function fetchRemainingWorkspacePages(params: {
  hostId: string;
  client: RemoteWorkspaceHostClient;
  state: HostWorkspaceSubscriptionState;
  epoch: number;
  initialPageInfo: RemoteWorkspacePageInfo | undefined;
}): Promise<void> {
  const { hostId, client, state, epoch, initialPageInfo } = params;
  if (!initialPageInfo?.hasMore || !initialPageInfo.nextCursor) {
    return;
  }

  let cursor: string | null = initialPageInfo.nextCursor;
  const seenCursors = new Set<string>();
  let pagesFetched = 0;

  while (cursor && pagesFetched < MAX_WORKSPACE_PAGINATION_PAGES) {
    if (seenCursors.has(cursor)) {
      break;
    }
    seenCursors.add(cursor);
    if (state.disposed || remoteHostStates.get(hostId) !== state || state.snapshotEpoch !== epoch) {
      return;
    }

    let pageResult: RemoteWorkspaceListPage;
    try {
      pageResult = await client.workspaces.list({
        page: { limit: WORKSPACE_LIST_PAGE_LIMIT, cursor },
      });
    } catch (error) {
      console.warn(
        `[TeamCollab] Failed to fetch paginated workspaces on host ${hostId} (cursor=${cursor}):`,
        error,
      );
      return;
    }

    if (state.disposed || remoteHostStates.get(hostId) !== state || state.snapshotEpoch !== epoch) {
      return;
    }

    pagesFetched += 1;
    let mergedAny = false;
    for (const ws of pageResult.entries) {
      if (state.deletedIdsSinceSnapshot.has(ws.id) || state.upsertedIdsSinceSnapshot.has(ws.id)) {
        continue;
      }
      state.workspaces.set(ws.id, ws);
      reconcileSingleOptimistic(hostId, ws);
      mergedAny = true;
    }
    if (mergedAny) {
      notifyRemoteWorkspaces();
    }

    if (pageResult.pageInfo?.hasMore && pageResult.pageInfo.nextCursor) {
      cursor = pageResult.pageInfo.nextCursor;
    } else {
      cursor = null;
    }
  }
}

function watchHostWorkspaces(hostId: string): void {
  clearHostReconnectTimer(hostId);

  const state: HostWorkspaceSubscriptionState = {
    workspaces: new Map(),
    upsertedIdsSinceSnapshot: new Set(),
    deletedIdsSinceSnapshot: new Set(),
    snapshotEpoch: 0,
    disposed: false,
    stop: () => {
      state.disposed = true;
    },
  };
  remoteHostStates.set(hostId, state);

  let client: RemoteWorkspaceHostClient;
  try {
    client = resolveHostClient(hostId);
  } catch (error) {
    state.disposed = true;
    remoteHostStates.delete(hostId);
    console.warn(`[TeamCollab] Failed to connect Paseo client for host ${hostId}:`, error);
    cleanupHostProviderCatalog(hostId);
    scheduleHostReconnect(hostId);
    return;
  }

  void client.workspaces.list({ subscribe: {}, page: { limit: WORKSPACE_LIST_PAGE_LIMIT } }).then(
    (result) => {
      if (state.disposed || remoteHostStates.get(hostId) !== state) {
        void Promise.resolve(result.subscription.release()).catch(() => {});
        return;
      }
      reconnectAttemptsByHost.delete(hostId);
      state.snapshotEpoch += 1;
      const initialEpoch = state.snapshotEpoch;
      state.upsertedIdsSinceSnapshot.clear();
      state.deletedIdsSinceSnapshot.clear();
      state.workspaces = new Map(result.entries.map((ws) => [ws.id, ws]));
      reconcileOptimisticWithAuthoritative(hostId, state.workspaces);
      notifyRemoteWorkspaces();

      let released = false;
      const unobserve = result.subscription.subscribe({
        snapshot: (snap) => {
          if (state.disposed || remoteHostStates.get(hostId) !== state) {
            return;
          }
          state.snapshotEpoch += 1;
          const snapEpoch = state.snapshotEpoch;
          state.upsertedIdsSinceSnapshot.clear();
          state.deletedIdsSinceSnapshot.clear();
          state.workspaces = new Map(snap.entries.map((ws) => [ws.id, ws]));
          reconcileOptimisticWithAuthoritative(hostId, state.workspaces);
          notifyRemoteWorkspaces();
          void fetchRemainingWorkspacePages({
            hostId,
            client,
            state,
            epoch: snapEpoch,
            initialPageInfo: snap.pageInfo,
          });
        },
        update: (message) => {
          if (state.disposed || remoteHostStates.get(hostId) !== state) {
            return;
          }
          if (message.type !== "workspace_update") {
            return;
          }
          if (!isWorkspaceStreamUpdatePayload(message.payload)) {
            return;
          }
          if (message.payload.kind === "upsert") {
            const ws = message.payload.workspace;
            state.upsertedIdsSinceSnapshot.add(ws.id);
            state.deletedIdsSinceSnapshot.delete(ws.id);
            state.workspaces.set(ws.id, ws);
            reconcileSingleOptimistic(hostId, ws);
          } else {
            const removedId = message.payload.id;
            state.deletedIdsSinceSnapshot.add(removedId);
            state.upsertedIdsSinceSnapshot.delete(removedId);
            state.workspaces.delete(removedId);
            const removedKey = makeWorkspaceKey(hostId, removedId);
            optimisticOwnersByKey.delete(removedKey);
            optimisticNotesByKey.delete(removedKey);
            optimisticIconsByKey.delete(removedKey);
            optimisticColorsByKey.delete(removedKey);
            optimisticSoundOverridesByKey.delete(removedKey);
          }
          notifyRemoteWorkspaces();
        },
        error: (error) => {
          console.warn(`[TeamCollab] Workspace subscription error on host ${hostId}:`, error);
          if (remoteHostStates.get(hostId) === state) {
            state.stop();
            remoteHostStates.delete(hostId);
            cleanupHostProviderCatalog(hostId);
            notifyRemoteWorkspaces();
            scheduleHostReconnect(hostId);
          }
        },
      });

      state.stop = () => {
        if (released) {
          return;
        }
        released = true;
        state.disposed = true;
        clearHostReconnectTimer(hostId);
        unobserve();
        void Promise.resolve(result.subscription.release()).catch(() => {});
      };

      ensureProviderCatalogLoaded(hostId);
      void fetchRemainingWorkspacePages({
        hostId,
        client,
        state,
        epoch: initialEpoch,
        initialPageInfo: result.pageInfo,
      });
    },
    (error) => {
      console.warn(`[TeamCollab] Failed to list/subscribe workspaces on host ${hostId}:`, error);
      if (remoteHostStates.get(hostId) === state) {
        state.disposed = true;
        remoteHostStates.delete(hostId);
        cleanupHostProviderCatalog(hostId);
        notifyRemoteWorkspaces();
        scheduleHostReconnect(hostId);
      }
    },
  );
}

function reconcileSingleOptimistic(hostId: string, ws: PaseoWorkspaceEntry): void {
  const key = makeWorkspaceKey(hostId, ws.id);
  const optimistic = optimisticOwnersByKey.get(key);
  if (optimistic) {
    const authoritative = parseWorkspaceOwnerMetadata(ws.metadata);
    const sameId = (authoritative?.id ?? null) === (optimistic.owner?.id ?? null);
    if (sameId || Date.now() - optimistic.updatedAtMs > 15_000) {
      optimisticOwnersByKey.delete(key);
    }
  }

  const optimisticNote = optimisticNotesByKey.get(key);
  if (optimisticNote && !optimisticNote.inFlight) {
    const authoritativeNote = parseWorkspaceNoteMetadata(ws.metadata);
    if (
      authoritativeNote === optimisticNote.note ||
      Date.now() - optimisticNote.updatedAtMs > 15_000
    ) {
      optimisticNotesByKey.delete(key);
    }
  }

  const optimisticIcon = optimisticIconsByKey.get(key);
  if (optimisticIcon && !optimisticIcon.inFlight) {
    const authoritativeIcon = parseWorkspaceIconMetadata(ws.metadata);
    if (
      authoritativeIcon === optimisticIcon.value ||
      Date.now() - optimisticIcon.updatedAtMs > 15_000
    ) {
      optimisticIconsByKey.delete(key);
    }
  }

  const optimisticColor = optimisticColorsByKey.get(key);
  if (optimisticColor && !optimisticColor.inFlight) {
    const authoritativeColor = parseWorkspaceColorMetadata(ws.metadata);
    if (
      authoritativeColor === optimisticColor.value ||
      Date.now() - optimisticColor.updatedAtMs > 15_000
    ) {
      optimisticColorsByKey.delete(key);
    }
  }

  const optimisticSound = optimisticSoundOverridesByKey.get(key);
  if (optimisticSound && !optimisticSound.inFlight) {
    const authoritativeSound = serializeWorkspaceSoundOverrideMetadata(
      parseWorkspaceSoundOverrideMetadata(ws.metadata),
    );
    if (
      soundOverridesEqual(authoritativeSound, optimisticSound.value) ||
      Date.now() - optimisticSound.updatedAtMs > 15_000
    ) {
      optimisticSoundOverridesByKey.delete(key);
    }
  }

  const optimisticMigrated = optimisticMigratedToByKey.get(key);
  if (optimisticMigrated) {
    const authoritativeMigrated = parseWorkspaceMigratedToMetadata(ws.metadata);
    const matchesAuthoritative =
      (authoritativeMigrated?.transferId ?? null) ===
      (optimisticMigrated.migratedTo?.transferId ?? null);
    if (matchesAuthoritative || Date.now() - optimisticMigrated.updatedAtMs > 15_000) {
      optimisticMigratedToByKey.delete(key);
    }
  }
}

function reconcileOptimisticWithAuthoritative(
  hostId: string,
  map: ReadonlyMap<string, PaseoWorkspaceEntry>,
): void {
  for (const ws of map.values()) {
    reconcileSingleOptimistic(hostId, ws);
  }
}

function stopHostResources(hostId: string): void {
  clearHostReconnectTimer(hostId);
  reconnectAttemptsByHost.delete(hostId);
  const state = remoteHostStates.get(hostId);
  if (state) {
    state.stop();
    remoteHostStates.delete(hostId);
  }
  cleanupHostProviderCatalog(hostId);
}

function teardownAllRemoteStoreResources(): void {
  for (const timer of reconnectTimersByHost.values()) {
    clearTimeout(timer);
  }
  reconnectTimersByHost.clear();
  reconnectAttemptsByHost.clear();

  const hadStates = remoteHostStates.size > 0;
  for (const state of remoteHostStates.values()) {
    state.stop();
  }
  remoteHostStates.clear();
  if (hadStates) {
    notifyRemoteWorkspaces();
  }

  for (const hostId of Array.from(providerUnsubByHost.keys())) {
    cleanupHostProviderCatalog(hostId);
  }
  providerUnsubByHost.clear();
  if (providerCatalogsByHost.size > 0) {
    providerCatalogsByHost.clear();
    notifyProviderCatalogs();
  }
  watchedHostIds.clear();
}

export function acquireRemoteStoreConsumer(): void {
  activeConsumerCount += 1;
  if (activeConsumerCount === 1 && watchedHostIds.size > 0) {
    for (const hostId of watchedHostIds) {
      if (!remoteHostStates.has(hostId) && !reconnectTimersByHost.has(hostId)) {
        watchHostWorkspaces(hostId);
      }
      ensureProviderCatalogLoaded(hostId);
    }
  }
}

export function releaseRemoteStoreConsumer(): void {
  if (activeConsumerCount <= 0) {
    activeConsumerCount = 0;
    return;
  }
  activeConsumerCount -= 1;
  if (activeConsumerCount === 0) {
    teardownAllRemoteStoreResources();
  }
}

export function syncWatchedHostIds(onlineHostIds: readonly string[]): void {
  const nextActiveSet = new Set(onlineHostIds);
  const knownHostIds = new Set<string>([
    ...watchedHostIds,
    ...remoteHostStates.keys(),
    ...reconnectTimersByHost.keys(),
    ...providerUnsubByHost.keys(),
    ...providerCatalogsByHost.keys(),
  ]);
  watchedHostIds = nextActiveSet;

  let removedWorkspaceState = false;
  for (const hostId of knownHostIds) {
    if (!nextActiveSet.has(hostId)) {
      if (remoteHostStates.has(hostId)) {
        removedWorkspaceState = true;
      }
      stopHostResources(hostId);
    }
  }
  if (removedWorkspaceState) {
    notifyRemoteWorkspaces();
  }

  if (activeConsumerCount <= 0) {
    return;
  }

  for (const hostId of onlineHostIds) {
    if (!remoteHostStates.has(hostId) && !reconnectTimersByHost.has(hostId)) {
      watchHostWorkspaces(hostId);
    }
    ensureProviderCatalogLoaded(hostId);
  }
}

function parseProviderCatalog(raw: unknown): Map<string, ResolvedProviderCatalog> {
  const map = new Map<string, ResolvedProviderCatalog>();
  if (!raw || typeof raw !== "object") {
    return map;
  }
  const shape = raw as ProviderSnapshotShape;
  const thinkingSets = shape.compactSnapshot?.thinkingSets ?? [];
  const combined = [...(shape.compactSnapshot?.entries ?? []), ...(shape.entries ?? [])];
  for (const entry of combined) {
    if (!entry?.provider) continue;
    const existing = map.get(entry.provider) ?? {
      label: null,
      models: new Map(),
    };
    if (entry.label) {
      existing.label = entry.label;
    }
    for (const model of entry.models ?? []) {
      const indexedThinking =
        model.thinkingSet !== undefined ? thinkingSets[model.thinkingSet]?.options : undefined;
      const options = model.thinkingOptions ?? indexedThinking ?? [];
      const modelEntry = {
        label: model.label,
        thinking: new Map(options.map((opt) => [opt.id, opt.label])),
      };
      existing.models.set(model.id, modelEntry);
      for (const alias of model.aliases ?? []) {
        existing.models.set(alias, modelEntry);
      }
    }
    map.set(entry.provider, existing);
  }
  return map;
}

export function ensureProviderCatalogLoaded(hostId: string): void {
  if (activeConsumerCount <= 0 || providerUnsubByHost.has(hostId)) {
    return;
  }
  let client: RemoteWorkspaceHostClient;
  try {
    client = resolveHostClient(hostId);
  } catch {
    return;
  }

  let activeToken = true;
  let rawUnsub = () => {};
  const wrappedUnsub = () => {
    if (!activeToken) {
      return;
    }
    activeToken = false;
    rawUnsub();
  };

  const loadSnapshot = () => {
    void client.providers.snapshot().then(
      (snap) => {
        if (!activeToken || providerUnsubByHost.get(hostId) !== wrappedUnsub) {
          return;
        }
        providerCatalogsByHost.set(hostId, parseProviderCatalog(snap));
        notifyProviderCatalogs();
      },
      () => {
        // Provider catalog is optional enrichment
      },
    );
  };

  try {
    rawUnsub = client.providers.subscribe(loadSnapshot);
  } catch {
    // Snapshot-only fallback
  }
  providerUnsubByHost.set(hostId, wrappedUnsub);
  loadSnapshot();
}

export function configureRemoteWorkspacesForTests(options: {
  connect?: RemoteHostClientConnect | null;
}): void {
  customClientConnect = options.connect ?? null;
}

export function resetRemoteWorkspacesForTests(): void {
  activeConsumerCount = 0;
  teardownAllRemoteStoreResources();
  optimisticOwnersByKey.clear();
  optimisticMigratedToByKey.clear();
  optimisticNotesByKey.clear();
  optimisticIconsByKey.clear();
  optimisticColorsByKey.clear();
  optimisticSoundOverridesByKey.clear();
  nextOptimisticNoteSeq = 0;
  nextOptimisticAppearanceSeq = 0;
  nextOptimisticSoundSeq = 0;
  cachedSavedViews = [];
  hydratedSavedViewsFromStorage = false;
  authoritativePrBaselineByKey = new Map();
  activeMergedPrPromptsByKey.clear();
  lastRequestedSnapshotActorKey = new WeakMap();
  dismissedMergedPrKeys.clear();
  mergedPrPromptsSnapshot = EMPTY_MERGED_PR_PROMPTS;
  lastHandledRosterRefreshVersion = getRosterRefreshVersion();
  remoteNotifyScheduled = false;
  resetSharedPollersForTests();
  customClientConnect = null;
}

export interface RemoteWorkspacesDebugSnapshot {
  readonly activeConsumerCount: number;
  readonly watchedHostIds: readonly string[];
  readonly activeWorkspaceHostIds: readonly string[];
  readonly reconnectTimerHostIds: readonly string[];
  readonly providerSubscribedHostIds: readonly string[];
  readonly providerCatalogHostIds: readonly string[];
  readonly workspacesByHost: ReadonlyMap<string, readonly PaseoWorkspaceEntry[]>;
}

export function getRemoteWorkspacesDebugSnapshotForTests(): RemoteWorkspacesDebugSnapshot {
  const workspacesByHost = new Map<string, readonly PaseoWorkspaceEntry[]>();
  for (const [hostId, state] of remoteHostStates.entries()) {
    workspacesByHost.set(hostId, Array.from(state.workspaces.values()));
  }
  return {
    activeConsumerCount,
    watchedHostIds: Array.from(watchedHostIds).sort(),
    activeWorkspaceHostIds: Array.from(remoteHostStates.keys()).sort(),
    reconnectTimerHostIds: Array.from(reconnectTimersByHost.keys()).sort(),
    providerSubscribedHostIds: Array.from(providerUnsubByHost.keys()).sort(),
    providerCatalogHostIds: Array.from(providerCatalogsByHost.keys()).sort(),
    workspacesByHost,
  };
}

function formatFallbackIdentifier(raw: string): string {
  return raw.replace(/[-_]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function resolveAgentReadableLabels(
  hostId: string,
  provider: string | null,
  model: string | null,
  thinkingOptionId: string | null,
): {
  agentLabel: string | null;
  modelLabel: string | null;
  thinkingLabel: string | null;
} {
  if (!provider) {
    return { agentLabel: null, modelLabel: null, thinkingLabel: null };
  }
  const hostCatalog = providerCatalogsByHost.get(hostId);
  const prov = hostCatalog?.get(provider);
  const modelMeta = model ? prov?.models.get(model) : undefined;
  return {
    agentLabel: prov?.label ?? formatFallbackIdentifier(provider),
    modelLabel: modelMeta?.label ?? model,
    thinkingLabel: thinkingOptionId
      ? (modelMeta?.thinking.get(thinkingOptionId) ?? formatFallbackIdentifier(thinkingOptionId))
      : null,
  };
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function maxTimestampMs(candidates: readonly (string | number | null | undefined)[]): number {
  let best = 0;
  for (const val of candidates) {
    const ms = typeof val === "number" ? val : parseIsoMs(val);
    if (ms > best) {
      best = ms;
    }
  }
  return best;
}

interface WorkspaceTriageAccumulator {
  permissionCount: number;
  questionCount: number;
  errorCount: number;
  stopKind: TurnStopKind | null;
  liveIssueCount: number;
  liveIssueKind: LiveIssueKind | null;
  unreadCount: number;
  runningMainCount: number;
  runningSubagentCount: number;
  delegatedRunningCount: number;
  cacheWarmth: CacheWarmthEntry | null;
  todoProgress: TodoProgress | null;
  todoFromMain: boolean;
  activeTurnStartedAt: string | null;
  resultSummary: string | null;
  resultSummaryFromUnread: boolean;
  lastUserMessageAt: string | null;
}

function createEmptyWorkspaceTriageAccumulator(): WorkspaceTriageAccumulator {
  return {
    permissionCount: 0,
    questionCount: 0,
    errorCount: 0,
    stopKind: null,
    liveIssueCount: 0,
    liveIssueKind: null,
    unreadCount: 0,
    runningMainCount: 0,
    runningSubagentCount: 0,
    delegatedRunningCount: 0,
    cacheWarmth: null,
    todoProgress: null,
    todoFromMain: false,
    activeTurnStartedAt: null,
    resultSummary: null,
    resultSummaryFromUnread: false,
    lastUserMessageAt: null,
  };
}

function isLiveWarmCacheEntry(entry: CacheWarmthEntry | null | undefined, nowMs: number): boolean {
  if (!entry || entry.compacted || entry.state === "cold") {
    return false;
  }
  const expiresMs = Date.parse(entry.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

function mergeEarliestCacheWarmth(
  current: CacheWarmthEntry | null,
  candidate: CacheWarmthEntry | null | undefined,
  nowMs: number,
): CacheWarmthEntry | null {
  if (!isLiveWarmCacheEntry(candidate, nowMs) || !candidate) {
    return current;
  }
  if (!current) {
    return candidate;
  }
  const currentExp = Date.parse(current.expiresAt);
  const candidateExp = Date.parse(candidate.expiresAt);
  return candidateExp < currentExp ? candidate : current;
}

export function buildTriageSummaryByWorkspaceKey(
  federatedTriage: Pick<FederatedTriageResult, "items" | "cacheWarmth"> | null | undefined,
  nowMs: number = Date.now(),
): Map<string, SidebarWorkspaceTriageSummary> {
  const map = new Map<string, SidebarWorkspaceTriageSummary>();
  if (!federatedTriage) {
    return map;
  }

  const byWs = new Map<string, WorkspaceTriageAccumulator>();

  const getOrCreateBucket = (wsKey: string): WorkspaceTriageAccumulator => {
    let bucket = byWs.get(wsKey);
    if (!bucket) {
      bucket = createEmptyWorkspaceTriageAccumulator();
      byWs.set(wsKey, bucket);
    }
    return bucket;
  };

  for (const item of federatedTriage.items ?? []) {
    if (!item.workspaceId) continue;
    const wsKey = makeWorkspaceKey(item.hostId, item.workspaceId);
    const bucket = getOrCreateBucket(wsKey);

    if (item.stage === "permission") {
      bucket.permissionCount += 1;
    } else if (item.stage === "question") {
      bucket.questionCount += 1;
    } else if (item.stage === "error") {
      bucket.errorCount += 1;
      if (!bucket.stopKind && item.stopKind) {
        bucket.stopKind = item.stopKind;
      }
    } else if (item.stage === "live_issue") {
      bucket.liveIssueCount += 1;
      if (!bucket.liveIssueKind && item.liveIssue) {
        bucket.liveIssueKind = item.liveIssue.kind;
      }
    } else if (item.stage === "unread") {
      bucket.unreadCount += 1;
    } else if (item.stage === "running") {
      if (item.isSubagent) {
        bucket.runningSubagentCount += 1;
      } else {
        bucket.runningMainCount += 1;
      }
    } else if (item.stage === "delegated_running") {
      bucket.delegatedRunningCount += 1;
    }

    if (item.todoProgress && item.todoProgress.total > 0) {
      if (!bucket.todoProgress || (!bucket.todoFromMain && !item.isSubagent)) {
        bucket.todoProgress = item.todoProgress;
        bucket.todoFromMain = !item.isSubagent;
      }
    }

    if (item.activeTurnStartedAt) {
      const candidateMs = parseIsoMs(item.activeTurnStartedAt);
      const currentMs = parseIsoMs(bucket.activeTurnStartedAt);
      if (candidateMs > currentMs) {
        bucket.activeTurnStartedAt = item.activeTurnStartedAt;
      }
    }

    if (item.resultSummary && item.resultSummary.trim()) {
      const trimmedSummary = item.resultSummary.trim();
      if (!bucket.resultSummary || (!bucket.resultSummaryFromUnread && item.stage === "unread")) {
        bucket.resultSummary = trimmedSummary;
        bucket.resultSummaryFromUnread = item.stage === "unread";
      }
    }

    if (!item.isSubagent && item.lastUserMessageAt) {
      const candidateMs = parseIsoMs(item.lastUserMessageAt);
      const currentMs = parseIsoMs(bucket.lastUserMessageAt);
      if (candidateMs > currentMs) {
        bucket.lastUserMessageAt = item.lastUserMessageAt;
      }
    }

    bucket.cacheWarmth = mergeEarliestCacheWarmth(bucket.cacheWarmth, item.cacheWarmth, nowMs);
  }

  // Also merge top-level cacheWarmth so idle/read workspaces omitted when includeIdle=false retain active cache countdowns
  for (const warmth of federatedTriage.cacheWarmth ?? []) {
    const wsId = warmth.workspaceId?.trim();
    if (!wsId || !isLiveWarmCacheEntry(warmth, nowMs)) {
      continue;
    }
    const wsKey = makeWorkspaceKey(warmth.hostId, wsId);
    const bucket = getOrCreateBucket(wsKey);
    bucket.cacheWarmth = mergeEarliestCacheWarmth(bucket.cacheWarmth, warmth, nowMs);
  }

  for (const [wsKey, b] of byWs.entries()) {
    let runningCount = 0;
    let effectiveDelegatedCount = 0;
    if (b.runningMainCount > 0) {
      runningCount = b.runningMainCount + b.runningSubagentCount;
      effectiveDelegatedCount = 0;
    } else if (b.delegatedRunningCount > 0) {
      runningCount = 0;
      effectiveDelegatedCount = Math.max(b.delegatedRunningCount, b.runningSubagentCount);
    } else if (b.runningSubagentCount > 0) {
      runningCount = 0;
      effectiveDelegatedCount = b.runningSubagentCount;
    }

    const totalActionableCount =
      b.permissionCount + b.questionCount + b.errorCount + b.liveIssueCount + b.unreadCount;
    const topUrgencyBadge = resolveWorkspaceTopUrgencyBadge({
      permissionCount: b.permissionCount,
      questionCount: b.questionCount,
      errorCount: b.errorCount,
      stopKind: b.stopKind,
      liveIssueCount: b.liveIssueCount,
      liveIssueKind: b.liveIssueKind,
      runningCount,
      delegatedRunningCount: effectiveDelegatedCount,
      unreadCount: b.unreadCount,
      cacheWarmth: b.cacheWarmth,
    });
    map.set(wsKey, {
      permissionCount: b.permissionCount,
      questionCount: b.questionCount,
      errorCount: b.errorCount,
      liveIssueCount: b.liveIssueCount,
      unreadCount: b.unreadCount,
      runningCount,
      delegatedRunningCount: effectiveDelegatedCount,
      stopKind: b.stopKind,
      liveIssueKind: b.liveIssueKind,
      totalActionableCount,
      topUrgencyBadge,
      cacheWarmth: b.cacheWarmth,
      handoff: null,
      budgetStatus: null,
      todoProgress: b.todoProgress,
      activeTurnStartedAt: b.activeTurnStartedAt,
      resultSummary: b.resultSummary,
      lastUserMessageAt: b.lastUserMessageAt,
    });
  }

  return map;
}

export interface ReconcileWorkspaceTriageParams {
  baseTriage: SidebarWorkspaceTriageSummary | null;
  handoff: WorkspaceHandoffBrief | null;
  budgetStatus: BudgetStatusEntry | null;
  agentInfo: Pick<
    AggregatedAgentInfo,
    "runningAgentCount" | "runningMainCount" | "runningSubagentCount"
  > | null;
  hasProjectedWorkspace: boolean;
  agentStatus: SidebarAgentStatus;
  runningAgentCount: number;
}

export function reconcileWorkspaceTriageSummary(
  params: ReconcileWorkspaceTriageParams,
): SidebarWorkspaceTriageSummary | null {
  const {
    baseTriage,
    handoff,
    budgetStatus,
    agentInfo,
    hasProjectedWorkspace,
    agentStatus,
    runningAgentCount,
  } = params;

  let liveRunningCount = 0;
  let liveDelegatedCount = 0;

  if (agentInfo !== null) {
    if (agentInfo.runningMainCount > 0) {
      liveRunningCount = agentInfo.runningAgentCount;
      liveDelegatedCount = 0;
    } else if (agentInfo.runningSubagentCount > 0) {
      liveRunningCount = 0;
      liveDelegatedCount = agentInfo.runningSubagentCount;
    } else {
      liveRunningCount = agentStatus === "running" ? 1 : 0;
      liveDelegatedCount = 0;
    }
  } else if (hasProjectedWorkspace) {
    liveRunningCount = agentStatus === "running" ? Math.max(1, runningAgentCount) : 0;
    liveDelegatedCount = 0;
  } else {
    const fallbackRunning = agentStatus === "running" ? Math.max(1, runningAgentCount) : 0;
    liveRunningCount = baseTriage?.runningCount ?? fallbackRunning;
    liveDelegatedCount = liveRunningCount > 0 ? 0 : (baseTriage?.delegatedRunningCount ?? 0);
  }

  if (
    !baseTriage &&
    !handoff &&
    !budgetStatus &&
    liveRunningCount <= 0 &&
    liveDelegatedCount <= 0
  ) {
    return null;
  }

  const permissionCount = baseTriage?.permissionCount ?? 0;
  const questionCount = baseTriage?.questionCount ?? 0;
  const errorCount = baseTriage?.errorCount ?? 0;
  const stopKind = baseTriage?.stopKind ?? baseTriage?.topUrgencyBadge?.stopKind ?? null;
  const liveIssueCount = baseTriage?.liveIssueCount ?? 0;
  const liveIssueKind =
    baseTriage?.liveIssueKind ?? baseTriage?.topUrgencyBadge?.liveIssueKind ?? null;
  const unreadCount = baseTriage?.unreadCount ?? 0;
  const cacheWarmth = baseTriage?.cacheWarmth ?? null;
  const totalActionableCount = baseTriage?.totalActionableCount ?? 0;

  const topUrgencyBadge = resolveWorkspaceTopUrgencyBadge({
    permissionCount,
    questionCount,
    errorCount,
    stopKind,
    liveIssueCount,
    liveIssueKind,
    runningCount: liveRunningCount,
    delegatedRunningCount: liveDelegatedCount,
    unreadCount,
    cacheWarmth,
  });

  return {
    permissionCount,
    questionCount,
    errorCount,
    liveIssueCount,
    unreadCount,
    runningCount: liveRunningCount,
    delegatedRunningCount: liveDelegatedCount,
    stopKind,
    liveIssueKind,
    totalActionableCount,
    topUrgencyBadge,
    cacheWarmth,
    handoff,
    budgetStatus,
    todoProgress: baseTriage?.todoProgress ?? null,
    activeTurnStartedAt: baseTriage?.activeTurnStartedAt ?? null,
    resultSummary: baseTriage?.resultSummary ?? handoff?.resultSummary ?? null,
    lastUserMessageAt: baseTriage?.lastUserMessageAt ?? null,
  };
}

export function deriveFallbackGuardState(params: {
  workspaceId: string;
  isWorktree: boolean;
  projectKind: PluginWorkspaceSnapshot["projectKind"];
  owner: WorkspaceOwnerMetadata | null;
  policies: TeamCollabPolicies | null;
}): WorkspaceGuardState | null {
  const { workspaceId, isWorktree, projectKind, owner, policies } = params;
  if (!policies) {
    return null;
  }
  const isGitRepo = projectKind === "git" || isWorktree;
  const isSharedMainCheckout = isGitRepo && !isWorktree && !policies.allowSharedLocalCheckoutCommit;
  if (isGitRepo && !owner && policies.blockUnclaimedGitCommitPush) {
    return {
      workspaceId,
      isWorktree,
      isSharedMainCheckout,
      commitPushBlocked: true,
      blockReason: "unclaimed_workspace",
    };
  }
  if (isSharedMainCheckout) {
    return {
      workspaceId,
      isWorktree,
      isSharedMainCheckout: true,
      commitPushBlocked: true,
      blockReason: "shared_main_checkout",
    };
  }
  return {
    workspaceId,
    isWorktree,
    isSharedMainCheckout: false,
    commitPushBlocked: false,
    blockReason: "none",
  };
}

export function aggregateWorkspaceAgents(list: readonly ProjectedAgentMeta[]): AggregatedAgentInfo {
  let runningMainCount = 0;
  let runningSubagentCount = 0;
  let hasPermissionWait = false;
  let hasQuestionWait = false;
  let mainAgent: ProjectedAgentMeta | null = null;
  let fallbackOwner: WorkspaceOwnerMetadata | null = null;
  let backgroundWorkCount = 0;
  const runningAgents: { provider: string | null; model: string | null; isSubagent: boolean }[] =
    [];

  for (const ag of list) {
    if (ag.status === "running" || ag.status === "initializing") {
      const isSubagent = Boolean(ag.parentAgentId);
      if (isSubagent) {
        runningSubagentCount += 1;
      } else {
        runningMainCount += 1;
      }
      runningAgents.push({
        provider: ag.provider ?? null,
        model: ag.model ?? null,
        isSubagent,
      });
    }
    const attentionReason: string | null = ag.attentionReason ?? null;
    if (attentionReason === "permission") {
      hasPermissionWait = true;
    } else if (
      attentionReason === "question" ||
      attentionReason === "asks_user" ||
      attentionReason === "input"
    ) {
      hasQuestionWait = true;
    }
    if (!mainAgent && !ag.parentAgentId) {
      mainAgent = ag;
    }
    if (!fallbackOwner && ag.owner) {
      fallbackOwner = ag.owner;
    }
    if (typeof ag.backgroundWorkCount === "number" && ag.backgroundWorkCount > 0) {
      backgroundWorkCount += ag.backgroundWorkCount;
    }
  }
  if (!mainAgent && list.length > 0) {
    mainAgent = list[0];
  }
  const runningCount = runningMainCount + runningSubagentCount;

  let agentStatus: SidebarAgentStatus = "idle";
  if (hasPermissionWait) {
    agentStatus = "waiting_permission";
  } else if (hasQuestionWait) {
    agentStatus = "needs_input";
  } else if (
    runningCount > 0 ||
    mainAgent?.status === "running" ||
    mainAgent?.status === "initializing"
  ) {
    agentStatus = "running";
  } else if (mainAgent?.status === "error" || mainAgent?.attentionReason === "error") {
    agentStatus = "error";
  }

  return {
    agentStatus,
    runningAgentCount: runningCount,
    runningMainCount,
    runningSubagentCount,
    runningAgents,
    provider: mainAgent?.provider ?? null,
    model: mainAgent?.model ?? null,
    thinkingOptionId: mainAgent?.thinkingOptionId ?? null,
    lastActivityAtMs: maxTimestampMs([mainAgent?.lastActivityAt]),
    fallbackOwner,
    backgroundWorkCount,
    currentModeId: mainAgent?.currentModeId ?? null,
  };
}

export interface BuildSidebarWorkspaceItemParams {
  hostId: string;
  workspaceId: string;
  hostName: string;
  teamCollabEnabledOnHost: boolean;
  projected: ProjectedWorkspaceMeta | null;
  liveRemote: PaseoWorkspaceEntry | null;
  projectNameOverride?: string | null;
  agentInfo: AggregatedAgentInfo | null;
  usage: WorkspaceUsageBrief | null;
  hostPolicies: TeamCollabPolicies | null;
  baseGuard: WorkspaceGuardState | null;
  baseTriage: SidebarWorkspaceTriageSummary | null;
  wsHandoff: WorkspaceHandoffBrief | null;
  wsBudget: BudgetStatusEntry | null;
  wsInteraction?: WorkspaceInteractionBrief | null;
  serverBotBrief?: WorkspaceBotSummaryBrief | null;
  botCatalogById?: ReadonlyMap<string, SidebarBotCatalogEntry> | null;
  botCatalogKnown?: boolean;
  actingMemberId?: string | null;
  actingMemberTeams?: readonly string[];
  pinned: boolean;
}

export function buildSidebarWorkspaceItem(
  params: BuildSidebarWorkspaceItemParams,
): SidebarWorkspaceItem {
  const {
    hostId,
    workspaceId,
    hostName,
    teamCollabEnabledOnHost,
    projected,
    liveRemote,
    projectNameOverride,
    agentInfo,
    usage,
    hostPolicies,
    baseGuard,
    baseTriage,
    wsHandoff,
    wsBudget,
    wsInteraction,
    serverBotBrief,
    botCatalogById,
    botCatalogKnown,
    actingMemberId,
    actingMemberTeams,
    pinned,
  } = params;

  const key = makeWorkspaceKey(hostId, workspaceId);
  const projectKind = liveRemote?.projectKind ?? projected?.projectKind ?? "git";
  const rawKind = liveRemote?.workspaceKind ?? projected?.kind ?? "directory";
  const optimistic = optimisticOwnersByKey.get(key);
  const isWorktree = optimistic?.isWorktree ?? rawKind === "worktree";

  const git = liveRemote?.gitRuntime ?? null;
  const gitStateKnown = Boolean(git);
  const gitExtended = git as {
    hasUncommittedChanges?: boolean | null;
  } | null;
  const gitDirty = Boolean(git?.isDirty ?? gitExtended?.hasUncommittedChanges ?? false);
  const gitAhead = git?.aheadOfOrigin ?? git?.aheadBehind?.ahead ?? 0;
  const gitBehind = git?.behindOfOrigin ?? git?.aheadBehind?.behind ?? 0;
  const branch = git?.currentBranch ?? projected?.branch ?? null;

  const projectName =
    projectNameOverride ?? liveRemote?.projectDisplayName ?? projected?.projectName ?? null;
  const cwd = liveRemote?.workspaceDirectory ?? projected?.directory ?? null;
  const title = liveRemote?.title ?? liveRemote?.name ?? projected?.title ?? workspaceId;
  const labels = liveRemote?.labels ?? projected?.labels ?? [];

  let owner: WorkspaceOwnerMetadata | null = null;
  if (optimistic !== undefined) {
    owner = optimistic.owner;
  } else if (liveRemote) {
    owner = parseWorkspaceOwnerMetadata(liveRemote.metadata);
  } else if (agentInfo?.fallbackOwner) {
    owner = agentInfo.fallbackOwner;
  }

  let guard = baseGuard;
  if (teamCollabEnabledOnHost) {
    if (!guard) {
      guard = deriveFallbackGuardState({
        workspaceId,
        isWorktree,
        projectKind,
        owner,
        policies: hostPolicies,
      });
    } else if (owner !== null && guard.blockReason === "unclaimed_workspace") {
      guard = deriveFallbackGuardState({
        workspaceId,
        isWorktree,
        projectKind,
        owner,
        policies: hostPolicies,
      });
    } else if (
      (projectKind === "git" || isWorktree) &&
      owner === null &&
      hostPolicies?.blockUnclaimedGitCommitPush &&
      !guard.commitPushBlocked
    ) {
      guard = {
        workspaceId,
        isWorktree,
        isSharedMainCheckout: guard.isSharedMainCheckout,
        commitPushBlocked: true,
        blockReason: "unclaimed_workspace",
      };
    }
  }

  let agentStatus: SidebarAgentStatus = agentInfo?.agentStatus ?? "idle";
  if (agentStatus === "idle" && projected) {
    if (projected.indicator === "needs_input") {
      agentStatus = (baseTriage?.permissionCount ?? 0) > 0 ? "waiting_permission" : "needs_input";
    } else if (projected.indicator === "running") {
      agentStatus = "running";
    } else if (projected.indicator === "failed") {
      agentStatus = "error";
    }
  }

  const defaultRunningCount = agentStatus === "running" ? 1 : 0;
  const runningAgentCount = agentInfo?.runningAgentCount ?? defaultRunningCount;

  const { agentLabel, modelLabel, thinkingLabel } = resolveAgentReadableLabels(
    hostId,
    agentInfo?.provider ?? null,
    agentInfo?.model ?? null,
    agentInfo?.thinkingOptionId ?? null,
  );

  let runningAgentSummary: string | null = null;
  const activeAgents = agentInfo?.runningAgents ?? [];
  if (activeAgents.length > 0) {
    const labelCounts = new Map<string, number>();
    for (const active of activeAgents) {
      const resolved = resolveAgentReadableLabels(hostId, active.provider, active.model, null);
      const label = [resolved.agentLabel, resolved.modelLabel].filter(Boolean).join(" · ");
      if (label) {
        labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      }
    }
    if (labelCounts.size > 0) {
      runningAgentSummary = Array.from(labelCounts.entries())
        .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label))
        .join(", ");
    }
  }

  const createdAtMs = maxTimestampMs([liveRemote?.createdAt, projected?.createdAt]);
  // Only substantive conversation/turn signals advance "recent" ordering so clicking/focusing
  // a workspace (activityAt), status transitions (statusEnteredAt), or metadata writebacks
  // (agent.updatedAt) never jump an idle workspace to the top.
  const substantiveActivityAtMs = maxTimestampMs([
    liveRemote?.lastUserMessageAt,
    projected?.lastPromptAt,
    agentInfo?.lastActivityAtMs,
    usage?.lastTurnAt,
  ]);
  const lastActivityAtMs =
    substantiveActivityAtMs || createdAtMs || maxTimestampMs([liveRemote?.activityAt]);

  // "Latest interaction" ordering only advances on human-initiated signals
  // (prompt/message/question reply or explicit permission approval/denial),
  // ignoring agent-only turn completion, subagents, focus clicks, and policy guards.
  const humanInteractionAtMs = maxTimestampMs([
    liveRemote?.lastUserMessageAt,
    projected?.lastPromptAt,
    baseTriage?.lastUserMessageAt,
    wsInteraction?.lastPermissionAt,
  ]);
  const lastInteractionAtMs = humanInteractionAtMs || createdAtMs || lastActivityAtMs;

  const effectiveBudget = wsBudget ?? usage?.budgetStatus ?? null;
  const triage = reconcileWorkspaceTriageSummary({
    baseTriage,
    handoff: wsHandoff,
    budgetStatus: effectiveBudget,
    agentInfo,
    hasProjectedWorkspace: projected !== null,
    agentStatus,
    runningAgentCount,
  });

  const diffStat = liveRemote?.diffStat ?? projected?.diffStat ?? null;
  const fallbackPrUrl = wsHandoff?.prUrl ?? usage?.lastPrUrl ?? null;
  const changeRequest = extractWorkspaceChangeRequest({
    forge: liveRemote?.forge ?? null,
    forgeWeb: liveRemote?.forgeWeb ?? null,
    remoteUrl: git?.remoteUrl ?? null,
    pullRequest: liveRemote?.githubRuntime?.pullRequest ?? null,
    fallbackPrUrl,
  });
  const linkedIssues = extractWorkspaceLinkedIssues({
    title,
    branch,
    forge: liveRemote?.forge ?? null,
    forgeWeb: liveRemote?.forgeWeb ?? null,
    remoteUrl: git?.remoteUrl ?? null,
    changeRequest,
  });
  const servicePorts = extractActiveServicePorts(liveRemote?.scripts);
  const setupStatus = liveRemote?.setupStatus ?? null;
  const backgroundWorkCount = agentInfo?.backgroundWorkCount ?? 0;
  const currentModeId = agentInfo?.currentModeId ?? null;
  const todoProgress = triage?.todoProgress ?? null;

  const rawRunStartedAt =
    triage?.activeTurnStartedAt ??
    liveRemote?.statusEnteredAt ??
    projected?.statusEnteredAt ??
    null;
  const parsedRunStartedAtMs = parseIsoMs(rawRunStartedAt);
  const runStartedAtMs = parsedRunStartedAtMs > 0 ? parsedRunStartedAtMs : null;

  const note = resolveEffectiveWorkspaceNote(hostId, workspaceId, liveRemote?.metadata);
  const icon = resolveEffectiveWorkspaceIcon(hostId, workspaceId, liveRemote?.metadata);
  const color = resolveEffectiveWorkspaceColor(hostId, workspaceId, liveRemote?.metadata);
  const naming = parseEntityNamingMetadata(liveRemote?.metadata);

  let pendingTeam: PendingTeamMetadata | null = null;
  if (optimistic && optimistic.pendingTeam !== undefined) {
    pendingTeam = optimistic.pendingTeam;
  } else if (liveRemote) {
    pendingTeam = parseWorkspacePendingTeamMetadata(liveRemote.metadata);
  }
  if (!pendingTeam && owner === null && wsHandoff?.pendingTeamId) {
    pendingTeam = {
      teamId: wsHandoff.pendingTeamId,
      handoffId: wsHandoff.handoffId ?? `brief:${workspaceId}`,
      status: wsHandoff.pendingTeamStatus ?? "handed_off",
      fromOwnerId: wsHandoff.previousOwnerId ?? null,
      fromOwnerName: wsHandoff.previousOwnerName ?? null,
      fromTeamId: wsHandoff.fromTeamId ?? null,
      assignedAt: wsHandoff.assignedAt ?? new Date(lastActivityAtMs || Date.now()).toISOString(),
    };
  }
  const handoffStatus =
    pendingTeam?.status ?? wsHandoff?.status ?? wsHandoff?.pendingTeamStatus ?? null;
  const openAnnotationCount = Math.max(0, wsHandoff?.openAnnotationCount ?? 0);
  const openActionRequiredCount = Math.max(0, wsHandoff?.openActionRequiredCount ?? 0);

  const optimisticMigrated = optimisticMigratedToByKey.get(key);
  const metadataLineageId = parseWorkspaceLineageId(liveRemote?.metadata);
  const lineageId =
    optimisticMigrated?.lineageId ?? metadataLineageId ?? wsHandoff?.lineageId ?? null;

  const metadataMigratedTo = parseWorkspaceMigratedToMetadata(liveRemote?.metadata);
  const hasExplicitNullMigratedMeta = Boolean(
    liveRemote?.metadata &&
    typeof liveRemote.metadata === "object" &&
    !Array.isArray(liveRemote.metadata) &&
    TEAM_COLLAB_MIGRATED_TO_META_KEY in liveRemote.metadata &&
    (liveRemote.metadata as Record<string, unknown>)[TEAM_COLLAB_MIGRATED_TO_META_KEY] === null,
  );
  let migratedTo: MigratedToMetadata | null = null;
  if (optimisticMigrated !== undefined) {
    migratedTo = optimisticMigrated.migratedTo;
  } else if (metadataMigratedTo) {
    migratedTo = metadataMigratedTo;
  } else if (!hasExplicitNullMigratedMeta) {
    migratedTo = wsHandoff?.migratedTo ?? null;
  }

  const metadataDispatchedBot = parseWorkspaceDispatchedBotMetadata(liveRemote?.metadata);
  const botAttribution = resolveWorkspaceBotAttribution({
    owner,
    metadataBot: metadataDispatchedBot,
    serverBrief: serverBotBrief ?? null,
    botCatalogById: botCatalogById ?? null,
    catalogKnown: botCatalogKnown ?? false,
    actingMemberId: actingMemberId ?? null,
    actingMemberTeams: actingMemberTeams ?? [],
  });

  return {
    key,
    hostId,
    workspaceId,
    hostName,
    teamCollabEnabledOnHost,
    title,
    projectId: liveRemote?.projectId ?? projected?.projectId ?? null,
    projectName,
    branch,
    cwd,
    isWorktree,
    gitDirty,
    gitAhead: gitAhead > 0 ? gitAhead : 0,
    gitBehind: gitBehind > 0 ? gitBehind : 0,
    owner,
    guard,
    usage,
    triage,
    agentStatus,
    runningAgentCount,
    runningMainCount: agentInfo?.runningMainCount,
    runningSubagentCount: agentInfo?.runningSubagentCount,
    runningAgentSummary,
    agentLabel,
    modelLabel,
    thinkingLabel,
    labels,
    createdAtMs,
    lastActivityAtMs,
    lastInteractionAtMs,
    pinned,
    projectKind,
    gitStateKnown,
    diffStat,
    changeRequest,
    linkedIssues,
    servicePorts,
    setupStatus,
    backgroundWorkCount,
    currentModeId,
    todoProgress,
    runStartedAtMs,
    note,
    icon,
    color,
    pendingTeam,
    handoffStatus,
    openAnnotationCount,
    openActionRequiredCount,
    lineageId,
    migratedTo,
    naming,
    botAttribution,
  };
}

const initialSnapshotFetchAttempted = new WeakSet<TeamCollabHostEntry["fetchSnapshot"]>();
let lastRequestedSnapshotActorKey = new WeakMap<TeamCollabHostEntry["fetchSnapshot"], string>();
let lastHandledRosterRefreshVersion = 0;

interface SnapshotPollConsumer {
  hostIdsKey: string;
  intervalMs: number;
}

const snapshotPollConsumers = new Map<symbol, SnapshotPollConsumer>();
let sharedSnapshotPollTimer: ReturnType<typeof setInterval> | null = null;
let sharedSnapshotPollIntervalMs = 0;

function reconcileSharedSnapshotPollTimer(): void {
  let minInterval = Infinity;
  for (const c of snapshotPollConsumers.values()) {
    if (c.intervalMs > 0 && c.intervalMs < minInterval) {
      minInterval = c.intervalMs;
    }
  }
  if (!Number.isFinite(minInterval)) {
    if (sharedSnapshotPollTimer !== null) {
      clearInterval(sharedSnapshotPollTimer);
      sharedSnapshotPollTimer = null;
    }
    sharedSnapshotPollIntervalMs = 0;
    return;
  }
  if (sharedSnapshotPollTimer !== null && sharedSnapshotPollIntervalMs === minInterval) {
    return;
  }
  if (sharedSnapshotPollTimer !== null) {
    clearInterval(sharedSnapshotPollTimer);
  }
  sharedSnapshotPollIntervalMs = minInterval;
  sharedSnapshotPollTimer = setInterval(() => {
    if (isWebDocumentHidden()) {
      return;
    }
    const ids = new Set<string>();
    for (const c of snapshotPollConsumers.values()) {
      if (c.intervalMs <= 0 || !c.hostIdsKey) continue;
      for (const id of c.hostIdsKey.split(",")) {
        if (id) ids.add(id);
      }
    }
    for (const id of ids) {
      void refreshHostSnapshot(id).catch(() => {});
    }
  }, minInterval);
}

interface SharedTriageFeed {
  key: string;
  actingMemberId: string | null;
  consumers: Map<symbol, { pollMs: number }>;
  activePollMs: number;
  timer: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
  pendingRefetch: boolean;
  fetchEpoch: number;
  lastTriggerSignature: string;
  latestResult: FederatedTriageResult | null;
  snapshotsByHost: Map<string, TeamCollabTriageSnapshotOutput>;
  latestHosts: readonly TeamCollabHostEntry[];
  latestHostLabels: ReadonlyMap<string, string>;
  listeners: Set<() => void>;
}

const sharedTriageFeeds = new Map<string, SharedTriageFeed>();

function mapValuesEqual<K, V>(
  a: ReadonlyMap<K, V> | undefined,
  b: ReadonlyMap<K, V> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    if (!b.has(k) || !deepJsonEqual(v, b.get(k))) {
      return false;
    }
  }
  return true;
}

function nestedBotMapEqual(
  a: ReadonlyMap<string, ReadonlyMap<string, WorkspaceBotSummaryBrief>> | undefined,
  b: ReadonlyMap<string, ReadonlyMap<string, WorkspaceBotSummaryBrief>> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [hostId, inner] of a.entries()) {
    if (!mapValuesEqual(inner, b.get(hostId))) {
      return false;
    }
  }
  return true;
}

function triageResultsEqual(
  prev: FederatedTriageResult | null,
  next: FederatedTriageResult,
): boolean {
  if (!prev) return false;
  return (
    (prev.actorKey ?? "") === (next.actorKey ?? "") &&
    (prev.readerMemberId ?? null) === (next.readerMemberId ?? null) &&
    deepJsonEqual(prev.hostStatuses, next.hostStatuses) &&
    deepJsonEqual(prev.counts, next.counts) &&
    deepJsonEqual(prev.items, next.items) &&
    deepJsonEqual(prev.handoffs, next.handoffs) &&
    deepJsonEqual(prev.cacheWarmth, next.cacheWarmth) &&
    deepJsonEqual(prev.budgetStatuses, next.budgetStatuses) &&
    deepJsonEqual(prev.degradedHosts, next.degradedHosts) &&
    nestedBotMapEqual(prev.workspaceBotsByHost, next.workspaceBotsByHost) &&
    mapValuesEqual(prev.botCatalogByHost, next.botCatalogByHost)
  );
}

function getOrCreateSharedTriageFeed(actingMemberId: string | null): SharedTriageFeed {
  const key = actingMemberId ?? "__all__";
  let feed = sharedTriageFeeds.get(key);
  if (!feed) {
    feed = {
      key,
      actingMemberId,
      consumers: new Map(),
      activePollMs: 0,
      timer: null,
      inFlight: false,
      pendingRefetch: false,
      fetchEpoch: 0,
      lastTriggerSignature: "",
      latestResult: null,
      snapshotsByHost: new Map(),
      latestHosts: [],
      latestHostLabels: new Map(),
      listeners: new Set(),
    };
    sharedTriageFeeds.set(key, feed);
  }
  return feed;
}

function emitSharedTriageFeed(feed: SharedTriageFeed): void {
  for (const listener of feed.listeners) {
    listener();
  }
}

async function runSharedTriageFetch(feed: SharedTriageFeed, useRevision: boolean): Promise<void> {
  if (feed.consumers.size === 0) return;
  if (feed.latestHosts.length === 0) {
    feed.fetchEpoch += 1;
    if (feed.latestResult !== null || feed.snapshotsByHost.size > 0) {
      feed.latestResult = null;
      feed.snapshotsByHost = new Map();
      emitSharedTriageFeed(feed);
    }
    return;
  }
  if (feed.inFlight) {
    feed.pendingRefetch = true;
    return;
  }
  feed.inFlight = true;
  const epochAtStart = feed.fetchEpoch;
  try {
    const res = await fetchFederatedTriageSnapshot({
      hosts: feed.latestHosts,
      hostLabels: feed.latestHostLabels,
      memberId: feed.actingMemberId,
      deviceReaderId: getDeviceReaderId(),
      includeIdle: false,
      previousByHost: useRevision ? feed.snapshotsByHost : undefined,
    });
    if (feed.consumers.size === 0) return;
    if (feed.latestHosts.length === 0) {
      if (feed.latestResult !== null || feed.snapshotsByHost.size > 0) {
        feed.latestResult = null;
        feed.snapshotsByHost = new Map();
        emitSharedTriageFeed(feed);
      }
      return;
    }
    if (feed.fetchEpoch !== epochAtStart) {
      feed.pendingRefetch = true;
      return;
    }
    feed.snapshotsByHost = res.snapshotsByHost;
    if (!triageResultsEqual(feed.latestResult, res)) {
      feed.latestResult = res;
      emitSharedTriageFeed(feed);
    }
  } catch {
    // Sidebar continues seamlessly using base workspace/agent state
  } finally {
    feed.inFlight = false;
    if (feed.pendingRefetch && feed.consumers.size > 0 && feed.latestHosts.length > 0) {
      feed.pendingRefetch = false;
      void runSharedTriageFetch(feed, true);
    } else {
      feed.pendingRefetch = false;
    }
  }
}

function syncSharedTriageFeedTimer(feed: SharedTriageFeed): void {
  let minPollMs = Infinity;
  for (const entry of feed.consumers.values()) {
    if (entry.pollMs > 0 && entry.pollMs < minPollMs) {
      minPollMs = entry.pollMs;
    }
  }
  if (!Number.isFinite(minPollMs) || feed.latestHosts.length === 0 || feed.consumers.size === 0) {
    if (feed.timer !== null) {
      clearInterval(feed.timer);
      feed.timer = null;
    }
    feed.activePollMs = 0;
    return;
  }
  if (feed.timer !== null && feed.activePollMs === minPollMs) {
    return;
  }
  if (feed.timer !== null) {
    clearInterval(feed.timer);
  }
  feed.activePollMs = minPollMs;
  feed.timer = setInterval(() => {
    if (isWebDocumentHidden()) {
      return;
    }
    void runSharedTriageFetch(feed, true);
  }, minPollMs);
}

function resetSharedPollersForTests(): void {
  snapshotPollConsumers.clear();
  if (sharedSnapshotPollTimer !== null) {
    clearInterval(sharedSnapshotPollTimer);
    sharedSnapshotPollTimer = null;
  }
  sharedSnapshotPollIntervalMs = 0;
  for (const feed of sharedTriageFeeds.values()) {
    if (feed.timer !== null) {
      clearInterval(feed.timer);
      feed.timer = null;
    }
    feed.consumers.clear();
    feed.listeners.clear();
  }
  sharedTriageFeeds.clear();
}

export function sidebarWorkspaceItemsEqual(
  a: SidebarWorkspaceItem,
  b: SidebarWorkspaceItem,
): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.lastActivityAtMs !== b.lastActivityAtMs ||
    a.lastInteractionAtMs !== b.lastInteractionAtMs ||
    a.agentStatus !== b.agentStatus ||
    a.pinned !== b.pinned ||
    a.runningAgentCount !== b.runningAgentCount
  ) {
    return false;
  }
  return deepJsonEqual(a, b);
}

export function usePeriodicHostSnapshotRefresh(
  intervalMs = 30_000,
  actingMemberId: string | null = null,
): void {
  const teamHosts = useTeamCollabHosts();
  const rosterRefreshVersion = useRosterRefreshVersion();
  const prevActingMemberKeyRef = useRef<string | null>(null);
  const actingMemberKey = (actingMemberId ?? "").trim().toLowerCase();

  const hostIdsKey = useMemo(
    () =>
      teamHosts
        .map((h) => h.hostId ?? "")
        .filter(Boolean)
        .sort()
        .join(","),
    [teamHosts],
  );
  const hostCount = teamHosts.length;

  useEffect(() => {
    setPreferredSnapshotActorMemberId(actingMemberId);
  }, [actingMemberId]);

  useEffect(() => {
    setPreferredSnapshotActorMemberId(actingMemberId);
    for (const entry of getTeamCollabHosts()) {
      const needsInitial =
        entry.latestSnapshot === null && !initialSnapshotFetchAttempted.has(entry.fetchSnapshot);
      const actorMismatch =
        entry.latestSnapshotActorKey !== undefined &&
        entry.latestSnapshotActorKey !== actingMemberKey &&
        lastRequestedSnapshotActorKey.get(entry.fetchSnapshot) !== actingMemberKey;
      if (needsInitial || actorMismatch) {
        initialSnapshotFetchAttempted.add(entry.fetchSnapshot);
        lastRequestedSnapshotActorKey.set(entry.fetchSnapshot, actingMemberKey);
        void entry.fetchSnapshot(undefined, { actorMemberId: actingMemberId }).catch(() => {});
      }
    }
  }, [actingMemberId, actingMemberKey, hostCount, hostIdsKey]);

  // H3: Refresh all hosts immediately whenever actingMemberId changes instead of waiting for 30s poll.
  useEffect(() => {
    if (prevActingMemberKeyRef.current === null) {
      prevActingMemberKeyRef.current = actingMemberKey;
      return;
    }
    if (prevActingMemberKeyRef.current === actingMemberKey) {
      return;
    }
    prevActingMemberKeyRef.current = actingMemberKey;
    setPreferredSnapshotActorMemberId(actingMemberId);
    for (const entry of getTeamCollabHosts()) {
      lastRequestedSnapshotActorKey.set(entry.fetchSnapshot, actingMemberKey);
      void entry.fetchSnapshot(undefined, { actorMemberId: actingMemberId }).catch(() => {});
    }
  }, [actingMemberId, actingMemberKey]);

  useEffect(() => {
    return subscribeTeamBotsChanged(() => {
      for (const entry of getTeamCollabHosts()) {
        void entry.fetchSnapshot(undefined, { actorMemberId: actingMemberId }).catch(() => {});
      }
    });
  }, [actingMemberId]);

  useEffect(() => {
    if (rosterRefreshVersion === 0 || rosterRefreshVersion <= lastHandledRosterRefreshVersion) {
      return;
    }
    lastHandledRosterRefreshVersion = rosterRefreshVersion;
    for (const entry of getTeamCollabHosts()) {
      void entry.fetchSnapshot(undefined, { actorMemberId: actingMemberId }).catch(() => {});
    }
  }, [actingMemberId, rosterRefreshVersion]);

  useEffect(() => {
    const token = Symbol("snapshot-poll");
    snapshotPollConsumers.set(token, { hostIdsKey, intervalMs });
    reconcileSharedSnapshotPollTimer();
    return () => {
      snapshotPollConsumers.delete(token);
      reconcileSharedSnapshotPollTimer();
    };
  }, [hostIdsKey, intervalMs]);
}

export interface AggregatedSidebarData {
  readonly items: readonly SidebarWorkspaceItem[];
  readonly workspaceRefsByKey: ReadonlyMap<string, WorkspaceRef>;
  readonly projectRefsByKey: ReadonlyMap<string, ProjectRef>;
  readonly rawAgentsByWorkspaceKey: ReadonlyMap<string, readonly FlowBoardAgentInput[]>;
  readonly federatedTriage: FederatedTriageResult | null;
  readonly membersByHost: ReadonlyMap<string, readonly TeamMemberProfile[]>;
  readonly memberTodayByHost: ReadonlyMap<string, ReadonlyMap<string, MemberTodayBrief>>;
  readonly memberBudgetByHost: ReadonlyMap<string, ReadonlyMap<string, BudgetStatusEntry>>;
  readonly labelColorsByHost: ReadonlyMap<string, ReadonlyMap<string, IdentityColor>>;
  readonly botCatalogByHost: ReadonlyMap<string, readonly SidebarBotCatalogEntry[]>;
  readonly savedViews: readonly SavedSidebarView[];
  readonly mergedPrPrompts: readonly MergedPullRequestPromptCandidate[];
  readonly allEnabledMembers: readonly TeamMemberProfile[];
  readonly primaryHostEntry: TeamCollabHostEntry | null;
  readonly connectedHostCount: number;
  readonly localHostIds: ReadonlySet<string>;
}

const visibleWorkspacePredicate = (ws: PluginWorkspaceSnapshot): boolean =>
  !ws.background &&
  !ws.archivingAt &&
  !isManagedBotMetadata(ws.metadata) &&
  !isManagedBotDirectory(ws.directory);

const projectWorkspaceGroup = (ws: PluginWorkspaceSnapshot) => {
  const payload: ProjectedWorkspaceMeta = {
    id: ws.id,
    hostId: ws.hostId,
    title: ws.title ?? ws.name,
    defaultName: ws.name,
    projectId: ws.projectId,
    projectName: ws.projectDisplayName,
    projectKind: ws.projectKind,
    branch: ws.branch,
    directory: ws.directory,
    kind: ws.kind,
    indicator: ws.indicator,
    labels: ws.labels,
    createdAt: ws.createdAt,
    lastPromptAt: ws.lastPromptAt,
    statusEnteredAt: ws.statusEnteredAt,
    diffStat: ws.diffStat ?? null,
  };
  return {
    key: ws.ref.key,
    title: JSON.stringify(payload),
  };
};

const visibleAgentPredicate = (ag: PluginAgentSnapshot): boolean =>
  !ag.background && ag.status !== "closed" && !isManagedBotMetadata(ag.metadata);

const closedMainAgentPredicate = (ag: PluginAgentSnapshot): boolean =>
  !ag.background &&
  ag.status === "closed" &&
  !ag.parentAgentId &&
  !isManagedBotMetadata(ag.metadata);

function readAgentHarnessMetadata(metadata: unknown): {
  role: string;
  phase: string | null;
  currentTier: string | null;
} | null {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const raw = (metadata as Record<string, unknown>).agentHarness;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      const role = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : null;
      if (role) {
        return {
          role,
          phase: typeof rec.phase === "string" && rec.phase.trim() ? rec.phase.trim() : null,
          currentTier:
            typeof rec.currentTier === "string" && rec.currentTier.trim()
              ? rec.currentTier.trim()
              : null,
        };
      }
    }
  }
  return extractAgentHarnessSnapshot(metadata);
}

const projectAgentGroup = (ag: PluginAgentSnapshot) => {
  const harness = readAgentHarnessMetadata(ag.metadata);
  const payload: ProjectedAgentMeta = {
    id: ag.id,
    parentAgentId: ag.parentAgentId,
    provider: ag.provider,
    model: ag.model,
    thinkingOptionId: ag.thinkingOptionId,
    status: ag.status,
    attentionReason: ag.attentionReason,
    lastActivityAt: ag.lastActivityAt,
    updatedAt: ag.updatedAt,
    createdAt: ag.createdAt,
    owner: parseWorkspaceOwnerMetadata(ag.metadata),
    backgroundWorkCount: ag.backgroundWork?.count ?? 0,
    currentModeId: ag.currentModeId ?? null,
    agentHarnessRole: harness?.role ?? null,
    agentHarnessPhase: harness?.phase ?? null,
    agentHarnessTier: harness?.currentTier ?? null,
  };
  return {
    key: `${ag.workspace.key}\u0000${ag.id}`,
    title: JSON.stringify(payload),
  };
};

export function extractActorScopedHostBotMaps(params: {
  teamHosts: readonly TeamCollabHostEntry[];
  federatedTriage: FederatedTriageResult | null;
  actingMemberId: string | null;
}): {
  workspaceBotsByHostAndWs: Map<string, Map<string, WorkspaceBotSummaryBrief>>;
  botCatalogByHost: Map<string, readonly SidebarBotCatalogEntry[]>;
  botCatalogByHostAndId: Map<string, Map<string, SidebarBotCatalogEntry>>;
  botCatalogKnownByHost: Map<string, boolean>;
} {
  const actingMemberKey = (params.actingMemberId ?? "").trim().toLowerCase();
  const normalizedActingMemberId = actingMemberKey || null;
  const wsBotsMap = new Map<string, Map<string, WorkspaceBotSummaryBrief>>();
  const catalogMap = new Map<string, readonly SidebarBotCatalogEntry[]>();
  const catalogByIdMap = new Map<string, Map<string, SidebarBotCatalogEntry>>();
  const catalogKnownMap = new Map<string, boolean>();

  for (const entry of params.teamHosts) {
    if (!entry.hostId || !entry.latestSnapshot) continue;
    const snap = entry.latestSnapshot;
    // HIGH-2: Strictly require latestSnapshotActorKey match; never reuse another actor's bots/catalog.
    const snapshotActorMatches = entry.latestSnapshotActorKey === actingMemberKey;
    if (snapshotActorMatches) {
      if (snap.workspaceBots !== undefined) {
        wsBotsMap.set(
          entry.hostId,
          new Map(snap.workspaceBots.map((item) => [item.workspaceId, item])),
        );
      }
      if (snap.botCatalog !== undefined) {
        catalogMap.set(entry.hostId, snap.botCatalog);
        catalogByIdMap.set(
          entry.hostId,
          new Map(snap.botCatalog.map((item) => [item.botId, item])),
        );
        catalogKnownMap.set(entry.hostId, true);
      }
    } else if (snap.botCatalog !== undefined) {
      // Host supports authoritative botCatalog, but cached snapshot is for a different actor:
      // keep catalogKnown=true with empty maps so stale write-once metadata cannot flash.
      catalogKnownMap.set(entry.hostId, true);
    }
  }

  // HIGH-2: Only overlay federatedTriage bot data when readerMemberId strictly matches current actor.
  if (
    params.federatedTriage !== null &&
    params.federatedTriage.readerMemberId === normalizedActingMemberId
  ) {
    for (const [hostId, hostBots] of params.federatedTriage.workspaceBotsByHost?.entries() ?? []) {
      wsBotsMap.set(hostId, new Map(hostBots));
    }
    for (const [hostId, hostCatalog] of params.federatedTriage.botCatalogByHost?.entries() ?? []) {
      catalogMap.set(hostId, hostCatalog);
      catalogByIdMap.set(hostId, new Map(hostCatalog.map((item) => [item.botId, item])));
      catalogKnownMap.set(hostId, true);
    }
  }

  return {
    workspaceBotsByHostAndWs: wsBotsMap,
    botCatalogByHost: catalogMap,
    botCatalogByHostAndId: catalogByIdMap,
    botCatalogKnownByHost: catalogKnownMap,
  };
}

export function useAggregatedSidebarWorkspaces(
  refreshIntervalMs = 30_000,
  actingMemberId: string | null = null,
): AggregatedSidebarData {
  usePeriodicHostSnapshotRefresh(refreshIntervalMs, actingMemberId);
  const actingMemberKey = (actingMemberId ?? "").trim().toLowerCase();

  const hosts = useHosts();
  const teamHosts = useTeamCollabHosts();
  const pinnedKeys = useSidebarPreferenceSelector((p) => p.pinnedKeys, stringArraysEqual);
  const devicePrefsReady = useSyncExternalStore(
    subscribeDevicePrefsReady,
    isSidebarDevicePreferencesReady,
    isSidebarDevicePreferencesReady,
  );
  const rosterRefreshVersion = useRosterRefreshVersion();

  const hostLabelMapForTriage = useMemo(
    () => new Map(hosts.map((h) => [h.serverId, h.label])),
    [hosts],
  );
  const triageHostKey = useMemo(
    () =>
      `${teamHosts.length}:${teamHosts
        .map((h) => h.hostId ?? "")
        .filter(Boolean)
        .sort()
        .join(",")}`,
    [teamHosts],
  );

  const teamHostsRef = useRef(teamHosts);
  teamHostsRef.current = teamHosts;
  const hostLabelMapForTriageRef = useRef(hostLabelMapForTriage);
  hostLabelMapForTriageRef.current = hostLabelMapForTriage;
  const triageConsumerTokenRef = useRef<symbol | null>(null);
  if (triageConsumerTokenRef.current === null) {
    triageConsumerTokenRef.current = Symbol("triage-consumer");
  }

  const triageKey = actingMemberId ?? "__all__";
  const subscribeTriage = useMemo(() => {
    return (listener: () => void) => {
      const feed = getOrCreateSharedTriageFeed(actingMemberId);
      feed.listeners.add(listener);
      return () => {
        feed.listeners.delete(listener);
      };
    };
  }, [actingMemberId]);
  const getTriageSnapshot = useMemo(() => {
    return () => sharedTriageFeeds.get(triageKey)?.latestResult ?? null;
  }, [triageKey]);

  const federatedTriage = useSyncExternalStore(
    subscribeTriage,
    getTriageSnapshot,
    getTriageSnapshot,
  );

  // Lifecycle-only effect: acquire/release consumer membership strictly per actingMemberId
  useEffect(() => {
    const token = triageConsumerTokenRef.current!;
    const feed = getOrCreateSharedTriageFeed(actingMemberId);
    feed.consumers.set(token, { pollMs: 0 });

    return () => {
      feed.consumers.delete(token);
      syncSharedTriageFeedTimer(feed);
      if (feed.consumers.size === 0) {
        if (feed.timer !== null) {
          clearInterval(feed.timer);
          feed.timer = null;
        }
        sharedTriageFeeds.delete(feed.key);
      }
    };
  }, [actingMemberId]);

  // Sync fresh host entries & labels without bumping fetchEpoch or triggering a fetch
  useEffect(() => {
    const feed = sharedTriageFeeds.get(triageKey);
    if (feed) {
      feed.latestHosts = teamHosts;
      feed.latestHostLabels = hostLabelMapForTriage;
    }
  }, [hostLabelMapForTriage, teamHosts, triageKey]);

  // Coordination effect: sync latest hosts, pollMs, and trigger fetches without destroying the feed
  useEffect(() => {
    const token = triageConsumerTokenRef.current!;
    const feed = getOrCreateSharedTriageFeed(actingMemberId);
    const pollMs =
      refreshIntervalMs <= 0 ? 0 : Math.max(15_000, Math.min(refreshIntervalMs, 30_000));
    feed.consumers.set(token, { pollMs });

    const prevHostCount = feed.latestHosts.length;
    feed.latestHosts = teamHostsRef.current;
    feed.latestHostLabels = hostLabelMapForTriageRef.current;
    if (prevHostCount !== feed.latestHosts.length || feed.latestHosts.length === 0) {
      feed.fetchEpoch += 1;
    }

    syncSharedTriageFeedTimer(feed);
    const triggerSignature = `${rosterRefreshVersion}:${triageHostKey}:${actingMemberKey}`;
    if (
      feed.lastTriggerSignature !== triggerSignature ||
      (feed.latestResult === null && !feed.inFlight)
    ) {
      const signatureChanged = feed.lastTriggerSignature !== triggerSignature;
      const prevActorPart = feed.lastTriggerSignature.split(":")[2] ?? "";
      const actorChanged = signatureChanged && prevActorPart !== actingMemberKey;
      if (signatureChanged) {
        feed.fetchEpoch += 1;
      }
      feed.lastTriggerSignature = triggerSignature;
      void runSharedTriageFetch(feed, !actorChanged && feed.snapshotsByHost.size > 0);
    }
  }, [actingMemberId, actingMemberKey, refreshIntervalMs, rosterRefreshVersion, triageHostKey]);

  const onlineHostIds = useMemo(
    () => hosts.filter((h) => h.status === "online").map((h) => h.serverId),
    [hosts],
  );
  const onlineHostKey = useMemo(() => [...onlineHostIds].sort().join(","), [onlineHostIds]);
  const onlineHostSet = useMemo(() => new Set(onlineHostIds), [onlineHostIds]);

  const remoteVersion = useSyncExternalStore(
    subscribeRemoteWorkspaces,
    () => remoteWorkspaceVersion,
    () => remoteWorkspaceVersion,
  );
  const catalogVersion = useSyncExternalStore(
    subscribeProviderCatalogs,
    () => providerCatalogVersion,
    () => providerCatalogVersion,
  );
  const optimisticVer = useSyncExternalStore(
    subscribeOptimisticOwners,
    () => optimisticVersion,
    () => optimisticVersion,
  );

  useEffect(() => {
    acquireRemoteStoreConsumer();
    return () => {
      releaseRemoteStoreConsumer();
    };
  }, []);

  useEffect(() => {
    const list = onlineHostKey ? onlineHostKey.split(",") : [];
    syncWatchedHostIds(list);
  }, [onlineHostKey]);

  useEffect(() => {
    ensureMemberPrefsSyncSubscription();
    reconcileMemberPrefsForSession({
      actingMemberId,
      onlineHostIds: onlineHostSet,
      hostEntries: teamHosts,
    });
  }, [actingMemberId, devicePrefsReady, onlineHostSet, teamHosts]);

  const projectGroups = useProjects({
    groupBy: (proj) => ({ key: proj.ref.key, title: proj.displayName }),
  });

  const workspaceGroups = useWorkspaces({
    where: visibleWorkspacePredicate,
    groupBy: projectWorkspaceGroup,
  });

  const agentGroups = useAgents({
    where: visibleAgentPredicate,
    orderBy: ["lastActivityAt", "desc"],
    groupBy: projectAgentGroup,
  });

  const closedMainAgentGroups = useAgents({
    where: closedMainAgentPredicate,
    orderBy: ["lastActivityAt", "desc"],
    groupBy: projectAgentGroup,
  });

  const localHostKey = Array.from(readLocalHostIds()).sort().join(",");
  const localHostIds = useMemo(
    () => (localHostKey ? new Set(localHostKey.split(",")) : EMPTY_STRING_SET),
    [localHostKey],
  );

  const hostLabelMap = useMemo(() => new Map(hosts.map((h) => [h.serverId, h.label])), [hosts]);

  const { projectNameByKey, projectRefsByKey } = useMemo(() => {
    const nameMap = new Map<string, string>();
    const refMap = new Map<string, ProjectRef>();
    for (const grp of projectGroups) {
      if (grp.title) {
        nameMap.set(grp.key, grp.title);
      }
      const ref = grp.items[0];
      if (ref) {
        refMap.set(makeWorkspaceKey(ref.hostId, ref.id), ref);
        refMap.set(grp.key, ref);
      }
    }
    return { projectNameByKey: nameMap, projectRefsByKey: refMap };
  }, [projectGroups]);

  const { agentsByWorkspaceKey, rawAgentsByWorkspaceKey } = useMemo(() => {
    const buckets = new Map<string, ProjectedAgentMeta[]>();
    const rawMap = new Map<string, FlowBoardAgentInput[]>();
    const seenFlowAgentKeys = new Set<string>();
    for (const grp of agentGroups) {
      if (!grp.title) continue;
      const sepIdx = grp.key.indexOf("\u0000");
      if (sepIdx <= 0) continue;
      const wsKey = grp.key.slice(0, sepIdx);
      try {
        const parsed = JSON.parse(grp.title) as ProjectedAgentMeta;
        let list = buckets.get(wsKey);
        if (!list) {
          list = [];
          buckets.set(wsKey, list);
        }
        list.push(parsed);

        const dedupeKey = `${wsKey}\u0000${parsed.id}`;
        if (!seenFlowAgentKeys.has(dedupeKey)) {
          seenFlowAgentKeys.add(dedupeKey);
          let flowList = rawMap.get(wsKey);
          if (!flowList) {
            flowList = [];
            rawMap.set(wsKey, flowList);
          }
          flowList.push({
            agentId: parsed.id,
            status: parsed.status,
            parentAgentId: parsed.parentAgentId,
            createdAt: parsed.createdAt,
            lastActivityAt: parsed.lastActivityAt || parsed.updatedAt,
            agentHarnessRole: parsed.agentHarnessRole ?? null,
            agentHarnessPhase: parsed.agentHarnessPhase ?? null,
            agentHarnessTier: parsed.agentHarnessTier ?? null,
          });
        }
      } catch {
        // Ignore malformed projection
      }
    }

    // Include unarchived non-background closed main sessions ONLY in rawAgentsByWorkspaceKey
    // so Flow Board preserves historical multi-role relay tracks without altering sidebar counts.
    for (const grp of closedMainAgentGroups) {
      if (!grp.title) continue;
      const sepIdx = grp.key.indexOf("\u0000");
      if (sepIdx <= 0) continue;
      const wsKey = grp.key.slice(0, sepIdx);
      try {
        const parsed = JSON.parse(grp.title) as ProjectedAgentMeta;
        if (parsed.parentAgentId) continue;
        const dedupeKey = `${wsKey}\u0000${parsed.id}`;
        if (seenFlowAgentKeys.has(dedupeKey)) continue;
        seenFlowAgentKeys.add(dedupeKey);
        let flowList = rawMap.get(wsKey);
        if (!flowList) {
          flowList = [];
          rawMap.set(wsKey, flowList);
        }
        flowList.push({
          agentId: parsed.id,
          status: parsed.status,
          parentAgentId: null,
          createdAt: parsed.createdAt,
          lastActivityAt: parsed.lastActivityAt || parsed.updatedAt,
          agentHarnessRole: parsed.agentHarnessRole ?? null,
          agentHarnessPhase: parsed.agentHarnessPhase ?? null,
          agentHarnessTier: parsed.agentHarnessTier ?? null,
        });
      } catch {
        // Ignore malformed projection
      }
    }

    const result = new Map<string, AggregatedAgentInfo>();
    for (const [wsKey, list] of buckets.entries()) {
      result.set(wsKey, aggregateWorkspaceAgents(list));
    }
    return {
      agentsByWorkspaceKey: result,
      rawAgentsByWorkspaceKey: rawMap as ReadonlyMap<string, readonly FlowBoardAgentInput[]>,
    };
  }, [agentGroups, closedMainAgentGroups]);

  const {
    teamHostById,
    membersByHost,
    memberTodayByHost,
    memberBudgetByHost,
    labelColorsByHost,
    savedViews,
    mergedSavedViews,
    hasHostSavedViews,
    usageByHostAndWs,
    interactionByHostAndWs,
    guardByHostAndWs,
    handoffByHostAndWs,
    wsBudgetByHostAndWs,
    workspaceBotsByHostAndWs,
    botCatalogByHost,
    botCatalogByHostAndId,
    botCatalogKnownByHost,
    policiesByHost,
    allEnabledMembers,
    primaryHostEntry,
  } = useMemo(() => {
    void optimisticVer;
    const hostMap = new Map<string, TeamCollabHostEntry>();
    const membersMap = new Map<string, readonly TeamMemberProfile[]>();
    const todayMap = new Map<string, ReadonlyMap<string, MemberTodayBrief>>();
    const memberBudgetMap = new Map<string, Map<string, BudgetStatusEntry>>();
    const labelColorsMap = new Map<string, ReadonlyMap<string, IdentityColor>>();
    const usageMap = new Map<string, ReadonlyMap<string, WorkspaceUsageBrief>>();
    const interactionMap = new Map<string, Map<string, WorkspaceInteractionBrief>>();
    const guardMap = new Map<string, ReadonlyMap<string, WorkspaceGuardState>>();
    const handoffMap = new Map<string, Map<string, WorkspaceHandoffBrief>>();
    const wsBudgetMap = new Map<string, Map<string, BudgetStatusEntry>>();
    const policyMap = new Map<string, TeamCollabPolicies>();
    const dedupedMembers = new Map<string, TeamMemberProfile>();
    const hostSavedViewLists: Array<readonly SavedSidebarView[]> = [];

    let primary: TeamCollabHostEntry | null = null;

    for (const entry of teamHosts) {
      if (!primary) {
        primary = entry;
      }
      if (entry.hostId && localHostIds.has(entry.hostId)) {
        primary = entry;
      }
      if (!entry.hostId) {
        continue;
      }
      hostMap.set(entry.hostId, entry);
      const snap = entry.latestSnapshot;
      if (!snap) {
        continue;
      }
      membersMap.set(entry.hostId, snap.members);
      policyMap.set(entry.hostId, snap.policies);
      todayMap.set(entry.hostId, new Map(snap.memberToday.map((item) => [item.ownerId, item])));
      usageMap.set(
        entry.hostId,
        new Map(snap.workspaceUsage.map((item) => [item.workspaceId, item])),
      );
      const hostInteractions = new Map<string, WorkspaceInteractionBrief>();
      for (const item of snap.workspaceInteractions ?? []) {
        hostInteractions.set(item.workspaceId, item);
      }
      interactionMap.set(entry.hostId, hostInteractions);
      guardMap.set(
        entry.hostId,
        new Map(snap.workspaceGuards.map((item) => [item.workspaceId, item])),
      );

      if (snap.labelColors && snap.labelColors.length > 0) {
        const hostColors = new Map<string, IdentityColor>();
        for (const item of snap.labelColors) {
          const normKey = normalizeWorkspaceLabelKey(item.name);
          if (normKey) {
            hostColors.set(normKey, item.color);
          }
        }
        labelColorsMap.set(entry.hostId, hostColors);
      }

      if (snap.savedViews && (onlineHostSet.size === 0 || onlineHostSet.has(entry.hostId))) {
        hostSavedViewLists.push(snap.savedViews);
      }

      const hostHandoffs = new Map<string, WorkspaceHandoffBrief>();
      for (const h of snap.handoffs ?? []) {
        hostHandoffs.set(h.workspaceId, h);
      }
      handoffMap.set(entry.hostId, hostHandoffs);

      const hostMemberBudgets = new Map<string, BudgetStatusEntry>();
      const hostWsBudgets = new Map<string, BudgetStatusEntry>();
      for (const b of snap.budgetStatuses ?? []) {
        if (b.scopeKind === "member") {
          hostMemberBudgets.set(b.scopeId, b);
        } else if (b.scopeKind === "workspace") {
          hostWsBudgets.set(b.scopeId, b);
        }
      }
      memberBudgetMap.set(entry.hostId, hostMemberBudgets);
      wsBudgetMap.set(entry.hostId, hostWsBudgets);

      for (const m of snap.members) {
        if (m.enabled !== false && !dedupedMembers.has(m.id)) {
          dedupedMembers.set(m.id, m);
        }
      }
    }

    // Merge fresher triage handoffs, interactions & budget statuses when available
    for (const h of federatedTriage?.handoffs ?? []) {
      let map = handoffMap.get(h.hostId);
      if (!map) {
        map = new Map();
        handoffMap.set(h.hostId, map);
      }
      map.set(h.workspaceId, h);
    }
    for (const inter of federatedTriage?.workspaceInteractions ?? []) {
      let map = interactionMap.get(inter.hostId);
      if (!map) {
        map = new Map();
        interactionMap.set(inter.hostId, map);
      }
      const prev = map.get(inter.workspaceId);
      if (!prev || parseIsoMs(inter.lastPermissionAt) >= parseIsoMs(prev.lastPermissionAt)) {
        map.set(inter.workspaceId, {
          workspaceId: inter.workspaceId,
          lastPermissionAt: inter.lastPermissionAt,
        });
      }
    }
    for (const b of federatedTriage?.budgetStatuses ?? []) {
      if (b.scopeKind === "member") {
        let map = memberBudgetMap.get(b.hostId);
        if (!map) {
          map = new Map();
          memberBudgetMap.set(b.hostId, map);
        }
        map.set(b.scopeId, b);
      } else if (b.scopeKind === "workspace") {
        let map = wsBudgetMap.get(b.hostId);
        if (!map) {
          map = new Map();
          wsBudgetMap.set(b.hostId, map);
        }
        map.set(b.scopeId, b);
      }
    }

    const scopedBots = extractActorScopedHostBotMaps({
      teamHosts,
      federatedTriage,
      actingMemberId,
    });
    const localCachedViews = readSavedViewsCachePure();
    const nextMergedSavedViews = pruneSavedViewsToLimit(
      mergeSavedViewsAcrossHosts([localCachedViews, ...hostSavedViewLists]),
      50,
    );
    const visibleSavedViews = getVisibleSavedViews(nextMergedSavedViews);

    const sortedEnabledMembers = Array.from(dedupedMembers.values()).sort(
      (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );

    return {
      teamHostById: hostMap,
      membersByHost: membersMap,
      memberTodayByHost: todayMap,
      memberBudgetByHost: memberBudgetMap,
      labelColorsByHost: labelColorsMap,
      savedViews: visibleSavedViews,
      mergedSavedViews: nextMergedSavedViews,
      hasHostSavedViews: hostSavedViewLists.length > 0,
      usageByHostAndWs: usageMap,
      interactionByHostAndWs: interactionMap,
      guardByHostAndWs: guardMap,
      handoffByHostAndWs: handoffMap,
      wsBudgetByHostAndWs: wsBudgetMap,
      workspaceBotsByHostAndWs: scopedBots.workspaceBotsByHostAndWs,
      botCatalogByHost: scopedBots.botCatalogByHost,
      botCatalogByHostAndId: scopedBots.botCatalogByHostAndId,
      botCatalogKnownByHost: scopedBots.botCatalogKnownByHost,
      policiesByHost: policyMap,
      allEnabledMembers: sortedEnabledMembers,
      primaryHostEntry: primary,
    };
  }, [actingMemberId, federatedTriage, localHostIds, onlineHostSet, optimisticVer, teamHosts]);

  useEffect(() => {
    const currentCached = ensureSavedViewsCacheHydrated();
    if (hasHostSavedViews && !savedViewListsEqual(currentCached, mergedSavedViews)) {
      persistSavedViewsCache(mergedSavedViews);
    }
  }, [hasHostSavedViews, mergedSavedViews]);

  const triageByWorkspaceKey = useMemo(
    () => buildTriageSummaryByWorkspaceKey(federatedTriage),
    [federatedTriage],
  );

  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  const prevItemsByKeyRef = useRef<Map<string, SidebarWorkspaceItem>>(new Map());
  const prevItemsArrayRef = useRef<readonly SidebarWorkspaceItem[]>([]);

  const { items, workspaceRefsByKey } = useMemo(() => {
    void remoteVersion;
    void catalogVersion;
    void optimisticVer;

    const refsMap = new Map<string, WorkspaceRef>();
    const projectedByKey = new Map<string, ProjectedWorkspaceMeta>();

    for (const grp of workspaceGroups) {
      const ref = grp.items[0];
      if (ref) {
        refsMap.set(grp.key, ref);
      }
      if (grp.title) {
        try {
          projectedByKey.set(grp.key, JSON.parse(grp.title) as ProjectedWorkspaceMeta);
        } catch {
          // Ignore malformed entry
        }
      }
    }

    // Include any remote workspaces discovered directly via getPaseoClient(hostId).workspaces.list
    for (const [hostId, hostState] of remoteHostStates.entries()) {
      for (const ws of hostState.workspaces.values()) {
        if (
          ws.background ||
          ws.archivingAt ||
          isManagedBotMetadata(ws.metadata) ||
          isManagedBotDirectory(ws.workspaceDirectory ?? ws.projectRootPath)
        ) {
          continue;
        }
        const key = makeWorkspaceKey(hostId, ws.id);
        if (!refsMap.has(key)) {
          refsMap.set(key, {
            kind: "workspace",
            key,
            hostId,
            id: ws.id,
          });
        }
      }
    }

    const builtItems: SidebarWorkspaceItem[] = [];
    const nextByKey = new Map<string, SidebarWorkspaceItem>();
    const prevByKey = prevItemsByKeyRef.current;

    for (const [key, ref] of refsMap.entries()) {
      const { hostId, id: workspaceId } = ref;
      const projected = projectedByKey.get(key) ?? null;
      const liveRemote = remoteHostStates.get(hostId)?.workspaces.get(workspaceId) ?? null;

      if (
        liveRemote?.background ||
        liveRemote?.archivingAt ||
        isManagedBotMetadata(liveRemote?.metadata) ||
        isManagedBotDirectory(
          liveRemote?.workspaceDirectory ?? liveRemote?.projectRootPath ?? projected?.directory,
        )
      ) {
        continue;
      }

      const projectRefKey = makeWorkspaceKey(
        hostId,
        liveRemote?.projectId ?? projected?.projectId ?? "",
      );

      const hostMembers = membersByHost.get(hostId) ?? allEnabledMembers;
      const actingMemberTeams = actingMemberKey
        ? (hostMembers.find((m) => m.id.trim().toLowerCase() === actingMemberKey)?.teams ??
          allEnabledMembers.find((m) => m.id.trim().toLowerCase() === actingMemberKey)?.teams ??
          [])
        : [];
      const candidate = buildSidebarWorkspaceItem({
        hostId,
        workspaceId,
        hostName: hostLabelMap.get(hostId) ?? hostId,
        teamCollabEnabledOnHost: teamHostById.has(hostId),
        projected,
        liveRemote,
        projectNameOverride: projectNameByKey.get(projectRefKey) ?? null,
        agentInfo: agentsByWorkspaceKey.get(key) ?? null,
        usage: usageByHostAndWs.get(hostId)?.get(workspaceId) ?? null,
        hostPolicies: policiesByHost.get(hostId) ?? null,
        baseGuard: guardByHostAndWs.get(hostId)?.get(workspaceId) ?? null,
        baseTriage: triageByWorkspaceKey.get(key) ?? null,
        wsHandoff: handoffByHostAndWs.get(hostId)?.get(workspaceId) ?? null,
        wsBudget: wsBudgetByHostAndWs.get(hostId)?.get(workspaceId) ?? null,
        wsInteraction: interactionByHostAndWs.get(hostId)?.get(workspaceId) ?? null,
        serverBotBrief: workspaceBotsByHostAndWs.get(hostId)?.get(workspaceId) ?? null,
        botCatalogById: botCatalogByHostAndId.get(hostId) ?? null,
        botCatalogKnown: botCatalogKnownByHost.get(hostId) ?? false,
        actingMemberId,
        actingMemberTeams,
        pinned: pinnedSet.has(key),
      });
      const prev = prevByKey.get(key);
      const stableItem = prev && sidebarWorkspaceItemsEqual(prev, candidate) ? prev : candidate;
      nextByKey.set(key, stableItem);
      builtItems.push(stableItem);
    }

    prevItemsByKeyRef.current = nextByKey;
    const prevArr = prevItemsArrayRef.current;
    const finalItems =
      prevArr.length === builtItems.length && prevArr.every((item, idx) => item === builtItems[idx])
        ? prevArr
        : builtItems;
    prevItemsArrayRef.current = finalItems;

    return {
      items: finalItems,
      workspaceRefsByKey: refsMap,
    };
  }, [
    actingMemberId,
    actingMemberKey,
    agentsByWorkspaceKey,
    allEnabledMembers,
    botCatalogByHostAndId,
    botCatalogKnownByHost,
    catalogVersion,
    guardByHostAndWs,
    handoffByHostAndWs,
    hostLabelMap,
    interactionByHostAndWs,
    membersByHost,
    optimisticVer,
    pinnedSet,
    policiesByHost,
    projectNameByKey,
    remoteVersion,
    teamHostById,
    triageByWorkspaceKey,
    usageByHostAndWs,
    workspaceBotsByHostAndWs,
    workspaceGroups,
    wsBudgetByHostAndWs,
  ]);

  const mergedPrPrompts = useSyncExternalStore(
    subscribeMergedPrPrompts,
    getMergedPrPromptsSnapshot,
    getMergedPrPromptsSnapshot,
  );
  const notificationFiltersByHost = useSyncExternalStore(
    subscribeHostNotificationFilters,
    getHostNotificationFiltersSnapshot,
    getHostNotificationFiltersSnapshot,
  );
  const [unsupportedNotifyHostIds, setUnsupportedNotifyHostIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    reconcileModuleMergedPrPrompts(items);
  }, [items]);

  useEffect(() => {
    const candidateHostIds = new Set<string>();
    for (const candidate of mergedPrPrompts) {
      const hostId = candidate.item.hostId;
      if (hostId && !unsupportedNotifyHostIds.has(hostId)) {
        candidateHostIds.add(hostId);
      }
    }
    if (candidateHostIds.size === 0) {
      return;
    }
    let cancelled = false;
    // Hermes disables ES6BlockScoping by default; use .forEach so deferred async callbacks get per-iteration closure slots.
    candidateHostIds.forEach((hostId) => {
      void ensureHostNotificationFilterStatus(hostId).then((result) => {
        if (cancelled || result.status !== "unsupported") {
          return;
        }
        setUnsupportedNotifyHostIds((prev) => {
          if (prev.has(hostId)) {
            return prev;
          }
          const next = new Set(prev);
          next.add(hostId);
          return next;
        });
      });
    });
    return () => {
      cancelled = true;
    };
  }, [mergedPrPrompts, hosts, unsupportedNotifyHostIds]);

  const effectiveFiltersByHost = useMemo(() => {
    if (unsupportedNotifyHostIds.size === 0) {
      return notificationFiltersByHost;
    }
    const merged = new Map(notificationFiltersByHost);
    for (const hostId of unsupportedNotifyHostIds) {
      if (!merged.has(hostId)) {
        merged.set(hostId, DEFAULT_CLIENT_NOTIFICATION_FILTER);
      }
    }
    return merged;
  }, [notificationFiltersByHost, unsupportedNotifyHostIds]);

  const visibleMergedPrPrompts = useMemo(
    () => filterMergedPrPromptsByNotificationFilter(mergedPrPrompts, effectiveFiltersByHost),
    [mergedPrPrompts, effectiveFiltersByHost],
  );

  const connectedHostCount = useMemo(
    () => Math.max(onlineHostIds.length, hosts.length),
    [hosts.length, onlineHostIds.length],
  );

  return {
    items,
    workspaceRefsByKey,
    projectRefsByKey,
    rawAgentsByWorkspaceKey,
    federatedTriage,
    membersByHost,
    memberTodayByHost,
    memberBudgetByHost,
    labelColorsByHost,
    botCatalogByHost,
    savedViews,
    mergedPrPrompts: visibleMergedPrPrompts,
    allEnabledMembers,
    primaryHostEntry,
    connectedHostCount,
    localHostIds,
  };
}
