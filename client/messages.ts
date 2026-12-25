import { useCallback, useMemo } from "react";
import { defineTranslations, useTranslation as useHostTranslation } from "@getpaseo/plugin/client";
import type {
  CrossHostErrorCode,
  HandoffConflictInfo,
  LanguageOverride,
} from "../shared/contracts.js";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";
import { getLanguageOverride, useLanguageOverride } from "./web.js";

export const TEAM_USAGE_SCREEN_ID = "team-usage" as const;
export const TEAM_SETTINGS_SCREEN_ID = "team-collab-settings" as const;
export const TEAM_LINKS_SCREEN_ID = "team-collab-links" as const;
export const TEAM_HANDOFF_PANEL_ID = "team-collab-handoff" as const;
export const TEAM_HANDOFF_FILE_PANEL_ID = "team-collab-handoff-file" as const;
export const TEAM_BOT_WORKBENCH_SCREEN_ID = "team-collab-bot-workbench" as const;
export { TEAM_BOT_LEARNING_SCREEN_ID } from "../shared/contracts.js";
export const TEAM_BOT_GRAPH_SCREEN_ID = "team-collab-bot-graph" as const;
export const TEAM_BOT_TASKS_SCREEN_ID = "team-collab-bot-tasks" as const;

export const messages = defineTranslations({
  resources: {
    en,
    zh: zhCN,
    "zh-CN": zhCN,
    "zh-Hans": zhCN,
    "zh-Hans-CN": zhCN,
  },
});

function flattenLocaleResource(
  resource: Record<string, unknown>,
  prefix = "",
  out: Map<string, string> = new Map(),
): Map<string, string> {
  for (const [k, v] of Object.entries(resource)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenLocaleResource(v as Record<string, unknown>, next, out);
    } else if (typeof v === "string") {
      out.set(next, v);
    }
  }
  return out;
}

const BUNDLED_LOCALE_MAPS: Readonly<Record<"en" | "zh-CN", ReadonlyMap<string, string>>> = {
  en: flattenLocaleResource(en as Record<string, unknown>),
  "zh-CN": flattenLocaleResource(zhCN as Record<string, unknown>),
};

export function resolveBundledTranslation(
  locale: "zh-CN" | "en",
  key: string,
  params?: Record<string, string | number>,
): string {
  const primary = BUNDLED_LOCALE_MAPS[locale];
  const fallback = BUNDLED_LOCALE_MAPS.en;
  let template = primary.get(key);
  if (template === undefined && params && typeof params.count === "number") {
    const pluralSuffix = locale === "en" && params.count === 1 ? "_one" : "_other";
    template = primary.get(`${key}${pluralSuffix}`) ?? primary.get(`${key}_other`);
  }
  if (template === undefined) {
    template = fallback.get(key);
    if (template === undefined && params && typeof params.count === "number") {
      const pluralSuffix = params.count === 1 ? "_one" : "_other";
      template = fallback.get(`${key}${pluralSuffix}`) ?? fallback.get(`${key}_other`);
    }
  }
  if (template === undefined) {
    return key;
  }
  if (!params) {
    return template;
  }
  return template.replace(/\{\{-?\s*([^},\s]+)(?:[^}]*)\}\}/g, (match, name: string) => {
    const val = params[name];
    return val === undefined ? match : String(val);
  });
}

export type TeamCollabTranslateFn = ReturnType<typeof useHostTranslation<typeof en>>["t"];

export function useTeamCollabTranslation(): {
  locale: string;
  hostLocale: string;
  languageOverride: LanguageOverride;
  t: TeamCollabTranslateFn;
} {
  const host = useHostTranslation(messages);
  const languageOverride = useLanguageOverride();
  const locale = languageOverride === "auto" ? host.locale : languageOverride;
  const t = useCallback<TeamCollabTranslateFn>(
    ((key: string, ...args: unknown[]) => {
      if (languageOverride === "zh-CN" || languageOverride === "en") {
        const params =
          args[0] && typeof args[0] === "object"
            ? (args[0] as Record<string, string | number>)
            : undefined;
        return resolveBundledTranslation(languageOverride, key, params);
      }
      return (host.t as (k: string, ...rest: unknown[]) => string)(key, ...args);
    }) as TeamCollabTranslateFn,
    [host.t, languageOverride],
  );
  return useMemo(
    () => ({
      locale,
      hostLocale: host.locale,
      languageOverride,
      t,
    }),
    [host.locale, languageOverride, locale, t],
  );
}

export function translateWithLanguageOverride(
  hostTranslate:
    | ((key: string, params?: Record<string, string | number>) => string)
    | null
    | undefined,
  key: string,
  params?: Record<string, string | number>,
  override: LanguageOverride = getLanguageOverride(),
): string {
  if (override === "zh-CN" || override === "en") {
    return resolveBundledTranslation(override, key, params);
  }
  if (typeof hostTranslate === "function") {
    return hostTranslate(key, params);
  }
  return resolveBundledTranslation("en", key, params);
}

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
  | "handoffPanel.crossHostError_workspace_not_found"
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
    case "workspace_not_found":
      return translate("handoffPanel.crossHostError_workspace_not_found");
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

export function translateCount<KSingular extends string, KPlural extends string>(
  translate: (key: KSingular | KPlural, params: { count: number }) => string,
  count: number,
  singularKey: KSingular,
  pluralKey: KPlural,
): string {
  return translate(count === 1 ? singularKey : pluralKey, { count });
}
