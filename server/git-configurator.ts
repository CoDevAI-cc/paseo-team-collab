import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  TeamMemberIdSchema,
  type DetectedServerHint,
  type GitProviderKind,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  getDefaultHostGtConfigDirs,
  getDefaultHostTeaConfigPaths,
  inferServerHintFromRemoteUrl,
  parseGiteaEndpoint,
  parseGtConfigDefaultHost,
  parseGtHostsFromYaml,
  parseTeaLoginsFromYaml,
  type ParsedGiteaEndpoint,
} from "./host-discovery.js";
import {
  ensurePrivateDir,
  resolveEffectivePlatformCredentials,
  writeFileAtomicSecure,
  type MemberSecretRecord,
  type PlatformCredentialRecord,
  type SecretStore,
} from "./secret-store.js";

export { parseGiteaEndpoint, type ParsedGiteaEndpoint };

const execFileAsync = promisify(execFile);

export interface GitDirectoryInspection {
  isGitRepo: boolean;
  isWorktree: boolean;
  hasCommits: boolean;
  gitDir: string | null;
  gitCommonDir: string | null;
  currentBranch: string | null;
}

export interface WorktreeGitIdentity {
  isGitRepo: boolean;
  isWorktree: boolean;
  worktreeConfigEnabled: boolean;
  worktreeUserName: string | null;
  worktreeUserEmail: string | null;
  effectiveUserName: string | null;
  effectiveUserEmail: string | null;
}

export interface ApplyWorktreeOwnerResult {
  applied: boolean;
  isWorktree: boolean;
  credentialScriptPath: string | null;
  teaShimDir: string | null;
}

export interface LegacyDataDirCleanupResult {
  removedCredScripts: string[];
  removedGtCredentialFiles: string[];
  removedGtConfigFiles: string[];
  removedTeaConfigFiles: string[];
  totalRemoved: number;
}

export interface LegacyWorktreeCleanupResult {
  cwd: string;
  cleaned: boolean;
  removedHelperKeys: string[];
  removedInsteadOfKeys: string[];
  clearedSshCommand: boolean;
  skippedReason?: "not_worktree" | "no_worktree_config" | "non_gitea";
}

function extractCandidatePathsFromHelperValue(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];
  const raw = trimmed.startsWith("!") ? trimmed.slice(1).trim() : trimmed;
  const tokens: string[] = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const token = match[1] ?? match[2] ?? match[3];
    if (token) {
      tokens.push(token);
    }
  }
  return tokens;
}

function isFileInsideDataBinDir(
  token: string,
  dataDir: string,
  fileMatcher: (base: string) => boolean,
): boolean {
  const base = path.basename(token);
  if (!fileMatcher(base)) {
    return false;
  }
  const binDir = path.resolve(dataDir, "bin");
  const realBinDir = safeRealpath(binDir);
  const resolvedToken = path.resolve(token);
  if (resolvedToken === path.join(binDir, base)) {
    return true;
  }
  if (safeRealpath(resolvedToken) === path.join(realBinDir, base)) {
    return true;
  }
  if (safeRealpath(path.dirname(resolvedToken)) === realBinDir) {
    return true;
  }
  return false;
}

function isLegacyCredScriptValue(value: string, dataDir: string): boolean {
  return extractCandidatePathsFromHelperValue(value).some((tok) =>
    isFileInsideDataBinDir(
      tok,
      dataDir,
      (base) => /^cred-.+\.sh$/.test(base) || base === "cred-helper.mjs",
    ),
  );
}

function isUdsCredHelperValue(value: string, dataDir: string): boolean {
  return extractCandidatePathsFromHelperValue(value).some((tok) =>
    isFileInsideDataBinDir(tok, dataDir, (base) => base === "git-cred-uds.mjs"),
  );
}

function parseCredentialConfigKey(key: string): {
  scope: string | null;
  scopeHost: string | null;
  prop: "helper" | "usehttppath";
} | null {
  const match = /^credential(?:\.(.+))?\.(helper|usehttppath)$/i.exec(key);
  if (!match) return null;
  const scope = match[1] ?? null;
  const prop = match[2].toLowerCase() as "helper" | "usehttppath";
  let scopeHost: string | null = null;
  if (scope) {
    scopeHost =
      parseGiteaEndpoint(scope)?.hostname ??
      parseSshOriginRemote(scope)?.host ??
      (/^[a-z0-9.-]+(?::\d+)?$/i.test(scope) ? scope.toLowerCase().replace(/:\d+$/, "") : null);
  }
  return { scope, scopeHost, prop };
}

function parseUrlInsteadOfConfigKey(key: string): {
  base: string;
  host: string | null;
  prop: "pushinsteadof" | "insteadof";
} | null {
  const match = /^url\.(.+)\.(pushinsteadof|insteadof)$/i.exec(key);
  if (!match) return null;
  const base = match[1];
  const prop = match[2].toLowerCase() as "pushinsteadof" | "insteadof";
  const host = parseGiteaEndpoint(base)?.hostname ?? parseSshOriginRemote(base)?.host ?? null;
  return { base, host, prop };
}

function parseGitGetRegexpEntries(stdout: string): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const spaceIdx = rawLine.indexOf(" ");
    const key = (spaceIdx >= 0 ? rawLine.slice(0, spaceIdx) : rawLine).trim();
    const value = spaceIdx >= 0 ? rawLine.slice(spaceIdx + 1) : "";
    if (!key) continue;
    const list = grouped.get(key) ?? [];
    list.push(value);
    grouped.set(key, list);
  }
  return grouped;
}

export interface MemberShimPaths {
  credentialScriptPath: string | null;
  cliShimDir: string | null;
  gtShimBin: string | null;
  gtConfigDir: string | null;
  teaShimDir: string | null;
  teaConfigPath: string | null;
  zdotdir?: string | null;
}

// Note: On macOS, /etc/profile invokes /usr/libexec/path_helper for login bash (`bash -l -c`),
// which cannot be intercepted without modifying the user's ~/.bash_profile (out of scope).
// Non-login `bash -c` and plain `sh -c` inherit nextEnv.PATH directly and keep shim priority.
function buildZshShimWrapper(rcFileName: ".zshenv" | ".zprofile" | ".zshrc" | ".zlogin"): string {
  if (rcFileName === ".zshenv") {
    return [
      "# Managed by Team Collab (secret-free).",
      "# Keeps per-member Gitea shims first in PATH after macOS path_helper and user zsh rc files.",
      '_tc_wrap_zdotdir="${ZDOTDIR:-}"',
      '_tc_orig_zdotdir="${TEAM_COLLAB_ORIG_ZDOTDIR:-}"',
      '_tc_base_dir="${_tc_orig_zdotdir:-${HOME:-}}"',
      '_tc_rc_file="${_tc_base_dir}/.zshenv"',
      "unset TEAM_COLLAB_USER_ZDOTDIR",
      'if [ -n "$_tc_orig_zdotdir" ]; then',
      '  export ZDOTDIR="$_tc_orig_zdotdir"',
      "else",
      "  unset ZDOTDIR",
      "fi",
      'if [ -n "$_tc_base_dir" ] && [ "$_tc_base_dir" != "$_tc_wrap_zdotdir" ] && [ -r "$_tc_rc_file" ]; then',
      '  . "$_tc_rc_file"',
      "fi",
      'if [ -n "${ZDOTDIR:-}" ] && [ "${ZDOTDIR:-}" != "$_tc_orig_zdotdir" ] && [ "${ZDOTDIR:-}" != "$_tc_wrap_zdotdir" ]; then',
      '  export TEAM_COLLAB_USER_ZDOTDIR="$ZDOTDIR"',
      "fi",
      'if [ -n "$_tc_wrap_zdotdir" ]; then',
      '  export ZDOTDIR="$_tc_wrap_zdotdir"',
      "fi",
      'if [ -n "${TEAM_COLLAB_SHIM_DIR:-}" ] && [ -d "$TEAM_COLLAB_SHIM_DIR" ]; then',
      '  path=("$TEAM_COLLAB_SHIM_DIR" ${(@)path:#"$TEAM_COLLAB_SHIM_DIR"})',
      "  export PATH",
      "fi",
      "unset _tc_wrap_zdotdir _tc_orig_zdotdir _tc_base_dir _tc_rc_file",
      "",
    ].join("\n");
  }
  return [
    "# Managed by Team Collab (secret-free).",
    "# Keeps per-member Gitea shims first in PATH after macOS path_helper and user zsh rc files.",
    '_tc_wrap_zdotdir="${ZDOTDIR:-}"',
    '_tc_orig_zdotdir="${TEAM_COLLAB_ORIG_ZDOTDIR:-}"',
    '_tc_user_zdotdir="${TEAM_COLLAB_USER_ZDOTDIR:-}"',
    '_tc_target_dir="${_tc_user_zdotdir:-${_tc_orig_zdotdir:-${HOME:-}}}"',
    `_tc_rc_file="\${_tc_target_dir}/${rcFileName}"`,
    'if [ -n "$_tc_user_zdotdir" ]; then',
    '  export ZDOTDIR="$_tc_user_zdotdir"',
    'elif [ -n "$_tc_orig_zdotdir" ]; then',
    '  export ZDOTDIR="$_tc_orig_zdotdir"',
    "else",
    "  unset ZDOTDIR",
    "fi",
    'if [ -n "$_tc_target_dir" ] && [ "$_tc_target_dir" != "$_tc_wrap_zdotdir" ] && [ -r "$_tc_rc_file" ]; then',
    '  . "$_tc_rc_file"',
    "fi",
    'if [ -n "${ZDOTDIR:-}" ] && [ "${ZDOTDIR:-}" != "$_tc_orig_zdotdir" ] && [ "${ZDOTDIR:-}" != "$_tc_wrap_zdotdir" ]; then',
    '  export TEAM_COLLAB_USER_ZDOTDIR="$ZDOTDIR"',
    "fi",
    'if [ -n "$_tc_wrap_zdotdir" ]; then',
    '  export ZDOTDIR="$_tc_wrap_zdotdir"',
    "fi",
    'if [ -n "${TEAM_COLLAB_SHIM_DIR:-}" ] && [ -d "$TEAM_COLLAB_SHIM_DIR" ]; then',
    '  path=("$TEAM_COLLAB_SHIM_DIR" ${(@)path:#"$TEAM_COLLAB_SHIM_DIR"})',
    "  export PATH",
    "fi",
    "unset _tc_wrap_zdotdir _tc_orig_zdotdir _tc_user_zdotdir _tc_target_dir _tc_rc_file",
    "",
  ].join("\n");
}

