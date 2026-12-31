import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore, applyExactLiteralReplace } from "../server/bot-memory.js";
import {
  ARCHIVE_CORE_MEMORY_WRITE_ERROR,
  BOT_MEMORY_SNAPSHOT_DIR_NAME,
  BOT_MEMORY_SNAPSHOT_MAX_PER_FILE,
  BotStore,
  normalizeArchiveMemoryRelPath,
} from "../server/bot-store.js";
import { TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_MARKDOWN } from "../server/builtin-skills/team-collab-memory-knowledge.js";
import { DEFAULT_BOT_MEMORY_POLICY } from "../shared/contracts.js";

function listFilesRecursive(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) {
    return [];
  }
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
  };
  walk(rootDir);
  return out.sort();
}

function makeMockContext(cwd: string) {
  return {
    agent: {
      id: "ag_mem_test",
      workspaceId: null,
      parentAgentId: null,
      provider: "claude",
      cwd,
      title: "Memory Test",
      background: false,
      metadata: {},
    },
    paseo: {} as PluginHookContext["paseo"],
    signal: new AbortController().signal,
  };
}

function snapshotBucketKey(canonicalRelPath: string): string {
  const hashHex = crypto
    .createHash("sha256")
    .update(canonicalRelPath, "utf8")
    .digest("hex")
    .slice(0, 16);
  const slug =
    canonicalRelPath
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "doc";
  return `${slug}--${hashHex}`;
}

