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
