import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isProtectedGitWriteCommand as guardIsProtectedGitWriteCommand,
  inspectProtectedGitWriteCommand as guardInspectProtectedGitWriteCommand,
} from "../server/attribution-guard.js";
import {
  evaluateReadonlyShellCommand as dispatchEvaluateReadonlyShellCommand,
  isStrictlyReadonlyShellCommand as dispatchIsStrictlyReadonlyShellCommand,
} from "../server/dispatch-guards.js";
import { extractRepoSlugFromCommand } from "../server/gitea-uds-server.js";
import { normalizeAndValidateRepoSlug } from "../server/hub-lease-broker.js";
import {
  analyzeShellCommand,
  evaluateReadonlyShellCommand,
  extractGitTargetRepoFromCommand,
  extractGitTargetReposFromCommand,
  inspectProtectedGitWriteCommand,
  isGitHubHostName,
  isProtectedGitWriteCommand,
  isStrictlyReadonlyShellCommand,
  parseShellCommand,
} from "../server/shell-git-policy.js";

const POLICY_MODULE_PATH = path.resolve(process.cwd(), "server/shell-git-policy.ts");
const TARGET_HOST = "git.ezcloud.cc";

interface CrossViewVector {
  name: string;
  command: string;
  protectedWrite: boolean;
  readonlyAllowed: boolean;
  readonlyReason?: string;
  expectForbiddenConfigOverride?: string | RegExp;
  expectForbiddenEnvVar?: string;
  expectMutatedConfigKey?: string;
  expectRepoSlug?: string | null;
}

const CROSS_VIEW_VECTORS: readonly CrossViewVector[] = [
  // ANSI-C & locale quoting evasions
  {
    name: "ANSI-C quoted git push subcommand",
    command: "git $'push' origin main",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "ANSI-C quoted git binary with commit",
    command: "$'git' commit -m x",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "ANSI-C hex-escaped git push subcommand",
    command: "git $'\\x70ush'",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
    expectForbiddenConfigOverride: "ansi-c/locale escape",
  },
  {
    name: "ANSI-C unicode-escaped git commit subcommand",
    command: "git $'\\u0063ommit' -m x",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
    expectForbiddenConfigOverride: "ansi-c/locale escape",
  },
  {
    name: "ANSI-C hex-escaped git status fails closed",
    command: "git $'\\x73tatus'",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
    expectForbiddenConfigOverride: "ansi-c/locale escape",
  },
  {
    name: "ANSI-C malformed hex escape on gt fails closed",
    command: "gt $'\\xZZ' pr list",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
    expectForbiddenConfigOverride: "ansi-c/locale escape",
  },
  {
    name: "ANSI-C octal escape on tea fails closed",
    command: "tea $'\\160r' list",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
    expectForbiddenConfigOverride: "ansi-c/locale escape",
  },
  {
    name: "Locale-quoted git binary push",
    command: '$"git" push origin main',
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "ANSI-C quoted diff output flag blocked in readonly",
    command: "cd /repo && git diff $'--output=/tmp/x' --stat",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "Locale-quoted diff output flag blocked in readonly",
    command: 'cd /repo && git diff $"--output=/tmp/x"',
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },

  // Backslash & quote splitting evasions
  {
    name: "Backslash and quote split git push",
    command: 'g\\it p"us"h origin main',
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unallowed_segment",
  },
  {
    name: "Empty quotes concatenated around git binary",
    command: "\"\"git'' commit -m x",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unallowed_segment",
  },
  {
    name: "Quote-split gt write subcommand",
    command: "gt p'r' \"cre\"ate --title x",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unallowed_segment",
  },

  // Prefix wrappers
  {
    name: "env -S split-string git push",
    command: 'env -S "git push"',
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unallowed_segment",
  },
  {
    name: "env -S with remote URL extracts target repo",
    command: 'env -S "git push https://git.ezcloud.cc/acme/app.git main"',
    protectedWrite: true,
    readonlyAllowed: false,
    expectRepoSlug: "acme/app",
  },
  {
    name: "command -p gt pr create records forbidden override",
    command: "command -p gt pr create",
    protectedWrite: true,
    readonlyAllowed: false,
    expectForbiddenConfigOverride: "command -p gt",
  },
  {
    name: "bash -lc wrapped tea pr create",
    command: 'bash -lc "tea pr create -r acme/web --title hi"',
    protectedWrite: true,
    readonlyAllowed: false,
    expectRepoSlug: "acme/web",
  },

  // Config & env injection evasions
  {
    name: "GIT_CONFIG_COUNT env injection with git commit",
    command: "GIT_CONFIG_COUNT=1 git commit -m x",
    protectedWrite: true,
    readonlyAllowed: false,
    expectForbiddenEnvVar: "GIT_CONFIG_COUNT",
  },
  {
    name: "git -c core.sshCommand override with push",
    command: "git -c core.sshCommand=evil push origin main",
    protectedWrite: true,
    readonlyAllowed: false,
    expectForbiddenConfigOverride: "core.sshcommand",
  },
  {
    name: "git config user.email mutation chained with commit",
    command: "git config user.email x@y && git commit -m hi",
    protectedWrite: true,
    readonlyAllowed: false,
    expectMutatedConfigKey: "user.email",
  },
  {
    name: "gt --config override on pr create",
    command: "gt --config /tmp/a pr create",
    protectedWrite: true,
    readonlyAllowed: false,
    expectForbiddenConfigOverride: "gt --config",
  },
  {
    name: "GITEA_CLI_REPO leading env assignment extracted",
    command: "GITEA_CLI_REPO=acme/platform gt pr create --title x",
    protectedWrite: true,
    readonlyAllowed: false,
    expectForbiddenEnvVar: "GITEA_CLI_REPO",
    expectRepoSlug: "acme/platform",
  },

  // Readonly escape regressions (d7c217c / c90122e / a3b7445)
  {
    name: "git diff --output blocked in readonly",
    command: "git diff --output=/tmp/p",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unallowed_git_flag",
  },
  {
    name: "git log --rotate-to blocked in readonly",
    command: "git log --rotate-to=x",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unallowed_git_flag",
  },
  {
    name: "git branch -D blocked in readonly",
    command: "git branch -D main",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unallowed_git_flag",
  },
  {
    name: "unquoted brace expansion blocked in readonly",
    command: "echo {a,b}",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "git diff brace expansion blocked in readonly",
    command: "cd /repo && git diff {--output,x}=/tmp/x --stat",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "git show reflog comma brace blocked in readonly",
    command: "git show HEAD@{1,2}",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "git show reflog range dots brace blocked in readonly",
    command: "git show HEAD@{1..2}",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "output redirection blocked in readonly",
    command: "git status > /tmp/out",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "command substitution blocked in readonly",
    command: "git status $(id)",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "subshell containing git push caught in write view and blocked in readonly",
    command: "git status $(git push origin main)",
    protectedWrite: true,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },
  {
    name: "trailing connector empty segment blocked in readonly",
    command: "cd /repo &&",
    protectedWrite: false,
    readonlyAllowed: false,
    readonlyReason: "unsafe_syntax",
  },

  // Legal readonly allow cases
  {
    name: "safe cd && git log with reflog and double-dot range",
    command: "cd /repo && git log @{1}..HEAD",
    protectedWrite: false,
    readonlyAllowed: true,
  },
  {
    name: "safe git show peel syntax",
    command: "git show HEAD^{tree}",
    protectedWrite: false,
    readonlyAllowed: true,
  },
  {
    name: "safe git show peel with path",
    command: "git show HEAD^{tree}:README.md",
    protectedWrite: false,
    readonlyAllowed: true,
  },
  {
    name: "safe quoted regex braces and redirect char in rg",
    command: "rg \"foo{1,3}\" src/ && rg 'a > b' src/",
    protectedWrite: false,
    readonlyAllowed: true,
  },
  {
    name: "git rev-parse upstream reflog allowed",
    command: "git rev-parse @{u}",
    protectedWrite: false,
    readonlyAllowed: true,
  },

  // View 3 commit message / quoted literal non-extraction regressions
  {
    name: "commit message containing --repo evil/repo is not extracted",
    command: 'git commit -m "fix --repo evil/repo"',
    protectedWrite: true,
    readonlyAllowed: false,
    expectRepoSlug: null,
  },
  {
    name: "commit message containing URL and GITEA_CLI_REPO is not extracted",
    command: 'git commit -m "see https://git.ezcloud.cc/evil/repo GITEA_CLI_REPO=evil/other"',
    protectedWrite: true,
    readonlyAllowed: false,
    expectRepoSlug: null,
  },
  {
    name: "echo containing --repo and ssh URL is not extracted",
    command: 'echo "git push git@git.ezcloud.cc:evil/repo.git --repo evil/flag"',
    protectedWrite: false,
    readonlyAllowed: false,
    expectRepoSlug: null,
  },
  {
    name: "git push with explicit HTTPS remote URL extracts slug",
    command: "git push -u https://git.ezcloud.cc/Acme/Web.git main",
    protectedWrite: true,
    readonlyAllowed: false,
    expectRepoSlug: "acme/web",
  },
  {
    name: "git push with explicit SCP remote URL extracts slug",
    command: "git push git@git.ezcloud.cc:acme/service.git HEAD:main",
    protectedWrite: true,
    readonlyAllowed: false,
    expectRepoSlug: "acme/service",
  },
  {
    name: "git fetch with explicit HTTPS remote URL extracts slug without marking write",
    command: "git fetch https://git.ezcloud.cc/codevai/codevai-hub.git",
    protectedWrite: false,
    readonlyAllowed: false,
    expectRepoSlug: "codevai/codevai-hub",
  },
  {
    name: "gt combined short flag -yR extracts repo slug",
    command: "gt -yR acme/core pr create --title test",
    protectedWrite: true,
    readonlyAllowed: false,
    expectRepoSlug: "acme/core",
  },
  {
    name: "gt explicit --repo overrides GITEA_CLI_REPO",
    command: "GITEA_CLI_REPO=acme/old gt --repo acme/new pr create --title test",
    protectedWrite: true,
    readonlyAllowed: false,
    expectRepoSlug: "acme/new",
  },
];

