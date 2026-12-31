import { redactSecrets } from "./turn-classifier.js";

export const REMOTE_DISPATCH_AUTHZ_PROBE_RPC = "team_collab.dispatch.remote_authz_probe.request";
export const REMOTE_STATE_UNKNOWN_PREFIX = "[remote_state_unknown]";
export const REMOTE_AGENT_CLOSED_PREFIX = "[remote_agent_closed]";

export type RemoteDispatchErrorCode =
  | "remote_host_offline"
  | "remote_plugin_unavailable"
  | "remote_authz_denied"
  | "remote_owner_mismatch"
  | "remote_project_not_allowed"
  | "remote_managed_bot_forbidden"
  | "remote_param_forbidden"
  | "remote_routing_unsupported"
  | "remote_leaf_required"
  | "remote_label_forbidden"
  | "remote_secret_blocked"
  | "remote_confirmation_required"
  | "remote_workspace_not_found"
  | "remote_agent_not_found"
  | "remote_mode_blocked"
  | "remote_state_unknown"
  | "remote_dispatch_failed";

export type RemoteDispatchAuthzSource = "roster_member" | "roster_team" | "hub_shared_group";

export interface ParsedRemoteProjectAllowlistEntry {
  serverId: string;
  projectKey: string;
}

/**
 * Parses a strict composite `<serverId>:<projectKey>` allowlist entry.
 * Rejects empty entries, missing separators, empty segments, and wildcards (`*`).
 */
export function parseRemoteProjectAllowlistEntry(
  raw: string,
): ParsedRemoteProjectAllowlistEntry | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const sepIdx = trimmed.indexOf(":");
  if (sepIdx <= 0 || sepIdx === trimmed.length - 1) return null;
  const serverId = trimmed.slice(0, sepIdx).trim().toLowerCase();
  const projectKey = trimmed
    .slice(sepIdx + 1)
    .trim()
    .toLowerCase();
  if (!serverId || !projectKey) return null;
  if (serverId.includes("*") || projectKey.includes("*")) return null;
  return { serverId, projectKey };
}

/**
 * Fail-closed check against composite `<serverId>:<projectKey>` allowlist rules.
 * Empty allowlist, invalid entries, wildcards, mismatched host, or missing candidates all return false.
 */
export function isRemoteProjectAllowedByAllowlist(
  allowlist: readonly string[] | undefined | null,
  serverId: string | null | undefined,
  candidates: readonly (string | null | undefined)[],
): boolean {
  const normalizedServerId = typeof serverId === "string" ? serverId.trim().toLowerCase() : "";
  if (!normalizedServerId || normalizedServerId.includes("*")) {
    return false;
  }
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return false;
  }
  const normalizedCandidates = candidates
    .map((c) => (typeof c === "string" ? c.trim().toLowerCase() : ""))
    .filter((c) => c.length > 0);
  if (normalizedCandidates.length === 0) {
    return false;
  }

  const parsedEntries: ParsedRemoteProjectAllowlistEntry[] = [];
  for (const entry of allowlist) {
    if (typeof entry !== "string") continue;
    const parsed = parseRemoteProjectAllowlistEntry(entry);
    if (parsed && parsed.serverId === normalizedServerId) {
      parsedEntries.push(parsed);
    }
  }
  if (parsedEntries.length === 0) {
    return false;
  }

  return normalizedCandidates.some((cand) =>
    parsedEntries.some((rule) => cand === rule.projectKey || cand.endsWith(`/${rule.projectKey}`)),
  );
}

export const REMOTE_FORBIDDEN_ENV_KEYS: readonly string[] = [
  "TEAM_COLLAB_CRED_SOCK",
  "TEAM_COLLAB_CRED_IPC_TOKEN",
  "TEAM_COLLAB_SHIM_DIR",
  "TEAM_COLLAB_OWNER_ID",
  "TEAM_COLLAB_GITEA_STRICT_HOSTS",
  "GITEA_TOKEN",
  "GITEA_CLI_TOKEN",
  "TEA_TOKEN",
  "TEA_CONFIG",
  "GITEA_CLI_CONFIG_DIR",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
];

