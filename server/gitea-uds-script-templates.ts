export interface GiteaUdsScriptTemplateOptions {
  requestTimeoutMs?: number;
}

const DEFAULT_UDS_SCRIPT_TIMEOUT_MS = 10_000;

function resolveTimeoutMs(options?: GiteaUdsScriptTemplateOptions): number {
  const raw = options?.requestTimeoutMs ?? DEFAULT_UDS_SCRIPT_TIMEOUT_MS;
  if (!Number.isFinite(raw) || raw < 50) {
    return DEFAULT_UDS_SCRIPT_TIMEOUT_MS;
  }
  return Math.floor(raw);
}

const MISSING_SESSION_IPC_MESSAGE =
  "当前会话未注入 Gitea UDS IPC 环境变量（TEAM_COLLAB_CRED_SOCK / TEAM_COLLAB_CRED_IPC_TOKEN）。常见原因：会话未归属到已认领成员、属于定时任务/无人值守或未在已认领 Gitea 工作区打开（如 Bot 数据目录），或创建于插件重载之前（请在重载后新建/重启会话）。注意：这与「尚未完成本人 Hub JWT 租约审批」不同，当前尚未连接到凭证 socket。";

function renderErrorHelperSnippet(stderrPrefix: string): string {
  return `const failWithPrompt = (code, message, approvalUrl) => {
  const suffix = approvalUrl && !message.includes(approvalUrl) ? \` 审批链接：\${approvalUrl}\` : "";
  process.stderr.write(\`${stderrPrefix} (\${code}) \${message}\${suffix}\\n\`);
  process.exit(1);
};`;
}

function renderHostAndRepoHelpersSnippet(): string {
  return `const hasDisallowedHostChar = (raw) => {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[\\s/\\\\@]/.test(raw);
};

const normalizeBareHost = (raw) => {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || hasDisallowedHostChar(trimmed)) return "";
  return trimmed.replace(/:\\d+$/, "").replace(/\\.+$/, "");
};

const hasWhitespaceOrControlChar = (raw) => {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
};

const REPO_SLUG_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;

const normalizeAndValidateRepoSlug = (raw) => {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (hasWhitespaceOrControlChar(raw)) return null;
  if (
    raw.includes("*") ||
    raw.includes("?") ||
    raw.includes("#") ||
    raw.includes("%") ||
    raw.includes("..") ||
    raw.includes("\\\\")
  ) {
    return null;
  }
  let normalized = raw.toLowerCase();
  if (normalized.endsWith(".git")) {
    normalized = normalized.slice(0, -4);
  }
  const parts = normalized.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo) return null;
  if (!REPO_SLUG_SEGMENT_RE.test(owner) || !REPO_SLUG_SEGMENT_RE.test(repo)) return null;
  if (owner === "." || repo === "." || owner.endsWith(".") || repo.endsWith(".")) return null;
  return \`\${owner}/\${repo}\`;
};

const parseRemoteUrl = (raw) => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("://")) {
    const scp = /^[^@\\s]+@([^:/\\s]+):(.+)$/.exec(trimmed);
    if (!scp) return null;
    const host = normalizeBareHost(scp[1]);
    if (!host) return null;
    const slug = normalizeAndValidateRepoSlug(scp[2].replace(/^\\/+/, ""));
    return { host, instanceUrl: \`https://\${host}\`, repoSlug: slug };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "ssh:") {
      return null;
    }
    const hostname = normalizeBareHost(parsed.hostname);
    if (!hostname) return null;
    const host = parsed.protocol === "ssh:" ? hostname : parsed.host.toLowerCase();
    const instanceUrl =
      parsed.protocol === "ssh:" ? \`https://\${hostname}\` : parsed.origin;
    const slug = normalizeAndValidateRepoSlug(parsed.pathname.replace(/^\\/+/, ""));
    return { host, instanceUrl, repoSlug: slug };
  } catch {
    return null;
  }
};`;
}

function renderMissingIpcGuardSnippet(): string {
  return `const sockPath = (process.env.TEAM_COLLAB_CRED_SOCK || "").trim();
const ipcToken = (process.env.TEAM_COLLAB_CRED_IPC_TOKEN || "").trim();

if (!sockPath || !ipcToken) {
  failWithPrompt(
    "MISSING_SESSION_IPC",
    ${JSON.stringify(MISSING_SESSION_IPC_MESSAGE)},
  );
}`;
}

