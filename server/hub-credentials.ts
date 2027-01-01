import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeHubBaseUrl, TeamMemberIdSchema } from "../shared/bots.js";

const ENV_CREDENTIAL_PREFIX = "cdah_env_";
const MAX_ENV_SLUG_LENGTH = 64;

export interface HubCredentials {
  hubUrl: string;
  envCredential: string;
  envId: number;
  envSlug: string;
  /** Positive Hub user ID when present in credential metadata; `null` signals an invalid/conflicting explicit hint. */
  hubUserId?: number | null;
  /** Bound roster member ID when present in credential metadata; `null` signals an invalid explicit hint. */
  ownerMemberId?: string | null;
}

export interface HubIdentitySummary {
  hubUrl: string;
  envId: number;
  envSlug: string;
}

export type HubCredentialsLoadErrorReason =
  | "file_missing"
  | "invalid_json"
  | "invalid_shape"
  | "invalid_hub_url";

export type HubCredentialsLoadResult =
  | { ok: true; hub: HubCredentials }
  | { ok: false; reason: HubCredentialsLoadErrorReason };

export function toHubIdentitySummary(hub: HubCredentials): HubIdentitySummary {
  return {
    hubUrl: hub.hubUrl,
    envId: hub.envId,
    envSlug: hub.envSlug,
  };
}

export function resolveHubCredentialFilePath(): string {
  const override = process.env.CDAH_ENV_CREDENTIAL?.trim();
  if (override) {
    return override;
  }
  return path.join(os.homedir(), ".cdah", "env-credential.json");
}

function parsePositiveEnvId(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function loadHubCredentials(): HubCredentialsLoadResult {
  const filePath = resolveHubCredentialFilePath();
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: "file_missing" };
    }
    // Non-missing read errors (e.g. EACCES/EISDIR) share invalid_json to keep the error enum unchanged.
    return { ok: false, reason: "invalid_json" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_shape" };
  }
  const record = parsed as Record<string, unknown>;

  if (typeof record.envCredential !== "string") {
    return { ok: false, reason: "invalid_shape" };
  }
  const envCredential = record.envCredential.trim();
  if (
    !envCredential.startsWith(ENV_CREDENTIAL_PREFIX) ||
    envCredential.length <= ENV_CREDENTIAL_PREFIX.length ||
    /\s/.test(envCredential)
  ) {
    return { ok: false, reason: "invalid_shape" };
  }

  const envId = parsePositiveEnvId(record.envId);
  if (envId === null) {
    return { ok: false, reason: "invalid_shape" };
  }

  if (typeof record.envSlug !== "string") {
    return { ok: false, reason: "invalid_shape" };
  }
  const envSlug = record.envSlug.trim();
  if (envSlug.length < 1 || envSlug.length > MAX_ENV_SLUG_LENGTH) {
    return { ok: false, reason: "invalid_shape" };
  }

  const envHubUrlOverride = process.env.CDAH_HUB_URL?.trim();
  let rawHubUrl: string;
  if (envHubUrlOverride) {
    rawHubUrl = envHubUrlOverride;
  } else {
    if (typeof record.hubUrl !== "string" || record.hubUrl.trim().length === 0) {
      return { ok: false, reason: "invalid_shape" };
    }
    rawHubUrl = record.hubUrl;
  }

  const hubUrl = normalizeHubBaseUrl(rawHubUrl);
  if (!hubUrl) {
    return { ok: false, reason: "invalid_hub_url" };
  }

  const hasHubUserId = record.hubUserId !== undefined && record.hubUserId !== null;
  const hasOwnerUserId = record.ownerUserId !== undefined && record.ownerUserId !== null;
  let hubUserIdField: { hubUserId: number | null } | undefined;
  if (hasHubUserId || hasOwnerUserId) {
    const parsedHubUserId = hasHubUserId ? parsePositiveEnvId(record.hubUserId) : undefined;
    const parsedOwnerUserId = hasOwnerUserId ? parsePositiveEnvId(record.ownerUserId) : undefined;
    if (
      parsedHubUserId === null ||
      parsedOwnerUserId === null ||
      (parsedHubUserId !== undefined &&
        parsedOwnerUserId !== undefined &&
        parsedHubUserId !== parsedOwnerUserId)
    ) {
      hubUserIdField = { hubUserId: null };
    } else {
      const resolved = parsedHubUserId ?? parsedOwnerUserId;
      hubUserIdField = { hubUserId: resolved ?? null };
    }
  }

  const hasOwnerMemberId = record.ownerMemberId !== undefined && record.ownerMemberId !== null;
  let ownerMemberIdField: { ownerMemberId: string | null } | undefined;
  if (hasOwnerMemberId) {
    if (typeof record.ownerMemberId === "string") {
      const normalized = record.ownerMemberId.trim().toLowerCase();
      ownerMemberIdField = TeamMemberIdSchema.safeParse(normalized).success
        ? { ownerMemberId: normalized }
        : { ownerMemberId: null };
    } else {
      ownerMemberIdField = { ownerMemberId: null };
    }
  }

  return {
    ok: true,
    hub: {
      hubUrl,
      envCredential,
      envId,
      envSlug,
      ...hubUserIdField,
      ...ownerMemberIdField,
    },
  };
}