const REMOTE_FORBIDDEN_ENV_RE = new RegExp(`\\b(?:${REMOTE_FORBIDDEN_ENV_KEYS.join("|")})\\b`, "i");

const REMOTE_LOCAL_CRED_SOCK_RE =
  /(?:team-collab[-_][^\s"'`]*\.sock\b|cred[^\s"'`]*\.sock\b|(?:^|[\s"'`=])(?:~\/|\/)[^\s"'`]*\.sock\b)/i;

const REMOTE_SECRET_TOKEN_PATTERNS: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  {
    reason: "private_key_block",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  },
  {
    reason: "bearer_token",
    pattern: /\bBearer\s+(?![A-Za-z]+(?:\s|$))[A-Za-z0-9._~+/=-]{8,}/i,
  },
  {
    reason: "jwt_token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/,
  },
  {
    reason: "api_key_sk",
    pattern: /\bsk-[A-Za-z0-9_-]{12,}/,
  },
  {
    reason: "github_pat",
    pattern: /\bgh[pousr]_[A-Za-z0-9]{10,}/,
  },
  {
    reason: "gitlab_pat",
    pattern: /\bglpat[_-][A-Za-z0-9_-]{10,}/,
  },
  {
    reason: "hub_env_credential",
    pattern: /\bcdah_env_[A-Za-z0-9_-]{6,}/,
  },
];

function detectSecretReason(text: string): string | null {
  if (!text) return null;
  if (REMOTE_FORBIDDEN_ENV_RE.test(text)) {
    return "forbidden_credential_env";
  }
  if (REMOTE_LOCAL_CRED_SOCK_RE.test(text)) {
    return "local_credential_socket_path";
  }
  for (const { reason, pattern } of REMOTE_SECRET_TOKEN_PATTERNS) {
    if (pattern.test(text)) {
      return reason;
    }
  }
  if (redactSecrets(text) !== text) {
    return "redacted_secret_pattern";
  }
  return null;
}

function sanitizeLabelKeyForError(rawKey: string): string {
  if (detectSecretReason(rawKey) !== null) {
    return "<redacted_key>";
  }
  return /^[a-zA-Z0-9._-]{1,24}$/.test(rawKey) ? rawKey : "<redacted_key>";
}

export type RemoteSecretScanResult =
  | { ok: true }
  | { ok: false; errorCode: "remote_secret_blocked"; field: string; reason: string };

/**
 * Scans outbound cross-host dispatch payloads for forbidden credential env names,
 * local socket paths, or plaintext secrets/tokens. Never returns the matched secret value.
 */
export function scanRemoteDispatchPayloadForSecrets(payload: {
  prompt?: string | null;
  systemPrompt?: string | null;
  title?: string | null;
  provider?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  labels?: Readonly<Record<string, string>> | null;
}): RemoteSecretScanResult {
  const checks: Array<[string, string | null | undefined]> = [
    ["prompt", payload.prompt],
    ["systemPrompt", payload.systemPrompt],
    ["title", payload.title],
    ["provider", payload.provider],
    ["modeId", payload.modeId],
    ["thinkingOptionId", payload.thinkingOptionId],
  ];
  for (const [field, value] of checks) {
    if (typeof value === "string" && value.length > 0) {
      const reason = detectSecretReason(value);
      if (reason) {
        return { ok: false, errorCode: "remote_secret_blocked", field, reason };
      }
    }
  }
  if (payload.labels && typeof payload.labels === "object") {
    for (const [rawKey, rawVal] of Object.entries(payload.labels)) {
      const keyReason = detectSecretReason(rawKey);
      if (keyReason) {
        return {
          ok: false,
          errorCode: "remote_secret_blocked",
          field: "labels.<redacted_key>",
          reason: keyReason,
        };
      }
      if (typeof rawVal === "string" && rawVal.length > 0) {
        const valReason = detectSecretReason(rawVal);
        if (valReason) {
          return {
            ok: false,
            errorCode: "remote_secret_blocked",
            field: `labels.${sanitizeLabelKeyForError(rawKey)}`,
            reason: valReason,
          };
        }
      }
    }
  }
  return { ok: true };
}

