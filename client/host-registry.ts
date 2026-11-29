import { useSyncExternalStore } from "react";
import type {
  ClientNotificationFilter,
  ClientNotificationFilterResponse,
  SavedSidebarView,
  TeamCollabHandoffAnnotateInput,
  TeamCollabHandoffAnnotateOutput,
  TeamCollabHandoffClaimInput,
  TeamCollabHandoffClaimOutput,
  TeamCollabHandoffCreateInput,
  TeamCollabHandoffCreateOutput,
  TeamCollabHandoffDetailInput,
  TeamCollabHandoffDetailOutput,
  TeamCollabHandoffResolveAnnotationInput,
  TeamCollabHandoffResolveAnnotationOutput,
  TeamCollabSidebarSnapshotOutput,
  TeamCollabTriageMarkReadInput,
  TeamCollabTriageMarkReadOutput,
  TeamCollabTriageSnapshotInput,
  TeamCollabTriageSnapshotOutput,
  TeamCollabUsageExportInput,
  TeamCollabUsageExportOutput,
  TeamCollabUsageQueryInput,
  TeamCollabUsageQueryOutput,
  TeamCollabWorkspaceAssignOutput,
  WorkspaceHandoffBrief,
} from "../shared/contracts.js";
import { readLocalHostIds } from "./web.js";

export interface TeamCollabHostEntry {
  hostId: string | null;
  assignWorkspace(
    workspaceId: string,
    memberId: string | null,
  ): Promise<TeamCollabWorkspaceAssignOutput>;
  fetchSnapshot(workspaceIds?: string[]): Promise<TeamCollabSidebarSnapshotOutput>;
  saveSavedViews?(views: readonly SavedSidebarView[]): Promise<{ savedViews: SavedSidebarView[] }>;
  fetchTriageSnapshot?(
    input?: Partial<TeamCollabTriageSnapshotInput>,
  ): Promise<TeamCollabTriageSnapshotOutput>;
  markTriageRead?(input: TeamCollabTriageMarkReadInput): Promise<TeamCollabTriageMarkReadOutput>;
  fetchUsageLedger?(
    input?: Partial<TeamCollabUsageQueryInput>,
  ): Promise<TeamCollabUsageQueryOutput>;
  exportUsageLedger?(
    input?: Partial<TeamCollabUsageExportInput>,
  ): Promise<TeamCollabUsageExportOutput>;
  setNotificationFilter?(
    filter: ClientNotificationFilter,
  ): Promise<ClientNotificationFilterResponse>;
  createHandoff?(input: TeamCollabHandoffCreateInput): Promise<TeamCollabHandoffCreateOutput>;
  claimHandoff?(input: TeamCollabHandoffClaimInput): Promise<TeamCollabHandoffClaimOutput>;
  fetchHandoffDetail?(input: TeamCollabHandoffDetailInput): Promise<TeamCollabHandoffDetailOutput>;
  addHandoffAnnotation?(
    input: TeamCollabHandoffAnnotateInput,
  ): Promise<TeamCollabHandoffAnnotateOutput>;
  resolveHandoffAnnotation?(
    input: TeamCollabHandoffResolveAnnotationInput,
  ): Promise<TeamCollabHandoffResolveAnnotationOutput>;
  openHandoffPanel?(workspaceId: string): void;
  openUsageScreen(params?: Record<string, string>): void;
  openSettingsScreen(): void;
  latestSnapshot: TeamCollabSidebarSnapshotOutput | null;
}

