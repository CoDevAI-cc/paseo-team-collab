import path from "node:path";

export type ShellConnector = "&&" | "||" | "|" | "&" | ";" | "\n" | null;

export interface ShellParseFlags {
  hasUnclosedQuote: boolean;
  hasRedirection: boolean;
  hasBackgroundAmpersand: boolean;
  hasSubshell: boolean;
  hasParameterExpansion: boolean;
  hasAnsiCOrLocaleQuote: boolean;
  hasUnsafeBraceExpansion: boolean;
  hasTrailingBackslash: boolean;
  hasEmptySegment: boolean;
}

export interface ParsedShellSegment {
  tokens: readonly string[];
  nextConnector: ShellConnector;
  /** Subshells (`$(...)` / backticks) captured while lexing this segment. */
  subshells: readonly string[];
  /** True when lexing this segment encountered ANSI-C / locale quoting or unsafe expansion. */
  hasSuspiciousQuoting: boolean;
  /** True when this segment encountered ANSI-C hex/unicode/octal/control escapes. */
  hasUndecodableEscape: boolean;
}

export interface ParsedShellCommand {
  raw: string;
  segments: readonly ParsedShellSegment[];
  subshells: readonly string[];
  flags: ShellParseFlags;
}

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

export interface ReadonlyShellVerdict {
  allowed: boolean;
  reason?:
    | "empty"
    | "unsafe_syntax"
    | "unallowed_cd_prefix"
    | "unallowed_segment"
    | "unallowed_git_flag";
}

export interface ExtractedGitTargets {
  repoSlugs: readonly string[];
  writeRepoSlugs: readonly string[];
  hasImplicitWriteTarget: boolean;
  hasUnresolvedDynamicRepoTarget: boolean;
  explicitHosts: readonly string[];
  targetDirs: readonly string[];
}

export interface ShellCommandPolicyAnalysis {
  parsed: ParsedShellCommand;
  protectedWrite: ProtectedGitWriteInspection;
  readonlyVerdict: ReadonlyShellVerdict;
  extractTargetsForHost(
    targetHost: string,
    normalizeRepoSlug?: (raw: string) => string | null,
  ): ExtractedGitTargets;
}

export const SHELL_WRAPPERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

// oxlint-disable-next-line no-control-regex -- intentional CR/LF/NUL sanitization guard
const CONTROL_CHAR_REGEX = /[\r\n\0]/;
const REPO_SLUG_SEGMENT_RE = /^[a-z0-9._-]+$/;
const SAFE_GIT_BRACE_BODY_RE = /^[a-zA-Z0-9._/:~+-]*$/;
const SENSITIVE_BIN_IN_RAW_RE = /(?:^|[\s;&|(){}'"`/\\])(git|gt|tea|gh)(?:$|[\s;&|(){}'"`<>])/gi;

const GIT_REMOTE_URL_SUBCOMMANDS = new Set(["push", "fetch", "pull", "clone", "ls-remote"]);

// Note: `--repo` is intentionally excluded here so it is parsed explicitly as a remote target.
const GIT_REMOTE_VALUE_FLAGS = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--upload-pack",
  "--exec",
  "--depth",
  "--origin",
  "-b",
  "--branch",
  "--reference",
  "-j",
  "--jobs",
]);

const GIT_FLAGS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
]);

// Verified against `gt help environment` (v2.3.0): exclude boolean flags.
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

// Verified against `tea --help` / `tea pr --help` (v0.16.0): `-R` is `--remote`, NOT `--repo`.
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

const GH_FLAGS_WITH_VALUE = new Set([
  "-R",
  "--repo",
  "--hostname",
  "-q",
  "--jq",
  "-t",
  "--template",
]);

const FORGE_SUBCMD_TEXT_VALUE_FLAGS = new Set([
  "-t",
  "--title",
  "-b",
  "--body",
  "-m",
  "--message",
  "-d",
  "--description",
  "--comment",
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

const SAFE_SIMPLE_BINS: ReadonlySet<string> = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "pwd",
  "which",
  "stat",
]);

const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "rev-list",
  "branch",
]);

const SAFE_GIT_GLOBAL_BOOL_FLAGS: ReadonlySet<string> = new Set([
  "--no-pager",
  "--no-optional-locks",
  "--bare",
]);

const SAFE_GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "--git-dir",
  "--work-tree",
]);

const MUTATING_GIT_BRANCH_FLAGS: ReadonlySet<string> = new Set([
  "-d",
  "-D",
  "--delete",
  "-m",
  "-M",
  "--move",
  "-c",
  "-C",
  "--copy",
  "-f",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
  "--create-reflog",
]);

const READONLY_GIT_BRANCH_FILTER_FLAGS: ReadonlySet<string> = new Set([
  "-l",
  "--list",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--show-current",
]);

const SAFE_NPM_RUN_SCRIPTS: ReadonlySet<string> = new Set(["typecheck", "lint", "format:check"]);
const SAFE_OPENSPEC_SUBCOMMANDS: ReadonlySet<string> = new Set(["validate", "list", "show"]);

const ANSI_C_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

function hasWhitespaceOrControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return /\s/.test(raw);
}

function hasDisallowedHostChar(raw: string): boolean {
  return hasWhitespaceOrControlChar(raw) || /[/\\@]/.test(raw);
}

function normalizeBareHostname(raw: string): string | null {
  const bare = raw.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
  return bare.length > 0 ? bare : null;
}

function normalizeGiteaHostToken(rawHost: string | null | undefined): string | null {
  if (typeof rawHost !== "string") {
    return null;
  }
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || hasDisallowedHostChar(trimmed)) {
    return null;
  }
  return normalizeBareHostname(trimmed);
}

function parseHttpHostname(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.trim() || CONTROL_CHAR_REGEX.test(rawUrl)) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return null;
    }
    return normalizeBareHostname(parsed.hostname);
  } catch {
    return null;
  }
}

/** Matches `normalizeAndValidateRepoSlug` in `server/hub-lease-broker.ts` exactly. */
function defaultNormalizeRepoSlug(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  if (hasWhitespaceOrControlChar(raw)) {
    return null;
  }
  if (raw.includes("*") || raw.includes("?") || raw.includes("..") || raw.includes("\\")) {
    return null;
  }
  let normalized = raw.toLowerCase();
  if (normalized.endsWith(".git")) {
    normalized = normalized.slice(0, -4);
  }
  const parts = normalized.split("/");
  if (parts.length !== 2) {
    return null;
  }
  const [owner, repo] = parts;
  if (!owner || !repo) {
    return null;
  }
  if (!REPO_SLUG_SEGMENT_RE.test(owner) || !REPO_SLUG_SEGMENT_RE.test(repo)) {
    return null;
  }
  if (owner === "." || repo === "." || owner.endsWith(".") || repo.endsWith(".")) {
    return null;
  }
  return `${owner}/${repo}`;
}

function parseRemoteRepoSlug(
  remoteUrl: string | null | undefined,
  expectedHost: string,
  normalizeRepoSlug: (raw: string) => string | null,
): string | null {
  if (typeof remoteUrl !== "string") {
    return null;
  }
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }
  const normalizedExpectedHost = normalizeGiteaHostToken(expectedHost);
  if (!normalizedExpectedHost) {
    return null;
  }

  if (!trimmed.includes("://")) {
    const scpMatch = /^[^@\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
    if (!scpMatch) {
      return null;
    }
    const host = normalizeGiteaHostToken(scpMatch[1]);
    if (!host || host !== normalizedExpectedHost) {
      return null;
    }
    return normalizeRepoSlug(scpMatch[2]!.replace(/^\/+/, ""));
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "https:" && proto !== "ssh:") {
    return null;
  }
  const host = normalizeGiteaHostToken(parsed.hostname);
  if (!host || host !== normalizedExpectedHost) {
    return null;
  }
  return normalizeRepoSlug(parsed.pathname.replace(/^\/+/, ""));
}

function normalizeHostnameToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsedHttpHost = parseHttpHostname(trimmed);
  if (parsedHttpHost) {
    return parsedHttpHost;
  }
  const scpMatch = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}\.?)(?::\d+)?:[^\s]+$/.exec(
    trimmed,
  );
  if (scpMatch?.[1]) {
    return normalizeBareHostname(scpMatch[1]);
  }
  const sshUrlMatch = /^ssh:\/\/(?:[^@\s/]+@)?([A-Za-z0-9.-]+\.?)(?::\d+)?\//i.exec(trimmed);
  if (sshUrlMatch?.[1]) {
    return normalizeBareHostname(sshUrlMatch[1]);
  }
  const hostPathMatch = /^([A-Za-z0-9.-]+\.[A-Za-z]{2,}\.?)(?::\d+)?\/[^/\s]+\/[^/\s]+$/.exec(
    trimmed,
  );
  if (hostPathMatch?.[1]) {
    return normalizeBareHostname(hostPathMatch[1]);
  }
  if (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}\.?(?::\d+)?$/.test(trimmed)) {
    return normalizeBareHostname(trimmed);
  }
  return null;
}

export function isGitHubHostName(hostname: string | null | undefined): boolean {
  if (!hostname) return false;
  const bare = normalizeBareHostname(hostname);
  if (!bare) return false;
  return bare === "github.com" || bare.endsWith(".github.com");
}

interface SubshellFrame {
  inSingle: boolean;
  inDouble: boolean;
  depth: number;
  hasWord: boolean;
}