function renderUdsTransportSnippet(timeoutMs: number): string {
  return `const sendUdsRequest = (sockPath, reqPayload, onSuccess) => {
  const socket = net.createConnection(sockPath);
  const chunks = [];
  let settled = false;

  const finishError = (code, message, approvalUrl) => {
    if (settled) return;
    settled = true;
    socket.destroy();
    failWithPrompt(code, message, approvalUrl);
  };

  socket.setTimeout(${timeoutMs}, () => {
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

    if (resp && resp.ok === true) {
      onSuccess(resp);
      return;
    }

    failWithPrompt(
      (resp && typeof resp.code === "string" && resp.code) || "LEASE_DENIED",
      (resp && typeof resp.message === "string" && resp.message) ||
        "Gitea 短期租约校验失败，请检查本人 Hub 租约状态后重试。",
      resp && typeof resp.approvalUrl === "string" ? resp.approvalUrl : undefined,
    );
  };

  const MAX_RESPONSE_BYTES = 64 * 1024;
  let receivedBytes = 0;

  socket.on("data", (chunk) => {
    if (settled) return;
    const nl = chunk.indexOf(0x0a);
    if (nl >= 0) {
      receivedBytes += nl;
      if (receivedBytes > MAX_RESPONSE_BYTES) {
        finishError("RESPONSE_TOO_LARGE", "本地 Gitea UDS 凭证服务响应超出大小上限（64KB）。");
        return;
      }
      chunks.push(chunk.subarray(0, nl));
      handleResponseLine(Buffer.concat(chunks).toString("utf8").replace(/\\r$/, ""));
      return;
    }
    receivedBytes += chunk.length;
    if (receivedBytes > MAX_RESPONSE_BYTES) {
      finishError("RESPONSE_TOO_LARGE", "本地 Gitea UDS 凭证服务响应超出大小上限（64KB）。");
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
};`;
}

/**
 * Renders the static `git-cred-uds.mjs` credential helper script.
 * Preserves `MISSING_SESSION_IPC`, non-`get` / GitHub `exit 0`, and stderr prefix.
 */
export function buildGitCredUdsScript(options?: GiteaUdsScriptTemplateOptions): string {
  const timeoutMs = resolveTimeoutMs(options);
  return `import fs from "node:fs";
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

${renderErrorHelperSnippet("[team-collab/git-cred-uds]")}

${renderHostAndRepoHelpersSnippet()}

const bareTargetHost = normalizeBareHost(targetHost);
if (!bareTargetHost) {
  failWithPrompt("HOST_NOT_ALLOWED", "目标 Git 域名格式非法，已按 fail-closed 策略拒绝获取凭据。");
}

const strictHostsEnv = (process.env.TEAM_COLLAB_GITEA_STRICT_HOSTS || "")
  .split(",")
  .map((s) => normalizeBareHost(s))
  .filter(Boolean);
const strictHostSet = new Set(strictHostsEnv);

let normalizedRepoSlug = "";
if (targetPath && (strictHostSet.size === 0 || strictHostSet.has(bareTargetHost))) {
  const validated = normalizeAndValidateRepoSlug(targetPath.replace(/^\\/+/, ""));
  if (!validated) {
    failWithPrompt(
      "INVALID_REPO_SLUG",
      "请求的 Gitea 仓库路径格式非法，已按 fail-closed 策略拒绝获取凭据。",
    );
  }
  normalizedRepoSlug = validated;
}

${renderMissingIpcGuardSnippet()}

const reqPayload = {
  ipcToken,
  kind: "git_http",
  host: bareTargetHost,
  ...(targetPath ? { path: targetPath } : {}),
  ...(normalizedRepoSlug ? { repoSlug: normalizedRepoSlug } : {}),
  cwd: process.cwd(),
};

${renderUdsTransportSnippet(timeoutMs)}

sendUdsRequest(sockPath, reqPayload, (resp) => {
  if (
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
    "INVALID_RESPONSE",
    "本地 Gitea UDS 凭证服务返回了非法响应。",
  );
});
`;
}

/**
 * Renders the static `gitea-cli-uds.mjs` wrapper script for `gt` / `tea`.
 * Shares UDS transport, error formatting, `MISSING_SESSION_IPC`, and strict repoSlug validation.
 */
