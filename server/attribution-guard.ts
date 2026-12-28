import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import type {
  PluginHandlerContext,
  PluginHookAgent,
  PluginHookContext,
  PluginHookPayload,
  PluginHookResult,
} from "@getpaseo/plugin/server";
import {
  isManagedBotDirectory,
  isManagedBotMetadata,
  parseManagedBotMetadata,
} from "../shared/bots.js";
import {
  createSystemBotOwnerMetadata,
  formatTeamWorkspaceLabel,
  isInternalBotWorkspaceRecord,
  isTeamWorkspaceLabel,
  MEMBER_ID_PATTERN,
  normalizeTeamSlug,
  parseWorkspaceMigratedToMetadata,
  parseWorkspaceOwnerMetadata,
  parseWorkspacePendingTeamMetadata,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_COLOR_META_KEY,
  TEAM_COLLAB_DISPATCHED_BOT_META_KEY,
  TEAM_COLLAB_ICON_META_KEY,
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
  TEAM_COLLAB_NOTE_META_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  type HandoffBlockedRunningAgent,
  type HandoffConflictInfo,
  type HandoffTargetKind,
  type MigratedToMetadata,
  type PendingTeamHandoffStatus,
  type PendingTeamMetadata,
  type TeamCollabPolicies,
  type TeamMemberProfile,
  type WorkspaceBlockReason,
  type WorkspaceDispatchedBotMetadata,
  type WorkspaceGuardState,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import { buildSshCommand, parseGiteaEndpoint, type GitConfigurator } from "./git-configurator.js";
import { formatGiteaLeaseAuthPrompt } from "./gitea-lease-prompt.js";
import { parseRepoSlugFromRemoteUrl, type GiteaUdsServer } from "./gitea-uds-server.js";
import {
  DEFAULT_GIT_LEASE_PURPOSE,
  DEFAULT_GIT_LEASE_TTL_SEC,
  type GitLeaseResult,
  type HubLeaseBroker,
} from "./hub-lease-broker.js";
import { resolveEffectivePlatformCredentials, type SecretStore } from "./secret-store.js";
import { requireWorkspaceSnapshot } from "./workspace-snapshot.js";

type PaseoApiType = PluginHandlerContext["paseo"];
type PermissionRequestType = PluginHookPayload<"agent.permission.before">["request"];

export const MAX_BLOCKING_PERMISSION_DENY_MESSAGE_CHARS = 400;
export const DEFAULT_GITEA_STRICT_HOST = "git.ezcloud.cc";
export const TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY = "team-collab.bot-triggered-by" as const;

export interface PermissionHookBlockingDecision {
  type: "deny";
  message: string;
}

export interface HandleAgentPermissionBeforeOptions {
  blockingDecision?: boolean;
  refreshTimeoutMs?: number;
}

export interface ManagedBotPermissionActorInfo {
  botId: string;
  botScope: "personal" | "team" | null;
  ownerMemberId: string | null;
  triggeredByMemberId: string | null;
  isScheduledRun: boolean;
}

export interface GiteaLeaseVerificationContext {
  actorMemberId: string;
  workspaceOwnerId: string;
  hubUserId: number;
  workspaceId: string | null;
  cwd: string | null;
  targetHost: string;
  command: string;
  agentId: string;
}

export type GiteaLeaseVerificationResult =
  | { ok: true; leaseId?: string; leaseMemberUserId?: number }
  | { ok: false; code: string; message: string };

export type GiteaLeaseVerifier = (
  context: GiteaLeaseVerificationContext,
) => Promise<GiteaLeaseVerificationResult> | GiteaLeaseVerificationResult;

export type PermissionGuardDenyReason =
  | "migrated"
  | "unclaimed"
  | "shared_main_checkout"
  | "gitea_missing_trigger"
  | "gitea_system_bot_forbidden"
  | "gitea_actor_owner_mismatch"
  | "gitea_identity_missing"
  | "gitea_hub_user_unbound"
  | "gitea_git_identity_mismatch"
  | "gitea_lease_invalid"
  | "gitea_lease_user_mismatch";

export interface InlineGitAuthorOverrides {
  authorName?: string;
  authorEmail?: string;
  committerName?: string;
  committerEmail?: string;
  configUserName?: string;
  configUserEmail?: string;
  configUserNames?: string[];
  configUserEmails?: string[];
  authorFlagName?: string;
  authorFlagEmail?: string;
  forbiddenConfigEnvVars?: string[];
  forbiddenConfigOverrides?: string[];
  mutatedConfigKeys?: string[];
  directGiteaCliPaths?: string[];
}

export interface ProtectedGitWriteInspection {
  isProtected: boolean;
  hasGitCommit: boolean;
  hasGitPush: boolean;
  hasGtWrite: boolean;
  hasTeaWrite: boolean;
  hasGhWrite: boolean;
  targetDirs: string[];
  explicitHosts: string[];
  inlineOverrides: InlineGitAuthorOverrides;
}

interface WorkspaceLookupOptions {
  preferCurrentSnapshot?: boolean;
  refreshTimeoutMs?: number;
  timedOutWorkspaceIds?: Set<string>;
}

const DEFAULT_BLOCKING_PERMISSION_REFRESH_TIMEOUT_MS = 150;

async function awaitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

const MANAGED_SESSION_ENV_KEYS = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_SSH_COMMAND",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITEA_TOKEN",
  "GITEA_CLI_TOKEN",
  "TEA_TOKEN",
  "TEA_CONFIG",
  "GITEA_INSTANCE_URL",
  "GITEA_CLI_HOST",
  "GITEA_CLI_USER",
  "GITEA_CLI_CONFIG_DIR",
  "GITLAB_TOKEN",
  "GITLAB_HOST",
  "TEAM_COLLAB_OWNER_ID",
  "TEAM_COLLAB_CRED_IPC_TOKEN",
  "TEAM_COLLAB_CRED_SOCK",
  "TEAM_COLLAB_GITEA_STRICT_HOSTS",
  "TEAM_COLLAB_SHIM_DIR",
] as const;

const GITEA_AND_CRED_ENV_KEYS = [
  "GITEA_TOKEN",
  "GITEA_CLI_TOKEN",
  "TEA_TOKEN",
  "TEA_CONFIG",
  "GITEA_INSTANCE_URL",
  "GITEA_CLI_HOST",
  "GITEA_CLI_USER",
  "GITEA_CLI_CONFIG_DIR",
  "TEAM_COLLAB_CRED_IPC_TOKEN",
  "TEAM_COLLAB_CRED_SOCK",
  "TEAM_COLLAB_GITEA_STRICT_HOSTS",
  "TEAM_COLLAB_SHIM_DIR",
] as const;

interface ShellToken {
  kind: "word" | "sep";
  value: string;
}

function normalizeFsPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function formatOwnerWorkspaceLabel(ownerId: string): string {
  return `@${ownerId.trim()}`;
}

export function isOwnerWorkspaceLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed.startsWith("@")) return false;
  const slug = trimmed.slice(1);
  return slug === SYSTEM_BOT_MEMBER_ID || MEMBER_ID_PATTERN.test(slug);
}

function tokenizeShell(command: string): { tokens: ShellToken[]; subshells: string[] } {
  const tokens: ShellToken[] = [];
  const subshells: string[] = [];
  let current = "";
  let hasWord = false;
  let i = 0;

  const flushWord = () => {
    if (hasWord) {
      tokens.push({ kind: "word", value: current });
      current = "";
      hasWord = false;
    }
  };

  while (i < command.length) {
    const ch = command[i];

    if (ch === "\n" || ch === ";") {
      flushWord();
      tokens.push({ kind: "sep", value: ch });
      i += 1;
      continue;
    }

    if (ch === "&" || ch === "|") {
      flushWord();
      if (command[i + 1] === ch) {
        tokens.push({ kind: "sep", value: ch + ch });
        i += 2;
      } else {
        tokens.push({ kind: "sep", value: ch });
        i += 1;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      flushWord();
      i += 1;
      continue;
    }

    if (ch === "'") {
      hasWord = true;
      i += 1;
      while (i < command.length && command[i] !== "'") {
        current += command[i];
        i += 1;
      }
      if (i < command.length) i += 1;
      continue;
    }

    if (ch === '"') {
      hasWord = true;
      i += 1;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < command.length) {
          current += command[i + 1];
          i += 2;
          continue;
        }
        if (command[i] === "$" && command[i + 1] === "(") {
          const { inner, nextIndex } = readBalancedSubshell(command, i + 2);
          subshells.push(inner);
          i = nextIndex;
          continue;
        }
        if (command[i] === "`") {
          const endTick = command.indexOf("`", i + 1);
          if (endTick > i) {
            subshells.push(command.slice(i + 1, endTick));
            i = endTick + 1;
            continue;
          }
        }
        current += command[i];
        i += 1;
      }
      if (i < command.length) i += 1;
      continue;
    }

    if (ch === "$" && command[i + 1] === "(") {
      hasWord = true;
      const { inner, nextIndex } = readBalancedSubshell(command, i + 2);
      subshells.push(inner);
      i = nextIndex;
      continue;
    }

    if (ch === "`") {
      hasWord = true;
      const endTick = command.indexOf("`", i + 1);
      if (endTick > i) {
        subshells.push(command.slice(i + 1, endTick));
        i = endTick + 1;
        continue;
      }
    }

    if (ch === "\\" && i + 1 < command.length) {
      hasWord = true;
      current += command[i + 1];
      i += 2;
      continue;
    }

    hasWord = true;
    current += ch;
    i += 1;
  }

  flushWord();
  return { tokens, subshells };
}

function readBalancedSubshell(src: string, startIdx: number): { inner: string; nextIndex: number } {
  let depth = 1;
  let i = startIdx;
  while (i < src.length && depth > 0) {
    if (src[i] === "\\" && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (src[i] === "(") depth += 1;
    else if (src[i] === ")") depth -= 1;
    i += 1;
  }
  const inner = src.slice(startIdx, depth === 0 ? i - 1 : i);
  return { inner, nextIndex: i };
}

const GIT_FLAGS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
]);

// Verified against `gt help environment` (v2.3.0): strictly exclude boolean flags (-y, --yes, --no-input, --debug, --interactive, -h, --help, --version)
const GT_FLAGS_WITH_VALUE = new Set([
  "-R",
  "--repo",
  "--host",
  "--user",
  "--sudo",
  "--remote",
  "--cwd",
  "--config",
  "--json",
  "-q",
  "--jq",
  "--template",
  "--csv",
]);

// Verified against `tea --help` / `tea pr --help` (v0.16.0): strictly exclude boolean flags (--debug, --vvv, --comments, -h, --help, -v, --version)
const TEA_FLAGS_WITH_VALUE = new Set([
  "-r",
  "--repo",
  "-R",
  "--remote",
  "-l",
  "--login",
  "--config",
  "-o",
  "--output",
  "-f",
  "--fields",
  "--state",
  "-p",
  "--page",
  "--limit",
  "--lm",
]);

// Verified against `gh --help` / `gh pr create --help` / `gh api --help`: strictly exclude boolean flags (--help, --version)
const GH_FLAGS_WITH_VALUE = new Set([
  "-R",
  "--repo",
  "--hostname",
  "-q",
  "--jq",
  "-t",
  "--template",
]);

const SUDO_FLAGS_WITH_VALUE = new Set([
  "-u",
  "--user",
  "-g",
  "--group",
  "-C",
  "--close-from",
  "-D",
  "--chdir",
  "-R",
  "--chroot",
  "-T",
  "--command-timeout",
  "-h",
  "--host",
  "-p",
  "--prompt",
  "-r",
  "--role",
  "-t",
  "--type",
  "-U",
  "--other-user",
]);

const ENV_FLAGS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir", "-a", "--argv0"]);

const TIMEOUT_FLAGS_WITH_VALUE = new Set(["-k", "--kill-after", "-s", "--signal"]);

const STDBUF_FLAGS_WITH_VALUE = new Set(["-i", "--input", "-o", "--output", "-e", "--error"]);

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

function unwrapCommandPrefix(
  seg: readonly string[],
  depth: number,
): { nextIdx: number; matchedRecursive: boolean; skipSegment: boolean; usedCommandP: boolean } {
  let idx = 0;
  let usedCommandP = false;

  while (idx < seg.length) {
    const word = seg[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      idx += 1;
      continue;
    }

    const base = path.posix.basename(word.replaceAll("\\", "/")).toLowerCase();

    if (base === "env") {
      idx += 1;
      while (idx < seg.length) {
        const tok = seg[idx];
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-S" || tok === "--split-string") {
          if (idx + 1 < seg.length && isProtectedGitWriteCommand(seg[idx + 1], depth + 1)) {
            return { nextIdx: idx, matchedRecursive: true, skipSegment: true, usedCommandP };
          }
          idx += 2;
          continue;
        }
        if (tok.startsWith("-S") && tok.length > 2) {
          if (isProtectedGitWriteCommand(tok.slice(2), depth + 1)) {
            return { nextIdx: idx, matchedRecursive: true, skipSegment: true, usedCommandP };
          }
          idx += 1;
          continue;
        }
        if (tok.startsWith("--split-string=")) {
          if (isProtectedGitWriteCommand(tok.slice("--split-string=".length), depth + 1)) {
            return { nextIdx: idx, matchedRecursive: true, skipSegment: true, usedCommandP };
          }
          idx += 1;
          continue;
        }
        if (ENV_FLAGS_WITH_VALUE.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === "sudo") {
      idx += 1;
      while (idx < seg.length) {
        const tok = seg[idx];
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (SUDO_FLAGS_WITH_VALUE.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === "timeout") {
      idx += 1;
      while (idx < seg.length) {
        const tok = seg[idx];
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (TIMEOUT_FLAGS_WITH_VALUE.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      // Skip mandatory duration positional argument
      if (idx < seg.length) {
        idx += 1;
      }
      continue;
    }

    if (base === "nice") {
      idx += 1;
      while (idx < seg.length) {
        const tok = seg[idx];
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-n" || tok === "--adjustment") {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === "stdbuf") {
      idx += 1;
      while (idx < seg.length) {
        const tok = seg[idx];
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (STDBUF_FLAGS_WITH_VALUE.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (base === "nohup" || base === "time" || base === "exec") {
      idx += 1;
      while (idx < seg.length && seg[idx].startsWith("-")) {
        if (seg[idx] === "--") {
          idx += 1;
          break;
        }
        idx += 1;
      }
      continue;
    }

    if (base === "command") {
      idx += 1;
      let isLookupOnly = false;
      while (idx < seg.length && seg[idx].startsWith("-")) {
        const tok = seg[idx];
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (/^-[a-zA-Z]*[vV]/.test(tok)) {
          isLookupOnly = true;
        }
        if (/^-[a-zA-Z]*p/.test(tok)) {
          usedCommandP = true;
        }
        idx += 1;
      }
      if (isLookupOnly) {
        return { nextIdx: idx, matchedRecursive: false, skipSegment: true, usedCommandP };
      }
      continue;
    }

    break;
  }

  return { nextIdx: idx, matchedRecursive: false, skipSegment: false, usedCommandP };
}

const GT_WRITE_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set([
    "create",
    "new",
    "merge",
    "close",
    "reopen",
    "edit",
    "comment",
    "review",
    "approve",
    "request-changes",
  ]),
  issue: new Set(["create", "new", "close", "reopen", "edit", "comment"]),
  issues: new Set(["create", "new", "close", "reopen", "edit", "comment"]),
  release: new Set(["create", "delete", "edit"]),
  releases: new Set(["create", "delete", "edit"]),
  repo: new Set(["create", "delete", "fork"]),
  repos: new Set(["create", "delete", "fork"]),
};

const TEA_WRITE_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set([
    "create",
    "merge",
    "close",
    "reopen",
    "approve",
    "reject",
    "review",
    "comment",
    "edit",
  ]),
  pull: new Set([
    "create",
    "merge",
    "close",
    "reopen",
    "approve",
    "reject",
    "review",
    "comment",
    "edit",
  ]),
  pulls: new Set([
    "create",
    "merge",
    "close",
    "reopen",
    "approve",
    "reject",
    "review",
    "comment",
    "edit",
  ]),
  issue: new Set(["create", "close", "reopen", "edit", "comment"]),
  issues: new Set(["create", "close", "reopen", "edit", "comment"]),
  release: new Set(["create", "delete", "edit"]),
  releases: new Set(["create", "delete", "edit"]),
  repo: new Set(["create", "delete", "fork"]),
  repos: new Set(["create", "delete", "fork"]),
  milestone: new Set(["create", "close", "reopen", "delete"]),
  milestones: new Set(["create", "close", "reopen", "delete"]),
  label: new Set(["create", "delete", "update"]),
  labels: new Set(["create", "delete", "update"]),
};

function normalizeHostnameToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsedHttp = parseGiteaEndpoint(trimmed);
  if (parsedHttp?.hostname) {
    return parsedHttp.hostname.toLowerCase();
  }
  const scpMatch = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::(\d+))?:[^\s]+$/.exec(
    trimmed,
  );
  if (scpMatch?.[1]) {
    return scpMatch[1].toLowerCase();
  }
  const sshUrlMatch = /^ssh:\/\/(?:[^@\s/]+@)?([A-Za-z0-9.-]+)(?::\d+)?\//i.exec(trimmed);
  if (sshUrlMatch?.[1]) {
    return sshUrlMatch[1].toLowerCase();
  }
  const hostPathMatch = /^([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::\d+)?\/[^/\s]+\/[^/\s]+$/.exec(trimmed);
  if (hostPathMatch?.[1]) {
    return hostPathMatch[1].toLowerCase();
  }
  if (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?::\d+)?$/.test(trimmed)) {
    return trimmed.replace(/:\d+$/, "").toLowerCase();
  }
  return null;
}

function isGitHubHostName(hostname: string | null | undefined): boolean {
  if (!hostname) return false;
  const bare = hostname.trim().toLowerCase().replace(/:\d+$/, "");
  return bare === "github.com" || bare.endsWith(".github.com");
}

function pushUniqueOverride(list: string[] | undefined, value: string): string[] {
  const next = list ? [...list] : [];
  if (!next.includes(value)) {
    next.push(value);
  }
  return next;
}

const GIT_CONFIG_READONLY_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "-l",
  "--list",
  "--get-color",
  "--get-colorbool",
  "-h",
  "--help",
]);

const GIT_CONFIG_FLAGS_WITH_VALUE = new Set([
  "-f",
  "--file",
  "--blob",
  "--type",
  "--default",
  "--expiry-date",
  "--value",
  "--comment",
]);

const GIT_CONFIG_WRITE_FLAGS = new Set([
  "--add",
  "--replace-all",
  "--unset",
  "--unset-all",
  "--remove-section",
  "--rename-section",
  "-e",
  "--edit",
]);

function isSensitiveGitIdentityConfigKey(rawKey: string): boolean {
  const key = rawKey.trim().toLowerCase();
  if (!key) return false;
  return (
    key === "user" ||
    key === "user.name" ||
    key === "user.email" ||
    key.startsWith("user.") ||
    key === "include" ||
    key.startsWith("include.") ||
    key.startsWith("includeif.") ||
    key === "credential" ||
    key.startsWith("credential.") ||
    key === "extensions.worktreeconfig" ||
    key === "core.sshcommand" ||
    key === "core.hookspath" ||
    key === "core.editor" ||
    key === "core.askpass" ||
    key === "core.gitproxy" ||
    key === "core.fsmonitor" ||
    key === "core.pager" ||
    key === "diff.external" ||
    key === "alias" ||
    key.startsWith("alias.") ||
    key === "url" ||
    key.startsWith("url.") ||
    key === "remote" ||
    key.startsWith("remote.") ||
    key === "http" ||
    key.startsWith("http.") ||
    key === "gt" ||
    key.startsWith("gt.")
  );
}

function inspectGitConfigMutation(
  subArgs: readonly string[],
  inlineOverrides: InlineGitAuthorOverrides,
): void {
  let hasWriteFlag = false;
  let hasEditFlag = false;
  let endOfFlags = false;
  const positional: string[] = [];

  for (let i = 0; i < subArgs.length; i += 1) {
    const a = subArgs[i];
    if (!endOfFlags && a === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && a.startsWith("-")) {
      const flagName = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      if (GIT_CONFIG_READONLY_FLAGS.has(flagName)) {
        return;
      }
      if (GIT_CONFIG_WRITE_FLAGS.has(flagName)) {
        hasWriteFlag = true;
        if (flagName === "-e" || flagName === "--edit") {
          hasEditFlag = true;
        }
      }
      if (!a.includes("=") && GIT_CONFIG_FLAGS_WITH_VALUE.has(flagName)) {
        i += 1;
      }
      continue;
    }
    positional.push(a);
  }

  if (hasEditFlag) {
    inlineOverrides.mutatedConfigKeys = pushUniqueOverride(
      inlineOverrides.mutatedConfigKeys,
      "--edit",
    );
    return;
  }

  if (positional.length === 0) {
    return;
  }

  let keyIdx = 0;
  let isModernWriteSubcmd = false;
  const firstLower = positional[0].toLowerCase();
  if (firstLower === "get" || firstLower === "list") {
    return;
  }
  if (
    firstLower === "set" ||
    firstLower === "unset" ||
    firstLower === "remove-section" ||
    firstLower === "rename-section"
  ) {
    isModernWriteSubcmd = true;
    keyIdx = 1;
  } else if (firstLower === "edit") {
    inlineOverrides.mutatedConfigKeys = pushUniqueOverride(
      inlineOverrides.mutatedConfigKeys,
      "edit",
    );
    return;
  }

  const remaining = positional.slice(keyIdx);
  if (remaining.length === 0) {
    return;
  }
  const isWrite = hasWriteFlag || isModernWriteSubcmd || remaining.length >= 2;
  if (!isWrite) {
    return;
  }
  const key = remaining[0].trim().toLowerCase();
  if (isSensitiveGitIdentityConfigKey(key)) {
    inlineOverrides.mutatedConfigKeys = pushUniqueOverride(inlineOverrides.mutatedConfigKeys, key);
  }
}

const FORBIDDEN_GITEA_CONFIG_ENV_VARS = new Set([
  "PATH",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GITEA_CLI_CONFIG_DIR",
  "GITEA_CLI_DATA_DIR",
  "GITEA_CLI_REPO",
  "GITEA_SERVER_URL",
  "GITEA_INSTANCE_INSECURE",
  "GITEA_INSTANCE_SSH_HOST",
  "XDG_CONFIG_HOME",
  "TEA_CONFIG",
  "GITEA_TOKEN",
  "GITEA_CLI_TOKEN",
  "TEA_TOKEN",
  "TEAM_COLLAB_CRED_IPC_TOKEN",
  "TEAM_COLLAB_CRED_SOCK",
]);

function recordEnvAssignment(
  token: string,
  inlineOverrides: InlineGitAuthorOverrides,
  explicitHosts: string[],
): void {
  const eqIdx = token.indexOf("=");
  if (eqIdx <= 0) return;
  const key = token.slice(0, eqIdx);
  const val = token.slice(eqIdx + 1);
  if (key === "GIT_AUTHOR_NAME") inlineOverrides.authorName = val;
  else if (key === "GIT_AUTHOR_EMAIL") inlineOverrides.authorEmail = val;
  else if (key === "GIT_COMMITTER_NAME") inlineOverrides.committerName = val;
  else if (key === "GIT_COMMITTER_EMAIL") inlineOverrides.committerEmail = val;
  else if (
    key === "GIT_CONFIG" ||
    key.startsWith("GIT_CONFIG_") ||
    FORBIDDEN_GITEA_CONFIG_ENV_VARS.has(key)
  ) {
    inlineOverrides.forbiddenConfigEnvVars = pushUniqueOverride(
      inlineOverrides.forbiddenConfigEnvVars,
      key,
    );
  }
  if (key === "GITEA_INSTANCE_URL" || key === "GITEA_CLI_HOST" || key === "GITEA_SERVER_URL") {
    const host = normalizeHostnameToken(val);
    if (host && !explicitHosts.includes(host)) {
      explicitHosts.push(host);
    }
  }
}

function parseGitAuthorFlagValue(raw: string, inlineOverrides: InlineGitAuthorOverrides): void {
  const trimmed = raw.trim();
  const angleMatch = /^(.*?)<([^>]+)>$/.exec(trimmed);
  if (angleMatch) {
    const namePart = angleMatch[1].trim();
    const emailPart = angleMatch[2].trim();
    if (namePart) inlineOverrides.authorFlagName = namePart;
    if (emailPart) inlineOverrides.authorFlagEmail = emailPart;
    return;
  }
  if (trimmed.includes("@")) {
    inlineOverrides.authorFlagEmail = trimmed;
  } else if (trimmed) {
    inlineOverrides.authorFlagName = trimmed;
  }
}

function parseGitConfigOverrideArg(raw: string, inlineOverrides: InlineGitAuthorOverrides): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  const eqIdx = trimmed.indexOf("=");
  const key = (eqIdx > 0 ? trimmed.slice(0, eqIdx) : trimmed).trim().toLowerCase();
  if (eqIdx > 0 && key === "user.name") {
    const val = trimmed.slice(eqIdx + 1);
    inlineOverrides.configUserName = val;
    inlineOverrides.configUserNames = [...(inlineOverrides.configUserNames ?? []), val];
    return;
  }
  if (eqIdx > 0 && key === "user.email") {
    const val = trimmed.slice(eqIdx + 1);
    inlineOverrides.configUserEmail = val;
    inlineOverrides.configUserEmails = [...(inlineOverrides.configUserEmails ?? []), val];
    return;
  }
  inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
    inlineOverrides.forbiddenConfigOverrides,
    key || trimmed,
  );
}

function mergeProtectedGitWriteInspection(
  target: ProtectedGitWriteInspection,
  source: ProtectedGitWriteInspection,
): void {
  if (source.isProtected) target.isProtected = true;
  if (source.hasGitCommit) target.hasGitCommit = true;
  if (source.hasGitPush) target.hasGitPush = true;
  if (source.hasGtWrite) target.hasGtWrite = true;
  if (source.hasTeaWrite) target.hasTeaWrite = true;
  if (source.hasGhWrite) target.hasGhWrite = true;
  for (const dir of source.targetDirs) {
    if (!target.targetDirs.includes(dir)) target.targetDirs.push(dir);
  }
  for (const host of source.explicitHosts) {
    if (!target.explicitHosts.includes(host)) target.explicitHosts.push(host);
  }
  const {
    forbiddenConfigEnvVars: srcEnvVars,
    forbiddenConfigOverrides: srcOverrides,
    mutatedConfigKeys: srcMutatedKeys,
    directGiteaCliPaths: srcDirectGiteaCliPaths,
    configUserNames: srcConfigUserNames,
    configUserEmails: srcConfigUserEmails,
    ...scalarOverrides
  } = source.inlineOverrides;
  Object.assign(target.inlineOverrides, scalarOverrides);
  if (srcConfigUserNames) {
    target.inlineOverrides.configUserNames = [
      ...(target.inlineOverrides.configUserNames ?? []),
      ...srcConfigUserNames,
    ];
  }
  if (srcConfigUserEmails) {
    target.inlineOverrides.configUserEmails = [
      ...(target.inlineOverrides.configUserEmails ?? []),
      ...srcConfigUserEmails,
    ];
  }
  if (srcEnvVars) {
    for (const v of srcEnvVars) {
      target.inlineOverrides.forbiddenConfigEnvVars = pushUniqueOverride(
        target.inlineOverrides.forbiddenConfigEnvVars,
        v,
      );
    }
  }
  if (srcOverrides) {
    for (const v of srcOverrides) {
      target.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        target.inlineOverrides.forbiddenConfigOverrides,
        v,
      );
    }
  }
  if (srcMutatedKeys) {
    for (const v of srcMutatedKeys) {
      target.inlineOverrides.mutatedConfigKeys = pushUniqueOverride(
        target.inlineOverrides.mutatedConfigKeys,
        v,
      );
    }
  }
  if (srcDirectGiteaCliPaths) {
    for (const v of srcDirectGiteaCliPaths) {
      target.inlineOverrides.directGiteaCliPaths = pushUniqueOverride(
        target.inlineOverrides.directGiteaCliPaths,
        v,
      );
    }
  }
}

