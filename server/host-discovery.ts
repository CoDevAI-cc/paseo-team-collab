import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DiscoveredHostAccountSchema,
  SYSTEM_BOT_MEMBER_ID,
  TeamMemberIdSchema,
  type DetectedServerHint,
  type DiscoveredHostAccount,
  type GitProviderKind,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { formatSshKeyPathPreview, maskSecret } from "./secret-store.js";

const execFileAsync = promisify(execFile);

// oxlint-disable-next-line no-control-regex -- intentional shell/control char guard for SSH paths
const UNSAFE_SSH_PATH_CHARS = /[\x00-\x1f\x7f`$;&|><\n\r]/;
// oxlint-disable-next-line no-control-regex -- intentional CR/LF/NUL sanitization guard
const CONTROL_CHAR_REGEX = /[\r\n\0]/;

export interface ParsedGiteaEndpoint {
  origin: string;
  baseUrl: string;
  hostname: string;
  host: string;
}

export function parseGiteaEndpoint(rawUrl: string | null | undefined): ParsedGiteaEndpoint | null {
  if (!rawUrl || !rawUrl.trim() || CONTROL_CHAR_REGEX.test(rawUrl)) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return {
      origin: parsed.origin,
      baseUrl: `${parsed.origin}${cleanPath}`,
      hostname: parsed.hostname.toLowerCase(),
      host: parsed.host.toLowerCase(),
    };
  } catch {
    return null;
  }
}

export interface ParsedTeaLogin {
  source?: "gt" | "tea" | "glab" | "gh";
  gitProvider?: GitProviderKind;
  loginName: string;
  giteaUrl: string | null;
  giteaHostname: string | null;
  giteaUsername: string | null;
  token: string | null;
  sshKeyPath: string | null;
  isDefault: boolean;
  gtConfigDir?: string;
  gtCredentialStore?: string;
  gtAuthMethod?: string;
}

export type ReadGtTokenAsyncFn = (params: {
  configDir: string;
  hostUrl: string;
  username: string;
  signal?: AbortSignal;
}) => Promise<string | null> | string | null;

export interface GitGlobalIdentity {
  name: string | null;
  email: string | null;
}

export interface GiteaUserProfileResponse {
  login?: string | null;
  full_name?: string | null;
  email?: string | null;
}

export type FetchGiteaUserProfileFn = (params: {
  baseUrl: string;
  token: string;
  loginName: string;
  signal?: AbortSignal;
}) => Promise<GiteaUserProfileResponse | null>;

export interface MemberPlatformBindingHint {
  provider: GitProviderKind;
  serverUrl: string;
  username?: string | null;
}

export interface HostDiscoveryOptions {
  hostGtConfigDirs?: readonly string[];
  hostTeaConfigPaths?: readonly string[];
  hostGlabConfigPaths?: readonly string[];
  hostGhConfigPaths?: readonly string[];
  realGtBin?: string;
  readGtTokenAsync?: ReadGtTokenAsyncFn;
  excludeDataDir?: string;
  homeDir?: string;
  existingRosterMembers?: readonly TeamMemberProfile[];
  existingMemberGiteaUrls?: Readonly<Record<string, string | null | undefined>>;
  existingMemberPlatformBindings?: Readonly<Record<string, readonly MemberPlatformBindingHint[]>>;
  gitGlobalIdentity?: GitGlobalIdentity | (() => Promise<GitGlobalIdentity>);
  gitGlobalConfigPath?: string;
  fetchUserProfile?: FetchGiteaUserProfileFn | null;
  skipNetworkFetch?: boolean;
  timeoutMs?: number;
}

export interface DiscoveredHostAccountInternal {
  publicAccount: DiscoveredHostAccount;
  rawToken: string | null;
  rawSshKeyPath: string | null;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRoot = path.resolve(rootDir);
  if (resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + path.sep)) {
    return true;
  }
  const realCandidate = safeRealpath(candidatePath);
  const realRoot = safeRealpath(rootDir);
  return realCandidate === realRoot || realCandidate.startsWith(realRoot + path.sep);
}

export function getDefaultHostGtConfigDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  excludeDataDir?: string,
): string[] {
  const explicitDir = env.GITEA_CLI_CONFIG_DIR?.trim();
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const candidates = [
    ...(explicitDir ? [explicitDir] : []),
    ...(xdgConfigHome ? [path.join(xdgConfigHome, "gitea-cli")] : []),
    path.join(homeDir, "Library", "Application Support", "gitea-cli"),
    path.join(homeDir, ".config", "gitea-cli"),
  ];
  const excludeXdgRoot = excludeDataDir ? path.join(path.resolve(excludeDataDir), "xdg") : null;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const resolved = path.resolve(raw);
    if (seen.has(resolved)) {
      continue;
    }
    if (excludeXdgRoot && isInsideDir(resolved, excludeXdgRoot)) {
      continue;
    }
    seen.add(resolved);
    deduped.push(resolved);
  }
  return deduped;
}

export function computeGtCredentialFileHash(hostUrl: string, username: string): string {
  return crypto.createHash("sha256").update(`${hostUrl}\0${username}`).digest("hex");
}

export function getDefaultHostTeaConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const candidates = [
    path.join(homeDir, "Library", "Application Support", "tea", "config.yml"),
    ...(xdgConfigHome ? [path.join(xdgConfigHome, "tea", "config.yml")] : []),
    path.join(homeDir, ".config", "tea", "config.yml"),
  ];
  return [...new Set(candidates.map((p) => path.resolve(p)))];
}

export function getDefaultHostGlabConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const candidates = [
    path.join(homeDir, "Library", "Application Support", "glab-cli", "config.yml"),
    ...(xdgConfigHome ? [path.join(xdgConfigHome, "glab-cli", "config.yml")] : []),
    path.join(homeDir, ".config", "glab-cli", "config.yml"),
  ];
  return [...new Set(candidates.map((p) => path.resolve(p)))];
}

export function getDefaultHostGhConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const candidates = [
    ...(xdgConfigHome ? [path.join(xdgConfigHome, "gh", "hosts.yml")] : []),
    path.join(homeDir, ".config", "gh", "hosts.yml"),
  ];
  return [...new Set(candidates.map((p) => path.resolve(p)))];
}

function getSshKeyFilenamePriority(filename: string): number {
  const lower = filename.toLowerCase();
  if (lower === "id_ed25519") return 0;
  if (lower.startsWith("id_ed25519")) return 1;
  if (lower === "id_rsa") return 2;
  if (lower.startsWith("id_rsa")) return 3;
  if (lower === "id_ecdsa") return 4;
  if (lower.startsWith("id_ecdsa")) return 5;
  if (lower.endsWith("_ed25519")) return 6;
  if (lower.endsWith("_rsa")) return 7;
  if (lower.endsWith("_ecdsa")) return 8;
  return 9;
}

function isExcludedSshFilename(filename: string): boolean {
  if (!filename || filename.startsWith(".")) {
    return true;
  }
  const lower = filename.toLowerCase();
  if (
    lower.endsWith(".pub") ||
    lower.endsWith(".cert") ||
    lower.endsWith(".old") ||
    lower.endsWith(".bak") ||
    lower.startsWith("known_hosts") ||
    lower.startsWith("authorized_keys") ||
    lower.startsWith("config") ||
    lower.startsWith("agent") ||
    lower === "environment" ||
    lower === "rc"
  ) {
    return true;
  }
  return false;
}

export function discoverHostSshKeys(sshDir: string = path.join(os.homedir(), ".ssh")): string[] {
  if (!sshDir || UNSAFE_SSH_PATH_CHARS.test(sshDir)) {
    return [];
  }
  const resolvedDir = path.resolve(sshDir);
  let entries: string[];
  try {
    if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
      return [];
    }
    entries = fs.readdirSync(resolvedDir);
  } catch {
    return [];
  }

  const validNames: string[] = [];
  for (const name of entries) {
    if (isExcludedSshFilename(name)) {
      continue;
    }
    const candidatePath = path.join(resolvedDir, name);
    if (UNSAFE_SSH_PATH_CHARS.test(candidatePath)) {
      continue;
    }
    try {
      if (fs.statSync(candidatePath).isFile()) {
        validNames.push(name);
      }
    } catch {
      // Ignore broken symlinks or inaccessible files
    }
  }

  validNames.sort((a, b) => {
    const rankDiff = getSshKeyFilenamePriority(a) - getSshKeyFilenamePriority(b);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return a.localeCompare(b);
  });

  return validNames.map((name) => path.join(resolvedDir, name));
}

function stripYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed.trim();
      }
    } catch {
      // Fall back to simple quote slicing
    }
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'").trim();
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function resolveExistingSshKeyPath(
  rawPath: string | undefined,
  homeDir: string,
  checkExists?: (candidatePath: string) => boolean,
): string | null {
  if (!rawPath) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "~" || UNSAFE_SSH_PATH_CHARS.test(trimmed)) {
    return null;
  }
  const expanded =
    trimmed.startsWith("~/") || trimmed.startsWith("~\\")
      ? path.join(homeDir, trimmed.slice(2))
      : trimmed;
  try {
    if (checkExists) {
      return checkExists(expanded) ? expanded : null;
    }
    return fs.existsSync(expanded) && fs.statSync(expanded).isFile() ? expanded : null;
  } catch {
    return null;
  }
}

export function parseGtConfigDefaultHost(yamlContent: string): string | null {
  const lines = yamlContent.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    if (line.startsWith(" ") || line.startsWith("\t")) {
      continue;
    }
    const match = trimmed.match(/^default_host\s*:\s*(.*)$/i);
    if (match) {
      const val = stripYamlScalar(match[1]);
      return parseGiteaEndpoint(val)?.baseUrl ?? null;
    }
  }
  return null;
}

function readGtFileStoreToken(configDir: string, hostUrl: string, username: string): string | null {
  const hash = computeGtCredentialFileHash(hostUrl, username);
  const credPath = path.join(configDir, "credentials", `${hash}.json`);
  try {
    if (!fs.existsSync(credPath) || !fs.statSync(credPath).isFile()) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(credPath, "utf8")) as Record<string, unknown>;
    const raw = typeof parsed?.access_token === "string" ? parsed.access_token.trim() : "";
    return raw && !CONTROL_CHAR_REGEX.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function parseGtHostsFromYaml(
  yamlContent: string,
  options?: {
    defaultHost?: string | null;
    configDir?: string;
    homeDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const normalizedDefaultHost = parseGiteaEndpoint(options?.defaultHost)?.baseUrl ?? null;
  const lines = yamlContent.split(/\r?\n/);

  interface RawGtUserItem {
    username: string;
    auth_method?: string;
    credential_store?: string;
    ssh_key?: string;
  }
  interface RawGtHostItem {
    hostKey: string;
    user?: string;
    ssh_key?: string;
    users: RawGtUserItem[];
  }

  const rawHosts: RawGtHostItem[] = [];
  let inHosts = false;
  let hostIndent: number | null = null;
  let currentHost: RawGtHostItem | null = null;
  let inUsers = false;
  let usersIndent: number | null = null;
  let userEntryIndent: number | null = null;
  let currentUser: RawGtUserItem | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const indent = line.match(/^[ \t]*/)?.[0].length ?? 0;
    const uncommented = trimmed.replace(/\s+#.*$/, "").trim();

    if (indent === 0) {
      if (/^hosts\s*:\s*$/i.test(uncommented)) {
        inHosts = true;
        hostIndent = null;
        currentHost = null;
        inUsers = false;
        usersIndent = null;
        userEntryIndent = null;
        currentUser = null;
      } else if (/^[a-zA-Z0-9_.-]+\s*:/.test(uncommented)) {
        inHosts = false;
        currentHost = null;
        inUsers = false;
        currentUser = null;
      }
      continue;
    }

    if (!inHosts) {
      continue;
    }

    if (hostIndent !== null && indent <= hostIndent) {
      inUsers = false;
      usersIndent = null;
      userEntryIndent = null;
      currentUser = null;
      if (!uncommented.endsWith(":")) {
        continue;
      }
      const rawHostKey = stripYamlScalar(uncommented.slice(0, -1));
      if (!rawHostKey) {
        currentHost = null;
        continue;
      }
      currentHost = { hostKey: rawHostKey, users: [] };
      rawHosts.push(currentHost);
      continue;
    }

    if (hostIndent === null && uncommented.endsWith(":")) {
      const rawHostKey = stripYamlScalar(uncommented.slice(0, -1));
      if (!rawHostKey) {
        continue;
      }
      hostIndent = indent;
      currentHost = { hostKey: rawHostKey, users: [] };
      rawHosts.push(currentHost);
      continue;
    }

    if (!currentHost) {
      continue;
    }

    if (inUsers && usersIndent !== null && indent <= usersIndent) {
      inUsers = false;
      usersIndent = null;
      userEntryIndent = null;
      currentUser = null;
    }

    if (inUsers) {
      if (uncommented.endsWith(":") && (userEntryIndent === null || indent <= userEntryIndent)) {
        const username = stripYamlScalar(uncommented.slice(0, -1));
        if (username) {
          userEntryIndent = indent;
          currentUser = { username };
          currentHost.users.push(currentUser);
        }
        continue;
      }
      if (currentUser && userEntryIndent !== null && indent > userEntryIndent) {
        const match = uncommented.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
        if (!match) {
          continue;
        }
        const key = match[1].toLowerCase();
        const val = stripYamlScalar(match[2]);
        if (key === "auth_method" && val) {
          currentUser.auth_method = val;
        } else if (key === "credential_store" && val) {
          currentUser.credential_store = val;
        } else if (key === "ssh_key" && val) {
          currentUser.ssh_key = val;
        }
      }
      continue;
    }

    if (/^users\s*:\s*$/i.test(uncommented)) {
      inUsers = true;
      usersIndent = indent;
      userEntryIndent = null;
      currentUser = null;
      continue;
    }

    const match = uncommented.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      continue;
    }
    const key = match[1].toLowerCase();
    const val = stripYamlScalar(match[2]);
    if (key === "user" && val) {
      currentHost.user = val;
    } else if (key === "ssh_key" && val) {
      currentHost.ssh_key = val;
    }
  }

  const results: ParsedTeaLogin[] = [];
  rawHosts.forEach((hostItem, hostIdx) => {
    const parsedEndpoint = parseGiteaEndpoint(hostItem.hostKey);
    if (!parsedEndpoint) {
      return;
    }
    const activeUser = hostItem.user?.trim() || "";
    let hostUsers: RawGtUserItem[];
    if (hostItem.users.length > 0) {
      hostUsers = hostItem.users;
    } else if (activeUser) {
      hostUsers = [{ username: activeUser }];
    } else {
      hostUsers = [];
    }
    if (hostUsers.length === 0) {
      return;
    }
    const isHostDefault = normalizedDefaultHost
      ? parsedEndpoint.baseUrl === normalizedDefaultHost
      : hostIdx === 0;
    for (const userEntry of hostUsers) {
      const username = userEntry.username.trim();
      if (!username) {
        continue;
      }
      const authMethod = (userEntry.auth_method?.trim() || "token").toLowerCase();
      const credentialStore = (userEntry.credential_store?.trim() || "keyring").toLowerCase();
      const token =
        authMethod !== "ssh" && credentialStore === "file" && options?.configDir
          ? readGtFileStoreToken(options.configDir, parsedEndpoint.baseUrl, username)
          : null;
      const sshKeyPath = resolveExistingSshKeyPath(
        userEntry.ssh_key ?? hostItem.ssh_key,
        homeDir,
        options?.checkSshKeyExists,
      );
      const isActiveUser = activeUser ? username === activeUser : hostUsers.length === 1;
      results.push({
        source: "gt",
        gitProvider: "gitea",
        loginName: `${username}@${parsedEndpoint.host}`,
        giteaUrl: parsedEndpoint.baseUrl,
        giteaHostname: parsedEndpoint.hostname,
        giteaUsername: username,
        token,
        sshKeyPath,
        isDefault: isHostDefault && isActiveUser,
        ...(options?.configDir ? { gtConfigDir: options.configDir } : {}),
        gtCredentialStore: credentialStore,
        gtAuthMethod: authMethod,
      });
    }
  });

  return results;
}

export function readHostGtLoginsFromFiles(
  hostGtConfigDirs?: readonly string[],
  options?: {
    homeDir?: string;
    excludeDataDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const dirs =
    hostGtConfigDirs ?? getDefaultHostGtConfigDirs(process.env, homeDir, options?.excludeDataDir);
  const seenDirs = new Set<string>();
  const seenLogins = new Set<string>();
  const allLogins: ParsedTeaLogin[] = [];

  for (const candidateDir of dirs) {
    let realDir = path.resolve(candidateDir);
    try {
      if (!fs.existsSync(candidateDir) || !fs.statSync(candidateDir).isDirectory()) {
        continue;
      }
      realDir = fs.realpathSync(candidateDir);
    } catch {
      continue;
    }
    if (seenDirs.has(realDir)) {
      continue;
    }
    seenDirs.add(realDir);

    const hostsPath = path.join(realDir, "hosts.yml");
    try {
      if (!fs.existsSync(hostsPath) || !fs.statSync(hostsPath).isFile()) {
        continue;
      }
      const configPath = path.join(realDir, "config.yml");
      let defaultHost: string | null = null;
      if (fs.existsSync(configPath) && fs.statSync(configPath).isFile()) {
        defaultHost = parseGtConfigDefaultHost(fs.readFileSync(configPath, "utf8"));
      }
      const hostsYaml = fs.readFileSync(hostsPath, "utf8");
      const parsed = parseGtHostsFromYaml(hostsYaml, {
        defaultHost,
        configDir: realDir,
        homeDir,
        checkSshKeyExists: options?.checkSshKeyExists,
      });
      for (const login of parsed) {
        const key = `gt:${login.loginName.toLowerCase()}`;
        if (seenLogins.has(key)) {
          continue;
        }
        seenLogins.add(key);
        allLogins.push(login);
      }
    } catch {
      // Ignore unreadable gt config files
    }
  }

  return allLogins;
}

export function resolveHostRealCliBinary(
  binaryName: "gh" | "gt",
  options?: {
    explicitBin?: string;
    excludeDataDir?: string;
    pathEnv?: string;
  },
): string | null {
  if (binaryName !== "gh" && binaryName !== "gt") {
    return null;
  }
  if (options?.explicitBin?.trim()) {
    return options.explicitBin.trim();
  }
  const shimsRoot = options?.excludeDataDir
    ? safeRealpath(path.join(options.excludeDataDir, "shims"))
    : null;
  const isInsideShims = (candidatePath: string): boolean => {
    if (
      shimsRoot &&
      (candidatePath === shimsRoot || candidatePath.startsWith(shimsRoot + path.sep))
    ) {
      return true;
    }
    const normalized = candidatePath.replaceAll("\\", "/");
    return (
      normalized.includes("/plugin-data/team-collab/shims/") ||
      normalized.endsWith("/plugin-data/team-collab/shims")
    );
  };
  const pathEntries = (options?.pathEnv ?? process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  const fallbackCandidates = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  for (const dir of [...pathEntries, ...fallbackCandidates]) {
    const resolvedDir = safeRealpath(dir);
    if (isInsideShims(resolvedDir)) {
      continue;
    }
    const binPath = path.join(dir, binaryName);
    try {
      fs.accessSync(binPath, fs.constants.X_OK);
      if (!fs.statSync(binPath).isFile()) {
        continue;
      }
      const realBin = safeRealpath(binPath);
      if (isInsideShims(realBin)) {
        continue;
      }
      return binPath;
    } catch {
      // Continue scanning PATH
    }
  }
  return null;
}

function resolveHostRealGtBinary(
  explicitRealGtBin?: string,
  excludeDataDir?: string,
): string | null {
  return resolveHostRealCliBinary("gt", {
    explicitBin: explicitRealGtBin,
    excludeDataDir,
  });
}

export async function resolveGtKeyringTokenAsync(params: {
  configDir: string;
  hostUrl: string;
  username: string;
  realGtBin?: string;
  excludeDataDir?: string;
  readGtTokenAsync?: ReadGtTokenAsyncFn;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<string | null> {
  const timeoutMs = Math.min(1500, Math.max(100, params.timeoutMs ?? 1500));
  const reqController = new AbortController();
  const onParentAbort = () => reqController.abort();
  params.signal?.addEventListener("abort", onParentAbort, { once: true });

  const sanitize = (raw: unknown): string | null => {
    if (typeof raw !== "string") {
      return null;
    }
    const trimmed = raw.trim();
    return trimmed && !CONTROL_CHAR_REGEX.test(trimmed) ? trimmed : null;
  };

  try {
    if (params.readGtTokenAsync) {
      const value = await withTimeout(
        Promise.resolve(
          params.readGtTokenAsync({
            configDir: params.configDir,
            hostUrl: params.hostUrl,
            username: params.username,
            signal: reqController.signal,
          }),
        ).catch(() => null),
        timeoutMs,
        null,
        () => reqController.abort(),
      );
      return sanitize(value);
    }

    const gtBin = resolveHostRealGtBinary(params.realGtBin, params.excludeDataDir);
    if (!gtBin) {
      return null;
    }
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.GITEA_TOKEN;
    delete cleanEnv.GITEA_INSTANCE_URL;
    delete cleanEnv.GITEA_CLI_HOST;
    delete cleanEnv.GITEA_CLI_USER;
    cleanEnv.GITEA_CLI_CONFIG_DIR = params.configDir;

    const { stdout } = await execFileAsync(
      gtBin,
      ["auth", "token", "--host", params.hostUrl, "--user", params.username],
      {
        env: cleanEnv,
        timeout: timeoutMs,
        signal: reqController.signal,
      },
    );
    return sanitize(stdout);
  } catch {
    return null;
  } finally {
    params.signal?.removeEventListener("abort", onParentAbort);
  }
}

async function hydrateGtKeyringTokensAsync(
  logins: readonly ParsedTeaLogin[],
  options: {
    budgetMs: number;
    realGtBin?: string;
    excludeDataDir?: string;
    readGtTokenAsync?: ReadGtTokenAsyncFn;
    overallSignal?: AbortSignal;
    onTimeout?: () => void;
  },
): Promise<ParsedTeaLogin[]> {
  const needsLookup = logins.some(
    (l) =>
      l.source === "gt" &&
      !l.token &&
      l.gtAuthMethod !== "ssh" &&
      l.gtCredentialStore === "keyring" &&
      Boolean(l.gtConfigDir && l.giteaUrl && l.giteaUsername),
  );
  if (!needsLookup) {
    return [...logins];
  }

  const stageController = new AbortController();
  const onOverallAbort = () => stageController.abort();
  options.overallSignal?.addEventListener("abort", onOverallAbort, { once: true });
  const perCallTimeout = Math.min(1500, options.budgetMs);
  const hydrated: ParsedTeaLogin[] = [...logins];

  try {
    const resolved = await withTimeout(
      Promise.all(
        logins.map(async (login, idx) => {
          if (
            login.source !== "gt" ||
            login.token ||
            login.gtAuthMethod === "ssh" ||
            login.gtCredentialStore !== "keyring" ||
            !login.gtConfigDir ||
            !login.giteaUrl ||
            !login.giteaUsername
          ) {
            return login;
          }
          const token = await resolveGtKeyringTokenAsync({
            configDir: login.gtConfigDir,
            hostUrl: login.giteaUrl,
            username: login.giteaUsername,
            realGtBin: options.realGtBin,
            excludeDataDir: options.excludeDataDir,
            readGtTokenAsync: options.readGtTokenAsync,
            timeoutMs: perCallTimeout,
            signal: stageController.signal,
          });
          if (token) {
            hydrated[idx] = { ...login, token };
          }
          return hydrated[idx];
        }),
      ),
      options.budgetMs,
      hydrated,
      () => {
        options.onTimeout?.();
        stageController.abort();
      },
    );
    return [...resolved];
  } finally {
    options.overallSignal?.removeEventListener("abort", onOverallAbort);
  }
}

function makeGiteaDedupKey(login: ParsedTeaLogin): string | null {
  if (login.source !== "gt" && login.source !== "tea") {
    return null;
  }
  const baseUrl = parseGiteaEndpoint(login.giteaUrl)?.baseUrl;
  const user = login.giteaUsername?.trim().toLowerCase();
  if (!baseUrl || !user) {
    return null;
  }
  return `${baseUrl}\0${user}`;
}

export function dedupeDiscoveredCliLogins(rawLogins: readonly ParsedTeaLogin[]): ParsedTeaLogin[] {
  const usableKeys = new Map<string, "gt" | "tea">();
  for (const login of rawLogins) {
    const key = makeGiteaDedupKey(login);
    if (!key) {
      continue;
    }
    const usable = Boolean(login.token || login.sshKeyPath);
    const existing = usableKeys.get(key);
    if (login.source === "gt" && usable) {
      usableKeys.set(key, "gt");
    } else if (login.source === "tea" && usable && existing !== "gt") {
      usableKeys.set(key, "tea");
    }
  }

  const out: ParsedTeaLogin[] = [];
  const emittedGiteaKeys = new Set<string>();
  for (const login of rawLogins) {
    const key = makeGiteaDedupKey(login);
    if (!key) {
      out.push(login);
      continue;
    }
    if (emittedGiteaKeys.has(key)) {
      continue;
    }
    const winner = usableKeys.get(key);
    if (winner && login.source !== winner) {
      continue;
    }
    emittedGiteaKeys.add(key);
    out.push(login);
  }
  return out;
}

export function parseTeaLoginsFromYaml(
  yamlContent: string,
  options?: {
    homeDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const lines = yamlContent.split(/\r?\n/);

  interface RawLoginItem {
    name?: string;
    url?: string;
    token?: string;
    default?: string;
    user?: string;
    ssh_key?: string;
  }

  const rawItems: RawLoginItem[] = [];
  let current: RawLoginItem | null = null;
  let inLogins = false;

  const applyKeyVal = (target: RawLoginItem, text: string) => {
    const match = text.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!match) {
      return;
    }
    const key = match[1].toLowerCase();
    const val = stripYamlScalar(match[2]);
    if (
      key === "name" ||
      key === "url" ||
      key === "token" ||
      key === "default" ||
      key === "user" ||
      key === "ssh_key"
    ) {
      target[key] = val;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    if (/^logins\s*:/.test(trimmed) && !line.startsWith(" ") && !line.startsWith("\t")) {
      inLogins = true;
      current = null;
      continue;
    }

    if (!inLogins) {
      continue;
    }

    if (
      /^[a-zA-Z0-9_-]+\s*:/.test(line) &&
      !line.startsWith(" ") &&
      !line.startsWith("\t") &&
      !line.startsWith("-")
    ) {
      inLogins = false;
      current = null;
      break;
    }

    if (trimmed === "-" || trimmed.startsWith("- ")) {
      current = {};
      rawItems.push(current);
      if (trimmed.startsWith("- ")) {
        const rest = trimmed.slice(2).trim();
        if (rest) {
          applyKeyVal(current, rest);
        }
      }
      continue;
    }

    if (current) {
      applyKeyVal(current, trimmed);
    }
  }

  const results: ParsedTeaLogin[] = [];
  for (const raw of rawItems) {
    const parsedEndpoint = parseGiteaEndpoint(raw.url);
    const name = raw.name?.trim() || "";
    const user = raw.user?.trim() || "";
    const loginName = name || user || parsedEndpoint?.hostname || "";
    if (!loginName) {
      continue;
    }
    const giteaUsername = user || null;
    const rawToken = raw.token?.trim() || "";
    const token = rawToken && !CONTROL_CHAR_REGEX.test(rawToken) ? rawToken : null;
    const sshKeyPath = resolveExistingSshKeyPath(raw.ssh_key, homeDir, options?.checkSshKeyExists);
    const isDefault = (raw.default?.trim().toLowerCase() ?? "") === "true";

    results.push({
      source: "tea",
      gitProvider: "gitea",
      loginName,
      giteaUrl: parsedEndpoint?.baseUrl ?? null,
      giteaHostname: parsedEndpoint?.hostname ?? null,
      giteaUsername,
      token,
      sshKeyPath,
      isDefault,
    });
  }

  return results;
}

export function parseGlabLoginsFromYaml(
  yamlContent: string,
  options?: {
    homeDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const lines = yamlContent.split(/\r?\n/);

  interface RawGlabHostItem {
    hostKey: string;
    token?: string;
    user?: string;
    api_protocol?: string;
    http_protocol?: string;
    ssh_key?: string;
    default?: string;
  }

  const rawItems: RawGlabHostItem[] = [];
  let current: RawGlabHostItem | null = null;
  let inHosts = false;
  let hostKeyIndent: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = line.match(/^[ \t]*/)?.[0].length ?? 0;

    if (indent === 0) {
      if (/^hosts\s*:/.test(trimmed)) {
        inHosts = true;
        current = null;
        hostKeyIndent = null;
      } else if (/^[a-zA-Z0-9_.-]+\s*:/.test(trimmed)) {
        inHosts = false;
        current = null;
      }
      continue;
    }

    if (!inHosts) {
      continue;
    }

    const uncommented = trimmed.replace(/\s+#.*$/, "").trim();
    if (uncommented.endsWith(":") && (hostKeyIndent === null || indent <= hostKeyIndent)) {
      const rawHostKey = stripYamlScalar(uncommented.slice(0, -1));
      if (!rawHostKey) {
        continue;
      }
      hostKeyIndent = indent;
      current = { hostKey: rawHostKey };
      rawItems.push(current);
      continue;
    }

    if (current && hostKeyIndent !== null && indent > hostKeyIndent) {
      const match = uncommented.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!match) {
        continue;
      }
      const key = match[1].toLowerCase();
      const val = stripYamlScalar(match[2]);
      if (key === "token" || key === "oauth_token" || key === "job_token") {
        if (!current.token && val) {
          current.token = val;
        }
      } else if (key === "user" || key === "username") {
        if (!current.user && val) {
          current.user = val;
        }
      } else if (key === "api_protocol") {
        current.api_protocol = val;
      } else if (key === "http_protocol") {
        current.http_protocol = val;
      } else if (key === "ssh_key") {
        current.ssh_key = val;
      } else if (key === "default") {
        current.default = val;
      }
    }
  }

  const results: ParsedTeaLogin[] = [];
  for (const raw of rawItems) {
    const proto =
      raw.api_protocol?.toLowerCase() === "http" || raw.http_protocol?.toLowerCase() === "http"
        ? "http"
        : "https";
    const candidateUrl =
      raw.hostKey.startsWith("http://") || raw.hostKey.startsWith("https://")
        ? raw.hostKey
        : `${proto}://${raw.hostKey}`;
    const parsedEndpoint = parseGiteaEndpoint(candidateUrl);
    const user = raw.user?.trim() || "";
    const rawToken = raw.token?.trim() || "";
    const token = rawToken && !CONTROL_CHAR_REGEX.test(rawToken) ? rawToken : null;
    const sshKeyPath = resolveExistingSshKeyPath(raw.ssh_key, homeDir, options?.checkSshKeyExists);
    if (!user && !token && !parsedEndpoint) {
      continue;
    }
    const loginName = raw.hostKey || user || parsedEndpoint?.hostname || "gitlab";
    results.push({
      source: "glab",
      gitProvider: "gitlab",
      loginName,
      giteaUrl: parsedEndpoint?.baseUrl ?? "https://gitlab.com",
      giteaHostname: parsedEndpoint?.hostname ?? "gitlab.com",
      giteaUsername: user || null,
      token,
      sshKeyPath,
      isDefault: raw.default?.toLowerCase() === "true" || results.length === 0,
    });
  }

  return results;
}

