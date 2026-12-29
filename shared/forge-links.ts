export type ForgeKind = "github" | "gitea" | "gitlab" | "other";

export type ChangeRequestState = "open" | "draft" | "merged" | "closed" | "unknown";

export type ChangeRequestChecksStatus = "success" | "failure" | "pending" | "none";

export type ChangeRequestReviewDecision = "approved" | "changes_requested" | "pending" | null;

export interface WorkspaceChangeRequestSummary {
  forgeKind: ForgeKind;
  number: number | null;
  url: string;
  title: string | null;
  state: ChangeRequestState;
  checksStatus: ChangeRequestChecksStatus;
  reviewDecision: ChangeRequestReviewDecision;
  hasConflict: boolean;
  isAuthoritative: boolean;
}

export interface WorkspaceLinkedIssue {
  kind: "issue" | "mr";
  number: number;
  label: string;
  url: string | null;
}

export interface WorkspaceServicePortSummary {
  scriptName: string;
  port: number;
  proxyUrl: string | null;
  status: "healthy" | "running" | "error";
}

export interface CanonicalPrUrl {
  forgeKind: ForgeKind;
  host: string;
  owner: string;
  repo: string;
  repoPath: string;
  number: number;
  canonicalWebUrl: string;
  canonicalKey: string;
}

export interface RemoteRepoIdentity {
  transport: "http" | "https" | "ssh" | "scp";
  hostname: string;
  port: string | null;
  host: string;
  owner: string;
  repo: string;
  repoPath: string;
}

export interface ForgeWebHint {
  host?: string | null;
  referenceRepository?: string | null;
}

export interface ForgeCheckEntryInput {
  name?: string;
  status?: string | null;
  url?: string | null;
}

export interface ForgePullRequestRuntimeInput {
  number?: number | null;
  url?: string | null;
  title?: string | null;
  state?: string | null;
  isMerged?: boolean | null;
  isDraft?: boolean | null;
  mergeable?: string | null;
  checksStatus?: string | null;
  checks?: readonly ForgeCheckEntryInput[] | null;
  reviewDecision?: string | null;
  repoOwner?: string | null;
  repoName?: string | null;
}

export interface WorkspaceScriptInput {
  scriptName: string;
  type?: "script" | "service" | string | null;
  port: number | null | undefined;
  localProxyUrl?: string | null;
  publicProxyUrl?: string | null;
  proxyUrl?: string | null;
  lifecycle?: string | null;
  health?: string | null;
  exitCode?: number | null;
}

const PR_NUMBER_FROM_URL_RE = /\/(?:pull|pulls|merge_requests)\/(\d+)\b/i;

const SHARED_BRANCH_NAMES = new Set([
  "main",
  "master",
  "dev",
  "develop",
  "trunk",
  "release",
  "staging",
  "head",
]);

const CLOUD_SSH_TO_WEB_HOST: Readonly<Record<string, string>> = {
  "ssh.github.com": "github.com",
  "altssh.gitlab.com": "gitlab.com",
};

const CLOUD_HOSTS = new Set([
  "github.com",
  "ssh.github.com",
  "gitlab.com",
  "altssh.gitlab.com",
  "codeberg.org",
]);

const TITLE_NOISE_PREFIX_RE = /\b(?:retry|step|attempt|phase|round|try|part|pass)\s+$/i;
const WIP_OR_DRAFT_TITLE_PREFIX_RE = /^(?:\[(?:wip|draft)\]|(?:wip|draft)\s*:|wip(?:\s+|$))/i;

export function isWipOrDraftPrTitle(title: string | null | undefined): boolean {
  if (typeof title !== "string") {
    return false;
  }
  const trimmed = title.trim();
  return trimmed.length > 0 && WIP_OR_DRAFT_TITLE_PREFIX_RE.test(trimmed);
}

interface ParsedRemoteInfo {
  transport: "http" | "https" | "ssh" | "scp";
  hostname: string;
  port: string | null;
  repoPath: string | null;
}

function normalizeRepoPath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  let cleaned = raw.trim().replace(/^\/+|\/+$/g, "");
  if (cleaned.toLowerCase().endsWith(".git")) {
    cleaned = cleaned.slice(0, -4);
  }
  cleaned = cleaned.replace(/^\/+|\/+$/g, "");
  if (!cleaned) {
    return null;
  }
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length < 2 || segments.includes("..") || segments.includes(".")) {
    return null;
  }
  return segments.join("/");
}

function parseRemoteUrl(remoteUrl: string | null | undefined): ParsedRemoteInfo | null {
  if (typeof remoteUrl !== "string") {
    return null;
  }
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }

  if (!trimmed.includes("://")) {
    const scpMatch = /^[^@]+@([^:/]+):(.+)$/.exec(trimmed);
    if (!scpMatch) {
      return null;
    }
    const hostname = scpMatch[1].trim().replace(/\.+$/, "").toLowerCase();
    const repoPath = normalizeRepoPath(scpMatch[2]);
    if (!hostname) {
      return null;
    }
    return {
      transport: "scp",
      hostname,
      port: null,
      repoPath,
    };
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

  let transport: ParsedRemoteInfo["transport"] = "ssh";
  if (proto === "http:") {
    transport = "http";
  } else if (proto === "https:") {
    transport = "https";
  }
  const hostname = parsed.hostname.trim().replace(/\.+$/, "").toLowerCase();
  if (!hostname) {
    return null;
  }

  let decodedPathname = parsed.pathname;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    // Keep raw pathname if percent-decoding fails
  }

  let port: string | null = null;
  if (parsed.port) {
    const isDefault =
      (transport === "http" && parsed.port === "80") ||
      (transport === "https" && parsed.port === "443") ||
      (transport === "ssh" && parsed.port === "22");
    if (!isDefault) {
      port = parsed.port;
    }
  }

  return {
    transport,
    hostname,
    port,
    repoPath: normalizeRepoPath(decodedPathname),
  };
}

