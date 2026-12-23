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
import { resolveEffectivePlatformCredentials, type SecretStore } from "./secret-store.js";

type PaseoApiType = PluginHandlerContext["paseo"];
type PermissionRequestType = PluginHookPayload<"agent.permission.before">["request"];

export const MAX_BLOCKING_PERMISSION_DENY_MESSAGE_CHARS = 400;

export interface PermissionHookBlockingDecision {
  type: "deny";
  message: string;
}

export interface HandleAgentPermissionBeforeOptions {
  blockingDecision?: boolean;
  refreshTimeoutMs?: number;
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
  "GITEA_INSTANCE_URL",
  "GITEA_CLI_HOST",
  "GITEA_CLI_USER",
  "GITEA_CLI_CONFIG_DIR",
  "GITLAB_TOKEN",
  "GITLAB_HOST",
  "TEAM_COLLAB_OWNER_ID",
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
): { nextIdx: number; matchedRecursive: boolean; skipSegment: boolean } {
  let idx = 0;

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
            return { nextIdx: idx, matchedRecursive: true, skipSegment: true };
          }
          idx += 2;
          continue;
        }
        if (tok.startsWith("-S") && tok.length > 2) {
          if (isProtectedGitWriteCommand(tok.slice(2), depth + 1)) {
            return { nextIdx: idx, matchedRecursive: true, skipSegment: true };
          }
          idx += 1;
          continue;
        }
        if (tok.startsWith("--split-string=")) {
          if (isProtectedGitWriteCommand(tok.slice("--split-string=".length), depth + 1)) {
            return { nextIdx: idx, matchedRecursive: true, skipSegment: true };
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
        idx += 1;
      }
      if (isLookupOnly) {
        return { nextIdx: idx, matchedRecursive: false, skipSegment: true };
      }
      continue;
    }

    break;
  }

  return { nextIdx: idx, matchedRecursive: false, skipSegment: false };
}

export function isProtectedGitWriteCommand(rawCommand: string, depth = 0): boolean {
  if (!rawCommand || depth > 5) {
    return false;
  }
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return false;
  }

  const { tokens, subshells } = tokenizeShell(trimmed);
  for (const sub of subshells) {
    if (isProtectedGitWriteCommand(sub, depth + 1)) {
      return true;
    }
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

  for (const seg of segments) {
    const unwrapped = unwrapCommandPrefix(seg, depth);
    if (unwrapped.matchedRecursive) {
      return true;
    }
    if (unwrapped.skipSegment || unwrapped.nextIdx >= seg.length) {
      continue;
    }

    const idx = unwrapped.nextIdx;
    const bin = path.posix.basename(seg[idx].replaceAll("\\", "/")).toLowerCase();
    const args = seg.slice(idx + 1);

    if (bin === "eval") {
      const innerEval = args.filter((a) => a !== "--").join(" ");
      if (innerEval && isProtectedGitWriteCommand(innerEval, depth + 1)) {
        return true;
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
          if (isProtectedGitWriteCommand(args[i + 1], depth + 1)) {
            return true;
          }
          break;
        }
      }
      continue;
    }

    if (bin === "git") {
      let subcmd: string | null = null;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (GIT_FLAGS_WITH_VALUE.has(a)) {
          i += 1;
          continue;
        }
        if (a.startsWith("-")) {
          continue;
        }
        subcmd = a.toLowerCase();
        break;
      }
      if (subcmd === "commit" || subcmd === "push") {
        return true;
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
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (!endOfFlags && a === "--") {
          endOfFlags = true;
          continue;
        }
        if (!endOfFlags) {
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
        if (positional.length >= 2) break;
      }
      if (bin === "gt") {
        if (
          positional.length >= 2 &&
          positional[0] === "pr" &&
          (positional[1] === "create" || positional[1] === "new")
        ) {
          return true;
        }
      } else if (bin === "tea") {
        if (
          positional.length >= 2 &&
          (positional[0] === "pr" || positional[0] === "pull" || positional[0] === "pulls") &&
          positional[1] === "create"
        ) {
          return true;
        }
      } else if (positional.length >= 2 && positional[0] === "pr" && positional[1] === "create") {
        return true;
      }
    }
  }

  return false;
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