export function parseGhLoginsFromYaml(
  yamlContent: string,
  options?: {
    homeDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const lines = yamlContent.split(/\r?\n/);

  interface RawGhHostItem {
    hostKey: string;
    user?: string;
    hostToken?: string;
    userTokens: Record<string, string>;
    ssh_key?: string;
  }

  const rawItems: RawGhHostItem[] = [];
  let current: RawGhHostItem | null = null;
  let inUsersBlock = false;
  let usersIndent = 0;
  let currentSubUser: string | null = null;
  let subUserIndent: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = line.match(/^[ \t]*/)?.[0].length ?? 0;
    const uncommented = trimmed.replace(/\s+#.*$/, "").trim();

    if (indent === 0 && uncommented.endsWith(":")) {
      const rawHostKey = stripYamlScalar(uncommented.slice(0, -1));
      inUsersBlock = false;
      currentSubUser = null;
      subUserIndent = null;
      if (!rawHostKey) {
        current = null;
        continue;
      }
      current = { hostKey: rawHostKey, userTokens: {} };
      rawItems.push(current);
      continue;
    }

    if (current && indent > 0) {
      if (inUsersBlock && indent <= usersIndent) {
        inUsersBlock = false;
        currentSubUser = null;
        subUserIndent = null;
      }

      if (inUsersBlock) {
        if (uncommented.endsWith(":") && (subUserIndent === null || indent <= subUserIndent)) {
          const parsedSubUser = stripYamlScalar(uncommented.slice(0, -1));
          if (parsedSubUser) {
            subUserIndent = indent;
            currentSubUser = parsedSubUser;
          }
          continue;
        }
        if (currentSubUser && subUserIndent !== null && indent > subUserIndent) {
          const match = uncommented.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
          if (match) {
            const key = match[1].toLowerCase();
            const val = stripYamlScalar(match[2]);
            if (
              (key === "oauth_token" || key === "token") &&
              val &&
              !current.userTokens[currentSubUser]
            ) {
              current.userTokens[currentSubUser] = val;
            }
          }
        }
        continue;
      }

      if (/^users\s*:\s*$/i.test(uncommented)) {
        inUsersBlock = true;
        usersIndent = indent;
        currentSubUser = null;
        subUserIndent = null;
        continue;
      }

      const match = uncommented.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!match) {
        continue;
      }
      const key = match[1].toLowerCase();
      const val = stripYamlScalar(match[2]);
      if ((key === "user" || key === "username") && val && !current.user) {
        current.user = val;
      } else if ((key === "oauth_token" || key === "token") && val && !current.hostToken) {
        current.hostToken = val;
      } else if (key === "ssh_key" && val && !current.ssh_key) {
        current.ssh_key = val;
      }
    }
  }

  const results: ParsedTeaLogin[] = [];
  for (const raw of rawItems) {
    const user = raw.user?.trim() || Object.keys(raw.userTokens)[0] || "";
    const matchedUserToken = user ? raw.userTokens[user] : undefined;
    const rawToken = (
      matchedUserToken ??
      raw.hostToken ??
      Object.values(raw.userTokens)[0] ??
      ""
    ).trim();
    const token = rawToken && !CONTROL_CHAR_REGEX.test(rawToken) ? rawToken : null;
    if (!user && !token) {
      continue;
    }
    const candidateUrl =
      raw.hostKey.startsWith("http://") || raw.hostKey.startsWith("https://")
        ? raw.hostKey
        : `https://${raw.hostKey}`;
    const parsedEndpoint = parseGiteaEndpoint(candidateUrl);
    const sshKeyPath = resolveExistingSshKeyPath(raw.ssh_key, homeDir, options?.checkSshKeyExists);
    results.push({
      source: "gh",
      gitProvider: "github",
      loginName: raw.hostKey,
      giteaUrl: parsedEndpoint?.baseUrl ?? "https://github.com",
      giteaHostname: parsedEndpoint?.hostname ?? "github.com",
      giteaUsername: user || null,
      token,
      sshKeyPath,
      isDefault: raw.hostKey.toLowerCase() === "github.com" || results.length === 0,
    });
  }

  return results;
}

