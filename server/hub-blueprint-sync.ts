import { normalizeHubBaseUrl, type BotHubBinding } from "../shared/bots.js";
import {
  hasUnresolvedConflictMarkers,
  threeWayMergeMarkdown,
  type ThreeWayMergeResult,
} from "../shared/hub-three-way-merge.js";
import { assertSoulMaxBytes, type BotStore, type HubBaselineSnapshot } from "./bot-store.js";
import {
  doesHubMatchBinding,
  fetchTeamBotBlueprintDetail,
  type FetchBlueprintDetailResult,
  type FetchTeamBotBlueprintDetailOptions,
  type HubBlueprintCapabilityIntent,
  type HubBlueprintKnowledgeLoadout,
  type HubBlueprintMemoryPolicy,
  type HubBlueprintSkillDetail,
  type SyncBaselineStandaloneReason,
} from "./hub-baseline-client.js";
import {
  loadHubCredentials,
  type HubCredentials,
  type HubCredentialsLoadResult,
} from "./hub-credentials.js";
import type { UsageLedger } from "./usage-ledger.js";

export type HubBlueprintMergeStrategy = "merge" | "keep_local" | "use_remote";

export interface BlueprintSkillAdvisoryDiff {
  added: HubBlueprintSkillDetail[];
  removed: HubBlueprintSkillDetail[];
  changed: Array<{ before: HubBlueprintSkillDetail; after: HubBlueprintSkillDetail }>;
  remote: HubBlueprintSkillDetail[];
}

export interface BlueprintKnowledgeLoadoutAdvisory {
  changed: boolean;
  base: HubBlueprintKnowledgeLoadout | null;
  remote: HubBlueprintKnowledgeLoadout;
}

export interface BlueprintStyleAdvisory {
  changed: boolean;
  baseStyleSha256: string | null;
  remoteStyleSha256: string | null;
  name: string | null;
  slug: string | null;
}

export type HubBlueprintErrorResult =
  | { status: "standalone"; reason: SyncBaselineStandaloneReason }
  | {
      status: "error";
      reason:
        | "bot_not_found"
        | "member_id_required"
        | "invalid_blueprint_id"
        | "expected_detail_digest_required"
        | "binding_changed";
    }
  | { status: "hub_unreachable"; reason: "network" | "timeout" }
  | { status: "invalid_response" }
  | { status: "unauthorized"; httpStatus: 401 }
  | { status: "env_owner_required"; httpStatus: 403; code: "ENV_OWNER_REQUIRED" }
  | { status: "forbidden"; httpStatus: 403; code?: string }
  | { status: "blueprint_not_found"; httpStatus: 404; code: "NOT_FOUND" }
  | { status: "hub_not_deployed"; httpStatus: 404 }
  | { status: "http_error"; httpStatus: number; code?: string };

export interface BlueprintPreviewSuccessResult {
  status: "ok";
  notModified: boolean;
  httpStatus: 200 | 304;
  blueprintId: string;
  resolvedBlueprintId: number;
  blueprintSlug: string;
  blueprintName: string;
  expectedDetailDigest: string;
  blueprintContentSha256: string;
  styleContentSha256: string | null;
  hasBaseSnapshot: boolean;
  localChangedFromBase: boolean;
  hasConflicts: boolean;
  soul: ThreeWayMergeResult;
  agents: ThreeWayMergeResult;
  skills: BlueprintSkillAdvisoryDiff;
  knowledgeLoadout: BlueprintKnowledgeLoadoutAdvisory;
  style: BlueprintStyleAdvisory;
  memoryPolicy: HubBlueprintMemoryPolicy | null;
  capabilityIntent: HubBlueprintCapabilityIntent | null;
}

export type PreviewBlueprintForBotResult = HubBlueprintErrorResult | BlueprintPreviewSuccessResult;

export interface ApplyBlueprintSuccessResult {
  status: "ok";
  applied: boolean;
  notModified: boolean;
  httpStatus: 200 | 304;
  blueprintId: string;
  resolvedBlueprintId: number;
  blueprintSlug: string;
  blueprintName: string;
  blueprintContentSha256: string;
  detailContentSha256: string;
  styleContentSha256: string | null;
  syncedAt: string;
  soulUpdated: boolean;
  agentsUpdated: boolean;
  soulStrategy: HubBlueprintMergeStrategy | "resolved";
  agentsStrategy: HubBlueprintMergeStrategy | "resolved";
}

