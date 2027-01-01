import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyGitPackageToWorktree,
  cloneAndPrepareTargetRepo,
  collectBranchChangedFiles,
  collectTargetRepoRefs,
  exportGitPackageToDir,
  importBundleRefsToRepo,
  inspectGitEligibilityAndFingerprint,
  inspectWorkingTreeDigest,
  matchTargetProjects,
  normalizeGitRemoteUrl,
  planTargetBranchLanding,
  rollbackGitLanding,
  sanitizeRemoteUrlForClone,
} from "../server/cross-host-git.js";
import {
  TEAM_COLLAB_LINEAGE_ID_META_KEY,
  TEAM_COLLAB_MIGRATED_TO_META_KEY,
} from "../shared/contracts.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  }).trim();
}

describe("cross-host-git: eligibility & dual-fingerprint matching", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cross-host-git-s1-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("rejects non-git directories, bare repositories, and empty repositories with unborn HEAD", async () => {
    const nonGitDir = path.join(tempRoot, "plain");
    fs.mkdirSync(nonGitDir, { recursive: true });
    const nonGitRes = await inspectGitEligibilityAndFingerprint(nonGitDir);
    expect(nonGitRes.ok).toBe(false);
    if (!nonGitRes.ok) {
      expect(nonGitRes.errorCode).toBe("not_git_repository");
    }

    const bareDir = path.join(tempRoot, "bare.git");
    fs.mkdirSync(bareDir, { recursive: true });
    git(bareDir, ["init", "--bare", "-b", "main"]);
    const bareRes = await inspectGitEligibilityAndFingerprint(bareDir);
    expect(bareRes.ok).toBe(false);
    if (!bareRes.ok) {
      expect(bareRes.errorCode).toBe("not_git_repository");
    }

    const emptyRepoDir = path.join(tempRoot, "empty-repo");
    fs.mkdirSync(emptyRepoDir, { recursive: true });
    git(emptyRepoDir, ["init", "-b", "main"]);
    const emptyRes = await inspectGitEligibilityAndFingerprint(emptyRepoDir);
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.errorCode).toBe("empty_repository_without_commits");
    }
  });

  it("normalizes diverse remote URL formats and extracts dual fingerprints including monorepo relativeSubdir", async () => {
    expect(normalizeGitRemoteUrl("https://user:secret@github.com/Org/Repo.git")).toBe(
      "github.com/org/repo",
    );
    expect(normalizeGitRemoteUrl("ssh://git@Gitea.Local:2222/Team/Service.git/")).toBe(
      "gitea.local/team/service",
    );
    expect(normalizeGitRemoteUrl("git@gitlab.com:Platform/Core.git")).toBe(
      "gitlab.com/platform/core",
    );

    const repoDir = path.join(tempRoot, "mono");
    fs.mkdirSync(path.join(repoDir, "packages", "web"), { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
    git(repoDir, ["add", "README.md"]);
    git(repoDir, ["commit", "-m", "root commit"]);
    const rootSha = git(repoDir, ["rev-list", "--max-parents=0", "HEAD"]);
    git(repoDir, ["remote", "add", "origin", "https://token123@github.com/Acme/MonoRepo.git"]);

    const subRes = await inspectGitEligibilityAndFingerprint(path.join(repoDir, "packages", "web"));
    expect(subRes.ok).toBe(true);
    if (subRes.ok) {
      expect(subRes.gitTopLevel).toBe(fs.realpathSync(repoDir));
      expect(subRes.isWorktree).toBe(false);
      expect(subRes.fingerprint).toEqual({
        normalizedRemoteUrls: ["github.com/acme/monorepo"],
        rootCommitSha: rootSha,
        headSha: rootSha,
        currentBranch: "main",
        relativeSubdir: "packages/web",
        isWorktree: false,
      });
    }
  });

  it("ranks exact dual-fingerprint matches ahead of single-fingerprint matches and excludes unrelated repos", async () => {
    const originBare = path.join(tempRoot, "origin.git");
    fs.mkdirSync(originBare, { recursive: true });
    git(originBare, ["init", "--bare", "-b", "main"]);

    const srcRepo = path.join(tempRoot, "src");
    git(tempRoot, ["clone", originBare, "src"]);
    fs.writeFileSync(path.join(srcRepo, "a.txt"), "one\n");
    git(srcRepo, ["add", "a.txt"]);
    git(srcRepo, ["commit", "-m", "initial"]);
    git(srcRepo, ["push", "-u", "origin", "main"]);
    git(srcRepo, ["remote", "set-url", "origin", "https://github.com/Acme/App.git"]);

    // Target exact match: same remote + same root commit
    const exactRepo = path.join(tempRoot, "target-exact");
    git(tempRoot, ["clone", originBare, "target-exact"]);
    git(exactRepo, ["remote", "set-url", "origin", "git@github.com:acme/app.git"]);

    // Target root-only match: same root commit, different remote
    const rootOnlyRepo = path.join(tempRoot, "target-root");
    git(tempRoot, ["clone", originBare, "target-root"]);
    git(rootOnlyRepo, ["remote", "set-url", "origin", "https://github.com/Fork/App.git"]);

    // Target unrelated repo
    const otherRepo = path.join(tempRoot, "target-other");
    fs.mkdirSync(otherRepo, { recursive: true });
    git(otherRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(otherRepo, "b.txt"), "two\n");
    git(otherRepo, ["add", "b.txt"]);
    git(otherRepo, ["commit", "-m", "unrelated"]);
    git(otherRepo, ["remote", "add", "origin", "https://github.com/Other/Repo.git"]);

    const inspected = await inspectGitEligibilityAndFingerprint(srcRepo);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;

    const matches = await matchTargetProjects(inspected.fingerprint, [
      { projectId: "proj_other", projectName: "Other", rootPath: otherRepo },
      { projectId: "proj_root", projectName: "Fork", rootPath: rootOnlyRepo },
      { projectId: "proj_exact", projectName: "Exact", rootPath: exactRepo },
    ]);

    expect(matches.map((m) => [m.projectId, m.matchKind])).toEqual([
      ["proj_exact", "exact"],
      ["proj_root", "matched"],
    ]);
    expect(matches[0].rootCommitMatched).toBe(true);
    expect(matches[0].matchedRemoteUrls).toEqual(["github.com/acme/app"]);
    expect(matches[1].rootCommitMatched).toBe(true);
    expect(matches[1].matchedRemoteUrls).toEqual([]);
  });
});

