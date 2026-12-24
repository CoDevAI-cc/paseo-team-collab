import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { stripGiteaAndCredEnv } from "../server/attribution-guard.js";
import { GitConfigurator } from "../server/git-configurator.js";
import {
  cleanupLegacyGiteaWorktrees,
  runLegacyGiteaLocalCleanup,
} from "../server/gitea-legacy-cleanup.js";
import {
  computeGtCredentialFileHash,
  discoverHostAccountsWithSecrets,
} from "../server/host-discovery.js";
import { SecretStore } from "../server/secret-store.js";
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

  it("strips legacy Gitea PATs from secrets.json idempotently, preserves metadata-only Gitea entry (L-5), GitHub, GitLab, SSH keys, and botSecrets with zero secret log leakage", () => {
    const store = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    const giteaLegacyPat = "gta_legacy_super_secret_pat_991122";
    const giteaPlatformPat = "gta_platform_secret_pat_334455";
    const githubPat = "ghp_github_keep_secret_778899";
    const gitlabPat = "glpat_gitlab_keep_secret_665544";
    const botApiKey = "sk-bot-secret-keep-112233";
    const sshKeyPath = path.join(tempRoot, "id_ed25519_shared");
    fs.writeFileSync(sshKeyPath, "PRIVATE_KEY_MATERIAL_SHOULD_NEVER_LOG", { mode: 0o600 });

    // Seed pre-PR-5 roster and legacy secrets.json containing long-lived Gitea PATs directly on disk
    store.upsertMember({
      id: "alice",
      name: "Alice",
      email: "alice@ezcloud.cc",
      giteaUsername: "alice",
      githubUsername: "alice-gh",
      enabled: true,
    });
    store.upsertMember({
      id: "bob",
      name: "Bob",
      email: "bob@ezcloud.cc",
      enabled: true,
    });
    store.upsertMember({
      id: "carol",
      name: "Carol",
      email: "carol@github.example.com",
      gitProvider: "github",
      githubUsername: "carol-gh",
      enabled: true,
    });
    fs.writeFileSync(
      store.secretsPath,
      JSON.stringify(
        {
          version: 1,
          secrets: {
            alice: {
              gitProvider: "gitea",
              httpUsername: "alice",
              giteaToken: giteaLegacyPat,
              giteaUrl: "https://git.ezcloud.cc",
              githubToken: githubPat,
              sshKeyPath,
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
            bob: {
              gitProvider: "gitea",
              httpUsername: "bob",
              giteaToken: giteaPlatformPat,
              giteaUrl: "https://git.corp.local",
              githubToken: githubPat,
              platformCredentials: [
                {
                  id: "gitea-git.corp.local",
                  provider: "gitea",
                  serverUrl: "https://git.corp.local",
                  username: "bob",
                  token: giteaPlatformPat,
                },
                {
                  id: "github-github.com",
                  provider: "github",
                  serverUrl: "https://github.com",
                  username: "bob-gh",
                  token: githubPat,
                },
                {
                  id: "gitlab-gitlab.example.com",
                  provider: "gitlab",
                  serverUrl: "https://gitlab.example.com",
                  username: "bob-gl",
                  token: gitlabPat,
                },
              ],
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
            carol: {
              gitProvider: "github",
              httpUsername: "carol-gh",
              githubToken: githubPat,
              sshKeyPath,
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          },
          botSecrets: {
            openai_key: botApiKey,
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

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

    // Bob (L-5): Gitea platform PAT stripped while metadata-only Gitea entry (serverUrl/username) is preserved alongside GitHub & GitLab
    const bobSecrets = store.getMemberSecrets("bob");
    expect(bobSecrets?.platformCredentials?.map((e) => e.provider)).toEqual([
      "gitea",
      "github",
      "gitlab",
    ]);
    expect(bobSecrets?.platformCredentials?.[0]).toEqual({
      id: "gitea-git.corp.local",
      provider: "gitea",
      serverUrl: "https://git.corp.local",
      username: "bob",
    });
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

  it("refuses symlink traversal outside dataDir during legacy artifact cleanup (H-1)", () => {
    const store = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    const externalRoot = path.join(tempRoot, "external-user-config");
    const externalTeaCfg = path.join(externalRoot, "tea", "config.yml");
    const externalGtCred = path.join(externalRoot, "gitea-cli", "credentials", "foo.json");
    const externalCredScript = path.join(externalRoot, "cred-outside.sh");
    fs.mkdirSync(path.dirname(externalTeaCfg), { recursive: true });
    fs.mkdirSync(path.dirname(externalGtCred), { recursive: true });
    fs.writeFileSync(externalTeaCfg, "logins:\n- name: keep-me\n", { mode: 0o600 });
    fs.writeFileSync(externalGtCred, JSON.stringify({ access_token: "keep-me" }), { mode: 0o600 });
    fs.writeFileSync(externalCredScript, "#!/bin/sh\necho keep-me\n", { mode: 0o700 });

    // Create symlink xdg/linked-member -> externalRoot and bin/cred-linked.sh -> externalCredScript
    fs.mkdirSync(path.join(dataDir, "xdg"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "bin"), { recursive: true });
    fs.symlinkSync(externalRoot, path.join(dataDir, "xdg", "linked-member"));
    fs.symlinkSync(externalCredScript, path.join(dataDir, "bin", "cred-linked.sh"));

    // Also create a real in-dataDir file to confirm normal cleanup still works alongside skipped symlinks
    const realLegacyTea = path.join(dataDir, "xdg", "real-member", "tea", "config.yml");
    fs.mkdirSync(path.dirname(realLegacyTea), { recursive: true });
    fs.writeFileSync(realLegacyTea, "logins: []\n", { mode: 0o600 });

    const result = configurator.cleanupLegacyDataDirArtifacts();
    expect(result.removedTeaConfigFiles).toEqual(["xdg/real-member/tea/config.yml"]);
    expect(result.removedCredScripts).toEqual([]);
    expect(result.removedGtCredentialFiles).toEqual([]);

    // External files behind symlinks MUST remain completely intact
    expect(fs.existsSync(externalTeaCfg)).toBe(true);
    expect(fs.existsSync(externalGtCred)).toBe(true);
    expect(fs.existsSync(externalCredScript)).toBe(true);
    expect(fs.existsSync(realLegacyTea)).toBe(false);
  });

  it("blocks writing Gitea PATs back into secrets.json after migration while allowing GitLab/Generic/GitHub tokens (H-2)", () => {
    const store = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    store.migrateStripLegacyGiteaSecrets();
    expect(store.getGiteaMigrationCompletedAt()).toBeTruthy();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rejectedGiteaPat1 = "gta_writeback_direct_1111";
    const rejectedGiteaPat2 = "gta_writeback_http_2222";
    const rejectedGiteaPat3 = "gta_writeback_platform_3333";
    const keptGithubPat = "ghp_writeback_github_4444";
    const keptGitlabPat = "glpat_writeback_gitlab_5555";
    const keptGenericPat = "gitee_writeback_generic_6666";

    try {
      // 1. Direct giteaToken write for gitea provider -> rejected, metadata preserved
      const aliceRes = store.upsertMember(
        { id: "alice", name: "Alice", email: "alice@ezcloud.cc", enabled: true },
        {
          giteaToken: rejectedGiteaPat1,
          giteaUrl: "https://git.ezcloud.cc",
          githubToken: keptGithubPat,
        },
      );
      expect(aliceRes.credentials.hasGiteaToken).toBe(false);
      expect(aliceRes.credentials.giteaUrl).toBe("https://git.ezcloud.cc");
      expect(aliceRes.credentials.hasGithubToken).toBe(true);
      expect(store.getMemberSecrets("alice")?.giteaToken).toBeUndefined();
      expect(store.getMemberSecrets("alice")?.githubToken).toBe(keptGithubPat);

      // 2. httpToken write for gitea provider -> rejected
      const bobRes = store.upsertMember(
        { id: "bob", name: "Bob", email: "bob@ezcloud.cc", gitProvider: "gitea", enabled: true },
        {
          gitProvider: "gitea",
          httpServerUrl: "https://git.ezcloud.cc",
          httpToken: rejectedGiteaPat2,
        },
      );
      expect(bobRes.credentials.hasGiteaToken).toBe(false);
      expect(bobRes.credentials.hasHttpToken).toBe(false);
      expect(store.getMemberSecrets("bob")?.giteaToken).toBeUndefined();

      // 3. platformCredentials write with gitea + github + gitlab -> only gitea token dropped, metadata kept
      const carolRes = store.upsertMember(
        { id: "carol", name: "Carol", email: "carol@ezcloud.cc", enabled: true },
        {
          platformCredentials: [
            {
              provider: "gitea",
              serverUrl: "https://git.ezcloud.cc",
              username: "carol",
              token: rejectedGiteaPat3,
            },
            {
              provider: "github",
              serverUrl: "https://github.com",
              username: "carol-gh",
              token: keptGithubPat,
            },
            {
              provider: "gitlab",
              serverUrl: "https://gitlab.example.com",
              username: "carol-gl",
              token: keptGitlabPat,
            },
          ],
        },
      );
      expect(carolRes.credentials.platformCredentials.map((c) => c.provider)).toEqual([
        "gitea",
        "github",
        "gitlab",
      ]);
      expect(carolRes.credentials.platformCredentials[0]).toMatchObject({
        provider: "gitea",
        serverUrl: "https://git.ezcloud.cc",
        username: "carol",
        hasToken: false,
        tokenPreview: null,
      });
      expect(carolRes.credentials.platformCredentials[1].tokenPreview).toBe("••••4444");
      expect(carolRes.credentials.platformCredentials[2].tokenPreview).toBe("••••5555");

      // 4. GitLab and Generic single-slot httpToken / giteaToken continue persisting normally
      const daveGl = store.upsertMember(
        { id: "dave", name: "Dave", email: "dave@gitlab.example.com", enabled: true },
        { gitProvider: "gitlab", httpToken: keptGitlabPat },
      );
      expect(daveGl.credentials.httpTokenPreview).toBe("••••5555");
      expect(store.getMemberSecrets("dave")?.giteaToken).toBe(keptGitlabPat);

      const eveGeneric = store.upsertMember(
        { id: "eve", name: "Eve", email: "eve@gitee.example.com", enabled: true },
        {
          gitProvider: "generic",
          httpServerUrl: "https://gitee.com",
          httpToken: keptGenericPat,
        },
      );
      expect(eveGeneric.credentials.httpTokenPreview).toBe("••••6666");
      expect(store.getMemberSecrets("eve")?.giteaToken).toBe(keptGenericPat);

      // Verify raw secrets.json never contains any of the rejected Gitea PATs
      const rawFile = fs.readFileSync(store.secretsPath, "utf8");
      expect(rawFile).not.toContain(rejectedGiteaPat1);
      expect(rawFile).not.toContain(rejectedGiteaPat2);
      expect(rawFile).not.toContain(rejectedGiteaPat3);
      expect(rawFile).toContain(keptGithubPat);
      expect(rawFile).toContain(keptGitlabPat);
      expect(rawFile).toContain(keptGenericPat);

      // Verify console.warn was emitted without leaking any token values
      expect(warnSpy).toHaveBeenCalledTimes(3);
      const warnText = warnSpy.mock.calls.flat().map(String).join("\n");
      expect(warnText).not.toContain(rejectedGiteaPat1);
      expect(warnText).not.toContain(rejectedGiteaPat2);
      expect(warnText).not.toContain(rejectedGiteaPat3);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("cleans legacy Gitea cred-*.sh, pushInsteadOf/insteadOf, and residual Gitea core.sshCommand while preserving GitHub, external custom cred-*.sh (L-1), and mixed legacy+UDS helpers (L-2)", async () => {
    const store = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });

    // 1. Legacy Gitea worktree with cred-alice.sh (inside dataDir/bin), pushInsteadOf, insteadOf, and core.sshCommand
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

    // 2. GitHub-only worktree with custom GitHub helper, external custom cred-gitlab.sh (L-1), custom insteadOf, and GitHub SSH key
    const githubRepo = createRepoWithWorktree(
      tempRoot,
      "github-only",
      "git@github.com:acme/web.git",
    );
    const externalCustomHelper = path.join(tempRoot, "custom-bin", "cred-gitlab.sh");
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
      "credential.https://gitlab.corp.local.helper",
      externalCustomHelper,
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

    // 3. Mixed legacy + PR-4 UDS worktree (L-2): same scoped key has BOTH cred-alice.sh AND git-cred-uds.mjs
    const giteaMixed = createRepoWithWorktree(
      tempRoot,
      "gitea-mixed-uds",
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
      giteaMixed.worktreeDir,
      aliceProfile,
      null,
    );
    expect(applyMigrated.applied).toBe(true);
    // Inject a stale legacy cred-alice.sh entry onto the SAME scoped key alongside git-cred-uds.mjs
    git(giteaMixed.worktreeDir, [
      "config",
      "--worktree",
      "--add",
      "credential.https://git.ezcloud.cc.helper",
      path.join(dataDir, "bin", "cred-alice.sh"),
    ]);

    // Run startup worktree sweep across all 3 worktrees + main checkout (main checkout must be ignored)
    const sweepLogs: string[] = [];
    const sweep = await cleanupLegacyGiteaWorktrees({
      gitConfigurator: configurator,
      listWorkspaces: async () => [
        { id: "ws_1", cwd: giteaLegacy.worktreeDir },
        { id: "ws_2", cwd: githubRepo.worktreeDir },
        { id: "ws_3", cwd: giteaMixed.worktreeDir },
        { id: "ws_4", cwd: giteaLegacy.repoDir }, // main checkout
      ],
      logger: {
        info: (msg) => sweepLogs.push(msg),
        warn: (msg) => sweepLogs.push(msg),
      },
    });

    expect(sweep.scannedCount).toBe(4);
    expect(sweep.processedCount).toBe(4);
    expect(sweep.cleanedCount).toBe(2);
    expect(sweep.failedCount).toBe(0);
    expect(sweepLogs).toHaveLength(1);
    expect(sweepLogs[0]).toContain("scanned=4/4");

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

    // GitHub worktree + external user cred-gitlab.sh (L-1): completely untouched!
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
        "credential.https://gitlab.corp.local.helper",
      ]),
    ).toBe(externalCustomHelper);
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

    // Mixed legacy+UDS worktree (L-2): cred-alice.sh stripped, UDS helper + useHttpPath + url.*.insteadOf preserved!
    const mixedHelpers = git(giteaMixed.worktreeDir, [
      "config",
      "--worktree",
      "--get-all",
      "credential.https://git.ezcloud.cc.helper",
    ]);
    expect(mixedHelpers).toContain("git-cred-uds.mjs");
    expect(mixedHelpers).not.toContain("cred-alice.sh");
    expect(
      git(giteaMixed.worktreeDir, [
        "config",
        "--worktree",
        "--get",
        "credential.https://git.ezcloud.cc.useHttpPath",
      ]),
    ).toBe("true");
    expect(
      git(giteaMixed.worktreeDir, [
        "config",
        "--worktree",
        "--get-all",
        "url.https://git.ezcloud.cc/.insteadOf",
      ]),
    ).toContain("git@git.ezcloud.cc:");

    // applyOwnerToWorktree on GitHub worktree preserves user's custom GitHub helper, external cred-gitlab.sh (L-1), & custom insteadOf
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
        "credential.https://gitlab.corp.local.helper",
      ]),
    ).toBe(externalCustomHelper);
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
        { id: "ws_3", cwd: giteaMixed.worktreeDir },
      ],
      logger: {
        info: (msg) => sweepLogs.push(msg),
        warn: (msg) => sweepLogs.push(msg),
      },
    });
    expect(secondSweep.cleanedCount).toBe(0);
    expect(sweepLogs).toEqual([]);
  });

  it("logs sanitized warning on worktree cleanup failure and reports full target count on early disposal (M-1)", async () => {
    const store = new SecretStore({ dataDir, hostTeaConfigPaths: [] });
    const configurator = new GitConfigurator({ secretStore: store, hostTeaConfigPaths: [] });
    const dirA = path.join(tempRoot, "dir-a");
    const dirB = path.join(tempRoot, "dir-b");
    const dirC = path.join(tempRoot, "dir-c");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(dirC, { recursive: true });

    const spy = vi
      .spyOn(configurator, "cleanupLegacyGiteaWorktree")
      .mockImplementation(async (cwd) => {
        if (cwd === path.resolve(dirA)) {
          throw new Error("simulated failure with secret=gta_never_log_this");
        }
        return {
          cwd,
          cleaned: false,
          removedHelperKeys: [],
          removedInsteadOfKeys: [],
          clearedSshCommand: false,
        };
      });

    const warnings: string[] = [];
    const infos: string[] = [];
    let callCount = 0;
    const summary = await cleanupLegacyGiteaWorktrees({
      gitConfigurator: configurator,
      listWorkspaces: async () => [
        { id: "ws_a", workspaceDirectory: dirA },
        { id: "ws_b", workspaceDirectory: dirB },
        { id: "ws_c", workspaceDirectory: dirC },
      ],
      logger: {
        info: (msg) => infos.push(msg),
        warn: (msg) => warnings.push(msg),
      },
      isDisposed: () => {
        callCount += 1;
        return callCount > 2; // stop before dirC
      },
    });

    spy.mockRestore();
    expect(summary.scannedCount).toBe(3);
    expect(summary.processedCount).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(summary.failedCwds).toEqual([path.resolve(dirA)]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("1 failure(s)");
    expect(warnings[0]).toContain("processed=1/3");
    expect(warnings[0]).toContain(path.resolve(dirA));
    expect(warnings[0]).not.toContain("gta_never_log_this");
    expect(infos).toEqual([]);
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

    const discovered = await discoverHostAccountsWithSecrets({
      homeDir: fakeHome,
      gitGlobalIdentity: { name: "Alice", email: "alice@ezcloud.cc" },
      skipNetworkFetch: true,
    });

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
    seedStore.upsertMember({
      id: "alice",
      name: "Alice",
      email: "alice@ezcloud.cc",
      enabled: true,
    });
    fs.writeFileSync(
      seedStore.secretsPath,
      JSON.stringify(
        {
          version: 1,
          secrets: {
            alice: {
              gitProvider: "gitea",
              giteaToken: legacyPat,
              giteaUrl: "https://git.ezcloud.cc",
              githubToken: ghPat,
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          },
          botSecrets: {},
        },
        null,
        2,
      ),
      { mode: 0o600 },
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
