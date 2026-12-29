import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { SYSTEM_BOT_MEMBER_ID, type TeamMemberProfile } from "../shared/contracts.js";
import {
  DEFAULT_GITEA_STRICT_HOST,
  type GiteaLeaseVerificationContext,
  type GiteaLeaseVerificationResult,
  type GiteaLeaseVerifier,
} from "./attribution-guard.js";
import {
  evaluateGiteaMultiRepoLease,
  type GiteaLeaseReopenableReason,
  type ScopedLeaseConstraint,
} from "./gitea-lease-decision.js";
import { formatGiteaLeaseAuthPrompt } from "./gitea-lease-prompt.js";
import {
  DEFAULT_BOT_MAIN_SCOPED_LEASE_PURPOSE,
  clampScopedGitLeaseTtlSec,
  type GiteaUdsSessionMode,
} from "./gitea-session-bootstrap.js";
import {
  DEFAULT_GIT_LEASE_TTL_SEC,
  MAX_GIT_LEASE_REPO_SLUGS,
  formatLeaseAuditLogLine,
  normalizeAndValidateRepoSlug,
  type ActiveGitLeaseInfo,
  type GitLeaseExpiresAtScope,
  type HubLeaseBroker,
  type LeaseAuditLogEvent,
} from "./hub-lease-broker.js";
import {
  extractGitTargetRepoFromCommand,
  extractGitTargetReposFromCommand,
} from "./shell-git-policy.js";

const execFileAsync = promisify(execFile);

export const MAX_GITEA_UDS_REQUEST_BYTES = 16 * 1024;
export const DEFAULT_GITEA_UDS_REQUEST_TIMEOUT_MS = 10_000;
const GIT_REMOTE_LOOKUP_TIMEOUT_MS = 2_000;

const GiteaUdsRequestSchema = z.object({
  ipcToken: z.string().min(1).max(256),
  kind: z.enum(["git_http", "gitea_cli"]),
  host: z.string().trim().min(1).max(255),
  path: z.string().trim().max(512).optional(),
  repoSlug: z.string().trim().max(256).optional(),
  cwd: z.string().trim().max(1024).optional(),
});

export type GiteaUdsRequest = z.infer<typeof GiteaUdsRequestSchema>;

export type GiteaUdsResponse =
  | {
      ok: true;
      username: string;
      token: string;
      expiresAt: string;
      expiresAtScope?: GitLeaseExpiresAtScope;
      forgeEnforcedExpiry?: boolean;
    }
  | {
      ok: false;
      code: string;
      message: string;
      approvalUrl?: string;
      leaseAdvisoryNote?: string;
    };

export interface GiteaUdsSessionInput {
  agentId: string;
  workspaceId: string | null;
  workspaceOwnerId: string | null;
  actorMemberId: string | null;
  botId?: string | null;
  botName?: string | null;
  botScope?: "personal" | "team" | null;
  ownerMemberId?: string | null;
  workspaceName?: string | null;
  taskTitle?: string | null;
  isScheduledRun?: boolean;
  sessionMode?: GiteaUdsSessionMode;
  maxTtlSec?: number;
  repoSlugs?: readonly string[];
  cwd?: string | null;
}

export interface GiteaUdsSessionSnapshot {
  agentId: string;
  workspaceId: string | null;
  workspaceOwnerId: string | null;
  actorMemberId: string | null;
  botId: string | null;
  botName: string | null;
  botScope: "personal" | "team" | null;
  ownerMemberId: string | null;
  workspaceName: string | null;
  taskTitle: string | null;
  isScheduledRun: boolean;
  sessionMode: GiteaUdsSessionMode;
  maxTtlSec?: number;
  repoSlugs?: readonly string[];
  cwd: string | null;
}

interface RegisteredSessionRecord extends GiteaUdsSessionSnapshot {
  ipcToken: string;
  ipcTokenBuffer: Buffer;
}

export interface GiteaUdsServerOptions {
  dataDir: string;
  hubLeaseBroker: HubLeaseBroker;
  getRoster: () => readonly TeamMemberProfile[];
  giteaStrictHosts?: readonly string[];
  getHubUrl?: () => string | null;
  getHostId?: () => string;
  resolveRepoSlugFromCwd?: (cwd: string, host: string) => Promise<string | null> | string | null;
  requestTimeoutMs?: number;
  maxRequestBytes?: number;
  pid?: number;
  now?: () => number;
  onAuditLog?: (entry: LeaseAuditLogEvent) => void;
}

export interface ScopedLeaseMissingContext {
  session: GiteaUdsSessionSnapshot;
  memberId: string;
  memberUserId: number;
  repoSlug: string;
  targetHost: string;
  workspaceId: string | null;
  cwd: string | null;
  hubUrlFallback: string | null;
  reopenableReason: GiteaLeaseReopenableReason;
  replacesLeaseId?: string;
}