describe("cross-host-git: working tree digest, branch planning, packaging & landing", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cross-host-git-s2-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("computes deterministic workingTreeDigest ignoring .paseo/HANDOFF.md and detects edits to already-dirty files", async () => {
    const repoDir = path.join(tempRoot, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "feat/digest"]);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n");
    git(repoDir, ["add", "app.ts"]);
    git(repoDir, ["commit", "-m", "init"]);

    const clean1 = await inspectWorkingTreeDigest(repoDir);
    fs.mkdirSync(path.join(repoDir, ".paseo"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".paseo", "HANDOFF.md"), "# Handoff mirror\n");
    const cleanWithMirror = await inspectWorkingTreeDigest(repoDir);
    if (!clean1.ok || !cleanWithMirror.ok) throw new Error("expected ok digest");
    expect(cleanWithMirror.isDirty).toBe(false);
    expect(cleanWithMirror.dirtyFileCount).toBe(0);
    expect(cleanWithMirror.workingTreeDigest).toBe(clean1.workingTreeDigest);

    // Edit tracked file once -> dirty
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2;\n");
    const dirty1 = await inspectWorkingTreeDigest(repoDir);
    if (!dirty1.ok) throw new Error("expected ok dirty1");
    expect(dirty1.isDirty).toBe(true);
    expect(dirty1.dirtyFileCount).toBe(1);
    expect(dirty1.workingTreeDigest).not.toBe(clean1.workingTreeDigest);

    // Edit same dirty file again -> status path is unchanged, digest MUST still change!
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 3;\n");
    const dirty2 = await inspectWorkingTreeDigest(repoDir);
    if (!dirty2.ok) throw new Error("expected ok dirty2");
    expect(dirty2.workingTreeDigest).not.toBe(dirty1.workingTreeDigest);
  });

  it("plans create, fast_forward, reuse_lineage, and suffix branch landings safely", async () => {
    const bare = path.join(tempRoot, "origin.git");
    fs.mkdirSync(bare, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);

    const repoDir = path.join(tempRoot, "target-repo");
    git(tempRoot, ["clone", bare, "target-repo"]);
    fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n");
    git(repoDir, ["add", "base.txt"]);
    git(repoDir, ["commit", "-m", "c1"]);
    const c1 = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, ["push", "-u", "origin", "main"]);

    // Detach main checkout so feature branches are isolated
    git(repoDir, ["branch", "feat/ff", c1]);
    git(repoDir, ["branch", "feat/div", c1]);
    git(repoDir, ["checkout", "feat/div"]);
    fs.writeFileSync(path.join(repoDir, "div.txt"), "local diverge\n");
    git(repoDir, ["add", "div.txt"]);
    git(repoDir, ["commit", "-m", "local diverged"]);
    git(repoDir, ["checkout", "--detach", c1]);

    // Create a second commit C2 in another clone to represent incoming sourceHeadSha
    const srcClone = path.join(tempRoot, "src-clone");
    git(tempRoot, ["clone", bare, "src-clone"]);
    git(srcClone, ["checkout", "-b", "feat/ff"]);
    fs.writeFileSync(path.join(srcClone, "next.txt"), "c2\n");
    git(srcClone, ["add", "next.txt"]);
    git(srcClone, ["commit", "-m", "c2"]);
    const c2 = git(srcClone, ["rev-parse", "HEAD"]);

    // 1. Missing branch -> create
    const createPlan = await planTargetBranchLanding({
      targetProjectRoot: repoDir,
      requestedBranch: "feat/brand-new",
      sourceHeadSha: c2,
      lineageId: "lin_1",
      transferId: "xfr_abcd1234",
      existingWorkspaces: [],
    });
    expect(createPlan.resolution).toBe("create");
    expect(createPlan.resolvedBranch).toBe("feat/brand-new");

    // 2. Unchecked-out ancestor branch -> fast_forward (when target ODB knows c2 or pre-fetch)
    git(repoDir, ["fetch", srcClone, "feat/ff:refs/team-collab/tmp-check"]);
    const ffPlan = await planTargetBranchLanding({
      targetProjectRoot: repoDir,
      requestedBranch: "feat/ff",
      sourceHeadSha: c2,
      lineageId: "lin_1",
      transferId: "xfr_abcd1234",
      existingWorkspaces: [],
    });
    expect(ffPlan.resolution).toBe("fast_forward");
    expect(ffPlan.resolvedBranch).toBe("feat/ff");

    // 3. Diverged local branch -> suffix
    const divPlan = await planTargetBranchLanding({
      targetProjectRoot: repoDir,
      requestedBranch: "feat/div",
      sourceHeadSha: c2,
      lineageId: "lin_1",
      transferId: "xfr_abcd1234",
      existingWorkspaces: [],
    });
    expect(divPlan.resolution).toBe("suffix");
    expect(divPlan.resolvedBranch).toMatch(/^feat\/div-handoff-[0-9a-f]{4}$/);

    // 4. Checked-out worktree with matching lineageId + migrated-to + clean (with .paseo/HANDOFF.md) -> reuse_lineage
    const wtReuse = path.join(tempRoot, "wt-reuse");
    git(repoDir, ["worktree", "add", "-b", "feat/reuse", wtReuse, c1]);
    fs.mkdirSync(path.join(wtReuse, ".paseo"), { recursive: true });
    fs.writeFileSync(path.join(wtReuse, ".paseo", "HANDOFF.md"), "# Mirror\n");

    const reusePlan = await planTargetBranchLanding({
      targetProjectRoot: repoDir,
      requestedBranch: "feat/reuse",
      sourceHeadSha: c2,
      lineageId: "lin_reuse_1",
      transferId: "xfr_9999aaaa",
      existingWorkspaces: [
        {
          workspaceId: "ws_reuse",
          workspaceDirectory: wtReuse,
          metadata: {
            [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_reuse_1",
            [TEAM_COLLAB_MIGRATED_TO_META_KEY]: {
              targetHostId: "host_b",
              targetHostLabel: "Host B",
              targetWorkspaceId: "ws_b",
              targetBranch: "feat/reuse",
              targetCommitSha: c1,
              lineageId: "lin_reuse_1",
              transferId: "xfr_prev",
              migratedAt: "2026-11-30T00:00:00.000Z",
            },
          },
          hasActiveAgents: false,
          hasActiveTerminals: false,
        },
      ],
    });
    expect(reusePlan.resolution).toBe("reuse_lineage");
    expect(reusePlan.reusedWorkspaceId).toBe("ws_reuse");

    // 5. Same worktree with active terminal -> blocked from reuse -> suffix
    const blockedReusePlan = await planTargetBranchLanding({
      targetProjectRoot: repoDir,
      requestedBranch: "feat/reuse",
      sourceHeadSha: c2,
      lineageId: "lin_reuse_1",
      transferId: "xfr_9999aaaa",
      existingWorkspaces: [
        {
          workspaceId: "ws_reuse",
          workspaceDirectory: wtReuse,
          metadata: {
            [TEAM_COLLAB_LINEAGE_ID_META_KEY]: "lin_reuse_1",
            [TEAM_COLLAB_MIGRATED_TO_META_KEY]: {
              targetHostId: "host_b",
              targetHostLabel: "Host B",
              targetWorkspaceId: "ws_b",
              targetBranch: "feat/reuse",
              targetCommitSha: c1,
              lineageId: "lin_reuse_1",
              transferId: "xfr_prev",
              migratedAt: "2026-11-30T00:00:00.000Z",
            },
          },
          hasActiveAgents: false,
          hasActiveTerminals: true,
        },
      ],
    });
    expect(blockedReusePlan.resolution).toBe("suffix");
    expect(blockedReusePlan.resolvedBranch).toMatch(/^feat\/reuse-handoff-[0-9a-f]{4}$/);
  });

  it("exports fastPath when clean & target matches, and round-trips commits, binary/executable patches, untracked (no .gitignore/nested .git) across worktrees & new clones", async () => {
    const remoteBare = path.join(tempRoot, "remote.git");
    fs.mkdirSync(remoteBare, { recursive: true });
    git(remoteBare, ["init", "--bare", "-b", "main"]);

    const srcRepo = path.join(tempRoot, "src");
    git(tempRoot, ["clone", remoteBare, "src"]);
    fs.writeFileSync(path.join(srcRepo, ".gitignore"), ".env.local\nnode_modules/\n");
    fs.writeFileSync(path.join(srcRepo, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(path.join(srcRepo, "run.sh"), "#!/bin/sh\necho v1\n");
    fs.writeFileSync(path.join(srcRepo, "tracked.txt"), "base\n");
    git(srcRepo, ["add", "."]);
    git(srcRepo, ["commit", "-m", "base"]);
    const baseSha = git(srcRepo, ["rev-parse", "HEAD"]);
    git(srcRepo, ["push", "-u", "origin", "main"]);

    // Fast path check when clean & targetHeadSha matches
    const fastRes = await exportGitPackageToDir({
      workspaceDir: srcRepo,
      exportDir: path.join(tempRoot, "exp-fast"),
      transferId: "xfr_fast",
      exportId: "exp_fast",
      lineageId: "lin_1",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
      targetMode: "existing_project",
      targetHeadSha: baseSha,
      targetKnownBranchShas: [baseSha],
    });
    expect(fastRes.ok).toBe(true);
    if (fastRes.ok) {
      expect(fastRes.manifest.fastPath).toBe(true);
      expect(fastRes.manifest.totalChunks).toBe(0);
    }

    // Create feature branch with 2 unpushed commits + staged binary/mode change + unstaged edit + untracked + ignored + nested .git
    git(srcRepo, ["checkout", "-b", "feat/payload"]);
    fs.writeFileSync(path.join(srcRepo, "c1.txt"), "commit1\n");
    git(srcRepo, ["add", "c1.txt"]);
    git(srcRepo, ["commit", "-m", "commit 1"]);
    fs.writeFileSync(path.join(srcRepo, "c2.txt"), "commit2\n");
    git(srcRepo, ["add", "c2.txt"]);
    git(srcRepo, ["commit", "-m", "commit 2"]);

    // Staged binary & executable mode change
    fs.writeFileSync(path.join(srcRepo, "bin.dat"), Buffer.from([0, 255, 10, 20, 30]));
    fs.chmodSync(path.join(srcRepo, "run.sh"), 0o755);
    git(srcRepo, ["add", "bin.dat", "run.sh"]);

    // Unstaged edit
    fs.writeFileSync(path.join(srcRepo, "tracked.txt"), "unstaged-change\n");

    // Untracked valid file + ignored files + nested .git repo
    fs.mkdirSync(path.join(srcRepo, "src-new"), { recursive: true });
    fs.writeFileSync(path.join(srcRepo, "src-new", "fresh.ts"), "export const fresh = true;\n");
    fs.writeFileSync(path.join(srcRepo, ".env.local"), "SECRET=do-not-export\n");
    fs.mkdirSync(path.join(srcRepo, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(srcRepo, "node_modules", "pkg", "index.js"), "ignored\n");
    const nestedRepo = path.join(srcRepo, "vendor", "nested-repo");
    fs.mkdirSync(nestedRepo, { recursive: true });
    git(nestedRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(nestedRepo, "x.txt"), "nested\n");
    git(nestedRepo, ["add", "x.txt"]);
    git(nestedRepo, ["commit", "-m", "nested"]);

    const exportDir = path.join(tempRoot, "exp-full");
    const pkgRes = await exportGitPackageToDir({
      workspaceDir: srcRepo,
      exportDir,
      transferId: "xfr_full",
      exportId: "exp_full",
      lineageId: "lin_full",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
      targetMode: "new_project",
      targetKnownBranchShas: [baseSha],
    });
    expect(pkgRes.ok).toBe(true);
    if (!pkgRes.ok) return;

    expect(pkgRes.manifest.fastPath).toBe(false);
    expect(pkgRes.manifest.hasBundle).toBe(true);
    expect(pkgRes.manifest.hasStagedPatch).toBe(true);
    expect(pkgRes.manifest.hasUnstagedPatch).toBe(true);
    expect(pkgRes.manifest.hasUntrackedArchive).toBe(true);
    expect(pkgRes.manifest.untrackedCount).toBe(1);
    expect(fs.existsSync(pkgRes.archivePath!)).toBe(true);

    // Clone on target (detach default branch!), import bundle refs, create worktree, apply package
    const targetCloneDir = path.join(tempRoot, "target-new-project");
    const cloneRes = await cloneAndPrepareTargetRepo({
      archivePath: pkgRes.archivePath!,
      targetDir: targetCloneDir,
      remoteUrls: [remoteBare],
    });
    expect(cloneRes.ok).toBe(true);
    if (!cloneRes.ok) return;
    // HEAD must be detached so `main` is not checked out
    expect(() => git(targetCloneDir, ["symbolic-ref", "--quiet", "HEAD"])).toThrow();

    const extractDir = path.join(tempRoot, "extracted");
    const importRes = await importBundleRefsToRepo({
      repoRoot: targetCloneDir,
      archivePath: pkgRes.archivePath!,
      extractDir,
      resolvedBranch: "feat/payload",
      sourceHeadSha: pkgRes.manifest.fingerprint.headSha,
      transferId: "xfr_full",
    });
    expect(importRes.ok).toBe(true);
    if (!importRes.ok) return;

    const targetWt = path.join(tempRoot, "target-wt");
    git(targetCloneDir, ["worktree", "add", targetWt, "feat/payload"]);

    const applyRes = await applyGitPackageToWorktree({
      worktreePath: targetWt,
      extractDir,
      manifest: pkgRes.manifest,
      resolution: "create",
    });
    expect(applyRes.ok).toBe(true);

    expect(git(targetWt, ["rev-parse", "HEAD"])).toBe(pkgRes.manifest.fingerprint.headSha);
    expect(fs.readFileSync(path.join(targetWt, "c2.txt"), "utf8")).toBe("commit2\n");
    expect(fs.readFileSync(path.join(targetWt, "bin.dat"))).toEqual(
      Buffer.from([0, 255, 10, 20, 30]),
    );
    expect(fs.statSync(path.join(targetWt, "run.sh")).mode & 0o111).not.toBe(0);
    // Staged vs unstaged preserved accurately
    expect(git(targetWt, ["diff", "--cached", "--name-only"])).toContain("bin.dat");
    expect(git(targetWt, ["diff", "--name-only"])).toContain("tracked.txt");
    expect(fs.readFileSync(path.join(targetWt, "tracked.txt"), "utf8")).toBe("unstaged-change\n");
    expect(fs.readFileSync(path.join(targetWt, "src-new", "fresh.ts"), "utf8")).toBe(
      "export const fresh = true;\n",
    );
    // Ignored and nested .git excluded!
    expect(fs.existsSync(path.join(targetWt, ".env.local"))).toBe(false);
    expect(fs.existsSync(path.join(targetWt, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(targetWt, "vendor", "nested-repo"))).toBe(false);

    // Verify rollbackGitLanding cleans up new worktree & newly created branch ref
    await rollbackGitLanding({
      repoRoot: targetCloneDir,
      createdWorktreePath: targetWt,
      createdBranch: importRes.createdBranch,
    });
    expect(fs.existsSync(targetWt)).toBe(false);
    expect(git(targetCloneDir, ["branch", "--list", "feat/payload"])).toBe("");
  });

  it("supports remote-less local full-bundle clone and rejects escaping symlinks, dirty submodules, LFS pointers, and oversized archives", async () => {
    // 1. Remote-less local repo full bundle clone
    const localRepo = path.join(tempRoot, "local-only");
    fs.mkdirSync(localRepo, { recursive: true });
    git(localRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(localRepo, "hello.txt"), "local-only\n");
    git(localRepo, ["add", "hello.txt"]);
    git(localRepo, ["commit", "-m", "local init"]);
    const headSha = git(localRepo, ["rev-parse", "HEAD"]);

    const expLocal = await exportGitPackageToDir({
      workspaceDir: localRepo,
      exportDir: path.join(tempRoot, "exp-local"),
      transferId: "xfr_local",
      exportId: "exp_local",
      lineageId: "lin_local",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
      targetMode: "new_project",
    });
    expect(expLocal.ok).toBe(true);
    if (!expLocal.ok) return;

    const clonedLocalDir = path.join(tempRoot, "cloned-local");
    const cloneLocalRes = await cloneAndPrepareTargetRepo({
      archivePath: expLocal.archivePath!,
      targetDir: clonedLocalDir,
    });
    expect(cloneLocalRes.ok).toBe(true);
    expect(git(clonedLocalDir, ["rev-parse", "HEAD"])).toBe(headSha);

    // 2. Oversized archive -> archive_size_exceeded
    fs.writeFileSync(path.join(localRepo, "big.bin"), Buffer.alloc(1024 * 64, 65));
    const overRes = await exportGitPackageToDir({
      workspaceDir: localRepo,
      exportDir: path.join(tempRoot, "exp-over"),
      transferId: "xfr_over",
      exportId: "exp_over",
      lineageId: "lin_local",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
      maxArchiveBytes: 512,
    });
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) {
      expect(overRes.errorCode).toBe("archive_size_exceeded");
    }
    fs.rmSync(path.join(localRepo, "big.bin"));

    // 3. Escaping untracked symlink -> symlink_rejected
    const outsideFile = path.join(tempRoot, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "secret\n");
    fs.symlinkSync(outsideFile, path.join(localRepo, "escape-link"));
    const symRes = await exportGitPackageToDir({
      workspaceDir: localRepo,
      exportDir: path.join(tempRoot, "exp-sym"),
      transferId: "xfr_sym",
      exportId: "exp_sym",
      lineageId: "lin_local",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
    });
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) {
      expect(symRes.errorCode).toBe("symlink_rejected");
    }
    fs.rmSync(path.join(localRepo, "escape-link"));

    // 4. Unresolved Git LFS pointer -> lfs_unsupported
    fs.writeFileSync(
      path.join(localRepo, ".gitattributes"),
      "*.bin filter=lfs diff=lfs merge=lfs -text\n",
    );
    fs.writeFileSync(
      path.join(localRepo, "asset.bin"),
      "version https://git-lfs.github.com/spec/v1\noid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393\nsize 12345\n",
    );
    const lfsRes = await exportGitPackageToDir({
      workspaceDir: localRepo,
      exportDir: path.join(tempRoot, "exp-lfs"),
      transferId: "xfr_lfs",
      exportId: "exp_lfs",
      lineageId: "lin_local",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
    });
    expect(lfsRes.ok).toBe(false);
    if (!lfsRes.ok) {
      expect(lfsRes.errorCode).toBe("lfs_unsupported");
    }
    fs.rmSync(path.join(localRepo, ".gitattributes"));
    fs.rmSync(path.join(localRepo, "asset.bin"));

    // 5. Dirty submodule -> submodule_dirty_unsupported
    const subOrigin = path.join(tempRoot, "sub-origin");
    fs.mkdirSync(subOrigin, { recursive: true });
    git(subOrigin, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(subOrigin, "s.txt"), "sub\n");
    git(subOrigin, ["add", "s.txt"]);
    git(subOrigin, ["commit", "-m", "sub init"]);

    git(localRepo, ["-c", "protocol.file.allow=always", "submodule", "add", subOrigin, "deps/sub"]);
    git(localRepo, ["commit", "-m", "add submodule"]);
    fs.writeFileSync(path.join(localRepo, "deps", "sub", "s.txt"), "dirty submodule\n");
    const subDirtyRes = await exportGitPackageToDir({
      workspaceDir: localRepo,
      exportDir: path.join(tempRoot, "exp-sub"),
      transferId: "xfr_sub",
      exportId: "exp_sub",
      lineageId: "lin_local",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
    });
    expect(subDirtyRes.ok).toBe(false);
    if (!subDirtyRes.ok) {
      expect(subDirtyRes.errorCode).toBe("submodule_dirty_unsupported");
    }
  });

  it("preserves ssh username while stripping credentials from http/https remote URLs", () => {
    expect(sanitizeRemoteUrlForClone("ssh://git@git.example.com:2222/org/repo.git")).toBe(
      "ssh://git@git.example.com:2222/org/repo.git",
    );
    expect(sanitizeRemoteUrlForClone("ssh://git:secret@git.example.com:2222/org/repo.git")).toBe(
      "ssh://git@git.example.com:2222/org/repo.git",
    );
    expect(sanitizeRemoteUrlForClone("https://user:token123@github.com/org/repo.git")).toBe(
      "https://github.com/org/repo.git",
    );
    expect(sanitizeRemoteUrlForClone("http://alice:pass@gitea.local:3000/org/repo.git?x=1")).toBe(
      "http://gitea.local:3000/org/repo.git?x=1",
    );
  });

  it("rejects intermediate symlink directories and safely replaces pre-existing files/dirs/symlinks during untracked extraction", async () => {
    const srcRepo = path.join(tempRoot, "sym-src");
    fs.mkdirSync(srcRepo, { recursive: true });
    git(srcRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(srcRepo, "base.txt"), "base\n");
    git(srcRepo, ["add", "base.txt"]);
    git(srcRepo, ["commit", "-m", "base"]);
    const baseSha = git(srcRepo, ["rev-parse", "HEAD"]);

    // Source has untracked file under linked-dir/pwned.txt
    fs.mkdirSync(path.join(srcRepo, "linked-dir"), { recursive: true });
    fs.writeFileSync(path.join(srcRepo, "linked-dir", "pwned.txt"), "pwned\n");

    const expSymlinkCheck = await exportGitPackageToDir({
      workspaceDir: srcRepo,
      exportDir: path.join(tempRoot, "exp-sym-dir"),
      transferId: "xfr_sym_dir",
      exportId: "exp_sym_dir",
      lineageId: "lin_sym",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
    });
    expect(expSymlinkCheck.ok).toBe(true);
    if (!expSymlinkCheck.ok) return;

    const extractDir1 = path.join(tempRoot, "extract-sym-1");
    const targetClone1 = path.join(tempRoot, "target-sym-1");
    fs.mkdirSync(targetClone1, { recursive: true });
    git(targetClone1, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(targetClone1, "base.txt"), "base\n");
    git(targetClone1, ["add", "base.txt"]);
    git(targetClone1, ["commit", "-m", "base"]);
    git(targetClone1, ["checkout", "--detach", "HEAD"]);
    await importBundleRefsToRepo({
      repoRoot: targetClone1,
      archivePath: expSymlinkCheck.archivePath!,
      extractDir: extractDir1,
      resolvedBranch: "feat/sym",
      sourceHeadSha: baseSha,
      transferId: "xfr_sym_dir",
    });
    const wt1 = path.join(tempRoot, "wt-sym-1");
    git(targetClone1, ["worktree", "add", wt1, "feat/sym"]);

    // Pre-plant a symlink directory pointing outside worktree
    const outsideDir = path.join(tempRoot, "outside-dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(wt1, "linked-dir"));

    const applySymRes = await applyGitPackageToWorktree({
      worktreePath: wt1,
      extractDir: extractDir1,
      manifest: expSymlinkCheck.manifest,
      resolution: "create",
    });
    expect(applySymRes.ok).toBe(false);
    if (!applySymRes.ok) {
      expect(applySymRes.errorCode).toBe("symlink_rejected");
    }
    expect(fs.existsSync(path.join(outsideDir, "pwned.txt"))).toBe(false);

    // Also verify replacing pre-existing directory & symlink at targetPath itself
    fs.rmSync(path.join(srcRepo, "linked-dir"), { recursive: true, force: true });
    fs.writeFileSync(path.join(srcRepo, "replace-dir"), "now-a-file\n");
    fs.writeFileSync(path.join(srcRepo, "replace-link"), "safe-content\n");

    const expReplace = await exportGitPackageToDir({
      workspaceDir: srcRepo,
      exportDir: path.join(tempRoot, "exp-replace"),
      transferId: "xfr_rep",
      exportId: "exp_rep",
      lineageId: "lin_rep",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
    });
    expect(expReplace.ok).toBe(true);
    if (!expReplace.ok) return;

    const extractDir2 = path.join(tempRoot, "extract-rep-2");
    await importBundleRefsToRepo({
      repoRoot: targetClone1,
      archivePath: expReplace.archivePath!,
      extractDir: extractDir2,
      resolvedBranch: "feat/rep",
      sourceHeadSha: baseSha,
      transferId: "xfr_rep",
    });
    const wt2 = path.join(tempRoot, "wt-rep-2");
    git(targetClone1, ["worktree", "add", wt2, "feat/rep"]);

    // Pre-existing non-empty directory and symlink to outside file at targetPath
    fs.mkdirSync(path.join(wt2, "replace-dir", "nested"), { recursive: true });
    fs.writeFileSync(path.join(wt2, "replace-dir", "nested", "old.txt"), "old\n");
    const outsideTargetFile = path.join(tempRoot, "outside-target.txt");
    fs.writeFileSync(outsideTargetFile, "untouched\n");
    fs.symlinkSync(outsideTargetFile, path.join(wt2, "replace-link"));

    const applyRepRes = await applyGitPackageToWorktree({
      worktreePath: wt2,
      extractDir: extractDir2,
      manifest: expReplace.manifest,
      resolution: "create",
    });
    expect(applyRepRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(wt2, "replace-dir"), "utf8")).toBe("now-a-file\n");
    expect(fs.lstatSync(path.join(wt2, "replace-link")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(wt2, "replace-link"), "utf8")).toBe("safe-content\n");
    expect(fs.readFileSync(outsideTargetFile, "utf8")).toBe("untouched\n");
  });

  it("collects target repo refs up to 100 unique SHAs, creates incremental bundle with negation, and restores fast_forward branch on rollback", async () => {
    const bare = path.join(tempRoot, "inc-origin.git");
    fs.mkdirSync(bare, { recursive: true });
    git(bare, ["init", "--bare", "-b", "main"]);

    const src = path.join(tempRoot, "inc-src");
    git(tempRoot, ["clone", bare, "inc-src"]);
    fs.writeFileSync(path.join(src, "f.txt"), "v1\n");
    git(src, ["add", "f.txt"]);
    git(src, ["commit", "-m", "c1"]);
    const c1 = git(src, ["rev-parse", "HEAD"]);
    git(src, ["push", "-u", "origin", "main"]);

    // Clone target at c1
    const target = path.join(tempRoot, "inc-target");
    git(tempRoot, ["clone", bare, "inc-target"]);
    git(target, ["checkout", "--detach", c1]);

    // Advance src with c2 on feat/inc
    git(src, ["checkout", "-b", "feat/inc"]);
    fs.writeFileSync(path.join(src, "f.txt"), "v2\n");
    git(src, ["add", "f.txt"]);
    git(src, ["commit", "-m", "c2"]);
    const c2 = git(src, ["rev-parse", "HEAD"]);

    const refsInfo = await collectTargetRepoRefs(target, ["feat/inc", "main"]);
    expect(refsInfo.targetKnownBranchShas).toContain(c1);
    expect(refsInfo.targetHeadSha).toBe(c1);

    // Export incremental bundle using targetKnownBranchShas = [c1]
    const expInc = await exportGitPackageToDir({
      workspaceDir: src,
      exportDir: path.join(tempRoot, "exp-inc"),
      transferId: "xfr_inc",
      exportId: "exp_inc",
      lineageId: "lin_inc",
      sourceHostId: "host_a",
      sourceWorkspaceId: "ws_a",
      targetMode: "existing_project",
      targetKnownBranchShas: refsInfo.targetKnownBranchShas,
      targetHeadSha: refsInfo.targetHeadSha,
    });
    expect(expInc.ok).toBe(true);
    if (!expInc.ok) return;
    expect(expInc.manifest.hasBundle).toBe(true);

    // Verify incremental bundle requires c1 prerequisite (cannot unbundle into empty repo!)
    const extractInc = path.join(tempRoot, "extract-inc");
    const emptyTarget = path.join(tempRoot, "empty-target");
    fs.mkdirSync(emptyTarget, { recursive: true });
    git(emptyTarget, ["init", "-b", "main"]);
    await expect(
      importBundleRefsToRepo({
        repoRoot: emptyTarget,
        archivePath: expInc.archivePath!,
        extractDir: extractInc,
        resolvedBranch: "feat/inc",
        sourceHeadSha: c2,
        transferId: "xfr_inc",
      }),
    ).rejects.toThrow();

    // Import into target (which has c1) fast-forwarding existing branch 'main' from c1 -> c2, then roll back
    const extractTarget = path.join(tempRoot, "extract-target");
    const impOk = await importBundleRefsToRepo({
      repoRoot: target,
      archivePath: expInc.archivePath!,
      extractDir: extractTarget,
      resolvedBranch: "main",
      sourceHeadSha: c2,
      transferId: "xfr_inc_ff",
    });
    expect(impOk.ok).toBe(true);
    if (!impOk.ok) return;
    expect(impOk.createdBranch).toBeNull();
    expect(impOk.previousBranchSha).toBe(c1);
    expect(git(target, ["rev-parse", "refs/heads/main"])).toBe(c2);

    await rollbackGitLanding({
      repoRoot: target,
      createdBranch: impOk.createdBranch,
      rollbackBranchName: "main",
      previousBranchSha: impOk.previousBranchSha,
    });
    expect(git(target, ["rev-parse", "refs/heads/main"])).toBe(c1);
  });

  it("rejects leading-dash remote URLs and branch names to prevent git option injection", async () => {
    const repoDir = path.join(tempRoot, "option-guard-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "a.txt"), "v1\n");
    git(repoDir, ["add", "a.txt"]);
    git(repoDir, ["commit", "-m", "c1"]);
    const c1 = git(repoDir, ["rev-parse", "HEAD"]);

    // 1. planTargetBranchLanding falls back to "handoff" for leading-dash branch names
    const plan = await planTargetBranchLanding({
      targetProjectRoot: repoDir,
      requestedBranch: "--upload-pack=echo",
      sourceHeadSha: c1,
      lineageId: "lin_guard",
      transferId: "xfr_guard",
      existingWorkspaces: [],
    });
    expect(plan.requestedBranch).toBe("handoff");
    expect(plan.resolvedBranch).toBe("handoff");

    // 2. cloneAndPrepareTargetRepo drops leading-dash remoteUrls instead of invoking git with them
    const markerFile = path.join(tempRoot, "should-not-exist");
    const cloneRes = await cloneAndPrepareTargetRepo({
      targetDir: path.join(tempRoot, "cloned-guard"),
      remoteUrls: [`--upload-pack=touch ${markerFile}`],
    });
    expect(cloneRes.ok).toBe(false);
    expect(fs.existsSync(markerFile)).toBe(false);

    // 3. importBundleRefsToRepo refuses invalid leading-dash resolvedBranch
    const impRes = await importBundleRefsToRepo({
      repoRoot: repoDir,
      archivePath: null,
      extractDir: path.join(tempRoot, "extract-guard"),
      resolvedBranch: "-D",
      sourceHeadSha: c1,
      transferId: "xfr_guard",
    });
    expect(impRes.ok).toBe(false);
    if (!impRes.ok) {
      expect(impRes.message).toMatch(/invalid target branch name/i);
    }
  });

  it("collectBranchChangedFiles collects committed feature-branch files while excluding .paseo/HANDOFF.md", async () => {
    const repoDir = path.join(tempRoot, "branch-files-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "root\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);

    // On main itself -> returns []
    expect(await collectBranchChangedFiles(repoDir)).toEqual([]);

    // On feature branch with committed changes + .paseo/HANDOFF.md -> returns committed files only
    git(repoDir, ["checkout", "-b", "feat/handoff-context"]);
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".paseo"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src/index.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".paseo/HANDOFF.md"), "# handoff\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "feat change"]);

    const changed = await collectBranchChangedFiles(repoDir);
    expect(changed).toEqual(["src/index.ts"]);

    // Feature branch whose only diff vs main is .paseo/HANDOFF.md -> returns [] (does not leak main's README.md)
    git(repoDir, ["checkout", "-b", "feat/empty-diff", "main"]);
    fs.mkdirSync(path.join(repoDir, ".paseo"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".paseo/HANDOFF.md"), "# only mirror\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "only handoff mirror"]);
    expect(await collectBranchChangedFiles(repoDir)).toEqual([]);

    // Feature branch with non-ASCII path -> unescaped UTF-8 filename
    git(repoDir, ["checkout", "-b", "feat/unicode-path", "main"]);
    fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "docs/说明.md"), "# doc\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "add unicode doc"]);
    expect(await collectBranchChangedFiles(repoDir)).toEqual(["docs/说明.md"]);
  });

  it("streams small untracked files and hashes metadata deterministically for files exceeding maxUntrackedFullReadBytes", async () => {
    const repoDir = path.join(tempRoot, "digest-large-untracked");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "Test"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n", "utf8");
    git(repoDir, ["add", "base.txt"]);
    git(repoDir, ["commit", "-m", "base"]);

    const bigPath = path.join(repoDir, "big.bin");
    fs.writeFileSync(bigPath, "0123456789abcdef0123456789abcdef", "utf8");

    // Above cap: metadata hash is stable across repeated calls
    const meta1 = await inspectWorkingTreeDigest(repoDir, { maxUntrackedFullReadBytes: 8 });
    const meta2 = await inspectWorkingTreeDigest(repoDir, { maxUntrackedFullReadBytes: 8 });
    expect(meta1.ok && meta2.ok).toBe(true);
    if (!meta1.ok || !meta2.ok) return;
    expect(meta1.workingTreeDigest).toBe(meta2.workingTreeDigest);

    // Same size & different content under full-read mode MUST change digest
    const full1 = await inspectWorkingTreeDigest(repoDir, { maxUntrackedFullReadBytes: 1024 });
    fs.writeFileSync(bigPath, "fedcba9876543210fedcba9876543210", "utf8");
    const full2 = await inspectWorkingTreeDigest(repoDir, { maxUntrackedFullReadBytes: 1024 });
    expect(full1.ok && full2.ok).toBe(true);
    if (!full1.ok || !full2.ok) return;
    expect(full1.workingTreeDigest).not.toBe(full2.workingTreeDigest);
    expect(meta1.workingTreeDigest).not.toBe(full1.workingTreeDigest);

    // Metadata mode detects size change deterministically
    fs.writeFileSync(bigPath, "0123456789abcdef0123456789abcdefEXTRA", "utf8");
    const meta3 = await inspectWorkingTreeDigest(repoDir, { maxUntrackedFullReadBytes: 8 });
    expect(meta3.ok).toBe(true);
    if (!meta3.ok) return;
    expect(meta3.workingTreeDigest).not.toBe(meta1.workingTreeDigest);
  });
});
