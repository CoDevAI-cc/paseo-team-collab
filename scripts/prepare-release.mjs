#!/usr/bin/env node
/**
 * Prepare a release commit and annotated Git tag (`vX.Y.Z`):
 * - Computes or validates the target SemVer version
 * - Updates `package.json`, `README.md`, and `README.zh-CN.md` badges
 * - Runs pre-release verification (`typecheck`, `lint`, `format:check`, `test`, `pack:check`)
 * - Creates `chore(release): vX.Y.Z` commit and annotated `vX.Y.Z` tag (and optionally pushes)
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_PATTERN = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?$/;
const BUMP_KINDS = new Set(["patch", "minor", "major"]);
const README_FILES = ["README.md", "README.zh-CN.md"];

function parseArgs(argv) {
  const args = {
    target: "",
    dryRun: false,
    push: false,
    allowBranch: false,
  };
  for (const arg of argv) {
    if (arg === "--dry-run") {
      args.dryRun = true;
    } else if (arg === "--push") {
      args.push = true;
    } else if (arg === "--allow-branch") {
      args.allowBranch = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!args.target) {
      args.target = arg;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }
  if (!args.target) {
    throw new Error(
      "Usage: npm run release:prepare -- <patch|minor|major|X.Y.Z> [--dry-run] [--push] [--allow-branch]",
    );
  }
  return args;
}

function computeNextVersion(currentVersion, target) {
  if (BUMP_KINDS.has(target)) {
    const match = SEMVER_PATTERN.exec(currentVersion);
    if (!match) {
      throw new Error(`Current version '${currentVersion}' is not valid SemVer`);
    }
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (target === "major") return `${major + 1}.0.0`;
    if (target === "minor") return `${major}.${minor + 1}.0`;
    return `${major}.${minor}.${patch + 1}`;
  }
  const normalized = target.startsWith("v") ? target.slice(1) : target;
  if (!SEMVER_PATTERN.test(normalized)) {
    throw new Error(`Invalid target version '${target}'. Expected patch|minor|major or X.Y.Z`);
  }
  return normalized;
}

function git(args, options = {}) {
  return execFileSync("git", args, { cwd: rootDir, encoding: "utf8", ...options }).trim();
}

function runNpm(scriptName) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  execFileSync(npmCmd, ["run", scriptName], { cwd: rootDir, stdio: "inherit" });
}

function updateReadmeBadges(currentVersion, nextVersion) {
  const currentBadge = currentVersion.replaceAll("-", "--");
  const nextBadge = nextVersion.replaceAll("-", "--");
  const badgePattern = new RegExp(`version-${escapeRegex(currentBadge)}-`, "g");

  const updated = [];
  for (const relPath of README_FILES) {
    const absPath = path.join(rootDir, relPath);
    const content = readFileSync(absPath, "utf8");
    const nextContent = content.replace(badgePattern, `version-${nextBadge}-`);
    if (nextContent === content) {
      throw new Error(`Could not find version badge 'version-${currentBadge}-' in ${relPath}`);
    }
    updated.push({ relPath, absPath, nextContent });
  }
  return updated;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkgPath = path.join(rootDir, "package.json");
  const pkgRaw = readFileSync(pkgPath, "utf8");
  const pkg = JSON.parse(pkgRaw);
  const currentVersion = pkg.version;
  const nextVersion = computeNextVersion(currentVersion, args.target);
  const nextTag = `v${nextVersion}`;

  if (nextVersion === currentVersion) {
    throw new Error(`Target version ${nextVersion} matches current version.`);
  }

  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!args.allowBranch && branch !== "main") {
    throw new Error(
      `Releases must be prepared from 'main' (current branch: '${branch}'). Pass --allow-branch to override.`,
    );
  }

  const dirty = git(["status", "--porcelain"]);
  if (!args.dryRun && dirty) {
    throw new Error(
      "Working tree is not clean. Commit or stash changes before preparing a release.",
    );
  }

  const existingTag = git(["tag", "--list", nextTag]);
  if (existingTag) {
    throw new Error(`Git tag '${nextTag}' already exists.`);
  }

  const readmeUpdates = updateReadmeBadges(currentVersion, nextVersion);
  const nextPkg = { ...pkg, version: nextVersion };
  const nextPkgRaw = `${JSON.stringify(nextPkg, null, 2)}\n`;

  if (args.dryRun) {
    console.log(`[dry-run] Release preparation plan:`);
    console.log(`  branch:  ${branch}`);
    console.log(`  version: ${currentVersion} -> ${nextVersion} (tag ${nextTag})`);
    console.log(`  files:   package.json, ${readmeUpdates.map((u) => u.relPath).join(", ")}`);
    console.log(
      `  push:    ${args.push ? "yes (origin main + tag)" : "no (local commit + tag only)"}`,
    );
    return;
  }

  writeFileSync(pkgPath, nextPkgRaw, "utf8");
  for (const item of readmeUpdates) {
    writeFileSync(item.absPath, item.nextContent, "utf8");
  }

  for (const check of ["typecheck", "lint", "format:check", "test", "pack:check"]) {
    runNpm(check);
  }

  git(["add", "package.json", ...README_FILES]);
  git(["commit", "-m", `chore(release): ${nextTag}`]);
  git(["tag", "-a", nextTag, "-m", `Release ${nextTag}`]);

  if (args.push) {
    git(["push", "origin", branch, nextTag], { stdio: "inherit" });
    console.log(`Pushed ${branch} and ${nextTag} to origin.`);
  } else {
    console.log(`Prepared commit and tag ${nextTag} locally.`);
    console.log(`Next: git push origin ${branch} ${nextTag}`);
  }
}

main();