export type ApplyBlueprintForBotResult =
  | HubBlueprintErrorResult
  | {
      status: "stale_preview";
      expectedDetailDigest: string;
      actualDetailDigest: string;
    }
  | {
      status: "conflict";
      expectedDetailDigest: string;
      reason: "merge_conflict" | "unresolved_conflict_markers";
      soul: ThreeWayMergeResult;
      agents: ThreeWayMergeResult;
    }
  | ApplyBlueprintSuccessResult;

export interface PreviewBlueprintForBotOptions {
  botId: string;
  botStore: BotStore;
  memberId?: string | null;
  forceRefresh?: boolean;
  loadCredentials?: () => HubCredentialsLoadResult;
  fetchDetail?: (opts: FetchTeamBotBlueprintDetailOptions) => Promise<FetchBlueprintDetailResult>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ApplyBlueprintForBotOptions {
  botId: string;
  botStore: BotStore;
  usageLedger?: UsageLedger;
  memberId?: string | null;
  actorMemberId?: string | null;
  expectedDetailDigest: string;
  soulStrategy?: HubBlueprintMergeStrategy;
  agentsStrategy?: HubBlueprintMergeStrategy;
  resolvedSoulMarkdown?: string;
  resolvedAgentsMarkdown?: string;
  loadCredentials?: () => HubCredentialsLoadResult;
  fetchDetail?: (opts: FetchTeamBotBlueprintDetailOptions) => Promise<FetchBlueprintDetailResult>;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => Date;
}

interface NormalizedDetailPayload {
  resolvedBlueprintId: number;
  blueprintSlug: string;
  blueprintName: string;
  blueprintContentSha256: string;
  detailContentSha256: string;
  styleContentSha256: string | null;
  soul: string;
  agents: string;
  skills: HubBlueprintSkillDetail[];
  knowledgeLoadout: HubBlueprintKnowledgeLoadout;
  styleName: string | null;
  styleSlug: string | null;
  memoryPolicy: HubBlueprintMemoryPolicy | null;
  capabilityIntent: HubBlueprintCapabilityIntent | null;
}

function isSameBindingTarget(a: BotHubBinding, b: BotHubBinding): boolean {
  const normA = normalizeHubBaseUrl(a.hubUrl);
  const normB = normalizeHubBaseUrl(b.hubUrl);
  return (
    normA !== null &&
    normB !== null &&
    normA === normB &&
    a.envId === b.envId &&
    a.envSlug === b.envSlug &&
    a.blueprintId === b.blueprintId &&
    b.state === "attached"
  );
}

function doesSnapshotMatchActiveBinding(
  snapshot: HubBaselineSnapshot | null,
  hub: HubCredentials,
  binding: BotHubBinding,
): snapshot is HubBaselineSnapshot {
  if (!snapshot || !binding.lastSyncedDetailDigest) {
    return false;
  }
  const snapUrl = normalizeHubBaseUrl(snapshot.hubUrl);
  const hubUrl = normalizeHubBaseUrl(hub.hubUrl);
  const bindUrl = normalizeHubBaseUrl(binding.hubUrl);
  if (!snapUrl || !hubUrl || !bindUrl) {
    return false;
  }
  return (
    snapUrl === hubUrl &&
    snapUrl === bindUrl &&
    snapshot.envId === hub.envId &&
    snapshot.envId === binding.envId &&
    snapshot.envSlug === hub.envSlug &&
    snapshot.envSlug === binding.envSlug &&
    snapshot.blueprintId === binding.blueprintId &&
    snapshot.detailContentSha256 === binding.lastSyncedDetailDigest
  );
}

function mapDetailFetchError(
  result: Exclude<FetchBlueprintDetailResult, { kind: "ok" } | { kind: "not_modified" }>,
): HubBlueprintErrorResult {
  if (result.kind === "invalid_blueprint_id") {
    return { status: "error", reason: "invalid_blueprint_id" };
  }
  if (result.kind === "network" || result.kind === "timeout") {
    return { status: "hub_unreachable", reason: result.kind };
  }
  if (result.kind === "invalid_response") {
    return { status: "invalid_response" };
  }
  if (result.status === 401) {
    return { status: "unauthorized", httpStatus: 401 };
  }
  if (result.status === 403) {
    if (result.code === "ENV_OWNER_REQUIRED") {
      return {
        status: "env_owner_required",
        httpStatus: 403,
        code: "ENV_OWNER_REQUIRED",
      };
    }
    return result.code
      ? { status: "forbidden", httpStatus: 403, code: result.code }
      : { status: "forbidden", httpStatus: 403 };
  }
  if (result.status === 404) {
    if (result.code === "NOT_FOUND") {
      return { status: "blueprint_not_found", httpStatus: 404, code: "NOT_FOUND" };
    }
    return { status: "hub_not_deployed", httpStatus: 404 };
  }
  return result.code
    ? { status: "http_error", httpStatus: result.status, code: result.code }
    : { status: "http_error", httpStatus: result.status };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function computeSkillsAdvisory(
  baseSkills: readonly HubBlueprintSkillDetail[] | null,
  remoteSkills: readonly HubBlueprintSkillDetail[],
): BlueprintSkillAdvisoryDiff {
  if (!baseSkills) {
    return {
      added: [...remoteSkills],
      removed: [],
      changed: [],
      remote: [...remoteSkills],
    };
  }
  const baseMap = new Map<string, HubBlueprintSkillDetail>();
  for (const s of baseSkills) {
    baseMap.set(s.skill_name, s);
  }
  const remoteMap = new Map<string, HubBlueprintSkillDetail>();
  for (const s of remoteSkills) {
    remoteMap.set(s.skill_name, s);
  }
  const added: HubBlueprintSkillDetail[] = [];
  const removed: HubBlueprintSkillDetail[] = [];
  const changed: Array<{ before: HubBlueprintSkillDetail; after: HubBlueprintSkillDetail }> = [];
  for (const remoteSkill of remoteSkills) {
    const before = baseMap.get(remoteSkill.skill_name);
    if (!before) {
      added.push(remoteSkill);
      continue;
    }
    if (
      before.skill_id !== remoteSkill.skill_id ||
      before.version_policy !== remoteSkill.version_policy ||
      before.pinned_version !== remoteSkill.pinned_version ||
      before.resolved_version !== remoteSkill.resolved_version ||
      before.source !== remoteSkill.source
    ) {
      changed.push({ before, after: remoteSkill });
    }
  }
  for (const baseSkill of baseSkills) {
    if (!remoteMap.has(baseSkill.skill_name)) {
      removed.push(baseSkill);
    }
  }
  return { added, removed, changed, remote: [...remoteSkills] };
}

function computeKnowledgeLoadoutAdvisory(
  base: HubBlueprintKnowledgeLoadout | null,
  remote: HubBlueprintKnowledgeLoadout,
): BlueprintKnowledgeLoadoutAdvisory {
  if (!base) {
    return {
      changed:
        remote.code_graph_ids.length > 0 ||
        remote.wiki_ids.length > 0 ||
        remote.auto_mount_mcp ||
        remote.inject_index_summary,
      base: null,
      remote,
    };
  }
  const changed =
    !stringArraysEqual(base.code_graph_ids, remote.code_graph_ids) ||
    !stringArraysEqual(base.wiki_ids, remote.wiki_ids) ||
    base.auto_mount_mcp !== remote.auto_mount_mcp ||
    base.inject_index_summary !== remote.inject_index_summary;
  return { changed, base, remote };
}

function snapshotToDetailPayload(snapshot: HubBaselineSnapshot): NormalizedDetailPayload {
  return {
    resolvedBlueprintId: snapshot.resolvedBlueprintId,
    blueprintSlug: snapshot.blueprintSlug,
    blueprintName: snapshot.blueprintName,
    blueprintContentSha256: snapshot.blueprintContentSha256,
    detailContentSha256: snapshot.detailContentSha256,
    styleContentSha256: snapshot.styleContentSha256,
    soul: snapshot.soul,
    agents: snapshot.agents,
    skills: snapshot.skills,
    knowledgeLoadout: snapshot.knowledgeLoadout,
    styleName: null,
    styleSlug: null,
    memoryPolicy: null,
    capabilityIntent: null,
  };
}

function normalizeFetchedDetail(
  result: Extract<FetchBlueprintDetailResult, { kind: "ok" } | { kind: "not_modified" }>,
  matchedSnapshot: HubBaselineSnapshot | null,
): { notModified: boolean; httpStatus: 200 | 304; detail: NormalizedDetailPayload } | null {
  if (result.kind === "not_modified") {
    if (!matchedSnapshot) {
      return null;
    }
    return {
      notModified: true,
      httpStatus: 304,
      detail: snapshotToDetailPayload(matchedSnapshot),
    };
  }
  const body = result.body;
  return {
    notModified: false,
    httpStatus: 200,
    detail: {
      resolvedBlueprintId: body.id,
      blueprintSlug: body.slug,
      blueprintName: body.name,
      blueprintContentSha256: body.blueprint_content_sha256,
      detailContentSha256: body.content_sha256,
      styleContentSha256: body.style_content_sha256 ?? null,
      soul: body.soul,
      agents: body.agents,
      skills: body.skills,
      knowledgeLoadout: body.knowledge_loadout,
      styleName: body.style?.name ?? null,
      styleSlug: body.style?.slug ?? null,
      memoryPolicy: body.memory_policy,
      capabilityIntent: body.capability_intent,
    },
  };
}

function validatePreNetwork(params: {
  botId: string;
  botStore: BotStore;
  memberId?: string | null;
  loadCredentials: () => HubCredentialsLoadResult;
}):
  | { ok: false; error: HubBlueprintErrorResult }
  | {
      ok: true;
      botName: string;
      resolvedBotId: string;
      hub: HubCredentials;
      binding: BotHubBinding;
      effectiveMemberId: string;
    } {
  const bot = params.botStore.getBot(params.botId);
  if (!bot) {
    return { ok: false, error: { status: "error", reason: "bot_not_found" } };
  }
  const credResult = params.loadCredentials();
  if (!credResult.ok) {
    return {
      ok: false,
      error: {
        status: "standalone",
        reason: credResult.reason === "file_missing" ? "no_credentials" : "invalid_credentials",
      },
    };
  }
  const binding = bot.hubBinding;
  if (!binding) {
    return { ok: false, error: { status: "standalone", reason: "no_binding" } };
  }
  if (binding.state === "detached") {
    return { ok: false, error: { status: "standalone", reason: "detached" } };
  }
  if (!doesHubMatchBinding(credResult.hub, binding)) {
    return { ok: false, error: { status: "standalone", reason: "binding_mismatch" } };
  }
  const effectiveMemberId = params.memberId?.trim() || bot.ownerMemberId.trim();
  if (!effectiveMemberId) {
    return { ok: false, error: { status: "error", reason: "member_id_required" } };
  }
  return {
    ok: true,
    botName: bot.name,
    resolvedBotId: bot.id,
    hub: credResult.hub,
    binding,
    effectiveMemberId,
  };
}

function resolveStrategyMarkdown(params: {
  strategy: HubBlueprintMergeStrategy;
  local: string;
  remote: string;
  merge: ThreeWayMergeResult;
  resolvedOverride?: string;
}):
  | { ok: true; content: string; usedStrategy: HubBlueprintMergeStrategy | "resolved" }
  | { ok: false; reason: "merge_conflict" | "unresolved_conflict_markers" } {
  if (params.resolvedOverride !== undefined) {
    const normalizedOverride = params.resolvedOverride.replace(/\r\n/g, "\n");
    if (hasUnresolvedConflictMarkers(normalizedOverride)) {
      return { ok: false, reason: "unresolved_conflict_markers" };
    }
    return { ok: true, content: normalizedOverride, usedStrategy: "resolved" };
  }
  if (params.strategy === "keep_local") {
    return { ok: true, content: params.local.replace(/\r\n/g, "\n"), usedStrategy: "keep_local" };
  }
  if (params.strategy === "use_remote") {
    return { ok: true, content: params.remote.replace(/\r\n/g, "\n"), usedStrategy: "use_remote" };
  }
  if (params.merge.hasConflicts) {
    return { ok: false, reason: "merge_conflict" };
  }
  return { ok: true, content: params.merge.merged, usedStrategy: "merge" };
}

export async function previewBlueprintForBot(
  options: PreviewBlueprintForBotOptions,
): Promise<PreviewBlueprintForBotResult> {
  const {
    botId,
    botStore,
    memberId,
    forceRefresh = false,
    loadCredentials = loadHubCredentials,
    fetchDetail = fetchTeamBotBlueprintDetail,
    signal,
    timeoutMs,
  } = options;

  const pre = validatePreNetwork({ botId, botStore, memberId, loadCredentials });
  if (!pre.ok) {
    return pre.error;
  }

  const rawSnapshot = botStore.readHubBaselineSnapshot(pre.resolvedBotId);
  const matchedSnapshot = doesSnapshotMatchActiveBinding(rawSnapshot, pre.hub, pre.binding)
    ? rawSnapshot
    : null;

  const fetchResult = await fetchDetail({
    hub: pre.hub,
    blueprintId: pre.binding.blueprintId,
    memberId: pre.effectiveMemberId,
    ifNoneMatch: !forceRefresh && matchedSnapshot ? matchedSnapshot.detailContentSha256 : undefined,
    signal,
    timeoutMs,
  });

  if (fetchResult.kind !== "ok" && fetchResult.kind !== "not_modified") {
    return mapDetailFetchError(fetchResult);
  }

  const normalized = normalizeFetchedDetail(fetchResult, matchedSnapshot);
  if (!normalized) {
    return { status: "invalid_response" };
  }

  const { detail, notModified, httpStatus } = normalized;
  const localSoul = botStore.readSoul(pre.resolvedBotId);
  const agentsFile = botStore.readAgents(pre.resolvedBotId);
  const localAgents = agentsFile.exists ? agentsFile.content : "";

  const baseSoul = matchedSnapshot ? matchedSnapshot.soul : null;
  const baseAgents = matchedSnapshot ? matchedSnapshot.agents : null;

  const soulMerge = threeWayMergeMarkdown({
    base: baseSoul,
    local: localSoul,
    remote: detail.soul,
  });
  const agentsMerge = threeWayMergeMarkdown({
    base: baseAgents,
    local: localAgents,
    remote: detail.agents,
  });

  const localChangedFromBase = matchedSnapshot
    ? localSoul.replace(/\r\n/g, "\n") !== matchedSnapshot.soul.replace(/\r\n/g, "\n") ||
      localAgents.replace(/\r\n/g, "\n") !== matchedSnapshot.agents.replace(/\r\n/g, "\n")
    : localSoul.trim().length > 0 || localAgents.trim().length > 0;

  return {
    status: "ok",
    notModified,
    httpStatus,
    blueprintId: pre.binding.blueprintId,
    resolvedBlueprintId: detail.resolvedBlueprintId,
    blueprintSlug: detail.blueprintSlug,
    blueprintName: detail.blueprintName,
    expectedDetailDigest: detail.detailContentSha256,
    blueprintContentSha256: detail.blueprintContentSha256,
    styleContentSha256: detail.styleContentSha256,
    hasBaseSnapshot: matchedSnapshot !== null,
    localChangedFromBase,
    hasConflicts: soulMerge.hasConflicts || agentsMerge.hasConflicts,
    soul: soulMerge,
    agents: agentsMerge,
    skills: computeSkillsAdvisory(matchedSnapshot?.skills ?? null, detail.skills),
    knowledgeLoadout: computeKnowledgeLoadoutAdvisory(
      matchedSnapshot?.knowledgeLoadout ?? null,
      detail.knowledgeLoadout,
    ),
    style: {
      changed: matchedSnapshot
        ? matchedSnapshot.styleContentSha256 !== detail.styleContentSha256
        : detail.styleContentSha256 !== null,
      baseStyleSha256: matchedSnapshot?.styleContentSha256 ?? null,
      remoteStyleSha256: detail.styleContentSha256,
      name: detail.styleName,
      slug: detail.styleSlug,
    },
    memoryPolicy: detail.memoryPolicy,
    capabilityIntent: detail.capabilityIntent,
  };
}

export async function applyBlueprintForBot(
  options: ApplyBlueprintForBotOptions,
): Promise<ApplyBlueprintForBotResult> {
  const {
    botId,
    botStore,
    usageLedger,
    memberId,
    actorMemberId,
    expectedDetailDigest,
    soulStrategy = "merge",
    agentsStrategy = "merge",
    resolvedSoulMarkdown,
    resolvedAgentsMarkdown,
    loadCredentials = loadHubCredentials,
    fetchDetail = fetchTeamBotBlueprintDetail,
    signal,
    timeoutMs,
    now = () => new Date(),
  } = options;

  const trimmedExpected = expectedDetailDigest.trim();
  if (!trimmedExpected) {
    return { status: "error", reason: "expected_detail_digest_required" };
  }

  const pre = validatePreNetwork({ botId, botStore, memberId, loadCredentials });
  if (!pre.ok) {
    return pre.error;
  }

  const rawSnapshot = botStore.readHubBaselineSnapshot(pre.resolvedBotId);
  const matchedSnapshot = doesSnapshotMatchActiveBinding(rawSnapshot, pre.hub, pre.binding)
    ? rawSnapshot
    : null;

  const fetchResult = await fetchDetail({
    hub: pre.hub,
    blueprintId: pre.binding.blueprintId,
    memberId: pre.effectiveMemberId,
    ifNoneMatch:
      matchedSnapshot && matchedSnapshot.detailContentSha256 === trimmedExpected
        ? matchedSnapshot.detailContentSha256
        : undefined,
    signal,
    timeoutMs,
  });

  if (fetchResult.kind !== "ok" && fetchResult.kind !== "not_modified") {
    return mapDetailFetchError(fetchResult);
  }

  const normalized = normalizeFetchedDetail(fetchResult, matchedSnapshot);
  if (!normalized) {
    return { status: "invalid_response" };
  }

  const { detail, notModified, httpStatus } = normalized;
  if (detail.detailContentSha256 !== trimmedExpected) {
    return {
      status: "stale_preview",
      expectedDetailDigest: trimmedExpected,
      actualDetailDigest: detail.detailContentSha256,
    };
  }

  const localSoul = botStore.readSoul(pre.resolvedBotId);
  const agentsFile = botStore.readAgents(pre.resolvedBotId);
  const localAgents = agentsFile.exists ? agentsFile.content : "";

  const soulMerge = threeWayMergeMarkdown({
    base: matchedSnapshot ? matchedSnapshot.soul : null,
    local: localSoul,
    remote: detail.soul,
  });
  const agentsMerge = threeWayMergeMarkdown({
    base: matchedSnapshot ? matchedSnapshot.agents : null,
    local: localAgents,
    remote: detail.agents,
  });

  const resolvedSoul = resolveStrategyMarkdown({
    strategy: soulStrategy,
    local: localSoul,
    remote: detail.soul,
    merge: soulMerge,
    resolvedOverride: resolvedSoulMarkdown,
  });
  const resolvedAgents = resolveStrategyMarkdown({
    strategy: agentsStrategy,
    local: localAgents,
    remote: detail.agents,
    merge: agentsMerge,
    resolvedOverride: resolvedAgentsMarkdown,
  });

  if (!resolvedSoul.ok || !resolvedAgents.ok) {
    const reason =
      (!resolvedSoul.ok && resolvedSoul.reason === "unresolved_conflict_markers") ||
      (!resolvedAgents.ok && resolvedAgents.reason === "unresolved_conflict_markers")
        ? "unresolved_conflict_markers"
        : "merge_conflict";
    return {
      status: "conflict",
      expectedDetailDigest: trimmedExpected,
      reason,
      soul: soulMerge,
      agents: agentsMerge,
    };
  }

  // Re-verify binding immediately before any disk writes to prevent races with concurrent detach/rebind.
  const latestBot = botStore.getBot(pre.resolvedBotId);
  if (!latestBot) {
    return { status: "error", reason: "bot_not_found" };
  }
  if (!latestBot.hubBinding || !isSameBindingTarget(pre.binding, latestBot.hubBinding)) {
    return { status: "error", reason: "binding_changed" };
  }

  const normLocalSoul = localSoul.replace(/\r\n/g, "\n");
  const normLocalAgents = localAgents.replace(/\r\n/g, "\n");
  const soulUpdated = resolvedSoul.content !== normLocalSoul;
  const agentsUpdated = resolvedAgents.content !== normLocalAgents;

  if (soulUpdated) {
    // Validate SOUL.md size before writing either file so AGENTS.md is never partially updated.
    assertSoulMaxBytes(resolvedSoul.content);
    botStore.writeSoul(pre.resolvedBotId, resolvedSoul.content);
  }
  if (agentsUpdated) {
    botStore.writeAgents(pre.resolvedBotId, resolvedAgents.content);
  }

  const syncedAt = now().toISOString();
  botStore.writeHubBaselineSnapshot(pre.resolvedBotId, {
    version: 1,
    hubUrl: pre.hub.hubUrl,
    envId: pre.hub.envId,
    envSlug: pre.hub.envSlug,
    blueprintId: pre.binding.blueprintId,
    resolvedBlueprintId: detail.resolvedBlueprintId,
    blueprintSlug: detail.blueprintSlug,
    blueprintName: detail.blueprintName,
    blueprintContentSha256: detail.blueprintContentSha256,
    detailContentSha256: detail.detailContentSha256,
    styleContentSha256: detail.styleContentSha256,
    syncedAt,
    soul: detail.soul,
    agents: detail.agents,
    skills: detail.skills,
    knowledgeLoadout: detail.knowledgeLoadout,
  });

  const patched = botStore.patchBot(pre.resolvedBotId, (current) => {
    if (!current.hubBinding || !isSameBindingTarget(pre.binding, current.hubBinding)) {
      return current;
    }
    return {
      ...current,
      hubBinding: {
        ...current.hubBinding,
        lastSyncedDigest: detail.blueprintContentSha256,
        lastSyncedDetailDigest: detail.detailContentSha256,
        lastSyncedAt: syncedAt,
        lastSeenDigest: detail.blueprintContentSha256,
        lastSeenAt: syncedAt,
      },
      updatedAt: syncedAt,
    };
  });

  if (!patched?.hubBinding || !isSameBindingTarget(pre.binding, patched.hubBinding)) {
    return { status: "error", reason: "binding_changed" };
  }

  try {
    usageLedger?.recordAuditEvent({
      timestamp: syncedAt,
      category: "policy_change",
      action: "bot.hub.blueprint_apply",
      riskLevel: "info",
      actorSource: actorMemberId ? "plugin_rpc" : "system",
      actorId: actorMemberId ?? `bot:${pre.resolvedBotId}`,
      actorName: pre.botName,
      summary: `Applied Hub blueprint '${detail.blueprintSlug}' to bot '${pre.resolvedBotId}'`,
      detail: JSON.stringify({
        hubUrl: pre.hub.hubUrl,
        envId: pre.hub.envId,
        envSlug: pre.hub.envSlug,
        blueprintId: pre.binding.blueprintId,
        resolvedBlueprintId: detail.resolvedBlueprintId,
        blueprintContentSha256: detail.blueprintContentSha256,
        detailContentSha256: detail.detailContentSha256,
        soulUpdated,
        agentsUpdated,
        soulStrategy: resolvedSoul.usedStrategy,
        agentsStrategy: resolvedAgents.usedStrategy,
        notModified,
      }),
    });
  } catch {
    // Ignore audit persistence failure
  }

  return {
    status: "ok",
    applied: true,
    notModified,
    httpStatus,
    blueprintId: pre.binding.blueprintId,
    resolvedBlueprintId: detail.resolvedBlueprintId,
    blueprintSlug: detail.blueprintSlug,
    blueprintName: detail.blueprintName,
    blueprintContentSha256: detail.blueprintContentSha256,
    detailContentSha256: detail.detailContentSha256,
    styleContentSha256: detail.styleContentSha256,
    syncedAt,
    soulUpdated,
    agentsUpdated,
    soulStrategy: resolvedSoul.usedStrategy,
    agentsStrategy: resolvedAgents.usedStrategy,
  };
}