function parseHttpUrlSafe(rawUrl: string | null | undefined): URL | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseForgeWebHost(rawHost: string | null | undefined): {
  schemeHint: "http" | "https" | null;
  hostname: string;
  port: string | null;
} | null {
  if (typeof rawHost !== "string") {
    return null;
  }
  const trimmed = rawHost.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes("://")) {
    const parsed = parseHttpUrlSafe(trimmed);
    if (!parsed) {
      return null;
    }
    const schemeHint = parsed.protocol === "http:" ? "http" : "https";
    const defaultPort = schemeHint === "http" ? "80" : "443";
    return {
      schemeHint,
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port && parsed.port !== defaultPort ? parsed.port : null,
    };
  }
  const parsed = parseHttpUrlSafe(`https://${trimmed}`);
  if (!parsed) {
    return null;
  }
  return {
    schemeHint: null,
    hostname: parsed.hostname.toLowerCase(),
    port: parsed.port ? parsed.port : null,
  };
}

function inferForgeKindFromHost(hostname: string | null | undefined): ForgeKind | null {
  if (!hostname) {
    return null;
  }
  const lower = hostname.toLowerCase();
  if (lower.includes("github")) {
    return "github";
  }
  if (lower.includes("gitlab")) {
    return "gitlab";
  }
  if (lower.includes("gitea") || lower.includes("forgejo") || lower.includes("codeberg")) {
    return "gitea";
  }
  return null;
}

function inferForgeKindFromUrlPath(rawUrl: string | null | undefined): ForgeKind | null {
  const parsed = parseHttpUrlSafe(rawUrl);
  if (!parsed) {
    return null;
  }
  const fromHost = inferForgeKindFromHost(parsed.hostname);
  if (fromHost) {
    return fromHost;
  }
  const pathname = parsed.pathname.toLowerCase();
  if (pathname.includes("/merge_requests/")) {
    return "gitlab";
  }
  if (/\/pulls\/\d+\b/.test(pathname)) {
    return "gitea";
  }
  if (/\/pull\/\d+\b/.test(pathname)) {
    return "github";
  }
  return null;
}

