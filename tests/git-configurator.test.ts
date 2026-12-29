import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { AttributionGuard } from "../server/attribution-guard.js";
import { buildSshCommand, GitConfigurator } from "../server/git-configurator.js";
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

  it("configures static secret-free UDS credential.helper + useHttpPath + url.*.insteadOf in worktree without creating cred-*.sh or leaking raw tokens", async () => {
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

    // Seed legacy plaintext files to verify cleanup on configure
    const legacyCredScript = path.join(dataDir, "bin", "cred-alice.sh");
    const legacyGtCredFile = path.join(
      dataDir,
      "xdg",
      "alice",
      "gitea-cli",
      "credentials",
      "legacy.json",
    );
    const legacyTeaConfig = path.join(dataDir, "xdg", "alice", "tea", "config.yml");
    fs.mkdirSync(path.dirname(legacyCredScript), { recursive: true });
    fs.mkdirSync(path.dirname(legacyGtCredFile), { recursive: true });
    fs.mkdirSync(path.dirname(legacyTeaConfig), { recursive: true });
    fs.writeFileSync(legacyCredScript, "#!/bin/sh\necho secret\n", { mode: 0o700 });
    fs.writeFileSync(legacyGtCredFile, JSON.stringify({ access_token: "old" }), { mode: 0o600 });
    fs.writeFileSync(legacyTeaConfig, "logins:\n- token: old\n", { mode: 0o600 });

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
    expect(wtResult.credentialScriptPath).toBe(path.join(dataDir, "bin", "git-cred-uds.mjs"));
    expect(fs.statSync(wtResult.credentialScriptPath!).mode & 0o777).toBe(0o700);

    // Legacy plaintext files & cred-alice.sh were cleaned and never recreated
    expect(fs.existsSync(legacyCredScript)).toBe(false);
    expect(fs.existsSync(legacyGtCredFile)).toBe(false);
    expect(fs.existsSync(legacyTeaConfig)).toBe(false);

    // Static git-cred-uds.mjs contains no memberId or tokens
    const helperContent = fs.readFileSync(wtResult.credentialScriptPath!, "utf8");
    expect(helperContent).not.toContain("alice");
    expect(helperContent).not.toContain("gta_secret_alice_9999");

    // Worktree sees Alice's identity while main checkout keeps Repo Default
    expect(git(worktreeDir, ["config", "extensions.worktreeConfig"])).toBe("true");
    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.name"])).toBe("Alice Zhang");
    expect(git(worktreeDir, ["config", "--worktree", "--get", "user.email"])).toBe(
      "alice@corp.example.com",
    );
    expect(git(mainRepoDir, ["config", "user.name"])).toBe("Repo Default");
    expect(git(mainRepoDir, ["config", "user.email"])).toBe("default@repo.local");

    // Worktree sets host-scoped helper + useHttpPath=true + url.<base>/.insteadOf and clears core.sshCommand
    const rawHelperOut = execFileSync(
      "git",
      ["config", "--worktree", "--get-all", "credential.https://git.corp.example.com.helper"],
      {
        cwd: worktreeDir,
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
      },
    );
    const helperEntries = rawHelperOut.replace(/\r?\n$/, "").split(/\r?\n/);
    expect(helperEntries[0]).toBe("");
    expect(helperEntries[1]).toContain(path.join(dataDir, "bin", "git-cred-uds.mjs"));
    expect(
      git(worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "credential.https://git.corp.example.com.useHttpPath",
      ]),
    ).toBe("true");
    expect(() => git(worktreeDir, ["config", "--worktree", "--get", "core.sshCommand"])).toThrow();

    // Zero plaintext token inside .git directory (main & worktrees metadata)
    const allGitConfigContent = collectAllFilesContent(path.join(mainRepoDir, ".git"));
    expect(allGitConfigContent).not.toContain("gta_secret_alice_9999");
    expect(allGitConfigContent).not.toContain("ghp_secret_alice_8888");

    // GitHub must NOT be served by git-cred-uds.mjs or configured in worktree credential.helper / insteadOf
    const githubHelperOut = execFileSync(
      process.execPath,
      [wtResult.credentialScriptPath!, "get"],
      {
        input: "protocol=https\nhost=github.com\n\n",
        encoding: "utf8",
      },
    );
    expect(githubHelperOut).toBe("");
    const githubSubdomainHelperOut = execFileSync(
      process.execPath,
      [wtResult.credentialScriptPath!, "get"],
      {
        input: "protocol=https\nhost=gist.github.com\n\n",
        encoding: "utf8",
      },
    );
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
      git(worktreeDir, ["config", "--worktree", "--get-regexp", "^url\\..*\\.insteadof$"]),
    ).not.toContain("github.com");

    // SSH origin remote is rewritten to HTTPS (both fetch & push) via url.*.insteadOf inside worktree, untouched in main checkout
    expect(git(worktreeDir, ["remote", "get-url", "origin"])).toBe(
      "https://git.corp.example.com/team/demo.git",
    );
    expect(git(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://git.corp.example.com/team/demo.git",
    );
    expect(git(mainRepoDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "git@git.corp.example.com:team/demo.git",
    );

    // clearOwnerFromWorktree removes useHttpPath and url.*.insteadOf cleanly
    expect(await configurator.clearOwnerFromWorktree(worktreeDir)).toBe(true);
    expect(() =>
      git(worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "credential.https://git.corp.example.com.useHttpPath",
      ]),
    ).toThrow();
    expect(() =>
      git(worktreeDir, ["config", "--worktree", "--get-regexp", "^url\\..*\\.insteadof$"]),
    ).toThrow();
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

  it("generates zero-disk tea/gt UDS shims (0700) without writing tea/config.yml plaintext tokens and still resolves fallback Gitea URL", () => {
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

    expect(configurator.resolveEffectiveGiteaUrl(null, "gitea")).toBe(
      "https://primary.gitea.local",
    );

    const shims = configurator.ensureMemberShims(eve, store.getMemberSecrets("eve"));
    expect(shims.teaConfigPath).toBeNull();
    expect(shims.gtConfigDir).toBeNull();
    expect(shims.teaShimDir).toBe(path.join(dataDir, "shims", "eve"));
    expect(fs.existsSync(path.join(dataDir, "xdg", "eve", "tea", "config.yml"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "bin", "cred-eve.sh"))).toBe(false);

    const teaShimBin = path.join(shims.teaShimDir!, "tea");
    expect(fs.statSync(teaShimBin).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(teaShimBin, "utf8")).not.toContain("gta_eve_token_5555");

    // Running tea shim without an active UDS lease fails closed with exit 1
    expect(() =>
      execFileSync(teaShimBin, ["pr", "list"], { encoding: "utf8", stdio: "pipe" }),
    ).toThrow();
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

  it("never creates cred-mallory.sh or leaks giteaToken to unconfigured hosts when giteaUrl is unknown", async () => {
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

    // Must NOT rewrite SSH origin when giteaUrl is unknown and host is not in giteaStrictHosts
    expect(git(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "git@git.corp.example.com:team/demo.git",
    );

    // cred-mallory.sh is NEVER created
    expect(fs.existsSync(path.join(dataDir, "bin", "cred-mallory.sh"))).toBe(false);

    // Static git-cred-uds.mjs fails closed without UDS session IPC and never leaks any token
    const udsHelper = path.join(dataDir, "bin", "git-cred-uds.mjs");
    expect(fs.existsSync(udsHelper)).toBe(true);
    let errOutput = "";
    try {
      execFileSync(process.execPath, [udsHelper, "get"], {
        input: "protocol=https\nhost=attacker.invalid\n\n",
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string };
      errOutput = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    }
    expect(errOutput).not.toContain("gta_mallory_secret_9999");
    expect(errOutput).toContain("MISSING_SESSION_IPC");
    expect(errOutput).toContain("未注入 Gitea UDS IPC 环境变量");
    expect(errOutput).toContain("新建/重启会话");
    expect(errOutput).toContain("尚未完成本人 Hub JWT 租约审批");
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

  it("preserves GitLab/GitHub session env injection without creating cred-*.sh or plaintext tea/gt config files", async () => {
    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    // 1. GitLab member creates zero plaintext cred-*.sh or tea/config.yml
    const gitlabUser = store.upsertMember(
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
      gitlabUser,
      store.getMemberSecrets("gl-user"),
    );
    expect(glUserShims.credentialScriptPath).toBe(path.join(dataDir, "bin", "git-cred-uds.mjs"));
    expect(glUserShims.teaConfigPath).toBeNull();
    expect(glUserShims.gtConfigDir).toBeNull();
    expect(fs.existsSync(path.join(dataDir, "bin", "cred-gl-user.sh"))).toBe(false);

    // 2. Verify AttributionGuard.handleAgentOpenBefore injects GITLAB_TOKEN / GITLAB_HOST for GitLab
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

    // 3. GitLab member with httpServerUrl: null resolves default https://gitlab.com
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

    // Gitea host points to static UDS helper with useHttpPath=true (zero plaintext token on disk)
    expect(
      gitWithHome(worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "credential.https://git.corp.example.com.helper",
      ]),
    ).toContain("git-cred-uds.mjs");
    expect(
      gitWithHome(worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "credential.https://git.corp.example.com.useHttpPath",
      ]),
    ).toBe("true");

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

    // On Gitea repo: Gitea uses HTTPS UDS helper + url.*.insteadOf, and clears core.sshCommand
    expect(() =>
      gitWithHome(worktreeDir, ["config", "--worktree", "--get", "core.sshCommand"]),
    ).toThrow();
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://git.corp.example.com/team/demo.git",
    );

    // GitHub host preserves host's gh auth git-credential (never injected for github.com)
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

    // 3. Session open injects GitHub/GitLab tokens + repo-matched GitHub GIT_SSH_COMMAND, NEVER GITEA_TOKEN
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
      GH_TOKEN: "gho_goodideal_member_2222",
      GITHUB_TOKEN: "gho_goodideal_member_2222",
      GITLAB_TOKEN: "glpat_jerry_3333",
      GITLAB_HOST: "https://gitlab.corp.local",
      GIT_SSH_COMMAND: `ssh -i '${ghSshKey}' -o IdentitiesOnly=yes`,
    });
    expect(opened?.env.GITEA_TOKEN).toBeUndefined();
    expect(opened?.env.GITEA_INSTANCE_URL).toBeUndefined();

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
    expect(shims.gtConfigDir).toBeNull();
    expect(shims.cliShimDir).toBe(path.join(dataDir, "shims", "frank"));
    expect(shims.gtShimBin).toBe(path.join(dataDir, "shims", "frank", "gt"));
    expect(fs.statSync(shims.gtShimBin!).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dataDir, "bin", "gitea-cli-uds.mjs")).mode & 0o777).toBe(0o700);

    // Zero plaintext credentials JSON or config.yml written under xdg/frank/gitea-cli
    expect(fs.existsSync(path.join(expectedGtDir, "config.yml"))).toBe(false);
    expect(fs.existsSync(path.join(expectedGtDir, "hosts.yml"))).toBe(false);
    expect(fs.existsSync(expectedCredDir)).toBe(false);

    // Pre-existing legacy plaintext credential files are cleaned when ensureMemberShims runs
    fs.mkdirSync(expectedCredDir, { recursive: true });
    fs.writeFileSync(path.join(expectedCredDir, "stale.json"), '{"access_token":"old"}', {
      mode: 0o600,
    });
    configurator.ensureMemberShims(frank, store.getMemberSecrets("frank"));
    expect(fs.readdirSync(expectedCredDir)).toEqual([]);

    // --config flag is blocked immediately by gt shim with exit 1
    let configBlockStderr = "";
    try {
      execFileSync(shims.gtShimBin!, ["--config", "/tmp/evil.yml", "pr", "list"], {
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (err) {
      configBlockStderr = String((err as { stderr?: string }).stderr ?? "");
    }
    expect(configBlockStderr).toContain("FORBIDDEN_CONFIG_FLAG");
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

    // Even if someone passes an explicit github.com remote with dual member, no github helper/useHttpPath/insteadOf is written
    const dualOnGithub = await configurator.applyOwnerToWorktree(
      worktreeDir,
      dualMember,
      store.getMemberSecrets("dual"),
    );
    expect(dualOnGithub.applied).toBe(true);
    expect(dualOnGithub.credentialScriptPath).toBeNull();
    expect(fs.existsSync(path.join(dataDir, "bin", "cred-dual.sh"))).toBe(false);
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "git@github.com:goodideal/demo.git",
    );
    const udsHelperPath = path.join(dataDir, "bin", "git-cred-uds.mjs");
    expect(
      execFileSync(process.execPath, [udsHelperPath, "get"], {
        input: "protocol=https\nhost=github.com\n\n",
        encoding: "utf8",
      }),
    ).toBe("");
    expect(
      execFileSync(process.execPath, [udsHelperPath, "get"], {
        input: "protocol=https\nhost=api.github.com\n\n",
        encoding: "utf8",
      }),
    ).toBe("");

    // Switch origin to Gitea SSH remote -> Gitea gets static git-cred-uds.mjs + useHttpPath + url.*.insteadOf
    gitWithHome(mainRepoDir, ["remote", "set-url", "origin", "git@git.ezcloud.cc:team/demo.git"]);
    const dualOnGitea = await configurator.applyOwnerToWorktree(
      worktreeDir,
      dualMember,
      store.getMemberSecrets("dual"),
    );
    expect(dualOnGitea.applied).toBe(true);
    expect(dualOnGitea.credentialScriptPath).toBe(udsHelperPath);
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "origin"])).toBe(
      "https://git.ezcloud.cc/team/demo.git",
    );
    expect(gitWithHome(worktreeDir, ["remote", "get-url", "--push", "origin"])).toBe(
      "https://git.ezcloud.cc/team/demo.git",
    );
    expect(
      gitWithHome(worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "credential.https://git.ezcloud.cc.useHttpPath",
      ]),
    ).toBe("true");
  });

  it("enforces strict runtime repoSlug and host validation in shared UDS helper templates", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tc-uds-script-check-"));
    try {
      const store = new SecretStore({
        dataDir: path.join(tmpRoot, "data"),
        hostTeaConfigPaths: [],
        hostGtConfigDirs: [],
      });
      const configurator = new GitConfigurator({ secretStore: store });
      const { gitCredUdsPath, giteaCliUdsPath } = configurator.ensureStaticUdsHelpers();

      // git-cred-uds.mjs rejects malformed repo path on strict host before even checking IPC
      const badCred = spawnSync(process.execPath, [gitCredUdsPath, "get"], {
        input: "protocol=https\nhost=git.ezcloud.cc\npath=acme/allowed/../../secret\n\n",
        env: { ...process.env, TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc" },
        encoding: "utf8",
      });
      expect(badCred.status).toBe(1);
      expect(badCred.stderr).toContain("[team-collab/git-cred-uds]");
      expect(badCred.stderr).toContain("INVALID_REPO_SLUG");

      // git-cred-uds.mjs preserves MISSING_SESSION_IPC on valid repo path
      const missingIpcCred = spawnSync(process.execPath, [gitCredUdsPath, "get"], {
        input: "protocol=https\nhost=git.ezcloud.cc\npath=acme/app.git\n\n",
        env: {
          PATH: process.env.PATH ?? "",
          TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc",
        },
        encoding: "utf8",
      });
      expect(missingIpcCred.status).toBe(1);
      expect(missingIpcCred.stderr).toContain("MISSING_SESSION_IPC");

      // gitea-cli-uds.mjs rejects wildcard/traversal --repo and host mismatch
      const badCliRepo = spawnSync(
        process.execPath,
        [giteaCliUdsPath, "gt", "", "", "pr", "list", "--repo", "acme/*"],
        {
          env: { ...process.env, TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc" },
          encoding: "utf8",
        },
      );
      expect(badCliRepo.status).toBe(1);
      expect(badCliRepo.stderr).toContain("[team-collab/gitea-cli-uds]");
      expect(badCliRepo.stderr).toContain("INVALID_REPO_SLUG");

      const hostMismatchCli = spawnSync(
        process.execPath,
        [
          giteaCliUdsPath,
          "gt",
          "",
          "",
          "pr",
          "list",
          "--host",
          "git.ezcloud.cc",
          "--repo",
          "https://other.example.com/acme/app",
        ],
        {
          env: { ...process.env, TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc" },
          encoding: "utf8",
        },
      );
      expect(hostMismatchCli.status).toBe(1);
      expect(hostMismatchCli.stderr).toContain("HOST_NOT_ALLOWED");

      // HIGH-3: empty --repo= / trailing orphan --repo never falls back to GITEA_CLI_REPO
      for (const badArgs of [
        ["pr", "list", "--repo="],
        ["pr", "list", "--repo"],
        ["pr", "list", "--repo", "acme/app", "--repo="],
      ]) {
        const res = spawnSync(process.execPath, [giteaCliUdsPath, "gt", "", "", ...badArgs], {
          env: {
            ...process.env,
            TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc",
            GITEA_CLI_REPO: "acme/app",
          },
          encoding: "utf8",
        });
        expect(res.status, badArgs.join(" ")).toBe(1);
        expect(res.stderr, badArgs.join(" ")).toContain("INVALID_REPO_SLUG");
      }

      // HIGH-3: parseHostSpec rejects plaintext http:// downgrade and non-standard port
      for (const badHost of [
        "http://git.ezcloud.cc",
        "https://git.ezcloud.cc:9999",
        "https://git.ezcloud.cc/evil",
      ]) {
        const res = spawnSync(
          process.execPath,
          [giteaCliUdsPath, "gt", "", "", "pr", "list", "--host", badHost],
          {
            env: { ...process.env, TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc" },
            encoding: "utf8",
          },
        );
        expect(res.status, badHost).toBe(1);
        expect(res.stderr, badHost).toContain("HOST_NOT_ALLOWED");
      }

      // HIGH-3: --host vs --remote conflict rejected
      const remoteRepo = path.join(tmpRoot, "remote-conflict");
      fs.mkdirSync(remoteRepo, { recursive: true });
      execFileSync("git", ["init"], { cwd: remoteRepo });
      execFileSync("git", ["remote", "add", "other", "https://other.ezcloud.cc/acme/app.git"], {
        cwd: remoteRepo,
      });
      const remoteConflict = spawnSync(
        process.execPath,
        [
          giteaCliUdsPath,
          "gt",
          "",
          "",
          "--cwd",
          remoteRepo,
          "--host",
          "git.ezcloud.cc",
          "--remote",
          "other",
          "pr",
          "list",
        ],
        {
          env: {
            ...process.env,
            TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc,other.ezcloud.cc",
          },
          encoding: "utf8",
        },
      );
      expect(remoteConflict.status).toBe(1);
      expect(remoteConflict.stderr).toContain("HOST_NOT_ALLOWED");

      // MEDIUM-3: REPO_SLUG_SEGMENT_RE matches hub-lease-broker (rejects leading dot/dash/underscore)
      for (const badSlug of [".hidden/app", "-bad/app", `${"a".repeat(101)}/app`]) {
        const res = spawnSync(
          process.execPath,
          [giteaCliUdsPath, "gt", "", "", "pr", "list", "--repo", badSlug],
          {
            env: { ...process.env, TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc" },
            encoding: "utf8",
          },
        );
        expect(res.status, badSlug).toBe(1);
        expect(res.stderr, badSlug).toContain("INVALID_REPO_SLUG");
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("locks GITEA_CLI_REPO for gt, ignores it for tea, and enforces 64KB UDS response cap", async () => {
    const tmpRoot = fs.mkdtempSync(path.join("/tmp", "tc-uds-cli-lock-"));
    const sockPath = path.join(tmpRoot, "test.sock");
    const store = new SecretStore({
      dataDir: path.join(tmpRoot, "data"),
      hostTeaConfigPaths: [],
      hostGtConfigDirs: [],
    });
    const configurator = new GitConfigurator({ secretStore: store });
    const { giteaCliUdsPath } = configurator.ensureStaticUdsHelpers();
    const fakeBin = path.join(tmpRoot, "fake-cli.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ repo: process.env.GITEA_CLI_REPO ?? null }));\n`,
      { mode: 0o755 },
    );

    const seenPayloads: Array<Record<string, unknown>> = [];
    let sendOversized = false;
    const srv = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!buf.includes("\n")) return;
        seenPayloads.push(JSON.parse(buf.split("\n")[0]!) as Record<string, unknown>);
        if (sendOversized) {
          socket.write("x".repeat(70 * 1024) + "\n");
        } else {
          socket.write(JSON.stringify({ ok: true, username: "alice", token: "tok_123" }) + "\n");
        }
        socket.end();
      });
    });
    await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
    try {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const execFileAsync = promisify(execFile);

      // gt reads GITEA_CLI_REPO and locks it in child env
      const gtRes = await execFileAsync(
        process.execPath,
        [giteaCliUdsPath, "gt", fakeBin, path.join(tmpRoot, "xdg"), "pr", "list"],
        {
          env: {
            PATH: process.env.PATH ?? "",
            TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc",
            TEAM_COLLAB_CRED_SOCK: sockPath,
            TEAM_COLLAB_CRED_IPC_TOKEN: "ipc_tok",
            GITEA_CLI_REPO: "Acme/App.git",
          },
        },
      );
      expect(JSON.parse(gtRes.stdout)).toEqual({ repo: "acme/app" });
      expect(seenPayloads[0]?.repoSlug).toBe("acme/app");

      // tea ignores GITEA_CLI_REPO (run in tmpRoot without .git so cwd remote doesn't mask it)
      const teaRes = await execFileAsync(
        process.execPath,
        [giteaCliUdsPath, "tea", fakeBin, path.join(tmpRoot, "xdg"), "pr", "list"],
        {
          cwd: tmpRoot,
          env: {
            PATH: process.env.PATH ?? "",
            TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc",
            TEAM_COLLAB_CRED_SOCK: sockPath,
            TEAM_COLLAB_CRED_IPC_TOKEN: "ipc_tok",
            GITEA_CLI_REPO: "acme/app",
          },
        },
      );
      expect(JSON.parse(teaRes.stdout)).toEqual({ repo: null });
      expect(seenPayloads[1]?.repoSlug).toBeUndefined();

      // HIGH-R2-2: --repo / GITEA_CLI_REPO URLs without --host must also pass HTTPS + port whitelist
      for (const [args, envExtra, label] of [
        [["pr", "list", "--repo", "http://git.ezcloud.cc/acme/app"], {}, "repo http downgrade"],
        [["pr", "list", "--repo", "https://git.ezcloud.cc:9999/acme/app"], {}, "repo non-443 port"],
        [
          ["pr", "list"],
          { GITEA_CLI_REPO: "http://git.ezcloud.cc/acme/app" },
          "env http downgrade",
        ],
      ] as Array<[string[], Record<string, string>, string]>) {
        const res = spawnSync(process.execPath, [giteaCliUdsPath, "gt", "", "", ...args], {
          env: {
            PATH: process.env.PATH ?? "",
            TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc",
            ...envExtra,
          },
          encoding: "utf8",
        });
        expect(res.status, label).toBe(1);
        expect(res.stderr, label).toContain("HOST_NOT_ALLOWED");
      }

      // HIGH-R2-2: valid ssh:// remote URL still normalizes cleanly to https://<hostname>
      const fakeUrlBin = path.join(tmpRoot, "fake-url-cli.mjs");
      fs.writeFileSync(
        fakeUrlBin,
        `#!/usr/bin/env node\nprocess.stdout.write(process.env.GITEA_INSTANCE_URL || "");\n`,
        { mode: 0o755 },
      );
      const sshSockPath = path.join(tmpRoot, "ssh-ok.sock");
      const sshSrv = net.createServer((socket) => {
        socket.on("data", () => {
          socket.write(JSON.stringify({ ok: true, username: "alice", token: "tok_ssh" }) + "\n");
          socket.end();
        });
      });
      await new Promise<void>((resolve) => sshSrv.listen(sshSockPath, resolve));
      try {
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        const sshOk = await promisify(execFile)(
          process.execPath,
          [
            giteaCliUdsPath,
            "gt",
            fakeUrlBin,
            path.join(tmpRoot, "xdg"),
            "pr",
            "list",
            "--repo",
            "ssh://git@git.ezcloud.cc/acme/app.git",
          ],
          {
            env: {
              PATH: process.env.PATH ?? "",
              TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc",
              TEAM_COLLAB_CRED_SOCK: sshSockPath,
              TEAM_COLLAB_CRED_IPC_TOKEN: "ipc_tok",
            },
          },
        );
        expect(sshOk.stdout).toBe("https://git.ezcloud.cc");
      } finally {
        await new Promise<void>((resolve) => sshSrv.close(() => resolve()));
      }

      // LOW-1: oversized UDS response > 64KB fails closed with RESPONSE_TOO_LARGE
      sendOversized = true;
      let oversizeErr = "";
      try {
        await execFileAsync(
          process.execPath,
          [giteaCliUdsPath, "gt", fakeBin, path.join(tmpRoot, "xdg"), "pr", "list"],
          {
            env: {
              PATH: process.env.PATH ?? "",
              TEAM_COLLAB_GITEA_STRICT_HOSTS: "git.ezcloud.cc",
              TEAM_COLLAB_CRED_SOCK: sockPath,
              TEAM_COLLAB_CRED_IPC_TOKEN: "ipc_tok",
            },
          },
        );
      } catch (err) {
        oversizeErr = (err as { stderr?: string }).stderr ?? "";
      }
      expect(oversizeErr).toContain("RESPONSE_TOO_LARGE");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