function isMutatingGtApiCommand(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--") break;
    if ((a === "-X" || a === "--method") && i + 1 < args.length) {
      const method = args[i + 1].trim().toUpperCase();
      if (method && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        return true;
      }
      i += 1;
      continue;
    }
    if (a.startsWith("--method=")) {
      const method = a.slice("--method=".length).trim().toUpperCase();
      if (method && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        return true;
      }
      continue;
    }
    if (
      a === "-f" ||
      a === "-F" ||
      a === "--field" ||
      a === "--raw-field" ||
      a === "--input" ||
      a.startsWith("--field=") ||
      a.startsWith("--raw-field=") ||
      a.startsWith("--input=")
    ) {
      return true;
    }
  }
  return false;
}

export function inspectProtectedGitWriteCommand(
  rawCommand: string,
  baseCwd?: string | null,
  depth = 0,
): ProtectedGitWriteInspection {
  const result: ProtectedGitWriteInspection = {
    isProtected: false,
    hasGitCommit: false,
    hasGitPush: false,
    hasGtWrite: false,
    hasTeaWrite: false,
    hasGhWrite: false,
    targetDirs: [],
    explicitHosts: [],
    inlineOverrides: {},
  };
  if (!rawCommand || depth > 5) {
    return result;
  }
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return result;
  }

  const { tokens, subshells } = tokenizeShell(trimmed);
  for (const sub of subshells) {
    mergeProtectedGitWriteInspection(
      result,
      inspectProtectedGitWriteCommand(sub, baseCwd, depth + 1),
    );
  }

  const segments: string[][] = [];
  let currentSeg: string[] = [];
  for (const tok of tokens) {
    if (tok.kind === "sep") {
      if (currentSeg.length > 0) {
        segments.push(currentSeg);
        currentSeg = [];
      }
    } else {
      currentSeg.push(tok.value);
    }
  }
  if (currentSeg.length > 0) {
    segments.push(currentSeg);
  }

  let currentDir: string | null = baseCwd?.trim() ? baseCwd.trim() : null;
  const pushTargetDir = (candidate: string | null) => {
    if (!candidate) return;
    if (!result.targetDirs.includes(candidate)) {
      result.targetDirs.push(candidate);
    }
  };
  const pushExplicitHost = (rawHost: string | null | undefined) => {
    const normalized = normalizeHostnameToken(rawHost);
    if (normalized && !result.explicitHosts.includes(normalized)) {
      result.explicitHosts.push(normalized);
    }
  };

  for (const seg of segments) {
    for (const tok of seg) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        recordEnvAssignment(tok, result.inlineOverrides, result.explicitHosts);
      }
    }

    const unwrapped = unwrapCommandPrefix(seg, depth);
    if (unwrapped.matchedRecursive) {
      result.isProtected = true;
      // Also inspect any recursive split-string payload for details
      for (let i = 0; i < seg.length; i += 1) {
        if ((seg[i] === "-S" || seg[i] === "--split-string") && i + 1 < seg.length) {
          mergeProtectedGitWriteInspection(
            result,
            inspectProtectedGitWriteCommand(seg[i + 1], currentDir, depth + 1),
          );
        } else if (seg[i].startsWith("--split-string=")) {
          mergeProtectedGitWriteInspection(
            result,
            inspectProtectedGitWriteCommand(
              seg[i].slice("--split-string=".length),
              currentDir,
              depth + 1,
            ),
          );
        } else if (seg[i].startsWith("-S") && seg[i].length > 2) {
          mergeProtectedGitWriteInspection(
            result,
            inspectProtectedGitWriteCommand(seg[i].slice(2), currentDir, depth + 1),
          );
        }
      }
      continue;
    }
    if (unwrapped.skipSegment || unwrapped.nextIdx >= seg.length) {
      continue;
    }

    const idx = unwrapped.nextIdx;
    const rawCmd = seg[idx];
    const bin = path.posix.basename(rawCmd.replaceAll("\\", "/")).toLowerCase();
    const args = seg.slice(idx + 1);

    if (bin === "export") {
      for (const a of args) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
          recordEnvAssignment(a, result.inlineOverrides, result.explicitHosts);
        }
      }
      continue;
    }

    if (bin === "cd") {
      const target = args.find((a) => !a.startsWith("-")) ?? null;
      if (target && target !== "-") {
        if (path.isAbsolute(target)) {
          currentDir = path.resolve(target);
        } else if (currentDir) {
          currentDir = path.resolve(currentDir, target);
        } else {
          currentDir = target;
        }
      }
      continue;
    }

    if (bin === "eval") {
      const innerEval = args.filter((a) => a !== "--").join(" ");
      if (innerEval) {
        mergeProtectedGitWriteInspection(
          result,
          inspectProtectedGitWriteCommand(innerEval, currentDir, depth + 1),
        );
      }
      continue;
    }

    if (SHELL_WRAPPERS.has(bin)) {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (a === "--") break;
        if ((a === "-o" || a === "+o" || a === "-O" || a === "+O") && i + 1 < args.length) {
          i += 1;
          continue;
        }
        if ((a === "--command" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) && i + 1 < args.length) {
          mergeProtectedGitWriteInspection(
            result,
            inspectProtectedGitWriteCommand(args[i + 1], currentDir, depth + 1),
          );
          break;
        }
      }
      continue;
    }

    if (bin === "git") {
      let subcmd: string | null = null;
      let subcmdIdx = -1;
      let gitDirForCmd: string | null = currentDir;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (a === "-C" && i + 1 < args.length) {
          const dirArg = args[i + 1];
          if (path.isAbsolute(dirArg)) {
            gitDirForCmd = path.resolve(dirArg);
          } else if (gitDirForCmd) {
            gitDirForCmd = path.resolve(gitDirForCmd, dirArg);
          } else {
            gitDirForCmd = dirArg;
          }
          i += 1;
          continue;
        }
        if (a.startsWith("-C") && a.length > 2) {
          const dirArg = a.slice(2);
          if (path.isAbsolute(dirArg)) {
            gitDirForCmd = path.resolve(dirArg);
          } else if (gitDirForCmd) {
            gitDirForCmd = path.resolve(gitDirForCmd, dirArg);
          } else {
            gitDirForCmd = dirArg;
          }
          continue;
        }
        if (a === "-c" && i + 1 < args.length) {
          parseGitConfigOverrideArg(args[i + 1], result.inlineOverrides);
          i += 1;
          continue;
        }
        if (a.startsWith("-c") && a.length > 2) {
          parseGitConfigOverrideArg(a.slice(2), result.inlineOverrides);
          continue;
        }
        if (a === "--config-env" && i + 1 < args.length) {
          result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
            result.inlineOverrides.forbiddenConfigOverrides,
            `--config-env=${args[i + 1]}`,
          );
          i += 1;
          continue;
        }
        if (a.startsWith("--config-env=")) {
          result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
            result.inlineOverrides.forbiddenConfigOverrides,
            a,
          );
          continue;
        }
        if (a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
          const overrideVal = i + 1 < args.length ? `${a}=${args[i + 1]}` : a;
          result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
            result.inlineOverrides.forbiddenConfigOverrides,
            overrideVal,
          );
          if (i + 1 < args.length) {
            i += 1;
          }
          continue;
        }
        if (a === "--exec-path") {
          const nextTok = i + 1 < args.length ? args[i + 1] : null;
          const isNextSubcmdOrFlag =
            nextTok !== null &&
            (nextTok === "commit" ||
              nextTok === "push" ||
              nextTok === "config" ||
              nextTok.startsWith("-"));
          const overrideVal = nextTok && !isNextSubcmdOrFlag ? `${a}=${nextTok}` : a;
          result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
            result.inlineOverrides.forbiddenConfigOverrides,
            overrideVal,
          );
          if (nextTok && !isNextSubcmdOrFlag) {
            i += 1;
          }
          continue;
        }
        if (
          a.startsWith("--git-dir=") ||
          a.startsWith("--work-tree=") ||
          a.startsWith("--exec-path=") ||
          a.startsWith("--namespace=")
        ) {
          result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
            result.inlineOverrides.forbiddenConfigOverrides,
            a,
          );
          continue;
        }
        if (GIT_FLAGS_WITH_VALUE.has(a)) {
          i += 1;
          continue;
        }
        if (a.startsWith("-")) {
          continue;
        }
        subcmd = a.toLowerCase();
        subcmdIdx = i;
        break;
      }
      if (subcmd === "config") {
        const subArgs = subcmdIdx >= 0 ? args.slice(subcmdIdx + 1) : [];
        inspectGitConfigMutation(subArgs, result.inlineOverrides);
      } else if (subcmd === "commit" || subcmd === "push") {
        result.isProtected = true;
        if (subcmd === "commit") result.hasGitCommit = true;
        if (subcmd === "push") result.hasGitPush = true;
        pushTargetDir(gitDirForCmd);
        const subArgs = subcmdIdx >= 0 ? args.slice(subcmdIdx + 1) : [];
        if (subcmd === "commit") {
          for (let j = 0; j < subArgs.length; j += 1) {
            const sa = subArgs[j];
            if (sa === "--author" && j + 1 < subArgs.length) {
              parseGitAuthorFlagValue(subArgs[j + 1], result.inlineOverrides);
              j += 1;
            } else if (sa.startsWith("--author=")) {
              parseGitAuthorFlagValue(sa.slice("--author=".length), result.inlineOverrides);
            }
          }
        } else if (subcmd === "push") {
          for (const sa of subArgs) {
            if (sa.startsWith("-")) continue;
            if (sa.includes("://") || /^[^@\s/:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}:/.test(sa)) {
              pushExplicitHost(sa);
            }
          }
        }
      }
      continue;
    }

    if (bin === "gh" || bin === "gt" || bin === "tea") {
      let valueFlags: ReadonlySet<string>;
      if (bin === "gt") {
        valueFlags = GT_FLAGS_WITH_VALUE;
      } else if (bin === "tea") {
        valueFlags = TEA_FLAGS_WITH_VALUE;
      } else {
        valueFlags = GH_FLAGS_WITH_VALUE;
      }
      const positional: string[] = [];
      let endOfFlags = false;
      let hasForbiddenGiteaConfigFlag = false;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (!endOfFlags && a === "--") {
          endOfFlags = true;
          continue;
        }
        if (!endOfFlags) {
          if ((bin === "gt" || bin === "tea") && a === "--config") {
            hasForbiddenGiteaConfigFlag = true;
            if (i + 1 < args.length) {
              i += 1;
            }
            continue;
          }
          if ((bin === "gt" || bin === "tea") && a.startsWith("--config=")) {
            hasForbiddenGiteaConfigFlag = true;
            continue;
          }
          if (
            (a === "--host" || a === "--hostname" || a === "-R" || a === "--repo") &&
            i + 1 < args.length
          ) {
            pushExplicitHost(args[i + 1]);
            i += 1;
            continue;
          }
          if (a.startsWith("--host=")) {
            pushExplicitHost(a.slice("--host=".length));
            continue;
          }
          if (a.startsWith("--hostname=")) {
            pushExplicitHost(a.slice("--hostname=".length));
            continue;
          }
          if (a.startsWith("--repo=")) {
            pushExplicitHost(a.slice("--repo=".length));
            continue;
          }
          if (a.startsWith("-R") && a.length > 2) {
            pushExplicitHost(a.slice(2).replace(/^=/, ""));
            continue;
          }
          if (valueFlags.has(a)) {
            i += 1;
            continue;
          }
          if (/^-[a-zA-Z]{2,}$/.test(a)) {
            for (let k = 1; k < a.length; k += 1) {
              if (valueFlags.has(`-${a[k]}`)) {
                if (k === a.length - 1) {
                  i += 1;
                }
                break;
              }
            }
            continue;
          }
          if (a.startsWith("-")) {
            continue;
          }
        }
        positional.push(a.toLowerCase());
      }
      if (bin === "gt") {
        const sub0 = positional[0] ?? "";
        const sub1 = positional[1] ?? "";
        const isWrite =
          Boolean(GT_WRITE_SUBCOMMANDS[sub0]?.has(sub1)) ||
          (sub0 === "api" && isMutatingGtApiCommand(args));
        if (isWrite) {
          result.isProtected = true;
          result.hasGtWrite = true;
          pushTargetDir(currentDir);
          if (hasForbiddenGiteaConfigFlag) {
            result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
              result.inlineOverrides.forbiddenConfigOverrides,
              "gt --config",
            );
          }
          if (rawCmd.includes("/") || rawCmd.includes("\\")) {
            result.inlineOverrides.directGiteaCliPaths = pushUniqueOverride(
              result.inlineOverrides.directGiteaCliPaths,
              rawCmd,
            );
          }
          if (unwrapped.usedCommandP) {
            result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
              result.inlineOverrides.forbiddenConfigOverrides,
              "command -p gt",
            );
          }
        }
      } else if (bin === "tea") {
        const sub0 = positional[0] ?? "";
        const sub1 = positional[1] ?? "";
        const isWrite = sub0 === "comment" || Boolean(TEA_WRITE_SUBCOMMANDS[sub0]?.has(sub1));
        if (isWrite) {
          result.isProtected = true;
          result.hasTeaWrite = true;
          pushTargetDir(currentDir);
          if (hasForbiddenGiteaConfigFlag) {
            result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
              result.inlineOverrides.forbiddenConfigOverrides,
              "tea --config",
            );
          }
          if (rawCmd.includes("/") || rawCmd.includes("\\")) {
            result.inlineOverrides.directGiteaCliPaths = pushUniqueOverride(
              result.inlineOverrides.directGiteaCliPaths,
              rawCmd,
            );
          }
          if (unwrapped.usedCommandP) {
            result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
              result.inlineOverrides.forbiddenConfigOverrides,
              "command -p tea",
            );
          }
        }
      } else if (positional.length >= 2 && positional[0] === "pr" && positional[1] === "create") {
        result.isProtected = true;
        result.hasGhWrite = true;
        pushTargetDir(currentDir);
      }
    }
  }

  return result;
}

export function isProtectedGitWriteCommand(rawCommand: string, depth = 0): boolean {
  return inspectProtectedGitWriteCommand(rawCommand, undefined, depth).isProtected;
}