export function extractPrNumberFromUrl(url: string | null | undefined): number | null {
  if (typeof url !== "string" || !url.trim()) {
    return null;
  }
  const match = PR_NUMBER_FROM_URL_RE.exec(url);
  if (!match) {
    return null;
  }
  const num = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export function resolveForgeKind(input: {
  forge?: string | null;
  forgeWeb?: ForgeWebHint | null;
  remoteUrl?: string | null;
  fallbackUrl?: string | null;
}): ForgeKind {
  const explicitForge = typeof input.forge === "string" ? input.forge.trim().toLowerCase() : "";
  if (explicitForge === "github") {
    return "github";
  }
  if (explicitForge === "gitea" || explicitForge === "forgejo" || explicitForge === "codeberg") {
    return "gitea";
  }
  if (explicitForge === "gitlab") {
    return "gitlab";
  }

  const webHost = parseForgeWebHost(input.forgeWeb?.host);
  const fromForgeWeb = inferForgeKindFromHost(webHost?.hostname);
  if (fromForgeWeb) {
    return fromForgeWeb;
  }

  const remote = parseRemoteUrl(input.remoteUrl);
  const fromRemote = inferForgeKindFromHost(remote?.hostname);
  if (fromRemote) {
    return fromRemote;
  }

  const fromUrl = inferForgeKindFromUrlPath(input.fallbackUrl);
  if (fromUrl) {
    return fromUrl;
  }

  return "other";
}

export function resolveRepositoryWebBaseUrl(input: {
  forge?: string | null;
  forgeWeb?: ForgeWebHint | null;
  remoteUrl?: string | null;
  pullRequestUrl?: string | null;
}): string | null {
  const remote = parseRemoteUrl(input.remoteUrl);
  const webHost = parseForgeWebHost(input.forgeWeb?.host);
  const prUrl = parseHttpUrlSafe(input.pullRequestUrl);

  let rawHostname = webHost?.hostname ?? remote?.hostname ?? prUrl?.hostname ?? null;
  if (!rawHostname) {
    return null;
  }
  rawHostname = CLOUD_SSH_TO_WEB_HOST[rawHostname] ?? rawHostname;
  const isCloud =
    CLOUD_HOSTS.has(rawHostname) || (remote ? CLOUD_HOSTS.has(remote.hostname) : false);

  let scheme: "http" | "https" = "https";
  if (!isCloud) {
    if (webHost?.schemeHint) {
      scheme = webHost.schemeHint;
    } else if (remote?.transport === "http") {
      scheme = "http";
    } else if (remote?.transport === "https") {
      scheme = "https";
    } else if (prUrl?.protocol === "http:") {
      scheme = "http";
    }
  }

  let port: string | null = null;
  if (!isCloud) {
    if (webHost?.port) {
      port = webHost.port;
    } else if (remote && (remote.transport === "http" || remote.transport === "https")) {
      port = remote.port;
    } else if (prUrl && prUrl.hostname.toLowerCase() === rawHostname && prUrl.port) {
      const defaultPort = prUrl.protocol === "http:" ? "80" : "443";
      if (prUrl.port !== defaultPort) {
        port = prUrl.port;
      }
    }
  }

  const repoPath =
    normalizeRepoPath(input.forgeWeb?.referenceRepository) ??
    remote?.repoPath ??
    extractRepoPathFromWebUrl(prUrl?.toString());
  if (!repoPath) {
    return null;
  }

  const authority = port ? `${rawHostname}:${port}` : rawHostname;
  return `${scheme}://${authority}/${repoPath}`;
}

function extractRepoPathFromWebUrl(rawUrl: string | null | undefined): string | null {
  const parsed = parseHttpUrlSafe(rawUrl);
  if (!parsed) {
    return null;
  }
  const stripped = parsed.pathname.replace(
    /\/(?:-\/)?(?:pull|pulls|merge_requests|issues)\/\d+.*$/i,
    "",
  );
  if (stripped === parsed.pathname) {
    return null;
  }
  return normalizeRepoPath(stripped);
}

function normalizeChangeRequestState(
  pr: ForgePullRequestRuntimeInput,
  forgeKind: ForgeKind,
): ChangeRequestState {
  const upper = typeof pr.state === "string" ? pr.state.trim().toUpperCase() : "";
  if (pr.isMerged === true || upper === "MERGED") {
    return "merged";
  }
  if (upper === "CLOSED") {
    return "closed";
  }
  if (pr.isDraft === true || upper === "DRAFT") {
    return "draft";
  }
  const allowTitleWipOverride =
    pr.isDraft !== false || forgeKind === "gitea" || forgeKind === "other";
  if (upper === "OPEN" || upper === "OPENED") {
    return allowTitleWipOverride && isWipOrDraftPrTitle(pr.title) ? "draft" : "open";
  }
  if (upper === "" && allowTitleWipOverride && isWipOrDraftPrTitle(pr.title)) {
    return "draft";
  }
  return "unknown";
}

function normalizeChecksStatus(pr: ForgePullRequestRuntimeInput): ChangeRequestChecksStatus {
  const direct = typeof pr.checksStatus === "string" ? pr.checksStatus.trim().toLowerCase() : "";
  if (direct === "success" || direct === "failure" || direct === "pending" || direct === "none") {
    return direct;
  }

  if (Array.isArray(pr.checks) && pr.checks.length > 0) {
    let hasPending = false;
    let hasSuccess = false;
    for (const check of pr.checks) {
      const st = typeof check?.status === "string" ? check.status.trim().toLowerCase() : "";
      if (st === "failure") {
        return "failure";
      }
      if (st === "pending") {
        hasPending = true;
      } else if (st === "success") {
        hasSuccess = true;
      }
    }
    if (hasPending) {
      return "pending";
    }
    if (hasSuccess) {
      return "success";
    }
  }

  return "none";
}

function normalizeReviewDecision(raw: string | null | undefined): ChangeRequestReviewDecision {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const lower = raw.trim().toLowerCase();
  if (lower === "approved") {
    return "approved";
  }
  if (lower === "changes_requested") {
    return "changes_requested";
  }
  if (lower === "pending" || lower === "review_required") {
    return "pending";
  }
  return null;
}

function matchesRepositoryWebBase(candidateUrl: URL, repoBaseUrlStr: string): boolean {
  const baseUrl = parseHttpUrlSafe(repoBaseUrlStr);
  if (!baseUrl) {
    return true;
  }
  if (candidateUrl.host.toLowerCase() !== baseUrl.host.toLowerCase()) {
    return false;
  }
  const baseRepoPath = normalizeRepoPath(baseUrl.pathname);
  if (!baseRepoPath) {
    return false;
  }
  let candidatePathname = candidateUrl.pathname;
  try {
    candidatePathname = decodeURIComponent(candidateUrl.pathname);
  } catch {
    // Keep raw pathname if percent-decoding fails
  }
  const normalizedCandidatePath = candidatePathname.replace(/^\/+/, "").toLowerCase();
  return normalizedCandidatePath.startsWith(`${baseRepoPath.toLowerCase()}/`);
}

export function extractWorkspaceChangeRequest(input: {
  forge?: string | null;
  forgeWeb?: ForgeWebHint | null;
  remoteUrl?: string | null;
  pullRequest?: ForgePullRequestRuntimeInput | null;
  fallbackPrUrl?: string | null;
}): WorkspaceChangeRequestSummary | null {
  const pr = input.pullRequest;
  if (pr && typeof pr === "object") {
    const validPrUrl = parseHttpUrlSafe(pr.url);
    if (validPrUrl) {
      const urlStr = pr.url!.trim();
      const explicitNumber =
        typeof pr.number === "number" && Number.isSafeInteger(pr.number) && pr.number > 0
          ? pr.number
          : null;
      const number = explicitNumber ?? extractPrNumberFromUrl(urlStr);
      const forgeKind = resolveForgeKind({
        forge: input.forge,
        forgeWeb: input.forgeWeb,
        remoteUrl: input.remoteUrl,
        fallbackUrl: urlStr,
      });
      const mergeableUpper =
        typeof pr.mergeable === "string" ? pr.mergeable.trim().toUpperCase() : "";
      const state = normalizeChangeRequestState(pr, forgeKind);
      const isGiteaDraftFalseConflict = forgeKind === "gitea" && state === "draft";
      const hasConflict =
        mergeableUpper === "CONFLICTING" &&
        state !== "merged" &&
        state !== "closed" &&
        !isGiteaDraftFalseConflict;
      return {
        forgeKind,
        number,
        url: urlStr,
        title: typeof pr.title === "string" && pr.title.trim() ? pr.title.trim() : null,
        state,
        checksStatus: normalizeChecksStatus(pr),
        reviewDecision: normalizeReviewDecision(pr.reviewDecision),
        hasConflict,
        isAuthoritative: true,
      };
    }
  }

  const validFallback = parseHttpUrlSafe(input.fallbackPrUrl);
  if (validFallback) {
    const repoBase = resolveRepositoryWebBaseUrl({
      forge: input.forge,
      forgeWeb: input.forgeWeb,
      remoteUrl: input.remoteUrl,
    });
    if (repoBase && !matchesRepositoryWebBase(validFallback, repoBase)) {
      return null;
    }
    const urlStr = input.fallbackPrUrl!.trim();
    const forgeKind = resolveForgeKind({
      forge: input.forge,
      forgeWeb: input.forgeWeb,
      remoteUrl: input.remoteUrl,
      fallbackUrl: urlStr,
    });
    return {
      forgeKind,
      number: extractPrNumberFromUrl(urlStr),
      url: urlStr,
      title: null,
      state: "unknown",
      checksStatus: "none",
      reviewDecision: null,
      hasConflict: false,
      isAuthoritative: false,
    };
  }

  return null;
}

function parseIssueNumber(rawDigits: string): number | null {
  const num = Number.parseInt(rawDigits, 10);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function buildLinkedIssueUrl(
  baseUrl: string | null,
  forgeKind: ForgeKind,
  kind: "issue" | "mr",
  number: number,
): string | null {
  if (!baseUrl) {
    return null;
  }
  if (kind === "mr") {
    return `${baseUrl}/-/merge_requests/${number}`;
  }
  if (forgeKind === "gitlab") {
    return `${baseUrl}/-/issues/${number}`;
  }
  return `${baseUrl}/issues/${number}`;
}

export function extractWorkspaceLinkedIssues(input: {
  title?: string | null;
  branch?: string | null;
  forge?: string | null;
  forgeWeb?: ForgeWebHint | null;
  remoteUrl?: string | null;
  changeRequest?: WorkspaceChangeRequestSummary | null;
}): WorkspaceLinkedIssue[] {
  const forgeKind =
    input.changeRequest?.forgeKind ??
    resolveForgeKind({
      forge: input.forge,
      forgeWeb: input.forgeWeb,
      remoteUrl: input.remoteUrl,
      fallbackUrl: input.changeRequest?.url ?? null,
    });

  const baseUrl = resolveRepositoryWebBaseUrl({
    forge: input.forge,
    forgeWeb: input.forgeWeb,
    remoteUrl: input.remoteUrl,
    pullRequestUrl: input.changeRequest?.url ?? null,
  });

  const activeCrNumber = input.changeRequest?.number ?? null;
  const seen = new Set<string>();
  const results: WorkspaceLinkedIssue[] = [];

  const pushCandidate = (kind: "issue" | "mr", num: number) => {
    if (activeCrNumber !== null && num === activeCrNumber) {
      if (kind === "mr" || forgeKind !== "gitlab") {
        return;
      }
    }
    const dedupKey = `${kind}:${num}`;
    if (seen.has(dedupKey)) {
      return;
    }
    seen.add(dedupKey);
    const sigil = kind === "mr" ? "!" : "#";
    results.push({
      kind,
      number: num,
      label: `${sigil}${num}`,
      url: buildLinkedIssueUrl(baseUrl, forgeKind, kind, num),
    });
  };

  const rawBranch = typeof input.branch === "string" ? input.branch.trim() : "";
  if (rawBranch && !SHARED_BRANCH_NAMES.has(rawBranch.toLowerCase())) {
    const branchPrefixedRe =
      /(?<=^|[/_-])(?:issue|bug|feat|fix|task|hotfix|chore)[/_-]#?([1-9]\d{0,6})(?=$|[^0-9a-zA-Z])/gi;
    for (const match of rawBranch.matchAll(branchPrefixedRe)) {
      const num = parseIssueNumber(match[1]);
      if (num !== null) {
        pushCandidate("issue", num);
      }
    }

    const branchHashRe = /#([1-9]\d{0,6})(?=$|[^0-9a-zA-Z])/g;
    for (const match of rawBranch.matchAll(branchHashRe)) {
      const num = parseIssueNumber(match[1]);
      if (num !== null) {
        pushCandidate("issue", num);
      }
    }

    if (forgeKind === "gitlab") {
      const branchMrRe = /(?<=^|[/_-])!([1-9]\d{0,6})(?=$|[^0-9a-zA-Z])/g;
      for (const match of rawBranch.matchAll(branchMrRe)) {
        const num = parseIssueNumber(match[1]);
        if (num !== null) {
          pushCandidate("mr", num);
        }
      }
    }
  }

  const rawTitle = typeof input.title === "string" ? input.title : "";
  if (rawTitle.trim()) {
    const titleHashRe = /(?:^|[\s([{:;])#([1-9]\d{0,6})\b/g;
    for (const match of rawTitle.matchAll(titleHashRe)) {
      const fullMatch = match[0];
      const hashOffsetInMatch = fullMatch.indexOf("#");
      const hashIndex = (match.index ?? 0) + hashOffsetInMatch;
      const prefixBeforeHash = rawTitle.slice(0, hashIndex);
      if (TITLE_NOISE_PREFIX_RE.test(prefixBeforeHash)) {
        continue;
      }
      const num = parseIssueNumber(match[1]);
      if (num !== null) {
        pushCandidate("issue", num);
      }
    }

    if (forgeKind === "gitlab") {
      const titleMrRe = /(?:^|[\s([{:;])!([1-9]\d{0,6})\b/g;
      for (const match of rawTitle.matchAll(titleMrRe)) {
        const num = parseIssueNumber(match[1]);
        if (num !== null) {
          pushCandidate("mr", num);
        }
      }
    }
  }

  return results;
}

export function extractActiveServicePorts(
  scripts: readonly WorkspaceScriptInput[] | null | undefined,
): WorkspaceServicePortSummary[] {
  if (!Array.isArray(scripts) || scripts.length === 0) {
    return [];
  }

  const summaries: WorkspaceServicePortSummary[] = [];
  for (const script of scripts) {
    if (!script || typeof script !== "object") {
      continue;
    }
    const port = script.port;
    if (port === null || port === undefined || !Number.isInteger(port) || port <= 0) {
      continue;
    }
    if ((script.type ?? "service") !== "service") {
      continue;
    }

    const hasNonZeroExit =
      script.exitCode !== null && script.exitCode !== undefined && script.exitCode !== 0;
    const isActiveOrErrored =
      script.lifecycle === "running" ||
      script.lifecycle === "crashed" ||
      script.health === "unhealthy" ||
      hasNonZeroExit;
    if (!isActiveOrErrored) {
      continue;
    }

    let status: WorkspaceServicePortSummary["status"] = "running";
    if (script.health === "unhealthy" || script.lifecycle === "crashed" || hasNonZeroExit) {
      status = "error";
    } else if (script.health === "healthy") {
      status = "healthy";
    }

    const rawProxy = script.localProxyUrl || script.publicProxyUrl || script.proxyUrl || null;
    const proxyUrl = typeof rawProxy === "string" && rawProxy.trim() ? rawProxy.trim() : null;

    summaries.push({
      scriptName: script.scriptName,
      port,
      proxyUrl,
      status,
    });
  }

  return summaries;
}

export function buildForgeSearchTokens(
  changeRequest: WorkspaceChangeRequestSummary | null | undefined,
  linkedIssues: readonly WorkspaceLinkedIssue[] | null | undefined,
): string[] {
  const tokenSet = new Set<string>();
  const add = (val: string | null | undefined) => {
    if (typeof val === "string") {
      const normalized = val.trim().toLowerCase();
      if (normalized) {
        tokenSet.add(normalized);
      }
    }
  };

  let fallbackRepoSlug: string | null = null;
  if (changeRequest) {
    add(changeRequest.url);
    add(changeRequest.title);
    const crRepo = extractRepoPathFromWebUrl(changeRequest.url);
    if (crRepo) {
      fallbackRepoSlug = crRepo;
    }
    if (changeRequest.number !== null) {
      const n = changeRequest.number;
      add(`#${n}`);
      add(String(n));
      if (changeRequest.forgeKind === "gitlab") {
        add(`!${n}`);
      }
      if (crRepo) {
        add(`${crRepo}#${n}`);
        if (changeRequest.forgeKind === "gitlab") {
          add(`${crRepo}!${n}`);
        }
      }
    }
  }

  if (Array.isArray(linkedIssues)) {
    for (const issue of linkedIssues) {
      if (!issue) continue;
      add(issue.label);
      add(`#${issue.number}`);
      add(String(issue.number));
      if (issue.kind === "mr") {
        add(`!${issue.number}`);
      }
      add(issue.url);
      const issueRepo = extractRepoPathFromWebUrl(issue.url) ?? fallbackRepoSlug;
      if (issueRepo) {
        const sigil = issue.kind === "mr" ? "!" : "#";
        add(`${issueRepo}${sigil}${issue.number}`);
        add(`${issueRepo}#${issue.number}`);
      }
    }
  }

  return Array.from(tokenSet);
}

const LEADING_URL_WRAPPERS_RE = /^[<("'[`（｢「『【]+/;
const TRAILING_URL_PUNCT_RE = /[.,;:!?)'"`\]>。，；：！？）》】」』]+$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const NUMERIC_ID_RE = /^\d+$/;
// oxlint-disable-next-line no-control-regex -- reject control characters inside decoded URL segments
const INVALID_SEGMENT_CHAR_RE = /[/\\\s\x00-\x1f\x7f<>{}$]/;

const PLACEHOLDER_EXACT_HOSTS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "example",
  "invalid",
  "host",
  "hostname",
  "your-host",
  "your-domain",
  "your-gitea",
  "your-gitlab",
  "ghe-host",
]);

const PLACEHOLDER_HOST_SUFFIXES = [
  ".example.com",
  ".example.org",
  ".example.net",
  ".example",
  ".invalid",
];

const PLACEHOLDER_SEGMENTS = new Set([
  "your-org",
  "your_org",
  "your-owner",
  "your_owner",
  "your-user",
  "your_user",
  "your-username",
  "your_username",
  "your-repo",
  "your_repo",
  "your-project",
  "your_project",
  "your-team",
  "your_team",
  "repo-owner",
  "repo_owner",
  "repo-name",
  "repo_name",
  "placeholder",
  "example-org",
  "example_org",
  "example-repo",
  "example_repo",
  "my-org",
  "my_org",
  "my-repo",
  "my_repo",
  "demo-org",
  "demo_org",
  "demo-repo",
  "demo_repo",
  "sample-org",
  "sample_org",
  "sample-repo",
  "sample_repo",
  "acme-corp",
  "acme_corp",
  "acme-inc",
  "acme_inc",
  "acme-demo",
  "acme_demo",
]);

// Exact fictional demo owner/repo pairs (e.g. preview/showcase.ts) so copied demo links
// are blocked without breaking unit-test fixtures that use `acme/web` or `org/repo`.
const PLACEHOLDER_OWNER_REPO_PAIRS = new Set([
  "owner/repo",
  "user/repo",
  "acme/billing-api",
  "acme/storefront",
  "acme/checkout",
  "acme/auth-gateway",
  "acme/mobile-app",
  "acme/team-skills",
]);

const EXTRA_PLACEHOLDER_EXACT_HOSTS = new Set(["local", "localhost"]);
const EXTRA_PLACEHOLDER_HOST_SUFFIXES = [".localhost"];

const PLACEHOLDER_OWNER_PAIR_WORDS = new Set([
  "owner",
  "user",
  "username",
  "organization",
  "org-name",
  "org_name",
  "my-org",
  "my_org",
  "example",
  "example-org",
]);

const PLACEHOLDER_REPO_PAIR_WORDS = new Set([
  "repo",
  "repository",
  "project",
  "my-repo",
  "my_repo",
  "example",
  "example-repo",
]);

function cleanCandidateUrl(rawUrl: string): string {
  return rawUrl.trim().replace(LEADING_URL_WRAPPERS_RE, "").replace(TRAILING_URL_PUNCT_RE, "");
}

function hasRawPathTraversal(rawPath: string): boolean {
  const pathWithoutQueryOrHash = rawPath.split(/[?#]/, 1)[0] ?? "";
  if (pathWithoutQueryOrHash.includes("\\")) {
    return true;
  }
  const stripped = pathWithoutQueryOrHash.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!stripped) {
    return true;
  }
  const segments = stripped.split("/");
  return segments.some((seg) => seg === "" || seg === "." || seg === "..");
}

function hasRawUrlPathTraversal(cleanedUrl: string): boolean {
  const schemeSepIdx = cleanedUrl.indexOf("://");
  if (schemeSepIdx < 0) {
    return true;
  }
  const afterScheme = cleanedUrl.slice(schemeSepIdx + 3);
  const authorityPart = afterScheme.split(/[?#]/, 1)[0] ?? "";
  const firstSlash = authorityPart.indexOf("/");
  if (firstSlash < 0) {
    return true;
  }
  return hasRawPathTraversal(authorityPart.slice(firstSlash));
}

function isPlaceholderHost(hostname: string): boolean {
  if (!hostname || /[<>{}$]/.test(hostname)) {
    return true;
  }
  if (PLACEHOLDER_EXACT_HOSTS.has(hostname)) {
    return true;
  }
  return PLACEHOLDER_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function decodeValidatedSegment(rawSegment: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  if (!decoded || decoded === "." || decoded === ".." || INVALID_SEGMENT_CHAR_RE.test(decoded)) {
    return null;
  }
  return decoded;
}

function decodeValidatedSegments(rawSegments: readonly string[]): string[] | null {
  if (rawSegments.length < 2) {
    return null;
  }
  const out: string[] = [];
  for (const raw of rawSegments) {
    const decoded = decodeValidatedSegment(raw);
    if (!decoded) {
      return null;
    }
    out.push(decoded);
  }
  return out;
}

function hasPlaceholderRepoSegments(segments: readonly string[]): boolean {
  if (segments.length < 2) {
    return true;
  }
  for (const seg of segments) {
    if (PLACEHOLDER_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }
  const ownerLower = segments.slice(0, -1).join("/").toLowerCase();
  const repoLower = segments[segments.length - 1].toLowerCase();
  if (ownerLower === "owner") {
    return true;
  }
  if (
    segments.length >= 2 &&
    PLACEHOLDER_OWNER_REPO_PAIRS.has(`${segments[0].toLowerCase()}/${segments[1].toLowerCase()}`)
  ) {
    return true;
  }
  return PLACEHOLDER_OWNER_PAIR_WORDS.has(ownerLower) && PLACEHOLDER_REPO_PAIR_WORDS.has(repoLower);
}

export function isPlaceholderPrUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") {
    return false;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const hostname = parsed.hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (
    isPlaceholderHost(hostname) ||
    EXTRA_PLACEHOLDER_EXACT_HOSTS.has(hostname) ||
    EXTRA_PLACEHOLDER_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return true;
  }
  const segments = parsed.pathname
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (segments.some((seg) => PLACEHOLDER_SEGMENTS.has(seg))) {
    return true;
  }
  if (segments.length >= 2) {
    const first = segments[0];
    const second = segments[1];
    if (first === "owner" || PLACEHOLDER_OWNER_REPO_PAIRS.has(`${first}/${second}`)) {
      return true;
    }
    if (PLACEHOLDER_OWNER_PAIR_WORDS.has(first) && PLACEHOLDER_REPO_PAIR_WORDS.has(second)) {
      return true;
    }
  }
  return false;
}

function parseStrictPositiveInt(rawSegment: string | undefined): number | null {
  if (!rawSegment || !POSITIVE_INT_RE.test(rawSegment)) {
    return null;
  }
  const num = Number.parseInt(rawSegment, 10);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function buildCanonicalPrResult(params: {
  forgeKind: ForgeKind;
  scheme: "http:" | "https:";
  host: string;
  repoSegments: readonly string[];
  number: number;
  webPathKind: "pull" | "pulls" | "-/merge_requests";
}): CanonicalPrUrl | null {
  if (hasPlaceholderRepoSegments(params.repoSegments)) {
    return null;
  }
  const owner = params.repoSegments.slice(0, -1).join("/");
  const repo = params.repoSegments[params.repoSegments.length - 1];
  const repoPath = `${owner}/${repo}`;
  return {
    forgeKind: params.forgeKind,
    host: params.host,
    owner,
    repo,
    repoPath,
    number: params.number,
    canonicalWebUrl: `${params.scheme}//${params.host}/${repoPath}/${params.webPathKind}/${params.number}`,
    canonicalKey: `${params.host}:${repoPath.toLowerCase()}#${params.number}`,
  };
}

export function parseCanonicalPrUrl(rawUrl: string | null | undefined): CanonicalPrUrl | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const cleaned = cleanCandidateUrl(rawUrl);
  if (!cleaned || !/^https?:\/\//i.test(cleaned)) {
    return null;
  }
  if (hasRawUrlPathTraversal(cleaned)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const protocol: "http:" | "https:" = parsed.protocol === "http:" ? "http:" : "https:";
  const rawHostname = parsed.hostname.trim().toLowerCase();
  const hostname =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname
      : rawHostname.replace(/\.+$/, "");
  if (isPlaceholderHost(hostname)) {
    return null;
  }

  const defaultPort = protocol === "http:" ? "80" : "443";
  const nonDefaultPort = parsed.port && parsed.port !== defaultPort ? parsed.port : null;
  const host = nonDefaultPort ? `${hostname}:${nonDefaultPort}` : hostname;
  const webScheme: "http:" | "https:" = CLOUD_HOSTS.has(hostname) ? "https:" : protocol;

  const rawSegments = parsed.pathname.split("/").filter(Boolean);
  if (rawSegments.length < 4) {
    return null;
  }

  // 1. GitHub Cloud REST API (never fall through to web matchers)
  if (hostname === "api.github.com") {
    if (
      rawSegments.length < 5 ||
      rawSegments[0].toLowerCase() !== "repos" ||
      rawSegments[3].toLowerCase() !== "pulls"
    ) {
      return null;
    }
    const number = parseStrictPositiveInt(rawSegments[4]);
    const repoSegments = decodeValidatedSegments([rawSegments[1], rawSegments[2]]);
    if (!number || !repoSegments) {
      return null;
    }
    return buildCanonicalPrResult({
      forgeKind: "github",
      scheme: "https:",
      host: "github.com",
      repoSegments,
      number,
      webPathKind: "pull",
    });
  }

  // 2. Host-mounted REST API endpoints (never fall through to web matchers)
  if (rawSegments[0].toLowerCase() === "api") {
    const apiVersion = rawSegments[1]?.toLowerCase() ?? "";
    const resource = rawSegments[2]?.toLowerCase() ?? "";

    // GHE API: /api/v3/repos/<owner>/<repo>/pulls/<N>[/...]
    if (
      rawSegments.length >= 7 &&
      apiVersion === "v3" &&
      resource === "repos" &&
      rawSegments[5].toLowerCase() === "pulls"
    ) {
      const number = parseStrictPositiveInt(rawSegments[6]);
      const repoSegments = decodeValidatedSegments([rawSegments[3], rawSegments[4]]);
      if (!number || !repoSegments) {
        return null;
      }
      return buildCanonicalPrResult({
        forgeKind: "github",
        scheme: protocol,
        host,
        repoSegments,
        number,
        webPathKind: "pull",
      });
    }

    // Gitea API: /api/v1/repos/<owner>/<repo>/pulls/<N>[/...]
    if (
      rawSegments.length >= 7 &&
      apiVersion === "v1" &&
      resource === "repos" &&
      rawSegments[5].toLowerCase() === "pulls"
    ) {
      const number = parseStrictPositiveInt(rawSegments[6]);
      const repoSegments = decodeValidatedSegments([rawSegments[3], rawSegments[4]]);
      if (!number || !repoSegments) {
        return null;
      }
      return buildCanonicalPrResult({
        forgeKind: "gitea",
        scheme: protocol,
        host,
        repoSegments,
        number,
        webPathKind: "pulls",
      });
    }

    // GitLab API: /api/v4/projects/<url-encoded-path>/merge_requests/<N>[/...]
    if (
      rawSegments.length >= 6 &&
      apiVersion === "v4" &&
      resource === "projects" &&
      rawSegments[4].toLowerCase() === "merge_requests"
    ) {
      const rawProject = rawSegments[3];
      if (!rawProject || NUMERIC_ID_RE.test(rawProject)) {
        return null;
      }
      let decodedProject: string;
      try {
        decodedProject = decodeURIComponent(rawProject);
      } catch {
        return null;
      }
      if (
        !decodedProject ||
        NUMERIC_ID_RE.test(decodedProject) ||
        decodedProject.startsWith("/") ||
        decodedProject.endsWith("/") ||
        decodedProject.includes("\\")
      ) {
        return null;
      }
      const projectParts = decodedProject.split("/");
      if (projectParts.some((p) => !p || p === "." || p === "..")) {
        return null;
      }
      const repoSegments = decodeValidatedSegments(projectParts);
      const number = parseStrictPositiveInt(rawSegments[5]);
      if (!number || !repoSegments) {
        return null;
      }
      return buildCanonicalPrResult({
        forgeKind: "gitlab",
        scheme: webScheme,
        host,
        repoSegments,
        number,
        webPathKind: "-/merge_requests",
      });
    }

    return null;
  }

  // 3. GitLab Web URL: /<path>/-/merge_requests/<N> or legacy /<path>/merge_requests/<N>
  const mrIdx = rawSegments.findIndex((seg) => seg.toLowerCase() === "merge_requests");
  if (mrIdx >= 2 && mrIdx + 1 < rawSegments.length) {
    let repoRawSegments: string[] | null = null;
    if (mrIdx >= 3 && rawSegments[mrIdx - 1] === "-") {
      repoRawSegments = rawSegments.slice(0, mrIdx - 1);
    } else if (rawSegments[mrIdx - 1] !== "-") {
      repoRawSegments = rawSegments.slice(0, mrIdx);
    }
    const number = parseStrictPositiveInt(rawSegments[mrIdx + 1]);
    const repoSegments = repoRawSegments ? decodeValidatedSegments(repoRawSegments) : null;
    if (!number || !repoSegments) {
      return null;
    }
    return buildCanonicalPrResult({
      forgeKind: "gitlab",
      scheme: webScheme,
      host,
      repoSegments,
      number,
      webPathKind: "-/merge_requests",
    });
  }

  // 4. GitHub / GHE / Gitea Web URL: /<owner>/<repo>/(pull|pulls)/<N>[/...]
  const kindSegment = rawSegments[2].toLowerCase();
  if (kindSegment !== "pull" && kindSegment !== "pulls") {
    return null;
  }
  const number = parseStrictPositiveInt(rawSegments[3]);
  const repoSegments = decodeValidatedSegments([rawSegments[0], rawSegments[1]]);
  if (!number || !repoSegments) {
    return null;
  }
  const hostForge = inferForgeKindFromHost(hostname);
  let forgeKind: ForgeKind;
  let webPathKind: "pull" | "pulls";
  if (hostForge === "github") {
    forgeKind = "github";
    webPathKind = "pull";
  } else if (hostForge === "gitea") {
    forgeKind = "gitea";
    webPathKind = "pulls";
  } else if (kindSegment === "pull") {
    forgeKind = "github";
    webPathKind = "pull";
  } else {
    forgeKind = "gitea";
    webPathKind = "pulls";
  }
  return buildCanonicalPrResult({
    forgeKind,
    scheme: webScheme,
    host,
    repoSegments,
    number,
    webPathKind,
  });
}

function splitAuthorityHostAndPort(host: string): { hostname: string; port: string | null } {
  try {
    const parsed = new URL(`https://${host}`);
    const rawHostname = parsed.hostname.trim().toLowerCase();
    const hostname =
      rawHostname.startsWith("[") && rawHostname.endsWith("]")
        ? rawHostname
        : rawHostname.replace(/\.+$/, "");
    return {
      hostname,
      port: parsed.port || null,
    };
  } catch {
    return {
      hostname: host.toLowerCase(),
      port: null,
    };
  }
}

export function extractRemoteRepoIdentity(
  remoteUrl: string | null | undefined,
): RemoteRepoIdentity | null {
  if (typeof remoteUrl !== "string") {
    return null;
  }
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (!trimmed.includes("://")) {
    const scpMatch = /^[^@]+@([^:/]+):(.+)$/.exec(trimmed);
    if (!scpMatch || hasRawPathTraversal(scpMatch[2])) {
      return null;
    }
  } else if (hasRawUrlPathTraversal(trimmed)) {
    return null;
  }

  const parsed = parseRemoteUrl(trimmed);
  if (!parsed || !parsed.repoPath) {
    return null;
  }
  const hostname = CLOUD_SSH_TO_WEB_HOST[parsed.hostname] ?? parsed.hostname;
  const repoPath = parsed.repoPath.toLowerCase();
  const segments = repoPath.split("/").filter(Boolean);
  if (segments.length < 2) {
    return null;
  }
  const isHttp = parsed.transport === "http" || parsed.transport === "https";
  const host = isHttp && parsed.port ? `${hostname}:${parsed.port}` : hostname;
  return {
    transport: parsed.transport,
    hostname,
    port: parsed.port,
    host,
    owner: segments.slice(0, -1).join("/"),
    repo: segments[segments.length - 1],
    repoPath,
  };
}

export function matchesWorkspaceGitRemote(
  prRef: CanonicalPrUrl | string,
  remoteUrls: readonly string[] | null | undefined,
): boolean {
  if (!Array.isArray(remoteUrls) || remoteUrls.length === 0) {
    return false;
  }
  const parsedPr = typeof prRef === "string" ? parseCanonicalPrUrl(prRef) : prRef;
  if (!parsedPr) {
    return false;
  }
  const { hostname: prHostname, port: prPort } = splitAuthorityHostAndPort(parsedPr.host);
  const prRepoLower = parsedPr.repoPath.toLowerCase();
  for (const remoteUrl of remoteUrls) {
    const remote = extractRemoteRepoIdentity(remoteUrl);
    if (!remote || remote.repoPath !== prRepoLower) {
      continue;
    }
    if (remote.transport === "ssh" || remote.transport === "scp") {
      if (remote.hostname === prHostname) {
        return true;
      }
      continue;
    }
    if (remote.hostname === prHostname && (remote.port ?? null) === (prPort ?? null)) {
      return true;
    }
  }
  return false;
}
