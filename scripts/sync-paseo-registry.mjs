#!/usr/bin/env node
/**
 * Sync the pinned Git commit in getpaseo/plugins (plugins/codevai-cc/team-collab.json)
 * by creating or updating a fork branch and opening a bump PR against getpaseo/plugins.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UPSTREAM_OWNER = "getpaseo";
const UPSTREAM_REPO = "plugins";
const SOURCE_REPO_URL = "https://github.com/CoDevAI-cc/paseo-team-collab";
const ENTRY_PATH = "plugins/codevai-cc/team-collab.json";
const TAG_PATTERN = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseArgs(argv) {
  const args = {
    tag: "",
    commit: "",
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tag") {
      args.tag = requireValue(argv, i, "--tag");
      i++;
    } else if (arg === "--commit") {
      args.commit = requireValue(argv, i, "--commit");
      i++;
    } else if (arg === "--dry-run") {
      args.dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function resolveTarget(args) {
  const pkg = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const tag = args.tag || `v${pkg.version}`;
  if (!TAG_PATTERN.test(tag)) {
    throw new Error(`Invalid SemVer tag '${tag}'. Expected vX.Y.Z`);
  }

  let commit = args.commit || (args.tag ? "" : (process.env.GITHUB_SHA ?? "").trim());
  if (!commit) {
    commit = execFileSync("git", ["rev-parse", `${tag}^{commit}`], {
      cwd: rootDir,
      encoding: "utf8",
    }).trim();
  }
  if (!SHA_PATTERN.test(commit)) {
    throw new Error(`Invalid 40-char commit SHA: '${commit}'`);
  }
  return { tag, commit };
}

function resolveToken(dryRun) {
  const envToken =
    (process.env.REGISTRY_PR_TOKEN ?? "").trim() || (process.env.GH_TOKEN ?? "").trim();
  if (envToken) return envToken;
  if (dryRun) return "";
  try {
    const cliToken = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
    if (cliToken) return cliToken;
  } catch {
    // fall through to explicit error
  }
  throw new Error(
    "Missing GitHub token. Set REGISTRY_PR_TOKEN (Classic PAT with public_repo scope) or GH_TOKEN.",
  );
}

async function ghFetch(apiPath, token, init = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "paseo-team-collab-registry-sync",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init.headers ?? {}),
  };
  const res = await fetch(`https://api.github.com${apiPath}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = typeof data === "object" && data?.message ? data.message : String(data);
    const err = new Error(
      `GitHub API ${init.method ?? "GET"} ${apiPath} failed (${res.status}): ${msg}`,
    );
    err.status = res.status;
    throw err;
  }
  return data;
}

function decodeGithubContent(fileObj, context) {
  if (
    !isPlainObject(fileObj) ||
    fileObj.encoding !== "base64" ||
    typeof fileObj.content !== "string"
  ) {
    throw new Error(`Unexpected GitHub file payload for ${context}`);
  }
  return Buffer.from(fileObj.content, "base64").toString("utf8");
}

async function waitForForkReady(token, forkOwner, forkRepo) {
  const delaysMs = [1000, 2000, 3000, 4000, 5000, 5000, 5000];
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    try {
      await ghFetch(`/repos/${forkOwner}/${forkRepo}/git/ref/heads/main`, token);
      return;
    } catch (err) {
      if ((err.status === 404 || err.status === 409) && attempt < delaysMs.length) {
        await new Promise((r) => setTimeout(r, delaysMs[attempt]));
        continue;
      }
      throw err;
    }
  }
}

async function syncForkUpstream(token, forkOwner, forkRepo, baseSha) {
  await ghFetch(`/repos/${forkOwner}/${forkRepo}/merge-upstream`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch: "main" }),
  });
  await ghFetch(`/repos/${forkOwner}/${forkRepo}/git/commits/${baseSha}`, token);
}

async function ensureForkBranch(token, forkOwner, forkRepo, branchName, baseSha) {
  try {
    await ghFetch(`/repos/${forkOwner}/${forkRepo}/git/ref/heads/${branchName}`, token);
    return { existed: true };
  } catch (err) {
    if (err.status !== 404) throw err;
    await ghFetch(`/repos/${forkOwner}/${forkRepo}/git/refs`, token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${branchName}`, sha: baseSha }),
    });
    return { existed: false };
  }
}

function buildPrBody(tag, commit, previousCommit) {
  const lines = [
    `Updates \`${ENTRY_PATH}\` to \`${tag}\` (\`${commit}\`).`,
    "",
    `- Target commit: \`${commit}\``,
  ];
  if (previousCommit) {
    lines.push(`- Previous commit: \`${previousCommit}\``);
    lines.push(`- Diff: ${SOURCE_REPO_URL}/compare/${previousCommit}...${commit}`);
  }
  return lines.join("\n");
}

export function buildRegistryEntryUpdate(entry, { tag, commit }) {
  if (!isPlainObject(entry) || !isPlainObject(entry.artifact)) {
    throw new Error(`Invalid registry entry schema in ${ENTRY_PATH}: missing artifact object`);
  }

  const hasRepoCommit =
    isPlainObject(entry.repository) && Object.hasOwn(entry.repository, "commit");
  const previousCommit = typeof entry.artifact.commit === "string" ? entry.artifact.commit : "";
  const previousTag = typeof entry.artifact.tag === "string" ? entry.artifact.tag : "";
  const repoCommitSynced = !hasRepoCommit || entry.repository.commit === commit;
  const tagSynced = previousTag === tag;

  const upToDate = previousCommit === commit && tagSynced && repoCommitSynced;
  const nextEntry = {
    ...entry,
    artifact: { ...entry.artifact, commit, tag },
    ...(hasRepoCommit ? { repository: { ...entry.repository, commit } } : {}),
  };

  return {
    upToDate,
    previousCommit,
    previousTag,
    nextEntry,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { tag, commit } = resolveTarget(args);
  const token = resolveToken(args.dryRun);

  const entryFile = await ghFetch(
    `/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/contents/${ENTRY_PATH}?ref=main`,
    token,
  );
  const entry = JSON.parse(decodeGithubContent(entryFile, ENTRY_PATH));
  const { upToDate, previousCommit, previousTag, nextEntry } = buildRegistryEntryUpdate(entry, {
    tag,
    commit,
  });

  if (upToDate) {
    console.log(`Registry pin is already up to date at ${commit} (${tag}).`);
    return;
  }

  const nextContent = `${JSON.stringify(nextEntry, null, 2)}\n`;

  if (args.dryRun) {
    console.log(`[dry-run] Would update ${ENTRY_PATH} in ${UPSTREAM_OWNER}/${UPSTREAM_REPO}:`);
    console.log(`  tag:      ${previousTag || "(none)"} -> ${tag}`);
    console.log(`  previous: ${previousCommit}`);
    console.log(`  target:   ${commit}`);
    return;
  }

  const viewer = await ghFetch("/user", token);
  const fork = await ghFetch(`/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/forks`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const forkOwner = fork?.owner?.login || viewer.login;
  const forkRepo = fork?.name || UPSTREAM_REPO;

  await waitForForkReady(token, forkOwner, forkRepo);

  const upstreamMain = await ghFetch(
    `/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/git/ref/heads/main`,
    token,
  );
  const baseSha = upstreamMain.object.sha;
  await syncForkUpstream(token, forkOwner, forkRepo, baseSha);

  const branchName = `bump/team-collab-${tag}`;
  const { existed } = await ensureForkBranch(token, forkOwner, forkRepo, branchName, baseSha);

  const forkFile = await ghFetch(
    `/repos/${forkOwner}/${forkRepo}/contents/${ENTRY_PATH}?ref=${encodeURIComponent(branchName)}`,
    token,
  );
  const forkContent = decodeGithubContent(forkFile, `${forkOwner}/${forkRepo}:${ENTRY_PATH}`);

  let pushedUpdate = false;
  if (forkContent !== nextContent) {
    if (existed) {
      await ghFetch(`/repos/${forkOwner}/${forkRepo}/git/refs/heads/${branchName}`, token, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sha: baseSha, force: true }),
      });
      const resetFile = await ghFetch(
        `/repos/${forkOwner}/${forkRepo}/contents/${ENTRY_PATH}?ref=${encodeURIComponent(branchName)}`,
        token,
      );
      await ghFetch(`/repos/${forkOwner}/${forkRepo}/contents/${ENTRY_PATH}`, token, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: `chore(bump): codevai-cc/team-collab ${tag}`,
          content: Buffer.from(nextContent, "utf8").toString("base64"),
          sha: resetFile.sha,
          branch: branchName,
        }),
      });
    } else {
      await ghFetch(`/repos/${forkOwner}/${forkRepo}/contents/${ENTRY_PATH}`, token, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: `chore(bump): codevai-cc/team-collab ${tag}`,
          content: Buffer.from(nextContent, "utf8").toString("base64"),
          sha: forkFile.sha,
          branch: branchName,
        }),
      });
    }
    pushedUpdate = true;
  }

  const prBody = buildPrBody(tag, commit, previousCommit);
  const existingPrs = await ghFetch(
    `/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/pulls?state=open&head=${encodeURIComponent(`${forkOwner}:${branchName}`)}`,
    token,
  );
  if (Array.isArray(existingPrs) && existingPrs.length > 0) {
    const pr = existingPrs[0];
    if (pushedUpdate) {
      await ghFetch(`/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/pulls/${pr.number}`, token, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: prBody }),
      });
    }
    console.log(`Updated existing bump PR: ${pr.html_url}`);
    return;
  }

  const pr = await ghFetch(`/repos/${UPSTREAM_OWNER}/${UPSTREAM_REPO}/pulls`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      title: `chore(bump): codevai-cc/team-collab ${tag}`,
      head: `${forkOwner}:${branchName}`,
      base: "main",
      body: prBody,
    }),
  });
  console.log(`Opened bump PR: ${pr.html_url}`);
}

const isCliEntry =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
