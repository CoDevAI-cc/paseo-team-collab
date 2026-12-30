import { z } from "zod";
import { normalizeHubBaseUrl, type BotHubBinding } from "../shared/bots.js";
import type { BotStore } from "./bot-store.js";
import {
  loadHubCredentials,
  type HubCredentials,
  type HubCredentialsLoadResult,
  type HubIdentitySummary,
} from "./hub-credentials.js";

const DEFAULT_BASELINE_TIMEOUT_MS = 10_000;
const MAX_ERROR_CODE_LENGTH = 64;

export const HubBaselineStyleSummarySchema = z.object({
  id: z.union([z.number(), z.string()]),
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  content_sha256: z.string(),
  updated_at: z.string().optional(),
});
export type HubBaselineStyleSummary = z.infer<typeof HubBaselineStyleSummarySchema>;

export const HubBaselineBlueprintSummarySchema = z.object({
  id: z.union([z.number(), z.string()]),
  slug: z.string(),
  name: z.string(),
  role_description: z.string().nullable().optional(),
  style_id: z.union([z.number(), z.string()]).nullable().optional(),
  content_sha256: z.string(),
  updated_at: z.string().optional(),
  skill_names: z.array(z.string()).default([]),
  knowledge_loadout: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type HubBaselineBlueprintSummary = z.infer<typeof HubBaselineBlueprintSummarySchema>;

export const HubBaselineResponseSchema = z.object({
  generated_at: z.string().optional(),
  styles: z.array(HubBaselineStyleSummarySchema).default([]),
  blueprints: z.array(HubBaselineBlueprintSummarySchema),
});
export type HubBaselineResponse = z.infer<typeof HubBaselineResponseSchema>;

export type FetchBaselineResult =
  | { kind: "ok"; status: number; body: HubBaselineResponse }
  | { kind: "http"; status: number; code?: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "invalid_response" };

export const HubBlueprintStyleDetailSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string(),
  name: z.string(),
  description: z.string().nullable().default(null),
  tone_rules: z.string().nullable().default(null),
  output_constraints: z.string().nullable().default(null),
  engineering_clauses: z.array(z.string()).default([]),
  custom_prompt: z.string().nullable().default(null),
  rendered_markdown: z.string().default(""),
  content_sha256: z.string(),
  updated_at: z.string(),
});
export type HubBlueprintStyleDetail = z.infer<typeof HubBlueprintStyleDetailSchema>;

export const HubBlueprintSkillDetailSchema = z.object({
  skill_id: z.string().nullable().default(null),
  skill_name: z.string(),
  version_policy: z.string(),
  pinned_version: z.string().nullable().default(null),
  resolved_version: z.string().nullable().default(null),
  source: z.string().nullable().default(null),
});
export type HubBlueprintSkillDetail = z.infer<typeof HubBlueprintSkillDetailSchema>;

export const HubBlueprintKnowledgeLoadoutSchema = z.object({
  code_graph_ids: z.array(z.string()).default([]),
  wiki_ids: z.array(z.string()).default([]),
  auto_mount_mcp: z.boolean().default(false),
  inject_index_summary: z.boolean().default(false),
});
export type HubBlueprintKnowledgeLoadout = z.infer<typeof HubBlueprintKnowledgeLoadoutSchema>;

export const HubBlueprintMemoryPolicySchema = z.object({
  capture_mode: z.string(),
  read_scopes: z.array(z.string()).default([]),
  write_scope: z.string(),
  auto_mount_mcp: z.boolean().default(false),
  inject_core_profile: z.boolean().default(false),
});
export type HubBlueprintMemoryPolicy = z.infer<typeof HubBlueprintMemoryPolicySchema>;

export const HubBlueprintCapabilityIntentSchema = z.object({
  readOnly: z.boolean().optional(),
  canDispatch: z.boolean().optional(),
  canMutateWorkspace: z.boolean().optional(),
  needsNotify: z.boolean().optional(),
  approvalGated: z.boolean().optional(),
});
export type HubBlueprintCapabilityIntent = z.infer<typeof HubBlueprintCapabilityIntentSchema>;

export const HubBlueprintDetailResponseSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string(),
  name: z.string(),
  role_description: z.string().nullable().default(null),
  updated_at: z.string(),
  content_sha256: z.string().trim().min(1),
  blueprint_content_sha256: z.string().trim().min(1),
  style_content_sha256: z.string().trim().min(1).nullable().default(null),
  soul: z.string(),
  agents: z.string(),
  style: HubBlueprintStyleDetailSchema.nullable().default(null),
  skills: z.array(HubBlueprintSkillDetailSchema).default([]),
  knowledge_loadout: HubBlueprintKnowledgeLoadoutSchema,
  memory_policy: HubBlueprintMemoryPolicySchema,
  capability_intent: HubBlueprintCapabilityIntentSchema.default({}),
});
export type HubBlueprintDetailResponse = z.infer<typeof HubBlueprintDetailResponseSchema>;

export type FetchBlueprintDetailResult =
  | { kind: "ok"; status: number; body: HubBlueprintDetailResponse; etag: string | null }
  | { kind: "not_modified"; status: 304; etag: string | null }
  | { kind: "http"; status: number; code?: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "invalid_response" }
  | { kind: "invalid_blueprint_id" };

export interface FetchTeamBotBlueprintDetailOptions {
  hub: HubCredentials;
  blueprintId: string;
  memberId: string;
  ifNoneMatch?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface FetchTeamBotsBaselineOptions {
  hub: HubCredentials;
  memberId?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SyncedBlueprintSummary {
  id: number | string;
  slug: string;
  name: string;
  contentSha256: string;
  updatedAt: string | null;
}

export type SyncBaselineStandaloneReason =
  | "no_credentials"
  | "invalid_credentials"
  | "no_binding"
  | "detached"
  | "binding_mismatch";

export type SyncBaselineState =
  | "in_sync"
  | "update_available"
  | "never_synced"
  | "blueprint_missing";

export type SyncBaselineForBotResult =
  | { status: "standalone"; reason: SyncBaselineStandaloneReason }
  | { status: "error"; reason: "bot_not_found" }
  | { status: "hub_unreachable"; reason: "network" | "timeout" }
  | { status: "invalid_response" }
  | { status: "unauthorized"; httpStatus: 401 }
  | { status: "env_owner_required"; httpStatus: 403; code: "ENV_OWNER_REQUIRED" }
  | { status: "forbidden"; httpStatus: 403; code?: string }
  | { status: "hub_not_deployed"; httpStatus: 404 }
  | { status: "http_error"; httpStatus: number; code?: string }
  | {
      status: "ok";
      syncState: "blueprint_missing";
      blueprintId: string;
      remoteDigest: null;
      localDigest: string | null;
      blueprint: null;
    }
  | {
      status: "ok";
      syncState: "in_sync" | "update_available" | "never_synced";
      blueprintId: string;
      remoteDigest: string;
      localDigest: string | null;
      seenAt: string;
      blueprint: SyncedBlueprintSummary;
    };

export interface SyncBaselineForBotOptions {
  botId: string;
  botStore: BotStore;
  memberId?: string | null;
  loadCredentials?: () => HubCredentialsLoadResult;
  fetchBaseline?: (opts: FetchTeamBotsBaselineOptions) => Promise<FetchBaselineResult>;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => Date;
}

export function doesHubMatchBinding(hub: HubIdentitySummary, binding: BotHubBinding): boolean {
  const normalizedHubUrl = normalizeHubBaseUrl(hub.hubUrl);
  const normalizedBindingUrl = normalizeHubBaseUrl(binding.hubUrl);
  if (!normalizedHubUrl || !normalizedBindingUrl) {
    return false;
  }
  return (
    normalizedHubUrl === normalizedBindingUrl &&
    hub.envId === binding.envId &&
    hub.envSlug === binding.envSlug
  );
}

export function extractSafeErrorCode(body: unknown, secretCredential: string): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  const rawCode = (body as Record<string, unknown>).code;
  if (typeof rawCode !== "string") {
    return undefined;
  }
  const trimmed = rawCode.trim();
  if (!trimmed || trimmed.length > MAX_ERROR_CODE_LENGTH) {
    return undefined;
  }
  if (trimmed.includes("cdah_env_") || trimmed.includes(secretCredential)) {
    return undefined;
  }
  return trimmed;
}

export function extractSafeEtag(rawEtag: string | null, secretCredential: string): string | null {
  if (!rawEtag) {
    return null;
  }
  const unquoted = rawEtag
    .trim()
    .replace(/^W\//i, "")
    .replace(/^"+|"+$/g, "")
    .trim();
  if (!unquoted || unquoted.length > 128) {
    return null;
  }
  if (unquoted.includes("cdah_env_") || unquoted.includes(secretCredential)) {
    return null;
  }
  return unquoted;
}

function isValidBlueprintIdentifier(rawId: string): boolean {
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.length > 128) {
    return false;
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("\0")
  ) {
    return false;
  }
  return true;
}

export function formatIfNoneMatchHeader(rawDigest: string): string {
  const trimmed = rawDigest.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed;
  }
  return `"${trimmed.replace(/"/g, "")}"`;
}

