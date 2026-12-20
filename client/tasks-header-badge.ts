import type { ComponentType } from "react";
import type {
  PluginButtonContentProps,
  PluginButtonIcon,
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import type { BotDockAlertSummary } from "../shared/contracts.js";

export const TASKS_HEADER_BUTTON_ID = "team-collab-tasks-header-button" as const;
export const TASKS_HEADER_POPOVER_MAX_ITEMS = 8;

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Header shortcut badge counts ONLY human interventions and drift-alert tasks.
 * Unread messages, pending evolution proposals, running counts, and delegated counts are ignored.
 */
export function computeTasksHeaderBadgeCount(
  alertSummary:
    | Pick<BotDockAlertSummary, "interventionCount" | "driftAlertTaskCount">
    | null
    | undefined,
): number {
  if (!alertSummary) {
    return 0;
  }
  return (
    toNonNegativeInt(alertSummary.interventionCount) +
    toNonNegativeInt(alertSummary.driftAlertTaskCount)
  );
}

export function formatTasksHeaderBadgeLabel(count: number): string {
  const normalized = toNonNegativeInt(count);
  if (normalized <= 0) {
    return "";
  }
  return normalized > 99 ? "99+" : String(normalized);
}

export interface TasksHeaderPopoverSlice<TIntervention, TDrift> {
  readonly visibleInterventions: readonly TIntervention[];
  readonly visibleDriftTasks: readonly TDrift[];
  readonly overflowCount: number;
  readonly totalCount: number;
}

export function sliceTasksHeaderPopoverItems<TIntervention, TDrift>(
  interventions: readonly TIntervention[],
  driftTasks: readonly TDrift[],
  maxVisible = TASKS_HEADER_POPOVER_MAX_ITEMS,
): TasksHeaderPopoverSlice<TIntervention, TDrift> {
  const cap = Math.max(0, Math.floor(maxVisible));
  const totalCount = interventions.length + driftTasks.length;
  if (totalCount <= cap) {
    return {
      visibleInterventions: interventions,
      visibleDriftTasks: driftTasks,
      overflowCount: 0,
      totalCount,
    };
  }

  const half = Math.floor(cap / 2);
  let interventionLimit = 0;
  let driftLimit = 0;
  if (interventions.length > half && driftTasks.length > cap - half) {
    interventionLimit = half;
    driftLimit = cap - half;
  } else if (interventions.length <= half) {
    interventionLimit = interventions.length;
    driftLimit = Math.min(driftTasks.length, cap - interventionLimit);
  } else {
    driftLimit = driftTasks.length;
    interventionLimit = Math.min(interventions.length, cap - driftLimit);
  }

  const visibleInterventions = interventions.slice(0, interventionLimit);
  const visibleDriftTasks = driftTasks.slice(0, driftLimit);
  return {
    visibleInterventions,
    visibleDriftTasks,
    overflowCount: totalCount - visibleInterventions.length - visibleDriftTasks.length,
    totalCount,
  };
}

export interface TasksHeaderButtonControllerDeps {
  addHeaderButton?: PluginClientContext["addHeaderButton"];
  isEnabled(): boolean;
  getTitleAndSignature(): { title: PluginText; signature: string };
  icon: PluginButtonIcon;
  Content: ComponentType<PluginButtonContentProps>;
}

export interface TasksHeaderButtonController {
  syncWorkspace(workspaceId: string, isKnown: boolean): void;
  syncAll(knownWorkspaceIds: ReadonlySet<string>): void;
  removeWorkspace(workspaceId: string): void;
  dispose(): void;
}

export function createTasksHeaderButtonController(
  deps: TasksHeaderButtonControllerDeps,
): TasksHeaderButtonController {
  const registrations = new Map<
    string,
    {
      signature: string;
      registration: PluginButtonRegistration<PluginText>;
    }
  >();
  let stopped = false;

  const removeWorkspace = (workspaceId: string) => {
    const existing = registrations.get(workspaceId);
    if (!existing) {
      return;
    }
    registrations.delete(workspaceId);
    existing.registration.remove();
  };

  const removeAll = () => {
    for (const { registration } of registrations.values()) {
      registration.remove();
    }
    registrations.clear();
  };

  const syncWorkspace = (workspaceId: string, isKnown: boolean) => {
    if (stopped || typeof deps.addHeaderButton !== "function") {
      return;
    }
    if (!deps.isEnabled() || !isKnown) {
      removeWorkspace(workspaceId);
      return;
    }

    const { title, signature } = deps.getTitleAndSignature();
    const existing = registrations.get(workspaceId);
    if (existing) {
      if (existing.signature !== signature) {
        existing.signature = signature;
        existing.registration.update({ title });
      }
      return;
    }

    const registration = deps.addHeaderButton({
      id: TASKS_HEADER_BUTTON_ID,
      workspaceId,
      button: {
        title,
        icon: deps.icon,
        behavior: {
          kind: "popover",
          Content: deps.Content,
        },
      },
    });
    registrations.set(workspaceId, { signature, registration });
  };

  const syncAll = (knownWorkspaceIds: ReadonlySet<string>) => {
    if (stopped || typeof deps.addHeaderButton !== "function") {
      return;
    }
    if (!deps.isEnabled()) {
      removeAll();
      return;
    }
    for (const wsId of Array.from(registrations.keys())) {
      if (!knownWorkspaceIds.has(wsId)) {
        removeWorkspace(wsId);
      }
    }
    for (const wsId of knownWorkspaceIds) {
      syncWorkspace(wsId, true);
    }
  };

  const dispose = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    removeAll();
  };

  return {
    syncWorkspace,
    syncAll,
    removeWorkspace,
    dispose,
  };
}
