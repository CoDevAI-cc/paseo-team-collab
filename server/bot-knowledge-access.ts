import {
  BOT_KNOWLEDGE_MAX_TEAM_SLUGS,
  BotIdSchema,
  BotKnowledgeScopeEnumSchema,
  canMemberEditBot,
  canMemberViewBot,
  normalizeBotKnowledgeScope,
  normalizeBotKnowledgeTeamSlugs,
  TeamMemberIdSchema,
  TeamSlugSchema,
  type BotDefinition,
  type BotKnowledgeDocSummary,
  type BotKnowledgePolicy,
  type BotKnowledgeScope,
  type BotKnowledgeScopeInput,
  type BotKnowledgeTarget,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { normalizeKnowledgeRelPath, type BotStore } from "./bot-store.js";

export const KNOWLEDGE_INDEX_MAX_BYTES = 6144 as const;

export const KNOWLEDGE_INDEX_LAYER_FLOOR_BYTES: Readonly<Record<BotKnowledgeScope, number>> = {
  bot: 1536,
  member: 1024,
  team: 1536,
  host: 1536,
};

const KNOWLEDGE_ALLOC_PRIORITY: readonly BotKnowledgeScope[] = ["bot", "member", "team", "host"];
const KNOWLEDGE_DISPLAY_ORDER: readonly BotKnowledgeScope[] = ["host", "team", "member", "bot"];

const KNOWLEDGE_GROUP_HEADINGS: Readonly<Record<BotKnowledgeScope, string>> = {
  host: "### Host Knowledge",
  team: "### Team Knowledge",
  member: "### Member Knowledge",
  bot: "### Bot Knowledge",
};

export interface ResolvedKnowledgeActor {
  rosterEnforced: boolean;
  actorId: string | null;
  member: TeamMemberProfile | null;
  actorTeams: string[];
  isHostAdmin: boolean;
}

export interface BotKnowledgeScopeAccess {
  mode: "local" | "hub" | "hybrid";
  allowHost: boolean;
  teamSlugs: string[];
  memberId: string | null;
  botId: string;
}

export interface KnowledgeEvolutionPathTarget {
  scope: "bot" | "member";
  memberId?: string;
  relPath: string;
}

export function normalizeKnowledgeMemberId(memberId: string | null | undefined): string {
  return typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
}

export function normalizeHostAdminMemberIds(
  hostAdminMemberIds: readonly string[] | null | undefined,
): string[] {
  if (!Array.isArray(hostAdminMemberIds)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of hostAdminMemberIds) {
    const normalized = normalizeKnowledgeMemberId(raw);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export function normalizeMemberTeamList(teams: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(teams)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of teams) {
    const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

export function resolveKnowledgeActor(params: {
  roster: readonly TeamMemberProfile[];
  hostAdminMemberIds?: readonly string[] | null;
  actorMemberId?: string | null;
  requireEnabledWhenRosterNonEmpty?: boolean;
  requireNonEmptyActor?: boolean;
}): ResolvedKnowledgeActor {
  const roster = params.roster;
  const rosterEnforced = roster.length > 0;
  const actorIdRaw = normalizeKnowledgeMemberId(params.actorMemberId);
  const actorId = actorIdRaw || null;
  const member = actorId
    ? (roster.find((m) => m.id.trim().toLowerCase() === actorId) ?? null)
    : null;

  if (rosterEnforced && params.requireEnabledWhenRosterNonEmpty !== false) {
    if (!actorId) {
      throw new Error("Permission denied: actorMemberId is required");
    }
    if (!member) {
      throw new Error(`Permission denied: unknown roster member '@${actorId}'`);
    }
    if (member.enabled === false) {
      throw new Error(`Permission denied: disabled roster member '@${actorId}'`);
    }
  } else if (params.requireNonEmptyActor && !actorId) {
    throw new Error("actorMemberId is required");
  }

  const actorTeams =
    member && member.enabled !== false ? normalizeMemberTeamList(member.teams) : [];
  const admins = normalizeHostAdminMemberIds(params.hostAdminMemberIds);
  const actorActive =
    Boolean(actorId) && (!rosterEnforced || Boolean(member && member.enabled !== false));
  const isHostAdmin = actorActive && (admins.length === 0 || admins.includes(actorId!));

  return {
    rosterEnforced,
    actorId,
    member,
    actorTeams,
    isHostAdmin,
  };
}

export function assertKnowledgeRpcScopeAccess(params: {
  operation: "read" | "write";
  scopeInput: BotKnowledgeScopeInput;
  scopeId?: string | null;
  botId?: string | null;
  actorMemberId?: string | null;
  roster: readonly TeamMemberProfile[];
  hostAdminMemberIds?: readonly string[] | null;
}): {
  scope: BotKnowledgeScope;
  scopeId: string | null;
  actor: ResolvedKnowledgeActor;
} {
  const scope = BotKnowledgeScopeEnumSchema.parse(normalizeBotKnowledgeScope(params.scopeInput));
  const actor = resolveKnowledgeActor({
    roster: params.roster,
    hostAdminMemberIds: params.hostAdminMemberIds,
    actorMemberId: params.actorMemberId,
    requireEnabledWhenRosterNonEmpty: true,
    requireNonEmptyActor: params.operation === "write",
  });

  const trimmedScopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";

  if (scope === "host") {
    if (trimmedScopeId.length > 0) {
      throw new Error("scopeId is not allowed for host-scoped knowledge");
    }
    if (params.operation === "write" && !actor.isHostAdmin) {
      throw new Error(
        `Permission denied: member '@${actor.actorId}' is not authorized to modify host knowledge`,
      );
    }
    return { scope, scopeId: null, actor };
  }

  if (scope === "team") {
    if (!trimmedScopeId) {
      throw new Error("scopeId is required for team-scoped knowledge");
    }
    const validTeamSlug = TeamSlugSchema.parse(trimmedScopeId);
    if (actor.rosterEnforced && !actor.actorTeams.includes(validTeamSlug)) {
      throw new Error(
        `Permission denied: member '@${actor.actorId}' is not a member of team '${validTeamSlug}'`,
      );
    }
    return { scope, scopeId: validTeamSlug, actor };
  }

  if (scope === "member") {
    if (!trimmedScopeId) {
      throw new Error("scopeId is required for member-scoped knowledge");
    }
    const validMemberId = TeamMemberIdSchema.parse(trimmedScopeId);
    if (!actor.actorId || validMemberId !== actor.actorId) {
      throw new Error(`Permission denied: cannot access member knowledge for '@${validMemberId}'`);
    }
    return { scope, scopeId: validMemberId, actor };
  }

  const trimmedBotId = typeof params.botId === "string" ? params.botId.trim() : "";
  if (trimmedBotId && trimmedScopeId && trimmedBotId !== trimmedScopeId) {
    throw new Error(
      `Conflicting botId '${trimmedBotId}' and scopeId '${trimmedScopeId}' for bot-scoped knowledge`,
    );
  }
  const candidateBotId = trimmedBotId || trimmedScopeId;
  if (!candidateBotId) {
    throw new Error("botId is required for bot-scoped knowledge");
  }
  const validBotId = BotIdSchema.parse(candidateBotId);
  return { scope: "bot", scopeId: validBotId, actor };
}

export function validateBotKnowledgePolicyForWrite(params: {
  scope: "personal" | "team";
  teamSlug: string | null | undefined;
  ownerMemberId: string;
  knowledgePolicy: Pick<BotKnowledgePolicy, "teamSlugs">;
  roster: readonly TeamMemberProfile[];
}): string[] {
  const rawSlugs = Array.isArray(params.knowledgePolicy.teamSlugs)
    ? params.knowledgePolicy.teamSlugs
    : [];
  if (rawSlugs.length > BOT_KNOWLEDGE_MAX_TEAM_SLUGS) {
    throw new Error(`knowledgePolicy.teamSlugs exceeds maximum of ${BOT_KNOWLEDGE_MAX_TEAM_SLUGS}`);
  }
  for (const raw of rawSlugs) {
    if (typeof raw !== "string" || !TeamSlugSchema.safeParse(raw.trim().toLowerCase()).success) {
      throw new Error(`Invalid teamSlug in knowledgePolicy.teamSlugs: '${String(raw)}'`);
    }
  }
  const normalizedSlugs = normalizeBotKnowledgeTeamSlugs(rawSlugs);

  if (params.scope === "team") {
    const botTeam = typeof params.teamSlug === "string" ? params.teamSlug.trim().toLowerCase() : "";
    if (!botTeam) {
      if (normalizedSlugs.length > 0) {
        throw new Error(
          "Permission denied: host-wide team bot (teamSlug=null) cannot bind knowledgePolicy.teamSlugs",
        );
      }
      return [];
    }
    for (const slug of normalizedSlugs) {
      if (slug !== botTeam) {
        throw new Error(
          `Permission denied: team bot '${botTeam}' cannot bind knowledgePolicy.teamSlugs outside '${botTeam}'`,
        );
      }
    }
  }

  if (normalizedSlugs.length > 0 && params.roster.length > 0) {
    const ownerKey = normalizeKnowledgeMemberId(params.ownerMemberId);
    const owner = params.roster.find((m) => m.id.trim().toLowerCase() === ownerKey) ?? null;
    if (!owner || owner.enabled === false) {
      throw new Error(
        `Permission denied: owner '@${params.ownerMemberId}' is not an enabled roster member`,
      );
    }
    const ownerTeams = new Set(normalizeMemberTeamList(owner.teams));
    for (const slug of normalizedSlugs) {
      if (!ownerTeams.has(slug)) {
        throw new Error(
          `Permission denied: teamSlug '${slug}' is not in owner '@${params.ownerMemberId}' teams`,
        );
      }
    }
  }

  return normalizedSlugs;
}

export function resolveBotKnowledgeAccess(params: {
  bot: BotDefinition;
  roster: readonly TeamMemberProfile[];
  actorMemberId?: string | null;
}): BotKnowledgeScopeAccess {
  const { bot, roster } = params;
  const mode = bot.knowledgePolicy?.mode ?? "local";
  if (mode === "hub") {
    return {
      mode,
      allowHost: false,
      teamSlugs: [],
      memberId: null,
      botId: bot.id,
    };
  }

  const rosterEnforced = roster.length > 0;
  const hasActorArg =
    typeof params.actorMemberId === "string" && params.actorMemberId.trim().length > 0;
  const actorKey = normalizeKnowledgeMemberId(params.actorMemberId);
  const actorRecord = actorKey
    ? (roster.find((m) => m.id.trim().toLowerCase() === actorKey) ?? null)
    : null;
  const actorEnabled = !rosterEnforced || Boolean(actorRecord && actorRecord.enabled !== false);
  const actorTeams =
    actorRecord && actorRecord.enabled !== false
      ? new Set(normalizeMemberTeamList(actorRecord.teams))
      : new Set<string>();

  const allowHost = bot.knowledgePolicy?.includeHostShared !== false;

  // Member scope: strictly forbidden for team bots; personal bots expose only owner's member scope.
  let memberId: string | null = null;
  if (bot.scope === "personal" && bot.knowledgePolicy?.includeMemberKnowledge !== false) {
    const ownerKey = normalizeKnowledgeMemberId(bot.ownerMemberId);
    const ownerRecord = ownerKey
      ? (roster.find((m) => m.id.trim().toLowerCase() === ownerKey) ?? null)
      : null;
    const ownerEnabled = !rosterEnforced || Boolean(ownerRecord && ownerRecord.enabled !== false);
    const actorMatchesOwner = !hasActorArg || actorKey === ownerKey;
    if (ownerKey && ownerEnabled && actorMatchesOwner) {
      memberId = ownerKey;
    }
  }

  // Team scope: hard-blocked for host-wide team bots (teamSlug === null).
  let teamSlugs: string[] = [];
  if (bot.knowledgePolicy?.includeTeamKnowledge !== false) {
    if (bot.scope === "team") {
      const botTeam = typeof bot.teamSlug === "string" ? bot.teamSlug.trim().toLowerCase() : "";
      if (botTeam) {
        const configured = normalizeBotKnowledgeTeamSlugs(bot.knowledgePolicy?.teamSlugs ?? []);
        const candidates =
          configured.length > 0 ? configured.filter((slug) => slug === botTeam) : [botTeam];
        if (hasActorArg && rosterEnforced) {
          teamSlugs = actorEnabled ? candidates.filter((slug) => actorTeams.has(slug)) : [];
        } else {
          teamSlugs = candidates;
        }
      }
    } else {
      const configured = normalizeBotKnowledgeTeamSlugs(bot.knowledgePolicy?.teamSlugs ?? []);
      if (configured.length > 0) {
        if (rosterEnforced) {
          const ownerKey = normalizeKnowledgeMemberId(bot.ownerMemberId);
          const ownerRecord = ownerKey
            ? (roster.find((m) => m.id.trim().toLowerCase() === ownerKey) ?? null)
            : null;
          if (ownerRecord && ownerRecord.enabled !== false) {
            const ownerTeams = new Set(normalizeMemberTeamList(ownerRecord.teams));
            let intersected = configured.filter((slug) => ownerTeams.has(slug));
            if (hasActorArg) {
              intersected = actorEnabled ? intersected.filter((slug) => actorTeams.has(slug)) : [];
            }
            teamSlugs = intersected;
          }
        } else {
          teamSlugs = configured;
        }
      }
    }
  }

  teamSlugs.sort((a, b) => a.localeCompare(b));

  return {
    mode,
    allowHost,
    teamSlugs,
    memberId,
    botId: bot.id,
  };
}

export function listAccessibleKnowledgeForBot(params: {
  bot: BotDefinition;
  botStore: BotStore;
  roster: readonly TeamMemberProfile[];
  hostAdminMemberIds?: readonly string[] | null;
  actorMemberId?: string | null;
  includeWriteMetadata?: boolean;
}): {
  access: BotKnowledgeScopeAccess;
  docs: BotKnowledgeDocSummary[];
  writableKnowledgeTargets: BotKnowledgeTarget[];
} {
  const { bot, botStore, roster } = params;
  const includeWriteMetadata = params.includeWriteMetadata === true;

  let resolvedActor: ResolvedKnowledgeActor | null = null;
  if (includeWriteMetadata) {
    resolvedActor = resolveKnowledgeActor({
      roster,
      hostAdminMemberIds: params.hostAdminMemberIds,
      actorMemberId: params.actorMemberId,
      requireEnabledWhenRosterNonEmpty: true,
      requireNonEmptyActor: false,
    });
  }

  const access = resolveBotKnowledgeAccess({
    bot,
    roster,
    actorMemberId: includeWriteMetadata ? (resolvedActor?.actorId ?? null) : params.actorMemberId,
  });

  if (access.mode === "hub") {
    return { access, docs: [], writableKnowledgeTargets: [] };
  }

  const canWriteHost = Boolean(resolvedActor?.isHostAdmin);
  const canWriteTeam = (slug: string): boolean =>
    Boolean(
      resolvedActor?.actorId &&
      (!resolvedActor.rosterEnforced || resolvedActor.actorTeams.includes(slug)),
    );
  const canWriteMember = (memberId: string): boolean =>
    Boolean(resolvedActor?.actorId && resolvedActor.actorId === memberId);
  const canWriteBot = includeWriteMetadata
    ? canMemberEditBot(bot, resolvedActor?.actorId ?? null)
    : false;

  const docs: BotKnowledgeDocSummary[] = [];
  const writableKnowledgeTargets: BotKnowledgeTarget[] = [];

  if (access.allowHost) {
    const hostDocs = botStore.listHostKnowledge();
    for (const doc of hostDocs) {
      docs.push(includeWriteMetadata ? { ...doc, canEdit: canWriteHost } : doc);
    }
    if (includeWriteMetadata && canWriteHost) {
      writableKnowledgeTargets.push({ scope: "host", scopeId: null });
    }
  }

  for (const slug of access.teamSlugs) {
    const teamDocs = botStore.listTeamKnowledge(slug);
    const editable = canWriteTeam(slug);
    for (const doc of teamDocs) {
      docs.push(includeWriteMetadata ? { ...doc, canEdit: editable } : doc);
    }
    if (includeWriteMetadata && editable) {
      writableKnowledgeTargets.push({ scope: "team", scopeId: slug });
    }
  }

  if (access.memberId) {
    const memberDocs = botStore.listMemberKnowledge(access.memberId);
    const editable = canWriteMember(access.memberId);
    for (const doc of memberDocs) {
      docs.push(includeWriteMetadata ? { ...doc, canEdit: editable } : doc);
    }
    if (includeWriteMetadata && editable) {
      writableKnowledgeTargets.push({ scope: "member", scopeId: access.memberId });
    }
  }

  const botDocs = botStore.listBotKnowledge(bot.id);
  for (const doc of botDocs) {
    docs.push(includeWriteMetadata ? { ...doc, canEdit: canWriteBot } : doc);
  }
  if (includeWriteMetadata && canWriteBot) {
    writableKnowledgeTargets.push({ scope: "bot", scopeId: bot.id });
  }

  return { access, docs, writableKnowledgeTargets };
}

export function listKnowledgeForScopeRpc(params: {
  scopeInput: BotKnowledgeScopeInput;
  scopeId?: string | null;
  botId?: string | null;
  actorMemberId?: string | null;
  botStore: BotStore;
  roster: readonly TeamMemberProfile[];
  hostAdminMemberIds?: readonly string[] | null;
}): {
  scope: BotKnowledgeScope;
  scopeId: string | null;
  docs: BotKnowledgeDocSummary[];
} {
  const checked = assertKnowledgeRpcScopeAccess({
    operation: "read",
    scopeInput: params.scopeInput,
    scopeId: params.scopeId,
    botId: params.botId,
    actorMemberId: params.actorMemberId,
    roster: params.roster,
    hostAdminMemberIds: params.hostAdminMemberIds,
  });

  if (checked.scope === "host") {
    const docs = params.botStore
      .listHostKnowledge()
      .map((doc) => ({ ...doc, canEdit: checked.actor.isHostAdmin }));
    return { scope: "host", scopeId: null, docs };
  }

  if (checked.scope === "team") {
    const slug = checked.scopeId!;
    const canEdit = Boolean(
      checked.actor.actorId &&
      (!checked.actor.rosterEnforced || checked.actor.actorTeams.includes(slug)),
    );
    const docs = params.botStore.listTeamKnowledge(slug).map((doc) => ({ ...doc, canEdit }));
    return { scope: "team", scopeId: slug, docs };
  }

  if (checked.scope === "member") {
    const memberId = checked.scopeId!;
    const canEdit = Boolean(checked.actor.actorId && checked.actor.actorId === memberId);
    const docs = params.botStore.listMemberKnowledge(memberId).map((doc) => ({ ...doc, canEdit }));
    return { scope: "member", scopeId: memberId, docs };
  }

  const bot = params.botStore.getBot(checked.scopeId!);
  if (!bot) {
    throw new Error(`Bot '${checked.scopeId}' not found`);
  }
  if (!canMemberViewBot(bot, checked.actor.actorId, checked.actor.actorTeams)) {
    throw new Error(`Permission denied: member cannot access bot '${bot.id}'`);
  }
  const canEdit = canMemberEditBot(bot, checked.actor.actorId);
  const docs = params.botStore.listBotKnowledge(bot.id).map((doc) => ({ ...doc, canEdit }));
  return { scope: "bot", scopeId: bot.id, docs };
}

export function formatKnowledgeScopeBadge(
  doc: Pick<BotKnowledgeDocSummary, "scope" | "scopeId">,
): string {
  switch (doc.scope) {
    case "host":
      return "host";
    case "team":
      return doc.scopeId ? `team:${doc.scopeId}` : "team";
    case "member":
      return doc.scopeId ? `member:@${doc.scopeId}` : "member";
    case "bot":
      return "bot";
    default: {
      const _exhaustive: never = doc.scope;
      return _exhaustive;
    }
  }
}

export function formatKnowledgeDocLine(doc: BotKnowledgeDocSummary): string {
  let hint = "";
  if (doc.whenToUse) {
    hint = ` — when: ${doc.whenToUse}`;
  } else if (doc.title) {
    hint = ` — ${doc.title}`;
  }
  return `- [${formatKnowledgeScopeBadge(doc)}] ${doc.relPath}${hint}`;
}

function sliceUtf8ByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let byteCount = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (byteCount + chBytes > maxBytes) {
      break;
    }
    byteCount += chBytes;
    endIndex += ch.length;
  }
  return text.slice(0, endIndex);
}

function truncateUtf8Strict(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const suffix = "\n...(truncated)";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    return sliceUtf8ByCodePoints(text, maxBytes);
  }
  const sliced = sliceUtf8ByCodePoints(text, maxBytes - suffixBytes);
  return `${sliced}${suffix}`;
}

interface KnowledgeDocLineItem {
  doc: BotKnowledgeDocSummary;
  line: string;
  lineBytes: number;
}

export function formatKnowledgeIndexBlock(params: {
  bot: Pick<BotDefinition, "knowledgePolicy">;
  knowledgeDocs?: readonly BotKnowledgeDocSummary[];
  externalKnowledgeMcpNames?: readonly string[];
  maxBytes?: number;
}): string | null {
  const maxBytes = Math.max(0, Math.floor(params.maxBytes ?? KNOWLEDGE_INDEX_MAX_BYTES));
  const knowledgeMode = params.bot.knowledgePolicy?.mode ?? "local";
  const headerLines: string[] = [];
  if (params.externalKnowledgeMcpNames && params.externalKnowledgeMcpNames.length > 0) {
    headerLines.push(
      `External Knowledge MCP(s): ${params.externalKnowledgeMcpNames.join(", ")} (query directly for authoritative repo/wiki context).`,
    );
  }

  const docs = knowledgeMode !== "hub" ? (params.knowledgeDocs ?? []) : [];
  if (docs.length === 0) {
    if (headerLines.length === 0) {
      return null;
    }
    return truncateUtf8Strict(headerLines.join("\n"), maxBytes);
  }

  headerLines.push(
    "Local read-only knowledge docs (call bot_knowledge_read when a doc matches; priority: bot > member > team > host):",
  );
  const headerText = headerLines.join("\n");
  const headerBytes = Buffer.byteLength(headerText, "utf8");
  if (headerBytes >= maxBytes) {
    return truncateUtf8Strict(headerText, maxBytes);
  }

  const buckets: Record<BotKnowledgeScope, KnowledgeDocLineItem[]> = {
    host: [],
    team: [],
    member: [],
    bot: [],
  };

  for (const doc of docs) {
    const scope = normalizeBotKnowledgeScope(doc.scope);
    const normalizedDoc: BotKnowledgeDocSummary = scope === doc.scope ? doc : { ...doc, scope };
    const line = formatKnowledgeDocLine(normalizedDoc);
    buckets[scope].push({
      doc: normalizedDoc,
      line,
      lineBytes: Buffer.byteLength(line, "utf8") + 1,
    });
  }

  buckets.host.sort((a, b) => a.doc.relPath.localeCompare(b.doc.relPath));
  buckets.member.sort((a, b) => {
    const idCmp = (a.doc.scopeId ?? "").localeCompare(b.doc.scopeId ?? "");
    return idCmp !== 0 ? idCmp : a.doc.relPath.localeCompare(b.doc.relPath);
  });
  buckets.bot.sort((a, b) => a.doc.relPath.localeCompare(b.doc.relPath));
  buckets.team.sort((a, b) => {
    const slugCmp = (a.doc.scopeId ?? "").localeCompare(b.doc.scopeId ?? "");
    return slugCmp !== 0 ? slugCmp : a.doc.relPath.localeCompare(b.doc.relPath);
  });

  // Group team docs by ascending teamSlug for round-robin fair allocation across teams.
  const teamGroups: Array<{ slug: string; items: KnowledgeDocLineItem[]; cursor: number }> = [];
  const teamGroupBySlug = new Map<
    string,
    { slug: string; items: KnowledgeDocLineItem[]; cursor: number }
  >();
  for (const item of buckets.team) {
    const slug = item.doc.scopeId ?? "";
    let group = teamGroupBySlug.get(slug);
    if (!group) {
      group = { slug, items: [], cursor: 0 };
      teamGroupBySlug.set(slug, group);
      teamGroups.push(group);
    }
    group.items.push(item);
  }
  teamGroups.sort((a, b) => a.slug.localeCompare(b.slug));

  const selected: Record<BotKnowledgeScope, KnowledgeDocLineItem[]> = {
    host: [],
    team: [],
    member: [],
    bot: [],
  };
  const cursors: Record<BotKnowledgeScope, number> = {
    host: 0,
    team: 0,
    member: 0,
    bot: 0,
  };
  const headingAdded: Record<BotKnowledgeScope, boolean> = {
    host: false,
    team: false,
    member: false,
    bot: false,
  };
  const headingCost = (scope: BotKnowledgeScope): number =>
    headingAdded[scope] ? 0 : Buffer.byteLength(KNOWLEDGE_GROUP_HEADINGS[scope], "utf8") + 2;

  const tryTakeFromScope = (scope: BotKnowledgeScope, budgetLeft: number): number => {
    if (budgetLeft <= 0) {
      return 0;
    }
    let spent = 0;
    if (scope === "team") {
      if (teamGroups.length === 0) {
        return 0;
      }
      let roundRobinIdx = cursors.team;
      let madeProgress = true;
      while (madeProgress) {
        madeProgress = false;
        for (let step = 0; step < teamGroups.length; step += 1) {
          const groupIdx = (roundRobinIdx + step) % teamGroups.length;
          const group = teamGroups[groupIdx]!;
          if (group.cursor >= group.items.length) {
            continue;
          }
          const item = group.items[group.cursor]!;
          const needed = headingCost("team") + item.lineBytes;
          if (spent + needed <= budgetLeft) {
            headingAdded.team = true;
            selected.team.push(item);
            group.cursor += 1;
            spent += needed;
            roundRobinIdx = (groupIdx + 1) % teamGroups.length;
            madeProgress = true;
            break;
          }
        }
      }
      cursors.team = roundRobinIdx;
      return spent;
    }

    const items = buckets[scope];
    while (cursors[scope] < items.length) {
      const item = items[cursors[scope]!]!;
      const needed = headingCost(scope) + item.lineBytes;
      if (spent + needed > budgetLeft) {
        break;
      }
      headingAdded[scope] = true;
      selected[scope].push(item);
      cursors[scope] += 1;
      spent += needed;
    }
    return spent;
  };

  // Reserve a small slack for a truncation line only if needed; total doc budget never exceeds maxBytes - headerBytes.
  const totalDocBudget = Math.max(0, maxBytes - headerBytes - 1);
  const floorSum =
    KNOWLEDGE_INDEX_LAYER_FLOOR_BYTES.bot +
    KNOWLEDGE_INDEX_LAYER_FLOOR_BYTES.member +
    KNOWLEDGE_INDEX_LAYER_FLOOR_BYTES.team +
    KNOWLEDGE_INDEX_LAYER_FLOOR_BYTES.host;
  const scale = totalDocBudget < floorSum && floorSum > 0 ? totalDocBudget / floorSum : 1;

  let remainingTotal = totalDocBudget;
  let rolloverPool = Math.max(0, totalDocBudget - Math.floor(floorSum * scale));

  // Pass 1: guaranteed bottom-up floors (bot -> member -> team -> host).
  for (const scope of KNOWLEDGE_ALLOC_PRIORITY) {
    const floor = Math.min(
      remainingTotal,
      Math.floor(KNOWLEDGE_INDEX_LAYER_FLOOR_BYTES[scope] * scale),
    );
    const spent = tryTakeFromScope(scope, floor);
    remainingTotal -= spent;
    rolloverPool += Math.max(0, floor - spent);
  }

  // Pass 2: roll unused bytes forward in priority order (bot -> member -> team -> host).
  let availableRollover = Math.min(remainingTotal, rolloverPool);
  for (const scope of KNOWLEDGE_ALLOC_PRIORITY) {
    if (availableRollover <= 0) {
      break;
    }
    const spent = tryTakeFromScope(scope, availableRollover);
    availableRollover -= spent;
    remainingTotal -= spent;
  }

  // Sort selected team docs back into ascending (teamSlug, relPath) order for display.
  selected.team.sort((a, b) => {
    const slugCmp = (a.doc.scopeId ?? "").localeCompare(b.doc.scopeId ?? "");
    return slugCmp !== 0 ? slugCmp : a.doc.relPath.localeCompare(b.doc.relPath);
  });

  const sections: string[] = [headerText];
  for (const scope of KNOWLEDGE_DISPLAY_ORDER) {
    const items = selected[scope];
    if (items.length === 0) {
      continue;
    }
    sections.push([KNOWLEDGE_GROUP_HEADINGS[scope], ...items.map((i) => i.line)].join("\n"));
  }

  const totalSelected =
    selected.host.length + selected.team.length + selected.member.length + selected.bot.length;
  const omittedCount = docs.length - totalSelected;
  let output = sections.join("\n\n");
  if (omittedCount > 0) {
    const omittedLine = `... (${omittedCount} more docs omitted; use bot_knowledge_list)`;
    const candidate = `${output}\n${omittedLine}`;
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      output = candidate;
    }
  }

  return Buffer.byteLength(output, "utf8") <= maxBytes
    ? output
    : truncateUtf8Strict(output, maxBytes);
}