function readBalancedSubshell(src: string, startIdx: number): { inner: string; nextIndex: number } {
  // Explicit frame stack avoids JS call-stack overflow and keeps trailing commands
  // (e.g. `&& git push`) outside the outer subshell even past 32 nested levels.
  const stack: SubshellFrame[] = [{ inSingle: false, inDouble: false, depth: 1, hasWord: false }];
  let i = startIdx;

  while (i < src.length && stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const ch = src[i]!;

    if (frame.inSingle) {
      if (ch === "'") {
        frame.inSingle = false;
      }
      i += 1;
      continue;
    }

    if (frame.inDouble) {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === "$" && src[i + 1] === "(") {
        stack.push({ inSingle: false, inDouble: false, depth: 1, hasWord: false });
        i += 2;
        continue;
      }
      if (ch === '"') {
        frame.inDouble = false;
      }
      i += 1;
      continue;
    }

    // Unquoted mode: skip POSIX word-start `#` comments up to newline.
    if (!frame.hasWord && ch === "#") {
      while (i < src.length && src[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < src.length) {
      frame.hasWord = true;
      i += 2;
      continue;
    }
    if (ch === "$" && src[i + 1] === "'") {
      const decoded = readAnsiCQuotedWord(src, i + 2);
      frame.hasWord = true;
      i = decoded.nextIndex;
      continue;
    }
    if (ch === "$" && src[i + 1] === '"') {
      frame.hasWord = true;
      frame.inDouble = true;
      i += 2;
      continue;
    }
    if (ch === "$" && src[i + 1] === "(") {
      frame.hasWord = true;
      stack.push({ inSingle: false, inDouble: false, depth: 1, hasWord: false });
      i += 2;
      continue;
    }
    if (ch === "'") {
      frame.hasWord = true;
      frame.inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      frame.hasWord = true;
      frame.inDouble = true;
      i += 1;
      continue;
    }
    if (ch === "(") {
      frame.hasWord = false;
      frame.depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      frame.hasWord = false;
      frame.depth -= 1;
      if (frame.depth === 0) {
        stack.pop();
      }
      i += 1;
      continue;
    }
    if (/[\s;&|{}><\n]/.test(ch)) {
      frame.hasWord = false;
      i += 1;
      continue;
    }
    frame.hasWord = true;
    i += 1;
  }

  const inner = src.slice(startIdx, stack.length === 0 ? i - 1 : i);
  return { inner, nextIndex: i };
}

function readAnsiCQuotedWord(
  raw: string,
  startIdx: number,
): { value: string; nextIndex: number; closed: boolean; hasUndecodableEscape: boolean } {
  let i = startIdx;
  let value = "";
  let hasUndecodableEscape = false;

  while (i < raw.length && raw[i] !== "'") {
    const ch = raw[i]!;
    if (ch !== "\\") {
      value += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= raw.length) {
      value += "\\";
      i += 1;
      break;
    }
    const esc = raw[i + 1]!;
    const simple = ANSI_C_SIMPLE_ESCAPES[esc];
    if (simple !== undefined) {
      value += simple;
      i += 2;
      continue;
    }
    if (esc === "x") {
      hasUndecodableEscape = true;
      const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 2, i + 4));
      if (hexMatch) {
        value += String.fromCharCode(Number.parseInt(hexMatch[0], 16));
        i += 2 + hexMatch[0].length;
      } else {
        i += 2;
      }
      continue;
    }
    if (esc === "u" || esc === "U") {
      hasUndecodableEscape = true;
      const maxDigits = esc === "u" ? 4 : 8;
      const hexMatch = new RegExp(`^[0-9a-fA-F]{1,${maxDigits}}`).exec(
        raw.slice(i + 2, i + 2 + maxDigits),
      );
      if (hexMatch) {
        const codePoint = Number.parseInt(hexMatch[0], 16);
        if (codePoint >= 0 && codePoint <= 0x10ffff) {
          value += String.fromCodePoint(codePoint);
        }
        i += 2 + hexMatch[0].length;
      } else {
        i += 2;
      }
      continue;
    }
    if (esc >= "0" && esc <= "7") {
      hasUndecodableEscape = true;
      const octMatch = /^[0-7]{1,3}/.exec(raw.slice(i + 1, i + 4));
      if (octMatch) {
        value += String.fromCharCode(Number.parseInt(octMatch[0], 8) & 0xff);
        i += 1 + octMatch[0].length;
      } else {
        i += 2;
      }
      continue;
    }
    if (esc === "c") {
      hasUndecodableEscape = true;
      if (i + 2 >= raw.length || raw[i + 2] === "'") {
        // Never consume the closing quote on `$'\c'`.
        i += 2;
      } else if (raw[i + 2] === "\\" && i + 3 < raw.length) {
        // Pairwise consume `\c\\`, `\c\'`, etc., so escaped chars never desync quotes.
        value += String.fromCharCode(raw.charCodeAt(i + 3) & 0x1f);
        i += 4;
      } else {
        value += String.fromCharCode(raw.charCodeAt(i + 2) & 0x1f);
        i += 3;
      }
      continue;
    }
    value += `\\${esc}`;
    i += 2;
  }

  const closed = i < raw.length && raw[i] === "'";
  return { value, nextIndex: closed ? i + 1 : i, closed, hasUndecodableEscape };
}

