import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MemberCredentialsInputSchema,
  PlatformCredentialIdSchema,
  teamCollabSyncHostAccountsRpc,
  TeamMemberIdSchema,
  TeamMemberProfileSchema,
  type DetectedServerHint,
  type DiscoveredHostAccount,
  type GitProviderKind,
  type MemberCredentialStatus,
  type MemberCredentialsInput,
  type PlatformCredentialInput,
  type PlatformCredentialStatus,
  type RosterMemberStatus,
  type TeamCollabSyncHostAccountsInput,
  type TeamCollabSyncHostAccountsOutput,
  type TeamMemberProfile,
  type TeamMemberProfileInput,
} from "../shared/contracts.js";
import {
  discoverHostAccountsWithSecrets,
  findBoundMemberId,
  findHostTeaLoginByName,
  findHostTeaLoginByNameAsync,
  parseGiteaEndpoint,
  type DiscoveredHostAccountInternal,
  type HostDiscoveryOptions,
  type MemberPlatformBindingHint,
  type ParsedTeaLogin,
} from "./host-discovery.js";

export interface PlatformCredentialRecord {
  id: string;
  provider: GitProviderKind;
  serverUrl: string;
  username?: string;
  token?: string;
  sshKeyPath?: string;
}

export interface MemberSecretRecord {
  gitProvider?: GitProviderKind;
  httpUsername?: string;
  giteaToken?: string;
  giteaUrl?: string;
  githubToken?: string;
  sshKeyPath?: string;
  platformCredentials?: PlatformCredentialRecord[];
  updatedAt: string;
}

function normalizeServerUrlForProvider(
  provider: GitProviderKind,
  rawUrl: string | null | undefined,
): string {
  const parsed = parseGiteaEndpoint(rawUrl);
  if (parsed) {
    return parsed.baseUrl;
  }
  if (provider === "github") {
    return "https://github.com";
  }
  if (provider === "gitlab") {
    return "https://gitlab.com";
  }
  return "";
}

