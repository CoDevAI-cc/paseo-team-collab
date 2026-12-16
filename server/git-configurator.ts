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
  getDefaultHostTeaConfigPaths,
  inferServerHintFromRemoteUrl,
  parseGiteaEndpoint,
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

export interface ApplyWorktreeOwnerResult {
  applied: boolean;
  isWorktree: boolean;
  credentialScriptPath: string | null;
  teaShimDir: string | null;
}

export interface MemberShimPaths {
  credentialScriptPath: string | null;
  teaShimDir: string | null;
  teaConfigPath: string | null;
}

// oxlint-disable-next-line no-control-regex -- intentional shell/control char guard for git credentials
const SHELL_INJECTION_CHARS = /[\x00-\x1f\x7f`$;&|><\n\r]/;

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

const CREDENTIAL_HELPER_MJS_SOURCE = `import fs from "node:fs";

const [, , secretsPath, memberId, fallbackGiteaUrl = "", operation = "get"] = process.argv;
if (operation && operation !== "get") {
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
    attrs[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
}

const targetHost = (attrs.host || "").toLowerCase();
const targetProto = (attrs.protocol || "").toLowerCase();
if (!targetHost || !secretsPath || !memberId) {
  process.exit(0);
}

let record = null;
try {
  const payload = JSON.parse(fs.readFileSync(secretsPath, "utf8"));
  record = payload?.secrets?.[memberId] ?? null;
} catch {
  process.exit(0);
}

if (!record) {
  process.exit(0);
}

const isSafeToken = (val) => typeof val === "string" && val.length > 0 && !/[\\r\\n\\0]/.test(val);
const isSafeUser = (val) => typeof val === "string" && val.trim().length > 0 && !/[\\r\\n\\0]/.test(val);

const resolveHttpUsername = (provider, rawUser, host) => {
  const httpUser = isSafeUser(rawUser) ? rawUser.trim() : "";
  if (provider === "gitlab" || host.includes("gitlab")) {
    return httpUser || "oauth2";
  }
  if (provider === "generic") {
    return httpUser || "token";
  }
  return "token";
};

if (Array.isArray(record.platformCredentials) && record.platformCredentials.length > 0) {
  for (const entry of record.platformCredentials) {
    if (!entry || !isSafeToken(entry.token)) {
      continue;
    }
    const provider = typeof entry.provider === "string" ? entry.provider.toLowerCase() : "gitea";
    let effectiveUrl = typeof entry.serverUrl === "string" ? entry.serverUrl.trim() : "";
    if (!effectiveUrl) {
      if (provider === "github") {
        effectiveUrl = "https://github.com";
      } else if (provider === "gitlab") {
        effectiveUrl = "https://gitlab.com";
      } else if (provider === "gitea") {
        effectiveUrl = (fallbackGiteaUrl || "").trim();
      }
    }
    if (!effectiveUrl || /[\\r\\n\\0]/.test(effectiveUrl)) {
      continue;
    }
    let entryHost = "";
    let entryProto = "";
    try {
      const parsed = new URL(effectiveUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        entryHost = parsed.host.toLowerCase();
        entryProto = parsed.protocol.slice(0, -1).toLowerCase();
      }
    } catch {
      continue;
    }
    const hostMatches =
      Boolean(entryHost) &&
      (targetHost === entryHost ||
        (provider === "github" && entryHost === "github.com" && targetHost.endsWith(".github.com")));
    const protoMatches = !targetProto || !entryProto || targetProto === entryProto;
    if (hostMatches && protoMatches) {
      const username = resolveHttpUsername(provider, entry.username, entryHost);
      process.stdout.write(\`username=\${username}\\npassword=\${entry.token}\\n\`);
      process.exit(0);
    }
  }
  process.exit(0);
}

if (
  (targetHost === "github.com" || targetHost.endsWith(".github.com")) &&
  (!targetProto || targetProto === "https") &&
  isSafeToken(record.githubToken)
) {
  process.stdout.write(\`username=token\\npassword=\${record.githubToken}\\n\`);
  process.exit(0);
}

if (isSafeToken(record.giteaToken)) {
  const effectiveUrl = (record.giteaUrl || fallbackGiteaUrl || "").trim();
  if (!effectiveUrl || /[\\r\\n\\0]/.test(effectiveUrl)) {
    process.exit(0);
  }
  let giteaHost = "";
  let giteaProto = "";
  try {
    const parsed = new URL(effectiveUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      giteaHost = parsed.host.toLowerCase();
      giteaProto = parsed.protocol.slice(0, -1).toLowerCase();
    }
  } catch {
    process.exit(0);
  }
  const protoMatches = !targetProto || !giteaProto || targetProto === giteaProto;
  if (giteaHost && targetHost === giteaHost && protoMatches) {
    const provider = typeof record.gitProvider === "string" ? record.gitProvider.toLowerCase() : "gitea";
    const username = resolveHttpUsername(provider, record.httpUsername, giteaHost);
    process.stdout.write(\`username=\${username}\\npassword=\${record.giteaToken}\\n\`);
    process.exit(0);
  }
}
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
  hostTeaConfigPaths?: string[];
  realTeaBin?: string;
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

function readMtimeMs(filePath: string | null): number | null {
  if (!filePath) return null;
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

export class GitConfigurator {
  private readonly secretStore: SecretStore;
  private readonly hostTeaConfigPaths: string[];
  private readonly explicitRealTeaBin?: string;
  private readonly inspectCache = new Map<string, CachedGitInspection>();
  private readonly inFlightInspections = new Map<string, Promise<GitDirectoryInspection>>();
  private globalInspectGen = 0;
  private inspectKeyGenSeq = 0;
  private readonly inspectGenByKey = new Map<string, number>();

  constructor(options: GitConfiguratorOptions) {
    this.secretStore = options.secretStore;
    this.explicitRealTeaBin = options.realTeaBin;
    this.hostTeaConfigPaths = options.hostTeaConfigPaths ?? getDefaultHostTeaConfigPaths();
  }

  invalidateInspectCache(cwd?: string): void {
    if (!cwd) {
      this.globalInspectGen += 1;
      this.inspectCache.clear();
      this.inspectGenByKey.clear();
      this.inFlightInspections.clear();
      return;
    }
    const resolved = safeRealpath(cwd);
    this.inspectCache.delete(cwd);
    this.inspectCache.delete(resolved);
    this.inFlightInspections.delete(resolved);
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

  async resolveRepoOriginHost(cwd: string): Promise<string | null> {
    if (!cwd) return null;
    const originRes = await this.runGit(cwd, ["config", "--get", "remote.origin.url"]);
    if (!originRes.ok || !originRes.stdout) {
      return null;
    }
    return this.extractHostnameFromRemoteUrl(originRes.stdout);
  }

  private extractHostnameFromRemoteUrl(remoteUrl: string): string | null {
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

  private resolveEntryEndpoint(entry: PlatformCredentialRecord): ParsedGiteaEndpoint | null {
    if (entry.provider === "github") {
      return parseGiteaEndpoint(entry.serverUrl || "https://github.com");
    }
    const effective = this.resolveEffectiveGiteaUrl(entry.serverUrl, entry.provider);
    return parseGiteaEndpoint(effective);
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

  private resolveRealTeaBinary(excludeShimDir: string): string | null {
    if (this.explicitRealTeaBin) {
      return this.explicitRealTeaBin;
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
      const binPath = path.join(dir, "tea");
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

  ensureMemberShims(
    member: TeamMemberProfile,
    secrets: MemberSecretRecord | null,
  ): MemberShimPaths {
    const memberId = TeamMemberIdSchema.parse(member.id);
    const dataRoot = this.secretStore.dataDir;

    const binDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "bin"));
    const credScriptPath = assertSubpathInsideDataDir(
      dataRoot,
      path.join(binDir, `cred-${memberId}.sh`),
    );
    const xdgMemberDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "xdg", memberId));
    const teaConfigPath = assertSubpathInsideDataDir(
      dataRoot,
      path.join(xdgMemberDir, "tea", "config.yml"),
    );
    const teaShimDir = assertSubpathInsideDataDir(dataRoot, path.join(dataRoot, "shims", memberId));
    const teaShimBin = assertSubpathInsideDataDir(dataRoot, path.join(teaShimDir, "tea"));

    const platforms = resolveEffectivePlatformCredentials(secrets, member);
    const hasAnyToken =
      platforms.some((entry) => Boolean(entry.token)) ||
      Boolean(secrets?.giteaToken || secrets?.githubToken);

    const giteaTokenEntries: Array<{
      entry: PlatformCredentialRecord;
      parsed: ParsedGiteaEndpoint;
    }> = [];
    for (const entry of platforms) {
      if (entry.provider !== "gitea" || !entry.token) {
        continue;
      }
      const parsed = this.resolveEntryEndpoint(entry);
      if (parsed) {
        giteaTokenEntries.push({ entry, parsed });
      }
    }

    const fallbackGiteaUrl =
      giteaTokenEntries[0]?.parsed.baseUrl ??
      this.resolveEffectiveGiteaUrl(
        secrets?.giteaUrl,
        secrets?.gitProvider ?? member.gitProvider ?? "gitea",
      ) ??
      "";
    let activeCredScript: string | null = null;
    let activeTeaShimDir: string | null = null;
    let activeTeaConfigPath: string | null = null;

    if (hasAnyToken) {
      ensurePrivateDir(binDir);
      const helperMjsPath = assertSubpathInsideDataDir(
        dataRoot,
        path.join(binDir, "cred-helper.mjs"),
      );
      writeFileAtomicSecure(helperMjsPath, CREDENTIAL_HELPER_MJS_SOURCE, 0o700);

      const scriptBody = [
        "#!/bin/sh",
        `exec ${shellQuoteSingle(process.execPath)} ${shellQuoteSingle(helperMjsPath)} ${shellQuoteSingle(this.secretStore.secretsPath)} ${shellQuoteSingle(memberId)} ${shellQuoteSingle(fallbackGiteaUrl)} "\${1:-get}"`,
        "",
      ].join("\n");
      writeFileAtomicSecure(credScriptPath, scriptBody, 0o700);
      activeCredScript = credScriptPath;
    } else if (fs.existsSync(credScriptPath)) {
      fs.rmSync(credScriptPath, { force: true });
    }

    if (giteaTokenEntries.length > 0) {
      const yamlLines: string[] = ["logins:"];
      giteaTokenEntries.forEach(({ entry, parsed }, idx) => {
        const loginName = idx === 0 ? memberId : `${memberId}-${entry.id}`;
        const teaUser = entry.username || member.giteaUsername || member.gitUsername || memberId;
        yamlLines.push(
          `- name: ${JSON.stringify(loginName)}`,
          `  url: ${JSON.stringify(parsed.baseUrl)}`,
          `  token: ${JSON.stringify(entry.token)}`,
          `  default: ${idx === 0 ? "true" : "false"}`,
          ...(parsed.hostname ? [`  ssh_host: ${JSON.stringify(parsed.hostname)}`] : []),
          `  user: ${JSON.stringify(teaUser)}`,
        );
      });
      yamlLines.push("");
      writeFileAtomicSecure(teaConfigPath, yamlLines.join("\n"), 0o600);
      activeTeaConfigPath = teaConfigPath;

      ensurePrivateDir(teaShimDir);
      const realTea = this.resolveRealTeaBinary(teaShimDir);
      const shimScript = realTea
        ? [
            "#!/bin/sh",
            `export XDG_CONFIG_HOME=${shellQuoteSingle(xdgMemberDir)}`,
            `exec ${shellQuoteSingle(realTea)} "$@"`,
            "",
          ].join("\n")
        : [
            "#!/bin/sh",
            `export XDG_CONFIG_HOME=${shellQuoteSingle(xdgMemberDir)}`,
            'echo "tea CLI binary not found on host" >&2',
            "exit 127",
            "",
          ].join("\n");
      writeFileAtomicSecure(teaShimBin, shimScript, 0o700);
      activeTeaShimDir = teaShimDir;
    } else {
      fs.rmSync(xdgMemberDir, { recursive: true, force: true });
      fs.rmSync(teaShimDir, { recursive: true, force: true });
    }

    return {
      credentialScriptPath: activeCredScript,
      teaShimDir: activeTeaShimDir,
      teaConfigPath: activeTeaConfigPath,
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

  private async clearWorktreeCredentialHelpers(cwd: string): Promise<boolean> {
    const existing = await this.runGit(cwd, [
      "config",
      "--worktree",
      "--name-only",
      "--get-regexp",
      "^credential(\\..+)?\\.helper$",
    ]);
    if (!existing.ok || !existing.stdout) {
      return true;
    }
    const keys = [
      ...new Set(
        existing.stdout
          .split(/\r?\n/)
          .map((k) => k.trim())
          .filter(Boolean),
      ),
    ];
    for (const key of keys) {
      const res = await this.runGit(cwd, ["config", "--worktree", "--unset-all", key]);
      if (!isUnsetOk(res)) {
        return false;
      }
    }
    return true;
  }

  private async clearWorktreePushInsteadOf(cwd: string): Promise<boolean> {
    const existing = await this.runGit(cwd, [
      "config",
      "--worktree",
      "--name-only",
      "--get-regexp",
      "^url\\..*\\.pushinsteadof$",
    ]);
    if (!existing.ok || !existing.stdout) {
      return true;
    }
    const keys = [
      ...new Set(
        existing.stdout
          .split(/\r?\n/)
          .map((k) => k.trim())
          .filter(Boolean),
      ),
    ];
    for (const key of keys) {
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
    const r4 = await this.clearWorktreeCredentialHelpers(cwd);
    const r5 = await this.clearWorktreePushInsteadOf(cwd);

    return isUnsetOk(r1) && isUnsetOk(r2) && isUnsetOk(r3) && r4 && r5;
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
      credentialScriptPath: shims.credentialScriptPath,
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
    const platforms = resolveEffectivePlatformCredentials(secrets, member);

    // Configure or clear SSH key command matched to the repo's remote host
    const matchedSshKeyPath = this.resolveSshKeyForHost(member, secrets, originHostname);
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

    // Reset any prior worktree credential helpers first
    if (!(await this.clearWorktreeCredentialHelpers(cwd))) {
      return failResult();
    }

    // Configure host-scoped HTTPS credential helpers ONLY for origins configured on this member.
    // Never write a wildcard `credential.helper=""`, which would wipe global/gh/osxkeychain helpers for other hosts.
    if (shims.credentialScriptPath) {
      const helperValue = /\s/.test(shims.credentialScriptPath)
        ? `!${shellQuoteSingle(shims.credentialScriptPath)}`
        : shims.credentialScriptPath;
      const helperKeys = new Set<string>();
      for (const entry of platforms) {
        if (!entry.token) {
          continue;
        }
        const parsed = this.resolveEntryEndpoint(entry);
        if (!parsed) {
          continue;
        }
        helperKeys.add(`credential.${parsed.origin}.helper`);
        if (parsed.baseUrl !== parsed.origin) {
          helperKeys.add(`credential.${parsed.baseUrl}.helper`);
        }
      }
      for (const key of helperKeys) {
        const rReset = await this.runGit(cwd, ["config", "--worktree", "--replace-all", key, ""]);
        const rAdd = await this.runGit(cwd, ["config", "--worktree", "--add", key, helperValue]);
        if (!rReset.ok || !rAdd.ok) {
          return failResult();
        }
      }
    }

    // Reset previous pushInsteadOf rules, then apply ONLY when explicit Forge host matches an HTTPS-only credential
    if (!(await this.clearWorktreePushInsteadOf(cwd))) {
      return failResult();
    }

    const sshRemote = originUrl ? parseSshOriginRemote(originUrl) : null;
    if (sshRemote && !matchedSshKeyPath) {
      let httpsBase: string | null = null;
      for (const entry of platforms) {
        if (!entry.token || entry.sshKeyPath) {
          continue;
        }
        const parsed = this.resolveEntryEndpoint(entry);
        if (!parsed) {
          continue;
        }
        if (parsed.hostname === sshRemote.host) {
          httpsBase = `${parsed.baseUrl}/`;
          break;
        }
      }

      if (httpsBase) {
        const configKey = `url.${httpsBase}.pushInsteadOf`;
        const rScp = await this.runGit(cwd, [
          "config",
          "--worktree",
          "--replace-all",
          configKey,
          `${sshRemote.user}@${sshRemote.host}:`,
        ]);
        const sshPrefix = sshRemote.port
          ? `ssh://${sshRemote.user}@${sshRemote.host}:${sshRemote.port}/`
          : `ssh://${sshRemote.user}@${sshRemote.host}/`;
        const rUrl = await this.runGit(cwd, [
          "config",
          "--worktree",
          "--add",
          configKey,
          sshPrefix,
        ]);
        if (!rScp.ok || !rUrl.ok) {
          return failResult();
        }
      }
    }

    return {
      applied: true,
      isWorktree: info.isWorktree,
      credentialScriptPath: shims.credentialScriptPath,
      teaShimDir: shims.teaShimDir,
    };
  }
}
