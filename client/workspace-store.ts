import { useSyncExternalStore } from "react";
import {
  parseWorkspaceColorMetadata,
  parseWorkspaceIconMetadata,
  parseWorkspaceMigratedToMetadata,
  parseWorkspaceNoteMetadata,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  parseWorkspaceSoundOverrideMetadata,
  type IdentityColorName,
  type MigratedToMetadata,
  type PendingTeamMetadata,
  type WorkspaceOwnerMetadata,
  type WorkspaceSoundOverride,
} from "../shared/contracts.js";

export interface LiveWorkspaceRecord {
  readonly id: string;
  readonly owner: WorkspaceOwnerMetadata | null;
  readonly pendingTeam: PendingTeamMetadata | null;
  readonly migratedTo: MigratedToMetadata | null;
  readonly isWorktree: boolean;
  readonly branch: string | null;
  readonly note?: string | null;
  readonly icon?: string | null;
  readonly color?: IdentityColorName | null;
  readonly soundOverride?: WorkspaceSoundOverride | null;
}

interface RawWorkspaceShape {
  id: string;
  metadata?: unknown;
  workspaceKind?: string | null;
  kind?: string | null;
  gitRuntime?: { currentBranch?: string | null } | null;
  branch?: string | null;
}

const liveWorkspaces = new Map<string, LiveWorkspaceRecord>();
const workspaceListeners = new Set<() => void>();

let rosterRefreshVersion = 0;
const rosterListeners = new Set<() => void>();

function emitWorkspaceChange(): void {
  for (const listener of workspaceListeners) {
    listener();
  }
}

function soundOverridesEqual(
  a: WorkspaceSoundOverride | null | undefined,
  b: WorkspaceSoundOverride | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.muted === b.muted &&
    a.packId === b.packId &&
    a.completedToneId === b.completedToneId &&
    a.waitingToneId === b.waitingToneId
  );
}

export function toLiveWorkspaceRecord(raw: RawWorkspaceShape): LiveWorkspaceRecord {
  const owner = parseWorkspaceOwnerMetadata(raw.metadata);
  const pendingTeam = parseWorkspacePendingTeamMetadata(raw.metadata);
  const migratedTo = parseWorkspaceMigratedToMetadata(raw.metadata);
  const note = parseWorkspaceNoteMetadata(raw.metadata);
  const icon = parseWorkspaceIconMetadata(raw.metadata);
  const color = parseWorkspaceColorMetadata(raw.metadata);
  const soundOverride = parseWorkspaceSoundOverrideMetadata(raw.metadata);
  const kind = raw.workspaceKind ?? raw.kind ?? "";
  const isWorktree = kind === "worktree";
  const branch = raw.gitRuntime?.currentBranch ?? raw.branch ?? null;
  return {
    id: raw.id,
    owner,
    pendingTeam,
    migratedTo,
    isWorktree,
    branch,
    note,
    icon,
    color,
    soundOverride,
  };
}

export function replaceAllLiveWorkspaces(entries: readonly RawWorkspaceShape[]): void {
  liveWorkspaces.clear();
  for (const entry of entries) {
    if (entry && typeof entry.id === "string") {
      liveWorkspaces.set(entry.id, toLiveWorkspaceRecord(entry));
    }
  }
  emitWorkspaceChange();
}