export interface RegisterTeamCollabHostInput {
  hostId: string | null;
  assignWorkspace(
    workspaceId: string,
    memberId: string | null,
  ): Promise<TeamCollabWorkspaceAssignOutput>;
  fetchSnapshot(workspaceIds?: string[]): Promise<TeamCollabSidebarSnapshotOutput>;
  saveSavedViews?(views: readonly SavedSidebarView[]): Promise<{ savedViews: SavedSidebarView[] }>;
  fetchTriageSnapshot?(
    input?: Partial<TeamCollabTriageSnapshotInput>,
  ): Promise<TeamCollabTriageSnapshotOutput>;
  markTriageRead?(input: TeamCollabTriageMarkReadInput): Promise<TeamCollabTriageMarkReadOutput>;
  fetchUsageLedger?(
    input?: Partial<TeamCollabUsageQueryInput>,
  ): Promise<TeamCollabUsageQueryOutput>;
  exportUsageLedger?(
    input?: Partial<TeamCollabUsageExportInput>,
  ): Promise<TeamCollabUsageExportOutput>;
  setNotificationFilter?(
    filter: ClientNotificationFilter,
  ): Promise<ClientNotificationFilterResponse>;
  createHandoff?(input: TeamCollabHandoffCreateInput): Promise<TeamCollabHandoffCreateOutput>;
  claimHandoff?(input: TeamCollabHandoffClaimInput): Promise<TeamCollabHandoffClaimOutput>;
  fetchHandoffDetail?(input: TeamCollabHandoffDetailInput): Promise<TeamCollabHandoffDetailOutput>;
  addHandoffAnnotation?(
    input: TeamCollabHandoffAnnotateInput,
  ): Promise<TeamCollabHandoffAnnotateOutput>;
  resolveHandoffAnnotation?(
    input: TeamCollabHandoffResolveAnnotationInput,
  ): Promise<TeamCollabHandoffResolveAnnotationOutput>;
  openHandoffPanel?(workspaceId: string): void;
  openUsageScreen(params?: Record<string, string>): void;
  openSettingsScreen(): void;
  latestSnapshot?: TeamCollabSidebarSnapshotOutput | null;
}

export interface TeamCollabHostRegistration {
  readonly instanceId: string;
  readonly entry: TeamCollabHostEntry;
  setHostId(hostId: string | null): void;
  setLatestSnapshot(snapshot: TeamCollabSidebarSnapshotOutput | null): void;
  dispose(): void;
}

export const DEFAULT_LOCAL_HOST_WAIT_MS = 2000;

export type LocalHostCollection = ReadonlySet<string> | readonly string[];

export interface PlaceTeamCollabSidebarOptions {
  getHostId: () => string | null;
  subscribeHost: (listener: () => void) => (() => void) | void;
  localHosts?: LocalHostCollection | (() => LocalHostCollection);
  addSidebar: () => (() => void) | void;
  waitMs?: number;
}

interface InternalHostRecord {
  instanceId: string;
  order: number;
  entry: TeamCollabHostEntry;
}

interface InternalPlacementParticipant {
  id: number;
  getHostId: () => string | null;
  getLocalHostIds: () => ReadonlySet<string>;
  addSidebar: () => (() => void) | void;
  waitMs: number;
  waitExpired: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  unsubscribeHost: (() => void) | null;
  removeSidebar: (() => void) | null;
}

interface GlobalRegistryV1State {
  version: 1;
  nextSeq: number;
  instances: Map<string, InternalHostRecord>;
  listeners: Set<() => void>;
  snapshot: readonly TeamCollabHostEntry[];
  placements: Map<number, InternalPlacementParticipant>;
  initialWaitSettled: boolean;
}

interface GlobalRegistryContainer {
  v1?: GlobalRegistryV1State;
}

function isValidV1State(candidate: unknown): candidate is GlobalRegistryV1State {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const obj = candidate as Partial<GlobalRegistryV1State>;
  return (
    obj.version === 1 &&
    obj.instances instanceof Map &&
    obj.listeners instanceof Set &&
    obj.placements instanceof Map &&
    Array.isArray(obj.snapshot)
  );
}

