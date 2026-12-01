import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HANDOFF_MIRROR_RELATIVE_PATH,
  renderHandoffMarkdown,
  syncHandoffFileMirror,
} from "../server/handoff-file-mirror.js";
import type {
  HandoffAnnotation,
  HandoffEvent,
  PendingTeamMetadata,
  WorkspaceHandoffBrief,
  WorkspaceOwnerMetadata,
} from "../shared/contracts.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Tester",
      GIT_AUTHOR_EMAIL: "tester@team.local",
      GIT_COMMITTER_NAME: "Tester",
      GIT_COMMITTER_EMAIL: "tester@team.local",
    },
  }).trim();
}

describe("server/handoff-file-mirror", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-mirror-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  function createSampleContext() {
    const owner: WorkspaceOwnerMetadata | null = null;
    const pendingTeam: PendingTeamMetadata = {
      teamId: "qa",
      handoffId: "hof_2",
      status: "changes_requested",
      fromOwnerId: "alice",
      fromOwnerName: "Alice",
      fromTeamId: "be",
      assignedAt: "2026-11-29T02:00:00.000Z",
    };
    const events: HandoffEvent[] = Array.from({ length: 7 }, (_, idx) => {
      const seq = 7 - idx;
      return {
        handoffId: `hof_${seq}`,
        workspaceId: "ws_1",
        seq,
        actionKind: seq % 2 === 0 ? "return_changes" : "handoff",
        status: seq % 2 === 0 ? "changes_requested" : "handed_off",
        fromOwnerId: "alice",
        fromOwnerName: "Alice",
        fromTeamId: "be",
        toTargetKind: "team",
        toMemberId: null,
        toMemberName: null,
        toTeamId: "qa",
        note: `Hop ${seq} note with token ghp_1234567890abcdef1234567890abcdef`,
        checklist:
          seq === 7
            ? [
                { id: "c1", text: "Verify refund rounding", done: true },
                { id: "c2", text: "Check Bearer secretTokenValue999999", done: false },
              ]
            : [],
        gitBranch: "feat/refund",
        isDirty: false,
        dirtyFileCount: 0,
        prUrl: "https://gitea.local/org/repo/pulls/42",
        resultSummarySnapshot: "Updated refund service with idempotency checks.",
        changedFiles: ["src/api/refund.ts", "src/api/refund.test.ts"],
        createdAt: `2026-11-29T0${seq}:00:00.000Z`,
      };
    });
    const annotations: HandoffAnnotation[] = [
      {
        annotationId: "ann_1",
        workspaceId: "ws_1",
        handoffId: "hof_7",
        anchorType: "file",
        anchorKey: "src/api/refund.ts",
        kind: "action_required",
        status: "open",
        authorId: "carol",
        authorName: "Carol",
        authorTeamId: "qa",
        body: "Fix tax calculation using sk-ant-secretkey1234567890",
        resolutionNote: null,
        resolvedById: null,
        resolvedByName: null,
        createdAt: "2026-11-29T07:10:00.000Z",
        resolvedAt: null,
      },
      {
        annotationId: "ann_2",
        workspaceId: "ws_1",
        handoffId: "hof_7",
        anchorType: "section",
        anchorKey: "summary",
        kind: "note",
        status: "resolved",
        authorId: "carol",
        authorName: "Carol",
        authorTeamId: "qa",
        body: "Already resolved note should not appear in open annotations",
        resolutionNote: "Done",
        resolvedById: "alice",
        resolvedByName: "Alice",
        createdAt: "2026-11-29T07:05:00.000Z",
        resolvedAt: "2026-11-29T07:15:00.000Z",
      },
    ];
    const brief: WorkspaceHandoffBrief = {
      workspaceId: "ws_1",
      previousOwnerId: "alice",
      previousOwnerName: "Alice",
      currentOwnerId: null,
      currentOwnerName: null,
      assignedAt: "2026-11-29T07:00:00.000Z",
      branch: "feat/refund",
      isDirty: false,
      dirtyFileCount: 0,
      lastTurnAt: "2026-11-29T06:55:00.000Z",
      lastTurnOwnerName: "Alice",
      promptPreview: "Implement refund endpoint",
      resultSummary: "Refund API implemented and unit-tested.",
      changedFiles: {
        files: ["src/api/refund.ts", "src/api/refund.test.ts"],
        totalFiles: 2,
        editCount: 4,
        shellCount: 1,
      },
      toolCallCount: 5,
      prUrl: "https://gitea.local/org/repo/pulls/42",
      stopKind: "completed",
      asksUser: false,
      blockingSummary: null,
    };

    return { owner, pendingTeam, events, annotations, brief };
  }

  it("writes redacted HANDOFF.md to a Git worktree, registers info/exclude idempotently, and leaves git status clean and .gitignore untouched", async () => {
    const mainRepo = path.join(tempRoot, "repo-main");
    const worktreeDir = path.join(tempRoot, "wt-refund");
    fs.mkdirSync(mainRepo, { recursive: true });
    git(mainRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(mainRepo, ".gitignore"), "node_modules/\n", "utf8");
    fs.writeFileSync(path.join(mainRepo, "README.md"), "# Demo\n", "utf8");
    git(mainRepo, ["add", ".gitignore", "README.md"]);
    git(mainRepo, ["commit", "-m", "chore: initial commit"]);
    git(mainRepo, ["worktree", "add", "-b", "feat/refund", worktreeDir]);

    expect(git(worktreeDir, ["status", "--porcelain"])).toBe("");

    const sample = createSampleContext();
    const res1 = await syncHandoffFileMirror({
      workspaceId: "ws_1",
      workspaceDir: worktreeDir,
      owner: sample.owner,
      pendingTeam: sample.pendingTeam,
      brief: sample.brief,
      events: sample.events,
      annotations: sample.annotations,
    });

    expect(res1.synced).toBe(true);
    expect(res1.mirrorPath).toBe(path.join(worktreeDir, HANDOFF_MIRROR_RELATIVE_PATH));
    expect(res1.gitExcludeUpdated).toBe(true);

    // Git working tree MUST remain clean and .gitignore MUST be untouched
    expect(git(worktreeDir, ["status", "--porcelain"])).toBe("");
    expect(fs.readFileSync(path.join(worktreeDir, ".gitignore"), "utf8")).toBe("node_modules/\n");

    // Verify rendered content structure, redaction, open-only annotations, and max 5 hops
    const content = fs.readFileSync(res1.mirrorPath!, "utf8");
    expect(content).toContain("# Workspace Handoff");
    expect(content).toContain("## Open Annotations");
    expect(content).toContain("## Handoff Note & Checklist");
    expect(content).toContain("## Latest Summary & Changed Files");
    expect(content).toContain("## Recent Handoff History");
    expect(content).toContain("@team:qa");
    expect(content).toContain("[ACTION_REQUIRED] [file: src/api/refund.ts] (@carol · qa):");
    expect(content).not.toContain("Already resolved note should not appear");
    expect(content).not.toContain("ghp_1234567890abcdef1234567890abcdef");
    expect(content).not.toContain("secretTokenValue999999");
    expect(content).not.toContain("sk-ant-secretkey1234567890");
    expect(content).toContain("[REDACTED_TOKEN]");
    expect(content).toContain("[REDACTED_KEY]");
    expect(content).toContain("Bearer [REDACTED]");
    // Recent history includes latest 5 hops (#7..#3), excludes #2 and #1
    expect(content).toContain("#7");
    expect(content).toContain("#3");
    expect(content).not.toContain("#2 ");
    expect(content).not.toContain("#1 ");

    // Second sync must be idempotent on info/exclude (no duplicate lines)
    const res2 = await syncHandoffFileMirror({
      workspaceId: "ws_1",
      workspaceDir: worktreeDir,
      owner: sample.owner,
      pendingTeam: sample.pendingTeam,
      brief: sample.brief,
      events: sample.events,
      annotations: sample.annotations,
    });
    expect(res2.synced).toBe(true);
    expect(git(worktreeDir, ["status", "--porcelain"])).toBe("");

    const commonDir = git(worktreeDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const excludeContent = fs.readFileSync(path.join(commonDir, "info", "exclude"), "utf8");
    const matchingLines = excludeContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l === "/.paseo/HANDOFF.md" || l === ".paseo/HANDOFF.md");
    expect(matchingLines).toHaveLength(1);
  });

  it("refuses to write when workspaceDir, .paseo directory, or HANDOFF.md is a symlink", async () => {
    const sample = createSampleContext();
    const externalDir = path.join(tempRoot, "outside");
    const externalFile = path.join(tempRoot, "outside.md");
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(externalFile, "DO NOT OVERWRITE\n", "utf8");

    // Case 1: .paseo directory is a symlink
    const ws1 = path.join(tempRoot, "ws-symlink-dir");
    fs.mkdirSync(ws1, { recursive: true });
    fs.symlinkSync(externalDir, path.join(ws1, ".paseo"));

    const r1 = await syncHandoffFileMirror({
      workspaceId: "ws_1",
      workspaceDir: ws1,
      owner: sample.owner,
      pendingTeam: sample.pendingTeam,
      brief: sample.brief,
      events: sample.events,
      annotations: sample.annotations,
    });
    expect(r1).toEqual({
      synced: false,
      mirrorPath: null,
      reason: "symlink_rejected",
      gitExcludeUpdated: false,
    });
    expect(fs.existsSync(path.join(externalDir, "HANDOFF.md"))).toBe(false);

    // Case 2: .paseo/HANDOFF.md is a symlink
    const ws2 = path.join(tempRoot, "ws-symlink-file");
    fs.mkdirSync(path.join(ws2, ".paseo"), { recursive: true });
    fs.symlinkSync(externalFile, path.join(ws2, ".paseo", "HANDOFF.md"));

    const r2 = await syncHandoffFileMirror({
      workspaceId: "ws_1",
      workspaceDir: ws2,
      owner: sample.owner,
      pendingTeam: sample.pendingTeam,
      brief: sample.brief,
      events: sample.events,
      annotations: sample.annotations,
    });
    expect(r2).toEqual({
      synced: false,
      mirrorPath: null,
      reason: "symlink_rejected",
      gitExcludeUpdated: false,
    });
    expect(fs.readFileSync(externalFile, "utf8")).toBe("DO NOT OVERWRITE\n");

    // Case 3: workspaceDir itself is a symlink
    const ws3Target = path.join(tempRoot, "ws-real");
    const ws3Link = path.join(tempRoot, "ws-link");
    fs.mkdirSync(ws3Target, { recursive: true });
    fs.symlinkSync(ws3Target, ws3Link);

    const r3 = await syncHandoffFileMirror({
      workspaceId: "ws_1",
      workspaceDir: ws3Link,
      owner: sample.owner,
      pendingTeam: sample.pendingTeam,
      brief: sample.brief,
      events: sample.events,
      annotations: sample.annotations,
    });
    expect(r3.synced).toBe(false);
    expect(r3.reason).toBe("symlink_rejected");
  });

  it("renders deterministic markdown when there are no annotations or events", () => {
    const md = renderHandoffMarkdown({
      workspaceId: "ws_clean",
      owner: {
        id: "alice",
        name: "Alice",
        email: "alice@team.local",
        kind: "member",
        assignedAt: "2026-11-29T00:00:00.000Z",
      },
      pendingTeam: null,
      brief: null,
      events: [],
      annotations: [],
    });
    expect(md).toContain("# Workspace Handoff");
    expect(md).toContain("@alice");
    expect(md).toContain("## Open Annotations");
    expect(md).toContain("## Handoff Note & Checklist");
    expect(md).toContain("## Latest Summary & Changed Files");
    expect(md).toContain("## Recent Handoff History");
  });

  it("renders both recentTurns and timelineTail without mutual exclusion or harsh 160-char truncation", () => {
    const longResult = `Implemented full OAuth PKCE callback verification and token refresh handler across ${"edge-case ".repeat(18)}endpoints.`;
    const longTimelineMsg = `Please double-check session cookie SameSite=Lax fallback when ${"cross-origin ".repeat(20)}redirects occur.`;
    const md = renderHandoffMarkdown({
      workspaceId: "ws_carryover_full",
      owner: null,
      pendingTeam: null,
      brief: null,
      events: [],
      annotations: [],
      agentCarryover: {
        primaryAgentId: "ag_1",
        agents: [
          {
            sourceAgentId: "ag_1",
            provider: "codex",
            model: "gpt-5.4",
            thinkingOptionId: null,
            modeId: null,
            title: "Auth Backend",
            status: "idle",
            lastActivityAt: null,
            parentAgentId: null,
            labels: {},
            agentHarness: null,
            recentTurns: [
              {
                timestamp: "2026-12-01T00:04:00.000Z",
                promptPreview: "Turn 4 prompt",
                resultSummary: longResult,
                changedFiles: ["f1.ts", "f2.ts", "f3.ts", "f4.ts", "f5.ts", "f6.ts", "f7.ts"],
                stopKind: "completed",
                toolCallCount: 5,
                prUrl: null,
              },
              {
                timestamp: "2026-12-01T00:03:00.000Z",
                promptPreview: "Turn 3 prompt",
                resultSummary: "Turn 3 summary",
                changedFiles: [],
                stopKind: "completed",
                toolCallCount: 1,
                prUrl: null,
              },
              {
                timestamp: "2026-12-01T00:02:00.000Z",
                promptPreview: "Turn 2 prompt",
                resultSummary: "Turn 2 summary",
                changedFiles: [],
                stopKind: "completed",
                toolCallCount: 1,
                prUrl: null,
              },
              {
                timestamp: "2026-12-01T00:01:00.000Z",
                promptPreview: "Turn 1 prompt",
                resultSummary: "Turn 1 summary",
                changedFiles: [],
                stopKind: "completed",
                toolCallCount: 1,
                prUrl: null,
              },
            ],
            timelineTail: [
              { role: "user", text: "Msg 1" },
              { role: "assistant", text: "Msg 2" },
              { role: "user", text: "Msg 3" },
              { role: "assistant", text: "Msg 4" },
              { role: "user", text: longTimelineMsg },
            ],
          },
        ],
      },
    });
    expect(md).toContain("Turn 1 prompt");
    expect(md).toContain("Turn 4 prompt");
    expect(md).toContain("f7.ts");
    expect(md).toContain("endpoints.");
    expect(md).toContain("Recent conversation:");
    expect(md).toContain("Msg 1");
    expect(md).toContain("redirects occur.");
  });
});