function readLoginsFromYamlFiles(
  paths: readonly string[],
  parser: (
    content: string,
    options?: {
      homeDir?: string;
      checkSshKeyExists?: (candidatePath: string) => boolean;
    },
  ) => ParsedTeaLogin[],
  options?: {
    homeDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const seenFiles = new Set<string>();
  const seenLogins = new Set<string>();
  const allLogins: ParsedTeaLogin[] = [];

  for (const candidatePath of paths) {
    let realCandidate = path.resolve(candidatePath);
    try {
      if (!fs.existsSync(candidatePath) || !fs.statSync(candidatePath).isFile()) {
        continue;
      }
      realCandidate = fs.realpathSync(candidatePath);
    } catch {
      continue;
    }
    if (seenFiles.has(realCandidate)) {
      continue;
    }
    seenFiles.add(realCandidate);

    try {
      const content = fs.readFileSync(realCandidate, "utf8");
      const parsed = parser(content, options);
      for (const login of parsed) {
        const key = `${login.source ?? "tea"}:${login.loginName.toLowerCase()}`;
        if (seenLogins.has(key)) {
          continue;
        }
        seenLogins.add(key);
        allLogins.push(login);
      }
    } catch {
      // Ignore unreadable config files
    }
  }

  return allLogins;
}

export function readHostTeaLogins(
  hostTeaConfigPaths?: readonly string[],
  options?: {
    homeDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const paths = hostTeaConfigPaths ?? getDefaultHostTeaConfigPaths(process.env, homeDir);
  return readLoginsFromYamlFiles(paths, parseTeaLoginsFromYaml, options);
}

export function readHostGlabLogins(
  hostGlabConfigPaths?: readonly string[],
  options?: {
    homeDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const paths = hostGlabConfigPaths ?? getDefaultHostGlabConfigPaths(process.env, homeDir);
  return readLoginsFromYamlFiles(paths, parseGlabLoginsFromYaml, options);
}

export function readHostGhLogins(
  hostGhConfigPaths?: readonly string[],
  options?: {
    homeDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
  },
): ParsedTeaLogin[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const paths = hostGhConfigPaths ?? getDefaultHostGhConfigPaths(process.env, homeDir);
  return readLoginsFromYamlFiles(paths, parseGhLoginsFromYaml, options);
}

function resolveEffectiveCliPaths(options?: {
  hostGtConfigDirs?: readonly string[];
  hostTeaConfigPaths?: readonly string[];
  hostGlabConfigPaths?: readonly string[];
  hostGhConfigPaths?: readonly string[];
  homeDir?: string;
}): {
  gtDirs: readonly string[] | undefined;
  teaPaths: readonly string[] | undefined;
  glabPaths: readonly string[] | undefined;
  ghPaths: readonly string[] | undefined;
} {
  const hasExplicitGiteaOverride =
    options?.homeDir === undefined &&
    (options?.hostTeaConfigPaths !== undefined || options?.hostGtConfigDirs !== undefined);
  return {
    gtDirs: options?.hostGtConfigDirs ?? (hasExplicitGiteaOverride ? [] : undefined),
    teaPaths: options?.hostTeaConfigPaths ?? (hasExplicitGiteaOverride ? [] : undefined),
    glabPaths: options?.hostGlabConfigPaths ?? (hasExplicitGiteaOverride ? [] : undefined),
    ghPaths: options?.hostGhConfigPaths ?? (hasExplicitGiteaOverride ? [] : undefined),
  };
}

function matchLoginByName(
  logins: readonly ParsedTeaLogin[],
  targetName: string,
): ParsedTeaLogin | null {
  const exact = logins.find((l) => l.loginName === targetName);
  if (exact) {
    return exact;
  }
  const lower = targetName.toLowerCase();
  return (
    logins.find((l) => l.loginName.toLowerCase() === lower) ??
    logins.find((l) => l.giteaUsername?.toLowerCase() === lower) ??
    logins.find((l) => l.giteaHostname?.toLowerCase() === lower) ??
    null
  );
}

function matchGtLoginByEndpointAndUser(
  gtLogins: readonly ParsedTeaLogin[],
  serverUrl: string | null | undefined,
  username: string | null | undefined,
): ParsedTeaLogin | null {
  const baseUrl = parseGiteaEndpoint(serverUrl)?.baseUrl;
  const lowerUser = username?.trim().toLowerCase();
  if (!baseUrl || !lowerUser) {
    return null;
  }
  return (
    gtLogins.find(
      (g) =>
        parseGiteaEndpoint(g.giteaUrl)?.baseUrl === baseUrl &&
        g.giteaUsername?.trim().toLowerCase() === lowerUser,
    ) ?? null
  );
}

function selectLoginFromUnDedupedList(
  requestedLoginName: string,
  allLogins: readonly ParsedTeaLogin[],
  fallbackHint?: { serverUrl?: string | null; username?: string | null },
): ParsedTeaLogin | null {
  const needle = requestedLoginName.trim();
  if (!needle) {
    return null;
  }
  const prefixMatch = needle.match(/^(gt|tea|glab|gh):(.+)$/i);
  const requestedSource = prefixMatch
    ? (prefixMatch[1].toLowerCase() as "gt" | "tea" | "glab" | "gh")
    : null;
  const targetName = prefixMatch ? prefixMatch[2].trim() : needle;
  if (!targetName) {
    return null;
  }

  const gtLogins = allLogins.filter((l) => l.source === "gt");
  const teaLogins = allLogins.filter((l) => (l.source ?? "tea") === "tea");

  // CTO Revision 2: search un-deduplicated logins; tea:<name> upgrades/falls back to matching gt account
  if (requestedSource === "tea") {
    const teaMatch = matchLoginByName(teaLogins, targetName);
    if (teaMatch) {
      const gtUpgrade = matchGtLoginByEndpointAndUser(
        gtLogins,
        teaMatch.giteaUrl,
        teaMatch.giteaUsername,
      );
      if (gtUpgrade?.token) {
        return {
          ...teaMatch,
          source: "gt",
          token: gtUpgrade.token,
          sshKeyPath: teaMatch.sshKeyPath ?? gtUpgrade.sshKeyPath,
        };
      }
      return teaMatch;
    }
    return (
      matchGtLoginByEndpointAndUser(gtLogins, fallbackHint?.serverUrl, fallbackHint?.username) ??
      matchLoginByName(gtLogins, targetName)
    );
  }

  const pool = requestedSource
    ? allLogins.filter((l) => (l.source ?? "tea") === requestedSource)
    : allLogins;
  return matchLoginByName(pool, targetName);
}

export function findHostTeaLoginByName(
  requestedLoginName: string,
  hostTeaConfigPaths?: readonly string[],
  options?: {
    homeDir?: string;
    hostGtConfigDirs?: readonly string[];
    hostGlabConfigPaths?: readonly string[];
    hostGhConfigPaths?: readonly string[];
    excludeDataDir?: string;
    checkSshKeyExists?: (candidatePath: string) => boolean;
    fallbackHint?: { serverUrl?: string | null; username?: string | null };
  },
): ParsedTeaLogin | null {
  const { gtDirs, teaPaths, glabPaths, ghPaths } = resolveEffectiveCliPaths({
    hostGtConfigDirs: options?.hostGtConfigDirs,
    hostTeaConfigPaths,
    hostGlabConfigPaths: options?.hostGlabConfigPaths,
    hostGhConfigPaths: options?.hostGhConfigPaths,
    homeDir: options?.homeDir,
  });
  const allLogins = [
    ...readHostGtLoginsFromFiles(gtDirs, options),
    ...readHostTeaLogins(teaPaths, options),
    ...readHostGlabLogins(glabPaths, options),
    ...readHostGhLogins(ghPaths, options),
  ];
  return selectLoginFromUnDedupedList(requestedLoginName, allLogins, options?.fallbackHint);
}

export async function findHostTeaLoginByNameAsync(
  requestedLoginName: string,
  hostTeaConfigPaths?: readonly string[],
  options?: {
    homeDir?: string;
    hostGtConfigDirs?: readonly string[];
    hostGlabConfigPaths?: readonly string[];
    hostGhConfigPaths?: readonly string[];
    excludeDataDir?: string;
    realGtBin?: string;
    readGtTokenAsync?: ReadGtTokenAsyncFn;
    timeoutMs?: number;
    checkSshKeyExists?: (candidatePath: string) => boolean;
    fallbackHint?: { serverUrl?: string | null; username?: string | null };
  },
): Promise<ParsedTeaLogin | null> {
  const { gtDirs, teaPaths, glabPaths, ghPaths } = resolveEffectiveCliPaths({
    hostGtConfigDirs: options?.hostGtConfigDirs,
    hostTeaConfigPaths,
    hostGlabConfigPaths: options?.hostGlabConfigPaths,
    hostGhConfigPaths: options?.hostGhConfigPaths,
    homeDir: options?.homeDir,
  });
  const gtLoginsRaw = readHostGtLoginsFromFiles(gtDirs, options);
  const gtLogins = await hydrateGtKeyringTokensAsync(gtLoginsRaw, {
    budgetMs: options?.timeoutMs ?? 2500,
    realGtBin: options?.realGtBin,
    excludeDataDir: options?.excludeDataDir,
    readGtTokenAsync: options?.readGtTokenAsync,
  });
  const allLogins = [
    ...gtLogins,
    ...readHostTeaLogins(teaPaths, options),
    ...readHostGlabLogins(glabPaths, options),
    ...readHostGhLogins(ghPaths, options),
  ];
  return selectLoginFromUnDedupedList(requestedLoginName, allLogins, options?.fallbackHint);
}

export function normalizeMemberIdSlug(raw: string, fallback = "member"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-._]+$/, "");
  const candidate = (cleaned || fallback).slice(0, 64);
  if (candidate === SYSTEM_BOT_MEMBER_ID) {
    return "system-bot-user";
  }
  const parsed = TeamMemberIdSchema.safeParse(candidate);
  return parsed.success ? parsed.data : fallback;
}

function isValidEmailAddress(email: string | null | undefined): email is string {
  if (typeof email !== "string") {
    return false;
  }
  const trimmed = email.trim();
  return trimmed.length >= 3 && trimmed.includes("@") && !/\s/.test(trimmed);
}

function normalizeEmailLocalPart(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\s+/g, ".")
    .replace(/[^a-zA-Z0-9._+-]/g, "");
  return cleaned || "user";
}