function getRegistryState(): GlobalRegistryV1State {
  const root = globalThis as { __teamCollabHostRegistry?: GlobalRegistryContainer };
  let container = root.__teamCollabHostRegistry;
  if (!container || typeof container !== "object") {
    container = {};
    root.__teamCollabHostRegistry = container;
  }
  if (!isValidV1State(container.v1)) {
    container.v1 = {
      version: 1,
      nextSeq: 0,
      instances: new Map(),
      listeners: new Set(),
      snapshot: Object.freeze([]),
      placements: new Map(),
      initialWaitSettled: false,
    };
  }
  return container.v1;
}

function rebuildAndEmitHostSnapshot(state: GlobalRegistryV1State): void {
  const nextList: TeamCollabHostEntry[] = [];
  for (const record of state.instances.values()) {
    nextList.push(
      Object.freeze({
        hostId: record.entry.hostId,
        assignWorkspace: record.entry.assignWorkspace,
        fetchSnapshot: record.entry.fetchSnapshot,
        ...(record.entry.saveSavedViews ? { saveSavedViews: record.entry.saveSavedViews } : {}),
        ...(record.entry.fetchTriageSnapshot
          ? { fetchTriageSnapshot: record.entry.fetchTriageSnapshot }
          : {}),
        ...(record.entry.markTriageRead ? { markTriageRead: record.entry.markTriageRead } : {}),
        ...(record.entry.fetchUsageLedger
          ? { fetchUsageLedger: record.entry.fetchUsageLedger }
          : {}),
        ...(record.entry.exportUsageLedger
          ? { exportUsageLedger: record.entry.exportUsageLedger }
          : {}),
        ...(record.entry.setNotificationFilter
          ? { setNotificationFilter: record.entry.setNotificationFilter }
          : {}),
        ...(record.entry.createHandoff ? { createHandoff: record.entry.createHandoff } : {}),
        ...(record.entry.claimHandoff ? { claimHandoff: record.entry.claimHandoff } : {}),
        ...(record.entry.fetchHandoffDetail
          ? { fetchHandoffDetail: record.entry.fetchHandoffDetail }
          : {}),
        ...(record.entry.addHandoffAnnotation
          ? { addHandoffAnnotation: record.entry.addHandoffAnnotation }
          : {}),
        ...(record.entry.resolveHandoffAnnotation
          ? { resolveHandoffAnnotation: record.entry.resolveHandoffAnnotation }
          : {}),
        ...(record.entry.openHandoffPanel
          ? { openHandoffPanel: record.entry.openHandoffPanel }
          : {}),
        openUsageScreen: record.entry.openUsageScreen,
        openSettingsScreen: record.entry.openSettingsScreen,
        latestSnapshot: record.entry.latestSnapshot,
      }),
    );
  }
  state.snapshot = Object.freeze(nextList);
  for (const listener of state.listeners) {
    listener();
  }
}

function mergePartialSnapshot(
  previous: TeamCollabSidebarSnapshotOutput | null,
  incoming: TeamCollabSidebarSnapshotOutput,
  workspaceIds: readonly string[] | undefined,
): TeamCollabSidebarSnapshotOutput {
  if (!previous || workspaceIds === undefined) {
    return incoming;
  }

  const updatedIds = new Set(workspaceIds);
  const usageMap = new Map(previous.workspaceUsage.map((u) => [u.workspaceId, u]));
  const guardMap = new Map(previous.workspaceGuards.map((g) => [g.workspaceId, g]));
  const handoffMap = new Map((previous.handoffs ?? []).map((h) => [h.workspaceId, h]));

  for (const id of updatedIds) {
    usageMap.delete(id);
    guardMap.delete(id);
    handoffMap.delete(id);
  }
  for (const u of incoming.workspaceUsage) {
    usageMap.set(u.workspaceId, u);
  }
  for (const g of incoming.workspaceGuards) {
    guardMap.set(g.workspaceId, g);
  }
  for (const h of incoming.handoffs ?? []) {
    handoffMap.set(h.workspaceId, h);
  }

  const mergedBudgetStatuses = incoming.budgetStatuses ?? previous.budgetStatuses;
  const mergedHandoffs =
    incoming.handoffs !== undefined || previous.handoffs !== undefined
      ? Array.from(handoffMap.values())
      : undefined;
  const mergedLabelColors = incoming.labelColors ?? previous.labelColors;
  const mergedSavedViews = incoming.savedViews ?? previous.savedViews;

  return {
    hostId: incoming.hostId,
    members: incoming.members,
    policies: incoming.policies,
    memberToday: incoming.memberToday,
    workspaceUsage: Array.from(usageMap.values()),
    workspaceGuards: Array.from(guardMap.values()),
    ...(mergedBudgetStatuses !== undefined ? { budgetStatuses: mergedBudgetStatuses } : {}),
    ...(mergedHandoffs !== undefined ? { handoffs: mergedHandoffs } : {}),
    ...(mergedLabelColors !== undefined ? { labelColors: mergedLabelColors } : {}),
    ...(mergedSavedViews !== undefined ? { savedViews: mergedSavedViews } : {}),
  };
}

