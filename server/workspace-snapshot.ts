export interface WorkspaceHandleLike<TSnapshot extends object = Record<string, unknown>> {
  refresh?: () => Promise<TSnapshot | null | undefined>;
  current?: () => TSnapshot | null | undefined;
}

export type WorkspaceSnapshotLookupResult<TSnapshot extends object = Record<string, unknown>> =
  | { status: "found"; snapshot: TSnapshot }
  | { status: "not_found"; snapshot: null; error: null }
  | { status: "error"; snapshot: null; error: unknown; message: string };

export function formatWorkspaceInspectCause(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() || error.name || "Unknown error";
  }
  if (typeof error === "string") {
    return error.trim() || "Unknown error";
  }
  return String(error);
}

export function formatWorkspaceInspectErrorMessage(workspaceId: string, error: unknown): string {
  return `Failed to inspect workspace ${workspaceId}: ${formatWorkspaceInspectCause(error)}`;
}

/**
 * Refreshes a workspace handle first, falling back to `current()` if refresh returns null or throws.
 * Distinguishes a real `not_found` (refresh resolved to null and no cached snapshot) from a
 * transport/daemon inspection failure so callers never mask errors as "Workspace not found".
 */
export async function inspectWorkspaceSnapshot<TSnapshot extends object>(
  workspaceId: string,
  handle: WorkspaceHandleLike<TSnapshot>,
): Promise<WorkspaceSnapshotLookupResult<TSnapshot>> {
  let hadError = false;
  let inspectError: unknown = null;
  let refreshed: TSnapshot | null | undefined = null;

  if (typeof handle.refresh === "function") {
    try {
      refreshed = await handle.refresh();
    } catch (error) {
      hadError = true;
      inspectError = error;
    }
  }

  if (refreshed && typeof refreshed === "object") {
    return { status: "found", snapshot: refreshed };
  }

  let current: TSnapshot | null | undefined = null;
  if (typeof handle.current === "function") {
    try {
      current = handle.current();
    } catch (error) {
      if (!hadError) {
        hadError = true;
        inspectError = error;
      }
    }
  }

  if (current && typeof current === "object") {
    return { status: "found", snapshot: current };
  }

  if (hadError) {
    return {
      status: "error",
      snapshot: null,
      error: inspectError,
      message: formatWorkspaceInspectErrorMessage(workspaceId, inspectError),
    };
  }

  return { status: "not_found", snapshot: null, error: null };
}

export async function inspectWorkspaceSnapshotById<TSnapshot extends object>(
  workspaceId: string,
  paseo:
    | {
        workspaces?: {
          ref?: (id: string) => WorkspaceHandleLike<TSnapshot>;
        };
      }
    | null
    | undefined,
): Promise<WorkspaceSnapshotLookupResult<TSnapshot>> {
  if (!paseo?.workspaces?.ref) {
    const error = new Error("Workspace API unavailable");
    return {
      status: "error",
      snapshot: null,
      error,
      message: formatWorkspaceInspectErrorMessage(workspaceId, error),
    };
  }
  let handle: WorkspaceHandleLike<TSnapshot>;
  try {
    handle = paseo.workspaces.ref(workspaceId);
  } catch (error) {
    return {
      status: "error",
      snapshot: null,
      error,
      message: formatWorkspaceInspectErrorMessage(workspaceId, error),
    };
  }
  return inspectWorkspaceSnapshot(workspaceId, handle);
}

export async function requireWorkspaceSnapshot<TSnapshot extends object>(
  workspaceId: string,
  handle: WorkspaceHandleLike<TSnapshot>,
): Promise<TSnapshot> {
  const result = await inspectWorkspaceSnapshot(workspaceId, handle);
  if (result.status === "found") {
    return result.snapshot;
  }
  if (result.status === "error") {
    throw new Error(result.message, { cause: result.error });
  }
  throw new Error(`Workspace not found: ${workspaceId}`);
}