function skipRedirectionOperatorAndTarget(
  src: string,
  startIdx: number,
  subshells: string[],
  flags: ShellParseFlags,
): number {
  let i = startIdx;
  const ch = src[i]!;
  if (ch === ">") {
    if (src[i + 1] === ">" || src[i + 1] === "|" || src[i + 1] === "&") {
      i += 2;
    } else {
      i += 1;
    }
  } else if (ch === "<") {
    if (src[i + 1] === "<" && src[i + 2] === "<") {
      i += 3;
    } else if (src[i + 1] === "<" && src[i + 2] === "-") {
      i += 3;
    } else if (src[i + 1] === "<" || src[i + 1] === ">" || src[i + 1] === "&") {
      i += 2;
    } else {
      i += 1;
    }
  }

  while (i < src.length && (src[i] === " " || src[i] === "\t")) {
    i += 1;
  }

  let inSingle = false;
  let inDouble = false;
  while (i < src.length) {
    const c = src[i]!;
    if (inSingle) {
      if (c === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (c === "\\") {
        if (i + 1 >= src.length) {
          flags.hasTrailingBackslash = true;
          i += 1;
          break;
        }
        i += 2;
        continue;
      }
      if (c === "`") {
        flags.hasSubshell = true;
        const endTick = src.indexOf("`", i + 1);
        if (endTick > i) {
          subshells.push(src.slice(i + 1, endTick));
          i = endTick + 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (c === "$" && src[i + 1] === "(") {
        flags.hasSubshell = true;
        const { inner, nextIndex } = readBalancedSubshell(src, i + 2);
        subshells.push(inner);
        i = nextIndex;
        continue;
      }
      if (c === '"') inDouble = false;
      i += 1;
      continue;
    }

    if (
      /\s/.test(c) ||
      c === ";" ||
      c === "|" ||
      c === "&" ||
      c === ">" ||
      c === "<" ||
      c === "(" ||
      c === ")"
    ) {
      break;
    }
    if (c === "\\") {
      if (i + 1 >= src.length) {
        flags.hasTrailingBackslash = true;
        i += 1;
        break;
      }
      i += 2;
      continue;
    }
    if (c === "$" && src[i + 1] === "'") {
      flags.hasAnsiCOrLocaleQuote = true;
      const decoded = readAnsiCQuotedWord(src, i + 2);
      if (!decoded.closed) flags.hasUnclosedQuote = true;
      i = decoded.nextIndex;
      continue;
    }
    if (c === "$" && src[i + 1] === '"') {
      flags.hasAnsiCOrLocaleQuote = true;
      inDouble = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (c === "`") {
      flags.hasSubshell = true;
      const endTick = src.indexOf("`", i + 1);
      if (endTick > i) {
        subshells.push(src.slice(i + 1, endTick));
        i = endTick + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (c === "$" && src[i + 1] === "(") {
      flags.hasSubshell = true;
      const { inner, nextIndex } = readBalancedSubshell(src, i + 2);
      subshells.push(inner);
      i = nextIndex;
      continue;
    }
    i += 1;
  }

  if (inSingle || inDouble) {
    flags.hasUnclosedQuote = true;
  }
  return i;
}

/** Single POSIX-style shell lexer shared across all policy views. */
export function parseShellCommand(rawCommand: string): ParsedShellCommand {
  const raw = typeof rawCommand === "string" ? rawCommand : "";
  const trimmed = raw.trim();
  const flags: ShellParseFlags = {
    hasUnclosedQuote: false,
    hasRedirection: false,
    hasBackgroundAmpersand: false,
    hasSubshell: false,
    hasParameterExpansion: false,
    hasAnsiCOrLocaleQuote: false,
    hasUnsafeBraceExpansion: false,
    hasTrailingBackslash: false,
    hasEmptySegment: false,
  };
  const segments: ParsedShellSegment[] = [];
  const subshells: string[] = [];

  if (!trimmed) {
    return { raw, segments, subshells, flags };
  }

  let currentSeg: string[] = [];
  let currentSegSubshells: string[] = [];
  let currentWord = "";
  let hasWord = false;
  let segHasSuspiciousQuoting = false;
  let segHasUndecodableEscape = false;
  let inSingle = false;
  let inDouble = false;
  let i = 0;

  const recordSubshell = (inner: string) => {
    subshells.push(inner);
    currentSegSubshells.push(inner);
  };

  const flushWord = () => {
    if (hasWord) {
      currentSeg.push(currentWord);
      currentWord = "";
      hasWord = false;
    }
  };

  const flushSeg = (nextConnector: ShellConnector, allowEmpty = false) => {
    flushWord();
    if (currentSeg.length === 0) {
      if (!allowEmpty) {
        flags.hasEmptySegment = true;
      }
      if (currentSegSubshells.length > 0) {
        // Retain subshells from pure-redirection segments (e.g. `> $(git push ...)`).
        segments.push({
          tokens: [],
          nextConnector,
          subshells: currentSegSubshells,
          hasSuspiciousQuoting: segHasSuspiciousQuoting,
          hasUndecodableEscape: segHasUndecodableEscape,
        });
        currentSegSubshells = [];
      }
      segHasSuspiciousQuoting = false;
      segHasUndecodableEscape = false;
      return;
    }
    segments.push({
      tokens: currentSeg,
      nextConnector,
      subshells: currentSegSubshells,
      hasSuspiciousQuoting: segHasSuspiciousQuoting,
      hasUndecodableEscape: segHasUndecodableEscape,
    });
    currentSeg = [];
    currentSegSubshells = [];
    segHasSuspiciousQuoting = false;
    segHasUndecodableEscape = false;
  };

  while (i < trimmed.length) {
    const ch = trimmed[i]!;

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        currentWord += ch;
      }
      i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        if (i + 1 >= trimmed.length) {
          flags.hasTrailingBackslash = true;
          i += 1;
          continue;
        }
        currentWord += trimmed[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === "`") {
        flags.hasSubshell = true;
        const endTick = trimmed.indexOf("`", i + 1);
        if (endTick > i) {
          recordSubshell(trimmed.slice(i + 1, endTick));
          currentWord += "`...`";
          i = endTick + 1;
          continue;
        }
        currentWord += ch;
        i += 1;
        continue;
      }
      if (ch === "$" && trimmed[i + 1] === "(") {
        flags.hasSubshell = true;
        const { inner, nextIndex } = readBalancedSubshell(trimmed, i + 2);
        recordSubshell(inner);
        currentWord += "$(...)";
        i = nextIndex;
        continue;
      }
      if (ch === "$" && trimmed[i + 1] === "{") {
        flags.hasParameterExpansion = true;
        currentWord += ch;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        currentWord += ch;
      }
      i += 1;
      continue;
    }

    // Unquoted mode
    if (ch === "\\") {
      if (i + 1 >= trimmed.length) {
        flags.hasTrailingBackslash = true;
        i += 1;
        continue;
      }
      hasWord = true;
      currentWord += trimmed[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "$" && trimmed[i + 1] === "'") {
      flags.hasAnsiCOrLocaleQuote = true;
      segHasSuspiciousQuoting = true;
      hasWord = true;
      const decoded = readAnsiCQuotedWord(trimmed, i + 2);
      currentWord += decoded.value;
      if (decoded.hasUndecodableEscape) {
        segHasUndecodableEscape = true;
      }
      if (!decoded.closed) {
        flags.hasUnclosedQuote = true;
      }
      i = decoded.nextIndex;
      continue;
    }
    if (ch === "$" && trimmed[i + 1] === '"') {
      flags.hasAnsiCOrLocaleQuote = true;
      segHasSuspiciousQuoting = true;
      hasWord = true;
      inDouble = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      hasWord = true;
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      hasWord = true;
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === ">" || ch === "<") {
      flags.hasRedirection = true;
      if (hasWord && /^\d+$/.test(currentWord)) {
        currentWord = "";
        hasWord = false;
      } else {
        flushWord();
      }
      const prevSubCount = subshells.length;
      i = skipRedirectionOperatorAndTarget(trimmed, i, subshells, flags);
      for (let s = prevSubCount; s < subshells.length; s += 1) {
        currentSegSubshells.push(subshells[s]!);
      }
      continue;
    }
    if (ch === "`") {
      flags.hasSubshell = true;
      hasWord = true;
      const endTick = trimmed.indexOf("`", i + 1);
      if (endTick > i) {
        recordSubshell(trimmed.slice(i + 1, endTick));
        currentWord += "`...`";
        i = endTick + 1;
        continue;
      }
      currentWord += ch;
      i += 1;
      continue;
    }
    if (ch === "$" && trimmed[i + 1] === "(") {
      flags.hasSubshell = true;
      hasWord = true;
      const { inner, nextIndex } = readBalancedSubshell(trimmed, i + 2);
      recordSubshell(inner);
      currentWord += "$(...)";
      i = nextIndex;
      continue;
    }
    if (ch === "$" && trimmed[i + 1] === "{") {
      flags.hasParameterExpansion = true;
      hasWord = true;
      currentWord += ch;
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      flags.hasSubshell = true;
      flushSeg(null, true);
      i += 1;
      continue;
    }
    if (ch === "{") {
      const prev = i > 0 ? trimmed[i - 1] : "";
      const closeIdx = trimmed.indexOf("}", i + 1);
      const body = closeIdx >= 0 ? trimmed.slice(i + 1, closeIdx) : "";
      if (
        (prev === "@" || prev === "^") &&
        closeIdx >= 0 &&
        SAFE_GIT_BRACE_BODY_RE.test(body) &&
        !body.includes("..")
      ) {
        hasWord = true;
        currentWord += trimmed.slice(i, closeIdx + 1);
        i = closeIdx + 1;
        continue;
      }
      flags.hasUnsafeBraceExpansion = true;
      const next = trimmed[i + 1];
      if (!hasWord && (next === undefined || /[\s;\n]/.test(next))) {
        flushSeg(null, true);
        i += 1;
        continue;
      }
      hasWord = true;
      currentWord += ch;
      i += 1;
      continue;
    }
    if (ch === "}") {
      flags.hasUnsafeBraceExpansion = true;
      const next = trimmed[i + 1];
      if (!hasWord && (next === undefined || /[\s;\n|&)]/.test(next))) {
        flushSeg(null, true);
        i += 1;
        continue;
      }
      hasWord = true;
      currentWord += ch;
      i += 1;
      continue;
    }
    if (!hasWord && ch === "#") {
      // POSIX comment starts only at word start; preserve `\n` as a segment separator.
      while (i < trimmed.length && trimmed[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === ";" || ch === "\n") {
      flushSeg(ch);
      i += 1;
      continue;
    }
    if (ch === "|") {
      const isOr = trimmed[i + 1] === "|";
      flushSeg(isOr ? "||" : "|");
      i += isOr ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      if (trimmed[i + 1] === ">") {
        flags.hasRedirection = true;
        flushWord();
        const prevSubCount = subshells.length;
        i = skipRedirectionOperatorAndTarget(trimmed, i + 1, subshells, flags);
        for (let s = prevSubCount; s < subshells.length; s += 1) {
          currentSegSubshells.push(subshells[s]!);
        }
        continue;
      }
      const isAnd = trimmed[i + 1] === "&";
      if (!isAnd) {
        flags.hasBackgroundAmpersand = true;
      }
      flushSeg(isAnd ? "&&" : "&");
      i += isAnd ? 2 : 1;
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      i += 1;
      continue;
    }

    hasWord = true;
    currentWord += ch;
    i += 1;
  }

  if (inSingle || inDouble) {
    flags.hasUnclosedQuote = true;
  }
  flushSeg(
    null,
    segments.length > 0 &&
      currentSeg.length === 0 &&
      !hasWord &&
      !flags.hasEmptySegment &&
      (flags.hasSubshell || flags.hasUnsafeBraceExpansion),
  );

  return { raw, segments, subshells, flags };
}

function pushUnique(list: string[], value: string | null | undefined): void {
  if (value && !list.includes(value)) {
    list.push(value);
  }
}

function pushUniqueOverride(list: string[] | undefined, value: string): string[] {
  const next = list ? [...list] : [];
  if (!next.includes(value)) {
    next.push(value);
  }
  return next;
}

function resolveDir(currentDir: string | null, dirArg: string): string {
  if (path.isAbsolute(dirArg)) {
    return path.resolve(dirArg);
  }
  if (currentDir) {
    return path.resolve(currentDir, dirArg);
  }
  return dirArg;
}

interface UnwrapPrefixResult {
  nextIdx: number;
  skipSegment: boolean;
  usedCommandP: boolean;
  leadingEnvAssignments: string[];
  clearedEnv: boolean;
  unsetEnvKeys: string[];
  expandedSegments: ParsedShellSegment[] | null;
}

interface ShellEnvScope {
  exported: Map<string, string>;
  locals: Map<string, string>;
}

function createEmptyEnvScope(): ShellEnvScope {
  return { exported: new Map(), locals: new Map() };
}

function cloneEnvScope(scope: ShellEnvScope): ShellEnvScope {
  return {
    exported: new Map(scope.exported),
    locals: new Map(scope.locals),
  };
}

function sanitizeTrackedEnvValue(key: string, val: string): string {
  if (key !== "GITEA_CLI_REPO") {
    return val;
  }
  // Dynamic expansions cannot be statically resolved; keep a sentinel so L1 fails closed
  // with INVALID_REPO_SLUG instead of falling back to cwd.
  if (!val) {
    return "";
  }
  if (val.includes("$") || val.includes("`")) {
    return "__TC_DYNAMIC_REPO__";
  }
  return val;
}

function applyCommandPrefixToScope(
  baseScope: ShellEnvScope,
  unwrapped: UnwrapPrefixResult,
): ShellEnvScope {
  const child = unwrapped.clearedEnv ? createEmptyEnvScope() : cloneEnvScope(baseScope);
  if (!unwrapped.clearedEnv) {
    for (const key of unwrapped.unsetEnvKeys) {
      child.exported.delete(key);
      child.locals.delete(key);
    }
  }
  for (const a of unwrapped.leadingEnvAssignments) {
    const eqIdx = a.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = a.slice(0, eqIdx);
    const storedVal = sanitizeTrackedEnvValue(key, a.slice(eqIdx + 1));
    child.exported.set(key, storedVal);
    child.locals.set(key, storedVal);
  }
  return child;
}

function spliceEnvSplitString(
  seg: readonly string[],
  flagStartIdx: number,
  afterFlagIdx: number,
  payload: string,
  sourceSeg: ParsedShellSegment,
  extraPrefixTokens: readonly string[] = [],
): ParsedShellSegment[] | null {
  const parsedPayload = parseShellCommand(payload);
  if (parsedPayload.segments.length === 0) {
    return null;
  }
  // Keep leading env assignments, outer wrappers (e.g. `command -p`), and preserved bundle flags before `env -S`.
  const prefix = [...seg.slice(0, flagStartIdx), ...extraPrefixTokens];
  const trailing = seg.slice(afterFlagIdx);
  if (parsedPayload.segments.length === 1) {
    const only = parsedPayload.segments[0]!;
    return [
      {
        tokens: [...prefix, ...only.tokens, ...trailing],
        nextConnector: sourceSeg.nextConnector,
        subshells: only.subshells,
        hasSuspiciousQuoting: sourceSeg.hasSuspiciousQuoting || only.hasSuspiciousQuoting,
        hasUndecodableEscape: sourceSeg.hasUndecodableEscape || only.hasUndecodableEscape,
      },
    ];
  }
  const out: ParsedShellSegment[] = [];
  for (let s = 0; s < parsedPayload.segments.length; s += 1) {
    const ps = parsedPayload.segments[s]!;
    const isFirst = s === 0;
    const isLast = s === parsedPayload.segments.length - 1;
    out.push({
      tokens: [...(isFirst ? prefix : []), ...ps.tokens, ...(isLast ? trailing : [])],
      nextConnector: isLast ? sourceSeg.nextConnector : ps.nextConnector,
      subshells: ps.subshells,
      hasSuspiciousQuoting: sourceSeg.hasSuspiciousQuoting || ps.hasSuspiciousQuoting,
      hasUndecodableEscape: sourceSeg.hasUndecodableEscape || ps.hasUndecodableEscape,
    });
  }
  return out;
}

function unwrapCommandPrefix(sourceSeg: ParsedShellSegment): UnwrapPrefixResult {
  const seg = sourceSeg.tokens;
  let idx = 0;
  let usedCommandP = false;
  let clearedEnv = false;
  const unsetEnvKeys: string[] = [];
  const leadingEnvAssignments: string[] = [];

  const recordAssignment = (assignment: string) => {
    const eqIdx = assignment.indexOf("=");
    if (eqIdx > 0) {
      const key = assignment.slice(0, eqIdx);
      const unsetIdx = unsetEnvKeys.indexOf(key);
      if (unsetIdx >= 0) {
        unsetEnvKeys.splice(unsetIdx, 1);
      }
      for (let prevIdx = leadingEnvAssignments.length - 1; prevIdx >= 0; prevIdx -= 1) {
        if (leadingEnvAssignments[prevIdx]!.startsWith(`${key}=`)) {
          leadingEnvAssignments.splice(prevIdx, 1);
        }
      }
    }
    leadingEnvAssignments.push(assignment);
  };

  const recordUnsetKey = (key: string) => {
    if (!key) return;
    for (let prevIdx = leadingEnvAssignments.length - 1; prevIdx >= 0; prevIdx -= 1) {
      if (leadingEnvAssignments[prevIdx]!.startsWith(`${key}=`)) {
        leadingEnvAssignments.splice(prevIdx, 1);
      }
    }
    if (!unsetEnvKeys.includes(key)) {
      unsetEnvKeys.push(key);
    }
  };

  while (idx < seg.length) {
    const word = seg[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      recordAssignment(word);
      idx += 1;
      continue;
    }

    const base = path.posix.basename(word.replaceAll("\\", "/")).toLowerCase();

    if (base === "env") {
      idx += 1;
      while (idx < seg.length) {
        const tok = seg[idx]!;
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (tok === "-" || tok === "-i" || tok === "--ignore-environment") {
          clearedEnv = true;
          unsetEnvKeys.length = 0;
          leadingEnvAssignments.length = 0;
          idx += 1;
          continue;
        }
        if ((tok === "-u" || tok === "--unset") && idx + 1 < seg.length) {
          recordUnsetKey(seg[idx + 1]!);
          idx += 2;
          continue;
        }
        if (tok.startsWith("--unset=")) {
          recordUnsetKey(tok.slice("--unset=".length));
          idx += 1;
          continue;
        }
        if ((tok === "-S" || tok === "--split-string") && idx + 1 < seg.length) {
          const expanded = spliceEnvSplitString(seg, idx, idx + 2, seg[idx + 1]!, sourceSeg);
          if (expanded) {
            return {
              nextIdx: idx,
              skipSegment: false,
              usedCommandP,
              leadingEnvAssignments,
              clearedEnv,
              unsetEnvKeys,
              expandedSegments: expanded,
            };
          }
          idx += 2;
          continue;
        }
        if (tok.startsWith("--split-string=")) {
          const expanded = spliceEnvSplitString(
            seg,
            idx,
            idx + 1,
            tok.slice("--split-string=".length),
            sourceSeg,
          );
          if (expanded) {
            return {
              nextIdx: idx,
              skipSegment: false,
              usedCommandP,
              leadingEnvAssignments,
              clearedEnv,
              unsetEnvKeys,
              expandedSegments: expanded,
            };
          }
          idx += 1;
          continue;
        }
        if (ENV_FLAGS_WITH_VALUE.has(tok)) {
          idx += 2;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
          recordAssignment(tok);
          idx += 1;
          continue;
        }
        // Single-dash short flag bundle (e.g. `-iu`, `-iS`, `-iS"git push"`, `-uKEY`, `-C/tmp`).
        if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
          let bundleClearedEnv = false;
          let consumedNext = false;

          for (let k = 1; k < tok.length; k += 1) {
            const flag = tok[k]!;
            if (flag === "i") {
              clearedEnv = true;
              unsetEnvKeys.length = 0;
              leadingEnvAssignments.length = 0;
              bundleClearedEnv = true;
              continue;
            }
            if (flag === "u" || flag === "C" || flag === "P" || flag === "a") {
              const tail = tok.slice(k + 1);
              let val = tail;
              if (!val && idx + 1 < seg.length) {
                val = seg[idx + 1]!;
                consumedNext = true;
              }
              if (flag === "u" && val) {
                recordUnsetKey(val);
              }
              break;
            }
            if (flag === "S") {
              const tail = tok.slice(k + 1);
              let payload = tail;
              let afterFlagIdx = idx + 1;
              if (!payload && idx + 1 < seg.length) {
                payload = seg[idx + 1]!;
                afterFlagIdx = idx + 2;
              }
              if (payload) {
                const preservedEnvFlags = bundleClearedEnv ? ["-i"] : [];
                const expanded = spliceEnvSplitString(
                  seg,
                  idx,
                  afterFlagIdx,
                  payload,
                  sourceSeg,
                  preservedEnvFlags,
                );
                if (expanded) {
                  return {
                    nextIdx: idx,
                    skipSegment: false,
                    usedCommandP,
                    leadingEnvAssignments,
                    clearedEnv,
                    unsetEnvKeys,
                    expandedSegments: expanded,
                  };
                }
              }
              if (!tail && idx + 1 < seg.length) {
                consumedNext = true;
              }
              break;
            }
          }
          idx += consumedNext ? 2 : 1;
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

    if (base === "sudo") {
      idx += 1;
      while (idx < seg.length) {
        const tok = seg[idx]!;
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
        const tok = seg[idx]!;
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
      if (idx < seg.length) {
        idx += 1;
      }
      continue;
    }

    if (base === "nice") {
      idx += 1;
      while (idx < seg.length) {
        const tok = seg[idx]!;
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
        const tok = seg[idx]!;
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
      while (idx < seg.length && seg[idx]!.startsWith("-")) {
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
      while (idx < seg.length && seg[idx]!.startsWith("-")) {
        const tok = seg[idx]!;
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
        return {
          nextIdx: idx,
          skipSegment: true,
          usedCommandP,
          leadingEnvAssignments,
          clearedEnv,
          unsetEnvKeys,
          expandedSegments: null,
        };
      }
      continue;
    }

    break;
  }

  return {
    nextIdx: idx,
    skipSegment: false,
    usedCommandP,
    leadingEnvAssignments,
    clearedEnv,
    unsetEnvKeys,
    expandedSegments: null,
  };
}

interface LeafShellInvocation {
  rawSegment: readonly string[];
  rawCmd: string;
  bin: string;
  args: readonly string[];
  currentDir: string | null;
  leadingEnvAssignments: readonly string[];
  /** Effective lexically scoped `GITEA_CLI_REPO` value visible to this invocation. */
  effectiveGiteaCliRepo: string | null;
  usedCommandP: boolean;
  hasUndecodableEscape: boolean;
}

/** Shared recursive expander for subshells, `env -S`, `eval`, `sh/bash/zsh -c`, and `cd`. */
function collectExpandedInvocations(
  parsed: ParsedShellCommand,
  baseCwd: string | null | undefined,
  depth: number,
  maxDepth: number,
  out: LeafShellInvocation[],
  scope: ShellEnvScope = createEmptyEnvScope(),
): void {
  if (depth > maxDepth) {
    return;
  }

  let currentDir: string | null = baseCwd?.trim() ? baseCwd.trim() : null;
  const expandOneSegment = (parsedSeg: ParsedShellSegment, segDepth: number): void => {
    if (segDepth > maxDepth) {
      return;
    }
    // Expand subshells attached to this segment in lexical order with a cloned scope.
    for (const sub of parsedSeg.subshells) {
      collectExpandedInvocations(
        parseShellCommand(sub),
        currentDir,
        segDepth + 1,
        maxDepth,
        out,
        cloneEnvScope(scope),
      );
    }

    const unwrapped = unwrapCommandPrefix(parsedSeg);
    if (unwrapped.expandedSegments) {
      for (const expanded of unwrapped.expandedSegments) {
        expandOneSegment(expanded, segDepth + 1);
      }
      return;
    }
    if (unwrapped.skipSegment || unwrapped.nextIdx >= parsedSeg.tokens.length) {
      // Bare assignments mutate the current scope and preserve export attributes per POSIX.
      if (!unwrapped.skipSegment) {
        for (const a of unwrapped.leadingEnvAssignments) {
          const eqIdx = a.indexOf("=");
          if (eqIdx <= 0) continue;
          const key = a.slice(0, eqIdx);
          const storedVal = sanitizeTrackedEnvValue(key, a.slice(eqIdx + 1));
          scope.locals.set(key, storedVal);
          if (scope.exported.has(key)) {
            scope.exported.set(key, storedVal);
          }
        }
      }
      if (unwrapped.leadingEnvAssignments.length > 0) {
        out.push({
          rawSegment: parsedSeg.tokens,
          rawCmd: "",
          bin: "",
          args: [],
          currentDir,
          leadingEnvAssignments: unwrapped.leadingEnvAssignments,
          effectiveGiteaCliRepo: scope.exported.get("GITEA_CLI_REPO") || null,
          usedCommandP: unwrapped.usedCommandP,
          hasUndecodableEscape: parsedSeg.hasUndecodableEscape,
        });
      }
      return;
    }

    const idx = unwrapped.nextIdx;
    const rawCmd = parsedSeg.tokens[idx]!;
    const bin = path.posix.basename(rawCmd.replaceAll("\\", "/")).toLowerCase();
    const args = parsedSeg.tokens.slice(idx + 1);

    if (bin === "export") {
      let unexportMode = false;
      let endOfFlags = false;
      for (const a of args) {
        if (!endOfFlags && a === "--") {
          endOfFlags = true;
          continue;
        }
        if (!endOfFlags && a.startsWith("-") && a.length > 1) {
          if (/^-[a-zA-Z]*n[a-zA-Z]*$/.test(a)) {
            unexportMode = true;
          }
          continue;
        }
        const eqIdx = a.indexOf("=");
        if (eqIdx > 0) {
          const key = a.slice(0, eqIdx);
          const storedVal = sanitizeTrackedEnvValue(key, a.slice(eqIdx + 1));
          if (unexportMode) {
            scope.exported.delete(key);
            scope.locals.set(key, storedVal);
          } else {
            scope.exported.set(key, storedVal);
            scope.locals.set(key, storedVal);
          }
        } else if (unexportMode) {
          scope.exported.delete(a);
        } else {
          // Preserve export attribute even when valueless (e.g. `export GITEA_CLI_REPO`).
          scope.exported.set(a, scope.locals.get(a) ?? "");
        }
      }
      out.push({
        rawSegment: parsedSeg.tokens,
        rawCmd,
        bin,
        args,
        currentDir,
        leadingEnvAssignments: unwrapped.leadingEnvAssignments,
        effectiveGiteaCliRepo: scope.exported.get("GITEA_CLI_REPO") || null,
        usedCommandP: unwrapped.usedCommandP,
        hasUndecodableEscape: parsedSeg.hasUndecodableEscape,
      });
      return;
    }

    if (bin === "unset") {
      for (const a of args) {
        if (a === "--" || a.startsWith("-")) continue;
        scope.exported.delete(a);
        scope.locals.delete(a);
      }
      out.push({
        rawSegment: parsedSeg.tokens,
        rawCmd,
        bin,
        args,
        currentDir,
        leadingEnvAssignments: unwrapped.leadingEnvAssignments,
        effectiveGiteaCliRepo: scope.exported.get("GITEA_CLI_REPO") || null,
        usedCommandP: unwrapped.usedCommandP,
        hasUndecodableEscape: parsedSeg.hasUndecodableEscape,
      });
      return;
    }

    const cmdScope = applyCommandPrefixToScope(scope, unwrapped);

    if (bin === "cd") {
      const target = args.find((a) => !a.startsWith("-")) ?? null;
      if (target && target !== "-") {
        currentDir = resolveDir(currentDir, target);
      }
      if (unwrapped.leadingEnvAssignments.length > 0) {
        out.push({
          rawSegment: parsedSeg.tokens,
          rawCmd,
          bin,
          args,
          currentDir,
          leadingEnvAssignments: unwrapped.leadingEnvAssignments,
          effectiveGiteaCliRepo: cmdScope.exported.get("GITEA_CLI_REPO") || null,
          usedCommandP: unwrapped.usedCommandP,
          hasUndecodableEscape: parsedSeg.hasUndecodableEscape,
        });
      }
      return;
    }

    if (bin === "eval") {
      const innerEval = args.filter((a) => a !== "--").join(" ");
      if (innerEval) {
        const hasPrefix =
          unwrapped.clearedEnv ||
          unwrapped.unsetEnvKeys.length > 0 ||
          unwrapped.leadingEnvAssignments.length > 0;
        if (!hasPrefix) {
          collectExpandedInvocations(
            parseShellCommand(innerEval),
            currentDir,
            segDepth + 1,
            maxDepth,
            out,
            scope,
          );
        } else {
          const beforeExported = new Map(cmdScope.exported);
          const beforeLocals = new Map(cmdScope.locals);
          collectExpandedInvocations(
            parseShellCommand(innerEval),
            currentDir,
            segDepth + 1,
            maxDepth,
            out,
            cmdScope,
          );
          // Write back only mutations made inside `eval`, never leaking ephemeral prefix vars.
          const allExportedKeys = new Set([...beforeExported.keys(), ...cmdScope.exported.keys()]);
          for (const key of allExportedKeys) {
            const beforeVal = beforeExported.get(key);
            const afterVal = cmdScope.exported.get(key);
            if (beforeVal !== afterVal) {
              if (afterVal === undefined) scope.exported.delete(key);
              else scope.exported.set(key, afterVal);
            }
          }
          const allLocalKeys = new Set([...beforeLocals.keys(), ...cmdScope.locals.keys()]);
          for (const key of allLocalKeys) {
            const beforeVal = beforeLocals.get(key);
            const afterVal = cmdScope.locals.get(key);
            if (beforeVal !== afterVal) {
              if (afterVal === undefined) scope.locals.delete(key);
              else scope.locals.set(key, afterVal);
            }
          }
        }
      }
      if (unwrapped.leadingEnvAssignments.length > 0) {
        out.push({
          rawSegment: parsedSeg.tokens,
          rawCmd,
          bin,
          args: [],
          currentDir,
          leadingEnvAssignments: unwrapped.leadingEnvAssignments,
          effectiveGiteaCliRepo: cmdScope.exported.get("GITEA_CLI_REPO") || null,
          usedCommandP: unwrapped.usedCommandP,
          hasUndecodableEscape: parsedSeg.hasUndecodableEscape,
        });
      }
      return;
    }

    if (SHELL_WRAPPERS.has(bin)) {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i]!;
        if (a === "--") break;
        if ((a === "-o" || a === "+o" || a === "-O" || a === "+O") && i + 1 < args.length) {
          i += 1;
          continue;
        }
        if ((a === "--command" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) && i + 1 < args.length) {
          // Child shell processes inherit only exported vars, never unexported parent locals.
          const wrapperScope: ShellEnvScope = {
            exported: new Map(cmdScope.exported),
            locals: new Map(cmdScope.exported),
          };
          collectExpandedInvocations(
            parseShellCommand(args[i + 1]!),
            currentDir,
            segDepth + 1,
            maxDepth,
            out,
            wrapperScope,
          );
          break;
        }
      }
      if (unwrapped.leadingEnvAssignments.length > 0) {
        out.push({
          rawSegment: parsedSeg.tokens,
          rawCmd,
          bin,
          args: [],
          currentDir,
          leadingEnvAssignments: unwrapped.leadingEnvAssignments,
          effectiveGiteaCliRepo: cmdScope.exported.get("GITEA_CLI_REPO") || null,
          usedCommandP: unwrapped.usedCommandP,
          hasUndecodableEscape: parsedSeg.hasUndecodableEscape,
        });
      }
      return;
    }

    out.push({
      rawSegment: parsedSeg.tokens,
      rawCmd,
      bin,
      args,
      currentDir,
      leadingEnvAssignments: unwrapped.leadingEnvAssignments,
      effectiveGiteaCliRepo: cmdScope.exported.get("GITEA_CLI_REPO") || null,
      usedCommandP: unwrapped.usedCommandP,
      hasUndecodableEscape: parsedSeg.hasUndecodableEscape,
    });
  };

  for (const parsedSeg of parsed.segments) {
    expandOneSegment(parsedSeg, depth);
  }
}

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
    const a = subArgs[i]!;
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
  const firstLower = positional[0]!.toLowerCase();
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
  const key = remaining[0]!.trim().toLowerCase();
  if (isSensitiveGitIdentityConfigKey(key)) {
    inlineOverrides.mutatedConfigKeys = pushUniqueOverride(inlineOverrides.mutatedConfigKeys, key);
  }
}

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
    pushUnique(explicitHosts, normalizeHostnameToken(val));
  }
}

function parseGitAuthorFlagValue(raw: string, inlineOverrides: InlineGitAuthorOverrides): void {
  const trimmed = raw.trim();
  const angleMatch = /^(.*?)<([^>]+)>$/.exec(trimmed);
  if (angleMatch) {
    const namePart = angleMatch[1]!.trim();
    const emailPart = angleMatch[2]!.trim();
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

function isMutatingGtApiCommand(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") break;
    if ((a === "-X" || a === "--method") && i + 1 < args.length) {
      const method = args[i + 1]!.trim().toUpperCase();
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

interface ParsedGitInvocation {
  subcmd: string | null;
  subArgs: readonly string[];
  gitDirForCmd: string | null;
  inlineOverrides: InlineGitAuthorOverrides;
}

/** Shared `git` global flag parser for both View 1 and View 3. */
function parseGitInvocation(
  args: readonly string[],
  currentDir: string | null,
): ParsedGitInvocation {
  const inlineOverrides: InlineGitAuthorOverrides = {};
  let subcmd: string | null = null;
  let subcmdIdx = -1;
  let gitDirForCmd: string | null = currentDir;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "-C" && i + 1 < args.length) {
      gitDirForCmd = resolveDir(gitDirForCmd, args[i + 1]!);
      i += 1;
      continue;
    }
    if (a.startsWith("-C") && a.length > 2) {
      gitDirForCmd = resolveDir(gitDirForCmd, a.slice(2));
      continue;
    }
    if (a === "-c" && i + 1 < args.length) {
      parseGitConfigOverrideArg(args[i + 1]!, inlineOverrides);
      i += 1;
      continue;
    }
    if (a.startsWith("-c") && a.length > 2) {
      parseGitConfigOverrideArg(a.slice(2), inlineOverrides);
      continue;
    }
    if (a === "--config-env" && i + 1 < args.length) {
      inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        inlineOverrides.forbiddenConfigOverrides,
        `--config-env=${args[i + 1]}`,
      );
      i += 1;
      continue;
    }
    if (a.startsWith("--config-env=")) {
      inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        inlineOverrides.forbiddenConfigOverrides,
        a,
      );
      continue;
    }
    if (a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
      const overrideVal = i + 1 < args.length ? `${a}=${args[i + 1]}` : a;
      inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        inlineOverrides.forbiddenConfigOverrides,
        overrideVal,
      );
      if (i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    if (a === "--exec-path") {
      const nextTok = i + 1 < args.length ? args[i + 1]! : null;
      const isNextSubcmdOrFlag =
        nextTok !== null &&
        (nextTok === "commit" ||
          nextTok === "push" ||
          nextTok === "config" ||
          nextTok.startsWith("-"));
      const overrideVal = nextTok && !isNextSubcmdOrFlag ? `${a}=${nextTok}` : a;
      inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        inlineOverrides.forbiddenConfigOverrides,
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
      inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        inlineOverrides.forbiddenConfigOverrides,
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

  return {
    subcmd,
    subArgs: subcmdIdx >= 0 ? args.slice(subcmdIdx + 1) : [],
    gitDirForCmd,
    inlineOverrides,
  };
}

/** Shared parser for `git push` / `fetch` / `pull` / `clone` / `ls-remote` remote targets. */
function parseGitRemoteSubcommandArgs(subArgs: readonly string[]): {
  flagRepoValues: string[];
  positionalRemoteValues: string[];
} {
  const flagRepoValues: string[] = [];
  const positionalRemoteValues: string[] = [];
  let endOfFlags = false;

  for (let j = 0; j < subArgs.length; j += 1) {
    const sa = subArgs[j]!;
    if (!endOfFlags && sa === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && sa.startsWith("-")) {
      if (sa === "--repo" && j + 1 < subArgs.length) {
        flagRepoValues.push(subArgs[j + 1]!);
        j += 1;
        continue;
      }
      if (sa.startsWith("--repo=")) {
        flagRepoValues.push(sa.slice("--repo=".length));
        continue;
      }
      if (GIT_REMOTE_VALUE_FLAGS.has(sa)) {
        j += 1;
      }
      continue;
    }
    positionalRemoteValues.push(sa);
  }

  return { flagRepoValues, positionalRemoteValues };
}

interface ParsedForgeInvocation {
  positional: string[];
  repoFlagValues: string[];
  explicitHostValues: string[];
  hasForbiddenConfigFlag: boolean;
  isWrite: boolean;
}

function isForgeRepoShortFlag(bin: "gt" | "tea" | "gh", flagChar: string): boolean {
  if (bin === "tea") {
    // On `tea`, `-R` is `--remote` (NOT `--repo`); only `-r` is `--repo`.
    return flagChar === "-r";
  }
  return flagChar === "-R";
}

/** Shared parser for `gt`, `tea`, and `gh` arguments across View 1 and View 3. */
function parseForgeInvocation(
  bin: "gt" | "tea" | "gh",
  args: readonly string[],
): ParsedForgeInvocation {
  let valueFlags: ReadonlySet<string>;
  if (bin === "gt") {
    valueFlags = GT_FLAGS_WITH_VALUE;
  } else if (bin === "tea") {
    valueFlags = TEA_FLAGS_WITH_VALUE;
  } else {
    valueFlags = GH_FLAGS_WITH_VALUE;
  }
  const positional: string[] = [];
  const repoFlagValues: string[] = [];
  const explicitHostValues: string[] = [];
  let endOfFlags = false;
  let hasForbiddenConfigFlag = false;

  const recordRepoValue = (rawVal: string) => {
    repoFlagValues.push(rawVal);
    explicitHostValues.push(rawVal);
  };

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (!endOfFlags && a === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags) {
      if ((bin === "gt" || bin === "tea") && a === "--config") {
        hasForbiddenConfigFlag = true;
        if (i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      if ((bin === "gt" || bin === "tea") && a.startsWith("--config=")) {
        hasForbiddenConfigFlag = true;
        continue;
      }
      if ((a === "--host" || a === "--hostname") && i + 1 < args.length) {
        explicitHostValues.push(args[i + 1]!);
        i += 1;
        continue;
      }
      if (a.startsWith("--host=")) {
        explicitHostValues.push(a.slice("--host=".length));
        continue;
      }
      if (a.startsWith("--hostname=")) {
        explicitHostValues.push(a.slice("--hostname=".length));
        continue;
      }
      if (a === "--repo" && i + 1 < args.length) {
        recordRepoValue(args[i + 1]!);
        i += 1;
        continue;
      }
      if (a.startsWith("--repo=")) {
        recordRepoValue(a.slice("--repo=".length));
        continue;
      }
      if (a === "-R" && i + 1 < args.length) {
        if (isForgeRepoShortFlag(bin, "-R")) {
          recordRepoValue(args[i + 1]!);
        }
        i += 1;
        continue;
      }
      if (bin === "tea" && a === "-r" && i + 1 < args.length) {
        recordRepoValue(args[i + 1]!);
        i += 1;
        continue;
      }
      if (FORGE_SUBCMD_TEXT_VALUE_FLAGS.has(a)) {
        if (i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      if (valueFlags.has(a)) {
        if (i + 1 < args.length) {
          i += 1;
        }
        continue;
      }
      // Combined single-dash short flags with optional inline value (e.g. `-yRacme/secret`, `-yR=acme/secret`, `-yr=acme/secret`).
      if (a.startsWith("-") && !a.startsWith("--") && a.length > 2) {
        for (let k = 1; k < a.length; k += 1) {
          const ch = a[k]!;
          if (!/[a-zA-Z]/.test(ch)) {
            break;
          }
          const flagChar = `-${ch}`;
          if (valueFlags.has(flagChar)) {
            const tail = a.slice(k + 1).replace(/^=/, "");
            if (isForgeRepoShortFlag(bin, flagChar)) {
              const repoVal = tail || (i + 1 < args.length ? args[i + 1]! : "");
              if (!tail && i + 1 < args.length) {
                i += 1;
              }
              if (repoVal) {
                recordRepoValue(repoVal);
              }
            } else if (!tail && i + 1 < args.length) {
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

  const sub0 = positional[0] ?? "";
  const sub1 = positional[1] ?? "";
  let isWrite = false;
  if (bin === "gt") {
    isWrite =
      Boolean(GT_WRITE_SUBCOMMANDS[sub0]?.has(sub1)) ||
      (sub0 === "api" && isMutatingGtApiCommand(args));
  } else if (bin === "tea") {
    isWrite = sub0 === "comment" || Boolean(TEA_WRITE_SUBCOMMANDS[sub0]?.has(sub1));
  } else {
    isWrite = positional.length >= 2 && sub0 === "pr" && sub1 === "create";
  }

  return {
    positional,
    repoFlagValues,
    explicitHostValues,
    hasForbiddenConfigFlag,
    isWrite,
  };
}

function mergeInlineOverrides(
  target: InlineGitAuthorOverrides,
  source: InlineGitAuthorOverrides,
): void {
  const {
    forbiddenConfigEnvVars,
    forbiddenConfigOverrides,
    mutatedConfigKeys,
    directGiteaCliPaths,
    configUserNames,
    configUserEmails,
    ...scalarOverrides
  } = source;
  Object.assign(target, scalarOverrides);
  if (configUserNames) {
    target.configUserNames = [...(target.configUserNames ?? []), ...configUserNames];
  }
  if (configUserEmails) {
    target.configUserEmails = [...(target.configUserEmails ?? []), ...configUserEmails];
  }
  if (forbiddenConfigEnvVars) {
    for (const v of forbiddenConfigEnvVars) {
      target.forbiddenConfigEnvVars = pushUniqueOverride(target.forbiddenConfigEnvVars, v);
    }
  }
  if (forbiddenConfigOverrides) {
    for (const v of forbiddenConfigOverrides) {
      target.forbiddenConfigOverrides = pushUniqueOverride(target.forbiddenConfigOverrides, v);
    }
  }
  if (mutatedConfigKeys) {
    for (const v of mutatedConfigKeys) {
      target.mutatedConfigKeys = pushUniqueOverride(target.mutatedConfigKeys, v);
    }
  }
  if (directGiteaCliPaths) {
    for (const v of directGiteaCliPaths) {
      target.directGiteaCliPaths = pushUniqueOverride(target.directGiteaCliPaths, v);
    }
  }
}

function markCandidateWriteFlagForBin(result: ProtectedGitWriteInspection, bin: string): void {
  result.isProtected = true;
  if (bin === "git") result.hasGitPush = true;
  else if (bin === "gt") result.hasGtWrite = true;
  else if (bin === "tea") result.hasTeaWrite = true;
  else if (bin === "gh") result.hasGhWrite = true;
}

function inspectParsedProtectedGitWrite(
  parsed: ParsedShellCommand,
  baseCwd: string | null | undefined,
  depth: number,
  maxDepth: number,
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
  if (depth > maxDepth) {
    return result;
  }

  const invocations: LeafShellInvocation[] = [];
  collectExpandedInvocations(parsed, baseCwd, depth, maxDepth, invocations);

  for (const inv of invocations) {
    for (const tok of inv.rawSegment) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        recordEnvAssignment(tok, result.inlineOverrides, result.explicitHosts);
      }
    }

    if (inv.bin === "export") {
      for (const a of inv.args) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
          recordEnvAssignment(a, result.inlineOverrides, result.explicitHosts);
        }
      }
      continue;
    }

    // Fail-closed: ANSI-C hex/unicode/octal/control escapes in any git/gt/tea/gh segment.
    if (
      inv.hasUndecodableEscape &&
      (inv.bin === "git" || inv.bin === "gt" || inv.bin === "tea" || inv.bin === "gh")
    ) {
      markCandidateWriteFlagForBin(result, inv.bin);
      result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        result.inlineOverrides.forbiddenConfigOverrides,
        "ansi-c/locale escape",
      );
      pushUnique(result.targetDirs, inv.currentDir);
    }

    if (inv.bin === "git") {
      const gitParsed = parseGitInvocation(inv.args, inv.currentDir);
      mergeInlineOverrides(result.inlineOverrides, gitParsed.inlineOverrides);

      if (gitParsed.subcmd === "config") {
        inspectGitConfigMutation(gitParsed.subArgs, result.inlineOverrides);
      } else if (gitParsed.subcmd === "commit" || gitParsed.subcmd === "push") {
        result.isProtected = true;
        if (gitParsed.subcmd === "commit") result.hasGitCommit = true;
        if (gitParsed.subcmd === "push") result.hasGitPush = true;
        pushUnique(result.targetDirs, gitParsed.gitDirForCmd);

        if (gitParsed.subcmd === "commit") {
          for (let j = 0; j < gitParsed.subArgs.length; j += 1) {
            const sa = gitParsed.subArgs[j]!;
            if (sa === "--author" && j + 1 < gitParsed.subArgs.length) {
              parseGitAuthorFlagValue(gitParsed.subArgs[j + 1]!, result.inlineOverrides);
              j += 1;
            } else if (sa.startsWith("--author=")) {
              parseGitAuthorFlagValue(sa.slice("--author=".length), result.inlineOverrides);
            }
          }
        } else {
          const remoteArgs = parseGitRemoteSubcommandArgs(gitParsed.subArgs);
          for (const candidate of [
            ...remoteArgs.flagRepoValues,
            ...remoteArgs.positionalRemoteValues,
          ]) {
            if (
              candidate.includes("://") ||
              /^[^@\s/:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\.?(?::\d+)?:/.test(candidate)
            ) {
              pushUnique(result.explicitHosts, normalizeHostnameToken(candidate));
            }
          }
        }
      }
      continue;
    }

    if (inv.bin === "gt" || inv.bin === "tea" || inv.bin === "gh") {
      const forge = parseForgeInvocation(inv.bin, inv.args);
      for (const h of forge.explicitHostValues) {
        pushUnique(result.explicitHosts, normalizeHostnameToken(h));
      }
      if (!forge.isWrite) {
        continue;
      }

      result.isProtected = true;
      pushUnique(result.targetDirs, inv.currentDir);
      if (inv.bin === "gt") {
        result.hasGtWrite = true;
      } else if (inv.bin === "tea") {
        result.hasTeaWrite = true;
      } else {
        result.hasGhWrite = true;
      }

      if (inv.bin === "gt" || inv.bin === "tea") {
        if (forge.hasForbiddenConfigFlag) {
          result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
            result.inlineOverrides.forbiddenConfigOverrides,
            `${inv.bin} --config`,
          );
        }
        if (inv.rawCmd.includes("/") || inv.rawCmd.includes("\\")) {
          result.inlineOverrides.directGiteaCliPaths = pushUniqueOverride(
            result.inlineOverrides.directGiteaCliPaths,
            inv.rawCmd,
          );
        }
        if (inv.usedCommandP) {
          result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
            result.inlineOverrides.forbiddenConfigOverrides,
            `command -p ${inv.bin}`,
          );
        }
      }
    }
  }

  // Defense-in-depth: if an unclosed quote occurred in a command referencing sensitive bins, fail closed.
  if (parsed.flags.hasUnclosedQuote) {
    SENSITIVE_BIN_IN_RAW_RE.lastIndex = 0;
    let match: RegExpExecArray | null = null;
    let matchedAny = false;
    while ((match = SENSITIVE_BIN_IN_RAW_RE.exec(parsed.raw)) !== null) {
      matchedAny = true;
      markCandidateWriteFlagForBin(result, match[1]!.toLowerCase());
    }
    if (matchedAny) {
      result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        result.inlineOverrides.forbiddenConfigOverrides,
        "unclosed quote",
      );
      pushUnique(result.targetDirs, baseCwd?.trim() ? baseCwd.trim() : null);
    }
  }

  return result;
}

/** View 1: Protected Git/Forge write command inspection (AttributionGuard contract). */
export function inspectProtectedGitWriteCommand(
  rawCommand: string,
  baseCwd?: string | null,
  depth = 0,
): ProtectedGitWriteInspection {
  if (!rawCommand || depth > 5 || !rawCommand.trim()) {
    return {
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
  }
  return inspectParsedProtectedGitWrite(parseShellCommand(rawCommand), baseCwd, depth, 5);
}

export function isProtectedGitWriteCommand(rawCommand: string, depth = 0): boolean {
  return inspectProtectedGitWriteCommand(rawCommand, undefined, depth).isProtected;
}

function isAllowedGitSegment(args: readonly string[]): ReadonlyShellVerdict {
  let i = 0;
  let subcommand: string | null = null;
  while (i < args.length) {
    const tok = args[i]!;
    if (SAFE_GIT_GLOBAL_BOOL_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (SAFE_GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      if (i + 1 >= args.length) return { allowed: false, reason: "unallowed_git_flag" };
      i += 2;
      continue;
    }
    if (
      tok.startsWith("--git-dir=") ||
      tok.startsWith("--work-tree=") ||
      (tok.startsWith("-C") && tok.length > 2)
    ) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      return { allowed: false, reason: "unallowed_git_flag" };
    }
    subcommand = tok;
    i += 1;
    break;
  }
  if (!subcommand || !SAFE_GIT_SUBCOMMANDS.has(subcommand)) {
    return { allowed: false, reason: "unallowed_segment" };
  }
  const rest = args.slice(i);

  if (subcommand === "diff" || subcommand === "log" || subcommand === "show") {
    for (const arg of rest) {
      if (
        arg === "--output" ||
        arg.startsWith("--output=") ||
        arg === "--rotate-to" ||
        arg.startsWith("--rotate-to=") ||
        arg === "--ext-diff" ||
        arg === "--textconv" ||
        arg === "--open-files-in-pager" ||
        arg.startsWith("--open-files-in-pager=") ||
        arg === "--exec-path" ||
        arg.startsWith("--exec-path=")
      ) {
        return { allowed: false, reason: "unallowed_git_flag" };
      }
    }
    return { allowed: true };
  }

  if (subcommand === "branch") {
    let hasListFilter = false;
    let endOfFlags = false;
    let hasPositional = false;
    for (const arg of rest) {
      if (!endOfFlags && arg === "--") {
        endOfFlags = true;
        continue;
      }
      if (!endOfFlags && arg.startsWith("-")) {
        if (
          MUTATING_GIT_BRANCH_FLAGS.has(arg) ||
          arg.startsWith("--set-upstream-to=") ||
          (/^-[a-zA-Z]+$/.test(arg) && /[dDmMcCfu]/.test(arg.slice(1)))
        ) {
          return { allowed: false, reason: "unallowed_git_flag" };
        }
        if (
          READONLY_GIT_BRANCH_FILTER_FLAGS.has(arg) ||
          arg.startsWith("--contains=") ||
          arg.startsWith("--no-contains=") ||
          arg.startsWith("--merged=") ||
          arg.startsWith("--no-merged=") ||
          arg.startsWith("--points-at=")
        ) {
          hasListFilter = true;
        }
        continue;
      }
      hasPositional = true;
    }
    if (hasPositional && !hasListFilter) {
      return { allowed: false, reason: "unallowed_git_flag" };
    }
    return { allowed: true };
  }

  return { allowed: true };
}

function isAllowedReadonlySegment(segment: readonly string[]): ReadonlyShellVerdict {
  if (segment.length === 0) return { allowed: false, reason: "empty" };
  const cmd = segment[0]!;
  if (cmd.includes("/") || cmd.includes("\\")) {
    return { allowed: false, reason: "unallowed_segment" };
  }
  const bin = path.posix.basename(cmd).toLowerCase();
  const args = segment.slice(1);

  if (SAFE_SIMPLE_BINS.has(bin)) {
    return { allowed: true };
  }
  if (bin === "file") {
    for (const arg of args) {
      if (
        arg === "-C" ||
        arg === "--compile" ||
        (/^-[a-zA-Z]+$/.test(arg) && arg.slice(1).includes("C"))
      ) {
        return { allowed: false, reason: "unallowed_segment" };
      }
    }
    return { allowed: true };
  }
  if (bin === "rg") {
    for (const arg of args) {
      if (
        arg === "--pre" ||
        arg.startsWith("--pre=") ||
        arg === "--pre-glob" ||
        arg.startsWith("--pre-glob=")
      ) {
        return { allowed: false, reason: "unallowed_segment" };
      }
    }
    return { allowed: true };
  }
  if (bin === "git") {
    return isAllowedGitSegment(args);
  }
  if (bin === "npm") {
    if (args[0] !== "run" || !args[1] || !SAFE_NPM_RUN_SCRIPTS.has(args[1])) {
      return { allowed: false, reason: "unallowed_segment" };
    }
    for (const arg of args.slice(2)) {
      if (
        arg === "--fix" ||
        arg === "--write" ||
        arg === "--output" ||
        arg.startsWith("--output=")
      ) {
        return { allowed: false, reason: "unallowed_segment" };
      }
    }
    return { allowed: true };
  }
  if (bin === "npx") {
    if (args[0] === "vitest" && args[1] === "run") {
      for (const arg of args.slice(2)) {
        if (
          arg === "-u" ||
          arg === "--update" ||
          arg.startsWith("--update=") ||
          arg === "--update-snapshots" ||
          arg === "--updateSnapshots" ||
          arg === "--write" ||
          arg === "--outputFile" ||
          arg.startsWith("--outputFile=") ||
          arg === "--coverage" ||
          arg.startsWith("--coverage=") ||
          arg === "--cache" ||
          arg.startsWith("--cache=")
        ) {
          return { allowed: false, reason: "unallowed_segment" };
        }
      }
      return { allowed: true };
    }
    if (args[0] === "tsc") {
      let hasNoEmit = false;
      for (const arg of args.slice(1)) {
        if (arg === "--noEmit") {
          hasNoEmit = true;
          continue;
        }
        if (
          arg === "--outDir" ||
          arg.startsWith("--outDir=") ||
          arg === "--outFile" ||
          arg.startsWith("--outFile=") ||
          arg === "-b" ||
          arg === "--build" ||
          arg === "-d" ||
          arg === "--declaration" ||
          arg === "--emitDeclarationOnly" ||
          arg === "--incremental" ||
          arg.startsWith("--incremental=") ||
          arg === "-i" ||
          arg === "--generateTrace" ||
          arg.startsWith("--generateTrace=") ||
          arg === "--tsBuildInfoFile" ||
          arg.startsWith("--tsBuildInfoFile=")
        ) {
          return { allowed: false, reason: "unallowed_segment" };
        }
      }
      return hasNoEmit ? { allowed: true } : { allowed: false, reason: "unallowed_segment" };
    }
    return { allowed: false, reason: "unallowed_segment" };
  }
  if (bin === "openspec") {
    return args[0] && SAFE_OPENSPEC_SUBCOMMANDS.has(args[0])
      ? { allowed: true }
      : { allowed: false, reason: "unallowed_segment" };
  }
  return { allowed: false, reason: "unallowed_segment" };
}

function isAllowedCdPrefixSegment(segment: ParsedShellSegment): boolean {
  const { tokens, nextConnector } = segment;
  if (tokens.length !== 2 || tokens[0] !== "cd") {
    return false;
  }
  if (nextConnector !== "&&") {
    return false;
  }
  const target = tokens[1]!;
  if (
    target.length === 0 ||
    target.startsWith("-") ||
    target.includes("\0") ||
    target.includes("\n") ||
    target.includes("\r")
  ) {
    return false;
  }
  return true;
}

function evaluateParsedReadonlyShell(parsed: ParsedShellCommand): ReadonlyShellVerdict {
  if (!parsed.raw.trim()) {
    return { allowed: false, reason: "empty" };
  }
  const f = parsed.flags;
  if (
    f.hasUnclosedQuote ||
    f.hasRedirection ||
    f.hasBackgroundAmpersand ||
    f.hasSubshell ||
    f.hasParameterExpansion ||
    f.hasAnsiCOrLocaleQuote ||
    f.hasUnsafeBraceExpansion ||
    f.hasTrailingBackslash ||
    f.hasEmptySegment
  ) {
    return { allowed: false, reason: "unsafe_syntax" };
  }
  if (parsed.segments.length === 0) {
    return { allowed: false, reason: "empty" };
  }
  for (let idx = 0; idx < parsed.segments.length; idx += 1) {
    const seg = parsed.segments[idx]!;
    if (seg.tokens[0] === "cd") {
      if (idx >= parsed.segments.length - 1 || !isAllowedCdPrefixSegment(seg)) {
        return { allowed: false, reason: "unallowed_cd_prefix" };
      }
      continue;
    }
    const verdict = isAllowedReadonlySegment(seg.tokens);
    if (!verdict.allowed) {
      return verdict;
    }
  }
  return { allowed: true };
}

/** View 2: Strict read-only shell allowlist evaluation (dispatch-guards contract). */
export function evaluateReadonlyShellCommand(rawCommand: string): ReadonlyShellVerdict {
  if (typeof rawCommand !== "string" || !rawCommand.trim()) {
    return { allowed: false, reason: "empty" };
  }
  return evaluateParsedReadonlyShell(parseShellCommand(rawCommand));
}

export function isStrictlyReadonlyShellCommand(rawCommand: string): boolean {
  return evaluateReadonlyShellCommand(rawCommand).allowed;
}

function extractRepoCandidate(
  rawCandidate: string,
  normalizedHost: string,
  normalizeRepoSlug: (raw: string) => string | null,
): string | null {
  if (!rawCandidate) {
    return null;
  }
  const fromUrl = parseRemoteRepoSlug(rawCandidate, normalizedHost, normalizeRepoSlug);
  if (fromUrl) {
    return fromUrl;
  }
  return normalizeRepoSlug(rawCandidate);
}

function extractTargetsFromParsed(
  parsed: ParsedShellCommand,
  targetHost: string,
  normalizeRepoSlug: (raw: string) => string | null,
  baseCwd: string | null | undefined,
  depth: number,
  maxDepth: number,
): ExtractedGitTargets {
  const writeRepoSlugs: string[] = [];
  const readRepoSlugs: string[] = [];
  let hasImplicitWriteTarget = false;
  let hasUnresolvedDynamicRepoTarget = false;
  const explicitHosts: string[] = [];
  const targetDirs: string[] = [];

  const normalizedHost = normalizeGiteaHostToken(targetHost);
  if (!normalizedHost || depth > maxDepth) {
    return {
      repoSlugs: [],
      writeRepoSlugs: [],
      hasImplicitWriteTarget: false,
      hasUnresolvedDynamicRepoTarget: false,
      explicitHosts,
      targetDirs,
    };
  }

  const invocations: LeafShellInvocation[] = [];
  collectExpandedInvocations(parsed, baseCwd, depth, maxDepth, invocations);

  for (const inv of invocations) {
    if (inv.bin === "export" || inv.bin === "unset") {
      continue;
    }

    const effectiveEnvRepoSlug = inv.effectiveGiteaCliRepo
      ? extractRepoCandidate(inv.effectiveGiteaCliRepo, normalizedHost, normalizeRepoSlug)
      : null;

    if (inv.bin === "git") {
      const gitParsed = parseGitInvocation(inv.args, inv.currentDir);
      if (gitParsed.subcmd && GIT_REMOTE_URL_SUBCOMMANDS.has(gitParsed.subcmd)) {
        pushUnique(targetDirs, gitParsed.gitDirForCmd);
        const remoteArgs = parseGitRemoteSubcommandArgs(gitParsed.subArgs);
        let flagSlug: string | null = null;
        let hasUnresolvedFlagRepo = false;
        let positionalSlug: string | null = null;

        for (const candidate of remoteArgs.flagRepoValues) {
          const slug = parseRemoteRepoSlug(candidate, normalizedHost, normalizeRepoSlug);
          if (slug) {
            flagSlug = slug;
            hasUnresolvedFlagRepo = false;
          } else {
            // Later dynamic or unresolvable `--repo` overrides earlier static values (fail closed).
            flagSlug = null;
            hasUnresolvedFlagRepo = true;
          }
          pushUnique(explicitHosts, normalizeHostnameToken(candidate));
        }
        for (const candidate of remoteArgs.positionalRemoteValues) {
          const slug = parseRemoteRepoSlug(candidate, normalizedHost, normalizeRepoSlug);
          if (slug && !positionalSlug) {
            positionalSlug = slug;
          }
          pushUnique(explicitHosts, normalizeHostnameToken(candidate));
        }

        const firstPos = remoteArgs.positionalRemoteValues[0];
        const hasNamedPositionalRemote = Boolean(firstPos && !firstPos.includes(":"));
        // In git-push(1), a positional remote (e.g. `origin`) overrides `--repo=<url>`.
        let resolvedSlug: string | null = null;
        if (positionalSlug) {
          resolvedSlug = positionalSlug;
        } else if (!hasNamedPositionalRemote && flagSlug && !hasUnresolvedFlagRepo) {
          resolvedSlug = flagSlug;
        }

        if (gitParsed.subcmd === "push") {
          if (hasUnresolvedFlagRepo && !positionalSlug) {
            hasUnresolvedDynamicRepoTarget = true;
            hasImplicitWriteTarget = true;
          } else if (resolvedSlug) {
            pushUnique(writeRepoSlugs, resolvedSlug);
          } else {
            hasImplicitWriteTarget = true;
          }
        } else if (resolvedSlug) {
          pushUnique(readRepoSlugs, resolvedSlug);
        }
      }
      continue;
    }

    if (inv.bin === "gt" || inv.bin === "tea") {
      const forge = parseForgeInvocation(inv.bin, inv.args);
      for (const h of forge.explicitHostValues) {
        pushUnique(explicitHosts, normalizeHostnameToken(h));
      }
      let invocationRepoSlug: string | null = null;
      let hasUnresolvedRepoFlag = false;
      for (const candidate of forge.repoFlagValues) {
        const slug = extractRepoCandidate(candidate, normalizedHost, normalizeRepoSlug);
        if (slug) {
          invocationRepoSlug = slug;
          hasUnresolvedRepoFlag = false;
        } else {
          // A later dynamic or unparseable `--repo` overrides earlier static values and
          // must NOT fall back to a previous flag or `GITEA_CLI_REPO` (fail closed).
          invocationRepoSlug = null;
          hasUnresolvedRepoFlag = true;
        }
      }
      if (forge.isWrite) {
        if (hasUnresolvedRepoFlag) {
          hasUnresolvedDynamicRepoTarget = true;
          hasImplicitWriteTarget = true;
        } else if (invocationRepoSlug) {
          pushUnique(writeRepoSlugs, invocationRepoSlug);
        } else {
          // Only `gt` reads `GITEA_CLI_REPO`; `tea` ignores it and falls back to cwd.
          const envFallback = inv.bin === "gt" ? effectiveEnvRepoSlug : null;
          if (envFallback) {
            pushUnique(writeRepoSlugs, envFallback);
          } else {
            if (inv.bin === "gt" && inv.effectiveGiteaCliRepo) {
              hasUnresolvedDynamicRepoTarget = true;
            }
            hasImplicitWriteTarget = true;
          }
        }
      } else if (invocationRepoSlug && !hasUnresolvedRepoFlag) {
        pushUnique(readRepoSlugs, invocationRepoSlug);
      }
      pushUnique(targetDirs, inv.currentDir);
    }
  }

  // Priority: write-operation targets > read-only remote targets.
  const repoSlugs: string[] = [];
  for (const s of writeRepoSlugs) pushUnique(repoSlugs, s);
  for (const s of readRepoSlugs) pushUnique(repoSlugs, s);

  return {
    repoSlugs,
    writeRepoSlugs,
    hasImplicitWriteTarget,
    hasUnresolvedDynamicRepoTarget,
    explicitHosts,
    targetDirs,
  };
}

/** View 3 (multi-target): returns write-operation repo targets and prioritized repo slugs. */
export function extractGitTargetReposFromCommand(
  rawCommand: string,
  targetHost: string,
  normalizeRepoSlug: (raw: string) => string | null,
): {
  writeRepoSlugs: readonly string[];
  repoSlugs: readonly string[];
  hasImplicitWriteTarget: boolean;
  hasUnresolvedDynamicRepoTarget: boolean;
} {
  if (typeof rawCommand !== "string" || !rawCommand.trim()) {
    return {
      writeRepoSlugs: [],
      repoSlugs: [],
      hasImplicitWriteTarget: false,
      hasUnresolvedDynamicRepoTarget: false,
    };
  }
  const normalizedHost = normalizeGiteaHostToken(targetHost);
  if (!normalizedHost) {
    return {
      writeRepoSlugs: [],
      repoSlugs: [],
      hasImplicitWriteTarget: false,
      hasUnresolvedDynamicRepoTarget: false,
    };
  }
  const extracted = extractTargetsFromParsed(
    parseShellCommand(rawCommand),
    normalizedHost,
    normalizeRepoSlug,
    undefined,
    0,
    5,
  );
  return {
    writeRepoSlugs: extracted.writeRepoSlugs,
    repoSlugs: extracted.repoSlugs,
    hasImplicitWriteTarget: extracted.hasImplicitWriteTarget,
    hasUnresolvedDynamicRepoTarget: extracted.hasUnresolvedDynamicRepoTarget,
  };
}

/** View 3: Lexical target repository extraction (ignores commit message bodies and arbitrary quoted literals). */
export function extractGitTargetRepoFromCommand(
  rawCommand: string,
  targetHost: string,
  normalizeRepoSlug: (raw: string) => string | null,
): string | null {
  const { writeRepoSlugs, repoSlugs } = extractGitTargetReposFromCommand(
    rawCommand,
    targetHost,
    normalizeRepoSlug,
  );
  if (writeRepoSlugs.length > 0) {
    return writeRepoSlugs[writeRepoSlugs.length - 1]!;
  }
  return repoSlugs[repoSlugs.length - 1] ?? null;
}

/** Single-pass parse returning all 3 policy views. */
export function analyzeShellCommand(
  rawCommand: string,
  options?: { baseCwd?: string | null; maxDepth?: number },
): ShellCommandPolicyAnalysis {
  const maxDepth = options?.maxDepth ?? 5;
  const parsed = parseShellCommand(rawCommand);
  const protectedWrite = inspectParsedProtectedGitWrite(parsed, options?.baseCwd, 0, maxDepth);
  const readonlyVerdict = evaluateParsedReadonlyShell(parsed);
  return {
    parsed,
    protectedWrite,
    readonlyVerdict,
    extractTargetsForHost(targetHost, normalizeRepoSlug = defaultNormalizeRepoSlug) {
      return extractTargetsFromParsed(
        parsed,
        targetHost,
        normalizeRepoSlug,
        options?.baseCwd,
        0,
        maxDepth,
      );
    },
  };
}