export async function fetchTeamBotsBaseline(
  options: FetchTeamBotsBaselineOptions,
): Promise<FetchBaselineResult> {
  const { hub, memberId, signal, timeoutMs = DEFAULT_BASELINE_TIMEOUT_MS, fetchImpl } = options;
  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const baseUrl = hub.hubUrl.replace(/\/+$/, "");
  const trimmedMemberId = memberId?.trim() ?? "";
  const query = trimmedMemberId ? `?memberId=${encodeURIComponent(trimmedMemberId)}` : "";
  const url = `${baseUrl}/api/agent-hub/env-daemon/team-bots/baseline${query}`;

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await effectiveFetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${hub.envCredential}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      const code = extractSafeErrorCode(errorBody, hub.envCredential);
      return code
        ? { kind: "http", status: response.status, code }
        : { kind: "http", status: response.status };
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      return { kind: "invalid_response" };
    }

    const parsed = HubBaselineResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      return { kind: "invalid_response" };
    }

    return {
      kind: "ok",
      status: response.status,
      body: parsed.data,
    };
  } catch {
    return timedOut ? { kind: "timeout" } : { kind: "network" };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function fetchTeamBotBlueprintDetail(
  options: FetchTeamBotBlueprintDetailOptions,
): Promise<FetchBlueprintDetailResult> {
  const {
    hub,
    blueprintId,
    memberId,
    ifNoneMatch,
    signal,
    timeoutMs = DEFAULT_BASELINE_TIMEOUT_MS,
    fetchImpl,
  } = options;

  const trimmedBlueprintId = blueprintId.trim();
  if (!isValidBlueprintIdentifier(trimmedBlueprintId)) {
    return { kind: "invalid_blueprint_id" };
  }

  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const baseUrl = hub.hubUrl.replace(/\/+$/, "");
  const trimmedMemberId = memberId.trim();
  const query = trimmedMemberId ? `?memberId=${encodeURIComponent(trimmedMemberId)}` : "";
  const url = `${baseUrl}/api/agent-hub/env-daemon/team-bots/blueprints/${encodeURIComponent(trimmedBlueprintId)}${query}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${hub.envCredential}`,
    Accept: "application/json",
  };
  const trimmedEtag = ifNoneMatch?.trim() ?? "";
  if (trimmedEtag) {
    headers["If-None-Match"] = formatIfNoneMatchHeader(trimmedEtag);
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await effectiveFetch(url, {
      method: "GET",
      headers,
      redirect: "error",
      signal: controller.signal,
    });

    if (response.status === 304) {
      return {
        kind: "not_modified",
        status: 304,
        etag: extractSafeEtag(response.headers.get("etag"), hub.envCredential),
      };
    }

    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      const code = extractSafeErrorCode(errorBody, hub.envCredential);
      return code
        ? { kind: "http", status: response.status, code }
        : { kind: "http", status: response.status };
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      return { kind: "invalid_response" };
    }

    const parsed = HubBlueprintDetailResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      return { kind: "invalid_response" };
    }

    return {
      kind: "ok",
      status: response.status,
      body: parsed.data,
      etag: extractSafeEtag(response.headers.get("etag"), hub.envCredential),
    };
  } catch {
    return timedOut ? { kind: "timeout" } : { kind: "network" };
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function syncBaselineForBot(
  options: SyncBaselineForBotOptions,
): Promise<SyncBaselineForBotResult> {
  const {
    botId,
    botStore,
    memberId,
    loadCredentials = loadHubCredentials,
    fetchBaseline = fetchTeamBotsBaseline,
    signal,
    timeoutMs,
    now = () => new Date(),
  } = options;

  const bot = botStore.getBot(botId);
  if (!bot) {
    return { status: "error", reason: "bot_not_found" };
  }

  const credResult = loadCredentials();
  if (!credResult.ok) {
    return {
      status: "standalone",
      reason: credResult.reason === "file_missing" ? "no_credentials" : "invalid_credentials",
    };
  }

  const binding = bot.hubBinding;
  if (!binding) {
    return { status: "standalone", reason: "no_binding" };
  }
  if (binding.state === "detached") {
    return { status: "standalone", reason: "detached" };
  }
  if (!doesHubMatchBinding(credResult.hub, binding)) {
    return { status: "standalone", reason: "binding_mismatch" };
  }

  const effectiveMemberId = memberId?.trim() || bot.ownerMemberId;
  const fetchResult = await fetchBaseline({
    hub: credResult.hub,
    memberId: effectiveMemberId,
    signal,
    timeoutMs,
  });

  if (fetchResult.kind === "network" || fetchResult.kind === "timeout") {
    return { status: "hub_unreachable", reason: fetchResult.kind };
  }
  if (fetchResult.kind === "invalid_response") {
    return { status: "invalid_response" };
  }
  if (fetchResult.kind === "http") {
    if (fetchResult.status === 401) {
      return { status: "unauthorized", httpStatus: 401 };
    }
    if (fetchResult.status === 403) {
      if (fetchResult.code === "ENV_OWNER_REQUIRED") {
        return {
          status: "env_owner_required",
          httpStatus: 403,
          code: "ENV_OWNER_REQUIRED",
        };
      }
      return fetchResult.code
        ? { status: "forbidden", httpStatus: 403, code: fetchResult.code }
        : { status: "forbidden", httpStatus: 403 };
    }
    if (fetchResult.status === 404) {
      return { status: "hub_not_deployed", httpStatus: 404 };
    }
    return fetchResult.code
      ? { status: "http_error", httpStatus: fetchResult.status, code: fetchResult.code }
      : { status: "http_error", httpStatus: fetchResult.status };
  }

  const matchedBlueprint =
    fetchResult.body.blueprints.find((bp) => String(bp.id) === binding.blueprintId) ??
    fetchResult.body.blueprints.find((bp) => bp.slug === binding.blueprintId);

  const localDigest = binding.lastSyncedDigest ?? null;
  if (!matchedBlueprint) {
    return {
      status: "ok",
      syncState: "blueprint_missing",
      blueprintId: binding.blueprintId,
      remoteDigest: null,
      localDigest,
      blueprint: null,
    };
  }

  const remoteDigest = matchedBlueprint.content_sha256;
  const seenAt = now().toISOString();
  let syncState: "in_sync" | "update_available" | "never_synced";
  if (localDigest === null) {
    syncState = "never_synced";
  } else if (remoteDigest === localDigest) {
    syncState = "in_sync";
  } else {
    syncState = "update_available";
  }

  // Last-writer-wins across concurrent syncs is acceptable: an earlier, slower fetch may overwrite lastSeen* with an older digest.
  botStore.patchBot(bot.id, (current) => {
    const currentBinding = current.hubBinding;
    if (
      !currentBinding ||
      currentBinding.state !== "attached" ||
      currentBinding.hubUrl !== binding.hubUrl ||
      currentBinding.envId !== binding.envId ||
      currentBinding.envSlug !== binding.envSlug ||
      currentBinding.blueprintId !== binding.blueprintId
    ) {
      return current;
    }
    return {
      ...current,
      hubBinding: {
        ...currentBinding,
        lastSeenDigest: remoteDigest,
        lastSeenAt: seenAt,
      },
    };
  });

  return {
    status: "ok",
    syncState,
    blueprintId: binding.blueprintId,
    remoteDigest,
    localDigest,
    seenAt,
    blueprint: {
      id: matchedBlueprint.id,
      slug: matchedBlueprint.slug,
      name: matchedBlueprint.name,
      contentSha256: matchedBlueprint.content_sha256,
      updatedAt: matchedBlueprint.updated_at ?? null,
    },
  };
}
