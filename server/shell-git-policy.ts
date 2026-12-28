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

const GIT_REMOTE_URL_SUBCOMMANDS = new Set(["push", "fetch", "pull", "clone", "ls-remote"]);

const GIT_REMOTE_VALUE_FLAGS = new Set([
  "-o",
  "--push-option",
  "--repo",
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

const SAFE_GIT_BRACE_BODY_RE = /^[a-zA-Z0-9._/:~+-]*$/;

function parseHttpHostname(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.trim() || CONTROL_CHAR_REGEX.test(rawUrl)) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function hasDisallowedHostChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return /[\s/\\@]/.test(raw);
}

function normalizeGiteaHostToken(rawHost: string | null | undefined): string | null {
  if (typeof rawHost !== "string") {
    return null;
  }
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || hasDisallowedHostChar(trimmed)) {
    return null;
  }
  const bare = trimmed.replace(/:\d+$/, "").replace(/\.+$/, "");
  return bare.length > 0 ? bare : null;
}

function defaultNormalizeRepoSlug(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^\/+/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const parts = cleaned.split("/");
  if (parts.length !== 2) {
    return null;
  }
  const [owner, repo] = parts;
  if (
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !/^[a-zA-Z0-9._-]+$/.test(owner) ||
    !/^[a-zA-Z0-9._-]+$/.test(repo)
  ) {
    return null;
  }
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`;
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
    return normalizeRepoSlug(scpMatch[2].replace(/^\/+/, ""));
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

export function isGitHubHostName(hostname: string | null | undefined): boolean {
  if (!hostname) return false;
  const bare = hostname.trim().toLowerCase().replace(/:\d+$/, "");
  return bare === "github.com" || bare.endsWith(".github.com");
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
      if (i + 2 < raw.length) {
        value += String.fromCharCode(raw.charCodeAt(i + 2) & 0x1f);
        i += 3;
      } else {
        i += 2;
      }
      continue;
    }
    value += `\\${esc}`;
    i += 2;
  }

  const closed = i < raw.length && raw[i] === "'";
  return { value, nextIndex: closed ? i + 1 : i, closed, hasUndecodableEscape };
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
  let currentWord = "";
  let hasWord = false;
  let segHasSuspiciousQuoting = false;
  let segHasUndecodableEscape = false;
  let inSingle = false;
  let inDouble = false;
  let i = 0;

  const flushWord = () => {
    if (hasWord) {
      currentSeg.push(currentWord);
      currentWord = "";
      hasWord = false;
    }
  };

  const flushSeg = (nextConnector: ShellConnector) => {
    flushWord();
    if (currentSeg.length === 0) {
      flags.hasEmptySegment = true;
      segHasSuspiciousQuoting = false;
      segHasUndecodableEscape = false;
      return;
    }
    segments.push({
      tokens: currentSeg,
      nextConnector,
      hasSuspiciousQuoting: segHasSuspiciousQuoting,
      hasUndecodableEscape: segHasUndecodableEscape,
    });
    currentSeg = [];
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
          subshells.push(trimmed.slice(i + 1, endTick));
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
        subshells.push(inner);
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
      hasWord = true;
      currentWord += ch;
      i += 1;
      continue;
    }
    if (ch === "`") {
      flags.hasSubshell = true;
      hasWord = true;
      const endTick = trimmed.indexOf("`", i + 1);
      if (endTick > i) {
        subshells.push(trimmed.slice(i + 1, endTick));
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
      subshells.push(inner);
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
      hasWord = true;
      currentWord += ch;
      i += 1;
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
  flushSeg(null);

  return { raw, segments, subshells, flags };
}

function pushUniqueOverride(list: string[] | undefined, value: string): string[] {
  const next = list ? [...list] : [];
  if (!next.includes(value)) {
    next.push(value);
  }
  return next;
}

function unwrapCommandPrefix(
  seg: readonly string[],
  depth: number,
  maxDepth: number,
): {
  nextIdx: number;
  matchedRecursive: boolean;
  skipSegment: boolean;
  usedCommandP: boolean;
  splitStringPayloads: string[];
} {
  let idx = 0;
  let usedCommandP = false;
  const splitStringPayloads: string[] = [];

  while (idx < seg.length) {
    const word = seg[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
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
        if (tok === "-S" || tok === "--split-string") {
          if (idx + 1 < seg.length) {
            splitStringPayloads.push(seg[idx + 1]!);
            if (isProtectedGitWriteCommandInternal(seg[idx + 1]!, undefined, depth + 1, maxDepth)) {
              return {
                nextIdx: idx,
                matchedRecursive: true,
                skipSegment: true,
                usedCommandP,
                splitStringPayloads,
              };
            }
          }
          idx += 2;
          continue;
        }
        if (tok.startsWith("-S") && tok.length > 2) {
          const payload = tok.slice(2);
          splitStringPayloads.push(payload);
          if (isProtectedGitWriteCommandInternal(payload, undefined, depth + 1, maxDepth)) {
            return {
              nextIdx: idx,
              matchedRecursive: true,
              skipSegment: true,
              usedCommandP,
              splitStringPayloads,
            };
          }
          idx += 1;
          continue;
        }
        if (tok.startsWith("--split-string=")) {
          const payload = tok.slice("--split-string=".length);
          splitStringPayloads.push(payload);
          if (isProtectedGitWriteCommandInternal(payload, undefined, depth + 1, maxDepth)) {
            return {
              nextIdx: idx,
              matchedRecursive: true,
              skipSegment: true,
              usedCommandP,
              splitStringPayloads,
            };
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
          matchedRecursive: false,
          skipSegment: true,
          usedCommandP,
          splitStringPayloads,
        };
      }
      continue;
    }

    break;
  }

  return {
    nextIdx: idx,
    matchedRecursive: false,
    skipSegment: false,
    usedCommandP,
    splitStringPayloads,
  };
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

  for (const sub of parsed.subshells) {
    mergeProtectedGitWriteInspection(
      result,
      inspectProtectedGitWriteCommandInternal(sub, baseCwd, depth + 1, maxDepth),
    );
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

  for (const parsedSeg of parsed.segments) {
    const seg = parsedSeg.tokens;
    for (const tok of seg) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        recordEnvAssignment(tok, result.inlineOverrides, result.explicitHosts);
      }
    }

    const unwrapped = unwrapCommandPrefix(seg, depth, maxDepth);
    if (unwrapped.matchedRecursive) {
      result.isProtected = true;
      for (const payload of unwrapped.splitStringPayloads) {
        mergeProtectedGitWriteInspection(
          result,
          inspectProtectedGitWriteCommandInternal(payload, currentDir, depth + 1, maxDepth),
        );
      }
      continue;
    }
    if (unwrapped.skipSegment || unwrapped.nextIdx >= seg.length) {
      continue;
    }

    const idx = unwrapped.nextIdx;
    const rawCmd = seg[idx]!;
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
          inspectProtectedGitWriteCommandInternal(innerEval, currentDir, depth + 1, maxDepth),
        );
      }
      continue;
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
          mergeProtectedGitWriteInspection(
            result,
            inspectProtectedGitWriteCommandInternal(args[i + 1]!, currentDir, depth + 1, maxDepth),
          );
          break;
        }
      }
      continue;
    }

    // Fail-closed: non-statically-determinable ANSI-C escapes in any git/gt/tea/gh segment
    if (
      parsedSeg.hasUndecodableEscape &&
      (bin === "git" || bin === "gt" || bin === "tea" || bin === "gh")
    ) {
      result.isProtected = true;
      result.inlineOverrides.forbiddenConfigOverrides = pushUniqueOverride(
        result.inlineOverrides.forbiddenConfigOverrides,
        "ansi-c/locale escape",
      );
      pushTargetDir(currentDir);
    }

    if (bin === "git") {
      let subcmd: string | null = null;
      let subcmdIdx = -1;
      let gitDirForCmd: string | null = currentDir;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i]!;
        if (a === "-C" && i + 1 < args.length) {
          const dirArg = args[i + 1]!;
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
          parseGitConfigOverrideArg(args[i + 1]!, result.inlineOverrides);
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
          const nextTok = i + 1 < args.length ? args[i + 1]! : null;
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
            const sa = subArgs[j]!;
            if (sa === "--author" && j + 1 < subArgs.length) {
              parseGitAuthorFlagValue(subArgs[j + 1]!, result.inlineOverrides);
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
        const a = args[i]!;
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

function inspectProtectedGitWriteCommandInternal(
  rawCommand: string,
  baseCwd: string | null | undefined,
  depth: number,
  maxDepth: number,
): ProtectedGitWriteInspection {
  if (!rawCommand || depth > maxDepth || !rawCommand.trim()) {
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
  return inspectParsedProtectedGitWrite(parseShellCommand(rawCommand), baseCwd, depth, maxDepth);
}

function isProtectedGitWriteCommandInternal(
  rawCommand: string,
  baseCwd: string | null | undefined,
  depth: number,
  maxDepth: number,
): boolean {
  return inspectProtectedGitWriteCommandInternal(rawCommand, baseCwd, depth, maxDepth).isProtected;
}

/** View 1: Protected Git/Forge write command inspection (AttributionGuard contract). */
export function inspectProtectedGitWriteCommand(
  rawCommand: string,
  baseCwd?: string | null,
  depth = 0,
): ProtectedGitWriteInspection {
  return inspectProtectedGitWriteCommandInternal(rawCommand, baseCwd, depth, 5);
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
  const trimmed = rawCandidate.trim();
  if (!trimmed) {
    return null;
  }
  const fromUrl = parseRemoteRepoSlug(trimmed, normalizedHost, normalizeRepoSlug);
  if (fromUrl) {
    return fromUrl;
  }
  return normalizeRepoSlug(trimmed);
}

function extractEnvRepoAssignment(token: string): string | null {
  if (!token.startsWith("GITEA_CLI_REPO=")) {
    return null;
  }
  return token.slice("GITEA_CLI_REPO=".length) || null;
}

function extractTargetsFromParsed(
  parsed: ParsedShellCommand,
  targetHost: string,
  normalizeRepoSlug: (raw: string) => string | null,
  baseCwd: string | null | undefined,
  depth: number,
  maxDepth: number,
): ExtractedGitTargets & { envRepoSlugs: string[] } {
  const repoSlugs: string[] = [];
  const envRepoSlugs: string[] = [];
  const explicitHosts: string[] = [];
  const targetDirs: string[] = [];

  const normalizedHost = normalizeGiteaHostToken(targetHost);
  if (!normalizedHost || depth > maxDepth) {
    return { repoSlugs, envRepoSlugs, explicitHosts, targetDirs };
  }

  const pushUnique = (list: string[], value: string | null) => {
    if (value && !list.includes(value)) {
      list.push(value);
    }
  };

  for (const sub of parsed.subshells) {
    const subTargets = extractTargetsFromParsed(
      parseShellCommand(sub),
      normalizedHost,
      normalizeRepoSlug,
      baseCwd,
      depth + 1,
      maxDepth,
    );
    for (const slug of subTargets.repoSlugs) pushUnique(repoSlugs, slug);
    for (const slug of subTargets.envRepoSlugs) pushUnique(envRepoSlugs, slug);
    for (const host of subTargets.explicitHosts) pushUnique(explicitHosts, host);
    for (const dir of subTargets.targetDirs) pushUnique(targetDirs, dir);
  }

  let currentDir: string | null = baseCwd?.trim() ? baseCwd.trim() : null;

  for (const parsedSeg of parsed.segments) {
    const seg = parsedSeg.tokens;
    const unwrapped = unwrapCommandPrefix(seg, depth, maxDepth);

    // Only inspect leading env assignments (before the unwrapped binary) to avoid scanning commit messages.
    const prefixEnd = Math.min(unwrapped.nextIdx, seg.length);
    for (let i = 0; i < prefixEnd; i += 1) {
      const envRepo = extractEnvRepoAssignment(seg[i]!);
      if (envRepo) {
        pushUnique(envRepoSlugs, extractRepoCandidate(envRepo, normalizedHost, normalizeRepoSlug));
      }
    }

    for (const payload of unwrapped.splitStringPayloads) {
      const nested = extractTargetsFromParsed(
        parseShellCommand(payload),
        normalizedHost,
        normalizeRepoSlug,
        currentDir,
        depth + 1,
        maxDepth,
      );
      for (const slug of nested.repoSlugs) pushUnique(repoSlugs, slug);
      for (const slug of nested.envRepoSlugs) pushUnique(envRepoSlugs, slug);
      for (const host of nested.explicitHosts) pushUnique(explicitHosts, host);
      for (const dir of nested.targetDirs) pushUnique(targetDirs, dir);
    }

    if (unwrapped.skipSegment || unwrapped.nextIdx >= seg.length) {
      continue;
    }

    const idx = unwrapped.nextIdx;
    const bin = path.posix.basename(seg[idx]!.replaceAll("\\", "/")).toLowerCase();
    const args = seg.slice(idx + 1);

    if (bin === "export") {
      for (const a of args) {
        const envRepo = extractEnvRepoAssignment(a);
        if (envRepo) {
          pushUnique(
            envRepoSlugs,
            extractRepoCandidate(envRepo, normalizedHost, normalizeRepoSlug),
          );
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
        const nested = extractTargetsFromParsed(
          parseShellCommand(innerEval),
          normalizedHost,
          normalizeRepoSlug,
          currentDir,
          depth + 1,
          maxDepth,
        );
        for (const slug of nested.repoSlugs) pushUnique(repoSlugs, slug);
        for (const slug of nested.envRepoSlugs) pushUnique(envRepoSlugs, slug);
        for (const host of nested.explicitHosts) pushUnique(explicitHosts, host);
        for (const dir of nested.targetDirs) pushUnique(targetDirs, dir);
      }
      continue;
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
          const nested = extractTargetsFromParsed(
            parseShellCommand(args[i + 1]!),
            normalizedHost,
            normalizeRepoSlug,
            currentDir,
            depth + 1,
            maxDepth,
          );
          for (const slug of nested.repoSlugs) pushUnique(repoSlugs, slug);
          for (const slug of nested.envRepoSlugs) pushUnique(envRepoSlugs, slug);
          for (const host of nested.explicitHosts) pushUnique(explicitHosts, host);
          for (const dir of nested.targetDirs) pushUnique(targetDirs, dir);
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
        const a = args[i]!;
        if (a === "-C" && i + 1 < args.length) {
          const dirArg = args[i + 1]!;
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
      if (subcmd && GIT_REMOTE_URL_SUBCOMMANDS.has(subcmd)) {
        pushUnique(targetDirs, gitDirForCmd);
        const subArgs = subcmdIdx >= 0 ? args.slice(subcmdIdx + 1) : [];
        let endOfFlags = false;
        for (let j = 0; j < subArgs.length; j += 1) {
          const sa = subArgs[j]!;
          if (!endOfFlags && sa === "--") {
            endOfFlags = true;
            continue;
          }
          if (!endOfFlags && sa.startsWith("-")) {
            if (GIT_REMOTE_VALUE_FLAGS.has(sa)) {
              j += 1;
            }
            continue;
          }
          const slug = parseRemoteRepoSlug(sa, normalizedHost, normalizeRepoSlug);
          if (slug) {
            pushUnique(repoSlugs, slug);
            pushUnique(explicitHosts, normalizeHostnameToken(sa));
          }
        }
      }
      continue;
    }

    if (bin === "gt" || bin === "tea") {
      const valueFlags = bin === "gt" ? GT_FLAGS_WITH_VALUE : TEA_FLAGS_WITH_VALUE;
      let endOfFlags = false;
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i]!;
        if (!endOfFlags && a === "--") {
          endOfFlags = true;
          continue;
        }
        if (endOfFlags) {
          continue;
        }
        if (a === "--repo" || a === "-R" || (bin === "tea" && a === "-r")) {
          if (i + 1 < args.length) {
            pushUnique(
              repoSlugs,
              extractRepoCandidate(args[i + 1]!, normalizedHost, normalizeRepoSlug),
            );
            pushUnique(explicitHosts, normalizeHostnameToken(args[i + 1]));
            i += 1;
          }
          continue;
        }
        if (a.startsWith("--repo=")) {
          const val = a.slice("--repo=".length);
          pushUnique(repoSlugs, extractRepoCandidate(val, normalizedHost, normalizeRepoSlug));
          pushUnique(explicitHosts, normalizeHostnameToken(val));
          continue;
        }
        if (a.startsWith("-R") && a.length > 2) {
          const val = a.slice(2).replace(/^=/, "");
          pushUnique(repoSlugs, extractRepoCandidate(val, normalizedHost, normalizeRepoSlug));
          pushUnique(explicitHosts, normalizeHostnameToken(val));
          continue;
        }
        if (bin === "tea" && a.startsWith("-r") && a.length > 2) {
          const val = a.slice(2).replace(/^=/, "");
          pushUnique(repoSlugs, extractRepoCandidate(val, normalizedHost, normalizeRepoSlug));
          pushUnique(explicitHosts, normalizeHostnameToken(val));
          continue;
        }
        if (a === "--host" && i + 1 < args.length) {
          pushUnique(explicitHosts, normalizeHostnameToken(args[i + 1]));
          i += 1;
          continue;
        }
        if (a.startsWith("--host=")) {
          pushUnique(explicitHosts, normalizeHostnameToken(a.slice("--host=".length)));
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
        if (/^-[a-zA-Z]{2,}$/.test(a)) {
          for (let k = 1; k < a.length; k += 1) {
            const flagChar = `-${a[k]}`;
            if (flagChar === "-R" || (bin === "tea" && flagChar === "-r")) {
              const tail = a.slice(k + 1).replace(/^=/, "");
              if (tail) {
                pushUnique(
                  repoSlugs,
                  extractRepoCandidate(tail, normalizedHost, normalizeRepoSlug),
                );
                pushUnique(explicitHosts, normalizeHostnameToken(tail));
              } else if (i + 1 < args.length) {
                pushUnique(
                  repoSlugs,
                  extractRepoCandidate(args[i + 1]!, normalizedHost, normalizeRepoSlug),
                );
                pushUnique(explicitHosts, normalizeHostnameToken(args[i + 1]));
                i += 1;
              }
              break;
            }
            if (valueFlags.has(flagChar)) {
              if (k === a.length - 1) {
                i += 1;
              }
              break;
            }
          }
        }
      }
      pushUnique(targetDirs, currentDir);
    }
  }

  return { repoSlugs, envRepoSlugs, explicitHosts, targetDirs };
}

/** View 3: Lexical target repository extraction (ignores commit message bodies and arbitrary quoted literals). */
export function extractGitTargetRepoFromCommand(
  rawCommand: string,
  targetHost: string,
  normalizeRepoSlug: (raw: string) => string | null,
): string | null {
  if (typeof rawCommand !== "string" || !rawCommand.trim()) {
    return null;
  }
  const normalizedHost = normalizeGiteaHostToken(targetHost);
  if (!normalizedHost) {
    return null;
  }
  const parsed = parseShellCommand(rawCommand);
  const extracted = extractTargetsFromParsed(
    parsed,
    normalizedHost,
    normalizeRepoSlug,
    undefined,
    0,
    5,
  );
  return extracted.repoSlugs[0] ?? extracted.envRepoSlugs[0] ?? null;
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
      const extracted = extractTargetsFromParsed(
        parsed,
        targetHost,
        normalizeRepoSlug,
        options?.baseCwd,
        0,
        maxDepth,
      );
      const combinedSlugs = [...extracted.repoSlugs];
      for (const slug of extracted.envRepoSlugs) {
        if (!combinedSlugs.includes(slug)) {
          combinedSlugs.push(slug);
        }
      }
      return {
        repoSlugs: combinedSlugs,
        explicitHosts: extracted.explicitHosts,
        targetDirs: extracted.targetDirs,
      };
    },
  };
}