describe("bot_memory_write str_replace & pre-overwrite snapshots", () => {
  let tmpDir: string;
  let store: BotStore;
  let memoryStore: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-mem-snap-"));
    store = new BotStore({ dataDir: tmpDir });
    memoryStore = new BotMemoryStore(store);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    memoryStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("replaces a unique literal match in core and archive files, updates FTS, and saves old snapshot", async () => {
    const botId = "snap-bot";
    store.ensureBotDir(botId, "# Soul", "Line A\nold_core_token\nLine C\n");
    store.writeArchiveMemory(botId, "memory/topics/ops.md", "Host: alpha\nold_topic_token\n");

    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    const coreRes = await writeTool.execute(
      {
        target: "core",
        mode: "str_replace",
        oldText: "old_core_token",
        newText: "new_core_token",
      },
      ctx,
    );
    expect(coreRes.isError).toBeUndefined();
    expect(store.readCoreMemory(botId).content).toBe("Line A\nnew_core_token\nLine C\n");

    const archiveRes = await writeTool.execute(
      {
        target: "archive",
        relPath: "memory/topics/ops.md",
        mode: "str_replace",
        oldText: "old_topic_token",
        newText: "new_topic_token",
      },
      ctx,
    );
    expect(archiveRes.isError).toBeUndefined();
    expect(store.readArchiveMemory(botId, "memory/topics/ops.md")?.content).toBe(
      "Host: alpha\nnew_topic_token\n",
    );

    // FTS reflects new content and does not match removed old tokens.
    expect(memoryStore.searchMemory(botId, "new_core_token", 10).map((h) => h.relPath)).toEqual([
      "MEMORY.md",
    ]);
    expect(memoryStore.searchMemory(botId, "new_topic_token", 10).map((h) => h.relPath)).toEqual([
      "memory/topics/ops.md",
    ]);
    expect(memoryStore.searchMemory(botId, "old_core_token", 10)).toEqual([]);
    expect(memoryStore.searchMemory(botId, "old_topic_token", 10)).toEqual([]);

    // Snapshots store old content outside memory/.
    const snapshotsDir = store.resolveBotMemorySnapshotsDir(botId);
    expect(snapshotsDir).toBe(path.join(store.resolveBotDir(botId), BOT_MEMORY_SNAPSHOT_DIR_NAME));
    const coreBucket = path.join(snapshotsDir, "shared", snapshotBucketKey("MEMORY.md"));
    const topicBucket = path.join(
      snapshotsDir,
      "shared",
      snapshotBucketKey("memory/topics/ops.md"),
    );
    const coreSnaps = fs.readdirSync(coreBucket);
    const topicSnaps = fs.readdirSync(topicBucket);
    expect(coreSnaps).toHaveLength(1);
    expect(topicSnaps).toHaveLength(1);
    expect(fs.readFileSync(path.join(coreBucket, coreSnaps[0]!), "utf8")).toBe(
      "Line A\nold_core_token\nLine C\n",
    );
    expect(fs.readFileSync(path.join(topicBucket, topicSnaps[0]!), "utf8")).toBe(
      "Host: alpha\nold_topic_token\n",
    );

    // Check snapshots are NOT listed by listArchiveMemories or present in SQLite tables.
    expect(
      store.listArchiveMemories(botId, { includePrivate: true }).map((d) => d.relPath),
    ).toEqual(["memory/topics/ops.md"]);
    const db = new DatabaseSync(path.join(store.botsRootDir, "bots.sqlite"));
    try {
      const docPaths = (
        db.prepare(`SELECT rel_path FROM bot_memory_docs WHERE bot_id = ?`).all(botId) as Array<{
          rel_path: string;
        }>
      ).map((r) => r.rel_path);
      const ftsPaths = (
        db.prepare(`SELECT rel_path FROM bot_memory_fts WHERE bot_id = ?`).all(botId) as Array<{
          rel_path: string;
        }>
      ).map((r) => r.rel_path);
      expect(docPaths.some((p) => p.includes(BOT_MEMORY_SNAPSHOT_DIR_NAME))).toBe(false);
      expect(ftsPaths.some((p) => p.includes(BOT_MEMORY_SNAPSHOT_DIR_NAME))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("fails closed on 0 matches, >1 matches (including overlapping substrings), and missing files without snapshots", async () => {
    const botId = "fail-closed-bot";
    store.ensureBotDir(botId, "# Soul", "dup dup\naaa\n");
    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    // 0 matches
    const zeroRes = await writeTool.execute(
      { target: "core", mode: "str_replace", oldText: "missing", newText: "x" },
      ctx,
    );
    expect(zeroRes.isError).toBe(true);
    expect(zeroRes.text).toMatch(/0 times/);

    // Disjoint duplicate (>1 matches)
    const dupRes = await writeTool.execute(
      { target: "core", mode: "str_replace", oldText: "dup", newText: "one" },
      ctx,
    );
    expect(dupRes.isError).toBe(true);
    expect(dupRes.text).toMatch(/2 times/);
    expect(dupRes.text).toMatch(/context/i);

    // Overlapping duplicate ("aa" in "aaa" has 2 match positions)
    const overlapRes = await writeTool.execute(
      { target: "core", mode: "str_replace", oldText: "aa", newText: "bb" },
      ctx,
    );
    expect(overlapRes.isError).toBe(true);
    expect(overlapRes.text).toMatch(/2 times/);

    // Missing archive file
    const missingArchiveRes = await writeTool.execute(
      {
        target: "archive",
        relPath: "memory/topics/does-not-exist.md",
        mode: "str_replace",
        oldText: "foo",
        newText: "bar",
      },
      ctx,
    );
    expect(missingArchiveRes.isError).toBe(true);
    expect(missingArchiveRes.text).toMatch(/not found/i);

    // Missing core file
    const missingCoreBot = "missing-core-bot";
    const missingCoreTools = memoryStore.createBotMemoryTools(
      missingCoreBot,
      DEFAULT_BOT_MEMORY_POLICY,
    );
    const missingCoreWrite = missingCoreTools.find((t) => t.name === "bot_memory_write")!;
    const missingCoreRes = await missingCoreWrite.execute(
      { target: "core", mode: "str_replace", oldText: "foo", newText: "bar" },
      makeMockContext(store.resolveBotDir(missingCoreBot)),
    );
    expect(missingCoreRes.isError).toBe(true);
    expect(missingCoreRes.text).toMatch(/not found/i);

    // Original core file unchanged and no snapshots created.
    expect(store.readCoreMemory(botId).content).toBe("dup dup\naaa\n");
    expect(listFilesRecursive(store.resolveBotMemorySnapshotsDir(botId))).toEqual([]);
  });

  it("validates oldText/newText/content strictly in both schema and execute paths", async () => {
    const botId = "validate-bot";
    store.ensureBotDir(botId, "# Soul", "alpha beta\n");
    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    // Direct helper / runtime validation
    expect(applyExactLiteralReplace("hello", "", "x", "MEMORY.md").ok).toBe(false);
    expect(applyExactLiteralReplace("hello", undefined, "x", "MEMORY.md").ok).toBe(false);
    expect(applyExactLiteralReplace("hello", 123, "x", "MEMORY.md").ok).toBe(false);
    expect(applyExactLiteralReplace("hello", "he", undefined, "MEMORY.md").ok).toBe(false);
    expect(applyExactLiteralReplace("hello", "he", 42, "MEMORY.md").ok).toBe(false);

    const badOldEmpty = await writeTool.execute(
      { target: "core", mode: "str_replace", oldText: "", newText: "x" },
      ctx,
    );
    expect(badOldEmpty.isError).toBe(true);

    const badOldMissing = await writeTool.execute(
      { target: "core", mode: "str_replace", newText: "x" },
      ctx,
    );
    expect(badOldMissing.isError).toBe(true);

    const badNewMissing = await writeTool.execute(
      { target: "core", mode: "str_replace", oldText: "alpha" },
      ctx,
    );
    expect(badNewMissing.isError).toBe(true);

    const badAppendNoContent = await writeTool.execute({ target: "core", mode: "append" }, ctx);
    expect(badAppendNoContent.isError).toBe(true);

    const badReplaceNoContent = await writeTool.execute({ target: "core", mode: "replace" }, ctx);
    expect(badReplaceNoContent.isError).toBe(true);

    // Zod schema checks
    expect(
      writeTool.input.safeParse({
        target: "core",
        mode: "str_replace",
        oldText: "",
        newText: "x",
      }).success,
    ).toBe(false);
    expect(
      writeTool.input.safeParse({
        target: "core",
        mode: "str_replace",
        oldText: "alpha",
        newText: "",
      }).success,
    ).toBe(true);
    expect(
      writeTool.input.safeParse({
        target: "core",
        mode: "str_replace",
        oldText: 123,
        newText: "x",
      }).success,
    ).toBe(false);
    expect(
      writeTool.input.safeParse({
        target: "core",
        mode: "str_replace",
        oldText: "alpha",
        newText: 123,
      }).success,
    ).toBe(false);

    expect(store.readCoreMemory(botId).content).toBe("alpha beta\n");
    expect(listFilesRecursive(store.resolveBotMemorySnapshotsDir(botId))).toEqual([]);
  });

  it("supports empty newText deletion, regex metacharacters, UTF-8 multibyte text, and $ replacement literals", async () => {
    const botId = "literal-bot";
    const initial = "Keep\nREMOVE_ME\nRegex: .*+?^${}()|[]\\ end\n中文记忆 🚀 状态：旧\n";
    store.ensureBotDir(botId, "# Soul", initial);
    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    // Delete with newText: ""
    const delRes = await writeTool.execute(
      { target: "core", mode: "str_replace", oldText: "REMOVE_ME\n", newText: "" },
      ctx,
    );
    expect(delRes.isError).toBeUndefined();
    expect(store.readCoreMemory(botId).content).not.toContain("REMOVE_ME");

    // Regex metacharacters matched literally & $&/$1 inserted literally
    const regexRes = await writeTool.execute(
      {
        target: "core",
        mode: "str_replace",
        oldText: ".*+?^${}()|[]\\",
        newText: "$&$1$$LITERAL",
      },
      ctx,
    );
    expect(regexRes.isError).toBeUndefined();
    expect(store.readCoreMemory(botId).content).toContain("Regex: $&$1$$LITERAL end");

    // UTF-8 multibyte replacement
    const utf8Res = await writeTool.execute(
      {
        target: "core",
        mode: "str_replace",
        oldText: "中文记忆 🚀 状态：旧",
        newText: "中文记忆 ✅ 状态：新",
      },
      ctx,
    );
    expect(utf8Res.isError).toBeUndefined();
    expect(store.readCoreMemory(botId).content).toContain("中文记忆 ✅ 状态：新");
  });

  it("treats oldText === newText and identical replace as no-ops without rewriting or snapshotting", async () => {
    const botId = "noop-bot";
    store.ensureBotDir(botId, "# Soul", "unchanged core\n");
    const corePath = path.join(store.resolveBotDir(botId), "MEMORY.md");
    const oldTime = new Date("2026-01-01T00:00:00.000Z");
    fs.utimesSync(corePath, oldTime, oldTime);
    const mtimeBefore = fs.statSync(corePath).mtimeMs;

    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    const sameStrReplace = await writeTool.execute(
      {
        target: "core",
        mode: "str_replace",
        oldText: "unchanged core",
        newText: "unchanged core",
      },
      ctx,
    );
    expect(sameStrReplace.isError).toBeUndefined();
    expect((sameStrReplace.structuredContent as { unchanged?: boolean }).unchanged).toBe(true);

    const sameReplace = await writeTool.execute(
      { target: "core", mode: "replace", content: "unchanged core" },
      ctx,
    );
    expect(sameReplace.isError).toBeUndefined();
    expect((sameReplace.structuredContent as { unchanged?: boolean }).unchanged).toBe(true);

    expect(fs.statSync(corePath).mtimeMs).toBe(mtimeBefore);
    expect(listFilesRecursive(store.resolveBotMemorySnapshotsDir(botId))).toEqual([]);
  });

  it("snapshots only when replace overwrites existing content, never on append or new file creation", async () => {
    const botId = "mode-snap-bot";
    store.ensureBotDir(botId, "# Soul", "core v1\n");
    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    // append on core -> no snapshot
    await writeTool.execute({ target: "core", mode: "append", content: "core append" }, ctx);
    expect(listFilesRecursive(store.resolveBotMemorySnapshotsDir(botId))).toEqual([]);

    // create new archive file with replace -> no snapshot
    await writeTool.execute(
      { target: "archive", relPath: "memory/topics/new.md", mode: "replace", content: "v1" },
      ctx,
    );
    expect(listFilesRecursive(store.resolveBotMemorySnapshotsDir(botId))).toEqual([]);

    // append on existing archive file -> no snapshot
    await writeTool.execute(
      { target: "archive", relPath: "memory/topics/new.md", mode: "append", content: "v1 extra" },
      ctx,
    );
    expect(listFilesRecursive(store.resolveBotMemorySnapshotsDir(botId))).toEqual([]);

    // replace on existing archive file -> snapshot captures previous full content
    const beforeOverwrite = store.readArchiveMemory(botId, "memory/topics/new.md")!.content;
    await writeTool.execute(
      { target: "archive", relPath: "memory/topics/new.md", mode: "replace", content: "v2" },
      ctx,
    );
    const allSnaps = listFilesRecursive(store.resolveBotMemorySnapshotsDir(botId));
    expect(allSnaps).toHaveLength(1);
    expect(fs.readFileSync(allSnaps[0]!, "utf8")).toBe(beforeOverwrite);
  });

  it("rolls snapshots per file keeping at most N latest versions independently across files", async () => {
    const botId = "rolling-bot";
    store.ensureBotDir(botId, "# Soul", "core v0\n");
    store.writeArchiveMemory(botId, "memory/topics/a.md", "a v0\n");
    store.writeArchiveMemory(botId, "memory/topics/b.md", "b v0\n");

    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    const totalWrites = BOT_MEMORY_SNAPSHOT_MAX_PER_FILE + 4;
    for (let i = 1; i <= totalWrites; i += 1) {
      await writeTool.execute(
        {
          target: "archive",
          relPath: "memory/topics/a.md",
          mode: "replace",
          content: `a v${i}`,
        },
        ctx,
      );
    }
    await writeTool.execute(
      { target: "archive", relPath: "memory/topics/b.md", mode: "replace", content: "b v1" },
      ctx,
    );

    const snapshotsDir = store.resolveBotMemorySnapshotsDir(botId);
    const bucketA = path.join(snapshotsDir, "shared", snapshotBucketKey("memory/topics/a.md"));
    const bucketB = path.join(snapshotsDir, "shared", snapshotBucketKey("memory/topics/b.md"));
    const filesA = fs.readdirSync(bucketA).sort();
    const filesB = fs.readdirSync(bucketB).sort();

    expect(filesA).toHaveLength(BOT_MEMORY_SNAPSHOT_MAX_PER_FILE);
    expect(filesB).toHaveLength(1);
    expect(fs.readFileSync(path.join(bucketB, filesB[0]!), "utf8")).toBe("b v0\n");

    const contentsA = filesA.map((f) => fs.readFileSync(path.join(bucketA, f), "utf8").trim());
    // Oldest kept should be v4, newest kept should be v13.
    expect(contentsA[0]).toBe(`a v${totalWrites - BOT_MEMORY_SNAPSHOT_MAX_PER_FILE}`);
    expect(contentsA[contentsA.length - 1]).toBe(`a v${totalWrites - 1}`);
  });

  it("enforces MEMORY.md byte budget before creating snapshots", async () => {
    const botId = "budget-bot";
    const maxBytes = 64;
    store.ensureBotDir(botId, "# Soul", "short_tag\n");
    const tools = memoryStore.createBotMemoryTools(botId, {
      ...DEFAULT_BOT_MEMORY_POLICY,
      coreMemoryMaxBytes: maxBytes,
    });
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    // Pre-fill snapshots directory with 10 huge snapshots to prove they never count against MEMORY.md budget.
    for (let i = 0; i < 10; i += 1) {
      store.saveMemorySnapshot(botId, "MEMORY.md", "X".repeat(2048));
    }
    const coreRes = await writeTool.execute(
      { target: "core", mode: "str_replace", oldText: "short_tag", newText: "tiny" },
      ctx,
    );
    expect(coreRes.isError).toBeUndefined();
    expect(store.readCoreMemory(botId).content).toBe("tiny\n");

    // Now trigger an oversized replacement and ensure it rejects WITHOUT adding a snapshot.
    const snapBucket = path.join(
      store.resolveBotMemorySnapshotsDir(botId),
      "shared",
      snapshotBucketKey("MEMORY.md"),
    );
    const snapsBefore = fs.readdirSync(snapBucket).sort();
    expect(() =>
      writeTool.execute(
        {
          target: "core",
          mode: "str_replace",
          oldText: "tiny",
          newText: "中".repeat(30),
        },
        ctx,
      ),
    ).toThrow(/MEMORY\.md exceeds maxBytes/);
    expect(fs.readdirSync(snapBucket).sort()).toEqual(snapsBefore);
    expect(store.readCoreMemory(botId).content).toBe("tiny\n");
  });

  it("rejects path traversal, null bytes, Windows backslashes, and symlink escapes", async () => {
    const botId = "security-bot";
    store.ensureBotDir(botId, "# Soul", "safe\n");

    const badPaths = [
      "../escape.md",
      "memory/../../escape.md",
      "/etc/passwd",
      "/memory/topics/a.md",
      "memory\\topics\\a.md",
      "memory\\..\\escape.md",
      "C:\\temp\\a.md",
      "memory/topics/bad\0.md",
      "memory/./private/alice/prefs.md",
      "memory//private/alice/prefs.md",
      "././private/alice/prefs.md",
      "memory/topics/./a.md",
      "memory/topics//a.md",
      "memory/topics/a.md/",
      "memory/.md",
    ];
    for (const bad of badPaths) {
      expect(() => normalizeArchiveMemoryRelPath(bad)).toThrow();
      expect(() => store.saveMemorySnapshot(botId, bad, "x")).toThrow();
    }
    expect(() => store.saveMemorySnapshot(botId, "memory/MEMORY.md", "x")).toThrow(
      ARCHIVE_CORE_MEMORY_WRITE_ERROR,
    );

    // Symlink escape on .memory-snapshots dir
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-outside-"));
    try {
      const snapsDir = store.resolveBotMemorySnapshotsDir(botId);
      fs.symlinkSync(outsideDir, snapsDir);
      expect(() => store.saveMemorySnapshot(botId, "MEMORY.md", "old")).toThrow(/symlink/i);
      fs.unlinkSync(snapsDir);

      // Symlinked target archive file rejected by str_replace and replace
      const outsideFile = path.join(outsideDir, "secret.md");
      fs.writeFileSync(outsideFile, "secret target\n", "utf8");
      const topicDir = path.join(store.resolveBotMemoryDir(botId), "topics");
      fs.mkdirSync(topicDir, { recursive: true });
      const linkedTopic = path.join(topicDir, "linked.md");
      fs.symlinkSync(outsideFile, linkedTopic);

      const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
      const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
      const ctx = makeMockContext(store.resolveBotDir(botId));

      expect(() =>
        writeTool.execute(
          {
            target: "archive",
            relPath: "memory/topics/linked.md",
            mode: "str_replace",
            oldText: "secret",
            newText: "pwned",
          },
          ctx,
        ),
      ).toThrow(/symlink/i);
      expect(fs.readFileSync(outsideFile, "utf8")).toBe("secret target\n");

      // Symlinked MEMORY.md rejected
      const corePath = path.join(store.resolveBotDir(botId), "MEMORY.md");
      fs.unlinkSync(corePath);
      fs.symlinkSync(outsideFile, corePath);
      expect(() =>
        writeTool.execute(
          { target: "core", mode: "str_replace", oldText: "secret", newText: "pwned" },
          ctx,
        ),
      ).toThrow(/symlink/i);
      expect(fs.readFileSync(outsideFile, "utf8")).toBe("secret target\n");
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("fails closed when snapshot creation fails so the original file and FTS remain intact", async () => {
    const botId = "snap-fail-bot";
    store.ensureBotDir(botId, "# Soul", "original core content\n");
    memoryStore.syncBotMemoryIndex(botId);

    const tools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY);
    const writeTool = tools.find((t) => t.name === "bot_memory_write")!;
    const ctx = makeMockContext(store.resolveBotDir(botId));

    const origRename = fs.renameSync.bind(fs);
    vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      if (String(newPath).includes(BOT_MEMORY_SNAPSHOT_DIR_NAME)) {
        throw new Error("simulated disk full during snapshot rename");
      }
      return origRename(oldPath, newPath);
    });

    expect(() =>
      writeTool.execute(
        {
          target: "core",
          mode: "str_replace",
          oldText: "original",
          newText: "mutated",
        },
        ctx,
      ),
    ).toThrow(/simulated disk full/);

    expect(store.readCoreMemory(botId).content).toBe("original core content\n");
    expect(listFilesRecursive(store.resolveBotMemorySnapshotsDir(botId))).toEqual([]);
    expect(memoryStore.searchMemory(botId, "mutated", 10)).toEqual([]);
    expect(memoryStore.searchMemory(botId, "original", 10).map((h) => h.relPath)).toEqual([
      "MEMORY.md",
    ]);
  });

  it("preserves memory/memory.md rejection and isolates private member memory & snapshots", async () => {
    const botId = "private-bot";
    store.ensureBotDir(botId, "# Soul", "core\n");
    store.writeArchiveMemory(botId, "memory/private/alice/prefs.md", "theme: dark\n");

    const aliceTools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY, {
      allowPrivate: true,
      memberId: "alice",
    });
    const bobTools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY, {
      allowPrivate: true,
      memberId: "bob",
    });
    const sharedTools = memoryStore.createBotMemoryTools(botId, DEFAULT_BOT_MEMORY_POLICY, {
      allowPrivate: false,
      memberId: null,
    });
    const ctx = makeMockContext(store.resolveBotDir(botId));

    // Reserved memory/memory.md still rejected in str_replace mode
    const reservedRes = await aliceTools
      .find((t) => t.name === "bot_memory_write")!
      .execute(
        {
          target: "archive",
          relPath: "memory/memory.md",
          mode: "str_replace",
          oldText: "a",
          newText: "b",
        },
        ctx,
      );
    expect(reservedRes.isError).toBe(true);
    expect(reservedRes.text).toBe(ARCHIVE_CORE_MEMORY_WRITE_ERROR);

    // Bob and shared thread cannot str_replace Alice's private file
    for (const deniedTools of [bobTools, sharedTools]) {
      const res = await deniedTools
        .find((t) => t.name === "bot_memory_write")!
        .execute(
          {
            target: "archive",
            relPath: "memory/private/alice/prefs.md",
            mode: "str_replace",
            oldText: "dark",
            newText: "light",
          },
          ctx,
        );
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/Permission denied/i);
    }

    // Alice succeeds and snapshot goes into .memory-snapshots/private/alice/<bucket>
    const okRes = await aliceTools
      .find((t) => t.name === "bot_memory_write")!
      .execute(
        {
          target: "archive",
          relPath: "memory/private/alice/prefs.md",
          mode: "str_replace",
          oldText: "dark",
          newText: "light",
        },
        ctx,
      );
    expect(okRes.isError).toBeUndefined();
    expect(store.readArchiveMemory(botId, "memory/private/alice/prefs.md")?.content).toBe(
      "theme: light\n",
    );

    const privBucket = path.join(
      store.resolveBotMemorySnapshotsDir(botId),
      "private",
      "alice",
      snapshotBucketKey("memory/private/alice/prefs.md"),
    );
    const privSnaps = fs.readdirSync(privBucket);
    expect(privSnaps).toHaveLength(1);
    expect(fs.readFileSync(path.join(privBucket, privSnaps[0]!), "utf8")).toBe("theme: dark\n");
    expect(
      fs.existsSync(
        path.join(
          store.resolveBotMemorySnapshotsDir(botId),
          "shared",
          snapshotBucketKey("memory/private/alice/prefs.md"),
        ),
      ),
    ).toBe(false);

    if (process.platform !== "win32") {
      expect(fs.statSync(privBucket).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(privBucket, privSnaps[0]!)).mode & 0o777).toBe(0o600);
    }

    // Tool description and builtin skill document str_replace & snapshot behavior
    const writeTool = aliceTools.find((t) => t.name === "bot_memory_write")!;
    expect(writeTool.description).toContain("str_replace");
    expect(writeTool.description).toContain("oldText");
    expect(writeTool.description).toContain("newText");
    expect(writeTool.description).toContain('target="core"');
    expect(writeTool.description).toContain("memory/daily/YYYY-MM-DD.md");
    expect(TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_MARKDOWN).toContain("str_replace");
    expect(TEAM_COLLAB_MEMORY_KNOWLEDGE_SKILL_MARKDOWN).toContain(".memory-snapshots/");
  });
});