export function buildGiteaCliUdsScript(options?: GiteaUdsScriptTemplateOptions): string {
  const timeoutMs = resolveTimeoutMs(options);
  return `import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

const [, , cliName = "gt", explicitRealBin = "", emptyXdgDir = "", ...cliArgs] = process.argv;

${renderErrorHelperSnippet("[team-collab/gitea-cli-uds]")}

${renderHostAndRepoHelpersSnippet()}

const parseHostSpec = (raw, strictHostRawSet) => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:") {
        return null;
      }
      const bareHostname = normalizeBareHost(parsed.hostname);
      if (!bareHostname) return null;
      if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        return null;
      }
      const cleanPath = parsed.pathname.replace(/\\/+$/, "");
      if (cleanPath !== "") {
        return null;
      }
      const hostLower = parsed.host.toLowerCase();
      if (
        parsed.port &&
        parsed.port !== "443" &&
        !strictHostRawSet.has(hostLower)
      ) {
        return null;
      }
      return {
        host: hostLower,
        instanceUrl: parsed.origin,
      };
    } catch {
      return null;
    }
  }
  if (/[/?#\\\\\\s@]/.test(trimmed)) return null;
  const bare = trimmed.toLowerCase();
  if (!normalizeBareHost(bare)) return null;
  const portMatch = /:(\\d+)$/.exec(bare);
  if (portMatch && portMatch[1] !== "443" && !strictHostRawSet.has(bare)) {
    return null;
  }
  return { host: bare, instanceUrl: \`https://\${bare}\` };
};

const parseRepoArg = (raw) => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("://") || /^[^@\\s]+@[^:/\\s]+:.+$/.test(trimmed)) {
    return parseRemoteUrl(trimmed);
  }
  const cleaned = trimmed.replace(/^\\/+/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length === 2) {
    const slug = normalizeAndValidateRepoSlug(cleaned);
    return slug ? { host: null, instanceUrl: null, repoSlug: slug } : null;
  }
  if (parts.length >= 3 && (parts[0].includes(".") || parts[0].includes(":"))) {
    const host = normalizeBareHost(parts[0]);
    if (!host) return null;
    const slug = normalizeAndValidateRepoSlug(parts.slice(1).join("/"));
    return slug ? { host, instanceUrl: \`https://\${host}\`, repoSlug: slug } : null;
  }
  return null;
};

let cwdArg = "";
let hostArg = "";
let repoArg = "";
let hasRepoFlag = false;
let repoFlagValueMissing = false;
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
  if (arg === "--repo") {
    hasRepoFlag = true;
    if (i + 1 < cliArgs.length) {
      repoArg = cliArgs[i + 1];
      repoFlagValueMissing = !repoArg.trim();
      i += 1;
    } else {
      repoArg = "";
      repoFlagValueMissing = true;
    }
    continue;
  }
  if (arg.startsWith("--repo=")) {
    hasRepoFlag = true;
    repoArg = arg.slice("--repo=".length);
    repoFlagValueMissing = !repoArg.trim();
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
    if (arg === "-R") {
      hasRepoFlag = true;
      if (i + 1 < cliArgs.length) {
        repoArg = cliArgs[i + 1];
        repoFlagValueMissing = !repoArg.trim();
        i += 1;
      } else {
        repoArg = "";
        repoFlagValueMissing = true;
      }
      continue;
    }
    if (arg.startsWith("-R=")) {
      hasRepoFlag = true;
      repoArg = arg.slice(3);
      repoFlagValueMissing = !repoArg.trim();
      continue;
    }
    if (arg.startsWith("-R") && arg.length > 2) {
      hasRepoFlag = true;
      repoArg = arg.slice(2);
      repoFlagValueMissing = !repoArg.trim();
      continue;
    }
  }
  if (cliName === "tea") {
    if (arg === "-r") {
      hasRepoFlag = true;
      if (i + 1 < cliArgs.length) {
        repoArg = cliArgs[i + 1];
        repoFlagValueMissing = !repoArg.trim();
        i += 1;
      } else {
        repoArg = "";
        repoFlagValueMissing = true;
      }
      continue;
    }
    if (arg.startsWith("-r=")) {
      hasRepoFlag = true;
      repoArg = arg.slice(3);
      repoFlagValueMissing = !repoArg.trim();
      continue;
    }
    if (arg.startsWith("-r") && arg.length > 2) {
      hasRepoFlag = true;
      repoArg = arg.slice(2);
      repoFlagValueMissing = !repoArg.trim();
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

if (hasRepoFlag && (repoFlagValueMissing || !repoArg.trim())) {
  failWithPrompt(
    "INVALID_REPO_SLUG",
    "传入的 Gitea 仓库参数（--repo / -R / -r）为空或缺失值，已按 fail-closed 策略拒绝执行。",
  );
}

const effectiveCwd = cwdArg ? path.resolve(process.cwd(), cwdArg) : process.cwd();

const rawStrictHostEntries = (process.env.TEAM_COLLAB_GITEA_STRICT_HOSTS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const strictHostRawSet = new Set(rawStrictHostEntries);
const strictHostsEnv = rawStrictHostEntries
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

const parsedHost = hostArg ? parseHostSpec(hostArg, strictHostRawSet) : null;
if (hostArg && !parsedHost) {
  failWithPrompt(
    "HOST_NOT_ALLOWED",
    "传入的 Gitea 主机参数（--host）格式非法或降级为非 HTTPS/非标准端口，已按 fail-closed 策略拒绝执行。",
  );
}
// Only gt reads GITEA_CLI_REPO; tea ignores it and falls back to cwd/remote.
const envRepoArg = cliName === "gt" ? (process.env.GITEA_CLI_REPO || "").trim() : "";
const repoCameFromEnv = !hasRepoFlag && Boolean(envRepoArg);
const effectiveRepoSpec = hasRepoFlag ? repoArg : envRepoArg;
const parsedRepo = effectiveRepoSpec ? parseRepoArg(effectiveRepoSpec) : null;
if (effectiveRepoSpec && (!parsedRepo || !parsedRepo.repoSlug)) {
  failWithPrompt(
    "INVALID_REPO_SLUG",
    "传入的 Gitea 仓库参数（--repo / GITEA_CLI_REPO）格式非法，已按 fail-closed 策略拒绝执行。",
  );
}
if (
  parsedHost &&
  parsedRepo &&
  parsedRepo.host &&
  normalizeBareHost(parsedHost.host) !== normalizeBareHost(parsedRepo.host)
) {
  failWithPrompt(
    "HOST_NOT_ALLOWED",
    "传入的 --host 与 --repo 主机不一致，已按 fail-closed 策略拒绝执行。",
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
  const remoteBareHost = normalizeBareHost(parsedRemote.host);
  if (!remoteBareHost || !strictHostSet.has(remoteBareHost)) {
    failWithPrompt(
      "HOST_NOT_ALLOWED",
      \`指定的 Git remote（--remote \${remoteNameArg}）不在 Gitea strict host 白名单内，已按 fail-closed 策略拒绝执行。\`,
    );
  }
  if (parsedHost && remoteBareHost !== normalizeBareHost(parsedHost.host)) {
    failWithPrompt(
      "HOST_NOT_ALLOWED",
      \`传入的 --host 与 --remote \${remoteNameArg} 主机不一致，已按 fail-closed 策略拒绝执行。\`,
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

const validatedInstance = parseHostSpec(resolvedInstanceUrl, strictHostRawSet);
if (!validatedInstance) {
  failWithPrompt(
    "HOST_NOT_ALLOWED",
    "最终解析的 Gitea 实例地址不满足 HTTPS 或端口白名单要求，已按 fail-closed 策略拒绝执行。",
  );
}
const finalInstanceUrl = validatedInstance.instanceUrl;

const resolvedRepoSlug =
  (parsedRepo && parsedRepo.repoSlug) ||
  (parsedRemote && parsedRemote.repoSlug) ||
  "";

${renderMissingIpcGuardSnippet()}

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

${renderUdsTransportSnippet(timeoutMs)}

sendUdsRequest(sockPath, reqPayload, (resp) => {
  if (
    typeof resp.token !== "string" ||
    resp.token.length === 0 ||
    /[\\r\\n\\0]/.test(resp.token)
  ) {
    failWithPrompt(
      "INVALID_RESPONSE",
      "本地 Gitea UDS 凭证服务返回了非法响应。",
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
  childEnv.GITEA_INSTANCE_URL = finalInstanceUrl;
  if (cliName === "gt" && repoCameFromEnv && resolvedRepoSlug) {
    childEnv.GITEA_CLI_REPO = resolvedRepoSlug;
  }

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
});
`;
}