export function upsertLiveWorkspace(raw: RawWorkspaceShape): boolean {
  const next = toLiveWorkspaceRecord(raw);
  const prev = liveWorkspaces.get(raw.id);
  liveWorkspaces.set(raw.id, next);
  const changed =
    !prev ||
    prev.isWorktree !== next.isWorktree ||
    prev.branch !== next.branch ||
    prev.owner?.id !== next.owner?.id ||
    prev.owner?.name !== next.owner?.name ||
    prev.owner?.email !== next.owner?.email ||
    prev.owner?.kind !== next.owner?.kind ||
    prev.pendingTeam?.teamId !== next.pendingTeam?.teamId ||
    prev.pendingTeam?.handoffId !== next.pendingTeam?.handoffId ||
    prev.pendingTeam?.status !== next.pendingTeam?.status ||
    prev.migratedTo?.transferId !== next.migratedTo?.transferId ||
    prev.migratedTo?.targetHostId !== next.migratedTo?.targetHostId ||
    prev.migratedTo?.targetWorkspaceId !== next.migratedTo?.targetWorkspaceId ||
    prev.migratedTo?.migratedAt !== next.migratedTo?.migratedAt ||
    prev.note !== next.note ||
    prev.icon !== next.icon ||
    prev.color !== next.color ||
    !soundOverridesEqual(prev.soundOverride, next.soundOverride);
  if (changed) {
    emitWorkspaceChange();
  }
  return changed;
}

export function removeLiveWorkspace(workspaceId: string): boolean {
  const deleted = liveWorkspaces.delete(workspaceId);
  if (deleted) {
    emitWorkspaceChange();
  }
  return deleted;
}

export function setLiveWorkspaceOwner(
  workspaceId: string,
  owner: WorkspaceOwnerMetadata | null,
  extra?: {
    isWorktree?: boolean;
    branch?: string | null;
    pendingTeam?: PendingTeamMetadata | null;
    migratedTo?: MigratedToMetadata | null;
  },
): void {
  const prev = liveWorkspaces.get(workspaceId);
  let nextPendingTeam: PendingTeamMetadata | null = prev?.pendingTeam ?? null;
  if (extra?.pendingTeam !== undefined) {
    nextPendingTeam = extra.pendingTeam;
  } else if (owner !== null) {
    nextPendingTeam = null;
  }
  const nextMigratedTo: MigratedToMetadata | null =
    extra?.migratedTo !== undefined ? extra.migratedTo : (prev?.migratedTo ?? null);
  const next: LiveWorkspaceRecord = {
    id: workspaceId,
    owner,
    pendingTeam: nextPendingTeam,
    migratedTo: nextMigratedTo,
    isWorktree: extra?.isWorktree ?? prev?.isWorktree ?? false,
    branch: extra?.branch !== undefined ? extra.branch : (prev?.branch ?? null),
    note: prev?.note ?? null,
    icon: prev?.icon ?? null,
    color: prev?.color ?? null,
    soundOverride: prev?.soundOverride ?? null,
  };
  liveWorkspaces.set(workspaceId, next);
  emitWorkspaceChange();
}

export function getLiveWorkspaceRecord(workspaceId: string): LiveWorkspaceRecord | undefined {
  return liveWorkspaces.get(workspaceId);
}

export function subscribeLiveWorkspaces(listener: () => void): () => void {
  workspaceListeners.add(listener);
  return () => {
    workspaceListeners.delete(listener);
  };
}

export function useLiveWorkspaceRecord(workspaceId: string): LiveWorkspaceRecord | null {
  return useSyncExternalStore(
    subscribeLiveWorkspaces,
    () => liveWorkspaces.get(workspaceId) ?? null,
    () => liveWorkspaces.get(workspaceId) ?? null,
  );
}

export function useLiveWorkspaceOwner(workspaceId: string): WorkspaceOwnerMetadata | null {
  const record = useLiveWorkspaceRecord(workspaceId);
  return record?.owner ?? null;
}

export function notifyRosterUpdated(): void {
  rosterRefreshVersion += 1;
  for (const listener of rosterListeners) {
    listener();
  }
}

export function subscribeRosterUpdated(listener: () => void): () => void {
  rosterListeners.add(listener);
  return () => {
    rosterListeners.delete(listener);
  };
}

export function getRosterRefreshVersion(): number {
  return rosterRefreshVersion;
}

export function useRosterRefreshVersion(): number {
  return useSyncExternalStore(
    subscribeRosterUpdated,
    () => rosterRefreshVersion,
    () => rosterRefreshVersion,
  );
}
