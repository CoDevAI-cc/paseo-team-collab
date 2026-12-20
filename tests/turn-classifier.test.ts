import { describe, expect, it } from "vitest";
import {
  buildStopIssueKey,
  classifyTurnStop,
  compareIsoTimestamps,
  detectReplyNudge,
  escapeCsvCell,
  extractTurnArtifacts,
  parseQuotaResetAt,
  redactSecrets,
  replyAsksUser,
} from "../shared/turn-classifier.js";

describe("shared/turn-classifier", () => {
  describe("redactSecrets", () => {
    it("masks Bearer tokens, sk-*, ghp_*, glpat-*, URL credentials, and PEM private keys while preserving clean PR URLs", () => {
      const fakeOpenAiKey = ["sk", "proj", "abcdef1234567890ABCDEF"].join("-");
      const fakeAnthropicKey = ["sk", "ant", "api03", "secretvalue1234567890"].join("-");
      const fakeGithubToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
      const fakeGitlabToken = ["glpat", "abcdef1234567890ABCD"].join("-");
      const raw = [
        "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
        `OPENAI_API_KEY=${fakeOpenAiKey}`,
        `ANTHROPIC_API_KEY=${fakeAnthropicKey}`,
        `GH=${fakeGithubToken}`,
        `GL=${fakeGitlabToken}`,
        "Clone https://alice:s3cr3tPass!@git.team.local/org/repo.git",
        "PR: https://git.team.local/org/repo/pulls/42",
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----",
      ].join("\n");

      const sanitized = redactSecrets(raw);

      expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
      expect(sanitized).not.toContain(fakeOpenAiKey);
      expect(sanitized).not.toContain(fakeAnthropicKey);
      expect(sanitized).not.toContain(fakeGithubToken);
      expect(sanitized).not.toContain(fakeGitlabToken);
      expect(sanitized).not.toContain("alice:s3cr3tPass!");
      expect(sanitized).not.toContain("MIIEpAIBAAKCAQEA");
      expect(sanitized).not.toContain("BEGIN RSA PRIVATE KEY");
      expect(sanitized).toContain("Bearer [REDACTED]");
      expect(sanitized).toContain("https://[REDACTED]@git.team.local/org/repo.git");
      expect(sanitized).toContain("https://git.team.local/org/repo/pulls/42");
      expect(sanitized).toContain("[REDACTED_PRIVATE_KEY]");
    });

    it("masks inline plaintext passwords in Chinese and English while preserving prose descriptions", () => {
      const raw = [
        "临时初始密码：!qEg^&Vt&2HY8d8q（请转交本人首次登录后修改）",
        "Temp Password: MySecret!99",
        '"password": "MySecret123"',
        "**临时初始密码**：`Gitea@2026!`",
        "**密码：** `InnerColon#88`",
        "**Password:** BoldColonSecret!",
        "初始密码：如需指定请提供",
        "password: optional",
        "password: empty",
        "password: enabled.",
      ].join("\n");

      const sanitized = redactSecrets(raw);

      expect(sanitized).not.toContain("!qEg^&Vt&2HY8d8q");
      expect(sanitized).not.toContain("MySecret!99");
      expect(sanitized).not.toContain("MySecret123");
      expect(sanitized).not.toContain("Gitea@2026!");
      expect(sanitized).not.toContain("InnerColon#88");
      expect(sanitized).not.toContain("BoldColonSecret!");
      expect(sanitized).toContain("临时初始密码：[REDACTED]（请转交本人首次登录后修改）");
      expect(sanitized).toContain("Temp Password: [REDACTED]");
      expect(sanitized).toContain('"password": "[REDACTED]"');
      expect(sanitized).toContain("**临时初始密码**：`[REDACTED]`");
      expect(sanitized).toContain("**密码：** `[REDACTED]`");
      expect(sanitized).toContain("**Password:** [REDACTED]");
      expect(sanitized).toContain("初始密码：如需指定请提供");
      expect(sanitized).toContain("password: optional");
      expect(sanitized).toContain("password: empty");
      expect(sanitized).toContain("password: enabled.");
    });
  });

  describe("parseQuotaResetAt", () => {
    const refNow = Date.parse("2026-11-28T10:00:00.000Z");

    it("parses relative reset windows in English and Chinese", () => {
      expect(parseQuotaResetAt("Rate limit reached. Try again in 2 hours.", refNow)).toBe(
        "2026-11-28T12:00:00.000Z",
      );
      expect(parseQuotaResetAt("请 45 分钟后重试", refNow)).toBe("2026-11-28T10:45:00.000Z");
      expect(parseQuotaResetAt("Usage limit resets in 1h 30m", refNow)).toBe(
        "2026-11-28T11:30:00.000Z",
      );
    });

    it("parses explicit clock times and ISO timestamps", () => {
      expect(parseQuotaResetAt("You hit your usage limit, resets 3pm UTC", refNow)).toBe(
        "2026-11-28T15:00:00.000Z",
      );
      expect(parseQuotaResetAt("Quota resets at 2026-11-28T18:30:00Z", refNow)).toBe(
        "2026-11-28T18:30:00.000Z",
      );
      // Past time today rolls over to next day
      expect(parseQuotaResetAt("Limit resets 8am UTC", refNow)).toBe("2026-11-29T08:00:00.000Z");
    });
  });

  describe("replyAsksUser & detectReplyNudge", () => {
    it("filters out polite sign-offs as non-questions and non-nudges", () => {
      const signOffs = [
        "已完成全部单测修复并通过验证。如有其他问题请随时告诉我！",
        "All tests are passing now. Let me know if you need anything else?",
        "Refactored the ledger queries cleanly. Feel free to ask if you have any questions.",
        "已经合并改动，如果还需要什么帮助请告诉我。",
      ];

      for (const text of signOffs) {
        expect(replyAsksUser(text)).toBe(false);
        expect(detectReplyNudge(text)).toBeNull();
      }
    });

    it("detects genuine user questions and go-ahead / keep-going nudges with redacted quotes", () => {
      expect(replyAsksUser("有两种迁移方案（A 停机重建 / B 在线增量），请问你倾向哪一种？")).toBe(
        true,
      );
      expect(replyAsksUser("Which database migration strategy should I use: A or B?")).toBe(true);

      const goAhead = detectReplyNudge(
        "方案已确认，涉及 Bearer eyJabc.def.ghi 的配置也会一起脱敏。\n要我现在开始修改这些文件吗？",
      );
      expect(goAhead).not.toBeNull();
      expect(goAhead?.kind).toBe("go-ahead");
      expect(goAhead?.quote).toContain("开始修改");

      const keepGoing = detectReplyNudge(
        "Step 1 is done (3 files updated). Would you like me to continue with step 2?",
      );
      expect(keepGoing).not.toBeNull();
      expect(keepGoing?.kind).toBe("keep-going");
      expect(keepGoing?.quote.length).toBeLessThanOrEqual(120);
    });
  });

  describe("classifyTurnStop", () => {
    const refNow = Date.parse("2026-11-28T10:00:00.000Z");

    it("distinguishes real quota exhaustion from normal replies discussing 429/rate-limit code", () => {
      const realQuotaFromError = classifyTurnStop({
        outcomeKind: "failed",
        errorMessage: "429 Too Many Requests: You have hit your usage limit, resets 3pm UTC",
        hasAssistantMessage: false,
        toolCallCount: 0,
        referenceNow: refNow,
      });
      expect(realQuotaFromError.stopKind).toBe("quota");
      expect(realQuotaFromError.quotaResetAt).toBe("2026-11-28T15:00:00.000Z");

      const realQuotaFromShortReply = classifyTurnStop({
        outcomeKind: "completed",
        assistantText: "Usage limit reached. Your quota resets in 2 hours.",
        hasAssistantMessage: true,
        toolCallCount: 0,
        referenceNow: refNow,
      });
      expect(realQuotaFromShortReply.stopKind).toBe("quota");
      expect(realQuotaFromShortReply.quotaResetAt).toBe("2026-11-28T12:00:00.000Z");

      const normalRateLimitWork = classifyTurnStop({
        outcomeKind: "completed",
        assistantText:
          "已新增 429 重试单测与限流退避逻辑（rate limit backoff），所有 18 个用例全部通过。",
        hasAssistantMessage: true,
        toolCallCount: 4,
        referenceNow: refNow,
      });
      expect(normalRateLimitWork.stopKind).toBe("completed");
      expect(normalRateLimitWork.quotaResetAt).toBeNull();
    });

    it("classifies unfinished, silent, asks_user, and user-interrupted failed turns accurately", () => {
      expect(
        classifyTurnStop({
          outcomeKind: "completed",
          hasAssistantMessage: false,
          toolCallCount: 3,
        }).stopKind,
      ).toBe("unfinished");

      expect(
        classifyTurnStop({
          outcomeKind: "completed",
          hasAssistantMessage: false,
          toolCallCount: 0,
        }).stopKind,
      ).toBe("silent");

      expect(
        classifyTurnStop({
          outcomeKind: "failed",
          errorMessage: "Turn aborted after permission denial",
          userInterrupted: true,
        }).stopKind,
      ).toBe("canceled");

      const asks = classifyTurnStop({
        outcomeKind: "completed",
        assistantText: "方案已就绪，Shall I proceed with applying the patch?",
        hasAssistantMessage: true,
        toolCallCount: 1,
      });
      expect(asks.stopKind).toBe("asks_user");
      expect(asks.asksUser).toBe(true);
      expect(asks.nudgeKind).toBe("go-ahead");
    });
  });

  describe("extractTurnArtifacts", () => {
    it("extracts redacted prompt, plain-text summary (<=240), relative changed files (<=8), tool counts, and PR URL in a single pass", () => {
      const timeline = {
        entries: [
          {
            turnId: "t_prev",
            item: { type: "user_message", text: "Old turn" },
          },
          {
            turnId: "t_cur",
            item: {
              type: "user_message",
              text: "Fix auth header Bearer secret_tok_12345 and open PR",
            },
          },
          {
            turnId: "t_cur",
            item: {
              type: "tool_call",
              callId: "c1",
              name: "edit",
              status: "completed",
              error: null,
              detail: { type: "edit", filePath: "/repo/app/src/auth.ts" },
            },
          },
          {
            turnId: "t_cur",
            item: {
              type: "tool_call",
              callId: "c2",
              name: "write",
              status: "completed",
              error: null,
              detail: { type: "write", filePath: "/repo/app/tests/auth.test.ts" },
            },
          },
          {
            turnId: "t_cur",
            item: {
              type: "tool_call",
              callId: "c3",
              name: "bash",
              status: "completed",
              error: null,
              detail: { type: "shell", command: "npm test" },
            },
          },
          {
            turnId: "t_cur",
            item: {
              type: "assistant_message",
              text: "## Summary\nFixed token handling (removed `ghp_1234567890abcdef1234567890abcdef1234`) and opened [PR #128](https://git.team.local/org/app/pulls/128).",
            },
          },
        ],
      };

      const artifacts = extractTurnArtifacts(timeline, "t_cur", "/repo/app");
      expect(artifacts.promptPreview).toContain("Bearer [REDACTED]");
      expect(artifacts.promptPreview).not.toContain("secret_tok_12345");
      expect(artifacts.resultSummary).not.toBeNull();
      expect(artifacts.resultSummary).not.toContain("ghp_1234567890abcdef");
      expect(artifacts.resultSummary).not.toContain("## ");
      expect(Array.from(artifacts.resultSummary!).length).toBeLessThanOrEqual(240);
      expect(artifacts.toolCallCount).toBe(3);
      expect(artifacts.changedFiles).toEqual({
        files: ["src/auth.ts", "tests/auth.test.ts"],
        totalFiles: 2,
        editCount: 2,
        shellCount: 1,
      });
      expect(artifacts.prUrl).toBe("https://git.team.local/org/app/pulls/128");
      expect(artifacts.hasAssistantMessage).toBe(true);
    });

    it("falls back to entries after the last user_message when turnId is null", () => {
      const timeline = {
        entries: [
          { item: { type: "user_message", text: "First question" } },
          { item: { type: "assistant_message", text: "First answer" } },
          { item: { type: "user_message", text: "Second question" } },
          {
            item: {
              type: "tool_call",
              callId: "c_tail",
              name: "edit",
              status: "completed",
              error: null,
              detail: { type: "edit", filePath: "/ws/a.ts" },
            },
          },
          { item: { type: "assistant_message", text: "Updated a.ts cleanly." } },
        ],
      };

      const artifacts = extractTurnArtifacts(timeline, null, "/ws");
      expect(artifacts.promptPreview).toBe("Second question");
      expect(artifacts.resultSummary).toBe("Updated a.ts cleanly.");
      expect(artifacts.changedFiles?.files).toEqual(["a.ts"]);
      expect(artifacts.toolCallCount).toBe(1);
    });

    it("ignores uppercase OWNER/REPO placeholder PR URLs and prefers shell tool output over assistant prose", () => {
      const placeholderOnly = {
        entries: [
          {
            turnId: "t_doc",
            item: {
              type: "assistant_message",
              text: "Example from help: https://gitea.com/OWNER/REPO/pulls/13",
            },
          },
        ],
      };
      expect(extractTurnArtifacts(placeholderOnly, "t_doc").prUrl).toBeNull();

      const placeholderThenReal = {
        entries: [
          {
            turnId: "t_mixed",
            item: {
              type: "assistant_message",
              text: "Docs show https://gitea.com/OWNER/REPO/pulls/13; real PR is https://git.team.local/org/repo/pulls/77.",
            },
          },
        ],
      };
      expect(extractTurnArtifacts(placeholderThenReal, "t_mixed").prUrl).toBe(
        "https://git.team.local/org/repo/pulls/77",
      );

      const shellPreferred = {
        entries: [
          {
            turnId: "t_shell",
            item: {
              type: "tool_call",
              callId: "c_pr",
              name: "bash",
              status: "completed",
              error: null,
              detail: {
                type: "shell",
                command: "gt pr create --fill",
                output: "Created https://git.team.local/org/real/pulls/88\n",
              },
            },
          },
          {
            turnId: "t_shell",
            item: {
              type: "assistant_message",
              text: "Related example: https://git.team.local/org/other/pulls/12",
            },
          },
        ],
      };
      expect(extractTurnArtifacts(shellPreferred, "t_shell").prUrl).toBe(
        "https://git.team.local/org/real/pulls/88",
      );
    });

    it("returns turnMatched=false without falling back to last user_message when explicit turnId is missing", () => {
      const timeline = {
        entries: [
          {
            turnId: "t_next",
            item: { type: "user_message", text: "Queued callback waking agent" },
          },
        ],
      };

      const missed = extractTurnArtifacts(timeline, "t_prev", "/ws");
      expect(missed.turnMatched).toBe(false);
      expect(missed.promptPreview).toBeNull();
      expect(missed.assistantText).toBeNull();
      expect(missed.resultSummary).toBeNull();
      expect(missed.hasAssistantMessage).toBe(false);
      expect(missed.toolCallCount).toBe(0);

      const fallbackWhenNull = extractTurnArtifacts(timeline, null, "/ws");
      expect(fallbackWhenNull.turnMatched).toBe(true);
      expect(fallbackWhenNull.promptPreview).toBe("Queued callback waking agent");

      expect(
        classifyTurnStop({
          outcomeKind: "completed",
          hasAssistantMessage: false,
          toolCallCount: 0,
          timelineMissing: true,
        }).stopKind,
      ).toBe("completed");
      expect(
        classifyTurnStop({
          outcomeKind: "completed",
          hasAssistantMessage: false,
          toolCallCount: 0,
          timelineMissing: false,
        }).stopKind,
      ).toBe("silent");
    });
  });

  describe("buildStopIssueKey, escapeCsvCell & compareIsoTimestamps", () => {
    it("builds deterministic stopIssueKey with turnId, fallback timestamp, or last", () => {
      expect(buildStopIssueKey("turn_123", "2026-11-28T10:00:00.000Z", "quota")).toBe(
        "stop:turn_123:quota",
      );
      expect(buildStopIssueKey(null, "2026-11-28T10:00:00.000Z", "failed")).toBe(
        "stop:2026-11-28T10:00:00.000Z:failed",
      );
      expect(buildStopIssueKey("", null, "silent")).toBe("stop:last:silent");
    });

    it("neutralizes spreadsheet formula triggers in escapeCsvCell", () => {
      expect(escapeCsvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
      expect(escapeCsvCell("+cmd,arg")).toBe("\"'+" + 'cmd,arg"');
      expect(escapeCsvCell("-100")).toBe("'-100");
      expect(escapeCsvCell("@alice")).toBe("'@alice");
      expect(escapeCsvCell("plain text")).toBe("plain text");
      expect(escapeCsvCell(null)).toBe("");
    });

    it("compares cross-format ISO timestamps accurately by UTC milliseconds", () => {
      // Lexicographically 'Z' > '.', which previously broke without Date.parse!
      expect(compareIsoTimestamps("2026-11-28T10:00:00Z", "2026-11-28T10:00:00.500Z")).toBeLessThan(
        0,
      );
      expect(
        compareIsoTimestamps("2026-11-28T10:00:00.500Z", "2026-11-28T10:00:00Z"),
      ).toBeGreaterThan(0);
      // Equivalent instants across UTC and +08:00 timezone offset
      expect(compareIsoTimestamps("2026-11-28T18:00:00+08:00", "2026-11-28T10:00:00.000Z")).toBe(0);
      // 18:00:01+08:00 is 1 second AFTER 10:00:00.000Z
      expect(
        compareIsoTimestamps("2026-11-28T18:00:01+08:00", "2026-11-28T10:00:00.000Z"),
      ).toBeGreaterThan(0);
    });
  });
});
