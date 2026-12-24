import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { GitConfigurator } from "../server/git-configurator.js";
import {
  cleanupLegacyGiteaWorktrees,
  runLegacyGiteaLocalCleanup,
} from "../server/gitea-legacy-cleanup.js";
import {
  computeGtCredentialFileHash,
  discoverHostAccountsWithSecrets,
  resolveGtKeyringTokenAsync,
} from "../server/host-discovery.js";
import { SecretStore } from "../server/secret-store.js";
import { stripGiteaAndCredEnv } from "../server/attribution-guard.js";
import { DEFAULT_TEAM_COLLAB_SETTINGS } from "../shared/settings.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function createRepoWithWorktree(
  root: string,
  name: string,
  originUrl: string,
): { repoDir: string; worktreeDir: string } {
  const repoDir = path.join(root, `${name}-main`);
  const worktreeDir = path.join(root, `${name}-wt`);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Repo Default"]);
  git(repoDir, ["config", "user.email", "default@repo.local"]);
  git(repoDir, ["remote", "add", "origin", originUrl]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n", "utf8");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "initial"]);
  git(repoDir, ["worktree", "add", "-b", `feat/${name}`, worktreeDir]);
  return { repoDir, worktreeDir };
}

describe("PR-5 Legacy Gitea cleanup, SecretStore migration, and host-discovery fallback guard", () => {
  let tempRoot: string;
  let dataDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-pr5-cleanup-"));
    dataDir = path.join(tempRoot, "plugin-data");
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("strips legacy Gitea PATs from secrets.json idempotently while preserving GitHub, GitLab, SSH keys, and botSecrets with zero secret log leakage", () => {
    const store = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    const giteaLegacyPat = "gta_legacy_super_secret_pat_991122";
    const giteaPlatformPat = "gta_platform_secret_pat_334455";
    const githubPat = "ghp_github_keep_secret_778899";
    const gitlabPat = "glpat_gitlab_keep_secret_665544";
    const botApiKey = "sk-bot-secret-keep-112233";
    const sshKeyPath = path.join(tempRoot, "id_ed25519_shared");
    fs.writeFileSync(sshKeyPath, "PRIVATE_KEY_MATERIAL_SHOULD_NEVER_LOG", { mode: 0o600 });

    // Seed flat legacy Gitea + GitHub member, multi-platform Gitea+GitHub+GitLab member, and pure GitHub member
    store.upsertMember(
      {
        id: "alice",
        name: "Alice",
        email: "alice@ezcloud.cc",
        giteaUsername: "alice",
        githubUsername: "alice-gh",
        enabled: true,
      },
      {
        giteaToken: giteaLegacyPat,
        giteaUrl: "https://git.ezcloud.cc",
        githubToken: githubPat,
        sshKeyPath,
      },
    );
    store.upsertMember(
      {
        id: "bob",
        name: "Bob",
        email: "bob@ezcloud.cc",
        enabled: true,
      },
      {
        platformCredentials: [
          {
            provider: "gitea",
            serverUrl: "https://git.corp.local",
            username: "bob",
            token: giteaPlatformPat,
          },
          {
            provider: "github",
            serverUrl: "https://github.com",
            username: "bob-gh",
            token: githubPat,
          },
          {
            provider: "gitlab",
            serverUrl: "https://gitlab.example.com",
            username: "bob-gl",
            token: gitlabPat,
          },
        ],
      },
    );
    store.upsertMember(
      {
        id: "carol",
        name: "Carol",
        email: "carol@github.example.com",
        gitProvider: "github",
        githubUsername: "carol-gh",
        enabled: true,
      },
      {
        gitProvider: "github",
        githubToken: githubPat,
        sshKeyPath,
      },
    );
    store.setBotSecret("openai_key", botApiKey);

    // Seed legacy disk artifacts in temp dataDir
    const legacyCredAlice = path.join(dataDir, "bin", "cred-alice.sh");
    const legacyCredHelper = path.join(dataDir, "bin", "cred-helper.mjs");
    const activeUdsHelper = path.join(dataDir, "bin", "git-cred-uds.mjs");
    const activeCliUds = path.join(dataDir, "bin", "gitea-cli-uds.mjs");
    const legacyGtCred = path.join(dataDir, "xdg", "alice", "gitea-cli", "credentials", "abc.json");
    const legacyGtCfg = path.join(dataDir, "xdg", "alice", "gitea-cli", "config.yml");
    const legacyGtHosts = path.join(dataDir, "xdg", "alice", "gitea-cli", "hosts.yml");
    const legacyTeaCfg = path.join(dataDir, "xdg", "bob", "tea", "config.yml");

    for (const p of [
      legacyCredAlice,
      legacyCredHelper,
      activeUdsHelper,
      activeCliUds,
      legacyGtCred,
      legacyGtCfg,
      legacyGtHosts,
      legacyTeaCfg,
    ]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
    }
    fs.writeFileSync(legacyCredAlice, `#!/bin/sh\necho ${giteaLegacyPat}\n`, { mode: 0o700 });
    fs.writeFileSync(legacyCredHelper, "// legacy helper\n", { mode: 0o700 });
    fs.writeFileSync(activeUdsHelper, "// active uds helper\n", { mode: 0o700 });
    fs.writeFileSync(activeCliUds, "// active cli uds\n", { mode: 0o700 });
    fs.writeFileSync(legacyGtCred, JSON.stringify({ access_token: giteaLegacyPat }), {
      mode: 0o600,
    });
    fs.writeFileSync(legacyGtCfg, 'version: "1"\n', { mode: 0o600 });
    fs.writeFileSync(legacyGtHosts, "hosts:\n  https://git.ezcloud.cc:\n", { mode: 0o600 });
    fs.writeFileSync(legacyTeaCfg, `logins:\n- token: ${giteaPlatformPat}\n`, { mode: 0o600 });

    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });
    const logs: string[] = [];
    const logger = {
      info: (msg: string) => logs.push(msg),
      warn: (msg: string) => logs.push(msg),
    };

    // First run: strips Gitea PATs, removes legacy files, logs actionable sanitized migration summary
    const first = runLegacyGiteaLocalCleanup({
      secretStore: store,
      gitConfigurator: configurator,
      logger,
    });

    expect(first.secretsMigration.alreadyCompleted).toBe(false);
    expect(first.secretsMigration.migratedMemberIds).toEqual(["alice", "bob"]);
    expect(first.secretsMigration.strippedGiteaTokenCount).toBe(1);
    expect(first.secretsMigration.strippedPlatformEntryCount).toBe(1);
    expect(first.secretsMigration.preservedGithubMembers).toEqual(["alice", "bob", "carol"]);
    expect(first.secretsMigration.detectedGiteaHosts).toEqual(["git.corp.local", "git.ezcloud.cc"]);
    expect(first.dataDirCleanup.removedCredScripts).toEqual([
      "bin/cred-alice.sh",
      "bin/cred-helper.mjs",
    ]);
    expect(first.dataDirCleanup.removedGtCredentialFiles).toEqual([
      "xdg/alice/gitea-cli/credentials/abc.json",
    ]);
    expect(first.dataDirCleanup.removedGtConfigFiles).toEqual([
      "xdg/alice/gitea-cli/config.yml",
      "xdg/alice/gitea-cli/hosts.yml",
    ]);
    expect(first.dataDirCleanup.removedTeaConfigFiles).toEqual(["xdg/bob/tea/config.yml"]);

    // Verify secrets.json contents and 0600 permissions
    expect(fs.statSync(store.secretsPath).mode & 0o777).toBe(0o600);
    const rawSecrets = JSON.parse(fs.readFileSync(store.secretsPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(typeof rawSecrets.giteaMigrationCompletedAt).toBe("string");
    expect(store.getGiteaMigrationCompletedAt()).toBe(rawSecrets.giteaMigrationCompletedAt);

    // Alice: Gitea PAT stripped, GitHub PAT + SSH key + giteaUrl hint preserved
    const aliceSecrets = store.getMemberSecrets("alice");
    expect(aliceSecrets?.giteaToken).toBeUndefined();
    expect(aliceSecrets?.githubToken).toBe(githubPat);
    expect(aliceSecrets?.sshKeyPath).toBe(sshKeyPath);
    expect(aliceSecrets?.giteaUrl).toBe("https://git.ezcloud.cc");

    // Bob: Gitea platform PAT stripped, GitHub & GitLab platform PATs preserved
    const bobSecrets = store.getMemberSecrets("bob");
    expect(bobSecrets?.platformCredentials?.map((e) => e.provider)).toEqual(["github", "gitlab"]);
    expect(bobSecrets?.githubToken).toBe(githubPat);
    expect(bobSecrets?.giteaToken).toBe(gitlabPat); // legacy non-GitHub mirror keeps GitLab token

    // Carol & botSecrets completely untouched
    expect(store.getMemberSecrets("carol")?.githubToken).toBe(githubPat);
    expect(store.getBotSecret("openai_key")).toBe(botApiKey);

    // Marker survives subsequent botSecret mutations
    store.setBotSecret("second_key", "val-2");
    expect(store.getGiteaMigrationCompletedAt()).toBe(rawSecrets.giteaMigrationCompletedAt);
    store.deleteBotSecret("second_key");
    expect(store.getGiteaMigrationCompletedAt()).toBe(rawSecrets.giteaMigrationCompletedAt);

    // Legacy files removed, active UDS helpers preserved
    expect(fs.existsSync(legacyCredAlice)).toBe(false);
    expect(fs.existsSync(legacyCredHelper)).toBe(false);
    expect(fs.existsSync(legacyGtCred)).toBe(false);
    expect(fs.existsSync(legacyGtCfg)).toBe(false);
    expect(fs.existsSync(legacyGtHosts)).toBe(false);
    expect(fs.existsSync(legacyTeaCfg)).toBe(false);
    expect(fs.existsSync(activeUdsHelper)).toBe(true);
    expect(fs.existsSync(activeCliUds)).toBe(true);

    // Logs contain migration instructions and ZERO plaintext secrets/keys
    const combinedLogs = logs.join("\n");
    expect(combinedLogs).toContain("#/account?tab=git-pats");
    expect(combinedLogs).toContain("kind='git'");
    expect(combinedLogs).toContain("hubUserId");
    for (const secret of [
      giteaLegacyPat,
      giteaPlatformPat,
      githubPat,
      gitlabPat,
      botApiKey,
      "PRIVATE_KEY_MATERIAL_SHOULD_NEVER_LOG",
    ]) {
      expect(combinedLogs).not.toContain(secret);
    }

    // Second run: strictly idempotent, no duplicate log spam
    logs.length = 0;
    const second = runLegacyGiteaLocalCleanup({
      secretStore: store,
      gitConfigurator: configurator,
      logger,
    });
    expect(second.secretsMigration.alreadyCompleted).toBe(true);
    expect(second.secretsMigration.migratedMemberIds).toEqual([]);
    expect(second.dataDirCleanup.totalRemoved).toBe(0);
    expect(logs).toEqual([]);
  });

  it("cleans legacy Gitea cred-*.sh, pushInsteadOf/insteadOf, and residual Gitea core.sshCommand while preserving GitHub and migrated PR-4 UDS worktrees", async () => {
    const store = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    // 1. Legacy Gitea worktree with cred-alice.sh, pushInsteadOf, insteadOf (mixed case), and core.sshCommand
    const giteaLegacy = createRepoWithWorktree(
      tempRoot,
      "gitea-legacy",
      "git@git.ezcloud.cc:team/demo.git",
    );
    git(giteaLegacy.worktreeDir, ["config", "extensions.worktreeConfig", "true"]);
    git(giteaLegacy.worktreeDir, [
      "config",
      "--worktree",
      "--replace-all",
      "credential.https://git.ezcloud.cc.helper",
      "",
    ]);
    git(giteaLegacy.worktreeDir, [
      "config",
      "--worktree",
      "--add",
      "credential.https://git.ezcloud.cc.helper",
      path.join(dataDir, "bin", "cred-alice.sh"),
    ]);
    git(giteaLegacy.worktreeDir, [
      "config",
      "--worktree",
      "url.https://git.ezcloud.cc/.pushInsteadOf",
      "git@git.ezcloud.cc:",
    ]);
    git(giteaLegacy.worktreeDir, [
      "config",
      "--worktree",
      "url.https://git.ezcloud.cc/.insteadOf",
      "ssh://git@git.ezcloud.cc/",
    ]);
    git(giteaLegacy.worktreeDir, [
      "config",
      "--worktree",
      "core.sshCommand",
      "ssh -i /tmp/id_gitea_legacy -o IdentitiesOnly=yes",
    ]);

    // 2. GitHub-only worktree with custom GitHub helper, custom insteadOf, and GitHub SSH key
    const githubRepo = createRepoWithWorktree(
      tempRoot,
      "github-only",
      "git@github.com:acme/web.git",
    );
    git(githubRepo.worktreeDir, ["config", "extensions.worktreeConfig", "true"]);
    git(githubRepo.worktreeDir, [
      "config",
      "--worktree",
      "credential.https://github.com.helper",
      "/usr/local/bin/custom-gh-cred-helper",
    ]);
    git(githubRepo.worktreeDir, [
      "config",
      "--worktree",
      "url.https://github.com/.insteadOf",
      "gh:",
    ]);
    git(githubRepo.worktreeDir, [
      "config",
      "--worktree",
      "core.sshCommand",
      "ssh -i /tmp/id_github_keep -o IdentitiesOnly=yes",
    ]);

    // 3. Already-migrated PR-4 Gitea UDS worktree (must NOT have its UDS helper or insteadOf wiped!)
    const giteaMigrated = createRepoWithWorktree(
      tempRoot,
      "gitea-uds",
      "git@git.ezcloud.cc:team/migrated.git",
    );
    const aliceProfile = {
      id: "alice",
      name: "Alice",
      email: "alice@ezcloud.cc",
      hubUserId: 101,
      enabled: true,
    };
    const applyMigrated = await configurator.applyOwnerToWorktree(
      giteaMigrated.worktreeDir,
      aliceProfile,
      null,
    );
    expect(applyMigrated.applied).toBe(true);

    // Run startup worktree sweep across all 3 worktrees + main checkout (main checkout must be ignored)
    const sweepLogs: string[] = [];
    const sweep = await cleanupLegacyGiteaWorktrees({
      gitConfigurator: configurator,
      listWorkspaces: async () => [
        { id: "ws_1", cwd: giteaLegacy.worktreeDir },
        { id: "ws_2", cwd: githubRepo.worktreeDir },
        { id: "ws_3", cwd: giteaMigrated.worktreeDir },
        { id: "ws_4", cwd: giteaLegacy.repoDir }, // main checkout
      ],
      logger: {
        info: (msg) => sweepLogs.push(msg),
        warn: (msg) => sweepLogs.push(msg),
      },
    });

    expect(sweep.cleanedCount).toBe(1);
    expect(sweep.failedCount).toBe(0);
    expect(sweepLogs).toHaveLength(1);

    // Legacy Gitea worktree: cred-alice.sh, pushInsteadOf, insteadOf, and core.sshCommand are all cleared
    expect(() =>
      git(giteaLegacy.worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "credential.https://git.ezcloud.cc.helper",
      ]),
    ).toThrow();
    expect(() =>
      git(giteaLegacy.worktreeDir, [
        "config",
        "--worktree",
        "--get-regexp",
        "^url\\..*\\.(pushinsteadof|insteadof)$",
      ]),
    ).toThrow();
    expect(() =>
      git(giteaLegacy.worktreeDir, ["config", "--worktree", "--get", "core.sshCommand"]),
    ).toThrow();

    // GitHub worktree: completely untouched!
    expect(
      git(githubRepo.worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "credential.https://github.com.helper",
      ]),
    ).toBe("/usr/local/bin/custom-gh-cred-helper");
    expect(
      git(githubRepo.worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "url.https://github.com/.insteadOf",
      ]),
    ).toBe("gh:");
    expect(git(githubRepo.worktreeDir, ["config", "--worktree", "--get", "core.sshCommand"])).toBe(
      "ssh -i /tmp/id_github_keep -o IdentitiesOnly=yes",
    );

    // Migrated PR-4 UDS worktree: preserved intact!
    expect(
      git(giteaMigrated.worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "credential.https://git.ezcloud.cc.helper",
      ]),
    ).toContain("git-cred-uds.mjs");
    expect(
      git(giteaMigrated.worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "url.https://git.ezcloud.cc/.insteadOf",
      ]),
    ).toContain("git@git.ezcloud.cc:");

    // applyOwnerToWorktree on GitHub worktree preserves user's custom GitHub helper & custom insteadOf
    // while cleaning any legacy Gitea rules seeded in the same worktree
    git(githubRepo.worktreeDir, [
      "config",
      "--worktree",
      "credential.https://git.ezcloud.cc.helper",
      path.join(dataDir, "bin", "cred-alice.sh"),
    ]);
    git(githubRepo.worktreeDir, [
      "config",
      "--worktree",
      "url.https://git.ezcloud.cc/.pushInsteadOf",
      "git@git.ezcloud.cc:",
    ]);
    const ghApply = await configurator.applyOwnerToWorktree(
      githubRepo.worktreeDir,
      aliceProfile,
      null,
    );
    expect(ghApply.applied).toBe(true);
    expect(() =>
      git(githubRepo.worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "credential.https://git.ezcloud.cc.helper",
      ]),
    ).toThrow();
    expect(() =>
      git(githubRepo.worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "url.https://git.ezcloud.cc/.pushInsteadOf",
      ]),
    ).toThrow();
    expect(
      git(githubRepo.worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "credential.https://github.com.helper",
      ]),
    ).toBe("/usr/local/bin/custom-gh-cred-helper");
    expect(
      git(githubRepo.worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "url.https://github.com/.insteadOf",
      ]),
    ).toBe("gh:");

    // Also verify residual Gitea GIT_SSH_COMMAND env stripping
    const env: Record<string, string> = {
      GITEA_TOKEN: "gta_leaked_env_token",
      GIT_SSH_COMMAND: "ssh -i /tmp/id_gitea_legacy",
      GH_TOKEN: "gho_keep_github_token",
      PATH: `${path.join(dataDir, "shims", "alice")}${path.delimiter}/usr/bin`,
    };
    stripGiteaAndCredEnv(env, dataDir, { stripGitSshCommand: true });
    expect(env.GITEA_TOKEN).toBeUndefined();
    expect(env.GIT_SSH_COMMAND).toBeUndefined();
    expect(env.GH_TOKEN).toBe("gho_keep_github_token");
    expect(env.PATH).toBe("/usr/bin");

    // Second sweep is strictly idempotent with zero additional logs
    sweepLogs.length = 0;
    const secondSweep = await cleanupLegacyGiteaWorktrees({
      gitConfigurator: configurator,
      listWorkspaces: async () => [
        { id: "ws_1", cwd: giteaLegacy.worktreeDir },
        { id: "ws_2", cwd: githubRepo.worktreeDir },
        { id: "ws_3", cwd: giteaMigrated.worktreeDir },
      ],
      logger: {
        info: (msg) => sweepLogs.push(msg),
        warn: (msg) => sweepLogs.push(msg),
      },
    });
    expect(secondSweep.cleanedCount).toBe(0);
    expect(sweepLogs).toEqual([]);
  });

  it("blocks host-discovery global Gitea keyring/file/YAML token fallback while keeping GitHub gh discovery intact", async () => {
    const fakeHome = path.join(tempRoot, "fake-home");
    const gtConfigDir = path.join(fakeHome, ".config", "gitea-cli");
    const gtCredDir = path.join(gtConfigDir, "credentials");
    const teaDir = path.join(fakeHome, ".config", "tea");
    const ghDir = path.join(fakeHome, ".config", "gh");
    fs.mkdirSync(gtCredDir, { recursive: true });
    fs.mkdirSync(teaDir, { recursive: true });
    fs.mkdirSync(ghDir, { recursive: true });

    const giteaHost = "https://git.ezcloud.cc";
    const filePat = "gta_host_file_pat_should_be_blocked_1111";
    const teaPat = "gta_host_tea_pat_should_be_blocked_2222";
    const keyringPat = "gta_host_keyring_pat_should_be_blocked_3333";
    const ghPat = "gho_host_github_pat_should_remain_4444";

    const hash = computeGtCredentialFileHash(giteaHost, "alice");
    fs.writeFileSync(
      path.join(gtCredDir, `${hash}.json`),
      JSON.stringify({ access_token: filePat }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(gtConfigDir, "config.yml"),
      ['version: "1"', `default_host: ${giteaHost}`, ""].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(gtConfigDir, "hosts.yml"),
      [
        'version: "1"',
        "hosts:",
        `  ${giteaHost}:`,
        "    user: alice",
        "    users:",
        "      alice:",
        "        auth_method: token",
        "        credential_store: file",
        "      bob:",
        "        auth_method: token",
        "        credential_store: keyring",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(teaDir, "config.yml"),
      [
        "logins:",
        "- name: ezcloud-tea",
        `  url: ${giteaHost}`,
        `  token: ${teaPat}`,
        "  default: true",
        "  user: carol",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(ghDir, "hosts.yml"),
      ["github.com:", "  user: alice-gh", `  oauth_token: ${ghPat}`, "  git_protocol: https"].join(
        "\n",
      ),
      "utf8",
    );

    const readGtSpy = vi.fn(async () => keyringPat);
    const directKeyring = await resolveGtKeyringTokenAsync({
      configDir: gtConfigDir,
      hostUrl: giteaHost,
      username: "bob",
      readGtTokenAsync: readGtSpy,
    });
    expect(directKeyring).toBeNull();
    expect(readGtSpy).not.toHaveBeenCalled();

    const discovered = await discoverHostAccountsWithSecrets({
      homeDir: fakeHome,
      readGtTokenAsync: readGtSpy,
      gitGlobalIdentity: { name: "Alice", email: "alice@ezcloud.cc" },
      skipNetworkFetch: true,
    });

    expect(readGtSpy).not.toHaveBeenCalled();

    // Non-sensitive Gitea accounts still display metadata, with ZERO token fallback
    const giteaItems = discovered.filter((d) => d.publicAccount.gitProvider === "gitea");
    expect(giteaItems.map((d) => d.publicAccount.giteaUsername).sort()).toEqual([
      "alice",
      "bob",
      "carol",
    ]);
    for (const item of giteaItems) {
      expect(item.rawToken).toBeNull();
      expect(item.publicAccount.hasToken).toBe(false);
      expect(item.publicAccount.tokenPreview).toBeNull();
    }

    // GitHub gh discovery continues working unaffected
    const ghItem = discovered.find((d) => d.publicAccount.source === "gh");
    expect(ghItem).toBeDefined();
    expect(ghItem?.rawToken).toBe(ghPat);
    expect(ghItem?.publicAccount).toMatchObject({
      source: "gh",
      gitProvider: "github",
      giteaUsername: "alice-gh",
      hasToken: true,
      tokenPreview: "••••4444",
    });

    const serializedPublic = JSON.stringify(discovered.map((d) => d.publicAccount));
    expect(serializedPublic).not.toContain(filePat);
    expect(serializedPublic).not.toContain(teaPat);
    expect(serializedPublic).not.toContain(keyringPat);
    expect(serializedPublic).not.toContain(ghPat);
  });

  it("runs local migration and active worktree cleanup automatically on plugin startup (index.server.ts)", async () => {
    const giteaLegacy = createRepoWithWorktree(
      tempRoot,
      "startup-gitea",
      "git@git.ezcloud.cc:team/startup-demo.git",
    );
    git(giteaLegacy.worktreeDir, ["config", "extensions.worktreeConfig", "true"]);
    git(giteaLegacy.worktreeDir, [
      "config",
      "--worktree",
      "credential.https://git.ezcloud.cc.helper",
      path.join(dataDir, "bin", "cred-alice.sh"),
    ]);
    git(giteaLegacy.worktreeDir, [
      "config",
      "--worktree",
      "url.https://git.ezcloud.cc/.pushInsteadOf",
      "git@git.ezcloud.cc:",
    ]);

    // Pre-seed legacy secrets.json and cred-alice.sh inside temporary dataDir
    const seedStore = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    const legacyPat = "gta_startup_secret_pat_556677";
    const ghPat = "ghp_startup_github_pat_889900";
    seedStore.upsertMember(
      { id: "alice", name: "Alice", email: "alice@ezcloud.cc", enabled: true },
      { giteaToken: legacyPat, giteaUrl: "https://git.ezcloud.cc", githubToken: ghPat },
    );
    const credScript = path.join(dataDir, "bin", "cred-alice.sh");
    fs.mkdirSync(path.dirname(credScript), { recursive: true });
    fs.writeFileSync(credScript, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const fakePaseo = {
      workspaces: {
        list: vi.fn(async () => ({
          entries: [{ id: "ws_startup", workspaceDirectory: giteaLegacy.worktreeDir }],
          pageInfo: { hasMore: false },
        })),
      },
    };
    const fakeServer = {
      paseo: fakePaseo,
      registerSettings: () => ({
        subscribe: () => () => {},
        read: async () => ({ status: "ready" as const, values: DEFAULT_TEAM_COLLAB_SETTINGS }),
      }),
      handle: () => {},
      addHook: () => () => {},
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer, {
      dataDir,
      hostDiscovery: {
        hostTeaConfigPaths: [],
        hostGtConfigDirs: [],
        hostGlabConfigPaths: [],
        hostGhConfigPaths: [],
        skipNetworkFetch: true,
        gitGlobalIdentity: { name: null, email: null },
      },
    });

    try {
      await vi.waitFor(
        () => {
          expect(fs.existsSync(credScript)).toBe(false);
          const raw = JSON.parse(fs.readFileSync(path.join(dataDir, "secrets.json"), "utf8"));
          expect(raw.giteaMigrationCompletedAt).toBeTruthy();
          expect(raw.secrets.alice.giteaToken).toBeUndefined();
          expect(raw.secrets.alice.githubToken).toBe(ghPat);
          expect(() =>
            git(giteaLegacy.worktreeDir, [
              "config",
              "--worktree",
              "--get-all",
              "credential.https://git.ezcloud.cc.helper",
            ]),
          ).toThrow();
        },
        { timeout: 5000 },
      );

      // Verify zero plaintext secret leaked to console logs
      const allLogged = [
        ...warnSpy.mock.calls.flat().map(String),
        ...infoSpy.mock.calls.flat().map(String),
      ].join("\n");
      expect(allLogged).not.toContain(legacyPat);
      expect(allLogged).not.toContain(ghPat);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      if (typeof cleanup === "function") {
        await cleanup();
      }
    }
  });
});
