#!/usr/bin/env node
// Compares package.json version, the pushed vX.Y.Z tag, and the Paseo Registry pin.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const REGISTRY_ORIGIN = "https://plugins.paseo.sh";
const REGISTRY_PLUGIN_ID = "codevai-cc/team-collab";

function fail(message) {
  console.error(`registry:check: ${message}`);
  process.exit(1);
}

function git(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch (error) {
    return fail(
      `git ${args.join(" ")} failed: ${error.stderr?.toString().trim() ?? error.message}`,
    );
  }
}

function normalizeRemote(url) {
  return url
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/\.git$/, "")
    .toLowerCase();
}

function short(sha) {
  return sha.slice(0, 7);
}

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const tag = `v${pkg.version}`;

const tagRefs = new Map(
  git(["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ref] = line.split("\t");
      return [ref, sha];
    }),
);
const tagCommit = tagRefs.get(`refs/tags/${tag}^{}`) ?? tagRefs.get(`refs/tags/${tag}`);
if (!tagCommit) fail(`tag ${tag} is not pushed to origin (run: git push origin ${tag})`);

let registry;
try {
  const res = await fetch(`${REGISTRY_ORIGIN}/plugins/${REGISTRY_PLUGIN_ID}.json`, {
    signal: AbortSignal.timeout(15000),
    headers: { accept: "application/json" },
  });
  if (!res.ok) fail(`registry returned HTTP ${res.status} for ${REGISTRY_PLUGIN_ID}`);
  registry = await res.json();
} catch (error) {
  fail(`cannot reach registry ${REGISTRY_ORIGIN}: ${error.message}`);
}

const pinned = registry?.artifact?.commit;
if (!pinned)
  fail(`registry entry has no artifact.commit (got ${JSON.stringify(registry?.artifact)})`);

console.log(`package.json   ${pkg.version}`);
console.log(`${tag.padEnd(14)} ${short(tagCommit)}  (origin)`);
console.log(
  `${"registry".padEnd(14)} ${short(pinned)}  (kind=${registry.artifact.kind}, updated ${registry.updatedAt})`,
);

const origin = normalizeRemote(git(["remote", "get-url", "origin"]));
const pinnedRemote = normalizeRemote(registry.artifact.remote ?? "");
if (pinnedRemote && pinnedRemote !== origin) {
  fail(`registry pins ${registry.artifact.remote} but origin is ${origin}`);
}

if (pinned !== tagCommit) {
  fail(
    `registry pin ${short(pinned)} does not match ${tag} ${short(tagCommit)}; for git-sourced plugins request a re-pin in getpaseo/plugins with ref ${tag} (RELEASING.md §5)`,
  );
}

const pinnedTag = typeof registry?.artifact?.tag === "string" ? registry.artifact.tag : "";
if (pinnedTag && pinnedTag !== tag) {
  fail(
    `registry artifact.tag '${pinnedTag}' does not match expected '${tag}'; sync plugins/codevai-cc/team-collab.json with tag ${tag}`,
  );
}

console.log(`OK: registry pin matches ${tag}`);