function makeCredentialSlugId(
  provider: GitProviderKind,
  serverUrl: string,
  usedIds: Set<string>,
  preferredId?: string,
): string {
  if (preferredId && PlatformCredentialIdSchema.safeParse(preferredId).success) {
    if (!usedIds.has(preferredId)) {
      usedIds.add(preferredId);
      return preferredId;
    }
  }
  const parsed = parseGiteaEndpoint(serverUrl);
  const hostSlug = (parsed?.hostname || "default")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = `${provider}-${hostSlug || "default"}`;
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  let idx = 2;
  while (true) {
    const candidate = `${base}-${idx}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
    idx += 1;
  }
}

/**
 * Resolves the effective list of per-platform credentials for a member,
 * transparently normalizing legacy single-slot fields when `platformCredentials` is absent.
 */
export function resolveEffectivePlatformCredentials(
  rec?: MemberSecretRecord | null,
  member?: Pick<
    TeamMemberProfile,
    "gitProvider" | "gitUsername" | "giteaUsername" | "githubUsername"
  >,
): PlatformCredentialRecord[] {
  if (!rec) {
    return [];
  }
  if (Array.isArray(rec.platformCredentials)) {
    return rec.platformCredentials
      .filter((entry) =>
        Boolean(
          entry &&
          (entry.token ||
            entry.sshKeyPath ||
            (entry.provider === "gitea" && (entry.serverUrl || entry.username))),
        ),
      )
      .map((entry) => ({
        id: entry.id,
        provider: entry.provider,
        serverUrl: normalizeServerUrlForProvider(entry.provider, entry.serverUrl),
        ...(entry.username ? { username: entry.username } : {}),
        ...(entry.token ? { token: entry.token } : {}),
        ...(entry.sshKeyPath ? { sshKeyPath: entry.sshKeyPath } : {}),
      }));
  }

  const out: PlatformCredentialRecord[] = [];
  const hasGiteaSlot = Boolean(rec.giteaToken || rec.giteaUrl);
  const hasGithubSlot = Boolean(rec.githubToken);

  if (hasGiteaSlot) {
    let primaryProvider: GitProviderKind = "gitea";
    if (rec.gitProvider === "gitlab" || rec.gitProvider === "generic") {
      primaryProvider = rec.gitProvider;
    } else if (member?.gitProvider === "gitlab" || member?.gitProvider === "generic") {
      primaryProvider = member.gitProvider;
    }
    const primaryUrl = normalizeServerUrlForProvider(primaryProvider, rec.giteaUrl);
    const primaryUser =
      member?.giteaUsername ||
      (rec.gitProvider !== "github" ? member?.gitUsername || rec.httpUsername : undefined);
    out.push({
      id: "legacy-primary",
      provider: primaryProvider,
      serverUrl: primaryUrl,
      ...(primaryUser ? { username: primaryUser } : {}),
      ...(rec.giteaToken ? { token: rec.giteaToken } : {}),
      ...(rec.sshKeyPath ? { sshKeyPath: rec.sshKeyPath } : {}),
    });
  }

  if (hasGithubSlot) {
    const ghUser =
      member?.githubUsername ||
      (rec.gitProvider === "github" || member?.gitProvider === "github"
        ? member?.gitUsername || rec.httpUsername
        : undefined);
    out.push({
      id: "legacy-github",
      provider: "github",
      serverUrl: "https://github.com",
      ...(ghUser ? { username: ghUser } : {}),
      ...(rec.githubToken ? { token: rec.githubToken } : {}),
      ...(!hasGiteaSlot && rec.sshKeyPath ? { sshKeyPath: rec.sshKeyPath } : {}),
    });
  }

  if (!hasGiteaSlot && !hasGithubSlot && rec.sshKeyPath) {
    const sshProvider = rec.gitProvider ?? member?.gitProvider ?? "generic";
    const sshUrl = sshProvider === "github" ? "https://github.com" : "";
    const sshUser = member?.gitUsername || rec.httpUsername;
    out.push({
      id: "legacy-ssh",
      provider: sshProvider,
      serverUrl: sshUrl,
      ...(sshUser ? { username: sshUser } : {}),
      sshKeyPath: rec.sshKeyPath,
    });
  }

  return out;
}

interface SecretsFilePayload {
  version: 1;
  secrets: Record<string, MemberSecretRecord>;
  botSecrets?: Record<string, string>;
  giteaMigrationCompletedAt?: string;
}

export interface GiteaSecretsMigrationResult {
  alreadyCompleted: boolean;
  completedAt: string;
  migratedMemberIds: string[];
  strippedGiteaTokenCount: number;
  strippedPlatformEntryCount: number;
  preservedGithubMembers: string[];
  detectedGiteaHosts: string[];
}

const BOT_SECRET_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

function sanitizeBotSecretsMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (BOT_SECRET_KEY_PATTERN.test(k) && typeof v === "string" && v.length > 0) {
      out[k] = v;
    }
  }
  return out;
}

interface RosterFilePayload {
  version: 1;
  members: TeamMemberProfile[];
  removedIds: string[];
  initialHostSeeded?: boolean;
}

export function resolveTeamCollabDataDir(customDataDir?: string): string {
  if (customDataDir) {
    return path.resolve(customDataDir);
  }
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "team-collab");
}

export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore chmod error on platforms without POSIX permission bits
  }
}

export function writeFileAtomicSecure(filePath: string, content: string, mode = 0o600): void {
  ensurePrivateDir(path.dirname(filePath));
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${filePath}.tmp.${suffix}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    try {
      fs.chmodSync(tmpPath, mode);
    } catch {
      // Ignore chmod error if unsupported
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error on failed atomic write
    }
    throw err;
  }
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // Ignore chmod error if unsupported
  }
}

export function maskSecret(val: string | null | undefined): string | null {
  if (typeof val !== "string") {
    return null;
  }
  const trimmed = val.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length >= 8) {
    return `••••${trimmed.slice(-4)}`;
  }
  return "••••";
}

export function formatSshKeyPathPreview(rawPath: string | undefined): string | null {
  if (!rawPath) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }
  const home = os.homedir();
  if (home && trimmed.startsWith(home + path.sep)) {
    return `~${trimmed.slice(home.length)}`;
  }
  if (trimmed.length > 36) {
    return `…/${path.basename(trimmed)}`;
  }
  return trimmed;
}

export interface SecretStoreOptions {
  dataDir?: string;
  hostGtConfigDirs?: readonly string[];
  hostTeaConfigPaths?: readonly string[];
  hostDiscovery?: HostDiscoveryOptions;
}

export class SecretStore {
  readonly dataDir: string;
  readonly secretsPath: string;
  readonly rosterPath: string;
  private readonly hostGtConfigDirs?: readonly string[];
  private readonly hostTeaConfigPaths?: readonly string[];
  private readonly hostDiscoveryOptions?: HostDiscoveryOptions;
  private seedInFlight: Promise<{
    importedIds: string[];
    discoveredAccounts: DiscoveredHostAccount[];
  }> | null = null;
  private secretsCache: {
    mtimeMs: number;
    size: number;
    payload: SecretsFilePayload;
  } | null = null;
  private rosterCache: {
    mtimeMs: number;
    size: number;
    payload: RosterFilePayload;
  } | null = null;

  constructor(options?: SecretStoreOptions) {
    this.dataDir = resolveTeamCollabDataDir(options?.dataDir);
    this.secretsPath = path.join(this.dataDir, "secrets.json");
    this.rosterPath = path.join(this.dataDir, "roster.json");
    this.hostGtConfigDirs = options?.hostGtConfigDirs ?? options?.hostDiscovery?.hostGtConfigDirs;
    this.hostTeaConfigPaths =
      options?.hostTeaConfigPaths ?? options?.hostDiscovery?.hostTeaConfigPaths;
    this.hostDiscoveryOptions = options?.hostDiscovery;
    ensurePrivateDir(this.dataDir);
  }

  private getMemberGiteaUrlsMap(): Record<string, string | null | undefined> {
    const secrets = this.readSecretsFile().secrets;
    const map: Record<string, string | null | undefined> = {};
    for (const [id, rec] of Object.entries(secrets)) {
      map[id] = rec.giteaUrl ?? null;
    }
    return map;
  }

  private getMemberPlatformBindingsMap(
    roster: readonly TeamMemberProfile[],
  ): Record<string, readonly MemberPlatformBindingHint[]> {
    const secrets = this.readSecretsFile().secrets;
    const rosterById = new Map(roster.map((m) => [m.id, m]));
    const map: Record<string, readonly MemberPlatformBindingHint[]> = {};
    for (const [id, rec] of Object.entries(secrets)) {
      const entries = resolveEffectivePlatformCredentials(rec, rosterById.get(id));
      if (entries.length > 0) {
        map[id] = entries
          .filter((e) => Boolean(e.serverUrl))
          .map((e) => ({
            provider: e.provider,
            serverUrl: e.serverUrl,
            username: e.username ?? null,
          }));
      }
    }
    return map;
  }

  private getEffectiveDiscoveryOptions(
    settingsMembers: readonly TeamMemberProfile[] = [],
    overrideOptions?: HostDiscoveryOptions,
  ): HostDiscoveryOptions {
    const roster =
      overrideOptions?.existingRosterMembers ?? this.getEffectiveRoster(settingsMembers);
    return {
      ...this.hostDiscoveryOptions,
      ...(this.hostGtConfigDirs ? { hostGtConfigDirs: this.hostGtConfigDirs } : {}),
      ...(this.hostTeaConfigPaths ? { hostTeaConfigPaths: this.hostTeaConfigPaths } : {}),
      ...overrideOptions,
      excludeDataDir: overrideOptions?.excludeDataDir ?? this.dataDir,
      existingRosterMembers: roster,
      existingMemberGiteaUrls:
        overrideOptions?.existingMemberGiteaUrls ?? this.getMemberGiteaUrlsMap(),
      existingMemberPlatformBindings:
        overrideOptions?.existingMemberPlatformBindings ??
        this.getMemberPlatformBindingsMap(roster),
    };
  }

  private readSecretsFile(): SecretsFilePayload {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.secretsPath);
    } catch {
      this.secretsCache = null;
      return { version: 1, secrets: {}, botSecrets: {} };
    }
    if (
      this.secretsCache &&
      this.secretsCache.mtimeMs === stat.mtimeMs &&
      this.secretsCache.size === stat.size
    ) {
      return {
        version: 1,
        secrets: { ...this.secretsCache.payload.secrets },
        botSecrets: { ...this.secretsCache.payload.botSecrets },
        ...(this.secretsCache.payload.giteaMigrationCompletedAt
          ? { giteaMigrationCompletedAt: this.secretsCache.payload.giteaMigrationCompletedAt }
          : {}),
      };
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.secretsPath, "utf8"),
      ) as Partial<SecretsFilePayload>;
      if (parsed && typeof parsed.secrets === "object" && parsed.secrets !== null) {
        const botSecrets = sanitizeBotSecretsMap(parsed.botSecrets);
        const giteaMigrationCompletedAt =
          typeof parsed.giteaMigrationCompletedAt === "string" &&
          parsed.giteaMigrationCompletedAt.trim().length > 0
            ? parsed.giteaMigrationCompletedAt.trim()
            : undefined;
        const payload: SecretsFilePayload = {
          version: 1,
          secrets: { ...parsed.secrets },
          botSecrets,
          ...(giteaMigrationCompletedAt ? { giteaMigrationCompletedAt } : {}),
        };
        this.secretsCache = { mtimeMs: stat.mtimeMs, size: stat.size, payload };
        return {
          version: 1,
          secrets: { ...payload.secrets },
          botSecrets: { ...botSecrets },
          ...(giteaMigrationCompletedAt ? { giteaMigrationCompletedAt } : {}),
        };
      }
    } catch {
      // Fall back to empty store on corrupted JSON
    }
    this.secretsCache = null;
    return { version: 1, secrets: {}, botSecrets: {} };
  }

  private writeSecretsFile(payload: SecretsFilePayload): void {
    this.secretsCache = null;
    writeFileAtomicSecure(this.secretsPath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  }

  private readRosterFile(): RosterFilePayload {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.rosterPath);
    } catch {
      this.rosterCache = null;
      return { version: 1, members: [], removedIds: [] };
    }
    if (
      this.rosterCache &&
      this.rosterCache.mtimeMs === stat.mtimeMs &&
      this.rosterCache.size === stat.size
    ) {
      return {
        version: 1,
        members: [...this.rosterCache.payload.members],
        removedIds: [...this.rosterCache.payload.removedIds],
        ...(this.rosterCache.payload.initialHostSeeded === true ? { initialHostSeeded: true } : {}),
      };
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.rosterPath, "utf8"),
      ) as Partial<RosterFilePayload>;
      const validMembers: TeamMemberProfile[] = [];
      if (Array.isArray(parsed?.members)) {
        for (const item of parsed.members) {
          const check = TeamMemberProfileSchema.safeParse(item);
          if (check.success) {
            validMembers.push(check.data);
          }
        }
      }
      const removedIds = Array.isArray(parsed?.removedIds)
        ? parsed.removedIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
      const payload: RosterFilePayload = {
        version: 1,
        members: validMembers,
        removedIds,
        ...(parsed?.initialHostSeeded === true ? { initialHostSeeded: true } : {}),
      };
      this.rosterCache = { mtimeMs: stat.mtimeMs, size: stat.size, payload };
      return {
        version: 1,
        members: [...payload.members],
        removedIds: [...payload.removedIds],
        ...(payload.initialHostSeeded === true ? { initialHostSeeded: true } : {}),
      };
    } catch {
      this.rosterCache = null;
      return { version: 1, members: [], removedIds: [] };
    }
  }

  private writeRosterFile(payload: RosterFilePayload): void {
    this.rosterCache = null;
    writeFileAtomicSecure(this.rosterPath, `${JSON.stringify(payload, null, 2)}\n`, 0o600);
  }

  private getLookupOptions(fallbackHint?: { serverUrl?: string | null; username?: string | null }) {
    return {
      homeDir: this.hostDiscoveryOptions?.homeDir,
      hostGtConfigDirs: this.hostGtConfigDirs,
      hostGlabConfigPaths: this.hostDiscoveryOptions?.hostGlabConfigPaths,
      hostGhConfigPaths: this.hostDiscoveryOptions?.hostGhConfigPaths,
      excludeDataDir: this.hostDiscoveryOptions?.excludeDataDir ?? this.dataDir,
      realGtBin: this.hostDiscoveryOptions?.realGtBin,
      timeoutMs: this.hostDiscoveryOptions?.timeoutMs,
      ...(fallbackHint ? { fallbackHint } : {}),
    };
  }

  async upsertMemberAsync(
    memberInput: TeamMemberProfileInput,
    credentials?: MemberCredentialsInput,
  ): Promise<RosterMemberStatus> {
    const member = TeamMemberProfileSchema.parse(memberInput);
    const validatedCredentials =
      credentials !== undefined ? MemberCredentialsInputSchema.parse(credentials) : undefined;

    const prevSecret = this.readSecretsFile().secrets[member.id];
    const roster = this.readRosterFile();
    const existingMember = roster.members.find((m) => m.id === member.id);
    const prevEntries = resolveEffectivePlatformCredentials(prevSecret, existingMember);
    const prevById = new Map(prevEntries.map((entry) => [entry.id, entry]));

    const preResolved = new Map<string, ParsedTeaLogin | null>();
    const lookups: Array<Promise<void>> = [];

    if (validatedCredentials?.platformCredentials !== undefined) {
      validatedCredentials.platformCredentials.forEach((rawEntry, idx) => {
        if (!rawEntry.useDiscoveredLogin) {
          return;
        }
        const prevMatch =
          (rawEntry.id ? prevById.get(rawEntry.id) : undefined) ??
          prevEntries.find((e) => e.provider === rawEntry.provider);
        const fallbackHint = {
          serverUrl: rawEntry.serverUrl ?? prevMatch?.serverUrl ?? prevSecret?.giteaUrl ?? null,
          username:
            rawEntry.username ??
            prevMatch?.username ??
            member.giteaUsername ??
            member.gitUsername ??
            null,
        };
        lookups.push(
          findHostTeaLoginByNameAsync(
            rawEntry.useDiscoveredLogin,
            this.hostTeaConfigPaths,
            this.getLookupOptions(fallbackHint),
          ).then((matched) => {
            preResolved.set(`platform:${idx}:${rawEntry.useDiscoveredLogin}`, matched);
          }),
        );
      });
    } else if (validatedCredentials?.useDiscoveredTeaLogin) {
      const fallbackHint = {
        serverUrl:
          validatedCredentials.giteaUrl ??
          validatedCredentials.httpServerUrl ??
          prevSecret?.giteaUrl ??
          null,
        username:
          member.giteaUsername ??
          member.gitUsername ??
          existingMember?.giteaUsername ??
          existingMember?.gitUsername ??
          null,
      };
      lookups.push(
        findHostTeaLoginByNameAsync(
          validatedCredentials.useDiscoveredTeaLogin,
          this.hostTeaConfigPaths,
          this.getLookupOptions(fallbackHint),
        ).then((matched) => {
          preResolved.set(`legacy:${validatedCredentials.useDiscoveredTeaLogin}`, matched);
        }),
      );
    }

    if (lookups.length > 0) {
      await Promise.all(lookups);
    }

    return this.upsertMemberInternal(memberInput, credentials, preResolved);
  }

  upsertMember(
    memberInput: TeamMemberProfileInput,
    credentials?: MemberCredentialsInput,
  ): RosterMemberStatus {
    return this.upsertMemberInternal(memberInput, credentials);
  }

  private upsertMemberInternal(
    memberInput: TeamMemberProfileInput,
    credentials?: MemberCredentialsInput,
    preResolvedDiscovered?: ReadonlyMap<string, ParsedTeaLogin | null>,
  ): RosterMemberStatus {
    let member = TeamMemberProfileSchema.parse(memberInput);
    const validatedCredentials =
      credentials !== undefined ? MemberCredentialsInputSchema.parse(credentials) : undefined;

    const roster = this.readRosterFile();
    const existingIdx = roster.members.findIndex((m) => m.id === member.id);
    const existingMember = existingIdx >= 0 ? roster.members[existingIdx] : undefined;

    const secretsData = this.readSecretsFile();
    const prevSecret = secretsData.secrets[member.id];

    // Multi-platform credentials path (authoritative array replacement with per-entry secret preservation)
    if (validatedCredentials?.platformCredentials !== undefined) {
      const prevEntries = resolveEffectivePlatformCredentials(prevSecret, existingMember);
      const prevById = new Map(prevEntries.map((entry) => [entry.id, entry]));
      const usedIds = new Set<string>();
      const resolvedEntries: PlatformCredentialRecord[] = [];

      for (let i = 0; i < validatedCredentials.platformCredentials.length; i += 1) {
        const rawEntry = validatedCredentials.platformCredentials[i];
        const preResolvedKey = rawEntry.useDiscoveredLogin
          ? `platform:${i}:${rawEntry.useDiscoveredLogin}`
          : undefined;
        const resolved = this.resolvePlatformCredentialEntry(
          rawEntry,
          prevById,
          prevEntries,
          usedIds,
          member.id,
          preResolvedKey && preResolvedDiscovered?.has(preResolvedKey)
            ? preResolvedDiscovered.get(preResolvedKey)
            : undefined,
        );
        if (resolved) {
          resolvedEntries.push(resolved);
        }
      }

      const firstGithubWithToken = resolvedEntries.find(
        (e) => e.provider === "github" && Boolean(e.token),
      );
      const firstGiteaWithToken = resolvedEntries.find(
        (e) => e.provider === "gitea" && Boolean(e.token),
      );
      const firstNonGithubWithToken =
        firstGiteaWithToken ??
        resolvedEntries.find((e) => e.provider !== "github" && Boolean(e.token));
      const firstNonGithub =
        firstNonGithubWithToken ?? resolvedEntries.find((e) => e.provider !== "github");
      const firstGithub =
        firstGithubWithToken ?? resolvedEntries.find((e) => e.provider === "github");
      const firstWithSsh = resolvedEntries.find((e) => Boolean(e.sshKeyPath));

      const firstGitea = firstGiteaWithToken ?? resolvedEntries.find((e) => e.provider === "gitea");
      const preferredProvider =
        member.gitProvider ?? prevSecret?.gitProvider ?? existingMember?.gitProvider;
      const preserveGiteaPrimary =
        preferredProvider === "gitea" &&
        Boolean(firstGitea) &&
        !resolvedEntries.some(
          (e) => e.provider !== "github" && e.provider !== "gitea" && Boolean(e.token),
        );
      const primaryEntry = preserveGiteaPrimary
        ? firstGitea
        : (firstNonGithubWithToken ??
          firstGithubWithToken ??
          firstNonGithub ??
          firstGithub ??
          resolvedEntries[0]);
      const nextProfile: TeamMemberProfile = {
        ...member,
        ...(primaryEntry ? { gitProvider: primaryEntry.provider } : {}),
      };
      if (firstGitea?.username) {
        nextProfile.giteaUsername = firstGitea.username;
      } else if (!member.giteaUsername && firstNonGithub?.username) {
        nextProfile.giteaUsername = firstNonGithub.username;
      } else if (resolvedEntries.length === 0) {
        delete nextProfile.giteaUsername;
      }
      if (firstGithub?.username) {
        nextProfile.githubUsername = firstGithub.username;
      } else if (resolvedEntries.length === 0) {
        delete nextProfile.githubUsername;
      }
      if (primaryEntry?.username) {
        nextProfile.gitUsername = primaryEntry.username;
      } else if (resolvedEntries.length === 0) {
        delete nextProfile.gitUsername;
      }

      member = TeamMemberProfileSchema.parse(nextProfile);

      if (existingIdx >= 0) {
        roster.members[existingIdx] = member;
      } else {
        roster.members.push(member);
      }
      roster.removedIds = roster.removedIds.filter((id) => id !== member.id);
      roster.initialHostSeeded = true;
      this.writeRosterFile(roster);

      if (resolvedEntries.length > 0) {
        const nextSecret: MemberSecretRecord = {
          updatedAt: new Date().toISOString(),
          platformCredentials: resolvedEntries,
          ...(primaryEntry ? { gitProvider: primaryEntry.provider } : {}),
          ...(primaryEntry?.username ? { httpUsername: primaryEntry.username } : {}),
          ...(firstNonGithubWithToken?.token ? { giteaToken: firstNonGithubWithToken.token } : {}),
          ...(firstNonGithub?.serverUrl ? { giteaUrl: firstNonGithub.serverUrl } : {}),
          ...(firstGithubWithToken?.token ? { githubToken: firstGithubWithToken.token } : {}),
          ...(firstWithSsh?.sshKeyPath ? { sshKeyPath: firstWithSsh.sshKeyPath } : {}),
        };
        secretsData.secrets[member.id] = nextSecret;
      } else {
        delete secretsData.secrets[member.id];
      }
      this.writeSecretsFile(secretsData);

      return {
        ...member,
        credentials: this.toCredentialStatus(secretsData.secrets[member.id], member),
      };
    }

    let effectiveGiteaToken = validatedCredentials?.giteaToken;
    let effectiveGiteaUrl = validatedCredentials?.giteaUrl;
    let effectiveGithubToken = validatedCredentials?.githubToken;
    let effectiveSshKeyPath = validatedCredentials?.sshKeyPath;
    let discoveredProvider: GitProviderKind | undefined;

    if (validatedCredentials?.useDiscoveredTeaLogin) {
      const preResolvedKey = `legacy:${validatedCredentials.useDiscoveredTeaLogin}`;
      const matchedTeaLogin = preResolvedDiscovered?.has(preResolvedKey)
        ? (preResolvedDiscovered.get(preResolvedKey) ?? null)
        : findHostTeaLoginByName(
            validatedCredentials.useDiscoveredTeaLogin,
            this.hostTeaConfigPaths,
            this.getLookupOptions({
              serverUrl:
                validatedCredentials.giteaUrl ??
                validatedCredentials.httpServerUrl ??
                prevSecret?.giteaUrl ??
                null,
              username:
                member.giteaUsername ??
                member.gitUsername ??
                existingMember?.giteaUsername ??
                existingMember?.gitUsername ??
                null,
            }),
          );
      if (!matchedTeaLogin) {
        throw new Error(
          `Host Gitea CLI login "${validatedCredentials.useDiscoveredTeaLogin}" not found in local gt/tea config`,
        );
      }
      discoveredProvider = matchedTeaLogin.gitProvider ?? "gitea";
      const inferredUsername = matchedTeaLogin.giteaUsername || matchedTeaLogin.loginName;
      if (discoveredProvider === "github") {
        if (!member.githubUsername && inferredUsername) {
          member = { ...member, githubUsername: inferredUsername };
        }
        if (!member.gitUsername && inferredUsername) {
          member = { ...member, gitUsername: inferredUsername };
        }
        if (effectiveGithubToken === undefined && matchedTeaLogin.token) {
          effectiveGithubToken = matchedTeaLogin.token;
        }
      } else {
        if (!member.giteaUsername && inferredUsername) {
          member = { ...member, giteaUsername: inferredUsername };
        }
        if (!member.gitUsername && inferredUsername) {
          member = { ...member, gitUsername: inferredUsername };
        }
        if (effectiveGiteaToken === undefined && matchedTeaLogin.token) {
          effectiveGiteaToken = matchedTeaLogin.token;
        }
        if (effectiveGiteaUrl === undefined && matchedTeaLogin.giteaUrl) {
          effectiveGiteaUrl = matchedTeaLogin.giteaUrl;
        }
      }
      if (effectiveSshKeyPath === undefined && matchedTeaLogin.sshKeyPath) {
        effectiveSshKeyPath = matchedTeaLogin.sshKeyPath;
      }
    }

    const parsedHttpServerUrl = parseGiteaEndpoint(validatedCredentials?.httpServerUrl);
    const isGithubServerUrl =
      parsedHttpServerUrl?.hostname === "github.com" ||
      Boolean(parsedHttpServerUrl?.hostname.endsWith(".github.com"));

    const explicitProvider =
      validatedCredentials?.gitProvider ??
      member.gitProvider ??
      discoveredProvider ??
      (isGithubServerUrl ? "github" : undefined);

    const resolvedProvider: GitProviderKind | undefined =
      explicitProvider ?? prevSecret?.gitProvider ?? existingMember?.gitProvider;

    if (resolvedProvider) {
      member = { ...member, gitProvider: resolvedProvider };
    }

    // Bidirectional sync between gitUsername and giteaUsername / githubUsername
    const targetProvider = resolvedProvider ?? "gitea";
    if (member.gitUsername) {
      if (targetProvider === "github") {
        if (!member.githubUsername) {
          member = { ...member, githubUsername: member.gitUsername };
        }
      } else {
        if (!member.giteaUsername) {
          member = { ...member, giteaUsername: member.gitUsername };
        }
      }
    } else {
      const fallbackUser =
        targetProvider === "github"
          ? (member.githubUsername ?? member.giteaUsername)
          : (member.giteaUsername ?? member.githubUsername);
      if (fallbackUser) {
        member = { ...member, gitUsername: fallbackUser };
      }
    }

    if (validatedCredentials !== undefined) {
      if (targetProvider === "github" || isGithubServerUrl) {
        if (validatedCredentials.httpToken !== undefined && effectiveGithubToken === undefined) {
          effectiveGithubToken = validatedCredentials.httpToken;
        }
        if (
          validatedCredentials.httpServerUrl !== undefined &&
          effectiveGiteaUrl === undefined &&
          !isGithubServerUrl
        ) {
          effectiveGiteaUrl = validatedCredentials.httpServerUrl;
        }
      } else {
        if (validatedCredentials.httpToken !== undefined && effectiveGiteaToken === undefined) {
          effectiveGiteaToken = validatedCredentials.httpToken;
        }
        if (validatedCredentials.httpServerUrl !== undefined && effectiveGiteaUrl === undefined) {
          effectiveGiteaUrl = validatedCredentials.httpServerUrl;
        }
        const hasEffectiveToken = Boolean(
          (effectiveGiteaToken === undefined
            ? prevSecret?.giteaToken
            : effectiveGiteaToken
          )?.trim(),
        );
        const isUrlMissingOrCleared =
          effectiveGiteaUrl === null ||
          (typeof effectiveGiteaUrl === "string" && effectiveGiteaUrl.trim() === "") ||
          (effectiveGiteaUrl === undefined && !prevSecret?.giteaUrl);
        if (targetProvider === "gitlab" && isUrlMissingOrCleared && hasEffectiveToken) {
          effectiveGiteaUrl = "https://gitlab.com";
        }
      }
    }

    // 1. Update public roster.json
    if (existingIdx >= 0) {
      roster.members[existingIdx] = member;
    } else {
      roster.members.push(member);
    }
    roster.removedIds = roster.removedIds.filter((id) => id !== member.id);
    roster.initialHostSeeded = true;
    this.writeRosterFile(roster);

    // 2. Update secrets.json (ensure file exists with 0600 permissions)
    const baseSecret = prevSecret ?? { updatedAt: new Date().toISOString() };
    const nextSecret: MemberSecretRecord = { ...baseSecret, updatedAt: new Date().toISOString() };

    if (validatedCredentials !== undefined) {
      // Legacy single-slot write supersedes any prior platformCredentials array so both stay consistent
      delete nextSecret.platformCredentials;
      const applyField = (
        key: "giteaToken" | "giteaUrl" | "githubToken" | "sshKeyPath",
        raw: string | null | undefined,
      ) => {
        if (raw === undefined) {
          return;
        }
        if (raw === null || raw.trim() === "") {
          delete nextSecret[key];
          return;
        }
        const trimmed = raw.trim();
        if (key === "giteaUrl") {
          const parsed = new URL(trimmed);
          const cleanPath = parsed.pathname.replace(/\/+$/, "");
          nextSecret[key] = `${parsed.origin}${cleanPath}`;
          return;
        }
        nextSecret[key] = trimmed;
      };
      // H-2: Never persist long-lived Gitea PATs in secrets.json.
      // Retain legacy-primary giteaToken ONLY for non-Gitea providers (gitlab / generic).
      if (targetProvider === "gitea" || targetProvider === "github") {
        if (typeof effectiveGiteaToken === "string" && effectiveGiteaToken.trim().length > 0) {
          console.warn(
            `[TeamCollab] Ignored attempt to store long-lived Gitea PAT in secrets.json for member "${member.id}". Gitea credentials use Hub 4h ephemeral leases (#/account?tab=git-pats + hubUserId).`,
          );
        }
        effectiveGiteaToken = null;
      }
      applyField("giteaToken", effectiveGiteaToken);
      applyField("giteaUrl", effectiveGiteaUrl);
      applyField("githubToken", effectiveGithubToken);
      applyField("sshKeyPath", effectiveSshKeyPath);
    }

    if (resolvedProvider) {
      nextSecret.gitProvider = resolvedProvider;
    }
    const effectiveHttpUsername =
      member.gitUsername || member.giteaUsername || member.githubUsername;
    if (effectiveHttpUsername) {
      nextSecret.httpUsername = effectiveHttpUsername;
    } else {
      delete nextSecret.httpUsername;
    }

    const hasAnyValue = Boolean(
      nextSecret.giteaToken ||
      nextSecret.giteaUrl ||
      nextSecret.githubToken ||
      nextSecret.sshKeyPath ||
      (nextSecret.platformCredentials && nextSecret.platformCredentials.length > 0),
    );
    if (hasAnyValue) {
      secretsData.secrets[member.id] = nextSecret;
    } else {
      delete secretsData.secrets[member.id];
    }
    this.writeSecretsFile(secretsData);

    return {
      ...member,
      credentials: this.toCredentialStatus(secretsData.secrets[member.id], member),
    };
  }

  private resolvePlatformCredentialEntry(
    rawEntry: PlatformCredentialInput,
    prevById: ReadonlyMap<string, PlatformCredentialRecord>,
    prevEntries: readonly PlatformCredentialRecord[],
    usedIds: Set<string>,
    memberId: string,
    preResolvedLogin?: ParsedTeaLogin | null,
  ): PlatformCredentialRecord | null {
    let provider: GitProviderKind = rawEntry.provider;
    let discoveredToken: string | undefined;
    let discoveredSshKey: string | undefined;
    let discoveredUrl: string | undefined;
    let discoveredUsername: string | undefined;

    if (rawEntry.useDiscoveredLogin) {
      const matched =
        preResolvedLogin !== undefined
          ? preResolvedLogin
          : findHostTeaLoginByName(
              rawEntry.useDiscoveredLogin,
              this.hostTeaConfigPaths,
              this.getLookupOptions({
                serverUrl: rawEntry.serverUrl ?? prevEntries[0]?.serverUrl ?? null,
                username: rawEntry.username ?? prevEntries[0]?.username ?? null,
              }),
            );
      if (!matched) {
        throw new Error(
          `Host Gitea CLI login "${rawEntry.useDiscoveredLogin}" not found in local gt/tea config`,
        );
      }
      provider = matched.gitProvider ?? provider;
      discoveredToken = matched.token ?? undefined;
      discoveredSshKey = matched.sshKeyPath ?? undefined;
      discoveredUrl = matched.giteaUrl ?? undefined;
      discoveredUsername = matched.giteaUsername || matched.loginName || undefined;
    }

    const serverUrl = normalizeServerUrlForProvider(
      provider,
      rawEntry.serverUrl !== undefined ? rawEntry.serverUrl : discoveredUrl,
    );

    const prevMatch =
      (rawEntry.id ? prevById.get(rawEntry.id) : undefined) ??
      (serverUrl
        ? prevEntries.find((e) => e.provider === provider && e.serverUrl === serverUrl)
        : undefined);

    let token: string | undefined;
    if (provider === "gitea") {
      // H-2: Never persist long-lived Gitea PATs in secrets.json; preserve non-sensitive metadata only.
      if (typeof rawEntry.token === "string" && rawEntry.token.trim() !== "") {
        console.warn(
          `[TeamCollab] Ignored attempt to store long-lived Gitea platform PAT in secrets.json for member "${memberId}". Gitea credentials use Hub 4h ephemeral leases (#/account?tab=git-pats + hubUserId).`,
        );
      }
      token = undefined;
    } else if (rawEntry.token === undefined) {
      token = discoveredToken ?? prevMatch?.token;
    } else if (rawEntry.token !== null && rawEntry.token.trim() !== "") {
      token = rawEntry.token.trim();
    }

    let sshKeyPath: string | undefined;
    if (rawEntry.sshKeyPath === undefined) {
      sshKeyPath = discoveredSshKey ?? prevMatch?.sshKeyPath;
    } else if (rawEntry.sshKeyPath !== null && rawEntry.sshKeyPath.trim() !== "") {
      sshKeyPath = rawEntry.sshKeyPath.trim();
    }

    let username: string | undefined;
    if (rawEntry.username === undefined) {
      username = discoveredUsername ?? prevMatch?.username;
    } else if (rawEntry.username !== null && rawEntry.username.trim() !== "") {
      username = rawEntry.username.trim();
    }

    const isMetadataOnlyGitea = provider === "gitea" && Boolean(serverUrl || username);
    if (!token && !sshKeyPath && !isMetadataOnlyGitea) {
      return null;
    }

    const id = makeCredentialSlugId(provider, serverUrl, usedIds, rawEntry.id ?? prevMatch?.id);
    return {
      id,
      provider,
      serverUrl,
      ...(username ? { username } : {}),
      ...(token ? { token } : {}),
      ...(sshKeyPath ? { sshKeyPath } : {}),
    };
  }

  removeMember(memberIdRaw: string): boolean {
    const memberId = TeamMemberIdSchema.parse(memberIdRaw);
    const roster = this.readRosterFile();
    const secretsData = this.readSecretsFile();

    const beforeLen = roster.members.length;
    roster.members = roster.members.filter((m) => m.id !== memberId);
    const wasInRoster = roster.members.length !== beforeLen;
    const wasInSecrets = Object.prototype.hasOwnProperty.call(secretsData.secrets, memberId);
    const alreadyRemoved = roster.removedIds.includes(memberId);

    if (!alreadyRemoved) {
      roster.removedIds.push(memberId);
    }
    if (wasInRoster || wasInSecrets) {
      roster.initialHostSeeded = true;
    }
    this.writeRosterFile(roster);

    if (wasInSecrets) {
      delete secretsData.secrets[memberId];
      this.writeSecretsFile(secretsData);
    }

    return wasInRoster || wasInSecrets || !alreadyRemoved;
  }

  getEffectiveRoster(settingsMembers: readonly TeamMemberProfile[] = []): TeamMemberProfile[] {
    const roster = this.readRosterFile();
    const removedSet = new Set(roster.removedIds);
    const rosterById = new Map<string, TeamMemberProfile>();
    for (const m of roster.members) {
      rosterById.set(m.id, m);
    }

    const result: TeamMemberProfile[] = [];
    const seen = new Set<string>();

    // Preserve ordering of settingsMembers where not removed, applying roster overrides
    for (const sm of settingsMembers) {
      const parsed = TeamMemberProfileSchema.safeParse(sm);
      if (!parsed.success) continue;
      const id = parsed.data.id;
      if (removedSet.has(id) || seen.has(id)) continue;
      seen.add(id);
      result.push(rosterById.get(id) ?? parsed.data);
    }

    // Append members added via roster.json that weren't in settingsMembers
    for (const rm of roster.members) {
      if (removedSet.has(rm.id) || seen.has(rm.id)) continue;
      seen.add(rm.id);
      result.push(rm);
    }

    return result;
  }

  getRosterStatuses(settingsMembers: readonly TeamMemberProfile[] = []): RosterMemberStatus[] {
    const members = this.getEffectiveRoster(settingsMembers);
    const secretsData = this.readSecretsFile();
    return members.map((member) => ({
      ...member,
      credentials: this.toCredentialStatus(secretsData.secrets[member.id], member),
    }));
  }

  getCredentialStatus(memberId: string): MemberCredentialStatus {
    const secretsData = this.readSecretsFile();
    const roster = this.readRosterFile();
    const member = roster.members.find((m) => m.id === memberId);
    return this.toCredentialStatus(secretsData.secrets[memberId], member);
  }

  getMemberSecrets(memberId: string): MemberSecretRecord | null {
    const secretsData = this.readSecretsFile();
    const rec = secretsData.secrets[memberId];
    return rec ? { ...rec } : null;
  }

  getRemovedIds(): string[] {
    return this.readRosterFile().removedIds;
  }

  async discoverHostAccounts(
    settingsMembers: readonly TeamMemberProfile[] = [],
    overrideOptions?: HostDiscoveryOptions,
  ): Promise<DiscoveredHostAccount[]> {
    const discovered = await discoverHostAccountsWithSecrets(
      this.getEffectiveDiscoveryOptions(settingsMembers, overrideOptions),
    );
    return discovered.map((item) => item.publicAccount);
  }

  async seedHostAccountsIfNeeded(
    settingsMembers: readonly TeamMemberProfile[] = [],
    overrideOptions?: HostDiscoveryOptions,
  ): Promise<{ importedIds: string[]; discoveredAccounts: DiscoveredHostAccount[] }> {
    if (this.seedInFlight) {
      return this.seedInFlight;
    }
    this.seedInFlight = this.runSeedHostAccountsIfNeeded(settingsMembers, overrideOptions).finally(
      () => {
        this.seedInFlight = null;
      },
    );
    return this.seedInFlight;
  }

  private annotateDiscoveredAccounts(
    discovered: readonly DiscoveredHostAccountInternal[],
    roster: readonly TeamMemberProfile[],
    memberGiteaUrls: Readonly<Record<string, string | null | undefined>>,
    memberPlatformBindings: Readonly<Record<string, readonly MemberPlatformBindingHint[]>>,
  ): DiscoveredHostAccount[] {
    return discovered.map((item) => {
      const acc = item.publicAccount;
      const boundMemberId = findBoundMemberId(acc.suggestedId, acc.giteaUsername, roster, {
        giteaUrl: acc.giteaUrl,
        gitProvider: acc.gitProvider ?? "gitea",
        memberGiteaUrls,
        memberPlatformBindings,
      });
      return {
        ...acc,
        alreadyInRoster: boundMemberId !== null,
        boundMemberId,
      };
    });
  }

  private selectPrimarySeedItem(
    cliCandidates: readonly DiscoveredHostAccountInternal[],
  ): DiscoveredHostAccountInternal {
    return (
      cliCandidates.find((i) => i.publicAccount.source === "gt" && i.publicAccount.isDefault) ??
      cliCandidates.find((i) => i.publicAccount.source === "tea" && i.publicAccount.isDefault) ??
      cliCandidates.find((i) => i.publicAccount.isDefault) ??
      cliCandidates[0]
    );
  }

  private seedPrimaryMemberFromDiscovered(
    discovered: readonly DiscoveredHostAccountInternal[],
    latestRemovedSet: ReadonlySet<string>,
    allowGitGlobalFallback: boolean,
  ): string | null {
    const cliCandidates = discovered.filter((item) => {
      const src = item.publicAccount.source;
      return (
        (src === "gt" || src === "tea" || src === "glab" || src === "gh") &&
        !latestRemovedSet.has(item.publicAccount.suggestedId)
      );
    });

    if (cliCandidates.length === 0) {
      if (!allowGitGlobalFallback) {
        return null;
      }
      const gitGlobalItem = discovered.find(
        (item) =>
          item.publicAccount.source === "git-global" &&
          !latestRemovedSet.has(item.publicAccount.suggestedId),
      );
      if (!gitGlobalItem) {
        return null;
      }
      this.upsertMember({
        id: gitGlobalItem.publicAccount.suggestedId,
        name: gitGlobalItem.publicAccount.suggestedName,
        email: gitGlobalItem.publicAccount.suggestedEmail,
        enabled: true,
      });
      return gitGlobalItem.publicAccount.suggestedId;
    }

    const primaryItem = this.selectPrimarySeedItem(cliCandidates);
    const primaryAcc = primaryItem.publicAccount;
    const primaryProvider = primaryAcc.gitProvider ?? "gitea";

    const selectedItems: DiscoveredHostAccountInternal[] = [primaryItem];
    const coveredProviders = new Set<GitProviderKind>([primaryProvider]);

    const candidatesByProvider = new Map<GitProviderKind, DiscoveredHostAccountInternal[]>();
    for (const item of cliCandidates) {
      const provider = item.publicAccount.gitProvider ?? "gitea";
      if (coveredProviders.has(provider)) {
        continue;
      }
      const group = candidatesByProvider.get(provider) ?? [];
      group.push(item);
      candidatesByProvider.set(provider, group);
    }

    for (const [provider, group] of candidatesByProvider.entries()) {
      const chosen =
        group.find((i) => i.publicAccount.isDefault) ?? (group.length === 1 ? group[0] : undefined);
      if (chosen) {
        selectedItems.push(chosen);
        coveredProviders.add(provider);
      }
    }

    const platformCredentials: PlatformCredentialInput[] = [];
    for (const item of selectedItems) {
      if (!item.rawToken && !item.rawSshKeyPath) {
        continue;
      }
      const acc = item.publicAccount;
      const provider = acc.gitProvider ?? "gitea";
      platformCredentials.push({
        provider,
        serverUrl: normalizeServerUrlForProvider(provider, acc.giteaUrl),
        username: acc.giteaUsername ?? null,
        ...(item.rawToken ? { token: item.rawToken } : {}),
        ...(item.rawSshKeyPath ? { sshKeyPath: item.rawSshKeyPath } : {}),
      });
    }

    let usernameFields:
      | { githubUsername: string; gitUsername: string }
      | { giteaUsername: string; gitUsername: string }
      | Record<string, never> = {};
    if (primaryAcc.giteaUsername) {
      if (primaryProvider === "github") {
        usernameFields = {
          githubUsername: primaryAcc.giteaUsername,
          gitUsername: primaryAcc.giteaUsername,
        };
      } else {
        usernameFields = {
          giteaUsername: primaryAcc.giteaUsername,
          gitUsername: primaryAcc.giteaUsername,
        };
      }
    }
    this.upsertMember(
      {
        id: primaryAcc.suggestedId,
        name: primaryAcc.suggestedName,
        email: primaryAcc.suggestedEmail,
        ...(primaryProvider !== "gitea" ? { gitProvider: primaryProvider } : {}),
        ...usernameFields,
        enabled: true,
      },
      platformCredentials.length > 0 ? { platformCredentials } : undefined,
    );
    return primaryAcc.suggestedId;
  }

  private upsertDiscoveredCredentialOnMember(
    targetMember: TeamMemberProfile,
    item: DiscoveredHostAccountInternal,
    overwriteExistingCredentials: boolean,
  ): boolean {
    const acc = item.publicAccount;
    const accProvider = acc.gitProvider ?? "gitea";
    const existingSecrets = this.getMemberSecrets(targetMember.id);
    const existingEntries = resolveEffectivePlatformCredentials(existingSecrets, targetMember);
    const targetServerUrl = normalizeServerUrlForProvider(accProvider, acc.giteaUrl);
    const matchIdx = existingEntries.findIndex(
      (entry) => entry.provider === accProvider && entry.serverUrl === targetServerUrl,
    );
    const existingMatch = matchIdx >= 0 ? existingEntries[matchIdx] : undefined;

    if (!existingMatch && !item.rawToken && !item.rawSshKeyPath) {
      return false;
    }

    const shouldApplyToken = Boolean(
      item.rawToken && (overwriteExistingCredentials || !existingMatch?.token),
    );
    const shouldApplySsh = Boolean(
      item.rawSshKeyPath && (overwriteExistingCredentials || !existingMatch?.sshKeyPath),
    );
    if (!shouldApplyToken && !shouldApplySsh) {
      return false;
    }

    const nextPlatformInputs: PlatformCredentialInput[] = existingEntries.map((entry) => ({
      id: entry.id,
      provider: entry.provider,
      serverUrl: entry.serverUrl,
      username: entry.username ?? null,
    }));
    const incomingInput: PlatformCredentialInput = {
      ...(existingMatch ? { id: existingMatch.id } : {}),
      provider: accProvider,
      serverUrl: targetServerUrl,
      username: acc.giteaUsername ?? existingMatch?.username ?? null,
      token: shouldApplyToken ? (item.rawToken ?? undefined) : undefined,
      sshKeyPath: shouldApplySsh ? (item.rawSshKeyPath ?? undefined) : undefined,
    };
    if (matchIdx >= 0) {
      nextPlatformInputs[matchIdx] = incomingInput;
    } else {
      nextPlatformInputs.push(incomingInput);
    }
    this.upsertMember(targetMember, { platformCredentials: nextPlatformInputs });
    return true;
  }

  private matchesExplicitSyncFilter(
    acc: DiscoveredHostAccount,
    requestedSet: ReadonlySet<string>,
  ): boolean {
    const lowerLogin = acc.loginName.toLowerCase();
    const lowerSuggestedId = acc.suggestedId.toLowerCase();
    const lowerUser = acc.giteaUsername?.toLowerCase();
    const lowerSource = acc.source.toLowerCase();
    return Boolean(
      requestedSet.has(lowerLogin) ||
      requestedSet.has(lowerSuggestedId) ||
      (lowerUser ? requestedSet.has(lowerUser) : false) ||
      requestedSet.has(`${lowerSource}:${lowerLogin}`) ||
      requestedSet.has(`${lowerSource}:${lowerSuggestedId}`) ||
      (lowerUser ? requestedSet.has(`${lowerSource}:${lowerUser}`) : false) ||
      (acc.source === "gt" &&
        (requestedSet.has(`tea:${lowerLogin}`) ||
          requestedSet.has(`tea:${lowerSuggestedId}`) ||
          (lowerUser ? requestedSet.has(`tea:${lowerUser}`) : false))) ||
      (acc.source === "git-global" && requestedSet.has("git-global")),
    );
  }

  private importDiscoveredAsNewMember(item: DiscoveredHostAccountInternal): string {
    const acc = item.publicAccount;
    const accProvider = acc.gitProvider ?? "gitea";
    const targetServerUrl = normalizeServerUrlForProvider(accProvider, acc.giteaUrl);
    const initialCreds: PlatformCredentialInput[] =
      item.rawToken || item.rawSshKeyPath
        ? [
            {
              provider: accProvider,
              serverUrl: targetServerUrl,
              username: acc.giteaUsername ?? null,
              ...(item.rawToken ? { token: item.rawToken } : {}),
              ...(item.rawSshKeyPath ? { sshKeyPath: item.rawSshKeyPath } : {}),
            },
          ]
        : [];
    let usernameFields:
      | { githubUsername: string; gitUsername: string }
      | { giteaUsername: string; gitUsername: string }
      | Record<string, never> = {};
    if (acc.giteaUsername) {
      if (accProvider === "github") {
        usernameFields = { githubUsername: acc.giteaUsername, gitUsername: acc.giteaUsername };
      } else {
        usernameFields = { giteaUsername: acc.giteaUsername, gitUsername: acc.giteaUsername };
      }
    }
    this.upsertMember(
      {
        id: acc.suggestedId,
        name: acc.suggestedName,
        email: acc.suggestedEmail,
        ...(accProvider !== "gitea" ? { gitProvider: accProvider } : {}),
        ...usernameFields,
        enabled: true,
      },
      initialCreds.length > 0 ? { platformCredentials: initialCreds } : undefined,
    );
    return acc.suggestedId;
  }

  private async runSeedHostAccountsIfNeeded(
    settingsMembers: readonly TeamMemberProfile[] = [],
    overrideOptions?: HostDiscoveryOptions,
  ): Promise<{ importedIds: string[]; discoveredAccounts: DiscoveredHostAccount[] }> {
    const discovered = await discoverHostAccountsWithSecrets(
      this.getEffectiveDiscoveryOptions(settingsMembers, overrideOptions),
    );

    // Re-read latest roster & removedIds from disk AFTER async discovery completes to prevent TOCTOU races
    const initialRosterFile = this.readRosterFile();
    const initialRoster = this.getEffectiveRoster(settingsMembers);
    const latestRemovedSet = new Set(initialRosterFile.removedIds);

    const importedIds: string[] = [];
    if (initialRoster.length === 0 && initialRosterFile.initialHostSeeded !== true) {
      const seededId = this.seedPrimaryMemberFromDiscovered(discovered, latestRemovedSet, false);
      if (seededId) {
        importedIds.push(seededId);
      }
    }

    const finalRoster = this.getEffectiveRoster(settingsMembers);
    const finalGiteaUrls = this.getMemberGiteaUrlsMap();
    const finalPlatformBindings = this.getMemberPlatformBindingsMap(finalRoster);
    const discoveredAccounts = this.annotateDiscoveredAccounts(
      discovered,
      finalRoster,
      finalGiteaUrls,
      finalPlatformBindings,
    );

    return {
      importedIds,
      discoveredAccounts,
    };
  }

  private findMatchingRosterMember(
    acc: DiscoveredHostAccount,
    roster: readonly TeamMemberProfile[],
    memberGiteaUrls: Readonly<Record<string, string | null | undefined>>,
    memberPlatformBindings?: Readonly<Record<string, readonly MemberPlatformBindingHint[]>>,
  ): TeamMemberProfile | undefined {
    const matchedId = findBoundMemberId(acc.suggestedId, acc.giteaUsername, roster, {
      giteaUrl: acc.giteaUrl,
      gitProvider: acc.gitProvider ?? "gitea",
      memberGiteaUrls,
      memberPlatformBindings,
    });
    return matchedId ? roster.find((m) => m.id === matchedId) : undefined;
  }

  async syncHostAccounts(
    rawInput?: TeamCollabSyncHostAccountsInput,
    settingsMembers: readonly TeamMemberProfile[] = [],
    overrideOptions?: HostDiscoveryOptions,
  ): Promise<TeamCollabSyncHostAccountsOutput> {
    const input = teamCollabSyncHostAccountsRpc.input.parse(rawInput);
    const discovered = await discoverHostAccountsWithSecrets(
      this.getEffectiveDiscoveryOptions(settingsMembers, overrideOptions),
    );

    // Re-read latest roster & removedIds from disk AFTER async discovery completes to prevent TOCTOU races
    const latestRosterFile = this.readRosterFile();
    let latestRoster = this.getEffectiveRoster(settingsMembers);
    const latestRemovedSet = new Set(latestRosterFile.removedIds);
    let latestGiteaUrls = this.getMemberGiteaUrlsMap();
    let latestPlatformBindings = this.getMemberPlatformBindingsMap(latestRoster);

    const hasExplicitFilter = input.loginNames !== undefined;
    const requestedSet = new Set(
      (input.loginNames ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean),
    );
    const explicitTargetMember = input.targetMemberId
      ? latestRoster.find((m) => m.id === input.targetMemberId)
      : undefined;
    if (input.targetMemberId && !explicitTargetMember) {
      throw new Error(`Target member "${input.targetMemberId}" not found in roster`);
    }

    const importedIds: string[] = [];

    if (!hasExplicitFilter && !explicitTargetMember) {
      if (latestRoster.length === 0) {
        if (latestRosterFile.initialHostSeeded !== true) {
          const seededId = this.seedPrimaryMemberFromDiscovered(discovered, latestRemovedSet, true);
          if (seededId) {
            importedIds.push(seededId);
          }
        }
      } else {
        for (const item of discovered) {
          const targetMember = this.findMatchingRosterMember(
            item.publicAccount,
            latestRoster,
            latestGiteaUrls,
            latestPlatformBindings,
          );
          if (!targetMember) {
            continue;
          }
          const updated = this.upsertDiscoveredCredentialOnMember(
            targetMember,
            item,
            input.overwriteExistingCredentials,
          );
          if (updated) {
            if (!importedIds.includes(targetMember.id)) {
              importedIds.push(targetMember.id);
            }
            latestRoster = this.getEffectiveRoster(settingsMembers);
            latestGiteaUrls = this.getMemberGiteaUrlsMap();
            latestPlatformBindings = this.getMemberPlatformBindingsMap(latestRoster);
          }
        }
      }
    } else {
      const matchedItems = new Set<DiscoveredHostAccountInternal>();
      for (const item of discovered) {
        const acc = item.publicAccount;
        if (hasExplicitFilter && !this.matchesExplicitSyncFilter(acc, requestedSet)) {
          continue;
        }
        matchedItems.add(item);
        const targetMember = explicitTargetMember
          ? (latestRoster.find((m) => m.id === explicitTargetMember.id) ?? explicitTargetMember)
          : this.findMatchingRosterMember(
              acc,
              latestRoster,
              latestGiteaUrls,
              latestPlatformBindings,
            );

        if (targetMember) {
          const updated = this.upsertDiscoveredCredentialOnMember(
            targetMember,
            item,
            input.overwriteExistingCredentials,
          );
          if (updated && !importedIds.includes(targetMember.id)) {
            importedIds.push(targetMember.id);
          }
        } else {
          const createdId = this.importDiscoveredAsNewMember(item);
          if (!importedIds.includes(createdId)) {
            importedIds.push(createdId);
          }
        }
        latestRoster = this.getEffectiveRoster(settingsMembers);
        latestGiteaUrls = this.getMemberGiteaUrlsMap();
        latestPlatformBindings = this.getMemberPlatformBindingsMap(latestRoster);
      }

      // Un-deduplicated fallback for any legacy tea:<alias> filter hidden behind a matching gt entry
      if (hasExplicitFilter) {
        const effectiveDiscovery = this.getEffectiveDiscoveryOptions(
          settingsMembers,
          overrideOptions,
        );
        for (const requestedName of input.loginNames ?? []) {
          const trimmedReq = requestedName.trim();
          if (!/^tea:/i.test(trimmedReq)) {
            continue;
          }
          const singleSet = new Set([trimmedReq.toLowerCase()]);
          if (
            discovered.some((item) => this.matchesExplicitSyncFilter(item.publicAccount, singleSet))
          ) {
            continue;
          }
          const resolved = await findHostTeaLoginByNameAsync(
            trimmedReq,
            effectiveDiscovery.hostTeaConfigPaths,
            {
              homeDir: effectiveDiscovery.homeDir,
              hostGtConfigDirs: effectiveDiscovery.hostGtConfigDirs,
              hostGlabConfigPaths: effectiveDiscovery.hostGlabConfigPaths,
              hostGhConfigPaths: effectiveDiscovery.hostGhConfigPaths,
              excludeDataDir: effectiveDiscovery.excludeDataDir,
              realGtBin: effectiveDiscovery.realGtBin,
              timeoutMs: effectiveDiscovery.timeoutMs,
              fallbackHint: explicitTargetMember
                ? {
                    serverUrl: latestGiteaUrls[explicitTargetMember.id] ?? null,
                    username:
                      explicitTargetMember.giteaUsername ??
                      explicitTargetMember.gitUsername ??
                      null,
                  }
                : undefined,
            },
          );
          if (!resolved) {
            continue;
          }
          const resolvedUrl = parseGiteaEndpoint(resolved.giteaUrl)?.baseUrl ?? null;
          const resolvedUser = resolved.giteaUsername?.trim().toLowerCase() ?? null;
          const fallbackItem = discovered.find((item) => {
            const acc = item.publicAccount;
            if (acc.source !== "gt" && acc.source !== "tea") {
              return false;
            }
            const accUrl = parseGiteaEndpoint(acc.giteaUrl)?.baseUrl ?? null;
            const accUser = acc.giteaUsername?.trim().toLowerCase() ?? null;
            return Boolean(
              resolvedUrl && resolvedUser && accUrl === resolvedUrl && accUser === resolvedUser,
            );
          });
          if (!fallbackItem || matchedItems.has(fallbackItem)) {
            continue;
          }
          matchedItems.add(fallbackItem);
          const targetMember = explicitTargetMember
            ? (latestRoster.find((m) => m.id === explicitTargetMember.id) ?? explicitTargetMember)
            : this.findMatchingRosterMember(
                fallbackItem.publicAccount,
                latestRoster,
                latestGiteaUrls,
                latestPlatformBindings,
              );
          if (targetMember) {
            const updated = this.upsertDiscoveredCredentialOnMember(
              targetMember,
              fallbackItem,
              input.overwriteExistingCredentials,
            );
            if (updated && !importedIds.includes(targetMember.id)) {
              importedIds.push(targetMember.id);
            }
          } else {
            const createdId = this.importDiscoveredAsNewMember(fallbackItem);
            if (!importedIds.includes(createdId)) {
              importedIds.push(createdId);
            }
          }
          latestRoster = this.getEffectiveRoster(settingsMembers);
          latestGiteaUrls = this.getMemberGiteaUrlsMap();
          latestPlatformBindings = this.getMemberPlatformBindingsMap(latestRoster);
        }
      }
    }

    const finalRoster = this.getEffectiveRoster(settingsMembers);
    const finalGiteaUrls = this.getMemberGiteaUrlsMap();
    const finalPlatformBindings = this.getMemberPlatformBindingsMap(finalRoster);
    const members = this.getRosterStatuses(settingsMembers);
    const discoveredAccounts = this.annotateDiscoveredAccounts(
      discovered,
      finalRoster,
      finalGiteaUrls,
      finalPlatformBindings,
    );

    return {
      importedIds,
      members,
      discoveredAccounts,
    };
  }

  detectServerHint(
    discoveredAccounts: readonly DiscoveredHostAccount[] = [],
    rosterStatuses: readonly RosterMemberStatus[] = [],
  ): DetectedServerHint | null {
    const defaultDiscovered =
      discoveredAccounts.find((a) => a.isDefault && a.giteaUrl) ??
      discoveredAccounts.find((a) => Boolean(a.giteaUrl));
    if (defaultDiscovered?.giteaUrl) {
      return {
        gitProvider: defaultDiscovered.gitProvider ?? "gitea",
        serverUrl: defaultDiscovered.giteaUrl,
      };
    }
    for (const member of rosterStatuses) {
      if (member.credentials.httpServerUrl) {
        return {
          gitProvider: member.credentials.gitProvider ?? member.gitProvider ?? "gitea",
          serverUrl: member.credentials.httpServerUrl,
        };
      }
    }
    return null;
  }

  private toCredentialStatus(
    rec?: MemberSecretRecord,
    member?: TeamMemberProfile,
  ): MemberCredentialStatus {
    const giteaTokenPreview = maskSecret(rec?.giteaToken);
    const githubTokenPreview = maskSecret(rec?.githubToken);
    const sshKeyPathPreview = formatSshKeyPathPreview(rec?.sshKeyPath);
    const hasGiteaToken = giteaTokenPreview !== null;
    const hasGithubToken = githubTokenPreview !== null;
    const hasSshKey = sshKeyPathPreview !== null;

    const gitProvider: GitProviderKind =
      rec?.gitProvider ??
      member?.gitProvider ??
      (hasGithubToken && !hasGiteaToken && !rec?.giteaUrl ? "github" : "gitea");

    const hasHttpToken = hasGiteaToken || hasGithubToken;
    const httpTokenPreview =
      gitProvider === "github"
        ? (githubTokenPreview ?? giteaTokenPreview)
        : (giteaTokenPreview ?? githubTokenPreview);

    let httpServerUrl: string | null = rec?.giteaUrl ?? null;
    if (!httpServerUrl) {
      if (gitProvider === "github" || (hasGithubToken && !hasGiteaToken)) {
        httpServerUrl = "https://github.com";
      } else if (gitProvider === "gitlab" && hasGiteaToken) {
        httpServerUrl = "https://gitlab.com";
      }
    }

    const effectivePlatforms = resolveEffectivePlatformCredentials(rec, member);
    const platformCredentials: PlatformCredentialStatus[] = effectivePlatforms.map((entry) => {
      const tokenPreview = maskSecret(entry.token);
      const sshPreview = formatSshKeyPathPreview(entry.sshKeyPath);
      return {
        id: entry.id,
        provider: entry.provider,
        serverUrl: entry.serverUrl,
        username: entry.username ?? null,
        hasToken: tokenPreview !== null,
        tokenPreview,
        hasSshKey: sshPreview !== null,
        sshKeyPathPreview: sshPreview,
      };
    });

    return {
      gitProvider,
      hasHttpToken,
      httpTokenPreview,
      httpServerUrl,
      hasGiteaToken,
      giteaTokenPreview,
      giteaUrl: rec?.giteaUrl ?? null,
      hasGithubToken,
      githubTokenPreview,
      hasSshKey,
      sshKeyPathPreview,
      platformCredentials,
    };
  }

  getGiteaMigrationCompletedAt(): string | null {
    const data = this.readSecretsFile();
    return data.giteaMigrationCompletedAt ?? null;
  }

  /**
   * Idempotently strips legacy long-lived Gitea PATs from `secrets.json` while preserving
   * GitHub / GitLab / Generic credentials, SSH key paths, non-sensitive server URL hints,
   * and `botSecrets`. Records a one-time `giteaMigrationCompletedAt` timestamp so repeated
   * startups do not emit duplicate migration logs or re-mutate cleaned entries.
   */
  migrateStripLegacyGiteaSecrets(options?: {
    force?: boolean;
    settingsMembers?: readonly TeamMemberProfile[];
  }): GiteaSecretsMigrationResult {
    const secretsData = this.readSecretsFile();
    const rosterById = new Map(
      this.getEffectiveRoster(options?.settingsMembers ?? []).map((m) => [m.id, m]),
    );
    const detectedGiteaHosts = new Set<string>();
    const preservedGithubMembers = new Set<string>();

    const collectMemberHints = (memberId: string, rec: MemberSecretRecord) => {
      const member = rosterById.get(memberId);
      const effectiveProvider = rec.gitProvider ?? member?.gitProvider ?? "gitea";
      if (effectiveProvider === "gitea" && rec.giteaUrl) {
        const parsed = parseGiteaEndpoint(rec.giteaUrl);
        if (
          parsed &&
          parsed.hostname !== "github.com" &&
          !parsed.hostname.endsWith(".github.com")
        ) {
          detectedGiteaHosts.add(parsed.hostname);
        }
      }
      if (rec.githubToken) {
        preservedGithubMembers.add(memberId);
      }
      if (Array.isArray(rec.platformCredentials)) {
        for (const entry of rec.platformCredentials) {
          if (!entry) continue;
          if (entry.provider === "gitea" && entry.serverUrl) {
            const parsed = parseGiteaEndpoint(entry.serverUrl);
            if (
              parsed &&
              parsed.hostname !== "github.com" &&
              !parsed.hostname.endsWith(".github.com")
            ) {
              detectedGiteaHosts.add(parsed.hostname);
            }
          } else if (entry.provider === "github" && (entry.token || entry.sshKeyPath)) {
            preservedGithubMembers.add(memberId);
          }
        }
      }
    };

    if (secretsData.giteaMigrationCompletedAt && !options?.force) {
      for (const [memberId, rec] of Object.entries(secretsData.secrets)) {
        if (rec) {
          collectMemberHints(memberId, rec);
        }
      }
      return {
        alreadyCompleted: true,
        completedAt: secretsData.giteaMigrationCompletedAt,
        migratedMemberIds: [],
        strippedGiteaTokenCount: 0,
        strippedPlatformEntryCount: 0,
        preservedGithubMembers: [...preservedGithubMembers].sort(),
        detectedGiteaHosts: [...detectedGiteaHosts].sort(),
      };
    }

    const migratedMemberIds: string[] = [];
    let strippedGiteaTokenCount = 0;
    let strippedPlatformEntryCount = 0;
    const nowIso = new Date().toISOString();
    const nextSecrets: Record<string, MemberSecretRecord> = {};

    for (const [memberId, rawRec] of Object.entries(secretsData.secrets)) {
      if (!rawRec || typeof rawRec !== "object") {
        continue;
      }
      collectMemberHints(memberId, rawRec);
      const member = rosterById.get(memberId);
      const nextRec: MemberSecretRecord = { ...rawRec };
      let memberChanged = false;

      if (Array.isArray(rawRec.platformCredentials)) {
        const cleanedPlatforms: PlatformCredentialRecord[] = [];
        for (const entry of rawRec.platformCredentials) {
          if (!entry) continue;
          if (entry.provider === "gitea") {
            if (entry.token) {
              strippedPlatformEntryCount += 1;
              memberChanged = true;
            }
            // L-5: Strip only the Gitea token while preserving non-sensitive metadata (serverUrl/username/sshKeyPath)
            const { token: _removedToken, ...rest } = entry;
            if (rest.sshKeyPath || rest.serverUrl || rest.username) {
              cleanedPlatforms.push(rest);
            }
            continue;
          }
          cleanedPlatforms.push({ ...entry });
        }
        if (cleanedPlatforms.length > 0) {
          nextRec.platformCredentials = cleanedPlatforms;
        } else {
          delete nextRec.platformCredentials;
        }

        // Reconcile mirrored top-level giteaToken with remaining non-GitHub platform tokens
        const remainingNonGithubToken = cleanedPlatforms.find(
          (e) => e.provider !== "github" && Boolean(e.token),
        )?.token;
        if (remainingNonGithubToken) {
          nextRec.giteaToken = remainingNonGithubToken;
        } else if (nextRec.giteaToken) {
          delete nextRec.giteaToken;
          strippedGiteaTokenCount += 1;
          memberChanged = true;
        }
      } else {
        const effectiveProvider = rawRec.gitProvider ?? member?.gitProvider ?? "gitea";
        const isLegacyGiteaSlot =
          effectiveProvider === "gitea" ||
          (effectiveProvider === "github" && Boolean(rawRec.giteaToken));
        if (isLegacyGiteaSlot && nextRec.giteaToken) {
          delete nextRec.giteaToken;
          strippedGiteaTokenCount += 1;
          memberChanged = true;
        }
      }

      if (memberChanged) {
        migratedMemberIds.push(memberId);
        nextRec.updatedAt = nowIso;
      }

      const hasRemainingContent = Boolean(
        nextRec.giteaToken ||
        nextRec.giteaUrl ||
        nextRec.githubToken ||
        nextRec.sshKeyPath ||
        (nextRec.platformCredentials && nextRec.platformCredentials.length > 0),
      );
      if (hasRemainingContent) {
        nextSecrets[memberId] = nextRec;
      }
    }

    const nextPayload: SecretsFilePayload = {
      version: 1,
      secrets: nextSecrets,
      botSecrets: secretsData.botSecrets ?? {},
      giteaMigrationCompletedAt: nowIso,
    };
    this.writeSecretsFile(nextPayload);

    return {
      alreadyCompleted: false,
      completedAt: nowIso,
      migratedMemberIds: migratedMemberIds.sort(),
      strippedGiteaTokenCount,
      strippedPlatformEntryCount,
      preservedGithubMembers: [...preservedGithubMembers].sort(),
      detectedGiteaHosts: [...detectedGiteaHosts].sort(),
    };
  }

  getBotSecret(secretKey: string): string | null {
    const trimmed = secretKey.trim();
    if (!BOT_SECRET_KEY_PATTERN.test(trimmed)) {
      return null;
    }
    const data = this.readSecretsFile();
    const val = data.botSecrets?.[trimmed];
    return typeof val === "string" && val.length > 0 ? val : null;
  }

  setBotSecret(secretKey: string, value: string): void {
    const trimmed = secretKey.trim();
    if (!BOT_SECRET_KEY_PATTERN.test(trimmed)) {
      throw new Error(`Invalid bot secret key: ${secretKey}`);
    }
    const data = this.readSecretsFile();
    const nextBotSecrets = { ...data.botSecrets };
    if (value.length === 0) {
      delete nextBotSecrets[trimmed];
    } else {
      nextBotSecrets[trimmed] = value;
    }
    this.writeSecretsFile({
      version: 1,
      secrets: data.secrets,
      botSecrets: nextBotSecrets,
      ...(data.giteaMigrationCompletedAt
        ? { giteaMigrationCompletedAt: data.giteaMigrationCompletedAt }
        : {}),
    });
  }

  deleteBotSecret(secretKey: string): boolean {
    const trimmed = secretKey.trim();
    if (!BOT_SECRET_KEY_PATTERN.test(trimmed)) {
      return false;
    }
    const data = this.readSecretsFile();
    const nextBotSecrets = { ...data.botSecrets };
    if (!(trimmed in nextBotSecrets)) {
      return false;
    }
    delete nextBotSecrets[trimmed];
    this.writeSecretsFile({
      version: 1,
      secrets: data.secrets,
      botSecrets: nextBotSecrets,
      ...(data.giteaMigrationCompletedAt
        ? { giteaMigrationCompletedAt: data.giteaMigrationCompletedAt }
        : {}),
    });
    return true;
  }

  listBotSecretKeys(): string[] {
    const data = this.readSecretsFile();
    return Object.keys(data.botSecrets ?? {}).sort();
  }
}
