import { defineTranslations } from "@getpaseo/plugin/client";
import type { HandoffConflictInfo } from "../shared/contracts.js";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export const TEAM_USAGE_SCREEN_ID = "team-usage" as const;
export const TEAM_SETTINGS_SCREEN_ID = "team-collab-settings" as const;
export const TEAM_LINKS_SCREEN_ID = "team-collab-links" as const;
export const TEAM_HANDOFF_PANEL_ID = "team-collab-handoff" as const;
export const TEAM_HANDOFF_FILE_PANEL_ID = "team-collab-handoff-file" as const;

export const messages = defineTranslations({
  resources: {
    en,
    "zh-CN": zhCN,
  },
});

export type HandoffConflictKey =
  | "handoffPanel.conflictAlreadyClaimed"
  | "handoffPanel.conflictAlreadyClaimedBy"
  | "handoffPanel.conflictHandoffChanged"
  | "handoffPanel.conflictNotPendingTeam"
  | "handoffPanel.conflictRunningAgents"
  | "handoffPanel.toastConflict";

export function formatHandoffConflictMessage(
  conflict: HandoffConflictInfo | null | undefined,
  translate: (key: HandoffConflictKey, params?: Record<string, string>) => string,
): string {
  if (!conflict) {
    return translate("handoffPanel.toastConflict");
  }
  switch (conflict.reason) {
    case "already_claimed": {
      const owner = conflict.currentOwner;
      if (owner) {
        const display = owner.name ? `${owner.name} (@${owner.id})` : `@${owner.id}`;
        return translate("handoffPanel.conflictAlreadyClaimedBy", { owner: display });
      }
      return translate("handoffPanel.conflictAlreadyClaimed");
    }
    case "handoff_changed":
      return translate("handoffPanel.conflictHandoffChanged");
    case "not_pending_team":
      return translate("handoffPanel.conflictNotPendingTeam");
    case "running_agents":
      return translate("handoffPanel.conflictRunningAgents");
    default:
      return translate("handoffPanel.toastConflict");
  }
}