export interface CreateGiteaLeaseVerifierOptions {
  hubLeaseBroker: HubLeaseBroker;
  getSessionByAgentId?: (agentId: string) => GiteaUdsSessionSnapshot | null;
  resolveRepoSlug?: (
    context: GiteaLeaseVerificationContext,
  ) => Promise<string | null> | string | null;
  onScopedLeaseMissing?: (
    context: ScopedLeaseMissingContext,
  ) => Promise<GiteaLeaseVerificationResult | null>;
  getHubUrl?: () => string | null;
  giteaStrictHosts?: readonly string[];
  now?: () => number;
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

export function normalizeGiteaHost(rawHost: string | null | undefined): string | null {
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

function stripLeadingSlashes(rawPath: string): string {
  return rawPath.replace(/^\/+/, "");
}

export function parseRepoSlugFromRemoteUrl(
  remoteUrl: string | null | undefined,
  expectedHost?: string | null,
): string | null {
  if (typeof remoteUrl !== "string") {
    return null;
  }
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }
  const normalizedExpectedHost = expectedHost ? normalizeGiteaHost(expectedHost) : null;

  if (!trimmed.includes("://")) {
    const scpMatch = /^[^@\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
    if (!scpMatch) {
      return null;
    }
    const host = normalizeGiteaHost(scpMatch[1]);
    if (!host) {
      return null;
    }
    if (normalizedExpectedHost && host !== normalizedExpectedHost) {
      return null;
    }
    return normalizeAndValidateRepoSlug(stripLeadingSlashes(scpMatch[2]));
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
  const host = normalizeGiteaHost(parsed.hostname);
  if (!host) {
    return null;
  }
  if (normalizedExpectedHost && host !== normalizedExpectedHost) {
    return null;
  }
  return normalizeAndValidateRepoSlug(stripLeadingSlashes(parsed.pathname));
}

async function defaultResolveRepoSlugFromCwd(cwd: string, host: string): Promise<string | null> {
  const cleanCwd = cwd.trim();
  if (!cleanCwd) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync("git", ["config", "--get", "remote.origin.url"], {
      cwd: cleanCwd,
      timeout: GIT_REMOTE_LOOKUP_TIMEOUT_MS,
      maxBuffer: 8 * 1024,
    });
    const originSlug = parseRepoSlugFromRemoteUrl(stdout.trim(), host);
    if (originSlug) {
      return originSlug;
    }
  } catch {
    // origin missing or inaccessible; fall back to scanning all configured remotes
  }

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["config", "--get-regexp", "^remote\\.[^.]+\\.(url|pushurl)$"],
      {
        cwd: cleanCwd,
        timeout: GIT_REMOTE_LOOKUP_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      },
    );
    const matchedSlugs = new Set<string>();
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const spaceIdx = line.search(/\s/);
      if (spaceIdx <= 0) continue;
      const remoteUrl = line.slice(spaceIdx + 1).trim();
      const slug = parseRepoSlugFromRemoteUrl(remoteUrl, host);
      if (slug) {
        matchedSlugs.add(slug);
      }
    }
    if (matchedSlugs.size === 1) {
      return matchedSlugs.values().next().value ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

export function extractRepoSlugFromCommand(command: string, targetHost: string): string | null {
  return extractGitTargetRepoFromCommand(command, targetHost, normalizeAndValidateRepoSlug);
}

function buildStrictHostSet(hosts?: readonly string[]): ReadonlySet<string> {
  const source = hosts && hosts.length > 0 ? hosts : [DEFAULT_GITEA_STRICT_HOST];
  const out = new Set<string>();
  for (const item of source) {
    const normalized = normalizeGiteaHost(item);
    if (normalized) {
      out.add(normalized);
    }
  }
  if (out.size === 0) {
    out.add(DEFAULT_GITEA_STRICT_HOST);
  }
  return out;
}

function resolveEffectiveBotId(session: {
  botId?: string | null;
  workspaceId?: string | null;
  agentId?: string | null;
}): string | undefined {
  const cleanBotId = session.botId?.trim();
  if (cleanBotId) {
    return cleanBotId;
  }
  const cleanWsId = session.workspaceId?.trim();
  if (cleanWsId) {
    return `workspace:${cleanWsId}`;
  }
  const cleanAgentId = session.agentId?.trim();
  if (cleanAgentId) {
    return `agent:${cleanAgentId}`;
  }
  return undefined;
}

const MAX_UNIX_SOCKET_PATH_BYTES = 100;
const STALE_GIT_CRED_SOCK_RE = /^git-cred-(\d+)\.sock$/;

function cleanupStaleGitCredSockets(runDir: string, currentPid: number): number {
  let entries: string[];
  try {
    entries = fs.readdirSync(runDir);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    const match = STALE_GIT_CRED_SOCK_RE.exec(entry);
    if (!match) {
      continue;
    }
    const rawPid = match[1];
    if (!rawPid || (rawPid.length > 1 && rawPid.startsWith("0"))) {
      continue;
    }
    const entryPid = Number(rawPid);
    if (
      !Number.isSafeInteger(entryPid) ||
      entryPid <= 0 ||
      entryPid === currentPid ||
      entryPid === process.pid
    ) {
      continue;
    }

    const entryPath = path.join(runDir, entry);
    try {
      const stat = fs.lstatSync(entryPath);
      if (stat.isSymbolicLink() || !stat.isSocket()) {
        continue;
      }
    } catch {
      continue;
    }

    try {
      process.kill(entryPid, 0);
      // Process is still alive; never unlink its socket.
      continue;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ESRCH") {
        // EPERM or unexpected error: fail-safe and keep socket intact.
        continue;
      }
    }

    try {
      fs.unlinkSync(entryPath);
      removed += 1;
    } catch {
      // Ignore ENOENT or concurrent races; never block server startup.
    }
  }

  return removed;
}

function ensurePrivateNoSymlinkDir(parentRealDir: string, childName: string): string {
  const dirPath = path.join(parentRealDir, childName);
  let exists = false;
  try {
    const lstat = fs.lstatSync(dirPath);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
      throw new Error(`Unsafe run directory (symlink or non-directory): ${dirPath}`);
    }
    exists = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  if (!exists) {
    fs.mkdirSync(dirPath, { mode: 0o700 });
  }
  fs.chmodSync(dirPath, 0o700);

  const realDir = fs.realpathSync(dirPath);
  const expectedDir = path.join(parentRealDir, childName);
  if (realDir !== expectedDir) {
    throw new Error(`Symlink escape detected for Gitea UDS run directory: ${dirPath}`);
  }
  return realDir;
}

function ensureSafeRunDirAndSocketPath(
  dataDir: string,
  pid: number,
): {
  runDir: string;
  socketPath: string;
  isShortTmpFallback: boolean;
} {
  const resolvedDataDir = path.resolve(dataDir);
  if (!fs.existsSync(resolvedDataDir)) {
    fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  }
  const dataDirLstat = fs.lstatSync(resolvedDataDir);
  if (dataDirLstat.isSymbolicLink() || !dataDirLstat.isDirectory()) {
    throw new Error(`Unsafe dataDir for Gitea UDS server: ${resolvedDataDir}`);
  }
  const realDataDir = fs.realpathSync(resolvedDataDir);

  const realRunDir = ensurePrivateNoSymlinkDir(realDataDir, "run");
  let targetRunDir = realRunDir;
  let socketPath = path.join(realRunDir, `git-cred-${pid}.sock`);
  let isShortTmpFallback = false;

  if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
    const tmpRoot = fs.realpathSync("/tmp");
    const hash = crypto.createHash("sha256").update(realDataDir).digest("hex").slice(0, 12);
    targetRunDir = ensurePrivateNoSymlinkDir(tmpRoot, `tc-uds-${hash}`);
    socketPath = path.join(targetRunDir, `g-${pid}.sock`);
    isShortTmpFallback = true;
  }