export function buildMemberKnowledgeEvolutionTargetPath(memberId: string, relPath: string): string {
  const validMemberId = TeamMemberIdSchema.parse(normalizeKnowledgeMemberId(memberId));
  const normalizedRel = normalizeKnowledgeRelPath(relPath);
  const subRel = normalizedRel.slice("knowledge/".length);
  const targetPath = `knowledge/members/${validMemberId}/${subRel}`;
  if (targetPath.length > 200) {
    throw new Error("Member knowledge evolution targetPath exceeds 200 characters");
  }
  return targetPath;
}

export function parseKnowledgeEvolutionTargetPath(
  rawTargetPath: string | null | undefined,
): KnowledgeEvolutionPathTarget {
  const raw = rawTargetPath?.trim() || "knowledge/evolved-note.md";
  const mapped = raw.replace(/\\/g, "/");
  const lowerMapped = mapped.toLowerCase();
  if (lowerMapped.startsWith("knowledge/members/")) {
    const rest = mapped.slice("knowledge/members/".length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx <= 0 || slashIdx === rest.length - 1) {
      throw new Error(`Invalid member knowledge proposal targetPath: ${raw}`);
    }
    const memberId = TeamMemberIdSchema.parse(rest.slice(0, slashIdx).toLowerCase());
    const subRel = rest.slice(slashIdx + 1);
    if (!subRel || subRel.startsWith("/")) {
      throw new Error(`Invalid member knowledge proposal targetPath: ${raw}`);
    }
    const relPath = normalizeKnowledgeRelPath(`knowledge/${subRel}`);
    return { scope: "member", memberId, relPath };
  }
  if (
    lowerMapped === "knowledge/host" ||
    lowerMapped.startsWith("knowledge/host/") ||
    lowerMapped === "knowledge/shared" ||
    lowerMapped.startsWith("knowledge/shared/") ||
    lowerMapped === "knowledge/teams" ||
    lowerMapped.startsWith("knowledge/teams/") ||
    lowerMapped === "knowledge/members" ||
    lowerMapped === "host" ||
    lowerMapped.startsWith("host/") ||
    lowerMapped === "shared" ||
    lowerMapped.startsWith("shared/") ||
    lowerMapped === "teams" ||
    lowerMapped.startsWith("teams/") ||
    lowerMapped === "members" ||
    lowerMapped.startsWith("members/")
  ) {
    throw new Error(`Forbidden knowledge evolution targetPath: ${raw}`);
  }
  const normalizedBotRel = normalizeKnowledgeRelPath(mapped);
  const lowerNormalized = normalizedBotRel.toLowerCase();
  if (
    lowerNormalized.startsWith("knowledge/host/") ||
    lowerNormalized.startsWith("knowledge/shared/") ||
    lowerNormalized.startsWith("knowledge/teams/") ||
    lowerNormalized.startsWith("knowledge/members/")
  ) {
    throw new Error(`Forbidden knowledge evolution targetPath: ${raw}`);
  }
  return {
    scope: "bot",
    relPath: normalizedBotRel,
  };
}