export function registerTeamCollabHost(
  input: RegisterTeamCollabHostInput,
): TeamCollabHostRegistration {
  const state = getRegistryState();
  const order = ++state.nextSeq;
  const instanceId = `host_inst_${order}`;
  let disposed = false;

  const entry: TeamCollabHostEntry = {
    hostId: input.hostId,
    latestSnapshot: input.latestSnapshot ?? null,
    assignWorkspace: (workspaceId, memberId) => input.assignWorkspace(workspaceId, memberId),
    fetchSnapshot: async (workspaceIds) => {
      const snap = await input.fetchSnapshot(workspaceIds);
      if (!disposed) {
        if (entry.hostId === null && snap.hostId) {
          entry.hostId = snap.hostId;
        }
        entry.latestSnapshot = mergePartialSnapshot(entry.latestSnapshot, snap, workspaceIds);
        rebuildAndEmitHostSnapshot(state);
      }
      return snap;
    },
    ...(input.saveSavedViews
      ? {
          saveSavedViews: async (views) => {
            const res = await input.saveSavedViews!(views);
            if (!disposed && entry.latestSnapshot) {
              entry.latestSnapshot = {
                ...entry.latestSnapshot,
                savedViews: res.savedViews,
              };
              rebuildAndEmitHostSnapshot(state);
            }
            return res;
          },
        }
      : {}),
    ...(input.fetchTriageSnapshot
      ? {
          fetchTriageSnapshot: async (triageInput) => {
            const snap = await input.fetchTriageSnapshot!(triageInput);
            if (!disposed && entry.hostId === null && snap.hostId) {
              entry.hostId = snap.hostId;
              rebuildAndEmitHostSnapshot(state);
            }
            return snap;
          },
        }
      : {}),
    ...(input.markTriageRead
      ? { markTriageRead: (markInput) => input.markTriageRead!(markInput) }
      : {}),
    ...(input.fetchUsageLedger
      ? { fetchUsageLedger: (usageInput) => input.fetchUsageLedger!(usageInput) }
      : {}),
    ...(input.exportUsageLedger
      ? { exportUsageLedger: (exportInput) => input.exportUsageLedger!(exportInput) }
      : {}),
    ...(input.createHandoff
      ? { createHandoff: (handoffInput) => input.createHandoff!(handoffInput) }
      : {}),
    ...(input.claimHandoff
      ? { claimHandoff: (claimInput) => input.claimHandoff!(claimInput) }
      : {}),
    ...(input.fetchHandoffDetail
      ? { fetchHandoffDetail: (detailInput) => input.fetchHandoffDetail!(detailInput) }
      : {}),
    ...(input.addHandoffAnnotation
      ? { addHandoffAnnotation: (annotateInput) => input.addHandoffAnnotation!(annotateInput) }
      : {}),
    ...(input.resolveHandoffAnnotation
      ? {
          resolveHandoffAnnotation: (resolveInput) => input.resolveHandoffAnnotation!(resolveInput),
        }
      : {}),
    ...(input.openHandoffPanel
      ? { openHandoffPanel: (workspaceId) => input.openHandoffPanel!(workspaceId) }
      : {}),
    openUsageScreen: (params) => input.openUsageScreen(params),
    openSettingsScreen: () => input.openSettingsScreen(),
    ...(input.setNotificationFilter
      ? { setNotificationFilter: (filter) => input.setNotificationFilter!(filter) }
      : {}),
  };

  state.instances.set(instanceId, { instanceId, order, entry });
  rebuildAndEmitHostSnapshot(state);

  return {
    instanceId,
    entry,
    setHostId(nextHostId: string | null) {
      if (disposed || entry.hostId === nextHostId) {
        return;
      }
      entry.hostId = nextHostId;
      rebuildAndEmitHostSnapshot(state);
    },
    setLatestSnapshot(snapshot: TeamCollabSidebarSnapshotOutput | null) {
      if (disposed) {
        return;
      }
      if (entry.hostId === null && snapshot?.hostId) {
        entry.hostId = snapshot.hostId;
      }
      entry.latestSnapshot = snapshot;
      rebuildAndEmitHostSnapshot(state);
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      if (state.instances.delete(instanceId)) {
        rebuildAndEmitHostSnapshot(state);
      }
    },
  };
}