export async function readHostGitGlobalIdentity(options?: {
  timeoutMs?: number;
  gitConfigFile?: string;
  signal?: AbortSignal;
}): Promise<GitGlobalIdentity> {
  if (options?.signal?.aborted) {
    return { name: null, email: null };
  }
  const timeoutMs = options?.timeoutMs ?? 1500;
  const scopeArgs = options?.gitConfigFile ? ["--file", options.gitConfigFile] : ["--global"];

  const readKey = async (key: string): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync("git", ["config", ...scopeArgs, "--get", key], {
        timeout: timeoutMs,
        signal: options?.signal,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
      });
      const val = stdout.trim();
      return val.length > 0 ? val : null;
    } catch {
      return null;
    }
  };

  const [name, email] = await Promise.all([readKey("user.name"), readKey("user.email")]);
  return { name, email };
}

export async function defaultFetchGiteaUserProfile(params: {
  baseUrl: string;
  token: string;
  loginName: string;
  signal?: AbortSignal;
}): Promise<GiteaUserProfileResponse | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  const onAbort = () => controller.abort();
  params.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const endpoint = `${params.baseUrl.replace(/\/+$/, "")}/api/v1/user`;
    const response = await fetch(endpoint, {
      method: "GET",
      headers: {
        Authorization: `token ${params.token}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as Record<string, unknown>;
    if (!data || typeof data !== "object") {
      return null;
    }
    return {
      login: typeof data.login === "string" ? data.login : null,
      full_name: typeof data.full_name === "string" ? data.full_name : null,
      email: typeof data.email === "string" ? data.email : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onAbort);
  }
}

export function findBoundMemberId(
  suggestedId: string,
  giteaUsername: string | null,
  existingRosterMembers: readonly TeamMemberProfile[],
  options?: {
    giteaUrl?: string | null;
    gitProvider?: GitProviderKind | null;
    memberGiteaUrls?: Readonly<Record<string, string | null | undefined>>;
    memberPlatformBindings?: Readonly<Record<string, readonly MemberPlatformBindingHint[]>>;
  },
): string | null {
  const lowerGiteaUser = giteaUsername?.toLowerCase() ?? null;
  const parsedAccUrl = parseGiteaEndpoint(options?.giteaUrl);
  const normalizedAccUrl = parsedAccUrl?.baseUrl ?? null;
  const normalizedAccHost = parsedAccUrl?.host ?? null;

  if (options?.memberPlatformBindings && normalizedAccHost) {
    const boundMember = existingRosterMembers.find((m) => {
      const bindings = options.memberPlatformBindings?.[m.id];
      if (!bindings || bindings.length === 0) {
        return false;
      }
      return bindings.some((b) => {
        if (options.gitProvider && b.provider && b.provider !== options.gitProvider) {
          return false;
        }
        const boundParsed = parseGiteaEndpoint(b.serverUrl);
        if (!boundParsed || boundParsed.host !== normalizedAccHost) {
          return false;
        }
        if (lowerGiteaUser && b.username) {
          return b.username.toLowerCase() === lowerGiteaUser;
        }
        return true;
      });
    });
    if (boundMember) {
      return boundMember.id;
    }
  }

  const byId = existingRosterMembers.find((m) => m.id === suggestedId);
  if (byId) {
    return byId.id;
  }

  if (lowerGiteaUser !== null) {
    const byLegacyUsername = existingRosterMembers.find((m) => {
      if (options?.gitProvider === "github") {
        if (m.gitProvider !== "github" && !m.githubUsername) {
          return false;
        }
        const ghUser = (m.githubUsername ?? m.gitUsername)?.toLowerCase();
        return ghUser === lowerGiteaUser;
      }
      const existingUsername = (
        m.giteaUsername || (m.gitProvider !== "github" ? m.gitUsername : undefined)
      )?.toLowerCase();
      if (existingUsername !== lowerGiteaUser) {
        return false;
      }
      const normalizedExistingUrl =
        parseGiteaEndpoint(options?.memberGiteaUrls?.[m.id])?.baseUrl ?? null;
      if (normalizedExistingUrl && normalizedAccUrl && normalizedExistingUrl !== normalizedAccUrl) {
        return false;
      }
      return true;
    });
    if (byLegacyUsername) {
      return byLegacyUsername.id;
    }
  }

  return null;
}

export function isAlreadyInRoster(
  suggestedId: string,
  giteaUsername: string | null,
  existingRosterMembers: readonly TeamMemberProfile[],
  options?: {
    giteaUrl?: string | null;
    gitProvider?: GitProviderKind | null;
    memberGiteaUrls?: Readonly<Record<string, string | null | undefined>>;
    memberPlatformBindings?: Readonly<Record<string, readonly MemberPlatformBindingHint[]>>;
  },
): boolean {
  return findBoundMemberId(suggestedId, giteaUsername, existingRosterMembers, options) !== null;
}

export function inferServerHintFromRemoteUrl(remoteUrl: string): DetectedServerHint | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) {
    return null;
  }
  let serverUrl: string | null = null;
  let hostname = "";

  const parsedHttp = parseGiteaEndpoint(trimmed);
  if (parsedHttp) {
    serverUrl = parsedHttp.origin;
    hostname = parsedHttp.hostname;
  } else {
    const scpMatch = trimmed.match(/^(?:[^@:/\s]+@)?([^:/\s]+):(?![/]).+$/);
    if (scpMatch && !trimmed.includes("://")) {
      hostname = scpMatch[1].toLowerCase();
      serverUrl = `https://${hostname}`;
    } else {
      const sshUrlMatch = trimmed.match(/^ssh:\/\/(?:[^@/\s]+@)?([^:/\s]+)(?::\d+)?\/.+$/i);
      if (sshUrlMatch) {
        hostname = sshUrlMatch[1].toLowerCase();
        serverUrl = `https://${hostname}`;
      }
    }
  }

  if (!serverUrl || !hostname) {
    return null;
  }

  let gitProvider: GitProviderKind = "gitea";
  if (hostname === "github.com" || hostname.endsWith(".github.com")) {
    gitProvider = "github";
    serverUrl = "https://github.com";
  } else if (hostname === "gitlab.com" || hostname.includes("gitlab")) {
    gitProvider = "gitlab";
  } else if (
    hostname === "gitee.com" ||
    hostname.endsWith(".gitee.com") ||
    hostname.includes("codeup") ||
    hostname.includes("bitbucket")
  ) {
    gitProvider = "generic";
  }

  return { gitProvider, serverUrl };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
  onTimeout?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve(fallback);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function discoverHostAccountsWithSecrets(
  options?: HostDiscoveryOptions,
): Promise<DiscoveredHostAccountInternal[]> {
  const startedAtMs = Date.now();
  const budgetMs = options?.timeoutMs ?? 2500;
  const homeDir = options?.homeDir ?? os.homedir();
  const existingRoster = options?.existingRosterMembers ?? [];
  const existingMemberGiteaUrls = options?.existingMemberGiteaUrls;
  const existingMemberPlatformBindings = options?.existingMemberPlatformBindings;
  const { gtDirs, teaPaths, glabPaths, ghPaths } = resolveEffectiveCliPaths(options);
  const gtLoginsRaw = readHostGtLoginsFromFiles(gtDirs, {
    homeDir,
    excludeDataDir: options?.excludeDataDir,
  });
  const teaLogins = readHostTeaLogins(teaPaths, { homeDir });
  const glabLogins = readHostGlabLogins(glabPaths, { homeDir });
  const ghLogins = readHostGhLogins(ghPaths, { homeDir });

  const overallController = new AbortController();

  // Stage A: hydrate gt keyring tokens asynchronously within total budget (never synchronous)
  let stageATimedOut = false;
  const gtLogins = await hydrateGtKeyringTokensAsync(gtLoginsRaw, {
    budgetMs,
    realGtBin: options?.realGtBin,
    excludeDataDir: options?.excludeDataDir,
    readGtTokenAsync: options?.readGtTokenAsync,
    overallSignal: overallController.signal,
    onTimeout: () => {
      stageATimedOut = true;
    },
  });

  // Deduplication applies ONLY to discovery display and auto-seeding
  const allCliLogins = dedupeDiscoveredCliLogins([
    ...gtLogins,
    ...teaLogins,
    ...glabLogins,
    ...ghLogins,
  ]);
  const remainingBudgetMs = stageATimedOut ? 0 : Math.max(0, budgetMs - (Date.now() - startedAtMs));

  let gitGlobal: GitGlobalIdentity = { name: null, email: null };
  let apiProfiles: (GiteaUserProfileResponse | null)[] = allCliLogins.map(() => null);

  if (remainingBudgetMs > 0) {
    const resolveGitGlobal = async (): Promise<GitGlobalIdentity> => {
      if (options?.gitGlobalIdentity) {
        if (typeof options.gitGlobalIdentity === "function") {
          return options.gitGlobalIdentity();
        }
        return options.gitGlobalIdentity;
      }
      return readHostGitGlobalIdentity({
        timeoutMs: Math.min(1500, remainingBudgetMs),
        gitConfigFile: options?.gitGlobalConfigPath,
        signal: overallController.signal,
      });
    };

    const fetchProfileFn: FetchGiteaUserProfileFn | null =
      options?.skipNetworkFetch || options?.fetchUserProfile === null
        ? null
        : (options?.fetchUserProfile ?? defaultFetchGiteaUserProfile);

    [gitGlobal, apiProfiles] = await withTimeout(
      Promise.all([
        resolveGitGlobal().catch((): GitGlobalIdentity => ({ name: null, email: null })),
        Promise.all(
          allCliLogins.map(async (login) => {
            const src = login.source ?? "tea";
            const isGiteaSource = src === "gt" || src === "tea";
            if (!isGiteaSource || !fetchProfileFn || !login.token || !login.giteaUrl) {
              return null;
            }
            const reqController = new AbortController();
            const onOverallAbort = () => reqController.abort();
            overallController.signal.addEventListener("abort", onOverallAbort, { once: true });
            try {
              return await withTimeout(
                fetchProfileFn({
                  baseUrl: login.giteaUrl,
                  token: login.token,
                  loginName: login.loginName,
                  signal: reqController.signal,
                }).catch(() => null),
                Math.min(2000, remainingBudgetMs),
                null,
                () => reqController.abort(),
              );
            } finally {
              overallController.signal.removeEventListener("abort", onOverallAbort);
            }
          }),
        ),
      ]),
      remainingBudgetMs,
      [{ name: null, email: null }, allCliLogins.map(() => null)] as [
        GitGlobalIdentity,
        (GiteaUserProfileResponse | null)[],
      ],
      () => overallController.abort(),
    );
  }

  const gitGlobalName = gitGlobal.name?.trim() || null;
  const gitGlobalEmail = isValidEmailAddress(gitGlobal.email) ? gitGlobal.email.trim() : null;
  const gitGlobalEmailPrefix = gitGlobalEmail ? gitGlobalEmail.split("@")[0].trim() : null;

  const results: DiscoveredHostAccountInternal[] = [];
  const usedSuggestedIds = new Set<string>();

  const allocateUniqueSuggestedId = (primaryRaw: string, secondaryRaw: string): string => {
    const base = normalizeMemberIdSlug(primaryRaw);
    if (!usedSuggestedIds.has(base)) {
      usedSuggestedIds.add(base);
      return base;
    }
    const alt = normalizeMemberIdSlug(secondaryRaw);
    if (!usedSuggestedIds.has(alt)) {
      usedSuggestedIds.add(alt);
      return alt;
    }
    const combined = normalizeMemberIdSlug(`${base}-${alt}`);
    if (!usedSuggestedIds.has(combined)) {
      usedSuggestedIds.add(combined);
      return combined;
    }
    let counter = 2;
    while (true) {
      const suffix = `-${counter}`;
      const truncatedBase = base.slice(0, Math.max(1, 64 - suffix.length)).replace(/[-._]+$/, "");
      const candidate = normalizeMemberIdSlug(`${truncatedBase || "member"}${suffix}`);
      if (!usedSuggestedIds.has(candidate)) {
        usedSuggestedIds.add(candidate);
        return candidate;
      }
      counter += 1;
    }
  };

  if (allCliLogins.length > 0) {
    const isSingleCliLogin = allCliLogins.length === 1;

    for (let i = 0; i < allCliLogins.length; i += 1) {
      const login = allCliLogins[i];
      const apiProfile = apiProfiles[i] ?? null;
      const apiLogin = apiProfile?.login?.trim() || null;
      const apiFullName = apiProfile?.full_name?.trim() || null;
      const apiEmail = isValidEmailAddress(apiProfile?.email) ? apiProfile.email.trim() : null;

      const effectiveGiteaUsername = login.giteaUsername || apiLogin || login.loginName;
      const suggestedId = allocateUniqueSuggestedId(effectiveGiteaUsername, login.loginName);

      const matchTokens = [effectiveGiteaUsername, login.loginName, apiLogin]
        .filter((v): v is string => Boolean(v))
        .map((v) => v.toLowerCase());

      const matchesGitGlobal = Boolean(
        (gitGlobalName && matchTokens.includes(gitGlobalName.toLowerCase())) ||
        (gitGlobalEmailPrefix && matchTokens.includes(gitGlobalEmailPrefix.toLowerCase())),
      );

      let suggestedEmail: string;
      if (apiEmail) {
        suggestedEmail = apiEmail;
      } else if (matchesGitGlobal && gitGlobalEmail) {
        suggestedEmail = gitGlobalEmail;
      } else if (isSingleCliLogin && gitGlobalEmail) {
        suggestedEmail = gitGlobalEmail;
      } else {
        const localPart = normalizeEmailLocalPart(effectiveGiteaUsername || suggestedId);
        const hostPart = login.giteaHostname || "gitea.local";
        suggestedEmail = `${localPart}@${hostPart}`;
      }

      let suggestedName: string;
      if (apiFullName) {
        suggestedName = apiFullName;
      } else if ((matchesGitGlobal || isSingleCliLogin) && gitGlobalName) {
        suggestedName = gitGlobalName;
      } else if (apiLogin) {
        suggestedName = apiLogin;
      } else {
        suggestedName = effectiveGiteaUsername || login.loginName || suggestedId;
      }

      const tokenPreview = maskSecret(login.token);
      const sshKeyPathPreview = formatSshKeyPathPreview(login.sshKeyPath ?? undefined);

      const provider = login.gitProvider ?? "gitea";
      const boundMemberId = findBoundMemberId(suggestedId, effectiveGiteaUsername, existingRoster, {
        giteaUrl: login.giteaUrl,
        gitProvider: provider,
        memberGiteaUrls: existingMemberGiteaUrls,
        memberPlatformBindings: existingMemberPlatformBindings,
      });

      const publicAccount = DiscoveredHostAccountSchema.parse({
        source: login.source ?? "tea",
        gitProvider: provider,
        loginName: login.loginName,
        suggestedId,
        suggestedName,
        suggestedEmail,
        giteaUrl: login.giteaUrl,
        giteaUsername: effectiveGiteaUsername,
        hasToken: tokenPreview !== null,
        tokenPreview,
        hasSshKey: sshKeyPathPreview !== null,
        sshKeyPathPreview,
        isDefault: login.isDefault,
        alreadyInRoster: boundMemberId !== null,
        boundMemberId,
      });

      results.push({
        publicAccount,
        rawToken: login.token,
        rawSshKeyPath: login.sshKeyPath,
      });
    }

    return results;
  }

  // Fallback to git-global when no CLI logins exist on host
  if (gitGlobalName || gitGlobalEmail) {
    const suggestedId = allocateUniqueSuggestedId(
      gitGlobalEmailPrefix || gitGlobalName || "git-user",
      "git-global",
    );
    const suggestedName = gitGlobalName || gitGlobalEmailPrefix || suggestedId;
    const suggestedEmail = gitGlobalEmail || `${suggestedId}@git.local`;
    const loginName = gitGlobalEmailPrefix || suggestedId;
    const boundMemberId = findBoundMemberId(suggestedId, null, existingRoster);

    const publicAccount = DiscoveredHostAccountSchema.parse({
      source: "git-global",
      gitProvider: "gitea",
      loginName,
      suggestedId,
      suggestedName,
      suggestedEmail,
      giteaUrl: null,
      giteaUsername: null,
      hasToken: false,
      tokenPreview: null,
      hasSshKey: false,
      sshKeyPathPreview: null,
      isDefault: true,
      alreadyInRoster: boundMemberId !== null,
      boundMemberId,
    });

    results.push({
      publicAccount,
      rawToken: null,
      rawSshKeyPath: null,
    });
  }

  return results;
}

export async function discoverHostAccounts(
  options?: HostDiscoveryOptions,
): Promise<DiscoveredHostAccount[]> {
  const internal = await discoverHostAccountsWithSecrets(options);
  return internal.map((item) => item.publicAccount);
}