// oxlint-disable-next-line no-control-regex -- intentional shell/control char guard for git credentials
const SHELL_INJECTION_CHARS = /[\x00-\x1f\x7f`$;&|><\n\r]/;

function isGitHubHostname(hostname?: string | null): boolean {
  if (!hostname) return false;
  const bare = hostname.trim().toLowerCase().replace(/:\d+$/, "");
  return bare === "github.com" || bare.endsWith(".github.com");
}

function shellQuoteSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function assertSubpathInsideDataDir(dataDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(dataDir);
  const resolvedTarget = path.resolve(candidatePath);
  if (resolvedTarget === resolvedRoot || !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`Refusing path outside plugin dataDir: ${candidatePath}`);
  }
  return resolvedTarget;
}

/**
 * Verifies an existing filesystem entry is NOT a symlink, matches the expected type
 * (`"dir"` or `"file"`), and its canonical realpath resides strictly inside `realDataRoot`.
 * Prevents symlink traversal / external file deletion during legacy cleanup.
 */
function isSafeNonSymlinkEntryInsideDataDir(
  dataDir: string,
  realDataRoot: string,
  candidatePath: string,
  expectedType: "dir" | "file",
): boolean {
  let lexicalPath: string;
  try {
    lexicalPath = assertSubpathInsideDataDir(dataDir, candidatePath);
  } catch {
    return false;
  }
  try {
    const lstat = fs.lstatSync(lexicalPath);
    if (lstat.isSymbolicLink()) {
      return false;
    }
    if (expectedType === "dir" ? !lstat.isDirectory() : !lstat.isFile()) {
      return false;
    }
    const realTarget = fs.realpathSync(lexicalPath);
    return realTarget !== realDataRoot && realTarget.startsWith(realDataRoot + path.sep);
  } catch {
    return false;
  }
}

export function normalizeAndValidateSshKeyPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("SSH key path cannot be empty");
  }
  if (SHELL_INJECTION_CHARS.test(trimmed)) {
    throw new Error("Unsafe characters detected in SSH key path");
  }
  if (trimmed === "~") {
    throw new Error("Invalid SSH key path");
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function buildSshCommand(sshKeyPath: string): string {
  const normalized = normalizeAndValidateSshKeyPath(sshKeyPath);
  return `ssh -i ${shellQuoteSingle(normalized)} -o IdentitiesOnly=yes`;
}

export function extractDefaultGiteaUrlFromTeaYaml(yamlContent: string): string | null {
  const logins = parseTeaLoginsFromYaml(yamlContent);
  const preferred =
    logins.find((entry) => entry.isDefault && entry.giteaUrl) ??
    logins.find((entry) => Boolean(entry.giteaUrl));
  return preferred?.giteaUrl ?? null;
}

export const DEFAULT_GITEA_CRED_STRICT_HOST = "git.ezcloud.cc";

const GIT_CRED_UDS_MJS_SOURCE = `import fs from "node:fs";
import net from "node:net";

const operation = process.argv[2];
if (operation !== "get") {
  process.exit(0);
}

let stdinText = "";
try {
  stdinText = fs.readFileSync(0, "utf8");
} catch {
  stdinText = "";
}

const attrs = {};
for (const line of stdinText.split(/\\r?\\n/)) {
  if (!line) break;
  const idx = line.indexOf("=");
  if (idx > 0) {
    attrs[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
}

const targetHost = (attrs.host || "").trim().toLowerCase();
const targetProto = (attrs.protocol || "").trim().toLowerCase();
const targetPath = (attrs.path || "").trim();

const isGitHubHost = (host) => {
  const bare = (host || "").trim().toLowerCase().replace(/:\\d+$/, "");
  return bare === "github.com" || bare.endsWith(".github.com");
};

if (!targetHost || isGitHubHost(targetHost)) {
  process.exit(0);
}
if (targetProto && targetProto !== "http" && targetProto !== "https") {
  process.exit(0);
}

const sockPath = (process.env.TEAM_COLLAB_CRED_SOCK || "").trim();
const ipcToken = (process.env.TEAM_COLLAB_CRED_IPC_TOKEN || "").trim();

const failWithPrompt = (code, message, approvalUrl) => {
  const suffix = approvalUrl && !message.includes(approvalUrl) ? \` 审批链接：\${approvalUrl}\` : "";
  process.stderr.write(\`[team-collab/git-cred-uds] (\${code}) \${message}\${suffix}\\n\`);
  process.exit(1);
};

if (!sockPath || !ipcToken) {
  failWithPrompt(
    "MISSING_SESSION_IPC",
    "当前会话未注入 Gitea UDS IPC 环境变量（TEAM_COLLAB_CRED_SOCK / TEAM_COLLAB_CRED_IPC_TOKEN）。常见原因：会话未归属到已认领成员、属于定时任务/无人值守或未在已认领 Gitea 工作区打开（如 Bot 数据目录），或创建于插件重载之前（请在重载后新建/重启会话）。注意：这与「尚未完成本人 Hub JWT 租约审批」不同，当前尚未连接到凭证 socket。",
  );
}

const reqPayload = {
  ipcToken,
  kind: "git_http",
  host: targetHost,
  ...(targetPath ? { path: targetPath } : {}),
  cwd: process.cwd(),
};

const socket = net.createConnection(sockPath);
const chunks = [];
let settled = false;

const finishError = (code, message, approvalUrl) => {
  if (settled) return;
  settled = true;
  socket.destroy();
  failWithPrompt(code, message, approvalUrl);
};

socket.setTimeout(10_000, () => {
  finishError("REQUEST_TIMEOUT", "连接本地 Team Collab Gitea UDS 凭证服务超时，请稍后重试。");
});

socket.on("error", (err) => {
  const detail = err && typeof err.message === "string" ? err.message : "connection failed";
  finishError(
    "UDS_CONNECT_ERROR",
    \`无法连接本地 Team Collab Gitea UDS 凭证服务（\${detail}）。请确认 Paseo Daemon 正在运行并重新打开会话。\`,
  );
});

socket.on("connect", () => {
  socket.write(\`\${JSON.stringify(reqPayload)}\\n\`);
});

const handleResponseLine = (line) => {
  if (settled) return;
  settled = true;
  socket.end();

  let resp = null;
  try {
    resp = JSON.parse(line);
  } catch {
    failWithPrompt("INVALID_RESPONSE", "本地 Gitea UDS 凭证服务返回了非法响应。");
  }

  if (
    resp &&
    resp.ok === true &&
    typeof resp.username === "string" &&
    typeof resp.token === "string" &&
    resp.username.length > 0 &&
    resp.token.length > 0 &&
    !/[\\r\\n\\0]/.test(resp.username) &&
    !/[\\r\\n\\0]/.test(resp.token)
  ) {
    process.stdout.write(\`username=\${resp.username}\\npassword=\${resp.token}\\n\`);
    process.exit(0);
  }

  failWithPrompt(
    (resp && typeof resp.code === "string" && resp.code) || "LEASE_DENIED",
    (resp && typeof resp.message === "string" && resp.message) ||
      "Gitea 短期租约校验失败，请检查本人 Hub 租约状态后重试。",
    resp && typeof resp.approvalUrl === "string" ? resp.approvalUrl : undefined,
  );
};

socket.on("data", (chunk) => {
  if (settled) return;
  const nl = chunk.indexOf(0x0a);
  if (nl >= 0) {
    chunks.push(chunk.subarray(0, nl));
    handleResponseLine(Buffer.concat(chunks).toString("utf8").replace(/\\r$/, ""));
    return;
  }
  chunks.push(chunk);
});

socket.on("end", () => {
  if (settled) return;
  const line = Buffer.concat(chunks).toString("utf8").replace(/\\r$/, "");
  if (!line) {
    finishError("EMPTY_RESPONSE", "本地 Gitea UDS 凭证服务提前关闭了连接。");
    return;
  }
  handleResponseLine(line);
});
`;

const GITEA_CLI_UDS_MJS_SOURCE = `import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const [, , cliName = "gt", explicitRealBin = "", emptyXdgDir = "", ...cliArgs] = process.argv;

const failWithPrompt = (code, message, approvalUrl) => {
  const suffix = approvalUrl && !message.includes(approvalUrl) ? \` 审批链接：\${approvalUrl}\` : "";
  process.stderr.write(\`[team-collab/gitea-cli-uds] (\${code}) \${message}\${suffix}\\n\`);
  process.exit(1);
};

const parseRemoteUrl = (raw) => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("://")) {
    const scp = /^[^@\\s]+@([^:/\\s]+):(.+)$/.exec(trimmed);
    if (!scp) return null;
    const host = scp[1].toLowerCase();
    const slug = scp[2].replace(/^\\/+/, "").replace(/\\.git$/i, "").toLowerCase();
    return { host, instanceUrl: \`https://\${host}\`, repoSlug: slug };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "ssh:") {
      return null;
    }
    const host = parsed.host.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    const instanceUrl =
      parsed.protocol === "ssh:" ? \`https://\${hostname}\` : parsed.origin;
    const slug = parsed.pathname.replace(/^\\/+/, "").replace(/\\.git$/i, "").toLowerCase();
    return { host: parsed.protocol === "ssh:" ? hostname : host, instanceUrl, repoSlug: slug };
  } catch {
    return null;
  }
};

const parseHostSpec = (raw) => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const cleanPath = parsed.pathname.replace(/\\/+$/, "");
        return {
          host: parsed.host.toLowerCase(),
          instanceUrl: \`\${parsed.origin}\${cleanPath}\`,
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  const bare = trimmed.replace(/\\/+$/, "").toLowerCase();
  if (!bare) return null;
  return { host: bare, instanceUrl: \`https://\${bare}\` };
};

const parseRepoArg = (raw) => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("://") || /^[^@\\s]+@[^:/\\s]+:.+$/.test(trimmed)) {
    return parseRemoteUrl(trimmed);
  }
  const cleaned = trimmed.replace(/^\\/+/, "").replace(/\\.git$/i, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 2) {
    return { host: null, instanceUrl: null, repoSlug: \`\${parts[0]}/\${parts[1]}\`.toLowerCase() };
  }
  if (parts.length >= 3 && (parts[0].includes(".") || parts[0].includes(":"))) {
    const host = parts[0].toLowerCase();
    const slug = \`\${parts[parts.length - 2]}/\${parts[parts.length - 1]}\`.toLowerCase();
    return { host, instanceUrl: \`https://\${host}\`, repoSlug: slug };
  }
  return { host: null, instanceUrl: null, repoSlug: cleaned.toLowerCase() };
};

let cwdArg = "";
let hostArg = "";
let repoArg = "";
let remoteNameArg = "";
let endOfFlags = false;

for (let i = 0; i < cliArgs.length; i += 1) {
  const arg = cliArgs[i];
  if (!endOfFlags && arg === "--") {
    endOfFlags = true;
    continue;
  }
  if (endOfFlags) {
    continue;
  }
  if (arg === "--config" || arg.startsWith("--config=")) {
    failWithPrompt(
      "FORBIDDEN_CONFIG_FLAG",
      \`已拦截禁止的 \${cliName} --config 参数：Gitea CLI 必须通过 Team Collab 短期租约与隔离空配置目录执行。\`,
    );
  }
  if (arg === "--cwd" && i + 1 < cliArgs.length) {
    cwdArg = cliArgs[i + 1];
    i += 1;
    continue;
  }
  if (arg.startsWith("--cwd=")) {
    cwdArg = arg.slice("--cwd=".length);
    continue;
  }
  if (arg === "--host" && i + 1 < cliArgs.length) {
    hostArg = cliArgs[i + 1];
    i += 1;
    continue;
  }
  if (arg.startsWith("--host=")) {
    hostArg = arg.slice("--host=".length);
    continue;
  }
  if (arg === "--repo" && i + 1 < cliArgs.length) {
    repoArg = cliArgs[i + 1];
    i += 1;
    continue;
  }
  if (arg.startsWith("--repo=")) {
    repoArg = arg.slice("--repo=".length);
    continue;
  }
  if (arg === "--remote" && i + 1 < cliArgs.length) {
    remoteNameArg = cliArgs[i + 1];
    i += 1;
    continue;
  }
  if (arg.startsWith("--remote=")) {
    remoteNameArg = arg.slice("--remote=".length);
    continue;
  }
  if (cliName === "gt") {
    if (arg === "-R" && i + 1 < cliArgs.length) {
      repoArg = cliArgs[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("-R=")) {
      repoArg = arg.slice(3);
      continue;
    }
    if (arg.startsWith("-R") && arg.length > 2) {
      repoArg = arg.slice(2);
      continue;
    }
  }
  if (cliName === "tea") {
    if (arg === "-r" && i + 1 < cliArgs.length) {
      repoArg = cliArgs[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("-r=")) {
      repoArg = arg.slice(3);
      continue;
    }
    if (arg.startsWith("-r") && arg.length > 2) {
      repoArg = arg.slice(2);
      continue;
    }
    if (arg === "-R" && i + 1 < cliArgs.length) {
      remoteNameArg = cliArgs[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("-R=")) {
      remoteNameArg = arg.slice(3);
      continue;
    }
    if (arg.startsWith("-R") && arg.length > 2) {
      remoteNameArg = arg.slice(2);
      continue;
    }
  }
}

const effectiveCwd = cwdArg ? path.resolve(process.cwd(), cwdArg) : process.cwd();

const normalizeBareHost = (raw) =>
  (raw || "").trim().toLowerCase().replace(/:\\d+$/, "").replace(/\\.+$/, "");

const strictHostsEnv = (process.env.TEAM_COLLAB_GITEA_STRICT_HOSTS || "")
  .split(",")
  .map((s) => normalizeBareHost(s))
  .filter(Boolean);
const defaultHost = strictHostsEnv[0] || "git.ezcloud.cc";
const strictHostSet = new Set(strictHostsEnv.length > 0 ? strictHostsEnv : [defaultHost]);

const readGitRemote = (remoteName) => {
  try {
    const out = execFileSync("git", ["config", "--get", \`remote.\${remoteName}.url\`], {
      cwd: effectiveCwd,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
};

const readAllGitRemotes = () => {
  try {
    const out = execFileSync(
      "git",
      ["config", "--get-regexp", "^remote\\\\.[^.]+\\\\.(url|pushurl)$"],
      {
        cwd: effectiveCwd,
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const urls = [];
    for (const rawLine of out.split(/\\r?\\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const spaceIdx = line.search(/\\s/);
      if (spaceIdx <= 0) continue;
      const url = line.slice(spaceIdx + 1).trim();
      if (url) urls.push(url);
    }
    return urls;
  } catch {
    return [];
  }
};

const parsedHost = hostArg ? parseHostSpec(hostArg) : null;
const envRepoArg = (process.env.GITEA_CLI_REPO || "").trim();
const effectiveRepoSpec = repoArg || envRepoArg;
const parsedRepo = effectiveRepoSpec ? parseRepoArg(effectiveRepoSpec) : null;
if (effectiveRepoSpec && (!parsedRepo || !parsedRepo.repoSlug)) {
  failWithPrompt(
    "INVALID_REPO_SLUG",
    "传入的 Gitea 仓库参数（--repo / GITEA_CLI_REPO）格式非法，已按 fail-closed 策略拒绝执行。",
  );
}

let parsedRemote = null;
if (remoteNameArg) {
  const explicitRemoteUrl = readGitRemote(remoteNameArg);
  parsedRemote = explicitRemoteUrl ? parseRemoteUrl(explicitRemoteUrl) : null;
  if (!parsedRemote) {
    failWithPrompt(
      "INVALID_REMOTE",
      \`无法解析指定的 Git remote（--remote \${remoteNameArg}），已按 fail-closed 策略拒绝执行。\`,
    );
  }
} else {
  const originUrl = readGitRemote("origin");
  const originParsed = originUrl ? parseRemoteUrl(originUrl) : null;
  const targetBareHost = parsedHost ? normalizeBareHost(parsedHost.host) : null;
  const matchesTargetStrictHost = (candidate) => {
    if (!candidate || !candidate.host) return false;
    const bare = normalizeBareHost(candidate.host);
    if (!strictHostSet.has(bare)) return false;
    if (targetBareHost && bare !== targetBareHost) return false;
    return Boolean(candidate.repoSlug);
  };
  if (matchesTargetStrictHost(originParsed)) {
    parsedRemote = originParsed;
  } else {
    const uniqueStrictMatches = new Map();
    for (const candidateUrl of readAllGitRemotes()) {
      const candidateParsed = parseRemoteUrl(candidateUrl);
      if (!matchesTargetStrictHost(candidateParsed)) continue;
      const dedupeKey = \`\${normalizeBareHost(candidateParsed.host)}|\${candidateParsed.repoSlug}\`;
      if (!uniqueStrictMatches.has(dedupeKey)) {
        uniqueStrictMatches.set(dedupeKey, candidateParsed);
      }
    }
    if (uniqueStrictMatches.size === 1) {
      parsedRemote = uniqueStrictMatches.values().next().value || null;
    } else if (uniqueStrictMatches.size === 0) {
      parsedRemote = originParsed;
    } else {
      parsedRemote = null;
    }
  }
}

const resolvedHost =
  (parsedHost && parsedHost.host) ||
  (parsedRepo && parsedRepo.host) ||
  (parsedRemote && parsedRemote.host) ||
  defaultHost;

const resolvedInstanceUrl =
  (parsedHost && parsedHost.instanceUrl) ||
  (parsedRepo && parsedRepo.instanceUrl) ||
  (parsedRemote && parsedRemote.host === resolvedHost ? parsedRemote.instanceUrl : null) ||
  \`https://\${resolvedHost}\`;

const resolvedRepoSlug =
  (parsedRepo && parsedRepo.repoSlug) ||
  (parsedRemote && parsedRemote.repoSlug) ||
  "";

const sockPath = (process.env.TEAM_COLLAB_CRED_SOCK || "").trim();
const ipcToken = (process.env.TEAM_COLLAB_CRED_IPC_TOKEN || "").trim();

if (!sockPath || !ipcToken) {
  failWithPrompt(
    "MISSING_SESSION_IPC",
    "当前会话未注入 Gitea UDS IPC 环境变量（TEAM_COLLAB_CRED_SOCK / TEAM_COLLAB_CRED_IPC_TOKEN）。常见原因：会话未归属到已认领成员、属于定时任务/无人值守或未在已认领 Gitea 工作区打开（如 Bot 数据目录），或创建于插件重载之前（请在重载后新建/重启会话）。注意：这与「尚未完成本人 Hub JWT 租约审批」不同，当前尚未连接到凭证 socket。",
  );
}

const resolveRealCliBinary = () => {
  if (explicitRealBin) {
    return explicitRealBin;
  }
  const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const fallbacks = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  const selfDir = path.dirname(path.resolve(process.argv[1] || ""));
  const dataRoot = path.dirname(selfDir);
  const shimsRoot = path.resolve(dataRoot, "shims");
  for (const dir of [...pathEntries, ...fallbacks]) {
    const resolvedDir = path.resolve(dir);
    if (resolvedDir === shimsRoot || resolvedDir.startsWith(shimsRoot + path.sep)) {
      continue;
    }
    const candidate = path.join(dir, cliName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // keep scanning
    }
  }
  return null;
};

const reqPayload = {
  ipcToken,
  kind: "gitea_cli",
  host: resolvedHost,
  ...(resolvedRepoSlug ? { repoSlug: resolvedRepoSlug } : {}),
  cwd: effectiveCwd,
};

const socket = net.createConnection(sockPath);
const chunks = [];
let settled = false;

const finishError = (code, message, approvalUrl) => {
  if (settled) return;
  settled = true;
  socket.destroy();
  failWithPrompt(code, message, approvalUrl);
};

socket.setTimeout(10_000, () => {
  finishError("REQUEST_TIMEOUT", "连接本地 Team Collab Gitea UDS 凭证服务超时，请稍后重试。");
});

socket.on("error", (err) => {
  const detail = err && typeof err.message === "string" ? err.message : "connection failed";
  finishError(
    "UDS_CONNECT_ERROR",
    \`无法连接本地 Team Collab Gitea UDS 凭证服务（\${detail}）。请确认 Paseo Daemon 正在运行并重新打开会话。\`,
  );
});

socket.on("connect", () => {
  socket.write(\`\${JSON.stringify(reqPayload)}\\n\`);
});

const handleResponseLine = (line) => {
  if (settled) return;
  settled = true;
  socket.end();

  let resp = null;
  try {
    resp = JSON.parse(line);
  } catch {
    failWithPrompt("INVALID_RESPONSE", "本地 Gitea UDS 凭证服务返回了非法响应。");
  }

  if (
    !resp ||
    resp.ok !== true ||
    typeof resp.token !== "string" ||
    resp.token.length === 0 ||
    /[\\r\\n\\0]/.test(resp.token)
  ) {
    failWithPrompt(
      (resp && typeof resp.code === "string" && resp.code) || "LEASE_DENIED",
      (resp && typeof resp.message === "string" && resp.message) ||
        "Gitea 短期租约校验失败，请检查本人 Hub 租约状态后重试。",
      resp && typeof resp.approvalUrl === "string" ? resp.approvalUrl : undefined,
    );
  }

  const realBin = resolveRealCliBinary();
  if (!realBin) {
    process.stderr.write(\`\${cliName} CLI binary not found on host\\n\`);
    process.exit(127);
  }

  const isolatedDir = emptyXdgDir || path.join(path.dirname(path.dirname(path.resolve(process.argv[1]))), "xdg-empty");
  try {
    fs.mkdirSync(isolatedDir, { recursive: true, mode: 0o700 });
  } catch {
    // best-effort
  }

  const childEnv = { ...process.env };
  for (const key of [
    "GITEA_TOKEN",
    "GITEA_CLI_TOKEN",
    "TEA_TOKEN",
    "TEA_CONFIG",
    "XDG_CONFIG_HOME",
    "GITEA_CLI_CONFIG_DIR",
    "GITEA_CLI_DATA_DIR",
    "GITEA_CLI_REPO",
    "GITEA_INSTANCE_URL",
    "GITEA_SERVER_URL",
    "GITEA_INSTANCE_INSECURE",
    "GITEA_INSTANCE_SSH_HOST",
    "GITEA_CLI_HOST",
    "GITEA_CLI_USER",
    "TEAM_COLLAB_CRED_IPC_TOKEN",
    "TEAM_COLLAB_CRED_SOCK",
  ]) {
    delete childEnv[key];
  }
  childEnv.XDG_CONFIG_HOME = isolatedDir;
  childEnv.GITEA_CLI_CONFIG_DIR = isolatedDir;
  childEnv.GITEA_TOKEN = resp.token;
  childEnv.GITEA_INSTANCE_URL = resolvedInstanceUrl;

  const child = spawn(realBin, cliArgs, {
    env: childEnv,
    stdio: "inherit",
  });
  child.on("error", (err) => {
    process.stderr.write(\`Failed to execute \${cliName}: \${err.message}\\n\`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
};

socket.on("data", (chunk) => {
  if (settled) return;
  const nl = chunk.indexOf(0x0a);
  if (nl >= 0) {
    chunks.push(chunk.subarray(0, nl));
    handleResponseLine(Buffer.concat(chunks).toString("utf8").replace(/\\r$/, ""));
    return;
  }
  chunks.push(chunk);
});

socket.on("end", () => {
  if (settled) return;
  const line = Buffer.concat(chunks).toString("utf8").replace(/\\r$/, "");
  if (!line) {
    finishError("EMPTY_RESPONSE", "本地 Gitea UDS 凭证服务提前关闭了连接。");
    return;
  }
  handleResponseLine(line);
});
`;

export function parseSshOriginRemote(remoteUrl: string): {
  user: string;
  host: string;
  port?: string;
} | null {
  const trimmed = remoteUrl.trim();
  const scpMatch = trimmed.match(/^(?:([^@:/\s]+)@)?([^:/\s]+):(?![/])(.+)$/);
  if (scpMatch && !trimmed.includes("://")) {
    return {
      user: scpMatch[1] || "git",
      host: scpMatch[2].toLowerCase(),
    };
  }
  const sshUrlMatch = trimmed.match(/^ssh:\/\/(?:([^@/\s]+)@)?([^:/\s]+)(?::(\d+))?\/(.+)$/i);
  if (sshUrlMatch) {
    return {
      user: sshUrlMatch[1] || "git",
      host: sshUrlMatch[2].toLowerCase(),
      port: sshUrlMatch[3],
    };
  }
  return null;
}

export interface GitConfiguratorOptions {
  secretStore: SecretStore;
  hostGtConfigDirs?: string[];
  hostTeaConfigPaths?: string[];
  realGtBin?: string;
  realTeaBin?: string;
  giteaStrictHosts?: readonly string[];
}

interface GitRunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

function isUnsetOk(res: GitRunResult): boolean {
  // git config --unset-all exits with 5 when the key does not exist
  return res.ok || res.code === 5;
}

const GIT_INSPECT_CACHE_TTL_MS = 10_000;
const MAX_GIT_INSPECT_CACHE_SIZE = 512;

interface CachedGitInspection {
  expiresAt: number;
  headPath: string | null;
  headMtimeMs: number | null;
  inspection: GitDirectoryInspection;
}

interface CachedRemoteUrls {
  commonConfigPath: string;
  commonStatKey: string | null;
  worktreeConfigPath: string | null;
  worktreeStatKey: string | null;
  urls: string[];
}

function readMtimeMs(filePath: string | null): number | null {
  if (!filePath) return null;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

function readFileStatKey(filePath: string | null): string | null {
  if (!filePath) return null;
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

export class GitConfigurator {
  private readonly secretStore: SecretStore;
  private readonly hostGtConfigDirs: string[];
  private readonly hostTeaConfigPaths: string[];
  private readonly explicitRealGtBin?: string;
  private readonly explicitRealTeaBin?: string;
  private readonly giteaStrictHosts: ReadonlySet<string>;
  private readonly inspectCache = new Map<string, CachedGitInspection>();
  private readonly inFlightInspections = new Map<string, Promise<GitDirectoryInspection>>();
  private readonly remoteUrlsCache = new Map<string, CachedRemoteUrls>();
  private readonly inFlightRemoteUrls = new Map<string, Promise<string[]>>();
  private globalInspectGen = 0;
  private inspectKeyGenSeq = 0;
  private readonly inspectGenByKey = new Map<string, number>();

  constructor(options: GitConfiguratorOptions) {
    this.secretStore = options.secretStore;
    this.explicitRealGtBin = options.realGtBin;
    this.explicitRealTeaBin = options.realTeaBin;
    const isIsolatedTeaOnly =
      options.hostTeaConfigPaths !== undefined && options.hostGtConfigDirs === undefined;
    const isIsolatedGtOnly =
      options.hostGtConfigDirs !== undefined && options.hostTeaConfigPaths === undefined;
    this.hostGtConfigDirs =
      options.hostGtConfigDirs ??
      (isIsolatedTeaOnly
        ? []
        : getDefaultHostGtConfigDirs(process.env, os.homedir(), this.secretStore.dataDir));
    this.hostTeaConfigPaths =
      options.hostTeaConfigPaths ?? (isIsolatedGtOnly ? [] : getDefaultHostTeaConfigPaths());
    const normalizedStrictHosts = (options.giteaStrictHosts ?? [DEFAULT_GITEA_CRED_STRICT_HOST])
      .map((h) => h.trim().toLowerCase().replace(/:\d+$/, ""))
      .filter(Boolean);
    this.giteaStrictHosts = new Set(
      normalizedStrictHosts.length > 0 ? normalizedStrictHosts : [DEFAULT_GITEA_CRED_STRICT_HOST],
    );
  }

  invalidateInspectCache(cwd?: string): void {
    if (!cwd) {
      this.globalInspectGen += 1;
      this.inspectCache.clear();
      this.inspectGenByKey.clear();
      this.inFlightInspections.clear();
      this.remoteUrlsCache.clear();
      this.inFlightRemoteUrls.clear();
      return;
    }
    const resolved = safeRealpath(cwd);
    this.inspectCache.delete(cwd);
    this.inspectCache.delete(resolved);
    this.inFlightInspections.delete(resolved);
    this.remoteUrlsCache.delete(cwd);
    this.remoteUrlsCache.delete(resolved);
    this.inFlightRemoteUrls.delete(resolved);
    this.inspectKeyGenSeq += 1;
    this.inspectGenByKey.set(resolved, this.inspectKeyGenSeq);
  }

  private async runGit(cwd: string, args: string[]): Promise<GitRunResult> {
    try {
      const { stdout, stderr } = await execFileAsync("git", args, {
        cwd,
        timeout: 5_000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
      });
      return { ok: true, code: 0, stdout: stdout.trim(), stderr: stderr.trim() };
    } catch (error) {
      const err = error as { code?: unknown; stdout?: string; stderr?: string };
      return {
        ok: false,
        code: typeof err?.code === "number" ? err.code : null,
        stdout: typeof err?.stdout === "string" ? err.stdout.trim() : "",
        stderr: typeof err?.stderr === "string" ? err.stderr.trim() : "",
      };
    }
  }

  async inspectGitDirectory(cwd: string): Promise<GitDirectoryInspection> {
    const empty: GitDirectoryInspection = {
      isGitRepo: false,
      isWorktree: false,
      hasCommits: false,
      gitDir: null,
      gitCommonDir: null,
      currentBranch: null,
    };
    if (!cwd) return empty;
    const cacheKey = safeRealpath(cwd);
    const now = Date.now();
    const cached = this.inspectCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      if (!cached.inspection.isGitRepo) {
        return cached.inspection;
      }
      if (
        cached.inspection.hasCommits &&
        cached.headMtimeMs !== null &&
        readMtimeMs(cached.headPath) === cached.headMtimeMs
      ) {
        return cached.inspection;
      }
    }

    const inFlight = this.inFlightInspections.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const startGlobalGen = this.globalInspectGen;
    const startKeyGen = this.inspectGenByKey.get(cacheKey) ?? 0;

    const run = this.inspectGitDirectoryUncached(cwd, empty).then((inspection) => {
      const currentKeyGen = this.inspectGenByKey.get(cacheKey) ?? 0;
      if (this.globalInspectGen === startGlobalGen && currentKeyGen === startKeyGen) {
        if (this.inspectCache.size >= MAX_GIT_INSPECT_CACHE_SIZE) {
          const oldestKey = this.inspectCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.inspectCache.delete(oldestKey);
          }
        }
        const headPath = inspection.gitDir ? path.join(inspection.gitDir, "HEAD") : null;
        this.inspectCache.set(cacheKey, {
          expiresAt: Date.now() + GIT_INSPECT_CACHE_TTL_MS,
          headPath,
          headMtimeMs: readMtimeMs(headPath),
          inspection,
        });
      }
      return inspection;
    });

    const tracked = run.finally(() => {
      if (this.inFlightInspections.get(cacheKey) === tracked) {
        this.inFlightInspections.delete(cacheKey);
      }
    });
    this.inFlightInspections.set(cacheKey, tracked);
    return tracked;
  }

  private async inspectGitDirectoryUncached(
    cwd: string,
    empty: GitDirectoryInspection,
  ): Promise<GitDirectoryInspection> {
    try {
      if (!fs.statSync(cwd).isDirectory()) {
        return empty;
      }
    } catch {
      return empty;
    }

    const revParse = await this.runGit(cwd, [
      "rev-parse",
      "--is-bare-repository",
      "--git-dir",
      "--git-common-dir",
    ]);
    if (!revParse.ok) {
      return empty;
    }
    const lines = revParse.stdout.split(/\r?\n/).map((s) => s.trim());
    if (lines.length < 3 || lines[0] === "true") {
      return empty;
    }
    const resolvedGitDir = safeRealpath(path.resolve(cwd, lines[1]));
    const resolvedCommonDir = safeRealpath(path.resolve(cwd, lines[2]));
    const isWorktree = resolvedGitDir !== resolvedCommonDir;

    const [headCheck, branchRes] = await Promise.all([
      this.runGit(cwd, ["rev-parse", "--verify", "HEAD"]),
      this.runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    ]);

    return {
      isGitRepo: true,
      isWorktree,
      hasCommits: headCheck.ok,
      gitDir: resolvedGitDir,
      gitCommonDir: resolvedCommonDir,
      currentBranch: branchRes.ok && branchRes.stdout ? branchRes.stdout : null,
    };
  }

  async detectServerHintFromRepo(cwd: string): Promise<DetectedServerHint | null> {
    if (!cwd) return null;
    const originRes = await this.runGit(cwd, ["config", "--get", "remote.origin.url"]);
    if (!originRes.ok || !originRes.stdout) {
      return null;
    }
    return inferServerHintFromRemoteUrl(originRes.stdout);
  }

  async listRemoteUrls(cwd: string): Promise<string[]> {
    if (!cwd) return [];
    const info = await this.inspectGitDirectory(cwd);
    if (!info.isGitRepo || !info.gitCommonDir) {
      return [];
    }
    const cacheKey = safeRealpath(cwd);
    const commonConfigPath = path.join(info.gitCommonDir, "config");
    const worktreeConfigPath =
      info.isWorktree && info.gitDir ? path.join(info.gitDir, "config.worktree") : null;
    const commonStatKey = readFileStatKey(commonConfigPath);
    const worktreeStatKey = readFileStatKey(worktreeConfigPath);

    const cached = this.remoteUrlsCache.get(cacheKey);
    if (
      cached &&
      cached.commonConfigPath === commonConfigPath &&
      cached.commonStatKey === commonStatKey &&
      cached.worktreeConfigPath === worktreeConfigPath &&
      cached.worktreeStatKey === worktreeStatKey
    ) {
      return [...cached.urls];
    }

    const inFlight = this.inFlightRemoteUrls.get(cacheKey);
    if (inFlight) {
      return inFlight.then((urls) => [...urls]);
    }

    const startGlobalGen = this.globalInspectGen;
    const startKeyGen = this.inspectGenByKey.get(cacheKey) ?? 0;

    const run = this.runGit(cwd, ["config", "--get-regexp", "^remote\\..+\\.(url|pushurl)$"]).then(
      (res) => {
        const seen = new Set<string>();
        const urls: string[] = [];
        if (res.ok && res.stdout) {
          for (const line of res.stdout.split(/\r?\n/)) {
            const match = /^\S+\s+(.+)$/.exec(line.trim());
            const url = match?.[1]?.trim();
            if (url && !seen.has(url)) {
              seen.add(url);
              urls.push(url);
            }
          }
        }
        const currentKeyGen = this.inspectGenByKey.get(cacheKey) ?? 0;
        if (this.globalInspectGen === startGlobalGen && currentKeyGen === startKeyGen) {
          if (this.remoteUrlsCache.size >= MAX_GIT_INSPECT_CACHE_SIZE) {
            const oldestKey = this.remoteUrlsCache.keys().next().value;
            if (oldestKey !== undefined) {
              this.remoteUrlsCache.delete(oldestKey);
            }
          }
          this.remoteUrlsCache.set(cacheKey, {
            commonConfigPath,
            commonStatKey,
            worktreeConfigPath,
            worktreeStatKey,
            urls,
          });
        }
        return urls;
      },
    );

    const tracked = run.finally(() => {
      if (this.inFlightRemoteUrls.get(cacheKey) === tracked) {
        this.inFlightRemoteUrls.delete(cacheKey);
      }
    });
    this.inFlightRemoteUrls.set(cacheKey, tracked);
    return tracked.then((urls) => [...urls]);
  }

  async resolveRepoOriginHost(cwd: string): Promise<string | null> {
    if (!cwd) return null;
    const originRes = await this.runGit(cwd, ["config", "--get", "remote.origin.url"]);
    if (!originRes.ok || !originRes.stdout) {
      return null;
    }
    return this.extractHostnameFromRemoteUrl(originRes.stdout);
  }

  extractHostnameFromRemoteUrl(remoteUrl: string): string | null {
    const parsedHttp = parseGiteaEndpoint(remoteUrl);
    if (parsedHttp) {
      return parsedHttp.hostname;
    }
    const parsedSsh = parseSshOriginRemote(remoteUrl);
    if (parsedSsh) {
      return parsedSsh.host;
    }
    return null;
  }

  async readWorktreeIdentity(cwd: string): Promise<WorktreeGitIdentity> {
    const empty: WorktreeGitIdentity = {
      isGitRepo: false,
      isWorktree: false,
      worktreeConfigEnabled: false,
      worktreeUserName: null,
      worktreeUserEmail: null,
      effectiveUserName: null,
      effectiveUserEmail: null,
    };
    if (!cwd) return empty;
    const info = await this.inspectGitDirectory(cwd);
    if (!info.isGitRepo) {
      return empty;
    }
    const [extRes, wtNameRes, wtEmailRes, effNameRes, effEmailRes] = await Promise.all([
      this.runGit(cwd, ["config", "--bool", "--get", "extensions.worktreeConfig"]),
      this.runGit(cwd, ["config", "--worktree", "--get", "user.name"]),
      this.runGit(cwd, ["config", "--worktree", "--get", "user.email"]),
      this.runGit(cwd, ["config", "--get", "user.name"]),
      this.runGit(cwd, ["config", "--get", "user.email"]),
    ]);
    const worktreeConfigEnabled = extRes.ok && extRes.stdout === "true";
    const trimOrNull = (res: { ok: boolean; stdout: string }): string | null =>
      res.ok && res.stdout.trim().length > 0 ? res.stdout.trim() : null;
    return {
      isGitRepo: true,
      isWorktree: info.isWorktree,
      worktreeConfigEnabled,
      worktreeUserName: worktreeConfigEnabled ? trimOrNull(wtNameRes) : null,
      worktreeUserEmail: worktreeConfigEnabled ? trimOrNull(wtEmailRes) : null,
      effectiveUserName: trimOrNull(effNameRes),
      effectiveUserEmail: trimOrNull(effEmailRes),
    };
  }

  private resolveEntryEndpoint(entry: PlatformCredentialRecord): ParsedGiteaEndpoint | null {
    if (entry.provider === "github") {
      return parseGiteaEndpoint(entry.serverUrl || "https://github.com");
    }
    const effective = this.resolveEffectiveGiteaUrl(entry.serverUrl, entry.provider);
    return parseGiteaEndpoint(effective);
  }

  private isGitHubEntry(entry: PlatformCredentialRecord): boolean {
    if (entry.provider === "github") {
      return true;
    }
    const parsed = this.resolveEntryEndpoint(entry);
    return isGitHubHostname(parsed?.hostname);
  }

  resolveSshKeyForHost(
    member: TeamMemberProfile,
    secrets: MemberSecretRecord | null,
    targetHostname: string | null,
  ): string | null {
    const platforms = resolveEffectivePlatformCredentials(secrets, member);
    const normalizedTarget = targetHostname?.toLowerCase() ?? null;

    if (normalizedTarget && platforms.length > 0) {
      const hostMatches = platforms.filter((entry) => {
        const parsed = this.resolveEntryEndpoint(entry);
        return (
          parsed !== null &&
          (parsed.hostname === normalizedTarget ||
            (entry.provider === "github" &&
              parsed.hostname === "github.com" &&
              normalizedTarget.endsWith(".github.com")))
        );
      });
      if (hostMatches.length > 0) {
        const matchedWithSsh = hostMatches.find((e) => Boolean(e.sshKeyPath));
        return matchedWithSsh?.sshKeyPath ?? null;
      }
      // Unconfigured remote host: only apply a truly unscoped SSH key whose endpoint cannot be resolved to another host
      const unscopedSsh = platforms.find(
        (e) => this.resolveEntryEndpoint(e) === null && Boolean(e.sshKeyPath),
      );
      return unscopedSsh?.sshKeyPath ?? null;
    }

    const firstWithSsh = platforms.find((e) => Boolean(e.sshKeyPath));
    return firstWithSsh?.sshKeyPath ?? secrets?.sshKeyPath ?? null;
  }

  resolveEffectiveGiteaUrl(
    explicitGiteaUrl?: string | null,
    gitProvider: GitProviderKind = "gitea",
  ): string | null {
    const explicitParsed = parseGiteaEndpoint(explicitGiteaUrl);
    if (explicitParsed) {
      return explicitParsed.baseUrl;
    }
    if (gitProvider === "gitlab") {
      return "https://gitlab.com";
    }
    if (gitProvider !== "gitea") {
      return null;
    }
    for (const candidateDir of this.hostGtConfigDirs) {
      try {
        if (!fs.existsSync(candidateDir) || !fs.statSync(candidateDir).isDirectory()) {
          continue;
        }
        const configPath = path.join(candidateDir, "config.yml");
        if (fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
          const defaultHost = parseGtConfigDefaultHost(fs.readFileSync(configPath, "utf8"));
          if (defaultHost) {
            return defaultHost;
          }
        }
        const hostsPath = path.join(candidateDir, "hosts.yml");
        if (fs.existsSync(hostsPath) && fs.statSync(hostsPath).isFile()) {
          const logins = parseGtHostsFromYaml(fs.readFileSync(hostsPath, "utf8"), {
            configDir: candidateDir,
          });
          const preferred =
            logins.find((entry) => entry.isDefault && entry.giteaUrl) ??
            logins.find((entry) => Boolean(entry.giteaUrl));
          if (preferred?.giteaUrl) {
            return preferred.giteaUrl;
          }
        }
      } catch {
        // Ignore unreadable host gt config
      }
    }
    for (const candidatePath of this.hostTeaConfigPaths) {
      try {
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
          const content = fs.readFileSync(candidatePath, "utf8");
          const extracted = extractDefaultGiteaUrlFromTeaYaml(content);
          if (extracted) {
            return extracted;
          }
        }
      } catch {
        // Ignore unreadable host tea config
      }
    }
    return null;
  }

  private resolveRealBinary(
    binName: "gt" | "tea",
    excludeShimDir: string,
    explicitBin?: string,
  ): string | null {
    if (explicitBin) {
      return explicitBin;
    }
    const normalizedExclude = safeRealpath(excludeShimDir);
    const shimsRoot = safeRealpath(path.join(this.secretStore.dataDir, "shims"));
    const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    const fallbackCandidates = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
    for (const dir of [...pathEntries, ...fallbackCandidates]) {
      const resolvedDir = safeRealpath(dir);
      if (resolvedDir === normalizedExclude || resolvedDir.startsWith(shimsRoot + path.sep)) {
        continue;
      }
      const binPath = path.join(dir, binName);
      try {
        fs.accessSync(binPath, fs.constants.X_OK);
        if (fs.statSync(binPath).isFile()) {
          return binPath;
        }
      } catch {
        // Continue scanning PATH
      }
    }
    return null;
  }

  private isGiteaStrictHost(hostname?: string | null): boolean {
    if (!hostname) return false;
    const bare = hostname.trim().toLowerCase().replace(/:\d+$/, "");
    return this.giteaStrictHosts.has(bare);
  }

  ensureStaticUdsHelpers(): {
    gitCredUdsPath: string;
    giteaCliUdsPath: string;
    emptyXdgDir: string;
    zdotdir: string;
  } {
    const dataRoot = this.secretStore.dataDir;
    const binDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "bin"));
    const gitCredUdsPath = assertSubpathInsideDataDir(
      dataRoot,
      path.join(binDir, "git-cred-uds.mjs"),
    );
    const giteaCliUdsPath = assertSubpathInsideDataDir(
      dataRoot,
      path.join(binDir, "gitea-cli-uds.mjs"),
    );
    const emptyXdgDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "xdg-empty"));
    const zdotdir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "zdotdir"));

    ensurePrivateDir(binDir);
    ensurePrivateDir(emptyXdgDir);
    ensurePrivateDir(zdotdir);
    writeFileAtomicSecure(gitCredUdsPath, GIT_CRED_UDS_MJS_SOURCE, 0o700);
    writeFileAtomicSecure(giteaCliUdsPath, GITEA_CLI_UDS_MJS_SOURCE, 0o700);
    for (const rcName of [".zshenv", ".zprofile", ".zshrc", ".zlogin"] as const) {
      const rcPath = assertSubpathInsideDataDir(dataRoot, path.join(zdotdir, rcName));
      writeFileAtomicSecure(rcPath, buildZshShimWrapper(rcName), 0o600);
    }

    return { gitCredUdsPath, giteaCliUdsPath, emptyXdgDir, zdotdir };
  }

  ensureMemberShims(
    member: TeamMemberProfile,
    _secrets: MemberSecretRecord | null,
  ): MemberShimPaths {
    const memberId = TeamMemberIdSchema.parse(member.id);
    const dataRoot = this.secretStore.dataDir;

    const binDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "bin"));
    const legacyCredScriptPath = assertSubpathInsideDataDir(
      dataRoot,
      path.join(binDir, `cred-${memberId}.sh`),
    );
    const xdgMemberDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "xdg", memberId));
    const gtConfigDir = assertSubpathInsideDataDir(dataRoot, path.join(xdgMemberDir, "gitea-cli"));
    const gtCredDir = assertSubpathInsideDataDir(dataRoot, path.join(gtConfigDir, "credentials"));
    const gtConfigPath = assertSubpathInsideDataDir(dataRoot, path.join(gtConfigDir, "config.yml"));
    const gtHostsPath = assertSubpathInsideDataDir(dataRoot, path.join(gtConfigDir, "hosts.yml"));
    const teaConfigPath = assertSubpathInsideDataDir(
      dataRoot,
      path.join(xdgMemberDir, "tea", "config.yml"),
    );
    const cliShimDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "shims", memberId));
    const gtShimBin = assertSubpathInsideDataDir(dataRoot, path.join(cliShimDir, "gt"));
    const teaShimBin = assertSubpathInsideDataDir(dataRoot, path.join(cliShimDir, "tea"));

    // Strictly remove any legacy plaintext credential files for this member (never following symlinks)
    let realDataRoot: string | null = null;
    try {
      const rootStat = fs.lstatSync(dataRoot);
      if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        realDataRoot = fs.realpathSync(dataRoot);
      }
    } catch {
      realDataRoot = null;
    }
    const safeRemoveLegacyFile = (filePath: string) => {
      if (
        realDataRoot &&
        isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, filePath, "file")
      ) {
        fs.rmSync(filePath, { force: true });
      }
    };
    safeRemoveLegacyFile(legacyCredScriptPath);
    if (
      realDataRoot &&
      isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, xdgMemberDir, "dir") &&
      isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, gtConfigDir, "dir")
    ) {
      if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, gtCredDir, "dir")) {
        try {
          for (const name of fs.readdirSync(gtCredDir)) {
            if (name.endsWith(".json")) {
              safeRemoveLegacyFile(path.join(gtCredDir, name));
            }
          }
        } catch {
          // Ignore cleanup failure on missing directory
        }
      }
      safeRemoveLegacyFile(gtConfigPath);
      safeRemoveLegacyFile(gtHostsPath);
    }
    if (
      realDataRoot &&
      isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, xdgMemberDir, "dir") &&
      isSafeNonSymlinkEntryInsideDataDir(
        dataRoot,
        realDataRoot,
        path.join(xdgMemberDir, "tea"),
        "dir",
      )
    ) {
      safeRemoveLegacyFile(teaConfigPath);
    }

    // Preserve isolated empty XDG directory for this member (zero plaintext tokens)
    ensurePrivateDir(xdgMemberDir);

    // Maintain static secret-free UDS helpers and per-member gt/tea shims
    const { gitCredUdsPath, giteaCliUdsPath, emptyXdgDir, zdotdir } = this.ensureStaticUdsHelpers();

    ensurePrivateDir(cliShimDir);
    const realGt = this.resolveRealBinary("gt", cliShimDir, this.explicitRealGtBin) ?? "";
    const realTea = this.resolveRealBinary("tea", cliShimDir, this.explicitRealTeaBin) ?? "";

    const gtShimScript = [
      "#!/bin/sh",
      `exec ${shellQuoteSingle(process.execPath)} ${shellQuoteSingle(giteaCliUdsPath)} 'gt' ${shellQuoteSingle(realGt)} ${shellQuoteSingle(emptyXdgDir)} "$@"`,
      "",
    ].join("\n");
    writeFileAtomicSecure(gtShimBin, gtShimScript, 0o700);

    const teaShimScript = [
      "#!/bin/sh",
      `exec ${shellQuoteSingle(process.execPath)} ${shellQuoteSingle(giteaCliUdsPath)} 'tea' ${shellQuoteSingle(realTea)} ${shellQuoteSingle(emptyXdgDir)} "$@"`,
      "",
    ].join("\n");
    writeFileAtomicSecure(teaShimBin, teaShimScript, 0o700);

    return {
      credentialScriptPath: gitCredUdsPath,
      cliShimDir,
      gtShimBin,
      gtConfigDir: null,
      teaShimDir: cliShimDir,
      teaConfigPath: null,
      zdotdir,
    };
  }

  removeMemberShims(memberIdRaw: string): void {
    const memberId = TeamMemberIdSchema.parse(memberIdRaw);
    const dataRoot = this.secretStore.dataDir;
    const credScriptPath = assertSubpathInsideDataDir(
      dataRoot,
      path.join(dataRoot, "bin", `cred-${memberId}.sh`),
    );
    const xdgMemberDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "xdg", memberId));
    const teaShimDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "shims", memberId));
    fs.rmSync(credScriptPath, { force: true });
    fs.rmSync(xdgMemberDir, { recursive: true, force: true });
    fs.rmSync(teaShimDir, { recursive: true, force: true });
  }

  /**
   * Scans plugin `dataDir` and removes legacy plaintext Gitea credential files:
   * - `bin/cred-*.sh` and `bin/cred-helper.mjs` (never touches `git-cred-uds.mjs` or `gitea-cli-uds.mjs`)
   * - `xdg/<memberId>/gitea-cli/credentials/*.json`
   * - `xdg/<memberId>/gitea-cli/{config.yml,hosts.yml}`
   * - `xdg/<memberId>/tea/config.yml`
   *
   * Note: `cred-*.sh` was never used for GitHub (GitHub uses native SSH + `GH_TOKEN`/`gh`),
   * so removing `bin/cred-*.sh` never affects GitHub credentials.
   * Returns sanitized relative paths only (zero token/key material).
   */
  cleanupLegacyDataDirArtifacts(): LegacyDataDirCleanupResult {
    const dataRoot = this.secretStore.dataDir;
    const removedCredScripts: string[] = [];
    const removedGtCredentialFiles: string[] = [];
    const removedGtConfigFiles: string[] = [];
    const removedTeaConfigFiles: string[] = [];

    let realDataRoot: string;
    try {
      const rootStat = fs.lstatSync(dataRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return {
          removedCredScripts,
          removedGtCredentialFiles,
          removedGtConfigFiles,
          removedTeaConfigFiles,
          totalRemoved: 0,
        };
      }
      realDataRoot = fs.realpathSync(dataRoot);
    } catch {
      return {
        removedCredScripts,
        removedGtCredentialFiles,
        removedGtConfigFiles,
        removedTeaConfigFiles,
        totalRemoved: 0,
      };
    }

    const binDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "bin"));
    if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, binDir, "dir")) {
      try {
        for (const name of fs.readdirSync(binDir).sort()) {
          if (/^cred-.+\.sh$/.test(name) || name === "cred-helper.mjs") {
            const target = assertSubpathInsideDataDir(dataRoot, path.join(binDir, name));
            if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, target, "file")) {
              fs.rmSync(target, { force: true });
              removedCredScripts.push(`bin/${name}`);
            }
          }
        }
      } catch {
        // Ignore unreadable bin directory
      }
    }

    const xdgRoot = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "xdg"));
    if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, xdgRoot, "dir")) {
      try {
        for (const memberEntry of fs.readdirSync(xdgRoot).sort()) {
          const memberDir = assertSubpathInsideDataDir(dataRoot, path.join(xdgRoot, memberEntry));
          if (!isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, memberDir, "dir")) {
            continue;
          }

          const gtConfigDir = assertSubpathInsideDataDir(
            dataRoot,
            path.join(memberDir, "gitea-cli"),
          );
          if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, gtConfigDir, "dir")) {
            const gtCredDir = assertSubpathInsideDataDir(
              dataRoot,
              path.join(gtConfigDir, "credentials"),
            );
            if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, gtCredDir, "dir")) {
              try {
                for (const credFile of fs.readdirSync(gtCredDir).sort()) {
                  if (!credFile.endsWith(".json")) continue;
                  const fullPath = assertSubpathInsideDataDir(
                    dataRoot,
                    path.join(gtCredDir, credFile),
                  );
                  if (
                    isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, fullPath, "file")
                  ) {
                    fs.rmSync(fullPath, { force: true });
                    removedGtCredentialFiles.push(
                      `xdg/${memberEntry}/gitea-cli/credentials/${credFile}`,
                    );
                  }
                }
              } catch {
                // Ignore unreadable credentials directory
              }
            }

            for (const cfgName of ["config.yml", "hosts.yml"] as const) {
              const cfgPath = assertSubpathInsideDataDir(dataRoot, path.join(gtConfigDir, cfgName));
              if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, cfgPath, "file")) {
                fs.rmSync(cfgPath, { force: true });
                removedGtConfigFiles.push(`xdg/${memberEntry}/gitea-cli/${cfgName}`);
              }
            }
          }

          const teaDir = assertSubpathInsideDataDir(dataRoot, path.join(memberDir, "tea"));
          if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, teaDir, "dir")) {
            const teaConfigPath = assertSubpathInsideDataDir(
              dataRoot,
              path.join(teaDir, "config.yml"),
            );
            if (isSafeNonSymlinkEntryInsideDataDir(dataRoot, realDataRoot, teaConfigPath, "file")) {
              fs.rmSync(teaConfigPath, { force: true });
              removedTeaConfigFiles.push(`xdg/${memberEntry}/tea/config.yml`);
            }
          }
        }
      } catch {
        // Ignore unreadable xdg directory
      }
    }

    return {
      removedCredScripts,
      removedGtCredentialFiles,
      removedGtConfigFiles,
      removedTeaConfigFiles,
      totalRemoved:
        removedCredScripts.length +
        removedGtCredentialFiles.length +
        removedGtConfigFiles.length +
        removedTeaConfigFiles.length,
    };
  }

  /**
   * Startup-safe, idempotent cleanup of legacy Gitea worktree configs (`cred-*.sh`,
   * `url.<gitea>.*.(pushInsteadOf|insteadOf)`, and residual Gitea `core.sshCommand`).
   * Strictly ignores GitHub and unrelated repos, and preserves already-migrated PR-4 UDS configs.
   */
  async cleanupLegacyGiteaWorktree(
    cwd: string,
    options?: { configuredGiteaHosts?: readonly string[] },
  ): Promise<LegacyWorktreeCleanupResult> {
    const emptyResult = (
      skippedReason?: LegacyWorktreeCleanupResult["skippedReason"],
    ): LegacyWorktreeCleanupResult => ({
      cwd,
      cleaned: false,
      removedHelperKeys: [],
      removedInsteadOfKeys: [],
      clearedSshCommand: false,
      ...(skippedReason ? { skippedReason } : {}),
    });

    const info = await this.inspectGitDirectory(cwd);
    if (!info.isGitRepo || !info.isWorktree) {
      return emptyResult("not_worktree");
    }

    const extRes = await this.runGit(cwd, [
      "config",
      "--bool",
      "--get",
      "extensions.worktreeConfig",
    ]);
    if (!extRes.ok || extRes.stdout !== "true") {
      return emptyResult("no_worktree_config");
    }

    const targetHosts = new Set<string>(this.giteaStrictHosts);
    for (const rawHost of options?.configuredGiteaHosts ?? []) {
      const bare = rawHost.trim().toLowerCase().replace(/:\d+$/, "");
      if (bare && !isGitHubHostname(bare)) {
        targetHosts.add(bare);
      }
    }

    const remoteUrls = await this.listRemoteUrls(cwd);
    const hasGiteaRemote = remoteUrls.some((remoteUrl) => {
      const host = this.extractHostnameFromRemoteUrl(remoteUrl);
      return Boolean(host && !isGitHubHostname(host) && targetHosts.has(host));
    });

    const removedHelperKeys: string[] = [];
    const removedInsteadOfKeys: string[] = [];
    let clearedSshCommand = false;

    const cleanedLegacyHosts = new Set<string>();
    const udsConfiguredHosts = new Set<string>();
    const scopesToClearUseHttpPath = new Set<string>();

    const credExisting = await this.runGit(cwd, [
      "config",
      "--worktree",
      "--get-regexp",
      "^credential(\\..+)?\\.(helper|usehttppath|useHttpPath)$",
    ]);
    if (credExisting.ok && credExisting.stdout) {
      const entries = parseGitGetRegexpEntries(credExisting.stdout);
      const useHttpPathKeys: Array<{ key: string; scope: string }> = [];

      for (const [key, values] of entries.entries()) {
        const parsed = parseCredentialConfigKey(key);
        if (!parsed) continue;
        if (parsed.scopeHost && isGitHubHostname(parsed.scopeHost)) {
          continue;
        }
        if (parsed.prop === "usehttppath") {
          if (parsed.scope) {
            useHttpPathKeys.push({ key, scope: parsed.scope });
          }
          continue;
        }

        const dataRoot = this.secretStore.dataDir;
        const hasLegacy = values.some((v) => isLegacyCredScriptValue(v, dataRoot));
        const hasUds = values.some((v) => isUdsCredHelperValue(v, dataRoot));
        if (hasUds && parsed.scopeHost && targetHosts.has(parsed.scopeHost)) {
          udsConfiguredHosts.add(parsed.scopeHost);
        }
        if (hasUds && !hasLegacy) {
          continue;
        }

        const isTargetGiteaScope = Boolean(parsed.scopeHost && targetHosts.has(parsed.scopeHost));
        if (hasLegacy && (isTargetGiteaScope || (!parsed.scope && hasGiteaRemote))) {
          const preservedUdsValues = hasUds
            ? values.filter((v) => !isLegacyCredScriptValue(v, dataRoot))
            : [];
          const res = await this.runGit(cwd, ["config", "--worktree", "--unset-all", key]);
          if (isUnsetOk(res)) {
            removedHelperKeys.push(key);
            if (parsed.scopeHost) {
              cleanedLegacyHosts.add(parsed.scopeHost);
            }
            if (hasUds && preservedUdsValues.length > 0) {
              const hasEmptyReset = preservedUdsValues.some((v) => v.trim() === "");
              const toWrite = hasEmptyReset ? preservedUdsValues : ["", ...preservedUdsValues];
              for (let i = 0; i < toWrite.length; i += 1) {
                await this.runGit(
                  cwd,
                  i === 0
                    ? ["config", "--worktree", "--replace-all", key, toWrite[i]]
                    : ["config", "--worktree", "--add", key, toWrite[i]],
                );
              }
            } else if (parsed.scope && !hasUds) {
              scopesToClearUseHttpPath.add(parsed.scope);
            }
          }
        }
      }

      for (const item of useHttpPathKeys) {
        if (scopesToClearUseHttpPath.has(item.scope)) {
          const res = await this.runGit(cwd, ["config", "--worktree", "--unset-all", item.key]);
          if (isUnsetOk(res)) {
            removedHelperKeys.push(item.key);
          }
        }
      }
    }

    const urlExisting = await this.runGit(cwd, [
      "config",
      "--worktree",
      "--get-regexp",
      "^url\\..*\\.(pushinsteadof|pushInsteadOf|insteadof|insteadOf)$",
    ]);
    if (urlExisting.ok && urlExisting.stdout) {
      const entries = parseGitGetRegexpEntries(urlExisting.stdout);
      for (const key of entries.keys()) {
        const parsed = parseUrlInsteadOfConfigKey(key);
        if (!parsed || !parsed.host || isGitHubHostname(parsed.host)) {
          continue;
        }
        const isTargetGiteaHost =
          targetHosts.has(parsed.host) || cleanedLegacyHosts.has(parsed.host);
        if (!isTargetGiteaHost) {
          continue;
        }
        // Always remove legacy pushInsteadOf; remove insteadOf unless active PR-4 UDS helper owns this host
        if (parsed.prop === "pushinsteadof" || !udsConfiguredHosts.has(parsed.host)) {
          const res = await this.runGit(cwd, ["config", "--worktree", "--unset-all", key]);
          if (isUnsetOk(res)) {
            removedInsteadOfKeys.push(key);
          }
        }
      }
    }

    // Clear residual worktree core.sshCommand ONLY on Gitea worktrees; never touch GitHub or unrelated repos
    if (hasGiteaRemote) {
      const sshExisting = await this.runGit(cwd, [
        "config",
        "--worktree",
        "--get",
        "core.sshCommand",
      ]);
      if (sshExisting.ok && sshExisting.stdout) {
        const unsetRes = await this.runGit(cwd, [
          "config",
          "--worktree",
          "--unset-all",
          "core.sshCommand",
        ]);
        if (isUnsetOk(unsetRes)) {
          clearedSshCommand = true;
        }
      }
    }

    const cleaned =
      removedHelperKeys.length > 0 || removedInsteadOfKeys.length > 0 || clearedSshCommand;
    if (!cleaned && !hasGiteaRemote) {
      return emptyResult("non_gitea");
    }
    return {
      cwd,
      cleaned,
      removedHelperKeys,
      removedInsteadOfKeys,
      clearedSshCommand,
    };
  }

  private async clearWorktreeCredentialHelpers(
    cwd: string,
    options?: { targetGiteaHosts?: ReadonlySet<string> },
  ): Promise<{ ok: boolean; clearedNonGithubHosts: Set<string> }> {
    const clearedNonGithubHosts = new Set<string>();
    const existing = await this.runGit(cwd, [
      "config",
      "--worktree",
      "--get-regexp",
      "^credential(\\..+)?\\.(helper|usehttppath|useHttpPath)$",
    ]);
    if (!existing.ok || !existing.stdout) {
      return { ok: true, clearedNonGithubHosts };
    }
    const entries = parseGitGetRegexpEntries(existing.stdout);
    const targetHosts = options?.targetGiteaHosts ?? this.giteaStrictHosts;
    const clearedScopes = new Set<string>();
    const useHttpPathEntries: Array<{
      key: string;
      scope: string | null;
      scopeHost: string | null;
    }> = [];

    for (const [key, values] of entries.entries()) {
      const parsed = parseCredentialConfigKey(key);
      if (!parsed) continue;
      if (parsed.prop === "usehttppath") {
        useHttpPathEntries.push({ key, scope: parsed.scope, scopeHost: parsed.scopeHost });
        continue;
      }

      const dataRoot = this.secretStore.dataDir;
      const isTargetGiteaScope = Boolean(
        parsed.scopeHost &&
        !isGitHubHostname(parsed.scopeHost) &&
        targetHosts.has(parsed.scopeHost),
      );
      const isTeamCollabManaged = values.some(
        (v) => isLegacyCredScriptValue(v, dataRoot) || isUdsCredHelperValue(v, dataRoot),
      );
      const isUnscopedEmptyResetOnly =
        !parsed.scope &&
        values.every(
          (v) =>
            v.trim() === "" ||
            isLegacyCredScriptValue(v, dataRoot) ||
            isUdsCredHelperValue(v, dataRoot),
        );

      if (!isTargetGiteaScope && !isTeamCollabManaged && !isUnscopedEmptyResetOnly) {
        continue;
      }

      const res = await this.runGit(cwd, ["config", "--worktree", "--unset-all", key]);
      if (!isUnsetOk(res)) {
        return { ok: false, clearedNonGithubHosts };
      }
      if (parsed.scope) {
        clearedScopes.add(parsed.scope);
      }
      if (parsed.scopeHost && !isGitHubHostname(parsed.scopeHost)) {
        clearedNonGithubHosts.add(parsed.scopeHost);
      }
    }

    for (const item of useHttpPathEntries) {
      const isTargetGiteaScope = Boolean(
        item.scopeHost && !isGitHubHostname(item.scopeHost) && targetHosts.has(item.scopeHost),
      );
      if (!isTargetGiteaScope && !(item.scope && clearedScopes.has(item.scope))) {
        continue;
      }
      const res = await this.runGit(cwd, ["config", "--worktree", "--unset-all", item.key]);
      if (!isUnsetOk(res)) {
        return { ok: false, clearedNonGithubHosts };
      }
    }

    return { ok: true, clearedNonGithubHosts };
  }

  private async clearWorktreeInsteadOf(
    cwd: string,
    options?: {
      targetGiteaHosts?: ReadonlySet<string>;
      clearLegacyGithubPushInsteadOf?: boolean;
    },
  ): Promise<boolean> {
    const existing = await this.runGit(cwd, [
      "config",
      "--worktree",
      "--get-regexp",
      "^url\\..*\\.(pushinsteadof|pushInsteadOf|insteadof|insteadOf)$",
    ]);
    if (!existing.ok || !existing.stdout) {
      return true;
    }
    const entries = parseGitGetRegexpEntries(existing.stdout);
    const targetHosts = options?.targetGiteaHosts ?? this.giteaStrictHosts;
    const clearLegacyGithubPush = options?.clearLegacyGithubPushInsteadOf === true;

    for (const key of entries.keys()) {
      const parsed = parseUrlInsteadOfConfigKey(key);
      if (!parsed || !parsed.host) {
        continue;
      }
      const isGithub = isGitHubHostname(parsed.host);
      const shouldClear = isGithub
        ? clearLegacyGithubPush && parsed.prop === "pushinsteadof"
        : targetHosts.has(parsed.host);
      if (!shouldClear) {
        continue;
      }
      const res = await this.runGit(cwd, ["config", "--worktree", "--unset-all", key]);
      if (!isUnsetOk(res)) {
        return false;
      }
    }
    return true;
  }

  async clearOwnerFromWorktree(cwd: string): Promise<boolean> {
    const info = await this.inspectGitDirectory(cwd);
    if (!info.isGitRepo) {
      return false;
    }
    const extRes = await this.runGit(cwd, [
      "config",
      "--bool",
      "--get",
      "extensions.worktreeConfig",
    ]);
    if (!extRes.ok || extRes.stdout !== "true") {
      return true;
    }

    const r1 = await this.runGit(cwd, ["config", "--worktree", "--unset-all", "user.name"]);
    const r2 = await this.runGit(cwd, ["config", "--worktree", "--unset-all", "user.email"]);
    const r3 = await this.runGit(cwd, ["config", "--worktree", "--unset-all", "core.sshCommand"]);
    const helperRes = await this.clearWorktreeCredentialHelpers(cwd);
    const insteadOfHosts = new Set<string>([
      ...this.giteaStrictHosts,
      ...helperRes.clearedNonGithubHosts,
    ]);
    const r5 = await this.clearWorktreeInsteadOf(cwd, {
      targetGiteaHosts: insteadOfHosts,
      clearLegacyGithubPushInsteadOf: true,
    });

    return isUnsetOk(r1) && isUnsetOk(r2) && isUnsetOk(r3) && helperRes.ok && r5;
  }

  private resolveConfiguredGiteaEndpointForHost(
    hostname: string,
    platforms: readonly PlatformCredentialRecord[],
    secrets: MemberSecretRecord | null,
    member: TeamMemberProfile,
  ): ParsedGiteaEndpoint | null {
    const bare = hostname.trim().toLowerCase().replace(/:\d+$/, "");
    for (const entry of platforms) {
      if (entry.provider !== "gitea" || this.isGitHubEntry(entry)) {
        continue;
      }
      const parsed = this.resolveEntryEndpoint(entry);
      if (parsed && !isGitHubHostname(parsed.hostname) && parsed.hostname === bare) {
        return parsed;
      }
    }
    const fallbackUrl = this.resolveEffectiveGiteaUrl(
      secrets?.giteaUrl,
      secrets?.gitProvider ?? member.gitProvider ?? "gitea",
    );
    const fallbackParsed = parseGiteaEndpoint(fallbackUrl);
    if (
      fallbackParsed &&
      !isGitHubHostname(fallbackParsed.hostname) &&
      fallbackParsed.hostname === bare
    ) {
      return fallbackParsed;
    }
    return null;
  }

  async applyOwnerToWorktree(
    cwd: string,
    member: TeamMemberProfile,
    secrets: MemberSecretRecord | null,
    options?: { allowMainCheckout?: boolean },
  ): Promise<ApplyWorktreeOwnerResult> {
    const info = await this.inspectGitDirectory(cwd);
    if (!info.isGitRepo) {
      return {
        applied: false,
        isWorktree: false,
        credentialScriptPath: null,
        teaShimDir: null,
      };
    }
    if (!info.isWorktree && !options?.allowMainCheckout) {
      return {
        applied: false,
        isWorktree: false,
        credentialScriptPath: null,
        teaShimDir: null,
      };
    }

    const shims = this.ensureMemberShims(member, secrets);
    const failResult = (): ApplyWorktreeOwnerResult => ({
      applied: false,
      isWorktree: info.isWorktree,
      credentialScriptPath: null,
      teaShimDir: shims.teaShimDir,
    });

    // Enable per-worktree config extension and set author/committer identity
    const extRes = await this.runGit(cwd, ["config", "extensions.worktreeConfig", "true"]);
    if (!extRes.ok) return failResult();

    const nameRes = await this.runGit(cwd, ["config", "--worktree", "user.name", member.name]);
    if (!nameRes.ok) return failResult();

    const emailRes = await this.runGit(cwd, ["config", "--worktree", "user.email", member.email]);
    if (!emailRes.ok) return failResult();

    const originRes = await this.runGit(cwd, ["config", "--get", "remote.origin.url"]);
    const originUrl = originRes.ok && originRes.stdout ? originRes.stdout : null;
    const originHostname = originUrl ? this.extractHostnameFromRemoteUrl(originUrl) : null;
    const listedRemotes = await this.listRemoteUrls(cwd);
    const allRemoteUrls = originUrl
      ? [originUrl, ...listedRemotes.filter((u) => u !== originUrl)]
      : listedRemotes;

    const platforms = resolveEffectivePlatformCredentials(secrets, member);
    const configuredGiteaHosts = new Set<string>();
    for (const entry of platforms) {
      if (entry.provider !== "gitea" || this.isGitHubEntry(entry)) {
        continue;
      }
      const parsed = this.resolveEntryEndpoint(entry);
      if (parsed && !isGitHubHostname(parsed.hostname)) {
        configuredGiteaHosts.add(parsed.hostname);
      }
    }

    // Collect Gitea endpoints (for UDS credential helper + useHttpPath) and Gitea SSH remotes (for url.<base>/.insteadOf).
    // Strictly never touch GitHub remotes.
    const giteaCredentialEndpoints = new Map<string, { origin: string; baseUrl: string }>();
    const giteaInsteadOfRules = new Map<string, Set<string>>();
    let hasGiteaRemote = false;

    for (const remoteUrl of allRemoteUrls) {
      const httpParsed = parseGiteaEndpoint(remoteUrl);
      if (httpParsed && !isGitHubHostname(httpParsed.hostname)) {
        const isTargetGitea =
          this.isGiteaStrictHost(httpParsed.hostname) ||
          configuredGiteaHosts.has(httpParsed.hostname);
        if (isTargetGitea) {
          hasGiteaRemote = true;
          const configuredEndpoint = this.resolveConfiguredGiteaEndpointForHost(
            httpParsed.hostname,
            platforms,
            secrets,
            member,
          );
          const effectiveBaseUrl =
            configuredEndpoint &&
            configuredEndpoint.origin === httpParsed.origin &&
            configuredEndpoint.baseUrl !== configuredEndpoint.origin &&
            (httpParsed.baseUrl === configuredEndpoint.baseUrl ||
              httpParsed.baseUrl.startsWith(`${configuredEndpoint.baseUrl}/`))
              ? configuredEndpoint.baseUrl
              : httpParsed.origin;
          giteaCredentialEndpoints.set(effectiveBaseUrl, {
            origin: httpParsed.origin,
            baseUrl: effectiveBaseUrl,
          });
        }
        continue;
      }

      const sshRemote = parseSshOriginRemote(remoteUrl);
      if (sshRemote && !isGitHubHostname(sshRemote.host)) {
        const isTargetGitea =
          this.isGiteaStrictHost(sshRemote.host) || configuredGiteaHosts.has(sshRemote.host);
        if (isTargetGitea) {
          hasGiteaRemote = true;
          const configuredEndpoint = this.resolveConfiguredGiteaEndpointForHost(
            sshRemote.host,
            platforms,
            secrets,
            member,
          );
          const giteaOrigin = configuredEndpoint?.origin ?? `https://${sshRemote.host}`;
          const giteaBaseUrl = configuredEndpoint?.baseUrl ?? giteaOrigin;
          giteaCredentialEndpoints.set(giteaBaseUrl, {
            origin: giteaOrigin,
            baseUrl: giteaBaseUrl,
          });

          const httpsBase = `${giteaBaseUrl.replace(/\/+$/, "")}/`;
          let prefixes = giteaInsteadOfRules.get(httpsBase);
          if (!prefixes) {
            prefixes = new Set<string>();
            giteaInsteadOfRules.set(httpsBase, prefixes);
          }
          prefixes.add(`${sshRemote.user}@${sshRemote.host}:`);
          prefixes.add(`git@${sshRemote.host}:`);
          prefixes.add(`ssh://${sshRemote.user}@${sshRemote.host}/`);
          prefixes.add(`ssh://git@${sshRemote.host}/`);
          if (sshRemote.port) {
            prefixes.add(`ssh://${sshRemote.user}@${sshRemote.host}:${sshRemote.port}/`);
            prefixes.add(`ssh://git@${sshRemote.host}:${sshRemote.port}/`);
          }
        }
      }
    }

    // Configure or clear SSH key command:
    // - If the repo targets a Gitea remote, ALWAYS unset core.sshCommand (Gitea must authenticate over HTTPS + UDS helper).
    // - Otherwise (e.g. GitHub-only), preserve SSH key command matched to the repo's remote host.
    const matchedSshKeyPath = hasGiteaRemote
      ? null
      : this.resolveSshKeyForHost(member, secrets, originHostname);
    if (matchedSshKeyPath) {
      const sshCommand = buildSshCommand(matchedSshKeyPath);
      const sshRes = await this.runGit(cwd, [
        "config",
        "--worktree",
        "core.sshCommand",
        sshCommand,
      ]);
      if (!sshRes.ok) return failResult();
    } else {
      const unsetSshRes = await this.runGit(cwd, [
        "config",
        "--worktree",
        "--unset-all",
        "core.sshCommand",
      ]);
      if (!isUnsetOk(unsetSshRes)) return failResult();
    }

    // Reset only Gitea and team-collab managed worktree credential helpers, useHttpPath,
    // and insteadOf/pushInsteadOf rules; never clobber custom user GitHub worktree configs.
    const managedGiteaHosts = new Set<string>([...this.giteaStrictHosts, ...configuredGiteaHosts]);
    const legacyGiteaHost = parseGiteaEndpoint(secrets?.giteaUrl)?.hostname;
    if (legacyGiteaHost && !isGitHubHostname(legacyGiteaHost)) {
      managedGiteaHosts.add(legacyGiteaHost);
    }
    const helperCleanup = await this.clearWorktreeCredentialHelpers(cwd, {
      targetGiteaHosts: managedGiteaHosts,
    });
    if (!helperCleanup.ok) {
      return failResult();
    }
    for (const h of helperCleanup.clearedNonGithubHosts) {
      managedGiteaHosts.add(h);
    }
    if (
      !(await this.clearWorktreeInsteadOf(cwd, {
        targetGiteaHosts: managedGiteaHosts,
        clearLegacyGithubPushInsteadOf: true,
      }))
    ) {
      return failResult();
    }

    // Write static secret-free UDS credential helper + useHttpPath ONLY for matched Gitea endpoints
    const gitCredUdsPath = shims.credentialScriptPath;
    if (hasGiteaRemote && gitCredUdsPath && giteaCredentialEndpoints.size > 0) {
      const helperValue = `!${shellQuoteSingle(process.execPath)} ${shellQuoteSingle(gitCredUdsPath)}`;
      const helperOrigins = new Set<string>();
      for (const endpoint of giteaCredentialEndpoints.values()) {
        helperOrigins.add(endpoint.origin);
        if (endpoint.baseUrl !== endpoint.origin) {
          helperOrigins.add(endpoint.baseUrl);
        }
      }
      for (const scopeUrl of helperOrigins) {
        const helperKey = `credential.${scopeUrl}.helper`;
        const useHttpPathKey = `credential.${scopeUrl}.useHttpPath`;
        const rReset = await this.runGit(cwd, [
          "config",
          "--worktree",
          "--replace-all",
          helperKey,
          "",
        ]);
        const rAdd = await this.runGit(cwd, [
          "config",
          "--worktree",
          "--add",
          helperKey,
          helperValue,
        ]);
        const rPath = await this.runGit(cwd, ["config", "--worktree", useHttpPathKey, "true"]);
        if (!rReset.ok || !rAdd.ok || !rPath.ok) {
          return failResult();
        }
      }
    }

    // Rewrite Gitea SSH remotes to HTTPS via url.<giteaBaseUrl>/.insteadOf
    for (const [httpsBase, prefixes] of giteaInsteadOfRules.entries()) {
      const configKey = `url.${httpsBase}.insteadOf`;
      let first = true;
      for (const prefix of prefixes) {
        const res = first
          ? await this.runGit(cwd, ["config", "--worktree", "--replace-all", configKey, prefix])
          : await this.runGit(cwd, ["config", "--worktree", "--add", configKey, prefix]);
        if (!res.ok) {
          return failResult();
        }
        first = false;
      }
    }

    return {
      applied: true,
      isWorktree: info.isWorktree,
      credentialScriptPath: hasGiteaRemote ? gitCredUdsPath : null,
      teaShimDir: shims.teaShimDir,
    };
  }
}
