import { describe, expect, it } from "vitest";
import { extractDurablePreferenceCandidate } from "../shared/bots.js";

describe("extractDurablePreferenceCandidate", () => {
  describe("COO learned-2026-12.md regressions", () => {
    it("rejects all 3 [Bot Result · CTO (cto-91cc85)] automated replies", () => {
      const samples = [
        "[Bot Result · CTO (cto-91cc85)] 已完成排查，请记住后续先检查日志再重启。",
        "  [Bot Result · CTO (cto-91cc85) · Task ID: tsk_1 · status=completed]\n结论：以后默认使用 pnpm。",
        "[from @cto] [bot result · CTO (cto-91cc85)] 记住：PR 合并前跑完单测。",
      ];
      for (const sample of samples) {
        expect(extractDurablePreferenceCandidate(sample)).toBeNull();
      }
    });

    it("rejects unresolved lookup and ownership questions", () => {
      expect(
        extractDurablePreferenceCandidate("很好，那你要记住，默认查价格、定价在哪个表里查。"),
      ).toBeNull();
      expect(
        extractDurablePreferenceCandidate("1同意，2提pr。但你要记住pr谁来提？是cto还是ops？"),
      ).toBeNull();
    });

    it("keeps legitimate Chinese preferences", () => {
      const reloadRule = "你记住，以后重载这种事，你自己去做，或让@ops 去做别老让我做";
      const researchRule = "记住：去调研之前，应该拉取最新的代码，审核旧代码没意义";
      expect(extractDurablePreferenceCandidate(reloadRule)).toBe(reloadRule);
      expect(extractDurablePreferenceCandidate(researchRule)).toBe(researchRule);
    });
  });

  describe("automated and system prefixes", () => {
    it("rejects delegated, dispatched, system, and SYSTEM_MESSAGE prefixes case-insensitively", () => {
      const automated = [
        '[Delegated by Agent "COO" (agent-123)] 请记住以后优先使用 pnpm',
        "  [delegated by bot:coo] Remember to always run tests",
        "[Dispatched Agent Result]\n记住：默认使用 TypeScript strict mode",
        "[dispatched agent result] always use vitest",
        "[System] 记住：不要再提交调试日志",
        "  [system: notice] Remember to check CI status",
        "<SYSTEM_MESSAGE>记住：以后不要在主分支直推</SYSTEM_MESSAGE>",
        "  <system_message>\nAlways use feature branches\n</system_message>",
        "[from @jerry] [Bot Result · Ops (ops-1)] 记住：默认重启前先通知",
        "[Scheduled: Daily] Always use strict mode",
        "[Event: pr.opened] Remember to review diff",
        "[Manual Run] remember to check logs",
        "[dispatched by bot:cto] 记住：以后先跑 typecheck",
      ];
      for (const prompt of automated) {
        expect(extractDurablePreferenceCandidate(prompt)).toBeNull();
      }
    });
  });

  describe("questions and unresolved references", () => {
    it("rejects prompts containing English or Chinese question marks", () => {
      expect(
        extractDurablePreferenceCandidate("Remember to always run tests before merging?"),
      ).toBeNull();
      expect(extractDurablePreferenceCandidate("Should I prefer to use pnpm?")).toBeNull();
      expect(extractDurablePreferenceCandidate("记住，以后默认用 pnpm 吗？")).toBeNull();
    });

    it("rejects short unresolved interrogative clauses without concrete answers", () => {
      expect(extractDurablePreferenceCandidate("记住，以后 pr 谁来提。")).toBeNull();
      expect(extractDurablePreferenceCandidate("记住，以后什么时候跑。")).toBeNull();
      expect(extractDurablePreferenceCandidate("记住，以后这个问题怎么查。")).toBeNull();
      expect(extractDurablePreferenceCandidate("记住，默认定价去哪里找")).toBeNull();
    });

    it("preserves declarative Chinese and English preferences without false positives", () => {
      expect(extractDurablePreferenceCandidate("Remember to always run tests before merging")).toBe(
        "Remember to always run tests before merging",
      );
      expect(extractDurablePreferenceCandidate("[from @jerry] Always use pnpm over npm")).toBe(
        "Always use pnpm over npm",
      );
      expect(extractDurablePreferenceCandidate("记住：以后无论什么时候，都要先拉最新代码。")).toBe(
        "记住：以后无论什么时候，都要先拉最新代码。",
      );
      expect(extractDurablePreferenceCandidate("记住：不管怎么改，都不要动生产库。")).toBe(
        "记住：不管怎么改，都不要动生产库。",
      );
      expect(extractDurablePreferenceCandidate("记住：以后什么时候上线由 CTO 决定。")).toBe(
        "记住：以后什么时候上线由 CTO 决定。",
      );
      expect(extractDurablePreferenceCandidate("记住：以后谁来提 pr 都必须先跑单测。")).toBe(
        "记住：以后谁来提 pr 都必须先跑单测。",
      );
      expect(extractDurablePreferenceCandidate("记住：怎么查价格：查 pricing_v2 表。")).toBe(
        "记住：怎么查价格：查 pricing_v2 表。",
      );
    });
  });
});