const FORBIDDEN_LABEL_EXACT = new Set([
  "paseo.parent-agent-id",
  "team-collab.dispatch-leaf",
  "team-collab.dispatched-by-bot",
  "team-collab.origin-host-id",
  "team-collab.dispatch-id",
  "team-collab.allow-interactive-mode",
]);

const FORBIDDEN_LABEL_PREFIXES = ["paseo.open-agent-tab.", "team-collab.owner"];

export function isForbiddenRemoteDispatchLabel(rawKey: string): boolean {
  const key = rawKey.trim().toLowerCase();
  if (!key) return false;
  if (FORBIDDEN_LABEL_EXACT.has(key)) return true;
  return FORBIDDEN_LABEL_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export type RemoteParamValidationResult =
  | { ok: true; sanitizedLabels: Record<string, string> }
  | {
      ok: false;
      errorCode:
        | "remote_param_forbidden"
        | "remote_routing_unsupported"
        | "remote_leaf_required"
        | "remote_label_forbidden";
      message: string;
    };

/**
 * Validates cross-host dispatch parameters against the strict MVP allowlist/denylist.
 */
export function validateRemoteDispatchParams(input: {
  lazyToolConfig?: string | null;
  profile?: string | null;
  risk?: string | null;
  targetPaths?: readonly string[] | null;
  producerProvider?: string | null;
  producerFamily?: string | null;
  requiredCaps?: readonly unknown[] | null;
  reviewMode?: string | null;
  leaf?: boolean;
  labels?: Readonly<Record<string, string>> | null;
  env?: unknown;
}): RemoteParamValidationResult {
  if (input.env !== undefined) {
    return {
      ok: false,
      errorCode: "remote_param_forbidden",
      message: "Refused: forwarding 'env' across hosts is forbidden.",
    };
  }
  if (typeof input.lazyToolConfig === "string" && input.lazyToolConfig.trim().length > 0) {
    return {
      ok: false,
      errorCode: "remote_param_forbidden",
      message:
        "Refused: 'lazyToolConfig' references an origin-local path and cannot be forwarded to a remote host.",
    };
  }

  const routingParams: Array<[string, boolean]> = [
    ["profile", Boolean(input.profile?.trim())],
    ["risk", Boolean(input.risk?.trim())],
    ["targetPaths", Array.isArray(input.targetPaths) && input.targetPaths.length > 0],
    ["producerProvider", Boolean(input.producerProvider?.trim())],
    ["producerFamily", Boolean(input.producerFamily?.trim())],
    ["requiredCaps", Array.isArray(input.requiredCaps) && input.requiredCaps.length > 0],
    ["reviewMode", Boolean(input.reviewMode?.trim())],
  ];
  for (const [name, present] of routingParams) {
    if (present) {
      return {
        ok: false,
        errorCode: "remote_routing_unsupported",
        message: `Refused: local dynamic routing parameter '${name}' is not supported for remote dispatches; pass an explicit 'provider' instead.`,
      };
    }
  }

  if (input.leaf === false) {
    return {
      ok: false,
      errorCode: "remote_leaf_required",
      message:
        "Refused: remote dispatched agents must run as leaf workers (leaf=false is forbidden).",
    };
  }

  const sanitizedLabels: Record<string, string> = {};
  if (input.labels && typeof input.labels === "object") {
    for (const [key, value] of Object.entries(input.labels)) {
      if (isForbiddenRemoteDispatchLabel(key)) {
        return {
          ok: false,
          errorCode: "remote_label_forbidden",
          message: `Refused: privileged or origin-local label '${key}' cannot be forwarded to a remote host.`,
        };
      }
      if (typeof value === "string") {
        sanitizedLabels[key] = value;
      }
    }
  }

  return { ok: true, sanitizedLabels };
}