  try {
    const sockLstat = fs.lstatSync(socketPath);
    if (sockLstat.isSymbolicLink()) {
      throw new Error(`Refusing to bind over symlink socket path: ${socketPath}`);
    }
    if (!sockLstat.isSocket()) {
      throw new Error(`Refusing to overwrite non-socket path: ${socketPath}`);
    }
    fs.unlinkSync(socketPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  return { runDir: targetRunDir, socketPath, isShortTmpFallback };
}

function toSessionSnapshot(record: RegisteredSessionRecord): GiteaUdsSessionSnapshot {
  return {
    agentId: record.agentId,
    workspaceId: record.workspaceId,
    workspaceOwnerId: record.workspaceOwnerId,
    actorMemberId: record.actorMemberId,
    botId: record.botId,
    botName: record.botName,
    botScope: record.botScope,
    ownerMemberId: record.ownerMemberId,
    workspaceName: record.workspaceName,
    taskTitle: record.taskTitle,
    isScheduledRun: record.isScheduledRun,
    sessionMode: record.sessionMode,
    ...(record.maxTtlSec !== undefined ? { maxTtlSec: record.maxTtlSec } : {}),
    ...(record.repoSlugs !== undefined ? { repoSlugs: [...record.repoSlugs] } : {}),
    cwd: record.cwd,
  };
}

/**
 * Local Unix Domain Socket server that mediates single-use Gitea credential
 * redemption for Git credential helpers and `tea` CLI wrappers.
 *
 * Security invariants:
 * - `<dataDir>/run` is 0o700 without symlink escape; socket file is 0o600.
 * - Sessions use random 256-bit `ipcToken` compared with `crypto.timingSafeEqual`.
 * - Enforces Option A (no fallback for scheduled runs or team bots without trigger)
 *   and 3-way identity agreement (`actorMemberId === workspaceOwnerId` + bound `hubUserId`
 *   === `lease.memberUserId`).
 * - Never caches redeemed PATs in memory, logs, or disk.
 */
export class GiteaUdsServer {
  private readonly dataDir: string;
  private readonly hubLeaseBroker: HubLeaseBroker;
  private readonly getRoster: () => readonly TeamMemberProfile[];
  private readonly giteaStrictHosts: ReadonlySet<string>;
  private readonly getHubUrl: () => string | null;
  private readonly getHostId?: () => string;
  private readonly resolveRepoSlugFromCwd: (
    cwd: string,
    host: string,
  ) => Promise<string | null> | string | null;
  private readonly requestTimeoutMs: number;
  private readonly maxRequestBytes: number;
  private readonly pid: number;
  private readonly now: () => number;
  private readonly onAuditLog?: (entry: LeaseAuditLogEvent) => void;

  private readonly sessionsByToken = new Map<string, RegisteredSessionRecord>();
  private readonly tokenByAgentId = new Map<string, string>();
  private readonly scopedLeaseIdsByAgentId = new Map<string, Set<string>>();
  private readonly activeSockets = new Set<net.Socket>();

  private server: net.Server | null = null;
  private startPromise: Promise<string> | null = null;
  private runDirPath: string | null = null;
  private boundSocketPath: string | null = null;
  private boundSocketIno: number | null = null;
  private usingShortTmpFallback = false;
  private disposed = false;
  private exitHandlerAttached = false;

  private readonly onProcessExit = () => {
    this.cleanupSyncOnExit();
  };

  constructor(options: GiteaUdsServerOptions) {
    this.dataDir = options.dataDir;
    this.hubLeaseBroker = options.hubLeaseBroker;
    this.getRoster = options.getRoster;
    this.giteaStrictHosts = buildStrictHostSet(options.giteaStrictHosts);
    this.getHubUrl = options.getHubUrl ?? (() => null);
    this.getHostId = options.getHostId;
    this.resolveRepoSlugFromCwd = options.resolveRepoSlugFromCwd ?? defaultResolveRepoSlugFromCwd;
    this.requestTimeoutMs = Math.max(
      50,
      options.requestTimeoutMs ?? DEFAULT_GITEA_UDS_REQUEST_TIMEOUT_MS,
    );
    this.maxRequestBytes = Math.max(256, options.maxRequestBytes ?? MAX_GITEA_UDS_REQUEST_BYTES);
    this.pid = options.pid ?? process.pid;
    this.now = options.now ?? (() => Date.now());
    this.onAuditLog = options.onAuditLog;
  }

  private emitAuditLog(entry: LeaseAuditLogEvent): void {
    try {
      if (this.onAuditLog) {
        this.onAuditLog(entry);
        return;
      }
      console.info(`[TeamCollab][GiteaUDS] ${formatLeaseAuditLogLine(entry)}`);
    } catch {
      // Never allow audit logging errors to disrupt UDS credential responses.
    }
  }

  get socketPath(): string | null {
    return this.boundSocketPath;
  }

  get runDir(): string | null {
    return this.runDirPath;
  }

  async start(): Promise<string> {
    if (this.disposed) {
      throw new Error("GiteaUdsServer has been disposed");
    }
    if (this.server && this.boundSocketPath) {
      return this.boundSocketPath;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const starting = this.startInternal();
    this.startPromise = starting;
    try {
      return await starting;
    } finally {
      if (this.startPromise === starting) {
        this.startPromise = null;
      }
    }
  }

  private async startInternal(): Promise<string> {
    const { runDir, socketPath, isShortTmpFallback } = ensureSafeRunDirAndSocketPath(
      this.dataDir,
      this.pid,
    );
    this.runDirPath = runDir;
    this.usingShortTmpFallback = isShortTmpFallback;

    if (!isShortTmpFallback) {
      const removed = cleanupStaleGitCredSockets(runDir, this.pid);
      if (removed > 0) {
        try {
          console.info(`[TeamCollab][GiteaUDS] event=stale_sock_cleanup removed=${removed}`);
        } catch {
          // Never allow logging errors to disrupt server startup.
        }
      }
    }

    const srv = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        srv.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        srv.off("error", onError);
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(socketPath);
    });

    if (this.disposed) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      this.safeUnlinkSocket(socketPath, null);
      throw new Error("GiteaUdsServer has been disposed");
    }

    let socketIno: number | null = null;
    try {
      const sockStat = fs.lstatSync(socketPath);
      if (sockStat.isSocket()) {
        socketIno = sockStat.ino;
      }
      fs.chmodSync(socketPath, 0o600);
    } catch (err) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      this.safeUnlinkSocket(socketPath, socketIno);
      throw err;
    }