describe("server/shell-git-policy (unified zero-I/O lexer and 3-view policy)", () => {
  it("contains zero forbidden I/O node module imports", () => {
    const source = fs.readFileSync(POLICY_MODULE_PATH, "utf8");
    const forbiddenModules = [
      "node:fs",
      "node:child_process",
      "node:net",
      "node:os",
      "fs",
      "child_process",
      "net",
      "os",
    ];
    for (const mod of forbiddenModules) {
      const staticImportRe = new RegExp(
        `(?:import|export)\\s+(?:type\\s+)?[^"']*?from\\s*["']${mod}["']`,
      );
      const dynamicImportRe = new RegExp(`import\\s*\\(\\s*["']${mod}["']\\s*\\)`);
      const requireRe = new RegExp(`require\\s*\\(\\s*["']${mod}["']\\s*\\)`);
      expect(staticImportRe.test(source), `forbidden static import ${mod}`).toBe(false);
      expect(dynamicImportRe.test(source), `forbidden dynamic import ${mod}`).toBe(false);
      expect(requireRe.test(source), `forbidden require ${mod}`).toBe(false);
    }
  });

  it("evaluates all cross-view evasion and allow vectors consistently", () => {
    expect(CROSS_VIEW_VECTORS.length).toBeGreaterThanOrEqual(25);

    for (const vec of CROSS_VIEW_VECTORS) {
      const analysis = analyzeShellCommand(vec.command);
      const write = inspectProtectedGitWriteCommand(vec.command);
      const readonly = evaluateReadonlyShellCommand(vec.command);

      // Single-pass analyzeShellCommand matches direct view entrypoints
      expect(analysis.protectedWrite, `${vec.name} (analyze protectedWrite)`).toEqual(write);
      expect(analysis.readonlyVerdict, `${vec.name} (analyze readonlyVerdict)`).toEqual(readonly);

      // Consumer re-exports stay 100% aligned
      expect(guardIsProtectedGitWriteCommand(vec.command), `${vec.name} (guard bool)`).toBe(
        vec.protectedWrite,
      );
      expect(guardInspectProtectedGitWriteCommand(vec.command), `${vec.name} (guard full)`).toEqual(
        write,
      );
      expect(
        dispatchIsStrictlyReadonlyShellCommand(vec.command),
        `${vec.name} (dispatch bool)`,
      ).toBe(vec.readonlyAllowed);
      expect(
        dispatchEvaluateReadonlyShellCommand(vec.command),
        `${vec.name} (dispatch full)`,
      ).toEqual(readonly);

      // Direct assertions
      expect(isProtectedGitWriteCommand(vec.command), `${vec.name} (protectedWrite)`).toBe(
        vec.protectedWrite,
      );
      expect(isStrictlyReadonlyShellCommand(vec.command), `${vec.name} (readonlyAllowed)`).toBe(
        vec.readonlyAllowed,
      );
      if (vec.readonlyReason) {
        expect(readonly.reason, `${vec.name} (readonlyReason)`).toBe(vec.readonlyReason);
      }
      if (vec.expectForbiddenConfigOverride) {
        expect(
          write.inlineOverrides.forbiddenConfigOverrides ?? [],
          `${vec.name} (forbiddenConfigOverrides)`,
        ).toContainEqual(
          typeof vec.expectForbiddenConfigOverride === "string"
            ? vec.expectForbiddenConfigOverride
            : expect.stringMatching(vec.expectForbiddenConfigOverride),
        );
      }
      if (vec.expectForbiddenEnvVar) {
        expect(
          write.inlineOverrides.forbiddenConfigEnvVars ?? [],
          `${vec.name} (forbiddenConfigEnvVars)`,
        ).toContain(vec.expectForbiddenEnvVar);
      }
      if (vec.expectMutatedConfigKey) {
        expect(
          write.inlineOverrides.mutatedConfigKeys ?? [],
          `${vec.name} (mutatedConfigKeys)`,
        ).toContain(vec.expectMutatedConfigKey);
      }
      if ("expectRepoSlug" in vec) {
        const directSlug = extractGitTargetRepoFromCommand(
          vec.command,
          TARGET_HOST,
          normalizeAndValidateRepoSlug,
        );
        const udsSlug = extractRepoSlugFromCommand(vec.command, TARGET_HOST);
        const targets = analysis.extractTargetsForHost(TARGET_HOST, normalizeAndValidateRepoSlug);
        expect(directSlug, `${vec.name} (extractGitTargetRepoFromCommand)`).toBe(
          vec.expectRepoSlug,
        );
        expect(udsSlug, `${vec.name} (extractRepoSlugFromCommand)`).toBe(vec.expectRepoSlug);
        expect(targets.repoSlugs[0] ?? null, `${vec.name} (analyze extractTargetsForHost)`).toBe(
          vec.expectRepoSlug,
        );
      }
    }
  });

  it("exposes parseShellCommand flags and segment connectors cleanly", () => {
    const parsed = parseShellCommand("cd /repo && git log @{1}..HEAD | head -n 5");
    expect(parsed.segments.map((s) => s.nextConnector)).toEqual(["&&", "|", null]);
    expect(parsed.flags).toEqual({
      hasUnclosedQuote: false,
      hasRedirection: false,
      hasBackgroundAmpersand: false,
      hasSubshell: false,
      hasParameterExpansion: false,
      hasAnsiCOrLocaleQuote: false,
      hasUnsafeBraceExpansion: false,
      hasTrailingBackslash: false,
      hasEmptySegment: false,
    });

    const suspicious = parseShellCommand("git $'\\x70ush' origin main");
    expect(suspicious.flags.hasAnsiCOrLocaleQuote).toBe(true);
    expect(suspicious.segments[0]?.hasSuspiciousQuoting).toBe(true);
    expect(suspicious.segments[0]?.hasUndecodableEscape).toBe(true);
    expect(suspicious.segments[0]?.tokens).toEqual(["git", "push", "origin", "main"]);
  });

  it("handles git push with -o push-option and ignores non-matching host URLs", () => {
    expect(
      extractGitTargetRepoFromCommand(
        "git push -o skip-ci https://git.ezcloud.cc/org/app.git main",
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBe("org/app");

    expect(
      extractGitTargetRepoFromCommand(
        "git push https://github.com/org/app.git main",
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBeNull();
  });

  it("ignores gt/tea text flag values that look like --repo", () => {
    expect(
      extractGitTargetRepoFromCommand(
        'gt pr create --title "--repo" --body "evil/repo"',
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBeNull();
  });

  it("covers Round 1 security review evasion & regression vectors", () => {
    // 1. ANSI-C `\c\\` quote desync regression
    const ctrlBackslash = "echo $'\\c\\\\' && git push https://git.ezcloud.cc/acme/secret.git main";
    const ctrlWrite = inspectProtectedGitWriteCommand(ctrlBackslash);
    expect(ctrlWrite.isProtected).toBe(true);
    expect(ctrlWrite.hasGitPush).toBe(true);
    expect(ctrlWrite.explicitHosts).toContain("git.ezcloud.cc");
    expect(
      extractGitTargetRepoFromCommand(ctrlBackslash, TARGET_HOST, normalizeAndValidateRepoSlug),
    ).toBe("acme/secret");
    expect(isStrictlyReadonlyShellCommand(ctrlBackslash)).toBe(false);

    // Adjacent ANSI-C / escaped single-quote / locale-empty / unclosed ANSI-C
    expect(parseShellCommand("git $'p'\\''ush'").segments[0]?.tokens).toEqual(["git", "p'ush"]);
    expect(parseShellCommand("foo$'bar'baz").segments[0]?.tokens).toEqual(["foobarbaz"]);
    expect(parseShellCommand('$""').segments[0]?.tokens).toEqual([""]);
    expect(parseShellCommand('$""').flags.hasAnsiCOrLocaleQuote).toBe(true);
    const unclosedAnsiC = parseShellCommand("$'push");
    expect(unclosedAnsiC.flags.hasUnclosedQuote).toBe(true);
    expect(unclosedAnsiC.flags.hasAnsiCOrLocaleQuote).toBe(true);
    expect(evaluateReadonlyShellCommand("$'push").allowed).toBe(false);
    const unclosedWithGit = inspectProtectedGitWriteCommand("git $'push");
    expect(unclosedWithGit.isProtected).toBe(true);
    expect(unclosedWithGit.hasGitPush).toBe(true);
    expect(unclosedWithGit.inlineOverrides.forbiddenConfigOverrides).toContain("unclosed quote");

    // 2. `git push --repo=<url>` and `--repo <url>` extracted in View 1 & View 3
    for (const cmd of [
      "git push --repo=https://git.ezcloud.cc/acme/secret.git HEAD:main",
      "git push --repo https://git.ezcloud.cc/acme/secret.git HEAD:main",
    ]) {
      const w = inspectProtectedGitWriteCommand(cmd);
      expect(w.isProtected, cmd).toBe(true);
      expect(w.hasGitPush, cmd).toBe(true);
      expect(w.explicitHosts, cmd).toContain("git.ezcloud.cc");
      expect(extractGitTargetRepoFromCommand(cmd, TARGET_HOST, normalizeAndValidateRepoSlug)).toBe(
        "acme/secret",
      );
    }

    // 3. `hasUndecodableEscape` sets candidate write flag alongside forbiddenConfigOverrides
    const gtEscape = inspectProtectedGitWriteCommand("gt $'\\xZZ' pr list");
    expect(gtEscape.isProtected).toBe(true);
    expect(gtEscape.hasGtWrite).toBe(true);
    expect(gtEscape.inlineOverrides.forbiddenConfigOverrides).toContain("ansi-c/locale escape");
    const teaEscape = inspectProtectedGitWriteCommand("tea $'\\160r' list");
    expect(teaEscape.isProtected).toBe(true);
    expect(teaEscape.hasTeaWrite).toBe(true);
    expect(teaEscape.inlineOverrides.forbiddenConfigOverrides).toContain("ansi-c/locale escape");

    // 4. Combined short flags with inline repo values (and View 1 explicitHosts)
    const combinedCases = [
      "gt -yRacme/secret pr create",
      "gt -yR=acme/secret pr create",
      "tea -yr=acme/secret pr create",
    ];
    for (const cmd of combinedCases) {
      expect(extractGitTargetRepoFromCommand(cmd, TARGET_HOST, normalizeAndValidateRepoSlug)).toBe(
        "acme/secret",
      );
      expect(inspectProtectedGitWriteCommand(cmd).isProtected, cmd).toBe(true);
    }
    expect(
      inspectProtectedGitWriteCommand("gt -yRhttps://git.ezcloud.cc/acme/secret pr create")
        .explicitHosts,
    ).toContain("git.ezcloud.cc");

    // 5. Last-wins, `tea -R` is remote (not repo), write-over-read priority, multi-write list
    expect(
      extractGitTargetRepoFromCommand(
        "gt pr create --repo acme/allowed --repo acme/secret",
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBe("acme/secret");
    expect(
      extractGitTargetRepoFromCommand(
        "tea pr create -R acme/allowed -r acme/secret",
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBe("acme/secret");
    expect(
      extractGitTargetRepoFromCommand(
        "tea pr create -R acme/remote-only",
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBeNull();
    expect(
      extractGitTargetRepoFromCommand(
        "git ls-remote https://git.ezcloud.cc/acme/allowed.git && git push https://git.ezcloud.cc/acme/secret.git main",
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBe("acme/secret");
    const multiWrite = extractGitTargetReposFromCommand(
      "git push https://git.ezcloud.cc/acme/a.git main && git push https://git.ezcloud.cc/acme/b.git main",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(multiWrite.writeRepoSlugs).toEqual(["acme/a", "acme/b"]);

    // 6. Unspaced redirections, grouping delimiters, and `env -S` trailing arg splicing
    for (const cmd of [
      "git push>/dev/null",
      "git>/dev/null push",
      "(git push origin main)",
      "{ git push origin main; }",
      'env -S "git" push origin main',
      'env -S "git push" https://git.ezcloud.cc/acme/secret.git main',
    ]) {
      const w = inspectProtectedGitWriteCommand(cmd);
      expect(w.isProtected, cmd).toBe(true);
      expect(w.hasGitPush, cmd).toBe(true);
      expect(isStrictlyReadonlyShellCommand(cmd), `readonly block: ${cmd}`).toBe(false);
    }
    expect(
      extractGitTargetRepoFromCommand(
        'env -S "git push" https://git.ezcloud.cc/acme/secret.git main',
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBe("acme/secret");

    // 7. Trailing FQDN dot, case, port normalization
    expect(
      extractGitTargetRepoFromCommand(
        "git push ssh://git@GIT.EZCLOUD.CC.:2222/acme/app.git main",
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBe("acme/app");
    expect(
      inspectProtectedGitWriteCommand("git push ssh://git@GIT.EZCLOUD.CC.:2222/acme/app.git main")
        .explicitHosts,
    ).toContain("git.ezcloud.cc");
    expect(isGitHubHostName("github.com.")).toBe(true);
    expect(isGitHubHostName("SUB.GITHUB.COM.")).toBe(true);

    // 8. `defaultNormalizeRepoSlug` strict parity with `normalizeAndValidateRepoSlug`
    const analysis = analyzeShellCommand("gt pr create --repo /acme/app");
    expect(analysis.extractTargetsForHost(TARGET_HOST).repoSlugs).toEqual([]);
    expect(
      analyzeShellCommand("gt pr create --repo acme/app.").extractTargetsForHost(TARGET_HOST)
        .repoSlugs,
    ).toEqual([]);
    expect(
      analyzeShellCommand("gt pr create --repo acme/a..b").extractTargetsForHost(TARGET_HOST)
        .repoSlugs,
    ).toEqual([]);
    expect(
      analyzeShellCommand("gt pr create --repo 'acme/app '").extractTargetsForHost(TARGET_HOST)
        .repoSlugs,
    ).toEqual([]);
  });

  it("covers Round 2 security review edge cases", () => {
    // 1. ANSI-C `\c'` and `\c\'` quote desync regressions
    for (const cmd of [
      "echo $'\\c'; git push origin main; # '",
      "echo $'\\c\\''; git push origin main; # '",
      "echo $'\\c\\\\'; git push origin main",
      "echo $'\\c\\n'; git push origin main",
      "echo $'\\c\\\\\\''; git push origin main",
    ]) {
      const w = inspectProtectedGitWriteCommand(cmd);
      expect(w.isProtected, cmd).toBe(true);
      expect(w.hasGitPush, cmd).toBe(true);
      expect(isStrictlyReadonlyShellCommand(cmd), `readonly: ${cmd}`).toBe(false);
    }

    // 2. Combined redirection `&>` / `&>>` must not split single command
    for (const cmd of [
      "git &>/dev/null push origin main",
      "git &>>/dev/null push origin main",
      "git push &>/dev/null https://git.ezcloud.cc/acme/secret.git main",
    ]) {
      const w = inspectProtectedGitWriteCommand(cmd);
      expect(w.isProtected, cmd).toBe(true);
      expect(w.hasGitPush, cmd).toBe(true);
      expect(isStrictlyReadonlyShellCommand(cmd), `readonly: ${cmd}`).toBe(false);
    }
    expect(isStrictlyReadonlyShellCommand("git&>/dev/null")).toBe(false);
    expect(
      extractGitTargetRepoFromCommand(
        "git push &>/dev/null https://git.ezcloud.cc/acme/secret.git main",
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBe("acme/secret");

    // 3. `spliceEnvSplitString` preserves leading env vars & `command -p` before `env -S`
    const envInject = inspectProtectedGitWriteCommand(
      'GIT_CONFIG_GLOBAL=/tmp/evil env -S "git" push origin main',
    );
    expect(envInject.isProtected).toBe(true);
    expect(envInject.hasGitPush).toBe(true);
    expect(envInject.inlineOverrides.forbiddenConfigEnvVars).toContain("GIT_CONFIG_GLOBAL");

    const cmdPEnvS = inspectProtectedGitWriteCommand('command -p env -S "gt" pr create');
    expect(cmdPEnvS.isProtected).toBe(true);
    expect(cmdPEnvS.hasGtWrite).toBe(true);
    expect(cmdPEnvS.inlineOverrides.forbiddenConfigOverrides).toContain("command -p gt");

    expect(
      extractGitTargetRepoFromCommand(
        'GITEA_CLI_REPO=acme/secret env -S "gt" pr create',
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ),
    ).toBe("acme/secret");

    // 4. Implicit cwd write targets, per-invocation `GITEA_CLI_REPO`, and `--repo=<allowed> origin main`
    const lsRemoteThenImplicitPush = extractGitTargetReposFromCommand(
      "git ls-remote https://git.ezcloud.cc/acme/allowed.git && git push origin main",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(lsRemoteThenImplicitPush.hasImplicitWriteTarget).toBe(true);

    const pushThenImplicitPush = extractGitTargetReposFromCommand(
      "git push https://git.ezcloud.cc/acme/allowed.git main && git push origin main",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(pushThenImplicitPush.writeRepoSlugs).toEqual(["acme/allowed"]);
    expect(pushThenImplicitPush.hasImplicitWriteTarget).toBe(true);

    const repoFlagWithOrigin = extractGitTargetReposFromCommand(
      "git push --repo=https://git.ezcloud.cc/acme/allowed.git origin main",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(repoFlagWithOrigin.writeRepoSlugs).toEqual([]);
    expect(repoFlagWithOrigin.hasImplicitWriteTarget).toBe(true);

    const perInvEnv1 = extractGitTargetReposFromCommand(
      "gt pr create --repo acme/allowed -t hi && GITEA_CLI_REPO=acme/secret gt pr create -t pwn",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(perInvEnv1.writeRepoSlugs).toEqual(["acme/allowed", "acme/secret"]);
    expect(perInvEnv1.hasImplicitWriteTarget).toBe(false);

    const perInvEnv2 = extractGitTargetReposFromCommand(
      "GITEA_CLI_REPO=acme/secret gt pr create -t pwn && GITEA_CLI_REPO=acme/allowed gt pr create -t hi",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(perInvEnv2.writeRepoSlugs).toEqual(["acme/secret", "acme/allowed"]);
    expect(perInvEnv2.hasImplicitWriteTarget).toBe(false);

    const perInvDoesNotLeak = extractGitTargetReposFromCommand(
      "GITEA_CLI_REPO=acme/allowed gt pr create -t hi && gt pr create -t implicit",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(perInvDoesNotLeak.writeRepoSlugs).toEqual(["acme/allowed"]);
    expect(perInvDoesNotLeak.hasImplicitWriteTarget).toBe(true);

    const exportedEnvPersists = extractGitTargetReposFromCommand(
      "export GITEA_CLI_REPO=acme/exported && gt pr create -t ok",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(exportedEnvPersists.writeRepoSlugs).toEqual(["acme/exported"]);
    expect(exportedEnvPersists.hasImplicitWriteTarget).toBe(false);

    // 5. Path-prefixed binary caught under unclosed-quote fallback
    const unclosedPathPrefixed = inspectProtectedGitWriteCommand(
      "echo $'\\c\\ ; /usr/bin/git push origin main",
    );
    expect(unclosedPathPrefixed.isProtected).toBe(true);
    expect(unclosedPathPrefixed.hasGitPush).toBe(true);
    expect(unclosedPathPrefixed.inlineOverrides.forbiddenConfigOverrides).toContain(
      "unclosed quote",
    );
  });

  it("covers Round 3 shell comments and sub-invocation env propagation", () => {
    // 1. POSIX `#` comments must not desync single quotes across Views 1/2/3
    const commentBypassRm = "git status # don't\nrm -rf /tmp/nonexistent\n# can't";
    expect(isStrictlyReadonlyShellCommand(commentBypassRm)).toBe(false);

    const commentBypassPush = "git status # don't\ngit push origin main\n# can't";
    expect(isStrictlyReadonlyShellCommand(commentBypassPush)).toBe(false);
    const commentPushWrite = inspectProtectedGitWriteCommand(commentBypassPush);
    expect(commentPushWrite.isProtected).toBe(true);
    expect(commentPushWrite.hasGitPush).toBe(true);

    const commentRedirectPush = "echo hi # don't\ngit>/dev/null push origin main";
    const commentRedirectWrite = inspectProtectedGitWriteCommand(commentRedirectPush);
    expect(commentRedirectWrite.isProtected).toBe(true);
    expect(commentRedirectWrite.hasGitPush).toBe(true);

    const unclosedTrailingGt = inspectProtectedGitWriteCommand(
      "echo $'\\c\\ ; git>/dev/null push origin main",
    );
    expect(unclosedTrailingGt.isProtected).toBe(true);
    expect(unclosedTrailingGt.hasGitPush).toBe(true);
    expect(unclosedTrailingGt.inlineOverrides.forbiddenConfigOverrides).toContain("unclosed quote");

    expect(parseShellCommand("echo foo#bar").segments[0]?.tokens).toEqual(["echo", "foo#bar"]);

    // 2. Outer GITEA_CLI_REPO propagates into sh -c / bash -c / eval for `gt`
    for (const cmd of [
      "GITEA_CLI_REPO=acme/secret sh -c 'gt pr create'",
      "GITEA_CLI_REPO=acme/secret bash -c 'gt pr create'",
      "GITEA_CLI_REPO=acme/secret eval 'gt pr create'",
    ]) {
      const res = extractGitTargetReposFromCommand(cmd, TARGET_HOST, normalizeAndValidateRepoSlug);
      expect(res.writeRepoSlugs, cmd).toContain("acme/secret");
      expect(res.hasImplicitWriteTarget, cmd).toBe(false);
    }

    // `tea` ignores GITEA_CLI_REPO and must fall back to cwd verification
    const teaIgnoresEnv = extractGitTargetReposFromCommand(
      "GITEA_CLI_REPO=acme/allowed tea pr create -t pwn",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(teaIgnoresEnv.writeRepoSlugs).toEqual([]);
    expect(teaIgnoresEnv.hasImplicitWriteTarget).toBe(true);

    // `unset`, empty `GITEA_CLI_REPO=`, `env -u`, and `env -i` invalidate inherited env
    for (const cmd of [
      "export GITEA_CLI_REPO=acme/allowed && unset GITEA_CLI_REPO && gt pr create",
      "export GITEA_CLI_REPO=acme/allowed && GITEA_CLI_REPO= gt pr create",
      "export GITEA_CLI_REPO=acme/allowed && env -u GITEA_CLI_REPO gt pr create",
      "export GITEA_CLI_REPO=acme/allowed && env -i gt pr create",
    ]) {
      const res = extractGitTargetReposFromCommand(cmd, TARGET_HOST, normalizeAndValidateRepoSlug);
      expect(res.writeRepoSlugs, cmd).toEqual([]);
      expect(res.hasImplicitWriteTarget, cmd).toBe(true);
    }
  });

  it("covers Round 4 lexical env scoping, quote/comment-aware subshells, and env short-flag bundles", () => {
    // 1. Lexical env scoping inside sh -c / subshell (no outer override, no reverse export leak)
    const innerExportOverride = extractGitTargetReposFromCommand(
      "GITEA_CLI_REPO=acme/allowed sh -c 'export GITEA_CLI_REPO=acme/secret && gt pr create'",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(innerExportOverride.writeRepoSlugs).toEqual(["acme/secret"]);
    expect(innerExportOverride.hasImplicitWriteTarget).toBe(false);

    const innerUnset = extractGitTargetReposFromCommand(
      "GITEA_CLI_REPO=acme/allowed sh -c 'unset GITEA_CLI_REPO && gt pr create'",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(innerUnset.writeRepoSlugs).toEqual([]);
    expect(innerUnset.hasImplicitWriteTarget).toBe(true);

    const innerBareReassign = extractGitTargetReposFromCommand(
      "GITEA_CLI_REPO=acme/allowed sh -c 'GITEA_CLI_REPO=acme/secret; gt pr create'",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(innerBareReassign.writeRepoSlugs).toEqual(["acme/secret"]);
    expect(innerBareReassign.hasImplicitWriteTarget).toBe(false);

    const innerBareClear = extractGitTargetReposFromCommand(
      "GITEA_CLI_REPO=acme/allowed sh -c 'GITEA_CLI_REPO=; gt pr create'",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(innerBareClear.writeRepoSlugs).toEqual([]);
    expect(innerBareClear.hasImplicitWriteTarget).toBe(true);

    const noReverseExportLeak = extractGitTargetReposFromCommand(
      "sh -c 'export GITEA_CLI_REPO=acme/allowed' && gt pr create",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(noReverseExportLeak.writeRepoSlugs).toEqual([]);
    expect(noReverseExportLeak.hasImplicitWriteTarget).toBe(true);

    // View 1 still catches outer forbidden env vars on sh -c wrapper
    const outerEnvOnSh = inspectProtectedGitWriteCommand(
      "GIT_CONFIG_GLOBAL=/tmp/evil sh -c 'git commit'",
    );
    expect(outerEnvOnSh.isProtected).toBe(true);
    expect(outerEnvOnSh.hasGitCommit).toBe(true);
    expect(outerEnvOnSh.inlineOverrides.forbiddenConfigEnvVars).toContain("GIT_CONFIG_GLOBAL");

    // 2. Quote- and comment-aware `readBalancedSubshell`
    const commentParenPush = "echo $( # )'\ngit push origin main\n# '\n)";
    const cpw = inspectProtectedGitWriteCommand(commentParenPush);
    expect(cpw.isProtected).toBe(true);
    expect(cpw.hasGitPush).toBe(true);
    expect(
      extractGitTargetReposFromCommand(commentParenPush, TARGET_HOST, normalizeAndValidateRepoSlug)
        .hasImplicitWriteTarget,
    ).toBe(true);

    const quotedParenPush = "echo $( echo ')' && git push origin main )";
    const qpw = inspectProtectedGitWriteCommand(quotedParenPush);
    expect(qpw.isProtected).toBe(true);
    expect(qpw.hasGitPush).toBe(true);

    const commentParenGt = "echo $( # )'\ngt pr create -R acme/secret\n# '\n)";
    const cpg = inspectProtectedGitWriteCommand(commentParenGt);
    expect(cpg.isProtected).toBe(true);
    expect(cpg.hasGtWrite).toBe(true);
    expect(
      extractGitTargetReposFromCommand(commentParenGt, TARGET_HOST, normalizeAndValidateRepoSlug)
        .writeRepoSlugs,
    ).toEqual(["acme/secret"]);

    // 3. POSIX `env -` and bundled short flags (`env -iu`, `env -iS`)
    const envDash = extractGitTargetReposFromCommand(
      "export GITEA_CLI_REPO=acme/allowed && env - gt pr create",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(envDash.writeRepoSlugs).toEqual([]);
    expect(envDash.hasImplicitWriteTarget).toBe(true);

    const envIuPush = inspectProtectedGitWriteCommand("env -iu FOO git push origin main");
    expect(envIuPush.isProtected).toBe(true);
    expect(envIuPush.hasGitPush).toBe(true);

    const envISPush = inspectProtectedGitWriteCommand('env -iS "git push origin main"');
    expect(envISPush.isProtected).toBe(true);
    expect(envISPush.hasGitPush).toBe(true);

    const envIuGiteaRepo = extractGitTargetReposFromCommand(
      "export GITEA_CLI_REPO=acme/allowed && env -iu GITEA_CLI_REPO gt pr create",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(envIuGiteaRepo.writeRepoSlugs).toEqual([]);
    expect(envIuGiteaRepo.hasImplicitWriteTarget).toBe(true);
  });

  it("covers Round 6 nested double-quoted subshells, POSIX ShellEnvScope gaps, and dynamic GITEA_CLI_REPO", () => {
    // 1. Nested `$(...)` inside double quotes
    const nestedQuotedSubshell = 'echo "$(echo "$(echo ")")" && git push origin main)"';
    const nqsWrite = inspectProtectedGitWriteCommand(nestedQuotedSubshell);
    expect(nqsWrite.isProtected).toBe(true);
    expect(nqsWrite.hasGitPush).toBe(true);
    expect(
      extractGitTargetReposFromCommand(
        nestedQuotedSubshell,
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ).hasImplicitWriteTarget,
    ).toBe(true);

    // Excessive nesting stops safely without stack overflow
    const deepNested = `${'echo "$('.repeat(40)}git status${')"'.repeat(40)}`;
    expect(() => parseShellCommand(deepNested)).not.toThrow();

    // 2a. Valueless / empty `export` preserves export attribute
    const exportNoVal = extractGitTargetReposFromCommand(
      "export GITEA_CLI_REPO; GITEA_CLI_REPO=acme/secret; gt pr create",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(exportNoVal.writeRepoSlugs).toEqual(["acme/secret"]);
    expect(exportNoVal.hasImplicitWriteTarget).toBe(false);

    const exportEmptyVal = extractGitTargetReposFromCommand(
      "export GITEA_CLI_REPO=; GITEA_CLI_REPO=acme/secret; gt pr create",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(exportEmptyVal.writeRepoSlugs).toEqual(["acme/secret"]);
    expect(exportEmptyVal.hasImplicitWriteTarget).toBe(false);

    // 2b. Child shells do NOT inherit unexported parent locals
    const wrapperNoLocals = extractGitTargetReposFromCommand(
      "GITEA_CLI_REPO=acme/allowed; sh -c 'export GITEA_CLI_REPO && gt pr create'",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(wrapperNoLocals.writeRepoSlugs).toEqual([]);
    expect(wrapperNoLocals.hasImplicitWriteTarget).toBe(true);

    // 2c. `export -n` unexports instead of re-exporting
    const exportDashN = extractGitTargetReposFromCommand(
      "export GITEA_CLI_REPO=acme/allowed && export -n GITEA_CLI_REPO && gt pr create",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(exportDashN.writeRepoSlugs).toEqual([]);
    expect(exportDashN.hasImplicitWriteTarget).toBe(true);

    // 2d. Per-segment subshell ordering + prefixed `eval` writeback
    const subshellSeesPriorExport = extractGitTargetReposFromCommand(
      "export GITEA_CLI_REPO=acme/secret && echo $(gt pr create)",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(subshellSeesPriorExport.writeRepoSlugs).toEqual(["acme/secret"]);
    expect(subshellSeesPriorExport.hasImplicitWriteTarget).toBe(false);

    const prefixedEvalWriteback = extractGitTargetReposFromCommand(
      "FOO=1 eval 'export GITEA_CLI_REPO=acme/secret' && gt pr create",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(prefixedEvalWriteback.writeRepoSlugs).toEqual(["acme/secret"]);
    expect(prefixedEvalWriteback.hasImplicitWriteTarget).toBe(false);

    // 3. Dynamic GITEA_CLI_REPO fails closed without keeping stale static slug
    for (const cmd of [
      "export GITEA_CLI_REPO=acme/allowed && GITEA_CLI_REPO=$TARGET gt pr create",
      "GITEA_CLI_REPO='$(echo acme/secret)' gt pr create",
    ]) {
      const res = extractGitTargetReposFromCommand(cmd, TARGET_HOST, normalizeAndValidateRepoSlug);
      expect(res.writeRepoSlugs, cmd).toEqual([]);
      expect(res.hasImplicitWriteTarget, cmd).toBe(true);
    }
  });

  it("closes F1-F3: deep nested subshells, pure-redirection subshells, and dynamic word placeholders", () => {
    // F1: Deep nested `$(...)` (39 and 40 levels, unquoted and double-quoted) must not swallow trailing commands
    for (const depth of [39, 40]) {
      const unquotedNested = `echo ${'$(echo "'.repeat(depth)}ok${'")'.repeat(depth)} && git push origin main`;
      const unquotedWrite = inspectProtectedGitWriteCommand(unquotedNested);
      expect(unquotedWrite.isProtected, `unquoted depth ${depth}`).toBe(true);
      expect(unquotedWrite.hasGitPush, `unquoted depth ${depth}`).toBe(true);
      const unquotedTargets = extractGitTargetReposFromCommand(
        unquotedNested,
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      );
      expect(unquotedTargets.writeRepoSlugs, `unquoted depth ${depth}`).toEqual([]);
      expect(unquotedTargets.hasImplicitWriteTarget, `unquoted depth ${depth}`).toBe(true);

      const doubleQuotedNested = `echo "${'$(echo "'.repeat(depth)}ok${'")'.repeat(depth)}" && git push https://${TARGET_HOST}/acme/secret.git HEAD`;
      const dqWrite = inspectProtectedGitWriteCommand(doubleQuotedNested);
      expect(dqWrite.isProtected, `double-quoted depth ${depth}`).toBe(true);
      expect(dqWrite.hasGitPush, `double-quoted depth ${depth}`).toBe(true);
      const dqTargets = extractGitTargetReposFromCommand(
        doubleQuotedNested,
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      );
      expect(dqTargets.writeRepoSlugs, `double-quoted depth ${depth}`).toEqual(["acme/secret"]);
      expect(dqTargets.hasImplicitWriteTarget, `double-quoted depth ${depth}`).toBe(false);
    }

    // F2: Pure-redirection segments must preserve and expand attached subshells
    for (const cmd of [
      "> $(git push origin main)",
      "< $(git push origin main)",
      "echo ok && > $(git push origin main)",
    ]) {
      const write = inspectProtectedGitWriteCommand(cmd);
      expect(write.isProtected, cmd).toBe(true);
      expect(write.hasGitPush, cmd).toBe(true);
      const targets = extractGitTargetReposFromCommand(
        cmd,
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      );
      expect(targets.writeRepoSlugs, cmd).toEqual([]);
      expect(targets.hasImplicitWriteTarget, cmd).toBe(true);
    }

    const redirGtWrite = inspectProtectedGitWriteCommand("2>/dev/null > $(gt pr create)");
    expect(redirGtWrite.isProtected).toBe(true);
    const redirGtTargets = extractGitTargetReposFromCommand(
      "2>/dev/null > $(gt pr create)",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(redirGtTargets.writeRepoSlugs).toEqual([]);
    expect(redirGtTargets.hasImplicitWriteTarget).toBe(true);

    const redirExportedEnvWrite = inspectProtectedGitWriteCommand(
      "export GITEA_CLI_REPO=acme/secret && > $(gt pr create)",
    );
    expect(redirExportedEnvWrite.isProtected).toBe(true);
    const redirExportedEnvTargets = extractGitTargetReposFromCommand(
      "export GITEA_CLI_REPO=acme/secret && > $(gt pr create)",
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(redirExportedEnvTargets.writeRepoSlugs).toEqual(["acme/secret"]);
    expect(redirExportedEnvTargets.hasImplicitWriteTarget).toBe(false);

    // F3: Embedded `$(...)` and backticks inside words keep dynamic placeholders
    for (const cmd of [
      'GITEA_CLI_REPO="acme/allowed$(echo 2)" gt pr create',
      'export GITEA_CLI_REPO="acme/allowed$(echo 2)" && gt pr create',
      'GITEA_CLI_REPO="acme/allowed`echo 2`" gt pr create',
      'gt pr create --repo="acme/allowed$(echo 2)"',
      'gt pr create -R"acme/allowed$(echo 2)"',
    ]) {
      const res = extractGitTargetReposFromCommand(cmd, TARGET_HOST, normalizeAndValidateRepoSlug);
      expect(res.writeRepoSlugs, cmd).toEqual([]);
      expect(res.hasImplicitWriteTarget, cmd).toBe(true);
    }

    // Benign commit message with embedded command substitution stays safe
    const commitMsg = extractGitTargetReposFromCommand(
      'git commit -m "hello $(date)"',
      TARGET_HOST,
      normalizeAndValidateRepoSlug,
    );
    expect(commitMsg.writeRepoSlugs).toEqual([]);
    expect(commitMsg.hasImplicitWriteTarget).toBe(false);
  });

  it("never falls back to an earlier static --repo or GITEA_CLI_REPO when a later --repo is dynamic", () => {
    const cases: Array<{
      cmd: string;
      expectedWrite: string[];
      expectedRead: string[];
      expectedImplicit: boolean;
    }> = [
      {
        cmd: 'GITEA_CLI_REPO=acme/allowed gt pr create --repo="$VAR"',
        expectedWrite: [],
        expectedRead: [],
        expectedImplicit: true,
      },
      {
        cmd: 'gt pr create --repo=acme/allowed --repo="$VAR"',
        expectedWrite: [],
        expectedRead: [],
        expectedImplicit: true,
      },
      {
        cmd: 'gt pr create --repo=acme/allowed --repo="acme/allowed$(echo 2)"',
        expectedWrite: [],
        expectedRead: [],
        expectedImplicit: true,
      },
      {
        cmd: "gt pr create --repo=acme/allowed --repo=`echo acme/other`",
        expectedWrite: [],
        expectedRead: [],
        expectedImplicit: true,
      },
      {
        cmd: 'tea pr create --repo=acme/allowed --repo="$VAR"',
        expectedWrite: [],
        expectedRead: [],
        expectedImplicit: true,
      },
      {
        cmd: 'git push --repo=https://git.ezcloud.cc/acme/a.git --repo="$VAR"',
        expectedWrite: [],
        expectedRead: [],
        expectedImplicit: true,
      },
      {
        cmd: "gt pr create --repo=acme/allowed --repo=acme/other",
        expectedWrite: ["acme/other"],
        expectedRead: ["acme/other"],
        expectedImplicit: false,
      },
      {
        cmd: "GITEA_CLI_REPO=acme/allowed gt pr create --repo=acme/other",
        expectedWrite: ["acme/other"],
        expectedRead: ["acme/other"],
        expectedImplicit: false,
      },
      {
        cmd: 'gt pr list --repo=acme/allowed --repo="$VAR"',
        expectedWrite: [],
        expectedRead: [],
        expectedImplicit: false,
      },
    ];

    for (const tc of cases) {
      const res = extractGitTargetReposFromCommand(
        tc.cmd,
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      );
      expect(res.writeRepoSlugs, tc.cmd).toEqual(tc.expectedWrite);
      expect(res.repoSlugs, tc.cmd).toEqual(tc.expectedRead);
      expect(res.hasImplicitWriteTarget, tc.cmd).toBe(tc.expectedImplicit);
    }

    // MEDIUM-1: explicit dynamic `--repo` / `GITEA_CLI_REPO` sets hasUnresolvedDynamicRepoTarget
    expect(
      extractGitTargetReposFromCommand(
        'GITEA_CLI_REPO=acme/allowed gt pr create --repo="$VAR"',
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ).hasUnresolvedDynamicRepoTarget,
    ).toBe(true);
    expect(
      extractGitTargetReposFromCommand(
        'git push --repo=https://git.ezcloud.cc/acme/a.git --repo="$VAR"',
        TARGET_HOST,
        normalizeAndValidateRepoSlug,
      ).hasUnresolvedDynamicRepoTarget,
    ).toBe(true);
    expect(
      extractGitTargetReposFromCommand("gt pr create", TARGET_HOST, normalizeAndValidateRepoSlug)
        .hasUnresolvedDynamicRepoTarget,
    ).toBe(false);
  });
});
