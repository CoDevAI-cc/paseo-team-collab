import { defineTranslations } from "@getpaseo/plugin/client";
import type { CrossHostErrorCode, HandoffConflictInfo } from "../shared/contracts.js";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export const TEAM_USAGE_SCREEN_ID = "team-usage" as const;
export const TEAM_SETTINGS_SCREEN_ID = "team-collab-settings" as const;
export const TEAM_LINKS_SCREEN_ID = "team-collab-links" as const;
export const TEAM_HANDOFF_PANEL_ID = "team-collab-handoff" as const;
export const TEAM_HANDOFF_FILE_PANEL_ID = "team-collab-handoff-file" as const;
export const TEAM_BOT_WORKBENCH_SCREEN_ID = "team-collab-bot-workbench" as const;

export const messages = defineTranslations({
  resources: {
    en,
    zh: zhCN,
    "zh-CN": zhCN,
    "zh-Hans": zhCN,
    "zh-Hans-CN": zhCN,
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

export type CrossHostErrorMessageKey =
  | "handoffPanel.crossHostError_not_git_repository"
  | "handoffPanel.crossHostError_empty_repository_without_commits"
  | "handoffPanel.crossHostError_repo_mismatch"
  | "handoffPanel.crossHostError_already_migrated"
  | "handoffPanel.crossHostError_running_agents_blocked"
  | "handoffPanel.crossHostError_active_terminals_blocked"
  | "handoffPanel.crossHostError_archive_size_exceeded"
  | "handoffPanel.crossHostError_symlink_rejected"
  | "handoffPanel.crossHostError_target_path_conflict"
  | "handoffPanel.crossHostError_source_modified_during_transfer"
  | "handoffPanel.crossHostError_lfs_unsupported"
  | "handoffPanel.crossHostError_submodule_dirty_unsupported"
  | "handoffPanel.crossHostError_unsupported_remote_plugin"
  | "handoffPanel.crossHostError_transfer_not_found"
  | "handoffPanel.crossHostError_transfer_failed";

export function formatCrossHostErrorMessage(
  errorCode: CrossHostErrorCode | null | undefined,
  rawMessage: string | null | undefined,
  translate: (key: CrossHostErrorMessageKey, params?: Record<string, string>) => string,
): string {
  const detail = rawMessage?.trim() || "Unknown error";
  switch (errorCode) {
    case "not_git_repository":
      return translate("handoffPanel.crossHostError_not_git_repository");
    case "empty_repository_without_commits":
      return translate("handoffPanel.crossHostError_empty_repository_without_commits");
    case "repo_mismatch":
      return translate("handoffPanel.crossHostError_repo_mismatch");
    case "already_migrated":
      return translate("handoffPanel.crossHostError_already_migrated");
    case "running_agents_blocked":
      return translate("handoffPanel.crossHostError_running_agents_blocked");
    case "active_terminals_blocked":
      return translate("handoffPanel.crossHostError_active_terminals_blocked");
    case "archive_size_exceeded":
      return translate("handoffPanel.crossHostError_archive_size_exceeded");
    case "symlink_rejected":
      return translate("handoffPanel.crossHostError_symlink_rejected");
    case "target_path_conflict":
      return translate("handoffPanel.crossHostError_target_path_conflict");
    case "source_modified_during_transfer":
      return translate("handoffPanel.crossHostError_source_modified_during_transfer");
    case "lfs_unsupported":
      return translate("handoffPanel.crossHostError_lfs_unsupported");
    case "submodule_dirty_unsupported":
      return translate("handoffPanel.crossHostError_submodule_dirty_unsupported");
    case "unsupported_remote_plugin":
      return translate("handoffPanel.crossHostError_unsupported_remote_plugin");
    case "transfer_not_found":
      return translate("handoffPanel.crossHostError_transfer_not_found");
    case "transfer_failed":
    default:
      return translate("handoffPanel.crossHostError_transfer_failed", { detail });
  }
}
