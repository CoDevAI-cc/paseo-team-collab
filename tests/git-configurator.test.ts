import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { AttributionGuard } from "../server/attribution-guard.js";
import { buildSshCommand, GitConfigurator } from "../server/git-configurator.js";
import { computeGtCredentialFileHash } from "../server/host-discovery.js";
import { SecretStore } from "../server/secret-store.js";
import { DEFAULT_TEAM_COLLAB_SETTINGS, TEAM_COLLAB_OWNER_META_KEY } from "../shared/contracts.js";

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function collectAllFilesContent(dir: string): string {
  const chunks: string[] = [];
  function walk(current: string) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        chunks.push(fs.readFileSync(full, "utf8"));
      }
    }
  }
  walk(dir);
  return chunks.join("\n");
}

describe("GitConfigurator (real git init + git worktree)", () => {
  let tempRoot: string;
  let dataDir: string;
  let mainRepoDir: string;
  let worktreeDir: string;
  let store: SecretStore;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-git-"));
    dataDir = path.join(tempRoot, "plugin-data");
    mainRepoDir = path.join(tempRoot, "main-repo");
    worktreeDir = path.join(tempRoot, "wt-feature");
    store = new SecretStore({ dataDir });

    fs.mkdirSync(mainRepoDir, { recursive: true });
    git(mainRepoDir, ["init", "-b", "main"]);
    git(mainRepoDir, ["config", "user.name", "Repo Default"]);
    git(mainRepoDir, ["config", "user.email", "default@repo.local"]);
    git(mainRepoDir, ["remote", "add", "origin", "git@git.corp.example.com:team/demo.git"]);
    fs.writeFileSync(path.join(mainRepoDir, "README.md"), "# Demo\n", "utf8");
    git(mainRepoDir, ["add", "README.md"]);
    git(mainRepoDir, ["commit", "-m", "initial commit"]);
    git(mainRepoDir, ["worktree", "add", "-b", "feat/alice", worktreeDir]);
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("accurately distinguishes non-git directories, empty repos, main checkouts, and linked worktrees", async () => {
    const configurator = new GitConfigurator({ secretStore: store });

    const nonGitDir = path.join(tempRoot, "plain-dir");
    fs.mkdirSync(nonGitDir);
    expect(await configurator.inspectGitDirectory(nonGitDir)).toMatchObject({
      isGitRepo: false,
      isWorktree: false,
      hasCommits: false,
    });

    const emptyRepo = path.join(tempRoot, "empty-repo");
    fs.mkdirSync(emptyRepo);
    git(emptyRepo, ["init", "-b", "main"]);
    expect(await configurator.inspectGitDirectory(emptyRepo)).toMatchObject({
      isGitRepo: true,
      isWorktree: false,
      hasCommits: false,
    });

    expect(await configurator.inspectGitDirectory(mainRepoDir)).toMatchObject({
      isGitRepo: true,
      isWorktree: false,
      hasCommits: true,
      currentBranch: "main",
    });

    expect(await configurator.inspectGitDirectory(worktreeDir)).toMatchObject({
      isGitRepo: true,
      isWorktree: true,
      hasCommits: true,
      currentBranch: "feat/alice",
    });
  });

  it("refuses shell injection in sshKeyPath and safely quotes valid paths", () => {
    expect(() => buildSshCommand("/tmp/key; rm -rf /")).toThrow();
    expect(() => buildSshCommand("/tmp/$(whoami)/id_ed25519")).toThrow();
    expect(() => buildSshCommand("/tmp/`id`/key")).toThrow();
    expect(() => buildSshCommand("/tmp/key\nProxyCommand=evil")).toThrow();

    expect(buildSshCommand("/Users/o'connor/.ssh/id_ed25519")).toBe(
      "ssh -i '/Users/o'\\''connor/.ssh/id_ed25519' -o IdentitiesOnly=yes",
    );
  });

  it("configures HTTPS credential.helper + pushInsteadOf in worktree without polluting main checkout or leaking raw tokens into .git", async () => {
    const aliceProfile = {
      id: "alice",
      name: "Alice Zhang",
      email: "alice@corp.example.com",
      giteaUsername: "alice",
      githubUsername: "alice-gh",
      enabled: true,
    };
    store.upsertMember(aliceProfile, {
      giteaToken: "gta_secret_alice_9999",
      giteaUrl: "https://git.corp.example.com",
      githubToken: "ghp_secret_alice_8888",
    });

    const configurator = new GitConfigurator({ secretStore: store });

    // Refuses to touch main checkout unless explicitly allowed
    const mainAttempt = await configurator.applyOwnerToWorktree(
      mainRepoDir,
      aliceProfile,
      store.getMemberSecrets("alice"),
    );
    expect(mainAttempt.applied).toBe(false);

    // Applies to linked worktree
    const wtResult = await configurator.applyOwnerToWorktree(
      worktreeDir,
      aliceProfile,
      store.getMemberSecrets("alice"),
    );
    expect(wtResult.applied).toBe(true);
    expect(wtResult.credentialScriptPath).toBe(path.join(dataDir, "bin", "cred-alice.sh"));
    expect(fs.statSync(wtResult.credentialScriptPath!).mode & 0o777).toBe(0o700);

    // Worktree sees Alice's identity while main checkout keeps Repo Default
    expect(git(worktreeDir, ["config", "extensions.worktreeConfig"])).toBe("true");
    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.name"])).toBe("Alice Zhang");
    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toBe(
      "alice@corp.example.com",
    );
    expect(git(mainRepoDir, ["config", "user.name"])).toBe("Repo Default");
    expect(git(mainRepoDir, ["config", "user.email"])).toBe("default@repo.local");

    // Zero plaintext token inside .git directory (main & worktrees metadata)
    const allGitConfigContent = collectAllFilesContent(path.join(mainRepoDir, ".git"));
    expect(allGitConfigContent).not.toContain("gta_secret_alice_9999");
    expect(allGitConfigContent).not.toContain("ghp_secret_alice_8888");

    // Real git credential fill invokes cred-alice.sh and outputs host-matched credentials
    const giteaCredOut = git(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=git.corp.example.com\n\n",
    );
    expect(giteaCredOut).toContain("username=token");
    expect(giteaCredOut).toContain("password=gta_secret_alice_9999");

    // GitHub must NOT be served by cred-alice.sh or configured in worktree credential.helper / pushInsteadOf
    const githubHelperOut = execFileSync(wtResult.credentialScriptPath!, ["get"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
    });
    expect(githubHelperOut).toBe("");
    const githubSubdomainHelperOut = execFileSync(wtResult.credentialScriptPath!, ["get"], {
      input: "protocol=https\nhost=gist.github.com\n\n",
      encoding: "utf8",
    });
    expect(githubSubdomainHelperOut).toBe("");
    expect(() =>
      git(worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "credential.https://github.com.helper",
      ]),
    ).toThrow();
    expect(
      git(worktreeDir, ["config", "--worktree", "--get-regexp", "^url\\..*\\.pushinsteadof$"]),
    ).not.toContain("github.com");

    // Rotating token in SecretStore takes effect immediately without rewriting .git
    store.upsertMember(aliceProfile, { giteaToken: "gta_rotated_alice_7777" });
    const rotatedCredOut = git(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=git.corp.example.com\n\n",
    );
    expect(rotatedCredOut).toContain("password=gta_rotated_alice_7777");

    // SSH origin remote is rewritten to HTTPS push URL inside worktree, untouched in main checkout
    expect(git(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://git.corp.example.com/team/demo.git",
    );
    expect(git(mainRepoDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "git@git.corp.example.com:team/demo.git",
    );
  });

  it("overwrites worktree config cleanly on member handoff from HTTPS token user to SSH key user", async () => {
    const alice = {
      id: "alice",
      name: "Alice Zhang",
      email: "alice@corp.example.com",
      enabled: true,
    };
    const bobKeyPath = path.join(tempRoot, "id_ed25519_bob");
    fs.writeFileSync(bobKeyPath, "dummy-key", { mode: 0o600 });
    const bob = {
      id: "bob",
      name: "Bob Wang",
      email: "bob@corp.example.com",
      enabled: true,
    };

    store.upsertMember(alice, {
      giteaToken: "gta_alice_token_1234",
      giteaUrl: "https://git.corp.example.com",
    });
    store.upsertMember(bob, {
      sshKeyPath: bobKeyPath,
    });

    const configurator = new GitConfigurator({ secretStore: store });
    await configurator.applyOwnerToWorktree(worktreeDir, alice, store.getMemberSecrets("alice"));
    expect(git(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://git.corp.example.com/team/demo.git",
    );

    // Handoff worktree to Bob (SSH key, no HTTPS token)
    await configurator.applyOwnerToWorktree(worktreeDir, bob, store.getMemberSecrets("bob"));

    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.name"])).toBe("Bob Wang");
    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toBe(
      "bob@corp.example.com",
    );
    expect(git(worktreeDir, ["config", "--worktree", "--get", "core.sshCommand"])).toBe(
      `ssh -i '${bobKeyPath}' -o IdentitiesOnly=yes`,
    );
    expect(() =>
      git(worktreeDir, ["config", "--worktree", "--get", "credential.helper"]),
    ).toThrow();
    // Push remote URL reverts back to SSH origin
    expect(git(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "git@git.corp.example.com:team/demo.git",
    );
  });

  it("generates isolated tea config (0600) and tea shim (0700) using fallback Gitea URL from host tea config", () => {
    const fakeHostTeaConfig = path.join(tempRoot, "host-tea-config.yml");
    fs.writeFileSync(
      fakeHostTeaConfig,
      [
        "logins:",
        "- name: secondary",
        "  url: https://secondary.gitea.local",
        "  default: false",
        "- name: primary",
        "  url: https://primary.gitea.local",
        "  default: true",
      ].join("\n"),
      "utf8",
    );

    const fakeRealTea = path.join(tempRoot, "fake-real-tea.sh");
    fs.writeFileSync(fakeRealTea, '#!/bin/sh\necho "XDG=$XDG_CONFIG_HOME ARGS=$*"\n', {
      mode: 0o755,
    });

    const eve = {
      id: "eve",
      name: "Eve Sun",
      email: "eve@gitea.local",
      giteaUsername: "eve",
      enabled: true,
    };
    store.upsertMember(eve, {
      giteaToken: "gta_eve_token_5555",
      // giteaUrl intentionally omitted to verify host tea config fallback
    });

    const configurator = new GitConfigurator({
      secretStore: store,
      hostTeaConfigPaths: [fakeHostTeaConfig],
      realTeaBin: fakeRealTea,
    });

    const shims = configurator.ensureMemberShims(eve, store.getMemberSecrets("eve"));
    expect(shims.teaConfigPath).toBe(path.join(dataDir, "xdg", "eve", "tea", "config.yml"));
    expect(shims.teaShimDir).toBe(path.join(dataDir, "shims", "eve"));

    expect(fs.statSync(shims.teaConfigPath!).mode & 0o777).toBe(0o600);
    const teaShimBin = path.join(shims.teaShimDir!, "tea");
    expect(fs.statSync(teaShimBin).mode & 0o777).toBe(0o700);

    const yamlContent = fs.readFileSync(shims.teaConfigPath!, "utf8");
    expect(yamlContent).toContain("https://primary.gitea.local");
    expect(yamlContent).toContain("gta_eve_token_5555");

    const shimExecOutput = execFileSync(teaShimBin, ["pr", "list"], { encoding: "utf8" }).trim();
    expect(shimExecOutput).toBe(`XDG=${path.join(dataDir, "xdg", "eve")} ARGS=pr list`);
  });

  it("blocks path traversal in ensureMemberShims and removeMemberShims", () => {
    const sentinelFile = path.join(tempRoot, "outside-sentinel");
    fs.mkdirSync(sentinelFile, { recursive: true });
    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    expect(() =>
      configurator.ensureMemberShims(
        {
          id: "../outside-sentinel",
          name: "Evil",
          email: "evil@example.com",
          enabled: true,
        },
        { giteaToken: "gta_evil_12345678", updatedAt: new Date().toISOString() },
      ),
    ).toThrow();

    expect(() => configurator.removeMemberShims("../outside-sentinel")).toThrow();
    expect(fs.existsSync(sentinelFile)).toBe(true);
  });

  it("refuses to leak giteaToken to unconfigured hosts when giteaUrl is unknown and enforces exact host:port matching", async () => {
    const configurator = new GitConfigurator({
      secretStore: store,
      hostTeaConfigPaths: [], // No host tea config either
    });

    const mallory = {
      id: "mallory",
      name: "Mallory",
      email: "mallory@corp.example.com",
      enabled: true,
    };
    store.upsertMember(mallory, {
      giteaToken: "gta_mallory_secret_9999",
      // No giteaUrl!
    });

    await configurator.applyOwnerToWorktree(
      worktreeDir,
      mallory,
      store.getMemberSecrets("mallory"),
    );

    // Must NOT rewrite SSH origin when giteaUrl is unknown
    expect(git(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "git@git.corp.example.com:team/demo.git",
    );

    // Direct execution of cred-mallory.sh against arbitrary host must NOT output password
    const credScript = path.join(dataDir, "bin", "cred-mallory.sh");
    const unknownHostOut = execFileSync(credScript, ["get"], {
      input: "protocol=https\nhost=attacker.invalid\n\n",
      encoding: "utf8",
    });
    expect(unknownHostOut).not.toContain("gta_mallory_secret_9999");

    // When configured with explicit custom port https://git.corp.example.com:3443, default port 443 must not match
    store.upsertMember(mallory, {
      giteaToken: "gta_mallory_secret_9999",
      giteaUrl: "https://git.corp.example.com:3443",
    });
    configurator.ensureMemberShims(mallory, store.getMemberSecrets("mallory"));

    const wrongPortOut = execFileSync(credScript, ["get"], {
      input: "protocol=https\nhost=git.corp.example.com\n\n",
      encoding: "utf8",
    });
    expect(wrongPortOut).not.toContain("gta_mallory_secret_9999");

    const exactPortOut = execFileSync(credScript, ["get"], {
      input: "protocol=https\nhost=git.corp.example.com:3443\n\n",
      encoding: "utf8",
    });
    expect(exactPortOut).toContain("password=gta_mallory_secret_9999");
  });

  it("preserves custom SSH user and Gitea subpath in pushInsteadOf, cleans main checkout worktree config, and reports git failures", async () => {
    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    // Custom SSH user gitea@ and subpath /gitea/
    git(mainRepoDir, ["remote", "set-url", "origin", "gitea@git.corp.example.com:team/demo.git"]);
    const alice = {
      id: "alice",
      name: "Alice Subpath",
      email: "alice@corp.example.com",
      enabled: true,
    };
    store.upsertMember(alice, {
      giteaToken: "gta_subpath_token_1234",
      giteaUrl: "https://git.corp.example.com/gitea/",
    });

    const wtApply = await configurator.applyOwnerToWorktree(
      worktreeDir,
      alice,
      store.getMemberSecrets("alice"),
    );
    expect(wtApply.applied).toBe(true);
    expect(git(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://git.corp.example.com/gitea/team/demo.git",
    );

    // Apply to main checkout with allowMainCheckout: true, then clearOwnerFromWorktree cleans it
    const mainApply = await configurator.applyOwnerToWorktree(
      mainRepoDir,
      alice,
      store.getMemberSecrets("alice"),
      { allowMainCheckout: true },
    );
    expect(mainApply.applied).toBe(true);
    expect(git(mainRepoDir, ["config", "--worktree", "--get", "user.name"])).toBe("Alice Subpath");

    const clearedMain = await configurator.clearOwnerFromWorktree(mainRepoDir);
    expect(clearedMain).toBe(true);
    expect(() => git(mainRepoDir, ["config", "--worktree", "--get", "user.name"])).toThrow();
    expect(git(mainRepoDir, ["config", "user.name"])).toBe("Repo Default");

    // Simulate git config write failure (lock file on worktree config) -> applied: false
    const wtGitDir = git(worktreeDir, ["rev-parse", "--git-dir"]);
    const lockPath = path.resolve(worktreeDir, wtGitDir, "config.worktree.lock");
    fs.writeFileSync(lockPath, "locked", "utf8");
    try {
      const failedApply = await configurator.applyOwnerToWorktree(
        worktreeDir,
        alice,
        store.getMemberSecrets("alice"),
      );
      expect(failedApply.applied).toBe(false);
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  });

  it("outputs oauth2/username for gitlab and gitUsername for generic providers (e.g. Gitee), skips tea shims for non-gitea providers, and injects GITLAB_TOKEN / GITLAB_HOST / GITHUB_TOKEN on session open", async () => {
    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    // 1. GitLab member without username -> cred-helper outputs username=oauth2, no tea shim created
    const gitlabNoUser = store.upsertMember(
      {
        id: "gl-anon",
        name: "GitLab Anon",
        email: "anon@gitlab.example.com",
        gitProvider: "gitlab",
        enabled: true,
      },
      {
        gitProvider: "gitlab",
        httpServerUrl: "https://gitlab.corp.example.com",
        httpToken: "glpat_secret_token_1111",
      },
    );
    const glAnonShims = configurator.ensureMemberShims(
      gitlabNoUser,
      store.getMemberSecrets("gl-anon"),
    );
    expect(glAnonShims.credentialScriptPath).toBeTruthy();
    expect(glAnonShims.teaShimDir).toBeNull();
    expect(glAnonShims.teaConfigPath).toBeNull();

    const glAnonCredOut = execFileSync(glAnonShims.credentialScriptPath!, ["get"], {
      input: "protocol=https\nhost=gitlab.corp.example.com\n\n",
      encoding: "utf8",
    });
    expect(glAnonCredOut).toContain("username=oauth2");
    expect(glAnonCredOut).toContain("password=glpat_secret_token_1111");

    // 2. GitLab member WITH gitUsername -> cred-helper outputs username=<gitUsername>
    const gitlabWithUser = store.upsertMember(
      {
        id: "gl-user",
        name: "GitLab User",
        email: "user@gitlab.example.com",
        gitProvider: "gitlab",
        gitUsername: "alice_gitlab",
        enabled: true,
      },
      {
        gitProvider: "gitlab",
        httpServerUrl: "https://gitlab.corp.example.com",
        httpToken: "glpat_secret_token_2222",
      },
    );
    const glUserShims = configurator.ensureMemberShims(
      gitlabWithUser,
      store.getMemberSecrets("gl-user"),
    );
    const glUserCredOut = execFileSync(glUserShims.credentialScriptPath!, ["get"], {
      input: "protocol=https\nhost=gitlab.corp.example.com\n\n",
      encoding: "utf8",
    });
    expect(glUserCredOut).toContain("username=alice_gitlab");
    expect(glUserCredOut).toContain("password=glpat_secret_token_2222");

    // 3. Generic Git (Gitee) member WITH gitUsername -> cred-helper outputs username=<gitUsername>, no tea shim
    const giteeMember = store.upsertMember(
      {
        id: "gitee-dev",
        name: "Gitee Developer",
        email: "dev@gitee.example.com",
        gitProvider: "generic",
        gitUsername: "jerry_gitee",
        enabled: true,
      },
      {
        gitProvider: "generic",
        httpServerUrl: "https://gitee.com",
        httpToken: "gitee_pat_secret_3333",
      },
    );
    const giteeShims = configurator.ensureMemberShims(
      giteeMember,
      store.getMemberSecrets("gitee-dev"),
    );
    expect(giteeShims.teaShimDir).toBeNull();
    const giteeCredOut = execFileSync(giteeShims.credentialScriptPath!, ["get"], {
      input: "protocol=https\nhost=gitee.com\n\n",
      encoding: "utf8",
    });
    expect(giteeCredOut).toContain("username=jerry_gitee");
    expect(giteeCredOut).toContain("password=gitee_pat_secret_3333");

    // 4. Verify AttributionGuard.handleAgentOpenBefore injects GITLAB_TOKEN / GITLAB_HOST for GitLab
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator: configurator,
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
      }),
      getSettingsMembers: () => [],
    });

    const openReq: PluginSessionOpenRequest = {
      agentId: "ag_gitlab",
      workspaceId: "wks_gitlab",
      provider: "claude",
      cwd: worktreeDir,
      reason: "create",
      purpose: "interactive",
      title: "GitLab Session",
      background: false,
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "gl-user",
          name: "GitLab User",
          email: "user@gitlab.example.com",
          kind: "member",
          assignedAt: "2026-11-24T00:00:00.000Z",
        },
      } as unknown as Record<string, string>,
      tools: [],
      env: { PATH: "/usr/bin:/bin" },
      mcpServers: {},
    };
    const dummyCtx: PluginHookContext = {
      signal: new AbortController().signal,
      paseo: {} as unknown as PluginHookContext["paseo"],
    };

    const openedGitlab = await guard.handleAgentOpenBefore({ request: openReq }, dummyCtx);
    expect(openedGitlab?.env).toMatchObject({
      TEAM_COLLAB_OWNER_ID: "gl-user",
      GITLAB_TOKEN: "glpat_secret_token_2222",
      GITLAB_HOST: "https://gitlab.corp.example.com",
    });
    expect(openedGitlab?.env.GITEA_TOKEN).toBeUndefined();
    expect(openedGitlab?.env.PATH).toBe("/usr/bin:/bin");

    // 5. [HIGH-1] GitLab member with httpServerUrl: null falls back to https://gitlab.com for cred-helper and pushInsteadOf
    git(mainRepoDir, ["remote", "set-url", "origin", "git@gitlab.com:team/cloud-repo.git"]);
    const gitlabNullUrl = store.upsertMember(
      {
        id: "gl-cloud",
        name: "GitLab Cloud User",
        email: "cloud@gitlab.com",
        gitProvider: "gitlab",
        gitUsername: "cloud_gl_user",
        enabled: true,
      },
      {
        gitProvider: "gitlab",
        httpServerUrl: null,
        httpToken: "glpat_cloud_null_url_9999",
      },
    );
    expect(gitlabNullUrl.credentials.httpServerUrl).toBe("https://gitlab.com");
    expect(configurator.resolveEffectiveGiteaUrl(null, "gitlab")).toBe("https://gitlab.com");

    const glCloudApply = await configurator.applyOwnerToWorktree(
      worktreeDir,
      gitlabNullUrl,
      store.getMemberSecrets("gl-cloud"),
    );
    expect(glCloudApply.applied).toBe(true);
    expect(git(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://gitlab.com/team/cloud-repo.git",
    );
    const glCloudCredOut = git(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=gitlab.com\n\n",
    );
    expect(glCloudCredOut).toContain("username=cloud_gl_user");
    expect(glCloudCredOut).toContain("password=glpat_cloud_null_url_9999");
  });

  it("scopes worktree credential helpers strictly to configured hosts without breaking unconfigured host helpers, and supports per-member multi-platform credentials + per-host SSH keys", async () => {
    const fakeHome = path.join(tempRoot, "isolated-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    const fakeGhHelper = path.join(tempRoot, "fake-gh-helper.sh");
    fs.writeFileSync(
      fakeGhHelper,
      "#!/bin/sh\necho username=goodideal\necho password=gho_host_default_9999\n",
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(fakeHome, ".gitconfig"),
      ['[credential "https://github.com"]', "\thelper =", `\thelper = ${fakeGhHelper}`, ""].join(
        "\n",
      ),
      "utf8",
    );

    const gitWithHome = (cwd: string, args: string[], input?: string): string =>
      execFileSync("git", args, {
        cwd,
        input,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      }).trim();

    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    // 1. Member @jerry has ONLY Gitea configured (git.corp.example.com) — must NOT break github.com host helper!
    const jerryGiteaOnly = store.upsertMember(
      {
        id: "jerry",
        name: "Jerry",
        email: "jerry@codevai.cc",
        enabled: true,
      },
      {
        platformCredentials: [
          {
            provider: "gitea",
            serverUrl: "https://git.corp.example.com",
            username: "jerry",
            token: "gta_jerry_only_1111",
          },
        ],
      },
    );

    await configurator.applyOwnerToWorktree(
      worktreeDir,
      jerryGiteaOnly,
      store.getMemberSecrets("jerry"),
    );

    // Must NOT write wildcard credential.helper into config.worktree
    expect(() =>
      gitWithHome(worktreeDir, ["config", "--worktree", "--get", "credential.helper"]),
    ).toThrow();

    // Gitea host uses jerry's Gitea token
    const giteaOut = gitWithHome(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=git.corp.example.com\n\n",
    );
    expect(giteaOut).toContain("password=gta_jerry_only_1111");

    // Unconfigured GitHub host cleanly preserves host's gh credential helper!
    const hostGhOut = gitWithHome(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=github.com\n\n",
    );
    expect(hostGhOut).toContain("username=goodideal");
    expect(hostGhOut).toContain("password=gho_host_default_9999");

    // 2. Bind GitHub (goodideal) + GitHub-only SSH key + GitLab onto the SAME member @jerry
    const ghSshKey = path.join(tempRoot, "id_ed25519_goodideal");
    fs.writeFileSync(ghSshKey, "PRIVATE KEY", { mode: 0o600 });

    const jerryMulti = store.upsertMember(
      {
        id: "jerry",
        name: "Jerry",
        email: "jerry@codevai.cc",
        enabled: true,
      },
      {
        platformCredentials: [
          {
            id: "gitea-git.corp.example.com",
            provider: "gitea",
            serverUrl: "https://git.corp.example.com",
            username: "jerry",
          },
          {
            provider: "github",
            serverUrl: "https://github.com",
            username: "goodideal",
            token: "gho_goodideal_member_2222",
            sshKeyPath: ghSshKey,
          },
          {
            provider: "gitlab",
            serverUrl: "https://gitlab.corp.local",
            username: "jerry_gl",
            token: "glpat_jerry_3333",
          },
        ],
      },
    );

    await configurator.applyOwnerToWorktree(
      worktreeDir,
      jerryMulti,
      store.getMemberSecrets("jerry"),
    );

    // On Gitea repo: Gitea uses HTTPS token + pushInsteadOf, and does NOT apply GitHub's SSH key
    expect(() =>
      gitWithHome(worktreeDir, ["config", "--worktree", "--get", "core.sshCommand"]),
    ).toThrow();
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://git.corp.example.com/team/demo.git",
    );

    // GitHub host preserves host's gh auth git-credential (cred-jerry.sh is NOT injected for github.com)
    const boundGhOut = gitWithHome(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=github.com\n\n",
    );
    expect(boundGhOut).toContain("username=goodideal");
    expect(boundGhOut).toContain("password=gho_host_default_9999");
    expect(() =>
      gitWithHome(worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "credential.https://github.com.helper",
      ]),
    ).toThrow();

    // GitLab host uses @jerry's GitLab token + username
    const boundGlOut = gitWithHome(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=gitlab.corp.local\n\n",
    );
    expect(boundGlOut).toContain("username=jerry_gl");
    expect(boundGlOut).toContain("password=glpat_jerry_3333");

    // On a GitHub repo worktree: GitHub's SSH key IS applied automatically
    gitWithHome(mainRepoDir, ["remote", "set-url", "origin", "git@github.com:goodideal/paseo.git"]);
    await configurator.applyOwnerToWorktree(
      worktreeDir,
      jerryMulti,
      store.getMemberSecrets("jerry"),
    );
    expect(gitWithHome(worktreeDir, ["config", "--worktree", "--get", "core.sshCommand"])).toBe(
      `ssh -i '${ghSshKey}' -o IdentitiesOnly=yes`,
    );

    // 3. Session open injects ALL configured platform tokens simultaneously + repo-matched GIT_SSH_COMMAND
    const guard = new AttributionGuard({
      secretStore: store,
      gitConfigurator: configurator,
      getPolicies: () => ({
        enforceWorktreeOnCreate: true,
        blockUnclaimedGitCommitPush: true,
        allowSharedLocalCheckoutCommit: false,
        retentionDays: DEFAULT_TEAM_COLLAB_SETTINGS.retentionDays,
      }),
      getSettingsMembers: () => [],
    });

    const openReq: PluginSessionOpenRequest = {
      agentId: "ag_multi",
      workspaceId: "wks_multi",
      provider: "claude",
      cwd: worktreeDir,
      reason: "create",
      purpose: "interactive",
      title: "Multi-Platform Session",
      background: false,
      labels: {},
      metadata: {
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "jerry",
          name: "Jerry",
          email: "jerry@codevai.cc",
          kind: "member",
          assignedAt: "2026-11-27T00:00:00.000Z",
        },
      } as unknown as Record<string, string>,
      tools: [],
      env: { PATH: "/usr/bin:/bin" },
      mcpServers: {},
    };
    const dummyCtx: PluginHookContext = {
      signal: new AbortController().signal,
      paseo: {} as unknown as PluginHookContext["paseo"],
    };

    const opened = await guard.handleAgentOpenBefore({ request: openReq }, dummyCtx);
    expect(opened?.env).toMatchObject({
      TEAM_COLLAB_OWNER_ID: "jerry",
      GITEA_TOKEN: "gta_jerry_only_1111",
      GH_TOKEN: "gho_goodideal_member_2222",
      GITHUB_TOKEN: "gho_goodideal_member_2222",
      GITLAB_TOKEN: "glpat_jerry_3333",
      GITLAB_HOST: "https://gitlab.corp.local",
      GIT_SSH_COMMAND: `ssh -i '${ghSshKey}' -o IdentitiesOnly=yes`,
    });

    // 4. A Gitea SSH-only credential with omitted serverUrl whose endpoint resolves via host tea/config.yml
    // must NOT leak its SSH key onto an unrelated github.com repository
    const teaHostConfig = path.join(tempRoot, "fallback-tea.yml");
    fs.writeFileSync(
      teaHostConfig,
      ["logins:", "- name: corp", "  url: https://git.corp.example.com", "  default: true"].join(
        "\n",
      ),
      "utf8",
    );
    const giteaSshKey = path.join(tempRoot, "id_ed25519_gitea_only");
    fs.writeFileSync(giteaSshKey, "PRIVATE KEY", { mode: 0o600 });
    const teaAwareConfigurator = new GitConfigurator({
      secretStore: store,
      hostTeaConfigPaths: [teaHostConfig],
    });
    const giteaSshMember = store.upsertMember(
      {
        id: "gitea-ssh-only",
        name: "Gitea SSH",
        email: "gitea-ssh@corp.example.com",
        enabled: true,
      },
      {
        platformCredentials: [
          {
            provider: "gitea",
            serverUrl: null,
            sshKeyPath: giteaSshKey,
          },
        ],
      },
    );
    expect(
      teaAwareConfigurator.resolveSshKeyForHost(
        giteaSshMember,
        store.getMemberSecrets("gitea-ssh-only"),
        "git.corp.example.com",
      ),
    ).toBe(giteaSshKey);
    expect(
      teaAwareConfigurator.resolveSshKeyForHost(
        giteaSshMember,
        store.getMemberSecrets("gitea-ssh-only"),
        "github.com",
      ),
    ).toBeNull();
  });

  it("caches inspectGitDirectory across repeated calls and invalidates immediately on branch change", async () => {
    const configurator = new GitConfigurator({ secretStore: store });
    const runGitSpy = vi.spyOn(
      configurator as unknown as {
        runGit: (
          cwd: string,
          args: string[],
        ) => Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }>;
      },
      "runGit",
    );

    const first = await configurator.inspectGitDirectory(worktreeDir);
    expect(first.currentBranch).toBe("feat/alice");
    const callsAfterFirst = runGitSpy.mock.calls.length;
    expect(callsAfterFirst).toBe(3);

    const second = await configurator.inspectGitDirectory(worktreeDir);
    expect(second).toEqual(first);
    expect(runGitSpy.mock.calls.length).toBe(callsAfterFirst);

    git(worktreeDir, ["checkout", "-b", "feat/bob"]);
    const third = await configurator.inspectGitDirectory(worktreeDir);
    expect(third.currentBranch).toBe("feat/bob");
    expect(runGitSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);

    // 1. Keyed invalidation for another dir must NOT break cache for worktreeDir
    const callsBeforeOtherInv = runGitSpy.mock.calls.length;
    configurator.invalidateInspectCache(mainRepoDir);
    expect(await configurator.inspectGitDirectory(worktreeDir)).toEqual(third);
    expect(runGitSpy.mock.calls.length).toBe(callsBeforeOtherInv);

    // 2. Global invalidation clears cache AND allows subsequent calls to re-populate cache
    configurator.invalidateInspectCache();
    const afterGlobalFirst = await configurator.inspectGitDirectory(worktreeDir);
    expect(afterGlobalFirst).toEqual(third);
    const callsAfterGlobalFirst = runGitSpy.mock.calls.length;
    expect(callsAfterGlobalFirst).toBeGreaterThan(callsBeforeOtherInv);
    expect(await configurator.inspectGitDirectory(worktreeDir)).toEqual(third);
    expect(runGitSpy.mock.calls.length).toBe(callsAfterGlobalFirst);

    // 3. Invalidation while inspection is in-flight prevents stale backfill and recovers cache
    configurator.invalidateInspectCache(worktreeDir);
    const originalUncached = (
      configurator as unknown as {
        inspectGitDirectoryUncached: (cwd: string, empty: unknown) => Promise<unknown>;
      }
    ).inspectGitDirectoryUncached.bind(configurator);
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let intercepted = false;
    vi.spyOn(
      configurator as unknown as {
        inspectGitDirectoryUncached: (cwd: string, empty: unknown) => Promise<unknown>;
      },
      "inspectGitDirectoryUncached",
    ).mockImplementation(async (cwd, empty) => {
      if (!intercepted) {
        intercepted = true;
        await gate;
      }
      return originalUncached(cwd, empty);
    });

    const staleInFlight = configurator.inspectGitDirectory(worktreeDir);
    configurator.invalidateInspectCache(worktreeDir);
    releaseFirst();
    await staleInFlight;

    // Must miss once (stale backfill blocked), then hit cache on next call
    const callsBeforeRecovery = runGitSpy.mock.calls.length;
    await configurator.inspectGitDirectory(worktreeDir);
    const callsAfterRecovery = runGitSpy.mock.calls.length;
    expect(callsAfterRecovery).toBeGreaterThan(callsBeforeRecovery);
    await configurator.inspectGitDirectory(worktreeDir);
    expect(runGitSpy.mock.calls.length).toBe(callsAfterRecovery);
  });

  it("generates isolated gitea-cli config (0600), prunes stale credential files, falls back to host gt config, and truly unsets conflicting env for multi-instance --host/-R", () => {
    const fakeGtConfigDir = path.join(tempRoot, "host-gt-config");
    fs.mkdirSync(fakeGtConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeGtConfigDir, "config.yml"),
      ['version: "1"', "default_host: https://primary.gt.local", ""].join("\n"),
      "utf8",
    );

    const fakeRealGt = path.join(tempRoot, "fake-real-gt.sh");
    fs.writeFileSync(
      fakeRealGt,
      [
        "#!/bin/sh",
        'echo "CFG=$GITEA_CLI_CONFIG_DIR TOK=${GITEA_TOKEN+SET} INST=${GITEA_INSTANCE_URL+SET} HOST=${GITEA_CLI_HOST+SET} ARGS=$*"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    const frank = {
      id: "frank",
      name: "Frank Lin",
      email: "frank@gt.local",
      giteaUsername: "frank",
      enabled: true,
    };

    const configurator = new GitConfigurator({
      secretStore: store,
      hostGtConfigDirs: [fakeGtConfigDir],
      hostTeaConfigPaths: [],
      realGtBin: fakeRealGt,
    });

    // Fallback resolves from host gt config when tea config is absent
    expect(configurator.resolveEffectiveGiteaUrl(null, "gitea")).toBe("https://primary.gt.local");

    // 1. Multi-instance member creates config/hosts/credentials and unsets env on foreign --host/-R
    store.upsertMember(frank, {
      platformCredentials: [
        {
          id: "gitea-primary",
          provider: "gitea",
          serverUrl: "https://primary.gt.local",
          username: "frank",
          token: "gta_frank_primary_1111",
        },
        {
          id: "gitea-secondary",
          provider: "gitea",
          serverUrl: "https://secondary.gt.local/sub",
          username: "frank2",
          token: "gta_frank_secondary_2222",
        },
      ],
    });

    const shims = configurator.ensureMemberShims(frank, store.getMemberSecrets("frank"));
    const expectedGtDir = path.join(dataDir, "xdg", "frank", "gitea-cli");
    const expectedCredDir = path.join(expectedGtDir, "credentials");
    expect(shims.gtConfigDir).toBe(expectedGtDir);
    expect(shims.cliShimDir).toBe(path.join(dataDir, "shims", "frank"));
    expect(shims.gtShimBin).toBe(path.join(dataDir, "shims", "frank", "gt"));
    expect(fs.statSync(expectedGtDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(expectedGtDir, "config.yml")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(expectedGtDir, "hosts.yml")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(shims.gtShimBin!).mode & 0o777).toBe(0o700);

    const primaryHash = computeGtCredentialFileHash("https://primary.gt.local", "frank");
    const secondaryHash = computeGtCredentialFileHash("https://secondary.gt.local/sub", "frank2");
    expect(fs.statSync(path.join(expectedCredDir, `${primaryHash}.json`)).mode & 0o777).toBe(0o600);
    expect(
      JSON.parse(fs.readFileSync(path.join(expectedCredDir, `${primaryHash}.json`), "utf8")),
    ).toEqual({ access_token: "gta_frank_primary_1111" });
    expect(
      JSON.parse(fs.readFileSync(path.join(expectedCredDir, `${secondaryHash}.json`), "utf8")),
    ).toEqual({ access_token: "gta_frank_secondary_2222" });

    // Same host keeps env vars set
    const sameHostOut = execFileSync(
      shims.gtShimBin!,
      ["--host", "https://primary.gt.local", "api", "user"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITEA_TOKEN: "gta_frank_primary_1111",
          GITEA_INSTANCE_URL: "https://primary.gt.local",
          GITEA_CLI_HOST: "https://primary.gt.local",
        },
      },
    ).trim();
    expect(sameHostOut).toBe(
      `CFG=${expectedGtDir} TOK=SET INST=SET HOST=SET ARGS=--host https://primary.gt.local api user`,
    );

    // Secondary --host truly UNSETS (not empty string!) conflicting vars
    const diffHostOut = execFileSync(
      shims.gtShimBin!,
      ["--host", "https://secondary.gt.local/sub", "api", "user"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITEA_TOKEN: "gta_frank_primary_1111",
          GITEA_INSTANCE_URL: "https://primary.gt.local",
          GITEA_CLI_HOST: "https://primary.gt.local",
        },
      },
    ).trim();
    expect(diffHostOut).toBe(
      `CFG=${expectedGtDir} TOK= INST= HOST= ARGS=--host https://secondary.gt.local/sub api user`,
    );

    // Foreign -R host/owner/repo also truly UNSETS conflicting vars
    const diffRepoOut = execFileSync(
      shims.gtShimBin!,
      ["pr", "list", "-R", "secondary.gt.local/sub/org/repo"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITEA_TOKEN: "gta_frank_primary_1111",
          GITEA_INSTANCE_URL: "https://primary.gt.local",
          GITEA_CLI_HOST: "https://primary.gt.local",
        },
      },
    ).trim();
    expect(diffRepoOut).toBe(
      `CFG=${expectedGtDir} TOK= INST= HOST= ARGS=pr list -R secondary.gt.local/sub/org/repo`,
    );

    // Attached no-space -R<host/owner/repo> also unsets foreign host and preserves same host
    const diffAttachedRepoOut = execFileSync(
      shims.gtShimBin!,
      ["pr", "list", "-Rsecondary.gt.local/sub/org/repo"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITEA_TOKEN: "gta_frank_primary_1111",
          GITEA_INSTANCE_URL: "https://primary.gt.local",
          GITEA_CLI_HOST: "https://primary.gt.local",
        },
      },
    ).trim();
    expect(diffAttachedRepoOut).toBe(
      `CFG=${expectedGtDir} TOK= INST= HOST= ARGS=pr list -Rsecondary.gt.local/sub/org/repo`,
    );

    const sameAttachedRepoOut = execFileSync(
      shims.gtShimBin!,
      ["pr", "list", "-Rprimary.gt.local/org/repo"],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITEA_TOKEN: "gta_frank_primary_1111",
          GITEA_INSTANCE_URL: "https://primary.gt.local",
          GITEA_CLI_HOST: "https://primary.gt.local",
        },
      },
    ).trim();
    expect(sameAttachedRepoOut).toBe(
      `CFG=${expectedGtDir} TOK=SET INST=SET HOST=SET ARGS=pr list -Rprimary.gt.local/org/repo`,
    );

    // 2. Removing secondary instance prunes its stale credentials/<hash>.json file
    store.upsertMember(frank, {
      platformCredentials: [
        {
          id: "gitea-primary",
          provider: "gitea",
          serverUrl: "https://primary.gt.local",
          username: "frank",
          token: "gta_frank_primary_1111",
        },
      ],
    });
    configurator.ensureMemberShims(frank, store.getMemberSecrets("frank"));
    expect(fs.readdirSync(expectedCredDir)).toEqual([`${primaryHash}.json`]);

    // 3. Non-Gitea member skips both gt and tea shims
    const gitlabOnly = {
      id: "gina",
      name: "Gina",
      email: "gina@gitlab.local",
      gitProvider: "gitlab" as const,
      enabled: true,
    };
    store.upsertMember(gitlabOnly, {
      platformCredentials: [
        {
          provider: "gitlab",
          serverUrl: "https://gitlab.local",
          token: "glpat_gina_1234",
        },
      ],
    });
    const gitlabShims = configurator.ensureMemberShims(gitlabOnly, store.getMemberSecrets("gina"));
    expect(gitlabShims.gtShimBin).toBeNull();
    expect(gitlabShims.gtConfigDir).toBeNull();
    expect(gitlabShims.cliShimDir).toBeNull();
    expect(gitlabShims.teaShimDir).toBeNull();
  });

  it("lists all configured remote URLs across main checkout and linked worktree with mtime/size-based caching", async () => {
    const configurator = new GitConfigurator({ secretStore: store });

    // Non-git directory returns []
    const nonGit = path.join(tempRoot, "no-git");
    fs.mkdirSync(nonGit, { recursive: true });
    expect(await configurator.listRemoteUrls(nonGit)).toEqual([]);

    // Initially only origin exists in both main checkout and linked worktree
    expect(await configurator.listRemoteUrls(mainRepoDir)).toEqual([
      "git@git.corp.example.com:team/demo.git",
    ]);
    expect(await configurator.listRemoteUrls(worktreeDir)).toEqual([
      "git@git.corp.example.com:team/demo.git",
    ]);

    // Spy on runGit to confirm cache hit on repeated call
    const runGitSpy = vi.spyOn(
      configurator as unknown as { runGit: (cwd: string, args: string[]) => Promise<unknown> },
      "runGit",
    );
    expect(await configurator.listRemoteUrls(worktreeDir)).toEqual([
      "git@git.corp.example.com:team/demo.git",
    ]);
    expect(runGitSpy).not.toHaveBeenCalled();
    runGitSpy.mockRestore();

    // Adding upstream mutates .git/config -> cache automatically invalidates
    git(mainRepoDir, ["remote", "add", "upstream", "https://github.com/CoDevAI-cc/demo.git"]);
    expect(await configurator.listRemoteUrls(mainRepoDir)).toEqual([
      "git@git.corp.example.com:team/demo.git",
      "https://github.com/CoDevAI-cc/demo.git",
    ]);
    expect(await configurator.listRemoteUrls(worktreeDir)).toEqual([
      "git@git.corp.example.com:team/demo.git",
      "https://github.com/CoDevAI-cc/demo.git",
    ]);
  });

  it("never injects cred-<memberId>.sh or pushInsteadOf for github.com/.github.com, preserves native SSH and host gh helper, and clears legacy github.com pushInsteadOf rules", async () => {
    const fakeHome = path.join(tempRoot, "gh-isolated-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    const fakeGhHelper = path.join(tempRoot, "gh-auth-helper.sh");
    fs.writeFileSync(
      fakeGhHelper,
      "#!/bin/sh\necho username=goodideal\necho password=gho_native_gh_cli_4444\n",
      { mode: 0o700 },
    );
    fs.writeFileSync(
      path.join(fakeHome, ".gitconfig"),
      ['[credential "https://github.com"]', "\thelper =", `\thelper = ${fakeGhHelper}`, ""].join(
        "\n",
      ),
      "utf8",
    );

    const gitWithHome = (cwd: string, args: string[], input?: string): string =>
      execFileSync("git", args, {
        cwd,
        input,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: fakeHome,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      }).trim();

    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    // Switch origin to GitHub SSH remote
    gitWithHome(mainRepoDir, ["remote", "set-url", "origin", "git@github.com:goodideal/demo.git"]);

    // Seed legacy github.com pushInsteadOf, credential.helper, and stale cred-ghonly.sh on disk
    gitWithHome(worktreeDir, ["config", "extensions.worktreeConfig", "true"]);
    gitWithHome(worktreeDir, [
      "config",
      "--worktree",
      "--replace-all",
      "url.https://github.com/.pushInsteadOf",
      "git@github.com:",
    ]);
    gitWithHome(worktreeDir, [
      "config",
      "--worktree",
      "--add",
      "url.https://github.com/.pushInsteadOf",
      "ssh://git@github.com/",
    ]);
    gitWithHome(worktreeDir, [
      "config",
      "--worktree",
      "--replace-all",
      "url.https://gist.github.com/.pushInsteadOf",
      "git@gist.github.com:",
    ]);
    const staleCredScript = path.join(dataDir, "bin", "cred-ghonly.sh");
    fs.mkdirSync(path.dirname(staleCredScript), { recursive: true });
    fs.writeFileSync(staleCredScript, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    gitWithHome(worktreeDir, [
      "config",
      "--worktree",
      "--replace-all",
      "credential.https://github.com.helper",
      staleCredScript,
    ]);
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://github.com/goodideal/demo.git",
    );

    // 1. GitHub-only token member (no SSH key, no Gitea token)
    const ghOnly = store.upsertMember(
      {
        id: "ghonly",
        name: "GitHub Only",
        email: "ghonly@example.com",
        githubUsername: "goodideal",
        enabled: true,
      },
      {
        platformCredentials: [
          {
            provider: "github",
            serverUrl: "https://github.com",
            username: "goodideal",
            token: "ghp_member_token_1234",
          },
        ],
      },
    );

    const ghOnlyApply = await configurator.applyOwnerToWorktree(
      worktreeDir,
      ghOnly,
      store.getMemberSecrets("ghonly"),
    );
    expect(ghOnlyApply.applied).toBe(true);
    // No non-GitHub token -> cred-ghonly.sh is removed and not referenced
    expect(ghOnlyApply.credentialScriptPath).toBeNull();
    expect(fs.existsSync(staleCredScript)).toBe(false);

    // Legacy github.com & gist.github.com pushInsteadOf rules and credential.helper are cleared
    expect(() =>
      gitWithHome(worktreeDir, [
        "config",
        "--worktree",
        "--get-regexp",
        "^url\\..*\\.pushinsteadof$",
      ]),
    ).toThrow();
    expect(() =>
      gitWithHome(worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "credential.https://github.com.helper",
      ]),
    ).toThrow();

    // Native SSH push URL is restored, and HTTPS credential fill preserves host gh auth helper
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "git@github.com:goodideal/demo.git",
    );
    const ghFillOut = gitWithHome(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=github.com\n\n",
    );
    expect(ghFillOut).toContain("username=goodideal");
    expect(ghFillOut).toContain("password=gho_native_gh_cli_4444");

    // 2. Dual Gitea (git.ezcloud.cc) + GitHub member: Gitea keeps cred-*.sh + pushInsteadOf, GitHub does not
    const dualMember = store.upsertMember(
      {
        id: "dual",
        name: "Dual Forge",
        email: "dual@ezcloud.cc",
        enabled: true,
      },
      {
        platformCredentials: [
          {
            provider: "gitea",
            serverUrl: "https://git.ezcloud.cc",
            username: "dual",
            token: "gta_ezcloud_token_5678",
          },
          {
            provider: "github",
            serverUrl: "https://github.com",
            username: "goodideal",
            token: "ghp_member_token_9999",
          },
        ],
      },
    );

    // Even if someone passes an explicit github.com remote with dual member, no github pushInsteadOf is written
    const dualOnGithub = await configurator.applyOwnerToWorktree(
      worktreeDir,
      dualMember,
      store.getMemberSecrets("dual"),
    );
    expect(dualOnGithub.applied).toBe(true);
    expect(dualOnGithub.credentialScriptPath).toBe(path.join(dataDir, "bin", "cred-dual.sh"));
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "git@github.com:goodideal/demo.git",
    );
    expect(
      execFileSync(dualOnGithub.credentialScriptPath!, ["get"], {
        input: "protocol=https\nhost=github.com\n\n",
        encoding: "utf8",
      }),
    ).toBe("");
    expect(
      execFileSync(dualOnGithub.credentialScriptPath!, ["get"], {
        input: "protocol=https\nhost=api.github.com\n\n",
        encoding: "utf8",
      }),
    ).toBe("");

    // Switch origin to Gitea SSH remote -> Gitea gets cred-dual.sh + pushInsteadOf
    gitWithHome(mainRepoDir, ["remote", "set-url", "origin", "git@git.ezcloud.cc:team/demo.git"]);
    await configurator.applyOwnerToWorktree(
      worktreeDir,
      dualMember,
      store.getMemberSecrets("dual"),
    );
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://git.ezcloud.cc/team/demo.git",
    );
    const ezcloudFill = gitWithHome(
      worktreeDir,
      ["credential", "fill"],
      "protocol=https\nhost=git.ezcloud.cc\n\n",
    );
    expect(ezcloudFill).toContain("password=gta_ezcloud_token_5678");
  });
});