export function getTeamCollabHosts(): readonly TeamCollabHostEntry[] {
  return getRegistryState().snapshot;
}

export function subscribeTeamCollabHosts(listener: () => void): () => void {
  const state = getRegistryState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function useTeamCollabHosts(): readonly TeamCollabHostEntry[] {
  return useSyncExternalStore(subscribeTeamCollabHosts, getTeamCollabHosts, getTeamCollabHosts);
}

export function getTeamCollabHostEntry(hostId: string): TeamCollabHostEntry | null {
  if (!hostId) {
    return null;
  }
  const snapshot = getRegistryState().snapshot;
  let matched: TeamCollabHostEntry | null = null;
  for (const item of snapshot) {
    if (item.hostId === hostId) {
      matched = item;
    }
  }
  return matched;
}

export async function refreshHostSnapshot(
  hostId: string,
  workspaceIds?: string[],
): Promise<TeamCollabSidebarSnapshotOutput | null> {
  const entry = getTeamCollabHostEntry(hostId);
  if (!entry) {
    return null;
  }
  return entry.fetchSnapshot(workspaceIds);
}

const UNSUPPORTED_HANDOFF_RPC_PATTERNS: readonly RegExp[] = [
  /unknown\s+(?:plugin\s+)?rpc/i,
  /rpc\s+not\s+found/i,
  /no\s+handler/i,
  /not\s+registered/i,
  /unhandled\s+(?:rpc|method)/i,
  /method\s+not\s+found/i,
  /unsupported\s+(?:rpc|method)/i,
  /team_collab\.handoff\./i,
];

export function isHandoffRpcUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!message) {
    return false;
  }
  return UNSUPPORTED_HANDOFF_RPC_PATTERNS.some((re) => re.test(message));
}

export type HostHandoffCallResult<T> =
  | { readonly supported: true; readonly data: T }
  | {
      readonly supported: false;
      readonly readOnly: true;
      readonly reason: string;
      readonly fallbackBrief: WorkspaceHandoffBrief | null;
    };

function findFallbackHandoffBrief(
  entry: TeamCollabHostEntry | null,
  workspaceId: string,
): WorkspaceHandoffBrief | null {
  return entry?.latestSnapshot?.handoffs?.find((h) => h.workspaceId === workspaceId) ?? null;
}