    this.server = srv;
    this.boundSocketPath = socketPath;
    this.boundSocketIno = socketIno;
    if (!this.exitHandlerAttached) {
      process.on("exit", this.onProcessExit);
      this.exitHandlerAttached = true;
    }
    return socketPath;
  }

  registerSession(input: GiteaUdsSessionInput): { ipcToken: string; socketPath: string | null } {
    if (this.disposed) {
      throw new Error("GiteaUdsServer has been disposed");
    }
    const agentId = input.agentId.trim();
    if (!agentId) {
      throw new Error("agentId is required to register a Gitea UDS session");
    }

    const sessionMode: GiteaUdsSessionMode = input.sessionMode ?? "workspace_strict";
    let normalizedRepoSlugs: string[] | undefined;
    if (input.repoSlugs !== undefined) {
      normalizedRepoSlugs = [];
      for (const raw of input.repoSlugs) {
        const valid = normalizeAndValidateRepoSlug(raw);
        if (!valid) {
          throw new Error(`Invalid repoSlug in session registration: ${raw}`);
        }
        if (!normalizedRepoSlugs.includes(valid)) {
          normalizedRepoSlugs.push(valid);
        }
      }
      normalizedRepoSlugs.sort((a, b) => a.localeCompare(b));
      if (
        sessionMode === "bot_main_scoped" &&
        normalizedRepoSlugs.length > MAX_GIT_LEASE_REPO_SLUGS
      ) {
        throw new Error(`bot_main_scoped repoSlugs exceeds limit of ${MAX_GIT_LEASE_REPO_SLUGS}`);
      }
    }
    if (
      sessionMode === "bot_main_scoped" &&
      (!normalizedRepoSlugs || normalizedRepoSlugs.length === 0)
    ) {
      throw new Error("bot_main_scoped session requires a non-empty repoSlugs allowlist");
    }
    const maxTtlSec =
      sessionMode === "bot_main_scoped"
        ? clampScopedGitLeaseTtlSec(input.maxTtlSec)
        : input.maxTtlSec;

    this.forgetAgent(agentId);

    const ipcToken = crypto.randomBytes(32).toString("base64url");
    const record: RegisteredSessionRecord = {
      agentId,
      workspaceId: input.workspaceId?.trim() || null,
      workspaceOwnerId: input.workspaceOwnerId?.trim() || null,
      actorMemberId: input.actorMemberId?.trim() || null,
      botId: input.botId?.trim() || null,
      botName: input.botName?.trim() || null,
      botScope: input.botScope ?? null,
      ownerMemberId: input.ownerMemberId?.trim() || null,
      workspaceName: input.workspaceName?.trim() || null,
      taskTitle: input.taskTitle?.trim() || null,
      isScheduledRun: input.isScheduledRun === true,
      sessionMode,
      ...(maxTtlSec !== undefined ? { maxTtlSec } : {}),
      ...(normalizedRepoSlugs !== undefined ? { repoSlugs: normalizedRepoSlugs } : {}),
      cwd: input.cwd?.trim() || null,
      ipcToken,
      ipcTokenBuffer: Buffer.from(ipcToken, "utf8"),
    };

    this.sessionsByToken.set(ipcToken, record);
    this.tokenByAgentId.set(agentId, ipcToken);

    return {
      ipcToken,
      socketPath: this.boundSocketPath,
    };
  }

  trackScopedLeaseForAgent(agentId: string, leaseOrApprovalId: string): void {
    const cleanAgentId = agentId.trim();
    const cleanId = leaseOrApprovalId.trim();
    if (!cleanAgentId || !cleanId) {
      return;
    }
    const token = this.tokenByAgentId.get(cleanAgentId);
    const record = token ? this.sessionsByToken.get(token) : undefined;
    if (!record || record.sessionMode !== "bot_main_scoped") {
      return;
    }
    let set = this.scopedLeaseIdsByAgentId.get(cleanAgentId);
    if (!set) {
      set = new Set<string>();
      this.scopedLeaseIdsByAgentId.set(cleanAgentId, set);
    }
    set.add(cleanId);
  }

  /**
   * Tracks a scoped lease/approval handle if the session is still live; if the session
   * was already forgotten while the Hub request was in flight, revokes immediately.
   */
  trackOrRevokeScopedHandle(agentId: string, leaseOrApprovalId: string): boolean {
    const cleanAgentId = agentId.trim();
    const cleanId = leaseOrApprovalId.trim();
    if (!cleanAgentId || !cleanId) {
      return false;
    }
    const token = this.tokenByAgentId.get(cleanAgentId);
    const record = token ? this.sessionsByToken.get(token) : undefined;
    if (!record) {
      this.emitAuditLog({
        event: "revoke",
        leaseKind: "git_gitea",
        leaseId: cleanId,
        sessionMode: "bot_main_scoped",
        code: "SCOPED_SESSION_REVOKED_LATE",
        source: "uds_server",
      });
      void this.hubLeaseBroker.revokeGitLease(cleanId).catch(() => {});
      return false;
    }
    if (record.sessionMode !== "bot_main_scoped") {
      return false;
    }
    let set = this.scopedLeaseIdsByAgentId.get(cleanAgentId);
    if (!set) {
      set = new Set<string>();
      this.scopedLeaseIdsByAgentId.set(cleanAgentId, set);
    }
    set.add(cleanId);
    return true;
  }

  forgetAgent(agentId: string): void {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) {
      return;
    }
    const token = this.tokenByAgentId.get(cleanAgentId);
    const record = token !== undefined ? this.sessionsByToken.get(token) : undefined;
    if (token !== undefined) {
      this.sessionsByToken.delete(token);
      this.tokenByAgentId.delete(cleanAgentId);
    }
    const scopedLeases = this.scopedLeaseIdsByAgentId.get(cleanAgentId);
    if (scopedLeases && scopedLeases.size > 0) {
      this.scopedLeaseIdsByAgentId.delete(cleanAgentId);
      for (const leaseOrApprovalId of scopedLeases) {
        this.emitAuditLog({
          event: "revoke",
          leaseKind: "git_gitea",
          leaseId: leaseOrApprovalId,
          ...(record?.botId ? { botId: record.botId } : {}),
          ...(record?.actorMemberId ? { actorMemberId: record.actorMemberId } : {}),
          ...(record?.sessionMode ? { sessionMode: record.sessionMode } : {}),
          code: "SCOPED_SESSION_REVOKED",
          source: "uds_server",
        });
        void this.hubLeaseBroker.revokeGitLease(leaseOrApprovalId).catch(() => {});
      }
    }
  }

  invalidateScopedSessionsForMember(memberId: string): number {
    const cleanMemberId = memberId.trim();
    if (!cleanMemberId) {
      return 0;
    }
    const targetAgentIds: string[] = [];
    for (const record of this.sessionsByToken.values()) {
      if (record.sessionMode === "bot_main_scoped" && record.actorMemberId === cleanMemberId) {
        targetAgentIds.push(record.agentId);
      }
    }
    for (const agentId of targetAgentIds) {
      this.forgetAgent(agentId);
    }
    return targetAgentIds.length;
  }

  invalidateScopedSessionsForBot(botId: string): number {
    const cleanBotId = botId.trim();
    if (!cleanBotId) {
      return 0;
    }
    const targetAgentIds: string[] = [];
    for (const record of this.sessionsByToken.values()) {
      if (record.sessionMode === "bot_main_scoped" && record.botId === cleanBotId) {
        targetAgentIds.push(record.agentId);
      }
    }
    for (const agentId of targetAgentIds) {
      this.forgetAgent(agentId);
    }
    return targetAgentIds.length;
  }

  lookupSession(rawToken: string): GiteaUdsSessionSnapshot | null {
    if (typeof rawToken !== "string" || rawToken.length === 0 || this.sessionsByToken.size === 0) {
      return null;
    }
    const candidateBuf = Buffer.from(rawToken, "utf8");
    let matched: RegisteredSessionRecord | null = null;
    for (const record of this.sessionsByToken.values()) {
      if (record.ipcTokenBuffer.length !== candidateBuf.length) {
        continue;
      }
      if (crypto.timingSafeEqual(record.ipcTokenBuffer, candidateBuf)) {
        matched = record;
      }
    }
    return matched ? toSessionSnapshot(matched) : null;
  }

  getSessionByAgentId(agentId: string): GiteaUdsSessionSnapshot | null {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) {
      return null;
    }
    const token = this.tokenByAgentId.get(cleanAgentId);
    if (!token) {
      return null;
    }
    const record = this.sessionsByToken.get(token);
    return record ? toSessionSnapshot(record) : null;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const allScopedAgentIds = Array.from(this.scopedLeaseIdsByAgentId.keys());
    for (const agentId of allScopedAgentIds) {
      this.forgetAgent(agentId);
    }
    if (this.exitHandlerAttached) {
      process.off("exit", this.onProcessExit);
      this.exitHandlerAttached = false;
    }

    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();

    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }

    this.sessionsByToken.clear();
    this.tokenByAgentId.clear();

    const sockPath = this.boundSocketPath;
    const sockIno = this.boundSocketIno;
    this.boundSocketPath = null;
    this.boundSocketIno = null;
    if (sockPath) {
      this.safeUnlinkSocket(sockPath, sockIno);
    }
  }

  private cleanupSyncOnExit(): void {
    this.sessionsByToken.clear();
    this.tokenByAgentId.clear();
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();
    try {
      this.server?.close();
    } catch {
      // Best-effort during process exit.
    }
    this.server = null;
    const sockPath = this.boundSocketPath;
    const sockIno = this.boundSocketIno;
    this.boundSocketPath = null;
    this.boundSocketIno = null;
    if (sockPath) {
      this.safeUnlinkSocket(sockPath, sockIno);
    }
  }

  private safeUnlinkSocket(socketPath: string, expectedIno: number | null): void {
    try {
      const stat = fs.lstatSync(socketPath);
      if (stat.isSocket() && (expectedIno === null || stat.ino === expectedIno)) {
        fs.unlinkSync(socketPath);
      }
    } catch {
      // Ignore ENOENT or already-removed socket.
    }
    if (this.usingShortTmpFallback && this.runDirPath) {
      try {
        fs.rmdirSync(this.runDirPath);
      } catch {
        // Best-effort cleanup of empty fallback dir.
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    if (this.disposed) {
      socket.destroy();
      return;
    }
    this.activeSockets.add(socket);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let requestStarted = false;
    let responseSent = false;

    const finishWithResponse = (payload: GiteaUdsResponse, destroyAfterFlush = false) => {
      if (responseSent) {
        return;
      }
      responseSent = true;
      requestStarted = true;
      socket.setTimeout(0);
      if (!socket.destroyed && socket.writable) {
        socket.end(`${JSON.stringify(payload)}\n`, () => {
          if (destroyAfterFlush && !socket.destroyed) {
            socket.destroy();
          }
        });
      } else if (destroyAfterFlush && !socket.destroyed) {
        socket.destroy();
      }
    };

    socket.setTimeout(this.requestTimeoutMs);

    socket.on("timeout", () => {
      finishWithResponse(
        {
          ok: false,
          code: "REQUEST_TIMEOUT",
          message: "Gitea UDS credential request timed out",
        },
        true,
      );
    });

    socket.on("error", () => {
      requestStarted = true;
      responseSent = true;
      this.activeSockets.delete(socket);
    });

    socket.on("close", () => {
      requestStarted = true;
      responseSent = true;
      this.activeSockets.delete(socket);
    });

    const processLine = (line: string) => {
      if (requestStarted || responseSent) {
        return;
      }
      requestStarted = true;
      socket.pause();
      void this.handleRawRequestLine(line)
        .then((response) => {
          finishWithResponse(response);
        })
        .catch(() => {
          finishWithResponse({
            ok: false,
            code: "INTERNAL_ERROR",
            message: "Unexpected error while verifying Gitea lease",
          });
        });
    };

    socket.on("data", (chunk: Buffer) => {
      if (requestStarted || responseSent) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > this.maxRequestBytes) {
        finishWithResponse(
          {
            ok: false,
            code: "REQUEST_TOO_LARGE",
            message: `Request exceeds maximum size of ${this.maxRequestBytes} bytes`,
          },
          true,
        );
        return;
      }

      const newlineIdx = chunk.indexOf(0x0a);
      if (newlineIdx >= 0) {
        chunks.push(chunk.subarray(0, newlineIdx));
        const line = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
        processLine(line);
        return;
      }
      chunks.push(chunk);
    });

    socket.on("end", () => {
      if (requestStarted || responseSent) {
        return;
      }
      if (chunks.length === 0) {
        finishWithResponse({
          ok: false,
          code: "INVALID_REQUEST",
          message: "Empty Gitea UDS request",
        });
        return;
      }
      const line = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      processLine(line);
    });
  }

  private async handleRawRequestLine(line: string): Promise<GiteaUdsResponse> {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(line);
    } catch {
      return {
        ok: false,
        code: "INVALID_JSON",
        message: "Malformed JSON request",
      };
    }

    const parsed = GiteaUdsRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        ok: false,
        code: "INVALID_REQUEST",
        message: "Invalid Gitea UDS request fields",
      };
    }

    return this.handleRequest(parsed.data);
  }

  async handleRequest(req: GiteaUdsRequest): Promise<GiteaUdsResponse> {
    const hubUrlFallback = this.getHubUrl();

    // 1. Validate ipcToken via constant-time lookup.
    const session = this.lookupSession(req.ipcToken);
    if (!session) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "INVALID_IPC_TOKEN",
        targetHost: req.host,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    const actorMemberId = session.actorMemberId?.trim() || null;
    const workspaceOwnerId = session.workspaceOwnerId?.trim() || null;

    // 2. Option A: scheduled runs or team bots without explicit triggeredByMemberId must fail-closed;
    // never fall back to workspaceOwnerId or ownerMemberId.
    if (
      (session.isScheduledRun || session.botScope === "team") &&
      (!actorMemberId || actorMemberId === SYSTEM_BOT_MEMBER_ID)
    ) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "MISSING_TRIGGERED_BY_MEMBER",
        memberId: null,
        workspaceOwnerId,
        targetHost: req.host,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    if (actorMemberId === SYSTEM_BOT_MEMBER_ID || workspaceOwnerId === SYSTEM_BOT_MEMBER_ID) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "SYSTEM_BOT_FORBIDDEN",
        memberId: actorMemberId,
        workspaceOwnerId,
        targetHost: req.host,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    // 3. Enforce 3-way identity agreement: non-empty actorMemberId === workspaceOwnerId + bound hubUserId.
    if (!actorMemberId || !workspaceOwnerId) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "MISSING_TRIGGERED_BY_MEMBER",
        memberId: actorMemberId,
        workspaceOwnerId,
        targetHost: req.host,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    if (actorMemberId !== workspaceOwnerId) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "ACTOR_OWNER_MISMATCH",
        memberId: actorMemberId,
        workspaceOwnerId,
        targetHost: req.host,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    const member = this.getRoster().find((m) => m.id === actorMemberId) ?? null;
    if (!member || member.enabled === false) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "MEMBER_INACTIVE",
        memberId: actorMemberId,
        workspaceOwnerId,
        targetHost: req.host,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    if (
      typeof member.hubUserId !== "number" ||
      !Number.isSafeInteger(member.hubUserId) ||
      member.hubUserId <= 0
    ) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "HUB_USER_UNBOUND",
        memberId: member.id,
        workspaceOwnerId,
        targetHost: req.host,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    // 4. Normalize and validate host & repoSlug against giteaStrictHosts and session.repoSlugs.
    const normalizedHost = normalizeGiteaHost(req.host);
    if (!normalizedHost || !this.giteaStrictHosts.has(normalizedHost)) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "HOST_NOT_ALLOWED",
        memberId: member.id,
        targetHost: req.host,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    let resolvedRepoSlug: string | null = null;
    const hasRepoSlugArg = req.repoSlug !== undefined && req.repoSlug.length > 0;
    const hasPathArg = req.path !== undefined && req.path.length > 0;
    if (hasRepoSlugArg || hasPathArg) {
      const fromRepoSlug = hasRepoSlugArg ? normalizeAndValidateRepoSlug(req.repoSlug!) : null;
      const fromPath = hasPathArg
        ? normalizeAndValidateRepoSlug(stripLeadingSlashes(req.path!))
        : null;
      if ((hasRepoSlugArg && !fromRepoSlug) || (hasPathArg && !fromPath)) {
        const prompt = formatGiteaLeaseAuthPrompt({
          code: "INVALID_REPO_SLUG",
          memberId: member.id,
          repoSlug: hasRepoSlugArg && !fromRepoSlug ? req.repoSlug : req.path,
          targetHost: normalizedHost,
          hubUrl: hubUrlFallback,
        });
        return { ok: false, ...prompt };
      }
      if (fromRepoSlug && fromPath && fromRepoSlug !== fromPath) {
        const prompt = formatGiteaLeaseAuthPrompt({
          code: "REPO_SCOPE_DENIED",
          memberId: member.id,
          repoSlug: fromPath,
          allowedRepoSlugs: [fromRepoSlug],
          targetHost: normalizedHost,
          hubUrl: hubUrlFallback,
        });
        return { ok: false, ...prompt };
      }
      resolvedRepoSlug = fromRepoSlug ?? fromPath;
    } else {
      const effectiveCwd = req.cwd?.trim() || session.cwd;
      if (effectiveCwd) {
        resolvedRepoSlug = await this.resolveRepoSlugFromCwd(effectiveCwd, normalizedHost);
      }
    }

    if (!resolvedRepoSlug) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "REPO_SLUG_REQUIRED",
        memberId: member.id,
        targetHost: normalizedHost,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, ...prompt };
    }

    // 5. Single 4-level multi-repo lease decision (reused by createGiteaLeaseVerifier).
    const isScopedSession = session.sessionMode === "bot_main_scoped";
    const scopedMaxTtlSec = isScopedSession
      ? clampScopedGitLeaseTtlSec(session.maxTtlSec)
      : undefined;
    const effectiveBotId = resolveEffectiveBotId(session) ?? `agent:${session.agentId}`;
    const scopedOnly: ScopedLeaseConstraint | undefined =
      isScopedSession && scopedMaxTtlSec !== undefined
        ? { botId: effectiveBotId, maxTtlSec: scopedMaxTtlSec }
        : undefined;

    const decision = evaluateGiteaMultiRepoLease({
      broker: this.hubLeaseBroker,
      memberId: member.id,
      memberUserId: member.hubUserId,
      repoSlug: resolvedRepoSlug,
      normalizedHost,
      hubUrlFallback,
      sessionAllowedRepoSlugs: session.repoSlugs,
      allowAutoReopenOnExpired: true,
      allowScopedOnDemandRequest: isScopedSession,
      ...(scopedOnly ? { scopedOnly } : {}),
      nowMs: this.now(),
    });

    if (decision.kind === "deny") {
      return { ok: false, ...decision.prompt };
    }

    if (decision.kind === "needs_reopen") {
      if (decision.reason === "active_expired" && decision.expiredLease) {
        this.emitAuditLog({
          event: "expire",
          leaseKind: "git_gitea",
          leaseId: decision.expiredLease.leaseId,
          ...(decision.expiredLease.approvalId
            ? { approvalId: decision.expiredLease.approvalId }
            : {}),
          ...(session.botId ? { botId: session.botId } : {}),
          ...(session.actorMemberId ? { actorMemberId: session.actorMemberId } : {}),
          sessionMode: session.sessionMode,
          repoSlug: resolvedRepoSlug,
          operation: req.kind,
          ttlSec: decision.expiredLease.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
          code: "LEASE_EXPIRED",
          source: "uds_server",
        });
      }
      const reopened = await this.tryReopenExpiredGitLease({
        session,
        memberId: member.id,
        memberUserId: member.hubUserId,
        repoSlug: resolvedRepoSlug,
        normalizedHost,
        operation: req.kind,
        hubUrlFallback: decision.expiredLease?.hubUrl ?? hubUrlFallback,
        otherActiveLease: decision.otherActiveLease,
        replacesLeaseId: decision.replacesLeaseId,
        purpose:
          decision.reason === "scoped_session_missing" ||
          decision.reason === "scoped_session_revoked"
            ? DEFAULT_BOT_MAIN_SCOPED_LEASE_PURPOSE
            : undefined,
      });
      if (reopened) {
        return reopened;
      }
      return { ok: false, ...decision.fallbackPrompt };
    }

    const activeLease = decision.lease;

    // 6. Single-use credential redemption via Hub; local token reference is discarded after return.
    const redeemed = await this.hubLeaseBroker.redeemGitCredential({
      leaseId: activeLease.leaseId,
      repoSlug: resolvedRepoSlug,
      operation: req.kind,
    });

    if (!redeemed.ok) {
      this.emitAuditLog({
        event: redeemed.code === "LEASE_EXPIRED" ? "expire" : "redeem",
        leaseKind: "git_gitea",
        leaseId: activeLease.leaseId,
        ...(activeLease.approvalId ? { approvalId: activeLease.approvalId } : {}),
        ...(session.botId ? { botId: session.botId } : {}),
        ...(session.actorMemberId ? { actorMemberId: session.actorMemberId } : {}),
        sessionMode: session.sessionMode,
        repoSlug: resolvedRepoSlug,
        operation: req.kind,
        ttlSec: activeLease.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
        ok: false,
        code: redeemed.code,
        source: "uds_server",
      });
      if (redeemed.code === "LEASE_EXPIRED") {
        const otherActive = this.hubLeaseBroker.getActiveGitLease({
          memberUserId: member.hubUserId,
          ...(scopedOnly ? { botId: scopedOnly.botId } : {}),
        });
        const reopened = await this.tryReopenExpiredGitLease({
          session,
          memberId: member.id,
          memberUserId: member.hubUserId,
          repoSlug: resolvedRepoSlug,
          normalizedHost,
          operation: req.kind,
          hubUrlFallback: redeemed.hubUrl ?? activeLease.hubUrl ?? hubUrlFallback,
          otherActiveLease: otherActive,
          replacesLeaseId: activeLease.leaseId,
        });
        if (reopened) {
          return reopened;
        }
      }
      const prompt = formatGiteaLeaseAuthPrompt({
        code: redeemed.code,
        memberId: member.id,
        repoSlug: resolvedRepoSlug,
        allowedRepoSlugs: activeLease.repoScopes,
        targetHost: normalizedHost,
        hubUrl: redeemed.hubUrl ?? activeLease.hubUrl ?? hubUrlFallback,
        approvalId: redeemed.approvalId ?? activeLease.approvalId,
        expiresAt: activeLease.expiresAt,
        ttlSec: activeLease.ttlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
        nowMs: this.now(),
        expiresAtScope: redeemed.expiresAtScope ?? activeLease.expiresAtScope,
        forgeEnforcedExpiry: redeemed.forgeEnforcedExpiry ?? activeLease.forgeEnforcedExpiry,
        detail: redeemed.message,
      });
      return { ok: false, ...prompt };
    }

    if (
      isScopedSession &&
      scopedMaxTtlSec !== undefined &&
      activeLease.botId === effectiveBotId &&
      activeLease.repoScopes.length === 1 &&
      typeof activeLease.ttlSec === "number" &&
      activeLease.ttlSec <= scopedMaxTtlSec
    ) {
      this.trackScopedLeaseForAgent(session.agentId, activeLease.leaseId);
    }

    return {
      ok: true,
      username: redeemed.username,
      token: redeemed.token,
      expiresAt: redeemed.expiresAt,
      ...(redeemed.expiresAtScope !== undefined ? { expiresAtScope: redeemed.expiresAtScope } : {}),
      ...(redeemed.forgeEnforcedExpiry !== undefined
        ? { forgeEnforcedExpiry: redeemed.forgeEnforcedExpiry }
        : {}),
    };
  }

  private async tryReopenExpiredGitLease(params: {
    session: GiteaUdsSessionSnapshot;
    memberId: string;
    memberUserId: number;
    repoSlug: string;
    normalizedHost: string;
    operation: GiteaUdsRequest["kind"];
    hubUrlFallback: string | null;
    otherActiveLease?: ActiveGitLeaseInfo | null;
    replacesLeaseId?: string;
    purpose?: string;
  }): Promise<GiteaUdsResponse | null> {
    if (!this.getHostId) {
      return null;
    }
    const hostId = this.getHostId().trim();
    if (!hostId) {
      return null;
    }
    const botId = resolveEffectiveBotId(params.session) ?? `agent:${params.session.agentId}`;
    const scopedTtlSec =
      params.session.sessionMode === "bot_main_scoped"
        ? clampScopedGitLeaseTtlSec(params.session.maxTtlSec)
        : undefined;
    let reopened: Awaited<ReturnType<HubLeaseBroker["resolveGitLease"]>>;
    try {
      reopened = await this.hubLeaseBroker.resolveGitLease({
        botId,
        memberUserId: params.memberUserId,
        hostId,
        repoSlugs: [params.repoSlug],
        ...(scopedTtlSec !== undefined ? { ttlSec: scopedTtlSec } : {}),
        ...(params.session.sessionMode === "bot_main_scoped"
          ? { disableCrossSessionReuse: true }
          : {}),
        purpose: params.purpose ?? "Gitea 租约过期或失效后重新申请",
        ...(params.session.botName ? { botName: params.session.botName } : {}),
        ...(params.session.workspaceName ? { workspaceName: params.session.workspaceName } : {}),
        ...(params.session.taskTitle ? { taskTitle: params.session.taskTitle } : {}),
        ...(params.replacesLeaseId ? { replacesLeaseId: params.replacesLeaseId } : {}),
      });
    } catch {
      return null;
    }

    if (reopened.status === "pending_approval") {
      if (params.session.sessionMode === "bot_main_scoped") {
        this.trackOrRevokeScopedHandle(params.session.agentId, reopened.approvalId);
        if (reopened.leaseId) {
          this.trackOrRevokeScopedHandle(params.session.agentId, reopened.leaseId);
        }
      }
      const otherActive =
        params.otherActiveLease && !params.otherActiveLease.repoScopes.includes(params.repoSlug)
          ? params.otherActiveLease
          : null;
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "LEASE_PENDING_APPROVAL",
        memberId: params.memberId,
        repoSlug: params.repoSlug,
        targetHost: params.normalizedHost,
        hubUrl: reopened.hubUrl ?? params.hubUrlFallback,
        approvalId: reopened.approvalId,
        ...(otherActive
          ? {
              existingLeaseApprovalId: otherActive.approvalId,
              existingLeaseRepoScopes: otherActive.repoScopes,
            }
          : {}),
        approvalExpiresAt: reopened.approvalExpiresAt,
        expiresAt: reopened.expiresAt,
        ttlSec: reopened.ttlSec ?? scopedTtlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
        nowMs: this.now(),
      });
      return { ok: false, ...prompt };
    }

    if (reopened.status === "active") {
      if (
        params.session.sessionMode === "bot_main_scoped" &&
        scopedTtlSec !== undefined &&
        (reopened.botId !== botId ||
          reopened.repoScopes.length !== 1 ||
          typeof reopened.ttlSec !== "number" ||
          reopened.ttlSec > scopedTtlSec)
      ) {
        const prompt = formatGiteaLeaseAuthPrompt({
          code: "REPO_SCOPE_DENIED",
          memberId: params.memberId,
          repoSlug: params.repoSlug,
          allowedRepoSlugs: reopened.repoScopes,
          targetHost: params.normalizedHost,
          hubUrl: reopened.hubUrl ?? params.hubUrlFallback,
          ttlSec: scopedTtlSec,
          detail: "返回的租约不符合 bot_main_scoped 单仓短 TTL 约束",
        });
        return { ok: false, ...prompt };
      }
      const redeemed = await this.hubLeaseBroker.redeemGitCredential({
        leaseId: reopened.leaseId,
        repoSlug: params.repoSlug,
        operation: params.operation,
      });
      if (redeemed.ok) {
        if (params.session.sessionMode === "bot_main_scoped") {
          this.trackOrRevokeScopedHandle(params.session.agentId, reopened.leaseId);
        }
        return {
          ok: true,
          username: redeemed.username,
          token: redeemed.token,
          expiresAt: redeemed.expiresAt,
          ...(redeemed.expiresAtScope !== undefined
            ? { expiresAtScope: redeemed.expiresAtScope }
            : {}),
          ...(redeemed.forgeEnforcedExpiry !== undefined
            ? { forgeEnforcedExpiry: redeemed.forgeEnforcedExpiry }
            : {}),
        };
      }
      const prompt = formatGiteaLeaseAuthPrompt({
        code: redeemed.code,
        memberId: params.memberId,
        repoSlug: params.repoSlug,
        allowedRepoSlugs: reopened.repoScopes,
        targetHost: params.normalizedHost,
        hubUrl: redeemed.hubUrl ?? reopened.hubUrl ?? params.hubUrlFallback,
        approvalId: redeemed.approvalId ?? reopened.approvalId,
        expiresAt: reopened.expiresAt,
        ttlSec: reopened.ttlSec ?? scopedTtlSec ?? DEFAULT_GIT_LEASE_TTL_SEC,
        nowMs: this.now(),
        expiresAtScope: redeemed.expiresAtScope ?? reopened.expiresAtScope,
        forgeEnforcedExpiry: redeemed.forgeEnforcedExpiry ?? reopened.forgeEnforcedExpiry,
        detail: redeemed.message,
      });
      return { ok: false, ...prompt };
    }

    return null;
  }
}

