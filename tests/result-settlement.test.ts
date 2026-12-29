import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotDelegationCoordinator } from "../server/bot-delegation.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotScheduler } from "../server/bot-scheduler.js";
import { BotStore } from "../server/bot-store.js";
import {
  buildSafeOverflowFileName,
  readResultOverflow,
  resolveResultOverflowDir,
  settleDelegationResultWithOverflow,
  writeResultOverflow,
} from "../server/result-overflow-store.js";
import { SecretStore } from "../server/secret-store.js";
import type { TeamMemberProfile } from "../shared/contracts.js";
import {
  formatOverflowPointer,
  isSafeOverflowFileName,
  OVERFLOW_DIR_NAME,
  parseOverflowPointer,
  resolveResultText,
  RESULT_SURFACE_LIMITS,
  settleResultText,
} from "../shared/result-settlement.js";
import { extractTurnArtifacts } from "../shared/turn-classifier.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const ROSTER: readonly TeamMemberProfile[] = [
  { id: "alex", name: "Alex", email: "alex@example.com", teams: ["core"], enabled: true },
];

describe("result-settlement pipeline", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-settlement-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces single canonical precedence with assistantText strictly above resultSummary", () => {
    const fullMarkdown = [
      "## Findings",
      "",
      "- **Issue 1**: timeout mismatch",
      "- **Issue 2**: missing retry guard",
      "",
      "```ts",
      "export const retryCount = 3;",
      "```",
      "",
      "Additional context ".repeat(20),
    ].join("\n");
    expect(fullMarkdown.length).toBeGreaterThan(240);

    const timeline = {
      entries: [
        { turnId: "t_1", item: { type: "user_message", text: "Review auth module" } },
        { turnId: "t_1", item: { type: "assistant_message", text: fullMarkdown } },
      ],
    };

    const artifacts = extractTurnArtifacts(timeline, "t_1", "/repo/app");
    // Compact preview surface stays 240 plain-text for usage.sqlite compatibility
    expect(artifacts.resultSummary).not.toBeNull();
    expect(Array.from(artifacts.resultSummary!).length).toBeLessThanOrEqual(
      RESULT_SURFACE_LIMITS.turnPreview,
    );
    expect(artifacts.resultSummary).not.toContain("## Findings");

    // Canonical resolver preserves full Markdown and never falls back to 240-char preview
    const settled = resolveResultText(artifacts);
    expect(settled).toBe(fullMarkdown);
    expect(settled).toContain("## Findings");
    expect(settled).toContain("```ts");
    expect(settled).toContain("**Issue 1**");

    expect(
      resolveResultText({
        assistantText: "   ",
        resultText: "from-result-text",
        resultSummary: "from-summary",
        errorMessage: "from-error",
      }),
    ).toBe("from-result-text");
    expect(
      resolveResultText({
        assistantText: null,
        resultText: "",
        resultSummary: "from-summary",
        errorMessage: "from-error",
      }),
    ).toBe("from-summary");
    expect(
      resolveResultText({
        assistantText: null,
        resultText: null,
        resultSummary: null,
        errorMessage: "from-error",
      }),
    ).toBe("from-error");
    expect(
      resolveResultText(
        {
          assistantText: "partial",
          resultSummary: "summary",
          errorMessage: "fatal error",
        },
        { preferError: true },
      ),
    ).toBe("fatal error");
  });

  it("centralizes named surface limits and preserves Markdown on non-preview surfaces", () => {
    expect(RESULT_SURFACE_LIMITS).toEqual({
      turnPreview: 240,
      delegationSummary: 6000,
      dispatchRecordSummary: 2000,
      dispatchCallbackSummary: 1200,
      triggerRunSummary: 400,
      triggerEventSummary: 240,
      delegationListSnippet: 140,
    });

    const md = "## Report\n\n- **ok**\n```sh\necho hi\n```\n" + "x".repeat(2500);
    const preview = settleResultText(md, { surface: "turnPreview" });
    expect(preview).not.toBeNull();
    expect(Array.from(preview!).length).toBeLessThanOrEqual(240);
    expect(preview).not.toContain("## Report");

    const delegation = settleResultText(md, { surface: "delegationSummary" });
    expect(delegation).toContain("## Report");
    expect(delegation).toContain("```sh");
    expect(delegation!.length).toBe(md.trim().length);

    const dispatchRec = settleResultText(md, { surface: "dispatchRecordSummary" });
    expect(dispatchRec).toContain("## Report");
    expect(dispatchRec).toContain("```sh");
    expect(dispatchRec!.length).toBe(RESULT_SURFACE_LIMITS.dispatchRecordSummary);

    const dispatchCb = settleResultText(md, { surface: "dispatchCallbackSummary" });
    expect(dispatchCb).toContain("## Report");
    expect(dispatchCb).toContain("```sh");
    expect(dispatchCb!.length).toBe(RESULT_SURFACE_LIMITS.dispatchCallbackSummary);

    const snippet = settleResultText(md, { surface: "delegationListSnippet" });
    expect(snippet).not.toContain("\n");
    expect(snippet!.length).toBe(RESULT_SURFACE_LIMITS.delegationListSnippet);
  });

  it("redacts secrets across full text including past char 6000 before truncation and overflow write", () => {
    const overflowDir = path.join(tmpDir, "bots", OVERFLOW_DIR_NAME);
    const headSecret = "Bearer sk-head-super-secret-value-123456";
    const tailSecret = "ghp_1234567890abcdef1234567890abcdef1234";
    const tailPassword = "password=UltraSecretPass987";
    const body = `## Head\n${headSecret}\n\n${"a".repeat(6200)}\n\n## Tail\n${tailSecret}\n${tailPassword}\n`;

    const settled = settleDelegationResultWithOverflow({
      raw: body,
      scopeKey: "del_secret_check",
      overflowDir,
    });

    expect(settled.overflowDegraded).toBe(false);
    expect(settled.overflowFileName).not.toBeNull();
    expect(settled.text.length).toBeLessThanOrEqual(RESULT_SURFACE_LIMITS.delegationSummary);
    expect(settled.text).not.toContain("sk-head-super-secret-value-123456");
    expect(settled.text).not.toContain(tailSecret);
    expect(settled.text).not.toContain("UltraSecretPass987");

    const recovered = readResultOverflow(overflowDir, settled.text);
    expect(recovered).not.toBeNull();
    expect(recovered).not.toContain("sk-head-super-secret-value-123456");
    expect(recovered).not.toContain(tailSecret);
    expect(recovered).not.toContain("UltraSecretPass987");
    expect(recovered).toContain("[REDACTED]");
    expect(recovered).toContain("[REDACTED_TOKEN]");
  });

  it("persists overflow files with 0700/0600 modes, round-trips pointers, deduplicates identical content, and guards traversal", () => {
    const overflowDir = path.join(tmpDir, "bots", OVERFLOW_DIR_NAME);
    const longText = `## Full Analysis\n\n${"Line item detail with **bold** text.\n".repeat(250)}`;
    expect(longText.length).toBeGreaterThan(RESULT_SURFACE_LIMITS.delegationSummary);

    const first = settleDelegationResultWithOverflow({
      raw: longText,
      scopeKey: "del/../weird:id",
      overflowDir,
    });
    expect(first.overflowDegraded).toBe(false);
    expect(first.overflowFileName).not.toBeNull();
    expect(isSafeOverflowFileName(first.overflowFileName!)).toBe(true);
    expect(first.text.length).toBeLessThanOrEqual(RESULT_SURFACE_LIMITS.delegationSummary);

    const pointer = parseOverflowPointer(first.text);
    expect(pointer).not.toBeNull();
    expect(pointer!.fileName).toBe(first.overflowFileName);
    expect(pointer!.relativePath).toBe(`${OVERFLOW_DIR_NAME}/${first.overflowFileName}`);
    expect(pointer!.originalChars).toBe(longText.trim().length);

    if (process.platform !== "win32") {
      expect(fs.statSync(overflowDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(first.overflowPath!).mode & 0o777).toBe(0o600);
    }

    expect(readResultOverflow(overflowDir, first.text)).toBe(longText.trim());
    expect(readResultOverflow(overflowDir, pointer!.relativePath)).toBe(longText.trim());
    expect(readResultOverflow(overflowDir, first.overflowFileName!)).toBe(longText.trim());

    // Identical content deduplicates; different content gets a distinct hash
    const sameName = buildSafeOverflowFileName("del/../weird:id", longText.trim());
    expect(sameName).toBe(first.overflowFileName);
    const diffName = buildSafeOverflowFileName("del/../weird:id", `${longText.trim()}!`);
    expect(diffName).not.toBe(first.overflowFileName);

    // Traversal and symlink protections
    expect(parseOverflowPointer(formatOverflowPointer("../escape.md", 7000))).toBeNull();
    expect(readResultOverflow(overflowDir, "../escape.md")).toBeNull();
    expect(readResultOverflow(overflowDir, "/etc/passwd")).toBeNull();
    expect(readResultOverflow(overflowDir, "result-overflow/../../secret.md")).toBeNull();
    expect(readResultOverflow(overflowDir, "nonexistent-00000000.md")).toBeNull();

    const outsideTarget = path.join(tmpDir, "outside.md");
    fs.writeFileSync(outsideTarget, "outside", "utf8");
    const symlinkName = "symlink-test.md";
    fs.symlinkSync(outsideTarget, path.join(overflowDir, symlinkName));
    expect(readResultOverflow(overflowDir, symlinkName)).toBeNull();

    // Direct writeResultOverflow honors alreadyRedacted=false defense in depth
    const direct = writeResultOverflow({
      overflowDir,
      scopeKey: "direct",
      content: "token Bearer super_secret_bearer_token_9999",
    });
    expect(direct.ok).toBe(true);
    if (direct.ok) {
      const readBack = readResultOverflow(overflowDir, direct.fileName);
      expect(readBack).not.toContain("super_secret_bearer_token_9999");
      expect(readBack).toContain("[REDACTED]");
    }
  });

  it("degrades gracefully when overflow directory cannot be written", () => {
    const blockingFile = path.join(tmpDir, "not-a-directory");
    fs.writeFileSync(blockingFile, "block", "utf8");

    const longText = "z".repeat(6500);
    const res = settleDelegationResultWithOverflow({
      raw: longText,
      scopeKey: "del_degrade",
      overflowDir: blockingFile,
    });

    expect(res.overflowDegraded).toBe(true);
    expect(res.overflowFileName).toBeNull();
    expect(res.text.length).toBeLessThanOrEqual(RESULT_SURFACE_LIMITS.delegationSummary);
    expect(res.text).toContain("overflow unavailable");
  });

  it("redacts bot_dispatches.result_summary, keeps v15 schema unchanged, and preserves verdict on >6000-char review", async () => {
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const secretStore = new SecretStore({ dataDir: tmpDir });
    let scheduler!: BotScheduler;
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "test-host",
      getRosterMembers: () => ROSTER,
      getScheduler: () => scheduler,
    });
    scheduler = new BotScheduler({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getHostId: () => "test-host",
    });
    const coordinator = new BotDelegationCoordinator({
      botStore,
      memoryStore,
      botRuntime: runtime,
      getScheduler: () => scheduler,
      getHostId: () => "test-host",
      getRosterMembers: () => ROSTER,
    });

    try {
      // PR-A adds no overflow_path column; PR-B upgraded schema to v16; PR-1 upgraded to v17
      const db = new DatabaseSync(memoryStore.dbPath, { readOnly: true });
      const userVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(userVersion).toBe(17);
      const delegationCols = (
        db.prepare("PRAGMA table_info(bot_delegations)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(delegationCols).not.toContain("overflow_path");
      const dispatchCols = (
        db.prepare("PRAGMA table_info(bot_dispatches)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(dispatchCols).not.toContain("overflow_path");
      db.close();

      // bot_dispatches redacts secrets and caps at dispatchRecordSummary (2000) while preserving Markdown
      const dsp = memoryStore.createBotDispatch({
        sourceBotId: "review-bot",
        targetAgentId: "ag_worker",
        action: "create",
      });
      const updatedDsp = memoryStore.updateBotDispatchStatus(dsp.dispatchId, {
        status: "completed",
        resultSummary: `## Done\nBearer top_secret_dispatch_token_12345\n${"b".repeat(2500)}`,
      });
      expect(updatedDsp?.resultSummary).not.toBeNull();
      expect(updatedDsp!.resultSummary!.length).toBe(RESULT_SURFACE_LIMITS.dispatchRecordSummary);
      expect(updatedDsp!.resultSummary).toContain("## Done");
      expect(updatedDsp!.resultSummary).not.toContain("top_secret_dispatch_token_12345");
      expect(updatedDsp!.resultSummary).toContain("Bearer [REDACTED]");

      // >6000-char review ending with VERDICT: APPROVE persists overflow and parses verdict before truncation
      const bot = makeBotDefinition({
        id: "review-bot",
        name: "Review Bot",
        primaryAgentId: "ag_rev_primary",
      });
      botStore.upsertBot(bot);
      memoryStore.createDelegation({
        delegationId: "del_long_review",
        callerAgentId: "ag_caller",
        callerWorkspaceId: "ws_app",
        callerTitle: "Review large PR",
        actorMemberId: "alex",
        botId: bot.id,
        botName: bot.name,
        botThreadId: "thr_long_review",
        botAgentId: "ag_rev_1",
        taskSummary: "Review large PR",
        intent: "review_changes",
        mode: "async",
        status: "running",
        resultSummary: null,
        callbackDelivered: false,
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
        completedAt: null,
      });

      const longReview = [
        "## Review Notes",
        "",
        "Found secret ref: ghp_1234567890abcdef1234567890abcdef1234",
        "",
        "Detailed review finding line.\n".repeat(240),
        "VERDICT: APPROVE",
      ].join("\n");
      expect(longReview.length).toBeGreaterThan(RESULT_SURFACE_LIMITS.delegationSummary);

      await coordinator.handleBotTurnAfter({
        botAgentId: "ag_rev_1",
        outcomeKind: "completed",
        stopKind: "completed",
        asksUser: false,
        resultText: longReview,
        paseo: {
          agents: {
            ref: () => ({ current: () => undefined, send: async () => ({}) }),
          },
        } as never,
      });

      const settledDel = memoryStore.getDelegation("del_long_review");
      expect(settledDel?.status).toBe("completed");
      expect(settledDel?.verdict).toBe("approve");
      expect(settledDel?.resultSummary).not.toBeNull();
      expect(settledDel!.resultSummary!.length).toBeLessThanOrEqual(
        RESULT_SURFACE_LIMITS.delegationSummary,
      );
      expect(settledDel!.resultSummary).not.toContain("ghp_1234567890abcdef");

      const overflowDir = resolveResultOverflowDir(botStore.botsRootDir);
      const recovered = readResultOverflow(overflowDir, settledDel!.resultSummary!);
      expect(recovered).not.toBeNull();
      expect(recovered).toContain("VERDICT: APPROVE");
      expect(recovered).not.toContain("ghp_1234567890abcdef");
      expect(recovered).toContain("[REDACTED_TOKEN]");
    } finally {
      coordinator.dispose();
      memoryStore.close();
    }
  });

  it("keeps shared/result-settlement.ts pure, Hermes-safe, and prevents reversed fallback or inline caps", () => {
    const sharedSrc = fs.readFileSync(
      path.resolve(process.cwd(), "shared/result-settlement.ts"),
      "utf8",
    );
    expect(sharedSrc).not.toMatch(/from\s+["']node:/);
    expect(sharedSrc).not.toMatch(/\bfor\s*\(/);

    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), "index.server.ts"), "utf8");
    expect(serverSrc).not.toContain("artifacts.resultSummary || artifacts.assistantText");
    expect(serverSrc).not.toMatch(/\.slice\(0,\s*(240|400|1200|2000)\)/);

    const runtimeSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/bot-runtime.ts"),
      "utf8",
    );
    expect(runtimeSrc).not.toMatch(/\.slice\(0,\s*(240|400|1200|2000)\)/);
  });

  it("tail-anchors parseOverflowPointer against decoy pointers and avoids splitting UTF-16 surrogate pairs", () => {
    const decoy = formatOverflowPointer("decoy-11111111.md", 9000);
    const real = formatOverflowPointer("real-22222222.md", 9500);

    const withDecoyAndReal = `Body mentions ${decoy} in the middle\nmore text${real}`;
    expect(parseOverflowPointer(withDecoyAndReal)).toEqual({
      fileName: "real-22222222.md",
      relativePath: "result-overflow/real-22222222.md",
      originalChars: 9500,
    });

    const decoyOnly = `Body mentions ${decoy} in the middle\nfollowed by real conclusion.`;
    expect(parseOverflowPointer(decoyOnly)).toBeNull();

    // L1: emoji surrogate pair right at the UTF-16 boundary must not leave a lone high surrogate
    const emojiBoundary = `${"a".repeat(139)}🚀tail`;
    const settled = settleResultText(emojiBoundary, { surface: "delegationListSnippet" });
    expect(settled).toBe("a".repeat(139));
    expect(settled!.length).toBe(139);
  });

  it("writes overflow pointer for dispatchCallbackSummary and reads back full redacted content", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-overflow-cb-"));
    try {
      const longCb = `START_CB\n${"z".repeat(1600)}\nSECRET=sk-proj-1234567890abcdef1234`;
      const settled = settleDelegationResultWithOverflow({
        raw: longCb,
        scopeKey: "dsp_cb_test",
        overflowDir: tmpDir,
        surface: "dispatchCallbackSummary",
      });
      expect(settled.overflowDegraded).toBe(false);
      expect(settled.overflowFileName).not.toBeNull();
      expect(settled.text.length).toBeLessThanOrEqual(
        RESULT_SURFACE_LIMITS.dispatchCallbackSummary,
      );
      expect(parseOverflowPointer(settled.text)?.fileName).toBe(settled.overflowFileName);
      const recovered = readResultOverflow(tmpDir, settled.text);
      expect(recovered).not.toBeNull();
      expect(recovered).toContain("START_CB");
      expect(recovered).not.toContain("sk-proj-1234567890abcdef1234");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