export async function callHostHandoffDetail(
  hostId: string,
  input: TeamCollabHandoffDetailInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffDetailOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.fetchHandoffDetail) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff detail RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.fetchHandoffDetail(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export async function callHostHandoffCreate(
  hostId: string,
  input: TeamCollabHandoffCreateInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffCreateOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.createHandoff) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff creation RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.createHandoff(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export async function callHostHandoffClaim(
  hostId: string,
  input: TeamCollabHandoffClaimInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffClaimOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.claimHandoff) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff claim RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.claimHandoff(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export async function callHostHandoffAnnotate(
  hostId: string,
  input: TeamCollabHandoffAnnotateInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffAnnotateOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.addHandoffAnnotation) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff annotation RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.addHandoffAnnotation(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export async function callHostHandoffResolveAnnotation(
  hostId: string,
  input: TeamCollabHandoffResolveAnnotationInput,
): Promise<HostHandoffCallResult<TeamCollabHandoffResolveAnnotationOutput>> {
  const entry = getTeamCollabHostEntry(hostId);
  const fallbackBrief = findFallbackHandoffBrief(entry, input.workspaceId);
  if (!entry?.resolveHandoffAnnotation) {
    return {
      supported: false,
      readOnly: true,
      reason: `Host ${hostId} does not support handoff resolve annotation RPC`,
      fallbackBrief,
    };
  }
  try {
    const data = await entry.resolveHandoffAnnotation(input);
    return { supported: true, data };
  } catch (error) {
    if (isHandoffRpcUnsupportedError(error)) {
      return {
        supported: false,
        readOnly: true,
        reason: error instanceof Error ? error.message : String(error),
        fallbackBrief,
      };
    }
    throw error;
  }
}

export function openHostHandoffPanel(hostId: string, workspaceId: string): boolean {
  const entry = getTeamCollabHostEntry(hostId);
  if (!entry?.openHandoffPanel) {
    return false;
  }
  entry.openHandoffPanel(workspaceId);
  return true;
}

function compareHostIdThenOrder(
  a: { hostId: string; participant: InternalPlacementParticipant },
  b: { hostId: string; participant: InternalPlacementParticipant },
): number {
  if (a.hostId !== b.hostId) {
    return a.hostId < b.hostId ? -1 : 1;
  }
  return a.participant.id - b.participant.id;
}

function selectPlacementWinner(state: GlobalRegistryV1State): InternalPlacementParticipant | null {
  if (state.placements.size === 0) {
    return null;
  }

  const localCandidates: Array<{ hostId: string; participant: InternalPlacementParticipant }> = [];
  const remoteCandidates: Array<{ hostId: string; participant: InternalPlacementParticipant }> = [];
  let anyWaitExpired = state.initialWaitSettled;

  for (const participant of state.placements.values()) {
    if (participant.waitExpired) {
      anyWaitExpired = true;
    }
    let resolvedId: string | null = null;
    try {
      const raw = participant.getHostId();
      resolvedId = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
    } catch {
      resolvedId = null;
    }
    if (!resolvedId) {
      continue;
    }
    if (participant.getLocalHostIds().has(resolvedId)) {
      localCandidates.push({ hostId: resolvedId, participant });
    } else {
      remoteCandidates.push({ hostId: resolvedId, participant });
    }
  }

  if (localCandidates.length > 0) {
    localCandidates.sort(compareHostIdThenOrder);
    return localCandidates[0].participant;
  }

  if (anyWaitExpired && remoteCandidates.length > 0) {
    remoteCandidates.sort(compareHostIdThenOrder);
    return remoteCandidates[0].participant;
  }

  return null;
}

function reconcileSidebarPlacement(state: GlobalRegistryV1State): void {
  const desiredWinner = selectPlacementWinner(state);
  if (desiredWinner) {
    state.initialWaitSettled = true;
  }

  // First tear down any participant that is no longer the winner so two sidebars never coexist
  for (const participant of state.placements.values()) {
    if (participant !== desiredWinner && participant.removeSidebar !== null) {
      const cleanup = participant.removeSidebar;
      participant.removeSidebar = null;
      try {
        cleanup();
      } catch {
        // Ignore host teardown error
      }
    }
  }

  if (desiredWinner && desiredWinner.removeSidebar === null) {
    const cleanup = desiredWinner.addSidebar();
    desiredWinner.removeSidebar = typeof cleanup === "function" ? cleanup : () => {};
  }
}

function toReadonlyHostSet(source: LocalHostCollection): ReadonlySet<string> {
  if (source instanceof Set) {
    return source;
  }
  return new Set<string>(source);
}

function createLocalHostResolver(
  localHosts: PlaceTeamCollabSidebarOptions["localHosts"],
): () => ReadonlySet<string> {
  if (localHosts === undefined) {
    return () => readLocalHostIds();
  }
  if (typeof localHosts === "function") {
    return () => {
      try {
        return toReadonlyHostSet(localHosts());
      } catch {
        return new Set<string>();
      }
    };
  }
  const staticSet = new Set<string>(localHosts);
  return () => staticSet;
}

export function placeTeamCollabSidebar(options: PlaceTeamCollabSidebarOptions): () => void {
  const state = getRegistryState();
  const id = ++state.nextSeq;
  const waitMs =
    options.waitMs !== undefined ? Math.max(0, options.waitMs) : DEFAULT_LOCAL_HOST_WAIT_MS;
  const getLocalHostIds = createLocalHostResolver(options.localHosts);

  const participant: InternalPlacementParticipant = {
    id,
    getHostId: options.getHostId,
    getLocalHostIds,
    addSidebar: options.addSidebar,
    waitMs,
    waitExpired: waitMs === 0,
    timer: null,
    unsubscribeHost: null,
    removeSidebar: null,
  };

  state.placements.set(id, participant);

  if (waitMs > 0) {
    participant.timer = setTimeout(() => {
      participant.timer = null;
      participant.waitExpired = true;
      reconcileSidebarPlacement(state);
    }, waitMs);
  }

  try {
    const unsub = options.subscribeHost(() => {
      reconcileSidebarPlacement(state);
    });
    participant.unsubscribeHost = typeof unsub === "function" ? unsub : null;
  } catch {
    participant.unsubscribeHost = null;
  }

  reconcileSidebarPlacement(state);

  let cleanedUp = false;
  return () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;

    if (participant.timer !== null) {
      clearTimeout(participant.timer);
      participant.timer = null;
    }
    if (participant.unsubscribeHost !== null) {
      const unsub = participant.unsubscribeHost;
      participant.unsubscribeHost = null;
      try {
        unsub();
      } catch {
        // Ignore unsubscribe error
      }
    }

    state.placements.delete(id);

    if (participant.removeSidebar !== null) {
      const remove = participant.removeSidebar;
      participant.removeSidebar = null;
      try {
        remove();
      } catch {
        // Ignore sidebar removal error
      }
    }

    if (state.placements.size === 0) {
      state.initialWaitSettled = false;
    } else {
      reconcileSidebarPlacement(state);
    }
  };
}

export function resetTeamCollabHostRegistry(): void {
  const state = getRegistryState();
  for (const participant of state.placements.values()) {
    if (participant.timer !== null) {
      clearTimeout(participant.timer);
      participant.timer = null;
    }
    if (participant.unsubscribeHost !== null) {
      try {
        participant.unsubscribeHost();
      } catch {
        // Ignore unsubscribe error
      }
      participant.unsubscribeHost = null;
    }
    if (participant.removeSidebar !== null) {
      try {
        participant.removeSidebar();
      } catch {
        // Ignore sidebar teardown error
      }
      participant.removeSidebar = null;
    }
  }
  state.placements.clear();
  state.instances.clear();
  state.initialWaitSettled = false;
  state.nextSeq = 0;
  rebuildAndEmitHostSnapshot(state);
}