/**
 * Creates a reusable `GiteaLeaseVerifier` compatible with `AttributionGuard`.
 * Performs real-time in-memory verification against `HubLeaseBroker` without
 * making redundant `/redeem` HTTP calls.
 */
export function createGiteaLeaseVerifier(
  options: CreateGiteaLeaseVerifierOptions,
): GiteaLeaseVerifier {
  const strictHosts = buildStrictHostSet(options.giteaStrictHosts);
  const now = options.now ?? (() => Date.now());
  const getHubUrl = options.getHubUrl ?? (() => null);

  return async (context: GiteaLeaseVerificationContext): Promise<GiteaLeaseVerificationResult> => {
    const hubUrlFallback = getHubUrl();
    const session = options.getSessionByAgentId?.(context.agentId) ?? null;

    const actorMemberId = context.actorMemberId.trim();
    const workspaceOwnerId = context.workspaceOwnerId.trim();

    if (
      session &&
      (session.isScheduledRun || session.botScope === "team") &&
      (!session.actorMemberId || session.actorMemberId === SYSTEM_BOT_MEMBER_ID)
    ) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "MISSING_TRIGGERED_BY_MEMBER",
        memberId: null,
        workspaceOwnerId,
        targetHost: context.targetHost,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, code: prompt.code, message: prompt.message };
    }

    if (
      !actorMemberId ||
      !workspaceOwnerId ||
      actorMemberId === SYSTEM_BOT_MEMBER_ID ||
      workspaceOwnerId === SYSTEM_BOT_MEMBER_ID
    ) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code:
          actorMemberId === SYSTEM_BOT_MEMBER_ID || workspaceOwnerId === SYSTEM_BOT_MEMBER_ID
            ? "SYSTEM_BOT_FORBIDDEN"
            : "MISSING_TRIGGERED_BY_MEMBER",
        memberId: actorMemberId || null,
        workspaceOwnerId: workspaceOwnerId || null,
        targetHost: context.targetHost,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, code: prompt.code, message: prompt.message };
    }

    if (actorMemberId !== workspaceOwnerId) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "ACTOR_OWNER_MISMATCH",
        memberId: actorMemberId,
        workspaceOwnerId,
        targetHost: context.targetHost,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, code: prompt.code, message: prompt.message };
    }

    if (
      typeof context.hubUserId !== "number" ||
      !Number.isSafeInteger(context.hubUserId) ||
      context.hubUserId <= 0
    ) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "HUB_USER_UNBOUND",
        memberId: actorMemberId,
        workspaceOwnerId,
        targetHost: context.targetHost,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, code: prompt.code, message: prompt.message };
    }

    const normalizedHost = normalizeGiteaHost(context.targetHost);
    if (!normalizedHost || !strictHosts.has(normalizedHost)) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "HOST_NOT_ALLOWED",
        memberId: actorMemberId,
        targetHost: context.targetHost,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, code: prompt.code, message: prompt.message };
    }

    const verifySingleRepoSlug = async (
      resolvedRepoSlug: string,
    ): Promise<GiteaLeaseVerificationResult> => {
      const isScopedSession = session?.sessionMode === "bot_main_scoped";
      const scopedOnly: ScopedLeaseConstraint | undefined =
        isScopedSession && session
          ? {
              botId: resolveEffectiveBotId(session) ?? `agent:${session.agentId}`,
              maxTtlSec: clampScopedGitLeaseTtlSec(session.maxTtlSec),
            }
          : undefined;
      const decision = evaluateGiteaMultiRepoLease({
        broker: options.hubLeaseBroker,
        memberId: actorMemberId,
        memberUserId: context.hubUserId,
        repoSlug: resolvedRepoSlug,
        normalizedHost,
        hubUrlFallback,
        sessionAllowedRepoSlugs: session?.repoSlugs,
        allowAutoReopenOnExpired: false,
        allowScopedOnDemandRequest: false,
        ...(scopedOnly ? { scopedOnly } : {}),
        nowMs: now(),
      });

      if (decision.kind === "active") {
        return {
          ok: true,
          leaseId: decision.lease.leaseId,
          leaseMemberUserId: decision.lease.memberUserId,
        };
      }

      if (decision.kind === "deny") {
        if (
          decision.reopenableReason !== undefined &&
          session?.sessionMode === "bot_main_scoped" &&
          session.repoSlugs !== undefined &&
          session.repoSlugs.includes(resolvedRepoSlug) &&
          options.onScopedLeaseMissing
        ) {
          const requested = await options.onScopedLeaseMissing({
            session,
            memberId: actorMemberId,
            memberUserId: context.hubUserId,
            repoSlug: resolvedRepoSlug,
            targetHost: normalizedHost,
            workspaceId: context.workspaceId ?? null,
            cwd: context.cwd ?? null,
            hubUrlFallback,
            reopenableReason: decision.reopenableReason,
            ...(decision.replacesLeaseId ? { replacesLeaseId: decision.replacesLeaseId } : {}),
          });
          if (requested) {
            return requested;
          }
        }
        return { ok: false, code: decision.prompt.code, message: decision.prompt.message };
      }

      return {
        ok: false,
        code: decision.fallbackPrompt.code,
        message: decision.fallbackPrompt.message,
      };
    };

    const targetRepoSlugs: string[] = [];
    if (options.resolveRepoSlug) {
      const rawResolved = await options.resolveRepoSlug(context);
      if (rawResolved !== null && rawResolved !== undefined && rawResolved !== "") {
        const normalized = normalizeAndValidateRepoSlug(rawResolved);
        if (!normalized) {
          const prompt = formatGiteaLeaseAuthPrompt({
            code: "INVALID_REPO_SLUG",
            memberId: actorMemberId,
            repoSlug: rawResolved,
            targetHost: normalizedHost,
            hubUrl: hubUrlFallback,
          });
          return { ok: false, code: prompt.code, message: prompt.message };
        }
        targetRepoSlugs.push(normalized);
      }
    } else {
      const extracted = extractGitTargetReposFromCommand(
        context.command,
        normalizedHost,
        normalizeAndValidateRepoSlug,
      );
      if (extracted.hasUnresolvedDynamicRepoTarget) {
        const prompt = formatGiteaLeaseAuthPrompt({
          code: "INVALID_REPO_SLUG",
          memberId: actorMemberId,
          targetHost: normalizedHost,
          hubUrl: hubUrlFallback,
          detail:
            "命令中包含无法静态解析的动态仓库参数（--repo / GITEA_CLI_REPO），已按 fail-closed 策略拦截（不回落 cwd）",
        });
        return { ok: false, code: prompt.code, message: prompt.message };
      }
      const pushUniqueTarget = (slug: string) => {
        if (!targetRepoSlugs.includes(slug)) {
          targetRepoSlugs.push(slug);
        }
      };
      if (extracted.writeRepoSlugs.length > 0) {
        // Multi-segment write commands must verify every distinct write target (fail closed).
        for (const slug of extracted.writeRepoSlugs) {
          pushUniqueTarget(slug);
        }
      }
      if (extracted.hasImplicitWriteTarget) {
        const cwdSlug = context.cwd
          ? await defaultResolveRepoSlugFromCwd(context.cwd, normalizedHost)
          : null;
        if (!cwdSlug) {
          const prompt = formatGiteaLeaseAuthPrompt({
            code: "REPO_SLUG_REQUIRED",
            memberId: actorMemberId,
            targetHost: normalizedHost,
            hubUrl: hubUrlFallback,
          });
          return { ok: false, code: prompt.code, message: prompt.message };
        }
        pushUniqueTarget(cwdSlug);
      } else if (targetRepoSlugs.length === 0) {
        if (extracted.repoSlugs.length > 0) {
          pushUniqueTarget(extracted.repoSlugs[extracted.repoSlugs.length - 1]!);
        } else if (context.cwd) {
          const cwdSlug = await defaultResolveRepoSlugFromCwd(context.cwd, normalizedHost);
          if (cwdSlug) {
            pushUniqueTarget(cwdSlug);
          }
        }
      }
    }

    if (targetRepoSlugs.length === 0) {
      const prompt = formatGiteaLeaseAuthPrompt({
        code: "REPO_SLUG_REQUIRED",
        memberId: actorMemberId,
        targetHost: normalizedHost,
        hubUrl: hubUrlFallback,
      });
      return { ok: false, code: prompt.code, message: prompt.message };
    }

    let lastOkResult: GiteaLeaseVerificationResult = { ok: true };
    for (const slug of targetRepoSlugs) {
      const verdict = await verifySingleRepoSlug(slug);
      if (!verdict.ok) {
        return verdict;
      }
      lastOkResult = verdict;
    }
    return lastOkResult;
  };
}