function stripManagedSessionEnv(env: Record<string, string>, dataDir: string): void {
  for (const key of MANAGED_SESSION_ENV_KEYS) {
    delete env[key];
  }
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

interface CachedWorkspaceEntry {
  workspaceId: string;
  cwd: string;
  normalizedCwd: string;
  owner: WorkspaceOwnerMetadata | null;
  pendingTeam: PendingTeamMetadata | null;
  migratedTo: MigratedToMetadata | null;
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
  denyReason: "migrated" | "unclaimed" | "shared_main_checkout";
}

export interface AttributionGuardOptions {
  secretStore: SecretStore;
  gitConfigurator: GitConfigurator;
  getPolicies: () => TeamCollabPolicies;
  getSettingsMembers: () => readonly TeamMemberProfile[];
  onKnownRepoDirectory?: (cwd: string) => void;
  onPermissionBlocked?: (info: PermissionBlockedAuditInfo) => void;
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
    this.interruptWaitTimeoutMs =
      options.interruptWaitTimeoutMs ?? DEFAULT_INTERRUPT_WAIT_TIMEOUT_MS;
    this.interruptPollIntervalMs =
      options.interruptPollIntervalMs ?? DEFAULT_INTERRUPT_POLL_INTERVAL_MS;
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

    this.workspaceById.set(workspaceId, {
      workspaceId,
      cwd,
      normalizedCwd,
      owner,
      pendingTeam,
      migratedTo,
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
          this.cacheWorkspace(entry.id, wsCwd, owner, pendingTeam, migratedTo);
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
      this.cacheWorkspace(workspaceId, cwd, owner, pendingTeam, migratedTo);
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
    input: { workspaceId: string; memberId: string | null },
    paseo: PaseoApiType,
  ): Promise<{
    workspaceId: string;
    owner: WorkspaceOwnerMetadata | null;
    gitConfigured: boolean;
    isWorktree: boolean;
  }> {
    return this.runWorkspaceMutation(input.workspaceId, async () => {
      const handle = paseo.workspaces.ref(input.workspaceId);
      const snap = (await handle.refresh().catch(() => null)) ?? handle.current?.() ?? null;
      if (!snap) {
        throw new Error(`Workspace not found: ${input.workspaceId}`);
      }
      const workspaceCwd = snap.workspaceDirectory ?? snap.projectRootPath;
      const migratedTo = parseWorkspaceMigratedToMetadata(snap.metadata);
      if (migratedTo) {
        throw new Error(
          `Workspace has been migrated to ${migratedTo.targetHostLabel}; unlock locally before reassigning owner.`,
        );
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
    const snap = (await handle.refresh().catch(() => null)) ?? handle.current?.() ?? null;
    if (!snap) {
      throw new Error(`Workspace not found: ${input.workspaceId}`);
    }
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
    const snap = (await handle.refresh().catch(() => null)) ?? handle.current?.() ?? null;
    if (!snap) {
      throw new Error(`Workspace not found: ${input.workspaceId}`);
    }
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
    const snap = (await handle.refresh().catch(() => null)) ?? handle.current?.() ?? null;
    if (!snap) {
      throw new Error(`Workspace not found: ${input.workspaceId}`);
    }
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
    const snap = (await handle.refresh().catch(() => null)) ?? handle.current?.() ?? null;
    if (!snap) {
      throw new Error(`Workspace not found: ${input.workspaceId}`);
    }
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
    const snap = (await handle.refresh().catch(() => null)) ?? handle.current?.() ?? null;
    if (!snap) {
      throw new Error(`Workspace not found: ${input.workspaceId}`);
    }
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
      const shims = this.gitConfigurator.ensureMemberShims(member, secrets);
      const originHost = request.cwd
        ? await this.gitConfigurator.resolveRepoOriginHost(request.cwd)
        : null;
      const platforms = resolveEffectivePlatformCredentials(secrets, member);

      nextEnv.TEAM_COLLAB_OWNER_ID = member.id;
      nextEnv.GIT_AUTHOR_NAME = member.name;
      nextEnv.GIT_AUTHOR_EMAIL = member.email;
      nextEnv.GIT_COMMITTER_NAME = member.name;
      nextEnv.GIT_COMMITTER_EMAIL = member.email;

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

      const pickPlatformToken = (provider: "github" | "gitea" | "gitlab") => {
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

      const giteaEntry = pickPlatformToken("gitea");
      if (giteaEntry?.token) {
        nextEnv.GITEA_TOKEN = giteaEntry.token;
        const effectiveGiteaUrl = this.gitConfigurator.resolveEffectiveGiteaUrl(
          giteaEntry.serverUrl,
          "gitea",
        );
        if (effectiveGiteaUrl) {
          nextEnv.GITEA_INSTANCE_URL = effectiveGiteaUrl;
        }
      }
      if (shims.gtConfigDir) {
        nextEnv.GITEA_CLI_CONFIG_DIR = shims.gtConfigDir;
      }

      const gitlabEntry = pickPlatformToken("gitlab");
      if (gitlabEntry?.token) {
        nextEnv.GITLAB_TOKEN = gitlabEntry.token;
        nextEnv.GITLAB_HOST =
          this.gitConfigurator.resolveEffectiveGiteaUrl(gitlabEntry.serverUrl, "gitlab") ??
          "https://gitlab.com";
      }
      const shimDir = shims.cliShimDir ?? shims.teaShimDir;
      if (shimDir) {
        const basePath = nextEnv.PATH || process.env.PATH || "";
        const parts = basePath.split(path.delimiter).filter(Boolean);
        nextEnv.PATH = [shimDir, ...parts.filter((p) => p !== shimDir)].join(path.delimiter);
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

  async handleAgentPermissionBefore(
    payload: PluginHookPayload<"agent.permission.before">,
    context: PluginHookContext,
    options?: HandleAgentPermissionBeforeOptions,
  ): Promise<PermissionHookBlockingDecision | undefined> {
    const command = extractCommandFromPermissionRequest(payload.request);
    if (!command || !isProtectedGitWriteCommand(command)) {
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

    const agent: PluginHookAgent = payload.agent;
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

    const migratedTo = await this.resolveWorkspaceMigratedTo(
      workspaceId ?? agent.workspaceId,
      cwd ?? agent.cwd,
      context.paseo,
      lookupOptions,
    );
    if (migratedTo) {
      const denyMessage = buildMigratedPermissionDenyMessage(migratedTo);
      if (blockingDecision) {
        this.onPermissionBlocked?.({
          requestId: payload.request.id,
          agentId: agent.id,
          workspaceId: workspaceId ?? agent.workspaceId,
          ownerId: owner?.id ?? null,
          ownerName: owner?.name ?? null,
          command,
          denyReason: "migrated",
        });
        return {
          type: "deny",
          message: denyMessage.slice(0, MAX_BLOCKING_PERMISSION_DENY_MESSAGE_CHARS),
        };
      }
      if (context.paseo?.agents?.ref) {
        try {
          await context.paseo.agents.ref(agent.id).respondToPermission({
            requestId: payload.request.id,
            response: {
              behavior: "deny",
              message: denyMessage,
            },
          });
          this.onPermissionBlocked?.({
            requestId: payload.request.id,
            agentId: agent.id,
            workspaceId: workspaceId ?? agent.workspaceId,
            ownerId: owner?.id ?? null,
            ownerName: owner?.name ?? null,
            command,
            denyReason: "migrated",
          });
        } catch {
          // Ignore permission race if already resolved
        }
      }
      return undefined;
    }

    const policies = this.getPolicies();
    if (!policies.blockUnclaimedGitCommitPush) {
      return undefined;
    }

    if (owner?.kind === "bot") {
      return undefined;
    }

    let denyReason: "unclaimed" | "shared_main_checkout" | null = null;
    if (!owner) {
      denyReason = "unclaimed";
    } else if (!policies.allowSharedLocalCheckoutCommit && (cwd || agent.cwd)) {
      const gitInfo = await this.gitConfigurator.inspectGitDirectory((cwd || agent.cwd)!);
      if (gitInfo.isGitRepo && !gitInfo.isWorktree) {
        denyReason = "shared_main_checkout";
      }
    }

    if (!denyReason) {
      return undefined;
    }

    const denyMessage = buildPermissionDenyMessage(denyReason);
    if (blockingDecision) {
      this.onPermissionBlocked?.({
        requestId: payload.request.id,
        agentId: agent.id,
        workspaceId: workspaceId ?? agent.workspaceId,
        ownerId: owner?.id ?? null,
        ownerName: owner?.name ?? null,
        command,
        denyReason,
      });
      return {
        type: "deny",
        message: denyMessage.slice(0, MAX_BLOCKING_PERMISSION_DENY_MESSAGE_CHARS),
      };
    }

    if (!context.paseo?.agents?.ref) {
      return undefined;
    }

    try {
      await context.paseo.agents.ref(agent.id).respondToPermission({
        requestId: payload.request.id,
        response: {
          behavior: "deny",
          message: denyMessage,
        },
      });
      this.onPermissionBlocked?.({
        requestId: payload.request.id,
        agentId: agent.id,
        workspaceId: workspaceId ?? agent.workspaceId,
        ownerId: owner?.id ?? null,
        ownerName: owner?.name ?? null,
        command,
        denyReason,
      });
    } catch {
      // Ignore permission race if already resolved
    }
    return undefined;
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
