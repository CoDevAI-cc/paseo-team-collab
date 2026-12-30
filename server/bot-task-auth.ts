import {
  canMemberEditBot,
  canMemberViewBot,
  type BotDefinition,
  type TeamMemberProfile,
} from "../shared/contracts.js";

export type RosterMemberTeamsSource = ReadonlyArray<Pick<TeamMemberProfile, "id" | "teams">>;

export type TaskListAllAuthResult = { ok: true; bot: BotDefinition } | { ok: false; error: string };

function normalizeMemberId(memberId: string | null | undefined): string {
  return typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
}

/**
 * Resolve team slugs for a member from the roster.
 * Pure helper; returns a fresh array copy so callers cannot mutate roster entries.
 */
export function resolveMemberTeams(
  memberId: string | null | undefined,
  roster: RosterMemberTeamsSource | null | undefined,
): string[] {
  const clean = normalizeMemberId(memberId);
  if (!clean || !roster || roster.length === 0) {
    return [];
  }
  const matched = roster.find((m) => normalizeMemberId(m.id) === clean);
  return matched?.teams ? [...matched.teams] : [];
}

/**
 * Determine whether a member may view a bot record (and tasks owned by it).
 *
 * Security invariants (fail-closed):
 * - Missing / deleted bot records (`null` / `undefined`) always return `false`,
 *   even if `actorMemberId` matches `taskRequesterId` or belongs to the roster.
 * - Blank / invalid `actorMemberId` always returns `false`.
 * - Live bots delegate to `canMemberViewBot` with resolved member teams.
 * @param _taskRequesterId Deprecated and intentionally ignored (kept for caller compatibility;
 *   deleted bots fail closed even when requester matches).
 */
export function canMemberViewBotRecord(
  bot: BotDefinition | null | undefined,
  actorMemberId: string | null | undefined,
  roster: RosterMemberTeamsSource | null | undefined,
  _taskRequesterId?: string | null,
): boolean {
  if (!bot) {
    return false;
  }
  const actor = normalizeMemberId(actorMemberId);
  if (!actor) {
    return false;
  }
  return canMemberViewBot(bot, actorMemberId, resolveMemberTeams(actorMemberId, roster));
}

/**
 * Determine whether a member may mutate a bot's tasks or decisions.
 *
 * Security invariants (fail-closed):
 * - Missing / deleted bot records (`null` / `undefined`) always return `false`.
 * - Blank / invalid `actorMemberId` always returns `false`.
 * - Owners and team maintainers pass via `canMemberEditBot`.
 * - Other members may write only to visible `team`-scoped bots; host-wide team bots
 *   without `teamSlug` require explicit membership in `roster` (empty roster denies
 *   non-owner/non-maintainer callers).
 */
export function canMemberWriteBot(
  bot: BotDefinition | null | undefined,
  actorMemberId: string | null | undefined,
  roster: RosterMemberTeamsSource | null | undefined,
): boolean {
  if (!bot) {
    return false;
  }
  const actor = normalizeMemberId(actorMemberId);
  if (!actor) {
    return false;
  }
  if (canMemberEditBot(bot, actorMemberId)) {
    return true;
  }
  if (bot.scope !== "team") {
    return false;
  }
  const teams = resolveMemberTeams(actorMemberId, roster);
  if (!canMemberViewBot(bot, actorMemberId, teams)) {
    return false;
  }
  if (bot.teamSlug) {
    return true;
  }
  const safeRoster = roster ?? [];
  return safeRoster.some((m) => normalizeMemberId(m.id) === actor);
}

/**
 * Fail-closed authorization check for read-only `bot_task_list(scope="all")`.
 * Callers MUST pass the live bot record looked up from `BotStore` (never a stale snapshot).
 */
export function authorizeBotTaskListAllScope(
  liveBot: BotDefinition | null | undefined,
  callerBotId: string | null | undefined,
): TaskListAllAuthResult {
  const cleanId = typeof callerBotId === "string" ? callerBotId.trim() : "";
  if (!cleanId || !liveBot || liveBot.id !== cleanId) {
    return {
      ok: false,
      error: `Permission denied: caller bot '${cleanId || "unknown"}' is missing or deleted and cannot use scope="all".`,
    };
  }
  if (liveBot.guardrails?.pausedByGuardrail === true) {
    return {
      ok: false,
      error: `Permission denied: bot '${liveBot.id}' is paused by guardrail and cannot use scope="all".`,
    };
  }
  if (liveBot.guardrails?.allowTaskListAll !== true) {
    return {
      ok: false,
      error: `Permission denied: bot '${liveBot.id}' is not authorized for scope="all" (set guardrails.allowTaskListAll=true to enable).`,
    };
  }
  return { ok: true, bot: liveBot };
}

/**
 * Compute live owner bot IDs that an authorized `scope="all"` caller may inspect.
 *
 * Tenant boundaries (fail-closed, live bots only — deleted/missing bots are excluded):
 * - `personal` caller: same-owner `personal` bots plus `team` bots visible to `ownerMemberId`.
 *   If `ownerMemberId` is blank, only the caller bot itself is allowed.
 * - `team` caller: live `team` bots with matching `teamSlug` or host-wide `teamSlug == null`.
 *   Never includes any member's `personal` bot.
 */
export function resolveAuthorizedTaskListAllOwnerBotIds(
  callerBot: BotDefinition,
  liveBots: readonly BotDefinition[],
  roster: RosterMemberTeamsSource | null | undefined,
): string[] {
  const callerOwner = normalizeMemberId(callerBot.ownerMemberId);
  const callerTeam =
    typeof callerBot.teamSlug === "string" ? callerBot.teamSlug.trim().toLowerCase() : "";
  const allowed: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (id && !seen.has(id)) {
      seen.add(id);
      allowed.push(id);
    }
  };

  if (callerBot.scope === "personal") {
    if (!callerOwner) {
      if (liveBots.some((b) => b.id === callerBot.id)) {
        add(callerBot.id);
      }
      return allowed;
    }
    const ownerTeams = resolveMemberTeams(callerBot.ownerMemberId, roster);
    for (const candidate of liveBots) {
      if (candidate.scope === "personal") {
        if (normalizeMemberId(candidate.ownerMemberId) === callerOwner) {
          add(candidate.id);
        }
      } else if (
        candidate.scope === "team" &&
        canMemberViewBot(candidate, callerBot.ownerMemberId, ownerTeams)
      ) {
        add(candidate.id);
      }
    }
    return allowed;
  }

  for (const candidate of liveBots) {
    if (candidate.scope !== "team") {
      continue;
    }
    const candidateTeam =
      typeof candidate.teamSlug === "string" ? candidate.teamSlug.trim().toLowerCase() : "";
    if (!candidateTeam || (callerTeam && candidateTeam === callerTeam)) {
      add(candidate.id);
    }
  }
  return allowed;
}
