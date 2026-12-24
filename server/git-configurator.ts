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
  computeGtCredentialFileHash,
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

export interface MemberShimPaths {
  credentialScriptPath: string | null;
  cliShimDir: string | null;
  gtShimBin: string | null;
  gtConfigDir: string | null;
  teaShimDir: string | null;
  teaConfigPath: string | null;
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
const isGitHubHost = (host) => {
  const bare = (host || "").trim().toLowerCase().replace(/:\\d+$/, "");
  return bare === "github.com" || bare.endsWith(".github.com");
};
// GitHub uses native SSH or \`gh auth git-credential\`; never serve GitHub tokens via cred-<memberId>.sh
if (!targetHost || isGitHubHost(targetHost) || !secretsPath || !memberId) {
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
    if (provider === "github") {
      continue;
    }
    let effectiveUrl = typeof entry.serverUrl === "string" ? entry.serverUrl.trim() : "";
    if (!effectiveUrl) {
      if (provider === "gitlab") {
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
    if (!entryHost || isGitHubHost(entryHost)) {
      continue;
    }
    const hostMatches = targetHost === entryHost;
    const protoMatches = !targetProto || !entryProto || targetProto === entryProto;
    if (hostMatches && protoMatches) {
      const username = resolveHttpUsername(provider, entry.username, entryHost);
      process.stdout.write(\`username=\${username}\\npassword=\${entry.token}\\n\`);
      process.exit(0);
    }
  }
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
  if (!giteaHost || isGitHubHost(giteaHost)) {
    process.exit(0);
  }
  const protoMatches = !targetProto || !giteaProto || targetProto === giteaProto;
  if (targetHost === giteaHost && protoMatches) {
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
  hostGtConfigDirs?: string[];
  hostTeaConfigPaths?: string[];
  realGtBin?: string;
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

    const platforms = resolveEffectivePlatformCredentials(secrets, member);
    const hasNonGitHubToken =
      platforms.some((entry) => Boolean(entry.token) && !this.isGitHubEntry(entry)) ||
      (!Array.isArray(secrets?.platformCredentials) &&
        Boolean(secrets?.giteaToken) &&
        !isGitHubHostname(
          parseGiteaEndpoint(
            this.resolveEffectiveGiteaUrl(
              secrets?.giteaUrl,
              secrets?.gitProvider ?? member.gitProvider ?? "gitea",
            ),
          )?.hostname,
        ));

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
    let activeCliShimDir: string | null = null;
    let activeGtShimBin: string | null = null;
    let activeGtConfigDir: string | null = null;
    let activeTeaConfigPath: string | null = null;

    if (hasNonGitHubToken) {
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
      const gtHostsLines: string[] = ['version: "1"', "hosts:"];
      const expectedCredFiles = new Set<string>();
      const primaryBaseUrl = giteaTokenEntries[0].parsed.baseUrl;
      const gtHostUsers = new Map<
        string,
        { activeUser: string; users: Map<string, { token: string }> }
      >();

      giteaTokenEntries.forEach(({ entry, parsed }, idx) => {
        const loginName = idx === 0 ? memberId : `${memberId}-${entry.id}`;
        const giteaUser = entry.username || member.giteaUsername || member.gitUsername || memberId;
        yamlLines.push(
          `- name: ${JSON.stringify(loginName)}`,
          `  url: ${JSON.stringify(parsed.baseUrl)}`,
          `  token: ${JSON.stringify(entry.token)}`,
          `  default: ${idx === 0 ? "true" : "false"}`,
          ...(parsed.hostname ? [`  ssh_host: ${JSON.stringify(parsed.hostname)}`] : []),
          `  user: ${JSON.stringify(giteaUser)}`,
        );

        let hostGroup = gtHostUsers.get(parsed.baseUrl);
        if (!hostGroup) {
          hostGroup = { activeUser: giteaUser, users: new Map() };
          gtHostUsers.set(parsed.baseUrl, hostGroup);
        }
        hostGroup.users.set(giteaUser, { token: entry.token! });
      });

      for (const [baseUrl, hostGroup] of gtHostUsers.entries()) {
        gtHostsLines.push(
          `  ${JSON.stringify(baseUrl)}:`,
          `    user: ${JSON.stringify(hostGroup.activeUser)}`,
          "    users:",
        );
        for (const [giteaUser, cred] of hostGroup.users.entries()) {
          gtHostsLines.push(
            `      ${JSON.stringify(giteaUser)}:`,
            "        auth_method: token",
            "        credential_store: file",
          );
          const hash = computeGtCredentialFileHash(baseUrl, giteaUser);
          const filename = `${hash}.json`;
          expectedCredFiles.add(filename);
          const credFilePath = assertSubpathInsideDataDir(dataRoot, path.join(gtCredDir, filename));
          writeFileAtomicSecure(credFilePath, JSON.stringify({ access_token: cred.token }), 0o600);
        }
      }

      // Prune stale credential JSON files from removed or rotated instances
      ensurePrivateDir(gtCredDir);
      for (const name of fs.readdirSync(gtCredDir)) {
        if (name.endsWith(".json") && !expectedCredFiles.has(name)) {
          fs.rmSync(assertSubpathInsideDataDir(dataRoot, path.join(gtCredDir, name)), {
            force: true,
          });
        }
      }

      const gtConfigLines = ['version: "1"', `default_host: ${JSON.stringify(primaryBaseUrl)}`, ""];
      writeFileAtomicSecure(gtConfigPath, gtConfigLines.join("\n"), 0o600);
      writeFileAtomicSecure(gtHostsPath, `${gtHostsLines.join("\n")}\n`, 0o600);
      activeGtConfigDir = gtConfigDir;

      yamlLines.push("");
      writeFileAtomicSecure(teaConfigPath, yamlLines.join("\n"), 0o600);
      activeTeaConfigPath = teaConfigPath;

      ensurePrivateDir(cliShimDir);
      const realGt = this.resolveRealBinary("gt", cliShimDir, this.explicitRealGtBin);
      const multiInstanceUnsetGuard =
        giteaTokenEntries.length > 1
          ? [
              'if [ -n "${GITEA_INSTANCE_URL:-}" ]; then',
              '  _gt_norm_inst=$(printf "%s" "$GITEA_INSTANCE_URL" | tr "[:upper:]" "[:lower:]" | sed "s:/*$::")',
              "  _gt_inst_no_scheme=${_gt_norm_inst#http://}",
              "  _gt_inst_no_scheme=${_gt_inst_no_scheme#https://}",
              "  _gt_inst_authority=${_gt_inst_no_scheme%%/*}",
              '  _gt_target_host=""',
              '  _gt_target_repo=""',
              '  _gt_expect=""',
              '  for _gt_arg in "$@"; do',
              '    if [ -n "$_gt_expect" ]; then',
              '      if [ "$_gt_expect" = "host" ]; then _gt_target_host=$_gt_arg; else _gt_target_repo=$_gt_arg; fi',
              '      _gt_expect=""',
              "      continue",
              "    fi",
              "    # TODO: handle --user override when multiple accounts share the same host",
              '    case "$_gt_arg" in',
              "      --) break ;;",
              '      --host) _gt_expect="host" ;;',
              "      --host=*) _gt_target_host=${_gt_arg#--host=} ;;",
              '      -R|--repo) _gt_expect="repo" ;;',
              "      -R=*) _gt_target_repo=${_gt_arg#-R=} ;;",
              "      -R*) _gt_target_repo=${_gt_arg#-R} ;;",
              "      --repo=*) _gt_target_repo=${_gt_arg#--repo=} ;;",
              "    esac",
              "  done",
              "  _gt_conflict=0",
              '  if [ -n "$_gt_target_host" ]; then',
              '    _gt_norm_target=$(printf "%s" "$_gt_target_host" | tr "[:upper:]" "[:lower:]" | sed "s:/*$::")',
              '    if [ "$_gt_norm_target" != "$_gt_norm_inst" ]; then',
              "      _gt_conflict=1",
              "    fi",
              "  fi",
              '  if [ "$_gt_conflict" -eq 0 ] && [ -n "$_gt_target_repo" ]; then',
              '    _gt_norm_repo=$(printf "%s" "$_gt_target_repo" | tr "[:upper:]" "[:lower:]")',
              '    case "$_gt_norm_repo" in',
              "      http://*|https://*)",
              '        case "$_gt_norm_repo" in',
              '          "$_gt_norm_inst"|"$_gt_norm_inst"/*) ;;',
              "          *) _gt_conflict=1 ;;",
              "        esac",
              "        ;;",
              "      */*/*)",
              "        _gt_repo_host=${_gt_norm_repo%%/*}",
              '        if [ "$_gt_repo_host" != "$_gt_inst_authority" ]; then',
              "          _gt_conflict=1",
              "        fi",
              "        ;;",
              "    esac",
              "  fi",
              '  if [ "$_gt_conflict" -eq 1 ]; then',
              "    unset GITEA_TOKEN GITEA_INSTANCE_URL GITEA_CLI_HOST",
              "  fi",
              "fi",
            ]
          : [];
      const gtShimScript = realGt
        ? [
            "#!/bin/sh",
            `export GITEA_CLI_CONFIG_DIR=${shellQuoteSingle(gtConfigDir)}`,
            ...multiInstanceUnsetGuard,
            `exec ${shellQuoteSingle(realGt)} "$@"`,
            "",
          ].join("\n")
        : [
            "#!/bin/sh",
            `export GITEA_CLI_CONFIG_DIR=${shellQuoteSingle(gtConfigDir)}`,
            'echo "gt CLI binary not found on host" >&2',
            "exit 127",
            "",
          ].join("\n");
      writeFileAtomicSecure(gtShimBin, gtShimScript, 0o700);
      activeGtShimBin = gtShimBin;

      const realTea = this.resolveRealBinary("tea", cliShimDir, this.explicitRealTeaBin);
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
      activeCliShimDir = cliShimDir;
    } else {
      fs.rmSync(xdgMemberDir, { recursive: true, force: true });
      fs.rmSync(cliShimDir, { recursive: true, force: true });
    }

    return {
      credentialScriptPath: activeCredScript,
      cliShimDir: activeCliShimDir,
      gtShimBin: activeGtShimBin,
      gtConfigDir: activeGtConfigDir,
      teaShimDir: activeCliShimDir,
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

    // Configure host-scoped HTTPS credential helpers ONLY for non-GitHub origins configured on this member.
    // Never write a wildcard `credential.helper=""` or override GitHub (`gh auth git-credential`).
    if (shims.credentialScriptPath) {
      const helperValue = /\s/.test(shims.credentialScriptPath)
        ? `!${shellQuoteSingle(shims.credentialScriptPath)}`
        : shims.credentialScriptPath;
      const helperKeys = new Set<string>();
      for (const entry of platforms) {
        if (!entry.token || this.isGitHubEntry(entry)) {
          continue;
        }
        const parsed = this.resolveEntryEndpoint(entry);
        if (!parsed || isGitHubHostname(parsed.hostname)) {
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

    // Reset previous pushInsteadOf rules (including legacy github.com rules), then apply ONLY when explicit non-GitHub Forge host matches an HTTPS-only credential
    if (!(await this.clearWorktreePushInsteadOf(cwd))) {
      return failResult();
    }

    const sshRemote = originUrl ? parseSshOriginRemote(originUrl) : null;
    if (sshRemote && !matchedSshKeyPath && !isGitHubHostname(sshRemote.host)) {
      let httpsBase: string | null = null;
      for (const entry of platforms) {
        if (!entry.token || entry.sshKeyPath || this.isGitHubEntry(entry)) {
          continue;
        }
        const parsed = this.resolveEntryEndpoint(entry);
        if (!parsed || isGitHubHostname(parsed.hostname)) {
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