export function extractCommandFromPermissionRequest(request: PermissionRequestType): string | null {
  if (!request) return null;
  if (request.detail?.type === "shell" && typeof request.detail.command === "string") {
    return request.detail.command;
  }
  const input = request.input;
  if (typeof input === "string") {
    return input;
  }
  if (input && typeof input === "object") {
    if (typeof input.command === "string") {
      return input.command;
    }
    if (Array.isArray(input.command)) {
      const parts = input.command.filter((item): item is string => typeof item === "string");
      if (parts.length > 0) {
        const bin = path.posix.basename(parts[0]).toLowerCase();
        if (SHELL_WRAPPERS.has(bin)) {
          const cIdx = parts.findIndex(
            (p, idx) => idx > 0 && (p === "--command" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(p)),
          );
          if (cIdx >= 0 && parts[cIdx + 1]) {
            return parts[cIdx + 1];
          }
        }
        return parts
          .map((part) =>
            /\s|["'$`;&|><]/.test(part) ? `'${part.replaceAll("'", "'\\''")}'` : part,
          )
          .join(" ");
      }
    }
    if (typeof input.cmd === "string") {
      return input.cmd;
    }
  }
  return null;
}

function isUnattendedWorkflowSignal(params: {
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
  title?: string | null;
  branchName?: string | null;
}): boolean {
  const { metadata, labels, title, branchName } = params;
  if (labels) {
    if (
      labels["paseo.unattended"] === "1" ||
      labels["paseo.workflow.unattended"] === "1" ||
      labels["paseo.workflow"] === "gitea-workflow"
    ) {
      return true;
    }
    for (const key of Object.keys(labels)) {
      if (key.startsWith("gitea.") || key.startsWith("gitea-workflow")) {
        return true;
      }
    }
  }
  if (metadata) {
    if (metadata.unattended === true || metadata["gitea-workflow"] !== undefined) {
      return true;
    }
    for (const key of Object.keys(metadata)) {
      if (
        key.startsWith("gitea.") ||
        key.startsWith("gitea-workflow") ||
        key.startsWith("paseo.workflow")
      ) {
        return true;
      }
    }
  }
  if (title && /^Workflow\s+/i.test(title.trim())) {
    return true;
  }
  if (branchName && /^gitea-workflow\//i.test(branchName.trim())) {
    return true;
  }
  return false;
}

function extractAssigneeHints(params: {
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
  title?: string | null;
  branchName?: string | null;
}): string[] {
  const hints: string[] = [];
  const collectFromRecord = (rec?: Record<string, unknown> | null) => {
    if (!rec) return;
    const candidateKeys = [
      "assignee",
      "assigneeEmail",
      "assigneeUsername",
      "gitea.assignee",
      "gitea.issue.assignee",
      "issueAssignee",
    ];
    for (const key of candidateKeys) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        hints.push(val.trim());
      } else if (val && typeof val === "object") {
        const obj = val as Record<string, unknown>;
        for (const subKey of ["login", "username", "email", "id"]) {
          if (typeof obj[subKey] === "string" && (obj[subKey] as string).trim()) {
            hints.push((obj[subKey] as string).trim());
          }
        }
      }
    }
  };
  collectFromRecord(metadataRecord(params.metadata));
  collectFromRecord(metadataRecord(params.labels));

  for (const text of [params.title, params.branchName]) {
    if (!text) continue;
    const mentionMatches = text.matchAll(/@([a-zA-Z0-9._-]+)/g);
    for (const m of mentionMatches) {
      if (m[1]) hints.push(m[1]);
    }
    const kvMatches = text.matchAll(/assignee[:=]([a-zA-Z0-9._@-]+)/gi);
    for (const m of kvMatches) {
      if (m[1]) hints.push(m[1]);
    }
  }
  return hints;
}

function metadataRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asNonEmptyString(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function extractParentAgentId(
  ...sources: Array<
    | {
        parentAgentId?: unknown;
        callerAgentId?: unknown;
        labels?: Readonly<Record<string, string>> | null;
      }
    | null
    | undefined
  >
): string | null {
  for (const src of sources) {
    if (!src) continue;
    const direct =
      asNonEmptyString(src.parentAgentId) ??
      asNonEmptyString(src.callerAgentId) ??
      asNonEmptyString(src.labels?.["paseo.parent-agent-id"]);
    if (direct) {
      return direct;
    }
  }
  return null;
}

function isAgentNotFoundError(err: unknown): boolean {
  if (!err) return false;
  let msg = "";
  if (err instanceof Error) {
    msg = err.message;
  } else if (typeof err === "string") {
    msg = err;
  } else if (
    typeof err === "object" &&
    "message" in err &&
    typeof (err as { message?: unknown }).message === "string"
  ) {
    msg = (err as { message: string }).message;
  } else {
    msg = String(err);
  }
  if (/agent not found/i.test(msg)) {
    return true;
  }
  if (typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && /not_found|agent_not_found/i.test(code)) {
      return true;
    }
  }
  return false;
}

function extractOptionalLabels(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const labels: Record<string, string> = {};
  let hasEntries = false;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") {
      labels[key] = value;
      hasEntries = true;
    }
  }
  return hasEntries ? labels : undefined;
}

function matchMemberByHints(
  hints: readonly string[],
  roster: readonly TeamMemberProfile[],
): TeamMemberProfile | null {
  if (hints.length === 0) return null;
  const enabledMembers = roster.filter((m) => m.enabled !== false);
  for (const rawHint of hints) {
    const h = rawHint.trim().toLowerCase();
    if (!h) continue;
    const found = enabledMembers.find(
      (m) =>
        m.id.toLowerCase() === h ||
        m.email.toLowerCase() === h ||
        (m.gitUsername && m.gitUsername.toLowerCase() === h) ||
        (m.giteaUsername && m.giteaUsername.toLowerCase() === h) ||
        (m.githubUsername && m.githubUsername.toLowerCase() === h),
    );
    if (found) return found;
  }
  return null;
}

function buildUnclaimedGuardSystemPrompt(reason: "unclaimed" | "shared_main_checkout"): string {
  if (reason === "shared_main_checkout") {
    return [
      "[Team Collab Guard] 当前工作区位于多人共享的本地 Git 主检出目录（Main Checkout），策略已禁止在主目录直接提交或推送。",
      "严禁执行 `git commit`、`git push`、`gh pr create`、`gt pr create` 或 `tea pr create`。",
      "如需提交代码，请创建独立的 Git Worktree 工作区并认领成员身份，或在插件设置中显式开启 allowSharedLocalCheckoutCommit。",
    ].join("\n");
  }
  return [
    "[Team Collab Guard] 当前工作区尚未认领团队成员身份（Unclaimed）。",
    "在完成身份绑定前，严禁执行 `git commit`、`git push`、`gh pr create`、`gt pr create` 或 `tea pr create`（只读命令如 `git status`、`git diff`、`git log` 可正常执行）。",
    "请提示用户先在界面右上角成员选择器、输入框身份胶囊，或输入 `/iam <memberId>` 绑定归属成员后再执行提交与推送。",
  ].join("\n");
}

function buildMigratedGuardSystemPrompt(migratedTo: MigratedToMetadata): string {
  return [
    `[Team Collab Guard] 当前工作区已迁出至主机「${migratedTo.targetHostLabel}」的分支 \`${migratedTo.targetBranch}\`（工作区 ${migratedTo.targetWorkspaceId}），当前本地副本处于只读锁定态。`,
    "严禁执行 `git commit`、`git push`、`gh pr create`、`gt pr create` 或 `tea pr create`。",
    "请前往目标主机继续开发；若目标主机已失联，可先在 Handoff 面板执行「强制本地解锁」后再恢复本地提交。",
  ].join("\n");
}

function buildMigratedPermissionDenyMessage(migratedTo: MigratedToMetadata): string {
  return `Team Collab 已拦截该操作：当前工作区已迁出至主机「${migratedTo.targetHostLabel}」（分支 ${migratedTo.targetBranch}），本地已锁定为只读态。请前往目标主机工作区继续操作，或在 Handoff 面板点击「强制本地解锁」恢复本地开发。`;
}

function buildPermissionDenyMessage(reason: "unclaimed" | "shared_main_checkout"): string {
  if (reason === "shared_main_checkout") {
    return "Team Collab 已拦截该操作：当前目录为多人共享的 Git 主检出目录（非独立 Worktree），禁止直接执行 git commit / push 或创建 PR。请切换到独立 Worktree 工作区后操作。";
  }
  return "Team Collab 已拦截该操作：当前工作区尚未认领成员身份，禁止执行 git commit / push 或创建 PR。请先在界面右上角、输入框身份胶囊或输入 `/iam <memberId>` 认领工作区归属人。";
}

function stripShimDirsFromPath(env: Record<string, string>, dataDir: string): void {
  if (typeof env.PATH === "string" && env.PATH.length > 0) {
    const rawShimsRoot = path.resolve(dataDir, "shims");
    const normShimsRoot = normalizeFsPath(rawShimsRoot);
    const cleaned = env.PATH.split(path.delimiter)
      .filter(Boolean)
      .filter((entry) => {
        const resolved = path.resolve(entry);
        const normalized = normalizeFsPath(entry);
        if (
          resolved === rawShimsRoot ||
          resolved.startsWith(rawShimsRoot + path.sep) ||
          normalized === normShimsRoot ||
          normalized.startsWith(normShimsRoot + path.sep)
        ) {
          return false;
        }
        return true;
      });
    env.PATH = cleaned.join(path.delimiter);
  }
}

function isPathInsideDir(candidate: string, parentDir: string): boolean {
  const rawParent = path.resolve(parentDir);
  const normParent = normalizeFsPath(rawParent);
  const resolved = path.resolve(candidate);
  const normalized = normalizeFsPath(candidate);
  return (
    resolved === rawParent ||
    resolved.startsWith(rawParent + path.sep) ||
    normalized === normParent ||
    normalized.startsWith(normParent + path.sep)
  );
}

function restoreZdotdirFromEnv(env: Record<string, string>, dataDir: string): void {
  const wrapperDir = path.resolve(dataDir, "zdotdir");
  const currentZdotdir = env.ZDOTDIR;
  const userZdotdir = env.TEAM_COLLAB_USER_ZDOTDIR;
  const origZdotdir = env.TEAM_COLLAB_ORIG_ZDOTDIR;
  if (typeof currentZdotdir === "string" && isPathInsideDir(currentZdotdir, wrapperDir)) {
    if (typeof userZdotdir === "string" && userZdotdir.trim()) {
      env.ZDOTDIR = userZdotdir;
    } else if (typeof origZdotdir === "string" && origZdotdir.trim()) {
      env.ZDOTDIR = origZdotdir;
    } else {
      delete env.ZDOTDIR;
    }
  }
  delete env.TEAM_COLLAB_ORIG_ZDOTDIR;
  delete env.TEAM_COLLAB_USER_ZDOTDIR;
}

export function applyGiteaShimToEnv(
  env: Record<string, string>,
  dataDir: string,
  shimDir: string | null | undefined,
  zdotdir?: string | null,
): void {
  if (!shimDir) {
    return;
  }
  const resolvedShimDir = path.resolve(shimDir);
  const basePath = env.PATH || process.env.PATH || "";
  const parts = basePath.split(path.delimiter).filter(Boolean);
  env.PATH = [resolvedShimDir, ...parts.filter((p) => path.resolve(p) !== resolvedShimDir)].join(
    path.delimiter,
  );
  env.TEAM_COLLAB_SHIM_DIR = resolvedShimDir;
  if (zdotdir) {
    const resolvedWrapper = path.resolve(zdotdir);
    const managedRoot = path.resolve(dataDir, "zdotdir");
    const existingZdotdir = env.ZDOTDIR ?? process.env.ZDOTDIR;
    if (
      typeof existingZdotdir === "string" &&
      existingZdotdir.trim() &&
      !isPathInsideDir(existingZdotdir, managedRoot) &&
      !isPathInsideDir(existingZdotdir, resolvedWrapper)
    ) {
      env.TEAM_COLLAB_ORIG_ZDOTDIR = existingZdotdir;
    }
    env.ZDOTDIR = resolvedWrapper;
  }
}

export function stripGiteaAndCredEnv(
  env: Record<string, string>,
  dataDir: string,
  options?: { stripGitSshCommand?: boolean },
): void {
  for (const key of GITEA_AND_CRED_ENV_KEYS) {
    delete env[key];
  }
  if (options?.stripGitSshCommand) {
    delete env.GIT_SSH_COMMAND;
  }
  stripShimDirsFromPath(env, dataDir);
  restoreZdotdirFromEnv(env, dataDir);
}

function stripManagedSessionEnv(env: Record<string, string>, dataDir: string): void {
  for (const key of MANAGED_SESSION_ENV_KEYS) {
    delete env[key];
  }
  stripShimDirsFromPath(env, dataDir);
  restoreZdotdirFromEnv(env, dataDir);
}

interface CachedWorkspaceEntry {
  workspaceId: string;
  cwd: string;
  normalizedCwd: string;
  owner: WorkspaceOwnerMetadata | null;
  pendingTeam: PendingTeamMetadata | null;
  migratedTo: MigratedToMetadata | null;
  name?: string | null;
}

interface LockContextState {
  projectKeys: Set<string>;
  workspaceKeys: Set<string>;
}

export interface PermissionBlockedAuditInfo {
  requestId: string;
  agentId: string;
  workspaceId: string | null;
  ownerId: string | null;
  ownerName: string | null;
  command: string;
  denyReason: PermissionGuardDenyReason;
}

export interface AttributionGuardOptions {
  secretStore: SecretStore;
  gitConfigurator: GitConfigurator;
  getPolicies: () => TeamCollabPolicies;
  getSettingsMembers: () => readonly TeamMemberProfile[];
  onKnownRepoDirectory?: (cwd: string) => void;
  onPermissionBlocked?: (info: PermissionBlockedAuditInfo) => void;
  resolveManagedBotActor?: (params: {
    agentId: string;
    metadata?: Readonly<Record<string, unknown>> | null;
    cwd?: string | null;
  }) => ManagedBotPermissionActorInfo | null;
  giteaStrictHosts?: readonly string[];
  giteaLeaseVerifier?: GiteaLeaseVerifier;
  hubLeaseBroker?: HubLeaseBroker;
  giteaUdsServer?: GiteaUdsServer;
  getHostId?: () => string;
  getHubUrl?: () => string | null;
  gitLeaseOpenTimeoutMs?: number;
  interruptWaitTimeoutMs?: number;
  interruptPollIntervalMs?: number;
}

export interface HandoffWorkspaceInput {
  workspaceId: string;
  targetKind: HandoffTargetKind;
  targetMemberId?: string | null;
  targetTeamId?: string | null;
  status: PendingTeamHandoffStatus;
  handoffId: string;
  fromOwnerId?: string | null;
  fromOwnerName?: string | null;
  fromTeamId?: string | null;
  actorMemberId?: string | null;
  handoffFromMemberId?: string | null;
  confirmed?: boolean;
  expectedHandoffId?: string | null;
  currentHandoffId?: string | null;
  interruptRunning?: boolean;
  assignedAt?: string;
}

export interface HandoffWorkspaceResult {
  ok: boolean;
  workspaceId: string;
  workspaceCwd: string;
  previousOwner: WorkspaceOwnerMetadata | null;
  previousPendingTeam: PendingTeamMetadata | null;
  owner: WorkspaceOwnerMetadata | null;
  pendingTeam: PendingTeamMetadata | null;
  gitConfigured: boolean;
  isWorktree: boolean;
  blockedByRunningAgents: HandoffBlockedRunningAgent[];
  conflict: HandoffConflictInfo | null;
}

export interface ClaimWorkspaceHandoffInput {
  workspaceId: string;
  memberId: string;
  handoffId?: string;
  expectedHandoffId?: string | null;
  currentHandoffId?: string | null;
  assignedAt?: string;
}

export interface ClaimWorkspaceHandoffResult {
  claimed: boolean;
  workspaceId: string;
  workspaceCwd: string;
  previousOwner: WorkspaceOwnerMetadata | null;
  previousPendingTeam: PendingTeamMetadata | null;
  owner: WorkspaceOwnerMetadata | null;
  pendingTeam: PendingTeamMetadata | null;
  gitConfigured: boolean;
  isWorktree: boolean;
  conflict: HandoffConflictInfo | null;
}

const DEFAULT_INTERRUPT_WAIT_TIMEOUT_MS = 5_000;
const DEFAULT_INTERRUPT_POLL_INTERVAL_MS = 50;
const DEFAULT_GIT_LEASE_OPEN_TIMEOUT_MS = 1_500;

export function mapLatestGitLeaseStatusCode(
  latest: { status?: string; code?: string } | null | undefined,
): string {
  if (!latest) {
    return "LEASE_MISSING";
  }
  if (latest.status === "pending_approval") {
    return "LEASE_PENDING_APPROVAL";
  }
  if (latest.status === "expired") {
    return "LEASE_EXPIRED";
  }
  if (latest.status === "revoked") {
    return "LEASE_REVOKED";
  }
  return latest.code ?? "LEASE_MISSING";
}

