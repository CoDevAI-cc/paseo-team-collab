import { describe, expect, it } from "vitest";
import {
  buildForgeSearchTokens,
  extractActiveServicePorts,
  extractPrNumberFromUrl,
  extractRemoteRepoIdentity,
  extractWorkspaceChangeRequest,
  extractWorkspaceLinkedIssues,
  matchesWorkspaceGitRemote,
  parseCanonicalPrUrl,
  resolveForgeKind,
  resolveRepositoryWebBaseUrl,
} from "../shared/forge-links.js";

describe("shared/forge-links — zero-subprocess multi-forge PR/MR, #Issue & service port parser", () => {
  it("parses self-hosted HTTP Gitea with custom port, conflicting PR, failing CI, and branch issue link", () => {
    const remoteUrl = "http://gitea.local:3000/acme/auth.git";
    const forgeWeb = { host: "gitea.local" };

    expect(resolveForgeKind({ forge: "gitea", forgeWeb, remoteUrl })).toBe("gitea");
    expect(resolveRepositoryWebBaseUrl({ forge: "gitea", forgeWeb, remoteUrl })).toBe(
      "http://gitea.local:3000/acme/auth",
    );

    const cr = extractWorkspaceChangeRequest({
      forge: "gitea",
      forgeWeb,
      remoteUrl,
      pullRequest: {
        number: 45,
        url: "http://gitea.local:3000/acme/auth/pulls/45",
        title: "Fix token refresh race",
        state: "OPEN",
        isMerged: false,
        isDraft: false,
        mergeable: "CONFLICTING",
        checksStatus: "failure",
        reviewDecision: "changes_requested",
      },
    });

    expect(cr).toEqual({
      forgeKind: "gitea",
      number: 45,
      url: "http://gitea.local:3000/acme/auth/pulls/45",
      title: "Fix token refresh race",
      state: "open",
      checksStatus: "failure",
      reviewDecision: "changes_requested",
      hasConflict: true,
      isAuthoritative: true,
    });

    const issues = extractWorkspaceLinkedIssues({
      title: "Auth refresh #45",
      branch: "fix/issue-128-auth",
      forge: "gitea",
      forgeWeb,
      remoteUrl,
      changeRequest: cr,
    });

    // #45 is deduplicated against active Gitea PR #45; #128 is linked on HTTP + port 3000
    expect(issues).toEqual([
      {
        kind: "issue",
        number: 128,
        label: "#128",
        url: "http://gitea.local:3000/acme/auth/issues/128",
      },
    ]);

    const tokens = buildForgeSearchTokens(cr, issues);
    expect(tokens).toContain("#45");
    expect(tokens).toContain("45");
    expect(tokens).toContain("acme/auth#45");
    expect(tokens).toContain("#128");
    expect(tokens).toContain("128");
    expect(tokens).toContain("acme/auth#128");
  });

  it("classifies Gitea WIP/Draft PRs as draft and suppresses false-positive CONFLICTING status from Gitea mergeable=false", () => {
    const remoteUrl = "http://gitea.local:3000/acme/auth.git";
    const forgeWeb = { host: "gitea.local" };

    // Older daemon sends state=open, isDraft=false, mergeable=CONFLICTING for a Gitea WIP PR
    const wipCr = extractWorkspaceChangeRequest({
      forge: "gitea",
      forgeWeb,
      remoteUrl,
      pullRequest: {
        number: 52,
        url: "http://gitea.local:3000/acme/auth/pulls/52",
        title: "WIP: Refactor sidebar",
        state: "open",
        isMerged: false,
        isDraft: false,
        mergeable: "CONFLICTING",
        checksStatus: "success",
      },
    });
    expect(wipCr).toMatchObject({
      forgeKind: "gitea",
      number: 52,
      state: "draft",
      hasConflict: false,
      isAuthoritative: true,
    });

    // [WIP] prefix and Draft: prefix are also classified as draft
    const bracketWipCr = extractWorkspaceChangeRequest({
      forge: "gitea",
      forgeWeb,
      remoteUrl,
      pullRequest: {
        number: 53,
        url: "http://gitea.local:3000/acme/auth/pulls/53",
        title: "[WIP] Add icon picker",
        state: "open",
        isDraft: false,
        mergeable: "CONFLICTING",
      },
    });
    expect(bracketWipCr?.state).toBe("draft");
    expect(bracketWipCr?.hasConflict).toBe(false);

    // Explicit isDraft=true on Gitea also suppresses false-positive CONFLICTING
    const explicitDraftGitea = extractWorkspaceChangeRequest({
      forge: "gitea",
      forgeWeb,
      remoteUrl,
      pullRequest: {
        number: 54,
        url: "http://gitea.local:3000/acme/auth/pulls/54",
        title: "Refactor auth handler",
        state: "open",
        isDraft: true,
        mergeable: "CONFLICTING",
      },
    });
    expect(explicitDraftGitea?.state).toBe("draft");
    expect(explicitDraftGitea?.hasConflict).toBe(false);

    // Non-WIP word like "Drafting" or "wipe" must NOT be misclassified as draft
    const normalOpenGitea = extractWorkspaceChangeRequest({
      forge: "gitea",
      forgeWeb,
      remoteUrl,
      pullRequest: {
        number: 55,
        url: "http://gitea.local:3000/acme/auth/pulls/55",
        title: "Drafting new cache wipe strategy",
        state: "open",
        isDraft: false,
        mergeable: "CONFLICTING",
      },
    });
    expect(normalOpenGitea?.state).toBe("open");
    expect(normalOpenGitea?.hasConflict).toBe(true);

    // GitHub draft PR with real Git conflict still preserves hasConflict=true
    const githubDraftConflict = extractWorkspaceChangeRequest({
      forge: "github",
      pullRequest: {
        number: 56,
        url: "https://github.com/getpaseo/paseo/pull/56",
        title: "Draft: Real conflict on GitHub",
        state: "open",
        isDraft: true,
        mergeable: "CONFLICTING",
      },
    });
    expect(githubDraftConflict?.state).toBe("draft");
    expect(githubDraftConflict?.hasConflict).toBe(true);
  });

  it("normalizes GitHub PR states, falls back to URL PR number and checks array, and honors fork referenceRepository", () => {
    expect(extractPrNumberFromUrl("https://github.com/octo/paseo/pull/312")).toBe(312);
    expect(extractPrNumberFromUrl("http://gitea.local:3000/acme/repo/pulls/77/files")).toBe(77);
    expect(
      extractPrNumberFromUrl("https://gitlab.com/group/sub/repo/-/merge_requests/89#note_1"),
    ).toBe(89);
    expect(extractPrNumberFromUrl("https://github.com/octo/paseo/issues/12")).toBeNull();

    const remoteUrl = "ssh://git@ssh.github.com:443/contributor/paseo.git";
    const forgeWeb = {
      host: "github.com",
      referenceRepository: "getpaseo/paseo",
    };

    // SSH port 443 / 2222 must NOT leak into https web URL, and referenceRepository wins for issues
    expect(resolveRepositoryWebBaseUrl({ forge: "github", forgeWeb, remoteUrl })).toBe(
      "https://github.com/getpaseo/paseo",
    );

    const draftCr = extractWorkspaceChangeRequest({
      forge: "github",
      forgeWeb,
      remoteUrl,
      pullRequest: {
        url: "https://github.com/getpaseo/paseo/pull/312",
        title: "WIP organizer",
        state: "open",
        isMerged: false,
        isDraft: true,
        mergeable: "MERGEABLE",
        checks: [
          { name: "typecheck", status: "success", url: null },
          { name: "vitest", status: "pending", url: null },
        ],
        reviewDecision: "approved",
      },
    });
    expect(draftCr).toEqual({
      forgeKind: "github",
      number: 312,
      url: "https://github.com/getpaseo/paseo/pull/312",
      title: "WIP organizer",
      state: "draft",
      checksStatus: "pending",
      reviewDecision: "approved",
      hasConflict: false,
      isAuthoritative: true,
    });

    const mergedByFlag = extractWorkspaceChangeRequest({
      pullRequest: {
        number: 19,
        url: "https://github.com/getpaseo/paseo/pull/19",
        title: "Shipped",
        state: "closed",
        isMerged: true,
      },
    });
    expect(mergedByFlag?.state).toBe("merged");

    const closedCr = extractWorkspaceChangeRequest({
      pullRequest: {
        number: 20,
        url: "https://github.com/getpaseo/paseo/pull/20",
        title: "Abandoned",
        state: "Closed",
        isMerged: false,
        isDraft: true,
      },
    });
    expect(closedCr?.state).toBe("closed");

    const issues = extractWorkspaceLinkedIssues({
      title: "Implement sidebar (#501) and #312",
      branch: "feat/501-sidebar",
      forge: "github",
      forgeWeb,
      remoteUrl,
      changeRequest: draftCr,
    });
    expect(issues).toEqual([
      {
        kind: "issue",
        number: 501,
        label: "#501",
        url: "https://github.com/getpaseo/paseo/issues/501",
      },
    ]);
  });

  it("supports GitLab subgroups, /-/issues/<n> and /-/merge_requests/<n> links, and keeps #45 distinct from MR !45", () => {
    const remoteUrl = "https://gitlab.internal:8443/platform/core/gateway.git";
    const cr = extractWorkspaceChangeRequest({
      forge: "gitlab",
      remoteUrl,
      pullRequest: {
        number: 45,
        url: "https://gitlab.internal:8443/platform/core/gateway/-/merge_requests/45",
        title: "Resolve #45 and follow up !99",
        state: "MERGED",
        isMerged: false,
        checksStatus: "success",
      },
    });

    expect(cr?.forgeKind).toBe("gitlab");
    expect(cr?.state).toBe("merged");

    const linked = extractWorkspaceLinkedIssues({
      title: "Resolve #45 and follow up !99 (!45)",
      branch: "fix/bug-45-gateway",
      forge: "gitlab",
      remoteUrl,
      changeRequest: cr,
    });

    // !45 is deduplicated against active MR 45, while GitLab issue #45 and sibling MR !99 are retained
    expect(linked).toEqual([
      {
        kind: "issue",
        number: 45,
        label: "#45",
        url: "https://gitlab.internal:8443/platform/core/gateway/-/issues/45",
      },
      {
        kind: "mr",
        number: 99,
        label: "!99",
        url: "https://gitlab.internal:8443/platform/core/gateway/-/merge_requests/99",
      },
    ]);

    const tokens = buildForgeSearchTokens(cr, linked);
    expect(tokens).toContain("!45");
    expect(tokens).toContain("platform/core/gateway!45");
    expect(tokens).toContain("!99");
    expect(tokens).toContain("platform/core/gateway#45");
  });

  it("marks fallback handoff/usage PR URLs as non-authoritative with unknown state and rejects unrelated repository fallback URLs", () => {
    const fallbackCr = extractWorkspaceChangeRequest({
      forge: "forgejo",
      pullRequest: null,
      fallbackPrUrl: "https://codeberg.org/team/app/pulls/88",
    });

    expect(fallbackCr).toEqual({
      forgeKind: "gitea",
      number: 88,
      url: "https://codeberg.org/team/app/pulls/88",
      title: null,
      state: "unknown",
      checksStatus: "none",
      reviewDecision: null,
      hasConflict: false,
      isAuthoritative: false,
    });

    // Unrelated host fallback URL inside a known github.com/goodideal/paseo repo is ignored
    expect(
      extractWorkspaceChangeRequest({
        forge: "github",
        remoteUrl: "git@github.com:goodideal/paseo.git",
        pullRequest: null,
        fallbackPrUrl: "https://git.team.local/org/app/pulls/128",
      }),
    ).toBeNull();

    // Same host but different owner/repo or prefix-spoofed repo name is also ignored
    expect(
      extractWorkspaceChangeRequest({
        forge: "github",
        remoteUrl: "git@github.com:goodideal/paseo.git",
        pullRequest: null,
        fallbackPrUrl: "https://github.com/other/repo/pull/128",
      }),
    ).toBeNull();
    expect(
      extractWorkspaceChangeRequest({
        forge: "github",
        remoteUrl: "git@github.com:goodideal/paseo.git",
        pullRequest: null,
        fallbackPrUrl: "https://github.com/goodideal/paseo-mod/pull/128",
      }),
    ).toBeNull();

    // Matching host + owner/repo (case-insensitive) is accepted as non-authoritative
    const sameRepoFallback = extractWorkspaceChangeRequest({
      forge: "github",
      remoteUrl: "git@github.com:goodideal/paseo.git",
      pullRequest: null,
      fallbackPrUrl: "https://GITHUB.COM/GoodIdeal/Paseo/pull/128",
    });
    expect(sameRepoFallback).toEqual({
      forgeKind: "github",
      number: 128,
      url: "https://GITHUB.COM/GoodIdeal/Paseo/pull/128",
      title: null,
      state: "unknown",
      checksStatus: "none",
      reviewDecision: null,
      hasConflict: false,
      isAuthoritative: false,
    });

    // Self-hosted Gitea with custom port enforces host+port+repo match
    expect(
      extractWorkspaceChangeRequest({
        forge: "gitea",
        remoteUrl: "http://gitea.local:3000/acme/auth.git",
        pullRequest: null,
        fallbackPrUrl: "http://gitea.local:3000/acme/auth/pulls/52",
      })?.number,
    ).toBe(52);
    expect(
      extractWorkspaceChangeRequest({
        forge: "gitea",
        remoteUrl: "http://gitea.local:3000/acme/auth.git",
        pullRequest: null,
        fallbackPrUrl: "http://gitea.local:4000/acme/auth/pulls/52",
      }),
    ).toBeNull();
  });

  it("skips shared branches, filters Retry/Step/Attempt/Phase/Round noise, and emits null-URL issues when repo base URL is unknown", () => {
    for (const sharedBranch of [
      "main",
      "master",
      "dev",
      "develop",
      "trunk",
      "release",
      "staging",
    ]) {
      expect(
        extractWorkspaceLinkedIssues({
          title: "Routine sync",
          branch: sharedBranch,
          remoteUrl: "git@github.com:octo/paseo.git",
        }),
      ).toEqual([]);
    }

    // Both forgeWeb and remoteUrl absent -> never crashes, still emits local #128 for search
    const offlineIssues = extractWorkspaceLinkedIssues({
      title: "Retry #1 Step #2 Attempt #3 Phase #1 Round #2 — fix auth #128",
      branch: "hotfix/chore-204",
      forgeWeb: null,
      remoteUrl: null,
    });

    expect(offlineIssues).toEqual([
      { kind: "issue", number: 204, label: "#204", url: null },
      { kind: "issue", number: 128, label: "#128", url: null },
    ]);

    const offlineTokens = buildForgeSearchTokens(null, offlineIssues);
    expect(offlineTokens).toContain("#128");
    expect(offlineTokens).toContain("128");
    expect(offlineTokens).toContain("#204");
  });

  it("extracts only active or errored service ports and resolves proxy URL priority", () => {
    const ports = extractActiveServicePorts([
      // Normal finished build script (exitCode 0, type script) -> excluded
      {
        scriptName: "build",
        type: "script",
        port: 4000,
        lifecycle: "stopped",
        health: null,
        exitCode: 0,
      },
      // Stopped service with exitCode 0 -> excluded
      {
        scriptName: "old-web",
        type: "service",
        port: 5173,
        lifecycle: "stopped",
        health: "healthy",
        exitCode: 0,
      },
      // Running healthy service with local + public + generic proxy URLs -> local wins
      {
        scriptName: "web",
        type: "service",
        port: 3000,
        localProxyUrl: "http://127.0.0.1:3000",
        publicProxyUrl: "https://preview.paseo.local",
        proxyUrl: "http://localhost:3000",
        lifecycle: "running",
        health: "healthy",
        exitCode: null,
      },
      // Running service with null health and publicProxyUrl fallback -> running
      {
        scriptName: "api",
        port: 8080,
        localProxyUrl: null,
        publicProxyUrl: "https://api.paseo.local",
        proxyUrl: "http://localhost:8080",
        lifecycle: "running",
        health: null,
        exitCode: null,
      },
      // Stopped service with non-zero exitCode -> included as error
      {
        scriptName: "worker",
        type: "service",
        port: 9090,
        localProxyUrl: null,
        publicProxyUrl: null,
        proxyUrl: "http://localhost:9090",
        lifecycle: "stopped",
        health: null,
        exitCode: 137,
      },
      // Running unhealthy service without proxy -> error with null proxyUrl
      {
        scriptName: "db-proxy",
        type: "service",
        port: 5432,
        lifecycle: "running",
        health: "unhealthy",
        exitCode: null,
      },
    ]);

    expect(ports).toEqual([
      {
        scriptName: "web",
        port: 3000,
        proxyUrl: "http://127.0.0.1:3000",
        status: "healthy",
      },
      {
        scriptName: "api",
        port: 8080,
        proxyUrl: "https://api.paseo.local",
        status: "running",
      },
      {
        scriptName: "worker",
        port: 9090,
        proxyUrl: "http://localhost:9090",
        status: "error",
      },
      {
        scriptName: "db-proxy",
        port: 5432,
        proxyUrl: null,
        status: "error",
      },
    ]);
  });

  describe("parseCanonicalPrUrl", () => {
    it("normalizes Gitea web and REST API URLs (subpaths, ports, trailing punct, credentials) to one canonical identity", () => {
      const expected = {
        forgeKind: "gitea",
        host: "git.team.local:3000",
        owner: "CoDevAI",
        repo: "paseo-team-collab",
        repoPath: "CoDevAI/paseo-team-collab",
        number: 62,
        canonicalWebUrl: "http://git.team.local:3000/CoDevAI/paseo-team-collab/pulls/62",
        canonicalKey: "git.team.local:3000:codevai/paseo-team-collab#62",
      };

      expect(
        parseCanonicalPrUrl("http://git.team.local:3000/CoDevAI/paseo-team-collab/pulls/62"),
      ).toEqual(expected);
      expect(
        parseCanonicalPrUrl(
          "http://user:s3cr3t@git.team.local:3000/CoDevAI/paseo-team-collab/pulls/62/files?tab=diff#h1)。",
        ),
      ).toEqual(expected);
      expect(
        parseCanonicalPrUrl(
          "http://git.team.local:3000/api/v1/repos/CoDevAI/paseo-team-collab/pulls/62/commits).",
        ),
      ).toEqual(expected);
      expect(
        parseCanonicalPrUrl("https://git.team.local:443/CoDevAI/paseo-team-collab/pulls/62/"),
      ).toEqual({
        forgeKind: "gitea",
        host: "git.team.local",
        owner: "CoDevAI",
        repo: "paseo-team-collab",
        repoPath: "CoDevAI/paseo-team-collab",
        number: 62,
        canonicalWebUrl: "https://git.team.local/CoDevAI/paseo-team-collab/pulls/62",
        canonicalKey: "git.team.local:codevai/paseo-team-collab#62",
      });
    });

    it("normalizes GitHub Cloud and GHE web + API URLs to /pull/<N>", () => {
      const ghExpected = {
        forgeKind: "github",
        host: "github.com",
        owner: "CoDevAI-cc",
        repo: "paseo-team-collab",
        repoPath: "CoDevAI-cc/paseo-team-collab",
        number: 63,
        canonicalWebUrl: "https://github.com/CoDevAI-cc/paseo-team-collab/pull/63",
        canonicalKey: "github.com:codevai-cc/paseo-team-collab#63",
      };

      expect(
        parseCanonicalPrUrl("https://github.com/CoDevAI-cc/paseo-team-collab/pull/63"),
      ).toEqual(ghExpected);
      expect(
        parseCanonicalPrUrl("http://github.com/CoDevAI-cc/paseo-team-collab/pulls/63/files"),
      ).toEqual(ghExpected);
      expect(
        parseCanonicalPrUrl("https://api.github.com/repos/CoDevAI-cc/paseo-team-collab/pulls/63"),
      ).toEqual(ghExpected);

      // Invalid api.github.com path must never fall through to web matcher
      expect(parseCanonicalPrUrl("https://api.github.com/CoDevAI/repo/pull/63")).toBeNull();

      // GitHub Enterprise web + API v3
      const gheExpected = {
        forgeKind: "github",
        host: "ghe.internal",
        owner: "Platform",
        repo: "Gateway",
        repoPath: "Platform/Gateway",
        number: 19,
        canonicalWebUrl: "https://ghe.internal/Platform/Gateway/pull/19",
        canonicalKey: "ghe.internal:platform/gateway#19",
      };
      expect(parseCanonicalPrUrl("https://ghe.internal/Platform/Gateway/pull/19")).toEqual(
        gheExpected,
      );
      expect(
        parseCanonicalPrUrl("https://ghe.internal/api/v3/repos/Platform/Gateway/pulls/19/reviews"),
      ).toEqual(gheExpected);
    });

    it("normalizes GitLab subgroup web (/-/ and legacy) + /api/v4/projects URLs and rejects numeric project IDs", () => {
      const glExpected = {
        forgeKind: "gitlab",
        host: "gitlab.internal:8443",
        owner: "platform/core",
        repo: "gateway",
        repoPath: "platform/core/gateway",
        number: 45,
        canonicalWebUrl: "https://gitlab.internal:8443/platform/core/gateway/-/merge_requests/45",
        canonicalKey: "gitlab.internal:8443:platform/core/gateway#45",
      };

      expect(
        parseCanonicalPrUrl(
          "https://gitlab.internal:8443/platform/core/gateway/-/merge_requests/45/diffs",
        ),
      ).toEqual(glExpected);
      expect(
        parseCanonicalPrUrl("https://gitlab.internal:8443/platform/core/gateway/merge_requests/45"),
      ).toEqual(glExpected);
      expect(
        parseCanonicalPrUrl(
          "https://gitlab.internal:8443/api/v4/projects/platform%2Fcore%2Fgateway/merge_requests/45/notes",
        ),
      ).toEqual(glExpected);

      // Numeric GitLab project ID must be rejected without falling through to legacy web matcher
      expect(
        parseCanonicalPrUrl("https://gitlab.com/api/v4/projects/12345/merge_requests/45"),
      ).toBeNull();
      expect(
        parseCanonicalPrUrl("https://gitlab.com/api/v4/projects/single/merge_requests/45"),
      ).toBeNull();
      // Unknown /api/... endpoints must never fall through
      expect(
        parseCanonicalPrUrl("https://git.team.local/api/v9/org/repo/merge_requests/45"),
      ).toBeNull();
    });

    it("rejects placeholders, invalid hosts, traversal paths, bad PR numbers, and encoded templates while preserving org/repo", () => {
      const rejected = [
        "https://gitea.com/OWNER/REPO/pulls/13",
        "https://gitea.com/owner/repo/pulls/13",
        "https://github.com/Owner/Repo/pull/1",
        "https://github.com/<owner>/<repo>/pull/1",
        "https://github.com/{org}/{repo}/pull/1",
        "https://github.com/%3Cowner%3E/repo/pull/1",
        "https://github.com/your-org/your-repo/pull/1",
        "https://example.com/acme/app/pull/1",
        "https://example.org/acme/app/pulls/1",
        "https://example.net/acme/app/-/merge_requests/1",
        "https://git.acme.example/team/repo/pulls/101",
        "https://git.corp.invalid/team/repo/pulls/101",
        "https://github.com/acme/app/pull/0",
        "https://github.com/acme/app/pull/-5",
        "https://github.com/acme/app/pull/01",
        "https://github.com/acme/app/pull/12abc",
        "https://github.com/acme/../other/app/pull/12",
        "https://github.com/acme/./app/pull/12",
        "https://github.com/acme/%2e%2e/app/pull/12",
        "https://github.com/acme//app/pull/12",
        "https://github.com/acme\\app/pull/12",
        "ftp://github.com/acme/app/pull/12",
      ];
      for (const bad of rejected) {
        expect(parseCanonicalPrUrl(bad), bad).toBeNull();
      }

      // Real-world short fixtures used in existing suites remain valid
      expect(parseCanonicalPrUrl("https://git.team.local/org/repo/pulls/77")?.canonicalKey).toBe(
        "git.team.local:org/repo#77",
      );
      expect(parseCanonicalPrUrl("https://localhost:3000/team/app/pulls/9")?.canonicalKey).toBe(
        "localhost:3000:team/app#9",
      );
    });
  });

  describe("extractRemoteRepoIdentity & matchesWorkspaceGitRemote", () => {
    it("normalizes SSH/SCP/HTTPS remotes including ssh.github.com, altssh.gitlab.com, .git suffix, and case", () => {
      expect(extractRemoteRepoIdentity("git@ssh.github.com:CoDevAI-cc/Paseo.git")).toEqual({
        transport: "scp",
        hostname: "github.com",
        port: null,
        host: "github.com",
        owner: "codevai-cc",
        repo: "paseo",
        repoPath: "codevai-cc/paseo",
      });
      expect(
        extractRemoteRepoIdentity("ssh://git@altssh.gitlab.com:443/Group/Sub/App.git"),
      ).toEqual({
        transport: "ssh",
        hostname: "gitlab.com",
        port: "443",
        host: "gitlab.com",
        owner: "group/sub",
        repo: "app",
        repoPath: "group/sub/app",
      });
      expect(extractRemoteRepoIdentity("http://git.team.local:3000/Acme/Core.git")).toEqual({
        transport: "http",
        hostname: "git.team.local",
        port: "3000",
        host: "git.team.local:3000",
        owner: "acme",
        repo: "core",
        repoPath: "acme/core",
      });
      expect(extractRemoteRepoIdentity("https://github.com/acme/../evil.git")).toBeNull();
      expect(extractRemoteRepoIdentity("git@github.com:acme/./evil.git")).toBeNull();
    });

    it("matches workspace remotes strictly on HTTP(S) ports while ignoring SSH ports and supporting origin + upstream", () => {
      const ghPr = parseCanonicalPrUrl("https://github.com/CoDevAI-cc/paseo-team-collab/pull/62")!;
      expect(
        matchesWorkspaceGitRemote(ghPr, [
          "ssh://git@ssh.github.com:443/codevai-cc/paseo-team-collab.git",
        ]),
      ).toBe(true);
      expect(matchesWorkspaceGitRemote(ghPr, ["https://github.com/someone/fork.git"])).toBe(false);
      expect(
        matchesWorkspaceGitRemote(ghPr, [
          "git@github.com:someone/fork.git",
          "git@github.com:CoDevAI-cc/paseo-team-collab.git",
        ]),
      ).toBe(true);

      const gitea3000Pr = parseCanonicalPrUrl("http://git.team.local:3000/acme/core/pulls/12")!;
      // SSH/SCP ignores port
      expect(
        matchesWorkspaceGitRemote(gitea3000Pr, ["ssh://git@git.team.local:2222/acme/core.git"]),
      ).toBe(true);
      // HTTP enforces non-default port match
      expect(
        matchesWorkspaceGitRemote(gitea3000Pr, ["http://git.team.local:3000/acme/core.git"]),
      ).toBe(true);
      expect(
        matchesWorkspaceGitRemote(gitea3000Pr, ["http://git.team.local:4000/acme/core.git"]),
      ).toBe(false);
      expect(matchesWorkspaceGitRemote(gitea3000Pr, ["https://git.team.local/acme/core.git"])).toBe(
        false,
      );
    });
  });
});
