// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import {
  buildDefaultProgressReportMarkdown,
  readBotProgressReport,
  writeBotProgressReport,
} from "../server/progress-report.js";
import {
  buildProgressReportTimelineCardData,
  DEFAULT_TEAM_COLLAB_SETTINGS,
  normalizeProgressReportFileName,
  PROGRESS_REPORT_LATEST_FILENAME,
  PROGRESS_REPORT_LIMITS,
  PROGRESS_REPORT_MAX_BYTES,
  sanitizeProgressPrUrl,
  sanitizeProgressReportKey,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
  teamCollabBotsProgressReportReadRpc,
  truncateProgressText,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const ROSTER: TeamMemberProfile[] = [
  {
    id: "alice",
    name: "Alice Chen",
    email: "alice@acme.example",
    enabled: true,
    teams: ["fe"],
  },
  {
    id: "bob",
    name: "Bob Patel",
    email: "bob@acme.example",
    enabled: true,
    teams: ["be"],
  },
];

describe("shared/progress-report contracts and sanitizers", () => {
  it("uses hyphen-only timeline kind matching Paseo contribution id rules", () => {
    expect(TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND).toBe("team-collab-progress-report");
    expect(/^[a-z][a-z0-9-]*$/.test(TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND)).toBe(true);
    expect(TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION).toBe(1);
  });

  it("truncates strictly by Unicode code points (CJK + emoji surrogate pairs) after secret redaction", () => {
    const emojiInput = "😀😁😂🤣😃😄😅😆😉😊😋😎😍😘";
    const truncatedEmoji = truncateProgressText(emojiInput, 6);
    expect(Array.from(truncatedEmoji)).toHaveLength(6);
    expect(truncatedEmoji.endsWith("…")).toBe(true);

    const cjkInput = "一二三四五六七八九十甲乙丙丁戊己庚辛壬癸";
    const truncatedCjk = truncateProgressText(cjkInput, PROGRESS_REPORT_LIMITS.title);
    expect(Array.from(truncatedCjk)).toHaveLength(PROGRESS_REPORT_LIMITS.title);
    expect(truncatedCjk.endsWith("…")).toBe(true);

    const withSecret = "token Bearer sk-live-secret123456789012345678 done";
    const sanitized = truncateProgressText(withSecret, 60);
    expect(sanitized).not.toContain("secret1234567890");
    expect(sanitized).toContain("[REDACTED]");

    expect(truncateProgressText("abc\n   def\t\tghi", 20)).toBe("abc def ghi");
    expect(truncateProgressText("abcdef", 1)).toBe("…");
    expect(truncateProgressText("", 10)).toBe("");
    expect(truncateProgressText("abc", 0)).toBe("");
  });

  it("sanitizes prUrl strictly to http/https without embedded credentials", () => {
    expect(sanitizeProgressPrUrl("https://git.acme.example/acme/app/pull/12")).toBe(
      "https://git.acme.example/acme/app/pull/12",
    );
    expect(sanitizeProgressPrUrl("http://localhost:3000/pr/1")).toBe("http://localhost:3000/pr/1");
    expect(sanitizeProgressPrUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeProgressPrUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeProgressPrUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeProgressPrUrl("https://user:pass@git.acme.example/pr/1")).toBeNull();
    expect(sanitizeProgressPrUrl("not-a-url")).toBeNull();
    expect(sanitizeProgressPrUrl("https://git.acme.example/a\nb")).toBeNull();
  });

  it("caps card items at 12 and enforces every field limit", () => {
    const manyItems = Array.from({ length: 18 }, (_v, idx) => ({
      title: `主线任务标题-${idx}-超长字符测试一二三四五六七八九十`,
      statusLabel: `状态标签超长测试${idx}一二三四五`,
      statusTone: "warning" as const,
      done: `已完成步骤${idx}-😀😁😂🤣😃😄😅😆😉😊😋😎😍😘一二三四五六`,
      current: `当前节点${idx}-😀😁😂🤣😃😄😅😆😉😊😋😎😍😘一二三四五六七八`,
      next: `下一步动作${idx}-一二三四五六七八九十甲乙丙丁戊己`,
      prLabel: `PR #${idx}`,
      prUrl: idx % 2 === 0 ? `https://git.acme.example/pr/${idx}` : "javascript:alert(1)",
    }));

    const card = buildProgressReportTimelineCardData({
      botId: "release-bot",
      reportKey: "weekly-sync",
      fileName: "progress-weekly-sync.md",
      title: "超长报告标题测试一二三四五六七八九十甲乙丙丁",
      generatedAt: "2026-12-23T04:00:00.000Z",
      pendingDecisionCount: 2,
      pendingDecisionSummary:
        "待拍板摘要超长测试一二三四五六七八九十甲乙丙丁戊己庚辛壬癸一二三四五六七八九十",
      items: manyItems,
    });

    expect(card.items).toHaveLength(PROGRESS_REPORT_LIMITS.items);
    expect(Array.from(card.title).length).toBeLessThanOrEqual(PROGRESS_REPORT_LIMITS.title);
    expect(Array.from(card.pendingDecisionSummary ?? "").length).toBeLessThanOrEqual(
      PROGRESS_REPORT_LIMITS.pendingDecisionSummary,
    );
    for (const item of card.items) {
      expect(Array.from(item.title).length).toBeLessThanOrEqual(PROGRESS_REPORT_LIMITS.title);
      expect(Array.from(item.statusLabel).length).toBeLessThanOrEqual(
        PROGRESS_REPORT_LIMITS.statusLabel,
      );
      expect(Array.from(item.done).length).toBeLessThanOrEqual(PROGRESS_REPORT_LIMITS.done);
      expect(Array.from(item.current).length).toBeLessThanOrEqual(PROGRESS_REPORT_LIMITS.current);
      expect(Array.from(item.next).length).toBeLessThanOrEqual(PROGRESS_REPORT_LIMITS.next);
    }
    expect(card.items[0]?.prUrl).toBe("https://git.acme.example/pr/0");
    expect(card.items[1]?.prUrl).toBeNull();
    expect(card.items[1]?.prLabel).toBeNull();
  });

  it("normalizes filenames strictly and rejects traversal tokens", () => {
    expect(normalizeProgressReportFileName(undefined)).toBe(PROGRESS_REPORT_LATEST_FILENAME);
    expect(normalizeProgressReportFileName("progress-release_2026-12.md")).toBe(
      "progress-release_2026-12.md",
    );
    expect(sanitizeProgressReportKey("Progress-My Feature!.md")).toBe("my-feature");

    for (const bad of [
      "../progress-latest.md",
      "reports/progress-latest.md",
      "progress-a\\b.md",
      "progress-bad\0.md",
      "notes.md",
      "progress-.md",
      "progress-UPPER.md",
      "",
      "   ",
    ]) {
      expect(
        () => normalizeProgressReportFileName(bad),
        `should reject ${JSON.stringify(bad)}`,
      ).toThrow();
    }
  });
});

describe("server/progress-report storage, security, tool, and RPC", () => {
  let tmpDir: string;
  let botStore: BotStore;
  let memoryStore: BotMemoryStore;
  let teardown: PluginCleanup | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-progress-report-"));
    botStore = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(botStore);
    teardown = undefined;
  });

  afterEach(async () => {
    if (typeof teardown === "function") {
      await teardown();
      teardown = undefined;
    }
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("builds 4-section default markdown and redacts secrets on write and read", () => {
    const md = buildDefaultProgressReportMarkdown({
      botId: "bot-a",
      reportKey: "sync",
      title: "迭代进展",
      generatedAt: "2026-12-23T04:00:00.000Z",
      pendingDecisionCount: 1,
      pendingDecisionSummary: "是否开启灰度 password=supersecret123",
      items: [
        {
          title: "链路 A | 分组",
          statusLabel: "复审中",
          done: "清理旧逻辑 sk-proj-abcdef1234567890",
          current: "等待 review",
          next: "合入主线",
          prLabel: "PR #10",
          prUrl: "https://git.acme.example/acme/repo/pull/10",
        },
        {
          title: "链路 B",
          statusLabel: "阻塞",
          done: "-",
          current: "坏链接校验",
          next: "修复",
          prUrl: "javascript:alert(1)",
        },
      ],
    });

    expect(md).toContain("## 总览与待拍板");
    expect(md).toContain("## 主线明细");
    expect(md).toContain("## 验证与复审");
    expect(md).toContain("## 后续排期");
    expect(md).toContain("链路 A \\| 分组");
    expect(md).toContain("[PR #10](https://git.acme.example/acme/repo/pull/10)");
    expect(md).not.toContain("javascript:alert(1)");
    expect(md).not.toContain("supersecret123");
    expect(md).not.toContain("sk-proj-abcdef1234567890");
  });

  it("writes progress-<key>.md and progress-latest.md atomically with 0700/0600 permissions and redacts on read", () => {
    botStore.upsertBot(
      makeBotDefinition({
        id: "alice-bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      }),
    );

    const written = writeBotProgressReport({
      botStore,
      botId: "alice-bot",
      reportKey: "cutover-v1",
      title: "发布报告",
      pendingDecisionCount: 1,
      pendingDecisionSummary: "确认灰度",
      items: [
        {
          title: "主线一",
          statusLabel: "进行中",
          done: "完成接口",
          current: "联调",
          next: "提测",
        },
      ],
      markdown: "# 发布\n\nBearer sk-live-secret1234567890123456\n",
    });

    expect(written.fileName).toBe("progress-cutover-v1.md");
    expect(fs.existsSync(written.localPath)).toBe(true);
    expect(fs.existsSync(written.latestPath)).toBe(true);
    expect(path.basename(written.latestPath)).toBe(PROGRESS_REPORT_LATEST_FILENAME);

    if (process.platform !== "win32") {
      const dirMode = fs.statSync(path.dirname(written.localPath)).mode & 0o777;
      const fileMode = fs.statSync(written.localPath).mode & 0o777;
      const latestMode = fs.statSync(written.latestPath).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
      expect(latestMode).toBe(0o600);
    }

    const diskText = fs.readFileSync(written.localPath, "utf8");
    expect(diskText).not.toContain("secret1234567890123456");

    // Inject raw secret directly onto disk to verify read-side redaction as well
    fs.writeFileSync(written.localPath, "# 直接落盘\n\nghp_1234567890abcdefghijklmnop\n", "utf8");
    const readRes = readBotProgressReport({
      botStore,
      botId: "alice-bot",
      actorMemberId: "alice",
      fileName: "progress-cutover-v1.md",
      getRosterMembers: () => ROSTER,
    });
    expect(readRes.found).toBe(true);
    expect(readRes.markdown).not.toContain("ghp_1234567890abcdefghijklmnop");
    expect(readRes.markdown).toContain("[REDACTED_TOKEN]");
    expect(readRes.localPath).toBe(fs.realpathSync(written.localPath));
  });

  it("rejects reports exceeding 128KB UTF-8 on both write and read", () => {
    botStore.upsertBot(
      makeBotDefinition({
        id: "size-bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      }),
    );

    const oversized = "中".repeat(Math.ceil((PROGRESS_REPORT_MAX_BYTES + 100) / 3));
    expect(() =>
      writeBotProgressReport({
        botStore,
        botId: "size-bot",
        reportKey: "huge",
        items: [{ title: "x", statusLabel: "ok" }],
        markdown: oversized,
      }),
    ).toThrow(/131072|limit|exceed/i);

    const reportsDir = path.join(botStore.resolveBotDir("size-bot"), "reports");
    fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(reportsDir, "progress-big.md"), oversized, "utf8");

    expect(() =>
      readBotProgressReport({
        botStore,
        botId: "size-bot",
        actorMemberId: "alice",
        fileName: "progress-big.md",
        getRosterMembers: () => ROSTER,
      }),
    ).toThrow(/131072|limit|exceed/i);
  });

  it("rejects symlink overwrite/escape and directory targets on both write and read", () => {
    botStore.upsertBot(
      makeBotDefinition({
        id: "sym-bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      }),
    );
    const botDir = botStore.ensureBotDir("sym-bot");
    const reportsDir = path.join(botDir, "reports");
    fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });

    const outsideSecret = path.join(tmpDir, "outside.md");
    fs.writeFileSync(outsideSecret, "TOP SECRET", "utf8");
    const symFile = path.join(reportsDir, "progress-evil.md");
    fs.symlinkSync(outsideSecret, symFile);

    expect(() =>
      writeBotProgressReport({
        botStore,
        botId: "sym-bot",
        reportKey: "evil",
        items: [{ title: "x", statusLabel: "ok" }],
      }),
    ).toThrow(/symlink/i);
    expect(fs.readFileSync(outsideSecret, "utf8")).toBe("TOP SECRET");

    expect(() =>
      readBotProgressReport({
        botStore,
        botId: "sym-bot",
        actorMemberId: "alice",
        fileName: "progress-evil.md",
        getRosterMembers: () => ROSTER,
      }),
    ).toThrow(/symlink/i);

    const dirAsFile = path.join(reportsDir, "progress-dir.md");
    fs.mkdirSync(dirAsFile);
    expect(() =>
      readBotProgressReport({
        botStore,
        botId: "sym-bot",
        actorMemberId: "alice",
        fileName: "progress-dir.md",
        getRosterMembers: () => ROSTER,
      }),
    ).toThrow(/non-file|regular file/i);

    // Symlinked reports/ directory escape
    botStore.upsertBot(
      makeBotDefinition({
        id: "symdir-bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      }),
    );
    const symdirBotDir = botStore.ensureBotDir("symdir-bot");
    const outsideDir = path.join(tmpDir, "outside-reports");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(symdirBotDir, "reports"));

    expect(() =>
      writeBotProgressReport({
        botStore,
        botId: "symdir-bot",
        reportKey: "escape",
        items: [{ title: "x", statusLabel: "ok" }],
      }),
    ).toThrow(/symlink/i);

    expect(() =>
      readBotProgressReport({
        botStore,
        botId: "symdir-bot",
        actorMemberId: "alice",
        fileName: "progress-latest.md",
        getRosterMembers: () => ROSTER,
      }),
    ).toThrow(/symlink/i);
  });

  it("enforces fail-closed canMemberViewBot ACL across personal, team, and deleted bots", () => {
    botStore.upsertBot(
      makeBotDefinition({
        id: "alice-personal",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      }),
    );
    botStore.upsertBot(
      makeBotDefinition({
        id: "fe-team-bot",
        scope: "team",
        ownerMemberId: "alice",
        teamSlug: "fe",
        maintainerMemberIds: [],
      }),
    );

    writeBotProgressReport({
      botStore,
      botId: "alice-personal",
      reportKey: "p1",
      items: [{ title: "Private", statusLabel: "ok" }],
    });
    writeBotProgressReport({
      botStore,
      botId: "fe-team-bot",
      reportKey: "t1",
      items: [{ title: "Team", statusLabel: "ok" }],
    });

    // Cross-member personal bot -> fail-closed
    expect(
      readBotProgressReport({
        botStore,
        botId: "alice-personal",
        actorMemberId: "bob",
        fileName: "progress-p1.md",
        getRosterMembers: () => ROSTER,
      }),
    ).toEqual({
      found: false,
      markdown: "",
      updatedAt: null,
      fileName: "progress-p1.md",
      localPath: null,
    });

    // Owner personal bot -> allowed
    expect(
      readBotProgressReport({
        botStore,
        botId: "alice-personal",
        actorMemberId: "alice",
        fileName: "progress-p1.md",
        getRosterMembers: () => ROSTER,
      }).found,
    ).toBe(true);

    // Cross-team bot -> fail-closed
    expect(
      readBotProgressReport({
        botStore,
        botId: "fe-team-bot",
        actorMemberId: "bob",
        fileName: "progress-t1.md",
        getRosterMembers: () => ROSTER,
      }).found,
    ).toBe(false);

    // Same team member -> allowed
    expect(
      readBotProgressReport({
        botStore,
        botId: "fe-team-bot",
        actorMemberId: "alice",
        fileName: "progress-t1.md",
        getRosterMembers: () => ROSTER,
      }).found,
    ).toBe(true);

    // Deleted / unknown bot with leftover file on disk -> fail-closed without reading disk
    const orphanReportsDir = path.join(botStore.resolveBotDir("deleted-bot"), "reports");
    fs.mkdirSync(orphanReportsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(orphanReportsDir, "progress-latest.md"), "SHOULD NOT READ", "utf8");
    const deletedRes = readBotProgressReport({
      botStore,
      botId: "deleted-bot",
      actorMemberId: "alice",
      fileName: "progress-latest.md",
      getRosterMembers: () => ROSTER,
    });
    expect(deletedRes).toEqual({
      found: false,
      markdown: "",
      updatedAt: null,
      fileName: "progress-latest.md",
      localPath: null,
    });
  });

  it("registers bot_report_progress tool, appends timeline card, resolves thread agentId, and degrades on append errors", async () => {
    const bot = makeBotDefinition({
      id: "tool-bot",
      scope: "personal",
      ownerMemberId: "alice",
      teamSlug: null,
    });
    botStore.upsertBot(bot);
    memoryStore.upsertThread({
      threadId: "thr_report_1",
      botId: bot.id,
      agentId: "ag_from_thread",
      title: "Report Thread",
      isPrimary: true,
      createdByMemberId: "alice",
      createdAt: "2026-12-23T00:00:00.000Z",
      lastActivityAt: "2026-12-23T00:00:00.000Z",
    });

    const tools = createBotBuiltinTools({
      bot,
      hostId: "local",
      botStore,
      memoryStore,
      sourceThreadId: "thr_report_1",
    });
    const reportTool = tools.find((t) => t.name === "bot_report_progress");
    expect(reportTool).toBeDefined();

    const appended: unknown[] = [];
    const appendFn = vi.fn(async (entry: unknown) => {
      appended.push(entry);
    });
    const mockPaseo = {
      agents: {
        ref: vi.fn((id: string) => ({
          id,
          current: () => ({ status: "idle", archivedAt: null }),
          timeline: { append: appendFn },
        })),
      },
    };

    const res = await reportTool!.execute(
      {
        reportKey: "daily-standup",
        title: "每日进展",
        pendingDecisionCount: 1,
        pendingDecisionSummary: "确认上线时间",
        items: [{ title: "支付优化", statusLabel: "复审中", current: "等 PR 合并" }],
      },
      { agent: { id: "" }, paseo: mockPaseo, signal: new AbortController().signal } as never,
    );

    expect(res.isError).toBeUndefined();
    expect(res.text).toContain("1 句");
    expect(mockPaseo.agents.ref).toHaveBeenCalledWith("ag_from_thread");
    expect(appended).toHaveLength(1);
    const cardItem = appended[0] as {
      type: string;
      id: string;
      kind: string;
      version: number;
      data: { botId: string; fileName: string; pendingDecisionCount: number };
    };
    expect(cardItem.type).toBe("plugin");
    expect(cardItem.id.startsWith("prep_")).toBe(true);
    expect(cardItem.kind).toBe(TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND);
    expect(cardItem.version).toBe(TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION);
    expect(cardItem.data.botId).toBe("tool-bot");
    expect(cardItem.data.fileName).toBe("progress-daily-standup.md");

    // Closed agent should skip append cleanly
    const closedAppend = vi.fn(async () => {});
    const closedPaseo = {
      agents: {
        ref: vi.fn(() => ({
          current: () => ({ status: "closed", archivedAt: null }),
          timeline: { append: closedAppend },
        })),
      },
    };
    const closedRes = await reportTool!.execute(
      { reportKey: "closed-check", items: [{ title: "A", statusLabel: "ok" }] },
      {
        agent: { id: "ag_closed" },
        paseo: closedPaseo,
        signal: new AbortController().signal,
      } as never,
    );
    expect(closedAppend).not.toHaveBeenCalled();
    expect((closedRes.structuredContent as { cardAppended: boolean }).cardAppended).toBe(false);

    // Append error logs warning and does not fail tool
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failingPaseo = {
      agents: {
        ref: vi.fn(() => ({
          current: () => ({ status: "idle", archivedAt: null }),
          timeline: {
            append: vi.fn(async () => {
              throw new Error("timeline down");
            }),
          },
        })),
      },
    };
    const failRes = await reportTool!.execute(
      { reportKey: "warn-check", items: [{ title: "B", statusLabel: "ok" }] },
      {
        agent: { id: "ag_err" },
        paseo: failingPaseo,
        signal: new AbortController().signal,
      } as never,
    );
    expect(failRes.isError).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("timeline down"));
    warnSpy.mockRestore();
  });

  it("handles team_collab.bots.progress_report_read.request in index.server.ts with ACL and traversal guards", async () => {
    const serverDir = path.join(tmpDir, "srv");
    fs.mkdirSync(serverDir, { recursive: true });
    const srvBotStore = new BotStore({ dataDir: serverDir });
    srvBotStore.upsertBot(
      makeBotDefinition({
        id: "srv-alice-bot",
        scope: "personal",
        ownerMemberId: "alice",
        teamSlug: null,
      }),
    );
    writeBotProgressReport({
      botStore: srvBotStore,
      botId: "srv-alice-bot",
      reportKey: "srv-rep",
      items: [{ title: "API", statusLabel: "已合并" }],
    });

    const rpcHandlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
    const pendingReads: Promise<unknown>[] = [];
    const server: PluginServerContext = {
      registerSettings(definition) {
        return {
          read: () => {
            const p = Promise.resolve({
              status: "ready" as const,
              revision: "rev_1",
              values: definition.schema.parse({
                ...DEFAULT_TEAM_COLLAB_SETTINGS,
                members: ROSTER,
              }),
            });
            pendingReads.push(p);
            return p;
          },
          subscribe: () => () => {},
        };
      },
      handle(contract, handler) {
        rpcHandlers.set(contract.name, async (input, ctx) =>
          (handler as (i: unknown, c: unknown) => unknown)(input, ctx),
        );
      },
      addHook() {
        return () => {};
      },
      on() {
        return () => {};
      },
      before() {
        return () => {};
      },
      registerProvider() {},
      registerUsageSource() {},
      registerWorktreeManager() {
        return () => {};
      },
      registerTunnelProvider() {
        return () => {};
      },
      notifications: { send: async () => ({ status: "deduplicated" }) },
    };

    teardown = contribute(server, { dataDir: serverDir });
    await Promise.allSettled(pendingReads);

    const handler = rpcHandlers.get(teamCollabBotsProgressReportReadRpc.name);
    expect(handler).toBeDefined();

    const allowed = (await handler!(
      { botId: "srv-alice-bot", actorMemberId: "alice", fileName: "progress-srv-rep.md" },
      { paseo: undefined },
    )) as { found: boolean; markdown: string };
    expect(allowed.found).toBe(true);
    expect(allowed.markdown).toContain("API");

    const denied = (await handler!(
      { botId: "srv-alice-bot", actorMemberId: "bob", fileName: "progress-srv-rep.md" },
      { paseo: undefined },
    )) as { found: boolean };
    expect(denied.found).toBe(false);

    await expect(
      handler!(
        { botId: "srv-alice-bot", actorMemberId: "alice", fileName: "../secrets.json" },
        { paseo: undefined },
      ),
    ).rejects.toThrow(/invalid progress report filename/i);
  });
});