export function formatGitLeaseResultAuthPrompt(params: {
  result: GitLeaseResult;
  memberId: string;
  workspaceOwnerId: string | null;
  repoSlug: string | null;
  targetHost: string;
  hubUrlFallback: string | null;
  nowMs?: number;
}): string | null {
  const { result, memberId, workspaceOwnerId, repoSlug, targetHost, hubUrlFallback, nowMs } =
    params;
  if (result.status === "active") {
    return null;
  }
  if (result.status === "pending_approval") {
    return formatGiteaLeaseAuthPrompt({
      code: "LEASE_PENDING_APPROVAL",
      memberId,
      workspaceOwnerId,
      repoSlug,
      targetHost,
      hubUrl: result.hubUrl ?? hubUrlFallback,
      approvalId: result.approvalId,
      approvalExpiresAt: result.approvalExpiresAt,
      expiresAt: result.expiresAt,
      ttlSec: result.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
      ...(nowMs !== undefined ? { nowMs } : {}),
    }).message;
  }
  if (result.status === "expired") {
    return formatGiteaLeaseAuthPrompt({
      code: result.code === "APPROVAL_EXPIRED" ? "APPROVAL_EXPIRED" : "LEASE_EXPIRED",
      memberId,
      workspaceOwnerId,
      repoSlug,
      targetHost,
      hubUrl: result.hubUrl ?? hubUrlFallback,
      ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
      ...(nowMs !== undefined ? { nowMs } : {}),
      detail: result.message,
    }).message;
  }
  if (result.status === "revoked") {
    return formatGiteaLeaseAuthPrompt({
      code: "LEASE_REVOKED",
      memberId,
      workspaceOwnerId,
      repoSlug,
      targetHost,
      hubUrl: result.hubUrl ?? hubUrlFallback,
      ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
      ...(nowMs !== undefined ? { nowMs } : {}),
      detail: result.message,
    }).message;
  }

  let code = "LEASE_MISSING";
  let hubUrl = hubUrlFallback;
  let approvalId: string | undefined;
  let detail: string | undefined;

  if (result.status === "standalone") {
    code = "LEASE_MISSING";
    detail = result.reason;
  } else if (result.status === "cluster_mode_required") {
    code = result.code;
  } else {
    code = result.code ?? "LEASE_MISSING";
    hubUrl = result.hubUrl ?? hubUrlFallback;
    approvalId = result.approvalId;
    detail = result.message;
  }

  return formatGiteaLeaseAuthPrompt({
    code,
    memberId,
    workspaceOwnerId,
    repoSlug,
    targetHost,
    hubUrl,
    approvalId,
    ttlSec: DEFAULT_GIT_LEASE_TTL_SEC,
    detail,
  }).message;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class AttributionGuard {
  private readonly secretStore: SecretStore;
  private readonly gitConfigurator: GitConfigurator;
  private readonly getPolicies: () => TeamCollabPolicies;
  private readonly getSettingsMembers: () => readonly TeamMemberProfile[];
  private readonly onKnownRepoDirectory?: (cwd: string) => void;
  private readonly onPermissionBlocked?: (info: PermissionBlockedAuditInfo) => void;
  private readonly resolveManagedBotActor?: AttributionGuardOptions["resolveManagedBotActor"];
  private readonly giteaStrictHosts: ReadonlySet<string>;
  private readonly giteaLeaseVerifier?: GiteaLeaseVerifier;
  private readonly hubLeaseBroker?: HubLeaseBroker;
  private readonly giteaUdsServer?: GiteaUdsServer;
  private readonly getHostId: () => string;
  private readonly getHubUrl: () => string | null;
  private readonly gitLeaseOpenTimeoutMs: number;
  private readonly interruptWaitTimeoutMs: number;
  private readonly interruptPollIntervalMs: number;

  private readonly workspaceById = new Map<string, CachedWorkspaceEntry>();
  private readonly workspaceIdsByCwd = new Map<string, Set<string>>();
  private readonly negativeCwdCache = new Map<string, number>();
  private inFlightWorkspaceSync: Promise<void> | null = null;
  private inFlightWorkspaceSyncWithLabels = false;
  private readonly agentOwnerById = new Map<string, WorkspaceOwnerMetadata | null>();
  private readonly agentLabelsById = new Map<string, Record<string, string>>();
  private readonly explicitlyClearedAgentIds = new Set<string>();
  private readonly pendingReloadAgentIds = new Set<string>();
  private readonly goneAgentIds = new Set<string>();
  private readonly ownerWritebackStates = new Map<string, { signature: string; token: number }>();
  private ownerWritebackSeq = 0;
  private readonly projectMutationLanes = new Map<string, Promise<unknown>>();
  private readonly workspaceMutationLanes = new Map<string, Promise<unknown>>();
  private readonly lockContextStorage = new AsyncLocalStorage<LockContextState>();
  private readonly lastCommittedHandoffIdByWorkspace = new Map<string, string>();
  private readonly gitInspectCache = new Map<
    string,
    { expiresAt: number; isGitRepo: boolean; isWorktree: boolean }
  >();

  constructor(options: AttributionGuardOptions) {
    this.secretStore = options.secretStore;
    this.gitConfigurator = options.gitConfigurator;
    this.getPolicies = options.getPolicies;
    this.getSettingsMembers = options.getSettingsMembers;
    this.onKnownRepoDirectory = options.onKnownRepoDirectory;
    this.onPermissionBlocked = options.onPermissionBlocked;
    this.resolveManagedBotActor = options.resolveManagedBotActor;
    const strictHosts = (options.giteaStrictHosts ?? [DEFAULT_GITEA_STRICT_HOST])
      .map((h) => h.trim().toLowerCase().replace(/:\d+$/, ""))
      .filter(Boolean);
    this.giteaStrictHosts = new Set(
      strictHosts.length > 0 ? strictHosts : [DEFAULT_GITEA_STRICT_HOST],
    );
    this.giteaLeaseVerifier = options.giteaLeaseVerifier;
    this.hubLeaseBroker = options.hubLeaseBroker;
    this.giteaUdsServer = options.giteaUdsServer;
    this.getHostId = options.getHostId ?? (() => "local");
    this.getHubUrl = options.getHubUrl ?? (() => null);
    this.gitLeaseOpenTimeoutMs = Math.max(
      50,
      options.gitLeaseOpenTimeoutMs ?? DEFAULT_GIT_LEASE_OPEN_TIMEOUT_MS,
    );
    this.interruptWaitTimeoutMs =
      options.interruptWaitTimeoutMs ?? DEFAULT_INTERRUPT_WAIT_TIMEOUT_MS;
    this.interruptPollIntervalMs =
      options.interruptPollIntervalMs ?? DEFAULT_INTERRUPT_POLL_INTERVAL_MS;
  }

  async resolveWorkspaceOwnerForSession(
    workspaceId: string | null | undefined,
    cwd: string | null | undefined,
    paseo: PaseoApiType | null | undefined,
  ): Promise<{ found: boolean; owner: WorkspaceOwnerMetadata | null }> {
    let entry: CachedWorkspaceEntry | null = null;
    if (cwd) {
      entry = await this.lookupWorkspaceByCwd(cwd, paseo, { preferCurrentSnapshot: true });
    }
    if (!entry && workspaceId) {
      entry = await this.lookupWorkspaceById(workspaceId, paseo, { preferCurrentSnapshot: true });
    }
    if (!entry) {
      return { found: false, owner: null };
    }
    return { found: true, owner: entry.owner };
  }

  private async acquireLane<T>(
    lanes: Map<string, Promise<unknown>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = lanes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    lanes.set(key, queued);

    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (lanes.get(key) === queued) {
        lanes.delete(key);
      }
    }
  }

  /** Acquires a project-level mutex lane. Must never be acquired inside a workspace lock (partial order: project -> workspace). */
  async runProjectMutation<T>(projectLockKey: string, fn: () => Promise<T>): Promise<T> {
    const key = projectLockKey.trim() || "project:__default__";
    const currentCtx = this.lockContextStorage.getStore();
    if (currentCtx && currentCtx.workspaceKeys.size > 0) {
      throw new Error(
        `Lock order violation: cannot acquire project lock '${key}' while holding workspace lock(s)`,
      );
    }
    if (currentCtx?.projectKeys.has(key)) {
      return fn();
    }
    return this.acquireLane(this.projectMutationLanes, key, () => {
      const nextCtx: LockContextState = {
        projectKeys: new Set([...(currentCtx?.projectKeys ?? []), key]),
        workspaceKeys: new Set(currentCtx?.workspaceKeys ?? []),
      };
      return this.lockContextStorage.run(nextCtx, fn);
    });
  }

  async runWorkspaceMutation<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const key = workspaceId.trim() || "__default__";
    const currentCtx = this.lockContextStorage.getStore();
    if (currentCtx?.workspaceKeys.has(key)) {
      return fn();
    }
    return this.acquireLane(this.workspaceMutationLanes, key, () => {
      const nextCtx: LockContextState = {
        projectKeys: new Set(currentCtx?.projectKeys ?? []),
        workspaceKeys: new Set([...(currentCtx?.workspaceKeys ?? []), key]),
      };
      return this.lockContextStorage.run(nextCtx, fn);
    });
  }

  /** Acquires project lock first and workspace lock second (when `workspaceId` is present), enforcing global deadlock-free partial order. */
  async runProjectAndWorkspaceMutation<T>(
    projectLockKey: string,
    workspaceId: string | null | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.runProjectMutation(projectLockKey, () => {
      if (!workspaceId || !workspaceId.trim()) {
        return fn();
      }
      return this.runWorkspaceMutation(workspaceId, fn);
    });
  }

  private getRoster(): TeamMemberProfile[] {
    return this.secretStore.getEffectiveRoster(this.getSettingsMembers());
  }

  private cacheWorkspace(
    workspaceId: string,
    cwd: string,
    owner: WorkspaceOwnerMetadata | null,
    pendingTeam: PendingTeamMetadata | null = null,
    migratedTo: MigratedToMetadata | null = null,
    name?: string | null,
  ) {
    const prev = this.workspaceById.get(workspaceId);
    const normalizedCwd = cwd ? normalizeFsPath(cwd) : "";

    if (prev && prev.normalizedCwd && prev.normalizedCwd !== normalizedCwd) {
      const oldSet = this.workspaceIdsByCwd.get(prev.normalizedCwd);
      if (oldSet) {
        oldSet.delete(workspaceId);
        if (oldSet.size === 0) {
          this.workspaceIdsByCwd.delete(prev.normalizedCwd);
        }
      }
    }

    const resolvedName = name !== undefined ? name?.trim() || null : (prev?.name ?? null);

    this.workspaceById.set(workspaceId, {
      workspaceId,
      cwd,
      normalizedCwd,
      owner,
      pendingTeam,
      migratedTo,
      ...(resolvedName ? { name: resolvedName } : {}),
    });
    if (normalizedCwd) {
      this.negativeCwdCache.delete(normalizedCwd);
      let idSet = this.workspaceIdsByCwd.get(normalizedCwd);
      if (!idSet) {
        idSet = new Set<string>();
        this.workspaceIdsByCwd.set(normalizedCwd, idSet);
      }
      idSet.add(workspaceId);
      this.onKnownRepoDirectory?.(cwd);
    }
  }

  forgetWorkspace(workspaceId: string): void {
    const existing = this.workspaceById.get(workspaceId);
    this.lastCommittedHandoffIdByWorkspace.delete(workspaceId);
    if (!existing) return;
    this.workspaceById.delete(workspaceId);
    if (existing.normalizedCwd) {
      const idSet = this.workspaceIdsByCwd.get(existing.normalizedCwd);
      if (idSet) {
        idSet.delete(workspaceId);
        if (idSet.size === 0) {
          this.workspaceIdsByCwd.delete(existing.normalizedCwd);
        }
      }
    }
  }

  private pickCachedWorkspaceForCwd(normalizedCwd: string): CachedWorkspaceEntry | null {
    const ids = this.workspaceIdsByCwd.get(normalizedCwd);
    if (!ids || ids.size === 0) return null;
    let fallback: CachedWorkspaceEntry | null = null;
    let claimedMatch: CachedWorkspaceEntry | null = null;
    for (const id of ids) {
      const ws = this.workspaceById.get(id);
      if (!ws) continue;
      fallback = ws;
      if (ws.owner !== null) {
        claimedMatch = ws;
      }
    }
    return claimedMatch ?? fallback;
  }

  private async syncWorkspaceOwnerLabel(
    workspaceId: string,
    nextOwner: WorkspaceOwnerMetadata | null,
    currentLabels: readonly unknown[] | undefined,
    paseo?: PaseoApiType | null,
    nextPendingTeam: PendingTeamMetadata | null = null,
  ): Promise<void> {
    if (!paseo?.workspaces?.ref) return;
    const handle = paseo.workspaces.ref(workspaceId) as {
      setLabel?: (name: string, options: { assigned: boolean }) => Promise<unknown>;
      refresh?: () => Promise<{ labels?: readonly unknown[] } | null>;
      current?: () => { labels?: readonly unknown[] } | null;
    };
    if (typeof handle.setLabel !== "function") return;

    let labelsList = currentLabels;
    if (!labelsList) {
      const snap = (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
      labelsList = snap?.labels ?? [];
    }

    let targetLabel: string | null = null;
    if (nextPendingTeam) {
      targetLabel = formatTeamWorkspaceLabel(nextPendingTeam.teamId);
    } else if (nextOwner) {
      targetLabel = formatOwnerWorkspaceLabel(nextOwner.id);
    }
    const targetKey = targetLabel ? targetLabel.toLowerCase() : null;

    let hasTarget = false;
    const staleLabels: string[] = [];

    for (const raw of labelsList ?? []) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (targetKey && trimmed.toLowerCase() === targetKey) {
        hasTarget = true;
      } else if (isOwnerWorkspaceLabel(trimmed) || isTeamWorkspaceLabel(trimmed)) {
        staleLabels.push(trimmed);
      }
    }

    for (const stale of staleLabels) {
      await handle.setLabel(stale, { assigned: false }).catch(() => {});
    }
    if (targetLabel && !hasTarget) {
      await handle.setLabel(targetLabel, { assigned: true }).catch(() => {});
    }
  }

  private async syncWorkspacesFromDaemon(
    paseo?: PaseoApiType | null,
    options?: { syncLabels?: boolean },
  ): Promise<void> {
    if (!paseo?.workspaces?.list) return;
    const shouldSyncLabels = options?.syncLabels !== false;
    while (this.inFlightWorkspaceSync) {
      const coveredLabels = this.inFlightWorkspaceSyncWithLabels;
      await this.inFlightWorkspaceSync;
      if (!shouldSyncLabels || coveredLabels) {
        return;
      }
    }

    const run = (async () => {
      try {
        const listed = await paseo.workspaces.list!();
        const labelRepairTasks: Array<Promise<void>> = [];
        for (const entry of listed.entries ?? []) {
          if (entry.archivingAt || isInternalBotWorkspaceRecord(entry)) {
            this.forgetWorkspace(entry.id);
            continue;
          }
          const wsCwd = entry.workspaceDirectory ?? entry.projectRootPath;
          if (!wsCwd) continue;
          const owner = parseWorkspaceOwnerMetadata(entry.metadata);
          const pendingTeam = parseWorkspacePendingTeamMetadata(entry.metadata);
          const migratedTo = parseWorkspaceMigratedToMetadata(entry.metadata);
          const wsName =
            (entry as { name?: string | null; title?: string | null }).name?.trim() ||
            (entry as { name?: string | null; title?: string | null }).title?.trim() ||
            undefined;
          this.cacheWorkspace(entry.id, wsCwd, owner, pendingTeam, migratedTo, wsName);
          if (shouldSyncLabels) {
            labelRepairTasks.push(
              this.syncWorkspaceOwnerLabel(
                entry.id,
                owner,
                (entry as { labels?: readonly unknown[] }).labels,
                paseo,
                pendingTeam,
              ),
            );
          }
        }
        if (labelRepairTasks.length > 0) {
          await Promise.allSettled(labelRepairTasks);
        }
      } catch {
        // Ignore daemon workspace listing failure
      }
    })();

    const tracked = run.finally(() => {
      if (this.inFlightWorkspaceSync === tracked) {
        this.inFlightWorkspaceSync = null;
        this.inFlightWorkspaceSyncWithLabels = false;
      }
    });
    this.inFlightWorkspaceSyncWithLabels = shouldSyncLabels;
    this.inFlightWorkspaceSync = tracked;
    await tracked;
  }

  private async lookupWorkspaceById(
    workspaceId: string,
    paseo?: PaseoApiType | null,
    options?: WorkspaceLookupOptions,
  ): Promise<CachedWorkspaceEntry | null> {
    const cached = this.workspaceById.get(workspaceId);
    if (cached) {
      return cached;
    }
    if (!paseo?.workspaces?.ref) {
      return null;
    }
    try {
      const handle = paseo.workspaces.ref(workspaceId);
      let snap = options?.preferCurrentSnapshot ? (handle.current?.() ?? null) : null;
      if (!snap && !options?.timedOutWorkspaceIds?.has(workspaceId)) {
        const refreshPromise = handle.refresh().catch(() => null);
        if (options?.preferCurrentSnapshot) {
          const raced = await awaitWithTimeout(
            refreshPromise,
            options.refreshTimeoutMs ?? DEFAULT_BLOCKING_PERMISSION_REFRESH_TIMEOUT_MS,
          );
          if (raced.timedOut) {
            options.timedOutWorkspaceIds?.add(workspaceId);
          } else {
            snap = raced.value;
          }
        } else {
          snap = await refreshPromise;
        }
      }
      if (!snap && !options?.preferCurrentSnapshot) {
        snap = handle.current?.() ?? null;
      }
      if (!snap || snap.archivingAt) return null;
      const cwd = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
      const owner = parseWorkspaceOwnerMetadata(snap.metadata);
      const pendingTeam = parseWorkspacePendingTeamMetadata(snap.metadata);
      const migratedTo = parseWorkspaceMigratedToMetadata(snap.metadata);
      const wsName =
        (snap as { name?: string | null; title?: string | null }).name?.trim() ||
        (snap as { name?: string | null; title?: string | null }).title?.trim() ||
        undefined;
      this.cacheWorkspace(workspaceId, cwd, owner, pendingTeam, migratedTo, wsName);
      return this.workspaceById.get(workspaceId) ?? null;
    } catch {
      return null;
    }
  }

  private async lookupWorkspaceByCwd(
    cwd: string | undefined | null,
    paseo?: PaseoApiType | null,
    options?: WorkspaceLookupOptions,
  ): Promise<CachedWorkspaceEntry | null> {
    if (!cwd) return null;
    const normTarget = normalizeFsPath(cwd);
    const cached = this.pickCachedWorkspaceForCwd(normTarget);
    if (cached) {
      return cached;
    }
    const now = Date.now();
    const negExpiresAt = this.negativeCwdCache.get(normTarget);
    if (negExpiresAt !== undefined && negExpiresAt > now) {
      return null;
    }
    if (negExpiresAt !== undefined) {
      this.negativeCwdCache.delete(normTarget);
    }
    if (options?.preferCurrentSnapshot) {
      if (options.timedOutWorkspaceIds && options.timedOutWorkspaceIds.size > 0) {
        return null;
      }
      const raced = await awaitWithTimeout(
        this.syncWorkspacesFromDaemon(paseo, { syncLabels: false }),
        options.refreshTimeoutMs ?? DEFAULT_BLOCKING_PERMISSION_REFRESH_TIMEOUT_MS,
      );
      if (raced.timedOut) {
        return null;
      }
    } else {
      await this.syncWorkspacesFromDaemon(paseo, { syncLabels: false });
    }
    const resolved = this.pickCachedWorkspaceForCwd(normTarget);
    if (!resolved) {
      if (this.negativeCwdCache.size >= 500) {
        const oldest = this.negativeCwdCache.keys().next().value;
        if (oldest !== undefined) {
          this.negativeCwdCache.delete(oldest);
        }
      }
      this.negativeCwdCache.set(normTarget, Date.now() + 15_000);
    }
    return resolved;
  }

  private resolveUnattendedWorkflowOwner(params: {
    metadata?: Readonly<Record<string, unknown>> | null;
    labels?: Readonly<Record<string, string>> | null;
    title?: string | null;
    branchName?: string | null;
  }): WorkspaceOwnerMetadata | null {
    if (!isUnattendedWorkflowSignal(params)) {
      return null;
    }
    const hints = extractAssigneeHints(params);
    const matched = matchMemberByHints(hints, this.getRoster());
    return matched
      ? {
          id: matched.id,
          name: matched.name,
          email: matched.email,
          kind: "member",
          assignedAt: new Date().toISOString(),
        }
      : createSystemBotOwnerMetadata();
  }

  private async resolveParentAgentOwner(
    parentAgentId: string | null | undefined,
    paseo?: PaseoApiType | null,
    visited: Set<string> = new Set<string>(),
    options?: WorkspaceLookupOptions,
  ): Promise<WorkspaceOwnerMetadata | null> {
    const normalizedId = asNonEmptyString(parentAgentId);
    if (!normalizedId || visited.has(normalizedId) || visited.size >= 5) {
      return null;
    }
    visited.add(normalizedId);

    let snap: {
      workspaceId?: string | null;
      cwd?: string | null;
      title?: string | null;
      parentAgentId?: string | null;
      metadata?: Readonly<Record<string, unknown>> | null;
      labels?: Readonly<Record<string, string>> | null;
    } | null = null;

    if (paseo?.agents?.ref) {
      try {
        const handle = paseo.agents.ref(normalizedId);
        let raw = handle.current?.() ?? null;
        if (!raw && handle.refresh) {
          const refreshPromise = handle.refresh().catch(() => null);
          if (options?.preferCurrentSnapshot) {
            const raced = await awaitWithTimeout(
              refreshPromise,
              options.refreshTimeoutMs ?? DEFAULT_BLOCKING_PERMISSION_REFRESH_TIMEOUT_MS,
            );
            raw = raced.timedOut ? null : (raced.value?.agent ?? null);
          } else {
            raw = (await refreshPromise)?.agent ?? null;
          }
        }
        if (raw) {
          snap = {
            workspaceId: raw.workspaceId ?? null,
            cwd: raw.cwd ?? null,
            title: raw.title ?? null,
            parentAgentId: (raw as { parentAgentId?: string | null }).parentAgentId ?? null,
            metadata: raw.metadata as Readonly<Record<string, unknown>> | null,
            labels: (raw as { labels?: Readonly<Record<string, string>> | null }).labels ?? null,
          };
        }
      } catch {
        // Ignore parent agent snapshot lookup error
      }
    }

    if (!snap) {
      if (!this.explicitlyClearedAgentIds.has(normalizedId)) {
        const cachedOwner = this.agentOwnerById.get(normalizedId);
        if (cachedOwner) {
          return cachedOwner;
        }
      }
      const cachedLabels = this.agentLabelsById.get(normalizedId) ?? null;
      const grandParentId = asNonEmptyString(cachedLabels?.["paseo.parent-agent-id"]);
      if (grandParentId) {
        return this.resolveParentAgentOwner(grandParentId, paseo, visited, options);
      }
      return null;
    }

    let ws: CachedWorkspaceEntry | null = null;
    if (snap.workspaceId) {
      ws = await this.lookupWorkspaceById(snap.workspaceId, paseo, options);
    }
    if (!ws && snap.cwd) {
      ws = await this.lookupWorkspaceByCwd(snap.cwd, paseo, options);
    }
    if (ws?.owner) {
      return ws.owner;
    }

    const effectiveLabels = snap.labels ?? this.agentLabelsById.get(normalizedId) ?? null;

    if (!this.explicitlyClearedAgentIds.has(normalizedId)) {
      const fromMeta = parseWorkspaceOwnerMetadata(snap.metadata);
      if (fromMeta) {
        return fromMeta;
      }
      const cachedOwner = this.agentOwnerById.get(normalizedId);
      if (cachedOwner) {
        return cachedOwner;
      }
    }

    const unattendedOwner = this.resolveUnattendedWorkflowOwner({
      metadata: snap.metadata,
      labels: effectiveLabels,
      title: snap.title,
    });
    if (unattendedOwner) {
      return unattendedOwner;
    }

    const grandParentId =
      asNonEmptyString(snap.parentAgentId) ??
      asNonEmptyString(effectiveLabels?.["paseo.parent-agent-id"]);
    if (grandParentId) {
      return this.resolveParentAgentOwner(grandParentId, paseo, visited, options);
    }

    return null;
  }

  async resolveAgentEffectiveOwner(
    agent: {
      id: string;
      workspaceId?: string | null;
      cwd?: string | null;
      title?: string | null;
      parentAgentId?: string | null;
      metadata?: Readonly<Record<string, unknown>> | null;
      labels?: Readonly<Record<string, string>> | null;
    },
    paseo?: PaseoApiType | null,
    options?: WorkspaceLookupOptions,
  ): Promise<{
    owner: WorkspaceOwnerMetadata | null;
    workspaceId: string | null;
    cwd: string | null;
  }> {
    let resolvedWorkspaceId = agent.workspaceId ?? null;
    let resolvedCwd = agent.cwd ?? null;

    if (agent.labels && Object.keys(agent.labels).length > 0) {
      this.agentLabelsById.set(agent.id, { ...agent.labels });
    }
    const effectiveLabels = agent.labels ?? this.agentLabelsById.get(agent.id) ?? null;

    let ws: CachedWorkspaceEntry | null = null;
    if (resolvedWorkspaceId) {
      ws = await this.lookupWorkspaceById(resolvedWorkspaceId, paseo, options);
      if (ws && !resolvedCwd && ws.cwd) {
        resolvedCwd = ws.cwd;
      }
    }
    if (!ws && resolvedCwd) {
      ws = await this.lookupWorkspaceByCwd(resolvedCwd, paseo, options);
      if (ws && !resolvedWorkspaceId) {
        resolvedWorkspaceId = ws.workspaceId;
      }
    }

    // Only when the workspace itself has an active owner does it override agent-level attribution
    if (ws?.owner) {
      this.explicitlyClearedAgentIds.delete(agent.id);
      this.agentOwnerById.set(agent.id, ws.owner);
      return { owner: ws.owner, workspaceId: ws.workspaceId, cwd: resolvedCwd };
    }

    // Workspace is unclaimed (or absent): preserve agent-level attribution & unattended workflow signals
    // unless a human owner was explicitly unassigned from this workspace.
    if (!this.explicitlyClearedAgentIds.has(agent.id)) {
      const fromMeta = parseWorkspaceOwnerMetadata(agent.metadata);
      if (fromMeta) {
        this.agentOwnerById.set(agent.id, fromMeta);
        return { owner: fromMeta, workspaceId: resolvedWorkspaceId, cwd: resolvedCwd };
      }

      const cachedAgentOwner = this.agentOwnerById.get(agent.id);
      if (cachedAgentOwner) {
        return {
          owner: cachedAgentOwner,
          workspaceId: resolvedWorkspaceId,
          cwd: resolvedCwd,
        };
      }

      const parentAgentId =
        asNonEmptyString(agent.parentAgentId) ??
        asNonEmptyString(effectiveLabels?.["paseo.parent-agent-id"]);
      if (parentAgentId) {
        const visited = new Set<string>([agent.id]);
        const parentOwner = await this.resolveParentAgentOwner(
          parentAgentId,
          paseo,
          visited,
          options,
        );
        if (parentOwner) {
          this.agentOwnerById.set(agent.id, parentOwner);
          return {
            owner: parentOwner,
            workspaceId: resolvedWorkspaceId,
            cwd: resolvedCwd,
          };
        }
      }
    }

    const autoOwner = this.resolveUnattendedWorkflowOwner({
      metadata: agent.metadata,
      labels: effectiveLabels,
      title: agent.title,
    });
    if (autoOwner) {
      this.agentOwnerById.set(agent.id, autoOwner);
      return { owner: autoOwner, workspaceId: resolvedWorkspaceId, cwd: resolvedCwd };
    }

    return { owner: null, workspaceId: resolvedWorkspaceId, cwd: resolvedCwd };
  }

  async refreshMemberWorktrees(memberId: string, paseo?: PaseoApiType | null): Promise<void> {
    const roster = this.getRoster();
    const member = roster.find((m) => m.id === memberId);
    if (!member) return;
    const secrets = this.secretStore.getMemberSecrets(memberId);
    this.gitConfigurator.ensureMemberShims(member, secrets);

    await this.syncWorkspacesFromDaemon(paseo);

    const policies = this.getPolicies();
    const updatedCwds = new Set<string>();
    for (const ws of this.workspaceById.values()) {
      if (ws.owner?.kind === "member" && ws.owner.id === memberId && ws.cwd) {
        const norm = ws.normalizedCwd || normalizeFsPath(ws.cwd);
        if (updatedCwds.has(norm)) continue;
        updatedCwds.add(norm);
        await this.gitConfigurator
          .applyOwnerToWorktree(ws.cwd, member, secrets, {
            allowMainCheckout: policies.allowSharedLocalCheckoutCommit,
          })
          .catch(() => {});
      }
    }
  }

  async handleAgentTurnAfterReloadIfNeeded(
    agentId: string,
    paseo?: PaseoApiType | null,
  ): Promise<boolean> {
    if (!this.pendingReloadAgentIds.has(agentId)) {
      return false;
    }
    this.pendingReloadAgentIds.delete(agentId);
    if (this.goneAgentIds.has(agentId) || !paseo?.agents?.ref) {
      return false;
    }
    try {
      const ref = paseo.agents.ref(agentId);
      if (typeof ref.reload === "function") {
        await ref.reload();
        return true;
      }
    } catch (err) {
      if (isAgentNotFoundError(err)) {
        this.markAgentGone(agentId);
      }
      // Ignore reload failure if session already closed
    }
    return false;
  }

  private async listMatchingWorkspaceAgents(
    workspaceId: string,
    workspaceCwd: string,
    paseo: PaseoApiType,
  ): Promise<
    Array<{
      id: string;
      workspaceId?: string | null;
      cwd?: string | null;
      title?: string | null;
      status?: string | null;
      activeTurn?: unknown;
      archivedAt?: string | null;
      background?: boolean;
      internal?: boolean;
      labels?: Readonly<Record<string, string>> | null;
      metadata?: Readonly<Record<string, unknown>> | null;
    }>
  > {
    if (!paseo.agents?.list) {
      return [];
    }
    const normWsCwd = workspaceCwd ? normalizeFsPath(workspaceCwd) : "";
    const agentList = await paseo.agents.list();
    const matched: Array<{
      id: string;
      workspaceId?: string | null;
      cwd?: string | null;
      title?: string | null;
      status?: string | null;
      activeTurn?: unknown;
      archivedAt?: string | null;
      background?: boolean;
      internal?: boolean;
      labels?: Readonly<Record<string, string>> | null;
      metadata?: Readonly<Record<string, unknown>> | null;
    }> = [];
    for (const entry of agentList.entries ?? []) {
      const ag =
        (entry as { agent?: Record<string, unknown> }).agent ?? (entry as Record<string, unknown>);
      if (!ag || typeof ag.id !== "string") continue;
      if (ag.archivedAt || ag.background || ag.internal === true || this.goneAgentIds.has(ag.id)) {
        continue;
      }
      const agWsId = typeof ag.workspaceId === "string" ? ag.workspaceId : null;
      const agCwd = typeof ag.cwd === "string" ? ag.cwd : null;
      if (
        agWsId === workspaceId ||
        (!agWsId && normWsCwd && agCwd && normalizeFsPath(agCwd) === normWsCwd)
      ) {
        matched.push({
          id: ag.id,
          workspaceId: agWsId,
          cwd: agCwd,
          title: typeof ag.title === "string" ? ag.title : null,
          status: typeof ag.status === "string" ? ag.status : null,
          activeTurn: ag.activeTurn ?? null,
          archivedAt: typeof ag.archivedAt === "string" ? ag.archivedAt : null,
          background: Boolean(ag.background),
          internal: Boolean(ag.internal),
          labels:
            ag.labels && typeof ag.labels === "object"
              ? (ag.labels as Record<string, string>)
              : null,
          metadata:
            ag.metadata && typeof ag.metadata === "object"
              ? (ag.metadata as Record<string, unknown>)
              : null,
        });
      }
    }
    return matched;
  }

  private async interruptRunningWorkspaceAgents(
    runningAgents: readonly HandoffBlockedRunningAgent[],
    paseo: PaseoApiType,
  ): Promise<void> {
    if (runningAgents.length === 0 || !paseo.agents?.ref) {
      return;
    }

    await Promise.allSettled(
      runningAgents.map(async ({ agentId }) => {
        const ref = paseo.agents.ref(agentId) as unknown as {
          stop?: () => Promise<unknown>;
          cancel?: () => Promise<unknown>;
        };
        if (typeof ref.stop === "function") {
          await ref.stop();
        } else if (typeof ref.cancel === "function") {
          await ref.cancel();
        }
      }),
    );

    const deadline = Date.now() + Math.max(50, this.interruptWaitTimeoutMs);
    const pendingIds = new Set(runningAgents.map((a) => a.agentId));

    while (pendingIds.size > 0) {
      for (const agentId of Array.from(pendingIds)) {
        const ref = paseo.agents.ref(agentId) as unknown as {
          refresh?: () => Promise<{ agent?: { status?: string; activeTurn?: unknown } } | null>;
          current?: () => { status?: string; activeTurn?: unknown } | null;
        };
        let snap: { status?: string; activeTurn?: unknown } | null = null;
        if (typeof ref.refresh === "function") {
          const refreshed = await ref.refresh().catch(() => null);
          snap = refreshed?.agent ?? null;
        }
        if (!snap && typeof ref.current === "function") {
          snap = ref.current() ?? null;
        }
        const stillRunning = Boolean(
          snap && (snap.status === "running" || Boolean(snap.activeTurn)),
        );
        if (!stillRunning) {
          pendingIds.delete(agentId);
        }
      }

      if (pendingIds.size === 0) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for running agent(s) to stop before handoff: ${Array.from(pendingIds).join(", ")}`,
        );
      }
      await sleep(Math.max(10, this.interruptPollIntervalMs));
    }
  }

  private async propagateOwnerToWorkspaceAgents(
    workspaceId: string,
    workspaceCwd: string,
    nextOwner: WorkspaceOwnerMetadata | null,
    paseo: PaseoApiType,
  ): Promise<void> {
    if (!paseo.agents?.list || !paseo.agents?.ref) {
      return;
    }
    try {
      const matchingAgents = await this.listMatchingWorkspaceAgents(
        workspaceId,
        workspaceCwd,
        paseo,
      );
      await Promise.allSettled(
        matchingAgents.map(async (ag) => {
          this.giteaUdsServer?.forgetAgent(ag.id);
          if (this.goneAgentIds.has(ag.id)) {
            return;
          }
          const agLabels =
            ag.labels && Object.keys(ag.labels).length > 0
              ? ag.labels
              : (this.agentLabelsById.get(ag.id) ?? null);
          const isUnattended = isUnattendedWorkflowSignal({
            metadata: ag.metadata,
            labels: agLabels,
            title: ag.title,
          });
          if (nextOwner === null) {
            if (!isUnattended) {
              this.explicitlyClearedAgentIds.add(ag.id);
              this.agentOwnerById.delete(ag.id);
              this.ownerWritebackStates.delete(ag.id);
              try {
                await paseo.agents.ref(ag.id).setMetadata({
                  [TEAM_COLLAB_OWNER_META_KEY]: null,
                });
              } catch (err) {
                if (isAgentNotFoundError(err)) {
                  this.markAgentGone(ag.id);
                  return;
                }
                throw err;
              }
            }
          } else {
            this.explicitlyClearedAgentIds.delete(ag.id);
            this.agentOwnerById.set(ag.id, nextOwner);
            const token = ++this.ownerWritebackSeq;
            this.ownerWritebackStates.set(ag.id, {
              signature: `${nextOwner.kind}:${nextOwner.id}`,
              token,
            });
            try {
              await paseo.agents.ref(ag.id).setMetadata({
                [TEAM_COLLAB_OWNER_META_KEY]: nextOwner,
              });
            } catch (err) {
              if (isAgentNotFoundError(err)) {
                this.markAgentGone(ag.id);
                return;
              }
              const current = this.ownerWritebackStates.get(ag.id);
              if (current && current.token === token) {
                this.ownerWritebackStates.delete(ag.id);
              }
              throw err;
            }
          }

          const isRunning = ag.status === "running" || Boolean(ag.activeTurn);
          const isClosedOrArchived = ag.status === "closed" || Boolean(ag.archivedAt);
          if (isRunning) {
            this.pendingReloadAgentIds.add(ag.id);
          } else if (!isClosedOrArchived) {
            this.pendingReloadAgentIds.delete(ag.id);
            const ref = paseo.agents.ref(ag.id);
            if (typeof ref.reload === "function") {
              void ref.reload().catch((err) => {
                if (isAgentNotFoundError(err)) {
                  this.markAgentGone(ag.id);
                }
              });
            }
          }
        }),
      );
    } catch {
      // Ignore agent list propagation error
    }
  }

  async assignWorkspaceOwner(
    input: {
      workspaceId: string;
      memberId: string | null;
      actorMemberId?: string | null;
      handoffFromMemberId?: string | null;
      confirmed?: boolean;
    },
    paseo: PaseoApiType,
  ): Promise<{
    workspaceId: string;
    owner: WorkspaceOwnerMetadata | null;
    gitConfigured: boolean;
    isWorktree: boolean;
  }> {
    return this.runWorkspaceMutation(input.workspaceId, async () => {
      const handle = paseo.workspaces.ref(input.workspaceId);
      const snap = await requireWorkspaceSnapshot(input.workspaceId, handle);
      const workspaceCwd = snap.workspaceDirectory ?? snap.projectRootPath;
      const migratedTo = parseWorkspaceMigratedToMetadata(snap.metadata);
      if (migratedTo) {
        throw new Error(
          `Workspace has been migrated to ${migratedTo.targetHostLabel}; unlock locally before reassigning owner.`,
        );
      }
      const previousOwner = parseWorkspaceOwnerMetadata(snap.metadata);
      const explicitHandoffFrom = input.handoffFromMemberId?.trim() || null;
      if (explicitHandoffFrom !== null) {
        if (previousOwner?.kind === "member" && explicitHandoffFrom !== previousOwner.id) {
          throw new Error(
            `Workspace '${input.workspaceId}' is owned by @${previousOwner.id}; handoffFromMemberId="${explicitHandoffFrom}" does not match current owner @${previousOwner.id}.`,
          );
        }
        if (!previousOwner || previousOwner.kind !== "member") {
          const currentLabel = previousOwner ? `@${previousOwner.id}` : "unclaimed";
          throw new Error(
            `Workspace '${input.workspaceId}' has owner (${currentLabel}); handoffFromMemberId="${explicitHandoffFrom}" does not match current owner.`,
          );
        }
      }
      if (previousOwner?.kind === "member" && previousOwner.id !== input.memberId) {
        const actorMemberId = input.actorMemberId?.trim() || null;
        const handoffFromMemberId = input.handoffFromMemberId?.trim() || null;
        const isOwnerActor = actorMemberId === previousOwner.id;
        const isConfirmedHandoff =
          handoffFromMemberId === previousOwner.id && input.confirmed === true;
        if (!isOwnerActor && !isConfirmedHandoff) {
          const actionLabel = input.memberId ? `reassign to @${input.memberId}` : "release";
          throw new Error(
            `Workspace '${input.workspaceId}' is already owned by @${previousOwner.id}; refusing cross-member ${actionLabel}. Only @${previousOwner.id} can release or transfer it, or pass handoffFromMemberId="${previousOwner.id}" with confirmed=true (or use /handoff).`,
          );
        }
      }
      const nowIso = new Date().toISOString();

      let nextOwner: WorkspaceOwnerMetadata | null = null;
      let targetMember: TeamMemberProfile | null = null;

      if (input.memberId === SYSTEM_BOT_MEMBER_ID) {
        nextOwner = createSystemBotOwnerMetadata(nowIso);
      } else if (input.memberId !== null) {
        const roster = this.getRoster();
        targetMember = roster.find((m) => m.id === input.memberId) ?? null;
        if (!targetMember) {
          throw new Error(`Unknown team member: ${input.memberId}`);
        }
        nextOwner = {
          id: targetMember.id,
          name: targetMember.name,
          email: targetMember.email,
          kind: "member",
          assignedAt: nowIso,
        };
      }

      await handle.setMetadata({
        [TEAM_COLLAB_OWNER_META_KEY]: nextOwner,
        [TEAM_COLLAB_PENDING_TEAM_META_KEY]: null,
      });
      this.lastCommittedHandoffIdByWorkspace.delete(input.workspaceId);
      this.cacheWorkspace(input.workspaceId, workspaceCwd, nextOwner, null);
      await this.syncWorkspaceOwnerLabel(
        input.workspaceId,
        nextOwner,
        (snap as { labels?: readonly unknown[] }).labels,
        paseo,
        null,
      );

      const gitInfo = await this.gitConfigurator.inspectGitDirectory(workspaceCwd);
      const policies = this.getPolicies();
      let gitConfigured = false;

      if (nextOwner?.kind === "member" && targetMember) {
        const secrets = this.secretStore.getMemberSecrets(targetMember.id);
        const applyRes = await this.gitConfigurator.applyOwnerToWorktree(
          workspaceCwd,
          targetMember,
          secrets,
          { allowMainCheckout: policies.allowSharedLocalCheckoutCommit },
        );
        gitConfigured = applyRes.applied;
      } else if (gitInfo.isGitRepo) {
        await this.gitConfigurator.clearOwnerFromWorktree(workspaceCwd);
      }

      await this.propagateOwnerToWorkspaceAgents(input.workspaceId, workspaceCwd, nextOwner, paseo);

      return {
        workspaceId: input.workspaceId,
        owner: nextOwner,
        gitConfigured,
        isWorktree: gitInfo.isWorktree,
      };
    });
  }

  async handoffWorkspace(
    input: HandoffWorkspaceInput,
    paseo: PaseoApiType,
  ): Promise<HandoffWorkspaceResult> {
    return this.runWorkspaceMutation(input.workspaceId, () =>
      this.handoffWorkspaceUnlocked(input, paseo),
    );
  }

  /**
   * Executes handoff mutation without acquiring `workspaceMutationLanes`.
   * Callers MUST invoke this exclusively inside `runWorkspaceMutation(workspaceId, ...)`.
   */
  async handoffWorkspaceUnlocked(
    input: HandoffWorkspaceInput,
    paseo: PaseoApiType,
  ): Promise<HandoffWorkspaceResult> {
    const handle = paseo.workspaces.ref(input.workspaceId);
    const snap = await requireWorkspaceSnapshot(input.workspaceId, handle);
    const workspaceCwd = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
    const previousOwner = parseWorkspaceOwnerMetadata(snap.metadata);
    const previousPendingTeam = parseWorkspacePendingTeamMetadata(snap.metadata);
    const migratedTo = parseWorkspaceMigratedToMetadata(snap.metadata);
    if (migratedTo) {
      return {
        ok: false,
        workspaceId: input.workspaceId,
        workspaceCwd,
        previousOwner,
        previousPendingTeam,
        owner: previousOwner,
        pendingTeam: previousPendingTeam,
        gitConfigured: false,
        isWorktree: false,
        blockedByRunningAgents: [],
        conflict: {
          reason: "handoff_changed",
          currentHandoffId: previousPendingTeam?.handoffId ?? null,
          currentOwner: previousOwner,
          currentPendingTeam: previousPendingTeam,
          message: `Workspace has been migrated to ${migratedTo.targetHostLabel}; unlock locally before handing off.`,
        },
      };
    }
    const effectiveCurrentHandoffId =
      this.lastCommittedHandoffIdByWorkspace.get(input.workspaceId) ??
      previousPendingTeam?.handoffId ??
      input.currentHandoffId ??
      null;

    if (input.expectedHandoffId && effectiveCurrentHandoffId !== input.expectedHandoffId) {
      return {
        ok: false,
        workspaceId: input.workspaceId,
        workspaceCwd,
        previousOwner,
        previousPendingTeam,
        owner: previousOwner,
        pendingTeam: previousPendingTeam,
        gitConfigured: false,
        isWorktree: false,
        blockedByRunningAgents: [],
        conflict: {
          reason: "handoff_changed",
          currentHandoffId: effectiveCurrentHandoffId,
          currentOwner: previousOwner,
          currentPendingTeam: previousPendingTeam,
          message: "Workspace handoff state changed concurrently; please refresh and retry.",
        },
      };
    }

    const assignedAt = input.assignedAt ?? new Date().toISOString();
    let nextOwner: WorkspaceOwnerMetadata | null = null;
    let nextPendingTeam: PendingTeamMetadata | null = null;
    let targetMember: TeamMemberProfile | null = null;

    if (input.targetKind === "member") {
      const targetId = input.targetMemberId?.trim() || "";
      if (!targetId) {
        throw new Error("targetMemberId is required when targetKind is 'member'");
      }
      if (previousOwner?.kind === "member" && targetId !== previousOwner.id) {
        const actorMemberId = input.actorMemberId?.trim() || null;
        const handoffFromMemberId = input.handoffFromMemberId?.trim() || null;
        const isOwnerActor = actorMemberId === previousOwner.id;
        const isConfirmedHandoff =
          handoffFromMemberId === previousOwner.id && input.confirmed === true;
        if (!isOwnerActor && !isConfirmedHandoff) {
          throw new Error(
            `Workspace '${input.workspaceId}' is already owned by @${previousOwner.id}; refusing cross-member handoff to @${targetId}. Only @${previousOwner.id} can hand it off to another member, or pass handoffFromMemberId="${previousOwner.id}" with confirmed=true.`,
          );
        }
      }
      if (targetId === SYSTEM_BOT_MEMBER_ID) {
        nextOwner = createSystemBotOwnerMetadata(assignedAt);
      } else {
        const roster = this.getRoster();
        targetMember = roster.find((m) => m.id === targetId) ?? null;
        if (!targetMember) {
          throw new Error(`Unknown team member: ${targetId}`);
        }
        nextOwner = {
          id: targetMember.id,
          name: targetMember.name,
          email: targetMember.email,
          kind: "member",
          assignedAt,
        };
      }
    } else {
      const normalizedTeam = normalizeTeamSlug(input.targetTeamId);
      if (!normalizedTeam) {
        throw new Error("Valid targetTeamId is required when targetKind is 'team'");
      }
      if (previousOwner?.kind === "member") {
        const actorMemberId = input.actorMemberId?.trim() || null;
        const handoffFromMemberId = input.handoffFromMemberId?.trim() || null;
        const isOwnerActor = actorMemberId === previousOwner.id;
        const isConfirmedHandoff =
          handoffFromMemberId === previousOwner.id && input.confirmed === true;
        if (!isOwnerActor && !isConfirmedHandoff) {
          throw new Error(
            `Workspace '${input.workspaceId}' is already owned by @${previousOwner.id}; refusing cross-member handoff to @team:${normalizedTeam}. Only @${previousOwner.id} can move it into a team pool, or pass handoffFromMemberId="${previousOwner.id}" with confirmed=true.`,
          );
        }
      }
      nextOwner = null;
      nextPendingTeam = {
        teamId: normalizedTeam,
        handoffId: input.handoffId,
        status: input.status,
        fromOwnerId: input.fromOwnerId ?? previousOwner?.id ?? null,
        fromOwnerName: input.fromOwnerName ?? previousOwner?.name ?? null,
        fromTeamId: normalizeTeamSlug(input.fromTeamId) ?? previousPendingTeam?.teamId ?? null,
        assignedAt,
      };
    }

    // Guard running sessions before mutating ownership/credentials
    const matchingAgents = await this.listMatchingWorkspaceAgents(
      input.workspaceId,
      workspaceCwd,
      paseo,
    );
    const runningAgents: HandoffBlockedRunningAgent[] = matchingAgents
      .filter((ag) => ag.status === "running" || Boolean(ag.activeTurn))
      .map((ag) => ({
        agentId: ag.id,
        title: ag.title ?? null,
      }));

    if (runningAgents.length > 0) {
      if (input.interruptRunning !== true) {
        return {
          ok: false,
          workspaceId: input.workspaceId,
          workspaceCwd,
          previousOwner,
          previousPendingTeam,
          owner: previousOwner,
          pendingTeam: previousPendingTeam,
          gitConfigured: false,
          isWorktree: false,
          blockedByRunningAgents: runningAgents,
          conflict: {
            reason: "running_agents",
            currentHandoffId: effectiveCurrentHandoffId,
            currentOwner: previousOwner,
            currentPendingTeam: previousPendingTeam,
            message: "Active agent session(s) are still running in this workspace.",
          },
        };
      }
      await this.interruptRunningWorkspaceAgents(runningAgents, paseo);
    }

    await handle.setMetadata({
      [TEAM_COLLAB_OWNER_META_KEY]: nextOwner,
      [TEAM_COLLAB_PENDING_TEAM_META_KEY]: nextPendingTeam,
    });
    this.lastCommittedHandoffIdByWorkspace.set(input.workspaceId, input.handoffId);
    this.cacheWorkspace(input.workspaceId, workspaceCwd, nextOwner, nextPendingTeam);
    await this.syncWorkspaceOwnerLabel(
      input.workspaceId,
      nextOwner,
      (snap as { labels?: readonly unknown[] }).labels,
      paseo,
      nextPendingTeam,
    );

    const gitInfo = workspaceCwd
      ? await this.gitConfigurator.inspectGitDirectory(workspaceCwd)
      : {
          isGitRepo: false,
          isWorktree: false,
          hasCommits: false,
          gitDir: null,
          gitCommonDir: null,
          currentBranch: null,
        };
    const policies = this.getPolicies();
    let gitConfigured = false;

    if (nextOwner?.kind === "member" && targetMember && workspaceCwd) {
      const secrets = this.secretStore.getMemberSecrets(targetMember.id);
      const applyRes = await this.gitConfigurator.applyOwnerToWorktree(
        workspaceCwd,
        targetMember,
        secrets,
        { allowMainCheckout: policies.allowSharedLocalCheckoutCommit },
      );
      gitConfigured = applyRes.applied;
    } else if (gitInfo.isGitRepo && workspaceCwd) {
      await this.gitConfigurator.clearOwnerFromWorktree(workspaceCwd);
    }

    await this.propagateOwnerToWorkspaceAgents(input.workspaceId, workspaceCwd, nextOwner, paseo);

    return {
      ok: true,
      workspaceId: input.workspaceId,
      workspaceCwd,
      previousOwner,
      previousPendingTeam,
      owner: nextOwner,
      pendingTeam: nextPendingTeam,
      gitConfigured,
      isWorktree: gitInfo.isWorktree,
      blockedByRunningAgents: [],
      conflict: null,
    };
  }

  async claimWorkspaceHandoff(
    input: ClaimWorkspaceHandoffInput,
    paseo: PaseoApiType,
  ): Promise<ClaimWorkspaceHandoffResult> {
    return this.runWorkspaceMutation(input.workspaceId, () =>
      this.claimWorkspaceHandoffUnlocked(input, paseo),
    );
  }

  /**
   * Executes claim mutation without acquiring `workspaceMutationLanes`.
   * Callers MUST invoke this exclusively inside `runWorkspaceMutation(workspaceId, ...)`.
   */
  async claimWorkspaceHandoffUnlocked(
    input: ClaimWorkspaceHandoffInput,
    paseo: PaseoApiType,
  ): Promise<ClaimWorkspaceHandoffResult> {
    const handle = paseo.workspaces.ref(input.workspaceId);
    const snap = await requireWorkspaceSnapshot(input.workspaceId, handle);
    const workspaceCwd = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
    const previousOwner = parseWorkspaceOwnerMetadata(snap.metadata);
    const previousPendingTeam = parseWorkspacePendingTeamMetadata(snap.metadata);
    const migratedTo = parseWorkspaceMigratedToMetadata(snap.metadata);
    if (migratedTo) {
      return {
        claimed: false,
        workspaceId: input.workspaceId,
        workspaceCwd,
        previousOwner,
        previousPendingTeam,
        owner: previousOwner,
        pendingTeam: previousPendingTeam,
        gitConfigured: false,
        isWorktree: false,
        conflict: {
          reason: "handoff_changed",
          currentHandoffId: previousPendingTeam?.handoffId ?? null,
          currentOwner: previousOwner,
          currentPendingTeam: previousPendingTeam,
          message: `Workspace has been migrated to ${migratedTo.targetHostLabel}; unlock locally before claiming.`,
        },
      };
    }
    const effectiveCurrentHandoffId =
      this.lastCommittedHandoffIdByWorkspace.get(input.workspaceId) ??
      previousPendingTeam?.handoffId ??
      input.currentHandoffId ??
      null;

    if (!previousPendingTeam) {
      if (previousOwner) {
        return {
          claimed: false,
          workspaceId: input.workspaceId,
          workspaceCwd,
          previousOwner,
          previousPendingTeam: null,
          owner: previousOwner,
          pendingTeam: null,
          gitConfigured: false,
          isWorktree: false,
          conflict: {
            reason: "already_claimed",
            currentHandoffId: effectiveCurrentHandoffId,
            currentOwner: previousOwner,
            currentPendingTeam: null,
            message: `Workspace was already claimed by @${previousOwner.id}.`,
          },
        };
      }
      if (input.expectedHandoffId) {
        return {
          claimed: false,
          workspaceId: input.workspaceId,
          workspaceCwd,
          previousOwner: null,
          previousPendingTeam: null,
          owner: null,
          pendingTeam: null,
          gitConfigured: false,
          isWorktree: false,
          conflict: {
            reason: "not_pending_team",
            currentHandoffId: effectiveCurrentHandoffId,
            currentOwner: null,
            currentPendingTeam: null,
            message: "Workspace is no longer in a pending team pool.",
          },
        };
      }
    } else if (
      input.expectedHandoffId &&
      previousPendingTeam.handoffId !== input.expectedHandoffId
    ) {
      return {
        claimed: false,
        workspaceId: input.workspaceId,
        workspaceCwd,
        previousOwner,
        previousPendingTeam,
        owner: previousOwner,
        pendingTeam: previousPendingTeam,
        gitConfigured: false,
        isWorktree: false,
        conflict: {
          reason: "handoff_changed",
          currentHandoffId: previousPendingTeam.handoffId,
          currentOwner: previousOwner,
          currentPendingTeam: previousPendingTeam,
          message: "Workspace handoff version changed concurrently; please refresh and retry.",
        },
      };
    }

    const roster = this.getRoster();
    const targetMember = roster.find((m) => m.id === input.memberId) ?? null;
    if (!targetMember) {
      throw new Error(`Unknown team member: ${input.memberId}`);
    }

    const assignedAt = input.assignedAt ?? new Date().toISOString();
    const nextOwner: WorkspaceOwnerMetadata = {
      id: targetMember.id,
      name: targetMember.name,
      email: targetMember.email,
      kind: "member",
      assignedAt,
    };

    await handle.setMetadata({
      [TEAM_COLLAB_OWNER_META_KEY]: nextOwner,
      [TEAM_COLLAB_PENDING_TEAM_META_KEY]: null,
    });
    const committedHandoffId = input.handoffId?.trim() || `claim_${assignedAt}`;
    this.lastCommittedHandoffIdByWorkspace.set(input.workspaceId, committedHandoffId);
    this.cacheWorkspace(input.workspaceId, workspaceCwd, nextOwner, null);
    await this.syncWorkspaceOwnerLabel(
      input.workspaceId,
      nextOwner,
      (snap as { labels?: readonly unknown[] }).labels,
      paseo,
      null,
    );

    const gitInfo = workspaceCwd
      ? await this.gitConfigurator.inspectGitDirectory(workspaceCwd)
      : {
          isGitRepo: false,
          isWorktree: false,
          hasCommits: false,
          gitDir: null,
          gitCommonDir: null,
          currentBranch: null,
        };
    const policies = this.getPolicies();
    let gitConfigured = false;
    if (workspaceCwd) {
      const secrets = this.secretStore.getMemberSecrets(targetMember.id);
      const applyRes = await this.gitConfigurator.applyOwnerToWorktree(
        workspaceCwd,
        targetMember,
        secrets,
        { allowMainCheckout: policies.allowSharedLocalCheckoutCommit },
      );
      gitConfigured = applyRes.applied;
    }

    await this.propagateOwnerToWorkspaceAgents(input.workspaceId, workspaceCwd, nextOwner, paseo);

    return {
      claimed: true,
      workspaceId: input.workspaceId,
      workspaceCwd,
      previousOwner,
      previousPendingTeam,
      owner: nextOwner,
      pendingTeam: null,
      gitConfigured,
      isWorktree: gitInfo.isWorktree,
      conflict: null,
    };
  }

  async handleWorkspaceCreateBefore(
    payload: PluginHookPayload<"workspace.create.before">,
    context: PluginHookContext,
  ): Promise<PluginHookResult<"workspace.create.before">> {
    const request = payload.request;
    const policies = this.getPolicies();
    let nextMetadata = request.metadata ? { ...request.metadata } : undefined;
    let nextAgent = request.agent;
    let nextSource = request.source;
    let mutated = false;

    const existingOwner = parseWorkspaceOwnerMetadata(request.metadata);
    const agentLabels =
      request.agent && typeof request.agent === "object" && "labels" in request.agent
        ? (request.agent.labels as Record<string, string> | undefined)
        : undefined;
    const requestLabels = extractOptionalLabels((request as { labels?: unknown }).labels);
    const mergedLabels =
      requestLabels || agentLabels ? { ...requestLabels, ...agentLabels } : undefined;
    const explicitAgentOwner = parseWorkspaceOwnerMetadata(request.agent?.metadata);
    const branchName = request.source.kind === "worktree" ? request.source.branchName : undefined;

    let resolvedOwner: WorkspaceOwnerMetadata | null = existingOwner;
    if (!resolvedOwner) {
      if (explicitAgentOwner) {
        resolvedOwner = explicitAgentOwner;
      } else {
        const parentAgentId = extractParentAgentId(
          request as {
            parentAgentId?: unknown;
            callerAgentId?: unknown;
            labels?: Record<string, string>;
          },
          request.agent as
            | { parentAgentId?: unknown; callerAgentId?: unknown; labels?: Record<string, string> }
            | undefined,
        );
        if (parentAgentId) {
          resolvedOwner = await this.resolveParentAgentOwner(parentAgentId, context.paseo);
        }
        if (!resolvedOwner) {
          const parentWorkspaceId = asNonEmptyString(
            (request as { parentWorkspaceId?: unknown }).parentWorkspaceId,
          );
          if (parentWorkspaceId) {
            const parentWs = await this.lookupWorkspaceById(parentWorkspaceId, context.paseo);
            if (parentWs?.owner) {
              resolvedOwner = parentWs.owner;
            }
          }
        }
        if (!resolvedOwner) {
          resolvedOwner = this.resolveUnattendedWorkflowOwner({
            metadata: request.metadata,
            labels: mergedLabels,
            title: request.title,
            branchName,
          });
        }
      }

      if (resolvedOwner) {
        nextMetadata = {
          ...nextMetadata,
          [TEAM_COLLAB_OWNER_META_KEY]: resolvedOwner,
        };
        mutated = true;
      }
    }

    if (nextAgent && resolvedOwner && !explicitAgentOwner) {
      nextAgent = {
        ...nextAgent,
        metadata: {
          ...nextAgent.metadata,
          [TEAM_COLLAB_OWNER_META_KEY]: resolvedOwner,
        },
      };
      mutated = true;
    }

    if (policies.enforceWorktreeOnCreate && request.source.kind === "directory") {
      const dirPath = request.source.path;
      const gitInfo = await this.gitConfigurator.inspectGitDirectory(dirPath);
      if (gitInfo.isGitRepo && gitInfo.hasCommits && !gitInfo.isWorktree) {
        nextSource = {
          kind: "worktree",
          cwd: dirPath,
          ...(request.source.projectId ? { projectId: request.source.projectId } : {}),
          action: "branch-off",
        };
        mutated = true;
      }
    }

    if (!mutated) {
      return;
    }
    return {
      ...request,
      ...(nextMetadata ? { metadata: nextMetadata } : {}),
      ...(nextAgent ? { agent: nextAgent } : {}),
      source: nextSource,
    };
  }

  async handleWorkspaceCreateAfter(
    payload: PluginHookPayload<"workspace.create.after">,
    context: PluginHookContext,
  ): Promise<void> {
    const { workspace } = payload;
    const owner = parseWorkspaceOwnerMetadata(workspace.metadata);
    const pendingTeam = parseWorkspacePendingTeamMetadata(workspace.metadata);
    const migratedTo = parseWorkspaceMigratedToMetadata(workspace.metadata);
    this.cacheWorkspace(workspace.id, workspace.cwd, owner, pendingTeam, migratedTo);
    if (owner || pendingTeam) {
      await this.syncWorkspaceOwnerLabel(
        workspace.id,
        owner,
        undefined,
        context.paseo,
        pendingTeam,
      );
    }

    if (owner?.kind === "member" && workspace.cwd && !migratedTo) {
      const roster = this.getRoster();
      const member = roster.find((m) => m.id === owner.id) ?? {
        id: owner.id,
        name: owner.name,
        email: owner.email,
        enabled: true,
      };
      const secrets = this.secretStore.getMemberSecrets(owner.id);
      const policies = this.getPolicies();
      await this.gitConfigurator
        .applyOwnerToWorktree(workspace.cwd, member, secrets, {
          allowMainCheckout: policies.allowSharedLocalCheckoutCommit,
        })
        .catch(() => {});
    }
  }

  async handleWorkspaceArchiveAfter(
    payload: PluginHookPayload<"workspace.archive.after">,
    _context: PluginHookContext,
  ): Promise<void> {
    if (payload.workspace?.id) {
      this.forgetWorkspace(payload.workspace.id);
    }
  }

  async handleWorktreeCreateAfter(
    payload: PluginHookPayload<"worktree.create.after">,
    _context: PluginHookContext,
  ): Promise<void> {
    if (payload.worktree?.path) {
      this.onKnownRepoDirectory?.(payload.worktree.path);
    }
  }

  async handleAgentCreateBefore(
    payload: PluginHookPayload<"agent.create.before">,
    context: PluginHookContext,
  ): Promise<PluginHookResult<"agent.create.before">> {
    const { request } = payload;
    const requestedAgentId = asNonEmptyString((request as { agentId?: unknown }).agentId);
    if (requestedAgentId) {
      this.clearAgentGone(requestedAgentId);
    }
    if (request.config?.cwd) {
      this.onKnownRepoDirectory?.(request.config.cwd);
    }

    const existingOwner = parseWorkspaceOwnerMetadata(request.metadata);
    if (existingOwner) {
      return;
    }

    const requestLabels = extractOptionalLabels((request as { labels?: unknown }).labels);
    const parentAgentId = extractParentAgentId(
      request as { parentAgentId?: unknown; callerAgentId?: unknown },
      { labels: requestLabels },
    );

    let inheritedOwner: WorkspaceOwnerMetadata | null = null;
    if (parentAgentId) {
      inheritedOwner = await this.resolveParentAgentOwner(parentAgentId, context.paseo);
    }

    if (!inheritedOwner && request.workspaceId) {
      const wsById = await this.lookupWorkspaceById(request.workspaceId, context.paseo);
      if (wsById?.owner) {
        inheritedOwner = wsById.owner;
      }
    }

    if (!inheritedOwner && request.config?.cwd) {
      const ws = await this.lookupWorkspaceByCwd(request.config.cwd, context.paseo);
      if (ws?.owner) {
        inheritedOwner = ws.owner;
      }
    }

    if (!inheritedOwner) {
      inheritedOwner = this.resolveUnattendedWorkflowOwner({
        metadata: request.metadata,
        labels: requestLabels,
        title: request.config?.title,
      });
    }

    if (!inheritedOwner) {
      return;
    }

    return {
      ...request,
      metadata: {
        ...request.metadata,
        [TEAM_COLLAB_OWNER_META_KEY]: inheritedOwner,
      },
    };
  }

  async handleAgentCreateAfter(
    payload: PluginHookPayload<"agent.create.after">,
    context: PluginHookContext,
  ): Promise<void> {
    const { agent } = payload;
    if (!agent) return;
    this.clearAgentGone(agent.id);

    const existingOwner = parseWorkspaceOwnerMetadata(agent.metadata);
    if (existingOwner) {
      this.agentOwnerById.set(agent.id, existingOwner);
      return;
    }

    if (agent.parentAgentId && !this.explicitlyClearedAgentIds.has(agent.id)) {
      const parentOwner = await this.resolveParentAgentOwner(agent.parentAgentId, context.paseo);
      if (parentOwner) {
        this.agentOwnerById.set(agent.id, parentOwner);
      }
    }
  }

  private async resolveWorkspaceMigratedTo(
    workspaceId: string | null | undefined,
    cwd: string | null | undefined,
    paseo?: PaseoApiType | null,
    options?: WorkspaceLookupOptions,
  ): Promise<MigratedToMetadata | null> {
    if (workspaceId) {
      if (paseo?.workspaces?.ref) {
        try {
          const handle = paseo.workspaces.ref(workspaceId);
          if (options?.preferCurrentSnapshot) {
            const currentSnap = handle.current?.() ?? null;
            if (currentSnap && !currentSnap.archivingAt) {
              const migrated = parseWorkspaceMigratedToMetadata(currentSnap.metadata);
              const snapCwd =
                currentSnap.workspaceDirectory ?? currentSnap.projectRootPath ?? cwd ?? "";
              this.cacheWorkspace(
                workspaceId,
                snapCwd,
                parseWorkspaceOwnerMetadata(currentSnap.metadata),
                parseWorkspacePendingTeamMetadata(currentSnap.metadata),
                migrated,
              );
              return migrated;
            }
            const cached = this.workspaceById.get(workspaceId);
            if (cached) {
              return cached.migratedTo;
            }
            if (!options.timedOutWorkspaceIds?.has(workspaceId) && handle.refresh) {
              const raced = await awaitWithTimeout(
                handle.refresh().catch(() => null),
                options.refreshTimeoutMs ?? DEFAULT_BLOCKING_PERMISSION_REFRESH_TIMEOUT_MS,
              );
              if (raced.timedOut) {
                options.timedOutWorkspaceIds?.add(workspaceId);
              } else if (raced.value && !raced.value.archivingAt) {
                const snap = raced.value;
                const migrated = parseWorkspaceMigratedToMetadata(snap.metadata);
                const snapCwd = snap.workspaceDirectory ?? snap.projectRootPath ?? cwd ?? "";
                this.cacheWorkspace(
                  workspaceId,
                  snapCwd,
                  parseWorkspaceOwnerMetadata(snap.metadata),
                  parseWorkspacePendingTeamMetadata(snap.metadata),
                  migrated,
                );
                return migrated;
              }
            }
          } else {
            const snap = (await handle.refresh?.().catch(() => null)) ?? handle.current?.() ?? null;
            if (snap && !snap.archivingAt) {
              const migrated = parseWorkspaceMigratedToMetadata(snap.metadata);
              const snapCwd = snap.workspaceDirectory ?? snap.projectRootPath ?? cwd ?? "";
              this.cacheWorkspace(
                workspaceId,
                snapCwd,
                parseWorkspaceOwnerMetadata(snap.metadata),
                parseWorkspacePendingTeamMetadata(snap.metadata),
                migrated,
              );
              return migrated;
            }
          }
        } catch {
          // Fall back to cache
        }
      }
      const cached = this.workspaceById.get(workspaceId);
      if (cached) {
        return cached.migratedTo;
      }
    }
    if (cwd) {
      const ws = await this.lookupWorkspaceByCwd(cwd, paseo, options);
      if (ws) {
        return ws.migratedTo;
      }
    }
    return null;
  }

  /** Locks a source workspace after cross-host migration and clears local git credentials. */
  async lockWorkspaceForMigrationUnlocked(
    input: {
      workspaceId: string;
      lineageId: string;
      migratedTo: MigratedToMetadata;
    },
    paseo: PaseoApiType,
  ): Promise<{ workspaceCwd: string; labels?: readonly unknown[] }> {
    const handle = paseo.workspaces.ref(input.workspaceId);
    const snap = await requireWorkspaceSnapshot(input.workspaceId, handle);
    const workspaceCwd = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
    await handle.setMetadata({
      [TEAM_COLLAB_MIGRATED_TO_META_KEY]: input.migratedTo,
      [TEAM_COLLAB_LINEAGE_ID_META_KEY]: input.lineageId,
      [TEAM_COLLAB_OWNER_META_KEY]: null,
      [TEAM_COLLAB_PENDING_TEAM_META_KEY]: null,
    });
    this.cacheWorkspace(input.workspaceId, workspaceCwd, null, null, input.migratedTo);
    await this.syncWorkspaceOwnerLabel(
      input.workspaceId,
      null,
      (snap as { labels?: readonly unknown[] }).labels,
      paseo,
      null,
    );
    if (workspaceCwd) {
      await this.gitConfigurator.clearOwnerFromWorktree(workspaceCwd).catch(() => {});
    }
    await this.propagateOwnerToWorkspaceAgents(input.workspaceId, workspaceCwd, null, paseo);
    return {
      workspaceCwd,
      labels: (snap as { labels?: readonly unknown[] }).labels,
    };
  }

  /** Unlocks a locally migrated-out workspace by clearing `team-collab.migrated-to`. */
  async unlockWorkspaceMigrationUnlocked(
    input: { workspaceId: string },
    paseo: PaseoApiType,
  ): Promise<{ unlocked: boolean; previousMigratedTo: MigratedToMetadata | null }> {
    const handle = paseo.workspaces.ref(input.workspaceId);
    const snap = await requireWorkspaceSnapshot(input.workspaceId, handle);
    const workspaceCwd = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
    const previousMigratedTo = parseWorkspaceMigratedToMetadata(snap.metadata);
    if (!previousMigratedTo) {
      return { unlocked: false, previousMigratedTo: null };
    }
    await handle.setMetadata({
      [TEAM_COLLAB_MIGRATED_TO_META_KEY]: null,
    });
    this.cacheWorkspace(
      input.workspaceId,
      workspaceCwd,
      parseWorkspaceOwnerMetadata(snap.metadata),
      parseWorkspacePendingTeamMetadata(snap.metadata),
      null,
    );
    return { unlocked: true, previousMigratedTo };
  }

  /** Applies metadata and git owner credentials when reusing an unarchived `lineageId` worktree on round-trip. */
  async applyCrossHostLandingMetadataUnlocked(
    input: {
      workspaceId: string;
      lineageId: string;
      owner: WorkspaceOwnerMetadata | null;
      pendingTeam: PendingTeamMetadata | null;
      note?: string | null;
      icon?: string | null;
      color?: string | null;
      dispatchedBot?: WorkspaceDispatchedBotMetadata | null;
    },
    paseo: PaseoApiType,
  ): Promise<void> {
    const handle = paseo.workspaces.ref(input.workspaceId);
    const snap = await requireWorkspaceSnapshot(input.workspaceId, handle);
    const workspaceCwd = snap.workspaceDirectory ?? snap.projectRootPath ?? "";
    const patch: Record<string, unknown> = {
      [TEAM_COLLAB_MIGRATED_TO_META_KEY]: null,
      [TEAM_COLLAB_LINEAGE_ID_META_KEY]: input.lineageId,
      [TEAM_COLLAB_OWNER_META_KEY]: input.owner,
      [TEAM_COLLAB_PENDING_TEAM_META_KEY]: input.pendingTeam,
    };
    if (input.note !== undefined) patch[TEAM_COLLAB_NOTE_META_KEY] = input.note;
    if (input.icon !== undefined) patch[TEAM_COLLAB_ICON_META_KEY] = input.icon;
    if (input.color !== undefined) patch[TEAM_COLLAB_COLOR_META_KEY] = input.color;
    if (input.dispatchedBot !== undefined) {
      patch[TEAM_COLLAB_DISPATCHED_BOT_META_KEY] = input.dispatchedBot;
    }

    await handle.setMetadata(
      patch as Parameters<ReturnType<PaseoApiType["workspaces"]["ref"]>["setMetadata"]>[0],
    );
    this.cacheWorkspace(input.workspaceId, workspaceCwd, input.owner, input.pendingTeam, null);
    await this.syncWorkspaceOwnerLabel(
      input.workspaceId,
      input.owner,
      (snap as { labels?: readonly unknown[] }).labels,
      paseo,
      input.pendingTeam,
    );

    if (input.owner?.kind === "member" && workspaceCwd) {
      const roster = this.getRoster();
      const member = roster.find((m) => m.id === input.owner!.id) ?? {
        id: input.owner.id,
        name: input.owner.name,
        email: input.owner.email,
        enabled: true,
      };
      const secrets = this.secretStore.getMemberSecrets(input.owner.id);
      const policies = this.getPolicies();
      await this.gitConfigurator
        .applyOwnerToWorktree(workspaceCwd, member, secrets, {
          allowMainCheckout: policies.allowSharedLocalCheckoutCommit,
        })
        .catch(() => {});
    } else if (workspaceCwd) {
      await this.gitConfigurator.clearOwnerFromWorktree(workspaceCwd).catch(() => {});
    }
    await this.propagateOwnerToWorkspaceAgents(input.workspaceId, workspaceCwd, input.owner, paseo);
  }

  async handleAgentOpenBefore(
    payload: PluginHookPayload<"agent.open.before">,
    context: PluginHookContext,
  ): Promise<PluginHookResult<"agent.open.before">> {
    const { request } = payload;
    this.giteaUdsServer?.forgetAgent(request.agentId);
    if (request.cwd) {
      this.onKnownRepoDirectory?.(request.cwd);
    }
    if (request.labels && Object.keys(request.labels).length > 0) {
      this.agentLabelsById.set(request.agentId, { ...request.labels });
    }

    const { owner, workspaceId, cwd } = await this.resolveAgentEffectiveOwner(
      {
        id: request.agentId,
        workspaceId: request.workspaceId,
        cwd: request.cwd,
        title: request.title,
        metadata: request.metadata,
        labels: request.labels,
      },
      context.paseo,
    );

    // Ephemeral/background/internal helpers (e.g., structured branch-name/title generation) or history opens
    // must never trigger persisted agent metadata writes.
    const isInternalRequest = (request as { internal?: unknown }).internal === true;
    const shouldWritebackOwner =
      Boolean(owner) &&
      !parseWorkspaceOwnerMetadata(request.metadata) &&
      request.purpose === "interactive" &&
      request.background !== true &&
      !isInternalRequest &&
      !this.goneAgentIds.has(request.agentId);

    if (shouldWritebackOwner && owner && context.paseo?.agents?.ref) {
      const signature = `${owner.kind}:${owner.id}`;
      const existing = this.ownerWritebackStates.get(request.agentId);
      if (!existing || existing.signature !== signature) {
        const agentHandle = context.paseo.agents.ref(request.agentId);
        if (typeof agentHandle?.setMetadata === "function") {
          const token = ++this.ownerWritebackSeq;
          this.ownerWritebackStates.set(request.agentId, { signature, token });
          // Fire-and-forget writeback; never await inside agent.open.before to avoid lifecycle deadlocks.
          void Promise.resolve()
            .then(() => {
              const current = this.ownerWritebackStates.get(request.agentId);
              if (!current || current.token !== token || this.goneAgentIds.has(request.agentId)) {
                if (current && current.token === token && this.goneAgentIds.has(request.agentId)) {
                  this.ownerWritebackStates.delete(request.agentId);
                }
                return;
              }
              const cachedSnap =
                typeof agentHandle.current === "function" ? agentHandle.current() : null;
              if (
                cachedSnap &&
                ((cachedSnap as { archivedAt?: unknown }).archivedAt ||
                  (cachedSnap as { background?: unknown }).background === true ||
                  (cachedSnap as { internal?: unknown }).internal === true)
              ) {
                this.ownerWritebackStates.delete(request.agentId);
                return;
              }
              return agentHandle.setMetadata({
                [TEAM_COLLAB_OWNER_META_KEY]: owner,
              });
            })
            .catch((err) => {
              if (isAgentNotFoundError(err)) {
                this.markAgentGone(request.agentId);
                return;
              }
              const current = this.ownerWritebackStates.get(request.agentId);
              if (current && current.token === token) {
                this.ownerWritebackStates.delete(request.agentId);
              }
            });
        }
      }
    }

    const policies = this.getPolicies();
    const nextEnv: Record<string, string> = { ...request.env };
    // Always purge stale identity/token/shim entries before applying the resolved owner
    stripManagedSessionEnv(nextEnv, this.secretStore.dataDir);

    let nextAppendPrompt = request.appendSystemPrompt ? [...request.appendSystemPrompt] : undefined;

    const migratedTo = await this.resolveWorkspaceMigratedTo(
      workspaceId ?? request.workspaceId,
      cwd ?? request.cwd,
      context.paseo,
    );
    if (migratedTo) {
      if (request.purpose === "interactive") {
        nextAppendPrompt = [
          ...(nextAppendPrompt ?? []),
          buildMigratedGuardSystemPrompt(migratedTo),
        ];
      }
      return {
        ...request,
        env: nextEnv,
        ...(nextAppendPrompt ? { appendSystemPrompt: nextAppendPrompt } : {}),
      };
    }

    const gitInfo = await this.gitConfigurator.inspectGitDirectory(request.cwd);
    const isDisallowedSharedMainCheckout =
      gitInfo.isGitRepo && !gitInfo.isWorktree && !policies.allowSharedLocalCheckoutCommit;

    if (owner?.kind === "bot") {
      nextEnv.TEAM_COLLAB_OWNER_ID = SYSTEM_BOT_MEMBER_ID;
      return {
        ...request,
        env: nextEnv,
        ...(nextAppendPrompt ? { appendSystemPrompt: nextAppendPrompt } : {}),
      };
    }

    if (owner?.kind === "member") {
      const roster = this.getRoster();
      const member = roster.find((m) => m.id === owner.id) ?? {
        id: owner.id,
        name: owner.name,
        email: owner.email,
        enabled: true,
      };
      const secrets = this.secretStore.getMemberSecrets(owner.id);
      const originHost = request.cwd
        ? await this.gitConfigurator.resolveRepoOriginHost(request.cwd)
        : null;
      const remoteUrls = request.cwd ? await this.gitConfigurator.listRemoteUrls(request.cwd) : [];
      const platforms = resolveEffectivePlatformCredentials(secrets, member);

      const giteaStrictRepoSlugs: string[] = [];
      let giteaStrictTargetHost: string | null = null;
      for (const remoteUrl of remoteUrls) {
        const host = this.gitConfigurator.extractHostnameFromRemoteUrl(remoteUrl);
        if (host && this.isMatchingGiteaStrictHost(host)) {
          if (!giteaStrictTargetHost) {
            giteaStrictTargetHost = host;
          }
          const slug = parseRepoSlugFromRemoteUrl(remoteUrl, host);
          if (slug && !giteaStrictRepoSlugs.includes(slug)) {
            giteaStrictRepoSlugs.push(slug);
          }
        }
      }
      if (!giteaStrictTargetHost && originHost && this.isMatchingGiteaStrictHost(originHost)) {
        giteaStrictTargetHost = originHost;
      }
      const isGiteaStrictWorkspace = Boolean(giteaStrictTargetHost);

      const isOriginConfiguredGiteaHost =
        Boolean(originHost) &&
        platforms.some((e) => {
          if (e.provider !== "gitea") return false;
          const parsed = parseGiteaEndpoint(
            this.gitConfigurator.resolveEffectiveGiteaUrl(e.serverUrl, "gitea"),
          );
          return parsed?.hostname === originHost;
        });

      nextEnv.TEAM_COLLAB_OWNER_ID = member.id;
      nextEnv.GIT_AUTHOR_NAME = member.name;
      nextEnv.GIT_AUTHOR_EMAIL = member.email;
      nextEnv.GIT_COMMITTER_NAME = member.name;
      nextEnv.GIT_COMMITTER_EMAIL = member.email;

      // Never inject GIT_SSH_COMMAND for Gitea workspaces; preserve GitHub-only (and non-Gitea) SSH behavior.
      if (!isGiteaStrictWorkspace && !isOriginConfiguredGiteaHost) {
        const matchedSshKeyPath = this.gitConfigurator.resolveSshKeyForHost(
          member,
          secrets,
          originHost,
        );
        if (matchedSshKeyPath) {
          try {
            nextEnv.GIT_SSH_COMMAND = buildSshCommand(matchedSshKeyPath);
          } catch {
            // Ignore invalid sshKeyPath at open time
          }
        }
      }

      const pickPlatformToken = (provider: "github" | "gitlab") => {
        const candidates = platforms.filter((e) => e.provider === provider && Boolean(e.token));
        if (candidates.length === 0) return null;
        if (originHost) {
          const exact = candidates.find(
            (e) => parseGiteaEndpoint(e.serverUrl)?.hostname === originHost,
          );
          if (exact) return exact;
        }
        return candidates[0];
      };

      const githubEntry = pickPlatformToken("github");
      if (githubEntry?.token) {
        nextEnv.GH_TOKEN = githubEntry.token;
        nextEnv.GITHUB_TOKEN = githubEntry.token;
      }

      // Zero plaintext Gitea tokens in Agent env: NEVER inject GITEA_TOKEN, GITEA_INSTANCE_URL, or GITEA_CLI_CONFIG_DIR.
      const gitlabEntry = pickPlatformToken("gitlab");
      if (gitlabEntry?.token) {
        nextEnv.GITLAB_TOKEN = gitlabEntry.token;
        nextEnv.GITLAB_HOST =
          this.gitConfigurator.resolveEffectiveGiteaUrl(gitlabEntry.serverUrl, "gitlab") ??
          "https://gitlab.com";
      }

      if (
        isGiteaStrictWorkspace &&
        member.enabled !== false &&
        member.id !== SYSTEM_BOT_MEMBER_ID
      ) {
        const shims = this.gitConfigurator.ensureMemberShims(member, secrets);
        const shimDir = shims.cliShimDir ?? shims.teaShimDir;
        applyGiteaShimToEnv(nextEnv, this.secretStore.dataDir, shimDir, shims.zdotdir);
        nextEnv.TEAM_COLLAB_GITEA_STRICT_HOSTS = Array.from(this.giteaStrictHosts).join(",");

        const effectiveWsId = workspaceId ?? request.workspaceId ?? null;
        const workspaceDisplayName = (() => {
          if (!effectiveWsId) return undefined;
          const cachedName = this.workspaceById.get(effectiveWsId)?.name?.trim();
          if (cachedName) return cachedName;
          try {
            const snap = context.paseo?.workspaces?.ref?.(effectiveWsId)?.current?.() as
              | { name?: string | null; title?: string | null }
              | null
              | undefined;
            return snap?.name?.trim() || snap?.title?.trim() || undefined;
          } catch {
            return undefined;
          }
        })();
        if (this.giteaUdsServer) {
          const sockPath =
            this.giteaUdsServer.socketPath ?? (await this.giteaUdsServer.start().catch(() => null));
          const reg = this.giteaUdsServer.registerSession({
            agentId: request.agentId,
            workspaceId: effectiveWsId,
            workspaceOwnerId: owner.id,
            actorMemberId: member.id,
            botId: null,
            botScope: null,
            ownerMemberId: owner.id,
            ...(workspaceDisplayName ? { workspaceName: workspaceDisplayName } : {}),
            isScheduledRun: false,
            ...(giteaStrictRepoSlugs.length > 0 ? { repoSlugs: giteaStrictRepoSlugs } : {}),
            cwd: request.cwd || null,
          });
          const boundSock = reg.socketPath ?? sockPath;
          if (boundSock) {
            nextEnv.TEAM_COLLAB_CRED_SOCK = boundSock;
            nextEnv.TEAM_COLLAB_CRED_IPC_TOKEN = reg.ipcToken;
          }
        }

        if (request.purpose !== "history" && !isInternalRequest) {
          const hubUrlFallback = this.getHubUrl();
          const primaryRepoSlug = giteaStrictRepoSlugs[0] ?? null;
          if (
            typeof member.hubUserId !== "number" ||
            !Number.isSafeInteger(member.hubUserId) ||
            member.hubUserId <= 0
          ) {
            const prompt = formatGiteaLeaseAuthPrompt({
              code: "HUB_USER_UNBOUND",
              memberId: member.id,
              workspaceOwnerId: owner.id,
              repoSlug: primaryRepoSlug,
              targetHost: giteaStrictTargetHost,
              hubUrl: hubUrlFallback,
            });
            nextAppendPrompt = [...(nextAppendPrompt ?? []), prompt.message];
          } else if (this.hubLeaseBroker && giteaStrictRepoSlugs.length > 0) {
            const leaseBotId = effectiveWsId?.trim()
              ? `workspace:${effectiveWsId.trim()}`
              : `agent:${request.agentId.trim()}`;
            const resolvePromise = this.hubLeaseBroker
              .resolveGitLease({
                botId: leaseBotId,
                memberUserId: member.hubUserId,
                hostId: this.getHostId(),
                repoSlugs: giteaStrictRepoSlugs,
                purpose: DEFAULT_GIT_LEASE_PURPOSE,
                ...(workspaceDisplayName ? { workspaceName: workspaceDisplayName } : {}),
              })
              .catch(
                (): GitLeaseResult => ({
                  status: "error",
                  code: "LEASE_RESOLVE_EXCEPTION",
                }),
              );
            const raced = await awaitWithTimeout(resolvePromise, this.gitLeaseOpenTimeoutMs);
            let authPromptMsg: string | null = null;
            if (!raced.timedOut) {
              authPromptMsg = formatGitLeaseResultAuthPrompt({
                result: raced.value,
                memberId: member.id,
                workspaceOwnerId: owner.id,
                repoSlug: primaryRepoSlug,
                targetHost: giteaStrictTargetHost!,
                hubUrlFallback,
              });
            } else {
              const active = this.hubLeaseBroker.getActiveGitLease({
                memberUserId: member.hubUserId,
                ...(primaryRepoSlug ? { repoSlug: primaryRepoSlug } : {}),
              });
              if (!active) {
                const latest = this.hubLeaseBroker.getLatestGitLeaseStatus({
                  memberUserId: member.hubUserId,
                  ...(primaryRepoSlug ? { repoSlug: primaryRepoSlug } : {}),
                });
                const code = mapLatestGitLeaseStatusCode(latest);
                authPromptMsg = formatGiteaLeaseAuthPrompt({
                  code,
                  memberId: member.id,
                  workspaceOwnerId: owner.id,
                  repoSlug: primaryRepoSlug,
                  targetHost: giteaStrictTargetHost,
                  hubUrl: latest?.hubUrl ?? hubUrlFallback,
                  approvalId: latest?.approvalId,
                  approvalExpiresAt: latest?.approvalExpiresAt,
                  expiresAt: latest?.expiresAt,
                  ttlSec: latest?.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
                  detail: latest?.message,
                }).message;
              }
            }
            if (authPromptMsg) {
              nextAppendPrompt = [...(nextAppendPrompt ?? []), authPromptMsg];
            }
          }
        }
      }

      if (
        isDisallowedSharedMainCheckout &&
        policies.blockUnclaimedGitCommitPush &&
        request.purpose === "interactive"
      ) {
        nextAppendPrompt = [
          ...(nextAppendPrompt ?? []),
          buildUnclaimedGuardSystemPrompt("shared_main_checkout"),
        ];
      }

      return {
        ...request,
        env: nextEnv,
        ...(nextAppendPrompt ? { appendSystemPrompt: nextAppendPrompt } : {}),
      };
    }

    // Unclaimed session
    if (policies.blockUnclaimedGitCommitPush && request.purpose === "interactive") {
      const reason = isDisallowedSharedMainCheckout ? "shared_main_checkout" : "unclaimed";
      nextAppendPrompt = [...(nextAppendPrompt ?? []), buildUnclaimedGuardSystemPrompt(reason)];
    }

    return {
      ...request,
      env: nextEnv,
      ...(nextAppendPrompt ? { appendSystemPrompt: nextAppendPrompt } : {}),
    };
  }

  private async emitPermissionDeny(params: {
    requestId: string;
    agentId: string;
    workspaceId: string | null;
    ownerId: string | null;
    ownerName: string | null;
    command: string;
    denyReason: PermissionGuardDenyReason;
    denyMessage: string;
    blockingDecision: boolean;
    paseo: PaseoApiType | null | undefined;
  }): Promise<PermissionHookBlockingDecision | undefined> {
    if (params.blockingDecision) {
      this.onPermissionBlocked?.({
        requestId: params.requestId,
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        ownerId: params.ownerId,
        ownerName: params.ownerName,
        command: params.command,
        denyReason: params.denyReason,
      });
      return {
        type: "deny",
        message: params.denyMessage.slice(0, MAX_BLOCKING_PERMISSION_DENY_MESSAGE_CHARS),
      };
    }

    if (!params.paseo?.agents?.ref) {
      return undefined;
    }

    try {
      await params.paseo.agents.ref(params.agentId).respondToPermission({
        requestId: params.requestId,
        response: {
          behavior: "deny",
          message: params.denyMessage,
        },
      });
      this.onPermissionBlocked?.({
        requestId: params.requestId,
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        ownerId: params.ownerId,
        ownerName: params.ownerName,
        command: params.command,
        denyReason: params.denyReason,
      });
    } catch {
      // Ignore permission race if already resolved
    }
    return undefined;
  }

  private fallbackManagedBotActorFromMetadata(
    metadata: Readonly<Record<string, unknown>> | null | undefined,
    labels: Readonly<Record<string, string>> | null | undefined,
    cwd: string | null | undefined,
  ): ManagedBotPermissionActorInfo | null {
    const botMeta = parseManagedBotMetadata(metadata);
    const isBotDir = isManagedBotDirectory(cwd);
    if (!botMeta && !isBotDir) {
      return null;
    }
    const metaRec = metadataRecord(metadata);
    const rawTrigger = asNonEmptyString(metaRec?.[TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY]);
    const validTrigger = rawTrigger && rawTrigger !== SYSTEM_BOT_MEMBER_ID ? rawTrigger : null;
    const isScheduledRun =
      Boolean(
        botMeta?.threadId &&
        (botMeta.threadId.startsWith("thr_sched") || botMeta.threadId.startsWith("thr_evt")),
      ) || isUnattendedWorkflowSignal({ metadata, labels });
    return {
      botId: botMeta?.botId ?? "managed-bot",
      botScope: botMeta?.scope ?? null,
      ownerMemberId: null,
      triggeredByMemberId: isScheduledRun ? null : validTrigger,
      isScheduledRun,
    };
  }

  private isMatchingGiteaStrictHost(host: string | null | undefined): boolean {
    if (!host) return false;
    const bare = host.trim().toLowerCase().replace(/:\d+$/, "");
    return this.giteaStrictHosts.has(bare);
  }

  private checkInlineGitIdentityOverrides(
    overrides: InlineGitAuthorOverrides,
    member: TeamMemberProfile,
  ): string | null {
    if (overrides.forbiddenConfigEnvVars && overrides.forbiddenConfigEnvVars.length > 0) {
      return `forbidden Git config env var(s): ${overrides.forbiddenConfigEnvVars.join(", ")}`;
    }
    if (overrides.forbiddenConfigOverrides && overrides.forbiddenConfigOverrides.length > 0) {
      return `forbidden Git/CLI config override(s): ${overrides.forbiddenConfigOverrides.join(", ")}`;
    }
    if (overrides.directGiteaCliPaths && overrides.directGiteaCliPaths.length > 0) {
      const shimsRootRaw = path.resolve(this.secretStore.dataDir, "shims");
      const shimsRootNorm = normalizeFsPath(shimsRootRaw);
      const bypassPaths = overrides.directGiteaCliPaths.filter((candidate) => {
        const resolved = path.resolve(candidate);
        const normalized = normalizeFsPath(candidate);
        return (
          !resolved.startsWith(shimsRootRaw + path.sep) &&
          !normalized.startsWith(shimsRootNorm + path.sep)
        );
      });
      if (bypassPaths.length > 0) {
        return `direct Gitea CLI path bypasses shim: ${bypassPaths.join(", ")}`;
      }
    }
    if (overrides.mutatedConfigKeys && overrides.mutatedConfigKeys.length > 0) {
      return `compound git config mutation with write: ${overrides.mutatedConfigKeys.join(", ")}`;
    }
    const expectedName = member.name.trim();
    const expectedEmail = member.email.trim().toLowerCase();
    const namePairs: Array<[string, string | undefined]> = [
      ["GIT_AUTHOR_NAME", overrides.authorName],
      ["GIT_COMMITTER_NAME", overrides.committerName],
      ["git -c user.name", overrides.configUserName],
      ...(overrides.configUserNames ?? []).map((v): [string, string] => ["git -c user.name", v]),
      ["git commit --author", overrides.authorFlagName],
    ];
    for (const [label, value] of namePairs) {
      if (value !== undefined && value.trim() !== expectedName) {
        return `${label}="${value}" != "${expectedName}"`;
      }
    }
    const emailPairs: Array<[string, string | undefined]> = [
      ["GIT_AUTHOR_EMAIL", overrides.authorEmail],
      ["GIT_COMMITTER_EMAIL", overrides.committerEmail],
      ["git -c user.email", overrides.configUserEmail],
      ...(overrides.configUserEmails ?? []).map((v): [string, string] => ["git -c user.email", v]),
      ["git commit --author", overrides.authorFlagEmail],
    ];
    for (const [label, value] of emailPairs) {
      if (value !== undefined && value.trim().toLowerCase() !== expectedEmail) {
        return `${label}="${value}" != "${member.email.trim()}"`;
      }
    }
    return null;
  }

  async handleAgentPermissionBefore(
    payload: PluginHookPayload<"agent.permission.before">,
    context: PluginHookContext,
    options?: HandleAgentPermissionBeforeOptions,
  ): Promise<PermissionHookBlockingDecision | undefined> {
    const command = extractCommandFromPermissionRequest(payload.request);
    if (!command) {
      return undefined;
    }
    const agent: PluginHookAgent = payload.agent;
    const inspection = inspectProtectedGitWriteCommand(command, agent.cwd);
    if (!inspection.isProtected) {
      return undefined;
    }

    const blockingDecision = options?.blockingDecision === true;
    const lookupOptions: WorkspaceLookupOptions | undefined = blockingDecision
      ? {
          preferCurrentSnapshot: true,
          refreshTimeoutMs:
            options?.refreshTimeoutMs ?? DEFAULT_BLOCKING_PERMISSION_REFRESH_TIMEOUT_MS,
          timedOutWorkspaceIds: new Set<string>(),
        }
      : undefined;

    let labels = this.agentLabelsById.get(agent.id);
    let metadata: Readonly<Record<string, unknown>> | null = agent.metadata;

    if (!labels && context.paseo?.agents?.ref) {
      try {
        const handle = context.paseo.agents.ref(agent.id);
        let snap = handle.current?.() ?? null;
        if (!snap) {
          const refreshPromise = handle.refresh().catch(() => null);
          if (blockingDecision && lookupOptions) {
            const raced = await awaitWithTimeout(
              refreshPromise,
              lookupOptions.refreshTimeoutMs ?? DEFAULT_BLOCKING_PERMISSION_REFRESH_TIMEOUT_MS,
            );
            snap = raced.timedOut ? null : (raced.value?.agent ?? null);
          } else {
            snap = (await refreshPromise)?.agent ?? null;
          }
        }
        if (snap?.labels && Object.keys(snap.labels).length > 0) {
          labels = snap.labels;
          this.agentLabelsById.set(agent.id, { ...snap.labels });
        }
        if (
          (!metadata || Object.keys(metadata).length === 0) &&
          snap?.metadata &&
          Object.keys(snap.metadata).length > 0
        ) {
          metadata = snap.metadata;
        }
      } catch {
        // Ignore snapshot lookup failure
      }
    }

    const isManagedBot = isManagedBotMetadata(metadata) || isManagedBotDirectory(agent.cwd);

    const { owner, workspaceId, cwd } = await this.resolveAgentEffectiveOwner(
      {
        id: agent.id,
        workspaceId: agent.workspaceId,
        cwd: agent.cwd,
        title: agent.title,
        parentAgentId: agent.parentAgentId,
        metadata,
        labels,
      },
      context.paseo,
      lookupOptions,
    );

    // Resolve target repo directory (supporting `git -C <dir>` and `cd <dir>`)
    const candidateDirs: string[] = [];
    for (const dir of [...inspection.targetDirs, cwd, agent.cwd]) {
      if (dir && !candidateDirs.includes(dir)) {
        candidateDirs.push(dir);
      }
    }
    let effectiveRepoCwd: string | null = null;
    for (const dir of candidateDirs) {
      const info = await this.gitConfigurator.inspectGitDirectory(dir);
      if (info.isGitRepo) {
        effectiveRepoCwd = dir;
        break;
      }
    }
    if (!effectiveRepoCwd) {
      effectiveRepoCwd = inspection.targetDirs[0] ?? cwd ?? agent.cwd ?? null;
    }

    // Resolve target workspace entry (if command targets a specific directory via cd / git -C, look up THAT workspace)
    let targetWsEntry: CachedWorkspaceEntry | null = null;
    if (effectiveRepoCwd) {
      targetWsEntry = await this.lookupWorkspaceByCwd(
        effectiveRepoCwd,
        context.paseo,
        lookupOptions,
      );
    }
    if (!targetWsEntry && (workspaceId ?? agent.workspaceId)) {
      targetWsEntry = await this.lookupWorkspaceById(
        (workspaceId ?? agent.workspaceId)!,
        context.paseo,
        lookupOptions,
      );
    }

    const effectiveWorkspaceId = targetWsEntry?.workspaceId ?? workspaceId ?? agent.workspaceId;
    const isCrossWorkspaceTarget = Boolean(
      targetWsEntry && targetWsEntry.workspaceId !== workspaceId,
    );
    const effectiveOwnerForTarget = isCrossWorkspaceTarget
      ? (targetWsEntry?.owner ?? null)
      : (owner ?? targetWsEntry?.owner ?? null);

    const migratedTo = await this.resolveWorkspaceMigratedTo(
      effectiveWorkspaceId,
      effectiveRepoCwd ?? cwd ?? agent.cwd,
      context.paseo,
      lookupOptions,
    );
    if (migratedTo) {
      return this.emitPermissionDeny({
        requestId: payload.request.id,
        agentId: agent.id,
        workspaceId: effectiveWorkspaceId,
        ownerId: effectiveOwnerForTarget?.id ?? null,
        ownerName: effectiveOwnerForTarget?.name ?? null,
        command,
        denyReason: "migrated",
        denyMessage: buildMigratedPermissionDenyMessage(migratedTo),
        blockingDecision,
        paseo: context.paseo,
      });
    }

    // Determine whether this command targets strict Gitea (git.ezcloud.cc)
    const hasGiteaCandidateCommand =
      inspection.hasGitCommit ||
      inspection.hasGitPush ||
      inspection.hasGtWrite ||
      inspection.hasTeaWrite;
    const remoteUrls = effectiveRepoCwd
      ? await this.gitConfigurator.listRemoteUrls(effectiveRepoCwd)
      : [];
    const remoteHosts = remoteUrls
      .map((u) => this.gitConfigurator.extractHostnameFromRemoteUrl(u))
      .filter((h): h is string => Boolean(h));
    const matchedExplicitHost =
      inspection.explicitHosts.find((h) => this.isMatchingGiteaStrictHost(h)) ?? null;
    const matchedRemoteHost = remoteHosts.find((h) => this.isMatchingGiteaStrictHost(h)) ?? null;

    let giteaStrictTargetHost: string | null = null;
    if (hasGiteaCandidateCommand) {
      if (matchedExplicitHost) {
        giteaStrictTargetHost = matchedExplicitHost;
      } else if (matchedRemoteHost) {
        giteaStrictTargetHost = matchedRemoteHost;
      } else if (inspection.hasGtWrite || inspection.hasTeaWrite) {
        const hasExplicitAlternateHost = inspection.explicitHosts.length > 0;
        const hasAlternateGiteaRemote = remoteHosts.some((h) => !isGitHubHostName(h));
        if (!hasExplicitAlternateHost && !hasAlternateGiteaRemote) {
          giteaStrictTargetHost = DEFAULT_GITEA_STRICT_HOST;
        }
      }
    }

    const policies = this.getPolicies();

    // Strict fail-closed L1 (+ optional PR-4 lease seam) enforcement for Gitea (git.ezcloud.cc)
    if (giteaStrictTargetHost) {
      const managedBotActor = isManagedBot
        ? (this.resolveManagedBotActor?.({
            agentId: agent.id,
            metadata,
            cwd: agent.cwd,
          }) ?? this.fallbackManagedBotActorFromMetadata(metadata, labels, agent.cwd))
        : null;

      if (isManagedBot) {
        if (
          !managedBotActor ||
          managedBotActor.isScheduledRun ||
          !managedBotActor.triggeredByMemberId
        ) {
          return this.emitPermissionDeny({
            requestId: payload.request.id,
            agentId: agent.id,
            workspaceId: effectiveWorkspaceId,
            ownerId: targetWsEntry?.owner?.id ?? null,
            ownerName: targetWsEntry?.owner?.name ?? null,
            command,
            denyReason: "gitea_missing_trigger",
            denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：team Bot 或无人值守定时任务缺少触发成员授权（triggeredByMemberId），严禁回落 ownerMemberId 代提。请由具体成员发起会话并授权后重试。`,
            blockingDecision,
            paseo: context.paseo,
          });
        }
      }

      const isUnattendedNonBot =
        !isManagedBot &&
        isUnattendedWorkflowSignal({
          metadata,
          labels,
          title: agent.title,
        });
      const metaOwner = parseWorkspaceOwnerMetadata(metadata);
      const cachedAgentOwner = this.agentOwnerById.get(agent.id) ?? null;

      if (
        isUnattendedNonBot ||
        targetWsEntry?.owner?.kind === "bot" ||
        metaOwner?.kind === "bot" ||
        (!isManagedBot && owner?.kind === "bot")
      ) {
        return this.emitPermissionDeny({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: effectiveWorkspaceId,
          ownerId: SYSTEM_BOT_MEMBER_ID,
          ownerName: "System Bot",
          command,
          denyReason: "gitea_system_bot_forbidden",
          denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：禁止 SYSTEM_BOT 或无人值守流程代提代码或创建 PR。请切换至已认领真实成员的 Worktree 工作区后重试。`,
          blockingDecision,
          paseo: context.paseo,
        });
      }

      const workspaceOwner = targetWsEntry?.owner ?? null;
      if (!workspaceOwner || workspaceOwner.kind !== "member") {
        return this.emitPermissionDeny({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: effectiveWorkspaceId,
          ownerId: null,
          ownerName: null,
          command,
          denyReason: "unclaimed",
          denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：目标工作区尚未认领真实成员身份。请先使用 /iam @<memberId> 认领工作区归属人。`,
          blockingDecision,
          paseo: context.paseo,
        });
      }

      if (!policies.allowSharedLocalCheckoutCommit && effectiveRepoCwd) {
        const gitInfo = await this.gitConfigurator.inspectGitDirectory(effectiveRepoCwd);
        if (gitInfo.isGitRepo && !gitInfo.isWorktree) {
          return this.emitPermissionDeny({
            requestId: payload.request.id,
            agentId: agent.id,
            workspaceId: effectiveWorkspaceId,
            ownerId: workspaceOwner.id,
            ownerName: workspaceOwner.name,
            command,
            denyReason: "shared_main_checkout",
            denyMessage: buildPermissionDenyMessage("shared_main_checkout"),
            blockingDecision,
            paseo: context.paseo,
          });
        }
      }

      let actorMemberId: string | null = null;
      if (isManagedBot) {
        actorMemberId = managedBotActor?.triggeredByMemberId?.trim() || null;
      } else {
        const explicitTrigger = asNonEmptyString(
          metadataRecord(metadata)?.[TEAM_COLLAB_BOT_TRIGGERED_BY_META_KEY],
        );
        if (explicitTrigger) {
          actorMemberId = explicitTrigger;
        } else if (metaOwner?.kind === "member") {
          actorMemberId = metaOwner.id;
        } else if (
          owner?.kind === "member" &&
          targetWsEntry &&
          workspaceId &&
          targetWsEntry.workspaceId !== workspaceId
        ) {
          // Cross-workspace command (e.g. git -C /other/ws): caller's own workspace owner is the actor
          actorMemberId = owner.id;
        } else if (cachedAgentOwner?.kind === "member") {
          actorMemberId = cachedAgentOwner.id;
        } else {
          actorMemberId = workspaceOwner.id;
        }
      }

      if (!actorMemberId || actorMemberId === SYSTEM_BOT_MEMBER_ID) {
        return this.emitPermissionDeny({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: effectiveWorkspaceId,
          ownerId: workspaceOwner.id,
          ownerName: workspaceOwner.name,
          command,
          denyReason: "gitea_identity_missing",
          denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：无法解析有效的执行成员身份（actorMemberId），按 fail-closed 策略拒绝写入。`,
          blockingDecision,
          paseo: context.paseo,
        });
      }

      if (actorMemberId !== workspaceOwner.id) {
        return this.emitPermissionDeny({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: effectiveWorkspaceId,
          ownerId: workspaceOwner.id,
          ownerName: workspaceOwner.name,
          command,
          denyReason: "gitea_actor_owner_mismatch",
          denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：当前执行者 @${actorMemberId} 与目标工作区归属人 @${workspaceOwner.id} 不一致。仅允许工作区归属人本人执行 Gitea 写操作。`,
          blockingDecision,
          paseo: context.paseo,
        });
      }

      const member = this.getRoster().find((m) => m.id === workspaceOwner.id) ?? null;
      if (!member || member.enabled === false) {
        return this.emitPermissionDeny({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: effectiveWorkspaceId,
          ownerId: workspaceOwner.id,
          ownerName: workspaceOwner.name,
          command,
          denyReason: "gitea_identity_missing",
          denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：成员 @${workspaceOwner.id} 未在团队成员表启用，按 fail-closed 策略拒绝写入。`,
          blockingDecision,
          paseo: context.paseo,
        });
      }

      if (
        typeof member.hubUserId !== "number" ||
        !Number.isInteger(member.hubUserId) ||
        member.hubUserId <= 0
      ) {
        return this.emitPermissionDeny({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: effectiveWorkspaceId,
          ownerId: member.id,
          ownerName: member.name,
          command,
          denyReason: "gitea_hub_user_unbound",
          denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：成员 @${member.id} 尚未绑定 Hub 用户 ID（hubUserId），默认 fail-closed 拒绝写入。请先在 Team Collab 设置中为 @${member.id} 绑定 hubUserId。`,
          blockingDecision,
          paseo: context.paseo,
        });
      }

      const inlineMismatch = this.checkInlineGitIdentityOverrides(
        inspection.inlineOverrides,
        member,
      );
      if (inlineMismatch) {
        return this.emitPermissionDeny({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: effectiveWorkspaceId,
          ownerId: member.id,
          ownerName: member.name,
          command,
          denyReason: "gitea_git_identity_mismatch",
          denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：命令内联 Git 署名与成员 @${member.id} 不一致（${inlineMismatch}）。`,
          blockingDecision,
          paseo: context.paseo,
        });
      }

      if (effectiveRepoCwd) {
        const gitIdentity = await this.gitConfigurator.readWorktreeIdentity(effectiveRepoCwd);
        if (gitIdentity.isGitRepo) {
          const expectedName = member.name.trim();
          const expectedEmail = member.email.trim().toLowerCase();
          const worktreeOk =
            gitIdentity.worktreeConfigEnabled &&
            gitIdentity.worktreeUserName?.trim() === expectedName &&
            gitIdentity.worktreeUserEmail?.trim().toLowerCase() === expectedEmail &&
            gitIdentity.effectiveUserName?.trim() === expectedName &&
            gitIdentity.effectiveUserEmail?.trim().toLowerCase() === expectedEmail;
          if (!worktreeOk) {
            return this.emitPermissionDeny({
              requestId: payload.request.id,
              agentId: agent.id,
              workspaceId: effectiveWorkspaceId,
              ownerId: member.id,
              ownerName: member.name,
              command,
              denyReason: "gitea_git_identity_mismatch",
              denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：Worktree Git 署名（--worktree user.name/user.email）与成员 @${member.id}（${expectedName} <${member.email.trim()}>）不一致或未配置。请重新执行 /iam @${member.id} 刷新配置。`,
              blockingDecision,
              paseo: context.paseo,
            });
          }
        } else if (inspection.hasGitCommit || inspection.hasGitPush) {
          return this.emitPermissionDeny({
            requestId: payload.request.id,
            agentId: agent.id,
            workspaceId: effectiveWorkspaceId,
            ownerId: member.id,
            ownerName: member.name,
            command,
            denyReason: "gitea_git_identity_mismatch",
            denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：无法验证目标目录的 --worktree Git 署名配置，按 fail-closed 策略拒绝写入。`,
            blockingDecision,
            paseo: context.paseo,
          });
        }
      } else if (inspection.hasGitCommit || inspection.hasGitPush) {
        return this.emitPermissionDeny({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: effectiveWorkspaceId,
          ownerId: member.id,
          ownerName: member.name,
          command,
          denyReason: "gitea_git_identity_mismatch",
          denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：缺少可校验的 Git 工作区目录，按 fail-closed 策略拒绝写入。`,
          blockingDecision,
          paseo: context.paseo,
        });
      }

      if (this.giteaLeaseVerifier) {
        let leaseCheck: GiteaLeaseVerificationResult;
        try {
          leaseCheck = await this.giteaLeaseVerifier({
            actorMemberId,
            workspaceOwnerId: workspaceOwner.id,
            hubUserId: member.hubUserId,
            workspaceId: effectiveWorkspaceId,
            cwd: effectiveRepoCwd,
            targetHost: giteaStrictTargetHost,
            command,
            agentId: agent.id,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.emitPermissionDeny({
            requestId: payload.request.id,
            agentId: agent.id,
            workspaceId: effectiveWorkspaceId,
            ownerId: member.id,
            ownerName: member.name,
            command,
            denyReason: "gitea_lease_invalid",
            denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：Hub 租约实时校验失败（${msg}），按 fail-closed 策略拒绝写入。`,
            blockingDecision,
            paseo: context.paseo,
          });
        }
        if (!leaseCheck.ok) {
          return this.emitPermissionDeny({
            requestId: payload.request.id,
            agentId: agent.id,
            workspaceId: effectiveWorkspaceId,
            ownerId: member.id,
            ownerName: member.name,
            command,
            denyReason: "gitea_lease_invalid",
            denyMessage:
              leaseCheck.message ||
              `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：Hub 短期租约无效或已过期（${leaseCheck.code}）。`,
            blockingDecision,
            paseo: context.paseo,
          });
        }
        if (leaseCheck.leaseMemberUserId !== member.hubUserId) {
          return this.emitPermissionDeny({
            requestId: payload.request.id,
            agentId: agent.id,
            workspaceId: effectiveWorkspaceId,
            ownerId: member.id,
            ownerName: member.name,
            command,
            denyReason: "gitea_lease_user_mismatch",
            denyMessage: `Team Collab 已拦截该 Gitea（${giteaStrictTargetHost}）写操作：Hub 租约持有人（${leaseCheck.leaseMemberUserId ?? "missing"}）与成员 @${member.id} 的 hubUserId（${member.hubUserId}）不一致或缺失。`,
            blockingDecision,
            paseo: context.paseo,
          });
        }
      }

      return undefined;
    }

    // Non-Gitea (e.g. GitHub-only or local) repositories preserve existing guard boundary
    if (!policies.blockUnclaimedGitCommitPush) {
      return undefined;
    }

    if (effectiveOwnerForTarget?.kind === "bot") {
      return undefined;
    }

    let denyReason: "unclaimed" | "shared_main_checkout" | null = null;
    if (!effectiveOwnerForTarget) {
      denyReason = "unclaimed";
    } else if (!policies.allowSharedLocalCheckoutCommit && (effectiveRepoCwd || cwd || agent.cwd)) {
      const gitInfo = await this.gitConfigurator.inspectGitDirectory(
        (effectiveRepoCwd || cwd || agent.cwd)!,
      );
      if (gitInfo.isGitRepo && !gitInfo.isWorktree) {
        denyReason = "shared_main_checkout";
      }
    }

    if (!denyReason) {
      return undefined;
    }

    return this.emitPermissionDeny({
      requestId: payload.request.id,
      agentId: agent.id,
      workspaceId: effectiveWorkspaceId,
      ownerId: effectiveOwnerForTarget?.id ?? null,
      ownerName: effectiveOwnerForTarget?.name ?? null,
      command,
      denyReason,
      denyMessage: buildPermissionDenyMessage(denyReason),
      blockingDecision,
      paseo: context.paseo,
    });
  }

  async evaluateWorkspaceGuardState(
    workspace: {
      id: string;
      workspaceDirectory?: string | null;
      projectRootPath?: string | null;
      workspaceKind?: string | null;
      metadata?: unknown;
    },
    policies?: TeamCollabPolicies,
  ): Promise<WorkspaceGuardState> {
    const effectivePolicies = policies ?? this.getPolicies();
    const owner = parseWorkspaceOwnerMetadata(workspace.metadata);
    const migratedTo = parseWorkspaceMigratedToMetadata(workspace.metadata);
    const dir = workspace.workspaceDirectory ?? workspace.projectRootPath ?? null;

    let isGitRepo = false;
    let isWorktree = workspace.workspaceKind === "worktree";

    if (isWorktree) {
      isGitRepo = true;
    } else if (dir) {
      const cacheKey = normalizeFsPath(dir);
      const now = Date.now();
      const cached = this.gitInspectCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        isGitRepo = cached.isGitRepo;
        isWorktree = cached.isWorktree;
      } else {
        const gitInfo = await this.gitConfigurator.inspectGitDirectory(dir);
        isGitRepo = gitInfo.isGitRepo;
        isWorktree = gitInfo.isWorktree;
        this.gitInspectCache.set(cacheKey, {
          expiresAt: now + 15_000,
          isGitRepo,
          isWorktree,
        });
      }
    }

    const isSharedMainCheckout =
      isGitRepo && !isWorktree && !effectivePolicies.allowSharedLocalCheckoutCommit;

    let commitPushBlocked = false;
    let blockReason: WorkspaceBlockReason = "none";

    if (migratedTo) {
      commitPushBlocked = true;
      blockReason = isSharedMainCheckout ? "shared_main_checkout" : "unclaimed_workspace";
    } else if (isGitRepo && !owner && effectivePolicies.blockUnclaimedGitCommitPush) {
      commitPushBlocked = true;
      blockReason = "unclaimed_workspace";
    } else if (isSharedMainCheckout) {
      commitPushBlocked = true;
      blockReason = "shared_main_checkout";
    }

    return {
      workspaceId: workspace.id,
      isWorktree,
      isSharedMainCheckout,
      commitPushBlocked,
      blockReason,
    };
  }

  forgetAgent(agentId: string): void {
    this.agentOwnerById.delete(agentId);
    this.agentLabelsById.delete(agentId);
    this.explicitlyClearedAgentIds.delete(agentId);
    this.pendingReloadAgentIds.delete(agentId);
    this.ownerWritebackStates.delete(agentId);
  }

  markAgentGone(agentId: string): void {
    this.forgetAgent(agentId);
    if (this.goneAgentIds.has(agentId)) {
      return;
    }
    if (this.goneAgentIds.size >= 2_000) {
      const oldest = this.goneAgentIds.values().next().value;
      if (oldest !== undefined) {
        this.goneAgentIds.delete(oldest);
      }
    }
    this.goneAgentIds.add(agentId);
  }

  clearAgentGone(agentId: string): void {
    this.goneAgentIds.delete(agentId);
  }
}
