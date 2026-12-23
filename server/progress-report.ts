import fs from "node:fs";
import path from "node:path";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginHookContext,
} from "@getpaseo/plugin/server";
import {
  BotIdSchema,
  BotReportProgressToolInputSchema,
  buildProgressReportTimelineCardData,
  canMemberViewBot,
  normalizeProgressReportFileName,
  PROGRESS_REPORT_LATEST_FILENAME,
  PROGRESS_REPORT_MAX_BYTES,
  sanitizeProgressPrUrl,
  sanitizeProgressReportKey,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
  TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
  type BotDefinition,
  type ProgressReportItemInput,
  type ProgressReportTimelineCardData,
  type TeamCollabBotsProgressReportReadOutput,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import type { BotMemoryStore } from "./bot-memory.js";
import type { BotStore } from "./bot-store.js";
import { ensurePrivateDir, writeFileAtomicSecure } from "./secret-store.js";

type PaseoApi = PluginHookContext["paseo"];

function assertPathInside(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(resolvedRoot + path.sep)
  ) {
    throw new Error(`Refusing path outside root directory: ${candidatePath}`);
  }
  return resolvedCandidate;
}

function isEnoentError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

function resolveMemberTeams(
  memberId: string | null | undefined,
  getRosterMembers?: () => readonly TeamMemberProfile[],
): string[] {
  const clean = typeof memberId === "string" ? memberId.trim().toLowerCase() : "";
  if (!clean) {
    return [];
  }
  const roster = getRosterMembers?.() ?? [];
  const matched = roster.find((m) => m.id.trim().toLowerCase() === clean);
  return matched?.teams ? [...matched.teams] : [];
}

function escapeMarkdownTableCell(raw: string | null | undefined): string {
  if (typeof raw !== "string") {
    return "-";
  }
  const cleaned = redactSecrets(raw).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
  return cleaned || "-";
}

export interface BuildDefaultProgressReportMarkdownInput {
  botId: string;
  reportKey: string;
  title?: string | null;
  generatedAt: string;
  pendingDecisionCount?: number;
  pendingDecisionSummary?: string | null;
  items: readonly ProgressReportItemInput[];
  verificationSummary?: string | null;
  upcomingPlan?: string | null;
}

export function buildDefaultProgressReportMarkdown(
  input: BuildDefaultProgressReportMarkdownInput,
): string {
  const headingTitle = input.title?.trim() || "进展报告";
  const pendingCount =
    typeof input.pendingDecisionCount === "number" && Number.isFinite(input.pendingDecisionCount)
      ? Math.max(0, Math.trunc(input.pendingDecisionCount))
      : 0;
  const pendingLine =
    pendingCount > 0
      ? `- 待拍板事项：**${pendingCount}**${input.pendingDecisionSummary?.trim() ? `（${input.pendingDecisionSummary.trim()}）` : ""}`
      : "- 待拍板事项：0（当前无阻塞拍板项）";

  const tableRows = input.items.map((item) => {
    const safePrUrl = sanitizeProgressPrUrl(item.prUrl);
    const prCell = safePrUrl
      ? `[${escapeMarkdownTableCell(item.prLabel || "PR")}](${safePrUrl})`
      : "-";
    return `| ${escapeMarkdownTableCell(item.title)} | ${escapeMarkdownTableCell(item.statusLabel)} | ${escapeMarkdownTableCell(item.done)} | ${escapeMarkdownTableCell(item.current)} | ${escapeMarkdownTableCell(item.next)} | ${prCell} |`;
  });

  const verificationText = input.verificationSummary?.trim() || "- 暂无新增验证记录。";
  const upcomingText = input.upcomingPlan?.trim() || "- 按各主线当前下一步继续推进。";

  const markdown = [
    `# ${headingTitle}`,
    "",
    `- Bot：\`${input.botId}\``,
    `- 报告键：\`${input.reportKey}\``,
    `- 生成时间：${input.generatedAt}`,
    "",
    "## 总览与待拍板",
    "",
    `- 本次主线数：${input.items.length}`,
    pendingLine,
    "",
    "## 主线明细",
    "",
    "| 主线 | 状态 | 已落地 | 当前节点 | 下一步 | PR |",
    "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ...tableRows,
    "",
    "## 验证与复审",
    "",
    verificationText,
    "",
    "## 后续排期",
    "",
    upcomingText,
    "",
  ].join("\n");

  return redactSecrets(markdown);
}

export interface WriteBotProgressReportInput {
  botStore: BotStore;
  botId: string;
  reportKey?: string | null;
  title?: string | null;
  generatedAt?: string;
  nowMs?: number;
  pendingDecisionCount?: number;
  pendingDecisionSummary?: string | null;
  items: readonly ProgressReportItemInput[];
  verificationSummary?: string | null;
  upcomingPlan?: string | null;
  markdown?: string | null;
}

export interface WriteBotProgressReportResult {
  fileName: string;
  localPath: string;
  latestPath: string;
  bytes: number;
  updatedAt: string;
  cardData: ProgressReportTimelineCardData;
}

function assertNotSymlinkTarget(targetPath: string, expectedKind: "file" | "dir"): void {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink path: ${targetPath}`);
    }
    if (expectedKind === "dir" && !stat.isDirectory()) {
      throw new Error(`Expected directory path: ${targetPath}`);
    }
    if (expectedKind === "file" && !stat.isFile()) {
      throw new Error(`Expected regular file path: ${targetPath}`);
    }
  } catch (err) {
    if (isEnoentError(err)) {
      return;
    }
    throw err;
  }
}

export function writeBotProgressReport(
  params: WriteBotProgressReportInput,
): WriteBotProgressReportResult {
  const validBotId = BotIdSchema.parse(params.botId);
  const nowMs = params.nowMs ?? Date.now();
  const updatedAt = params.generatedAt?.trim() || new Date(nowMs).toISOString();
  const safeKey = sanitizeProgressReportKey(params.reportKey, nowMs);
  const fileName = normalizeProgressReportFileName(`progress-${safeKey}.md`);

  const cardData = buildProgressReportTimelineCardData({
    botId: validBotId,
    reportKey: safeKey,
    fileName,
    title: params.title,
    generatedAt: updatedAt,
    pendingDecisionCount: params.pendingDecisionCount,
    pendingDecisionSummary: params.pendingDecisionSummary,
    items: params.items,
  });

  const rawMarkdown =
    typeof params.markdown === "string" && params.markdown.trim().length > 0
      ? redactSecrets(params.markdown)
      : buildDefaultProgressReportMarkdown({
          botId: validBotId,
          reportKey: safeKey,
          title: params.title,
          generatedAt: updatedAt,
          pendingDecisionCount: params.pendingDecisionCount,
          pendingDecisionSummary: params.pendingDecisionSummary,
          items: params.items,
          verificationSummary: params.verificationSummary,
          upcomingPlan: params.upcomingPlan,
        });

  const bytes = Buffer.byteLength(rawMarkdown, "utf8");
  if (bytes > PROGRESS_REPORT_MAX_BYTES) {
    throw new Error(
      `Progress report exceeds ${PROGRESS_REPORT_MAX_BYTES} bytes limit (got ${bytes} bytes)`,
    );
  }

  const botDir = params.botStore.resolveBotDir(validBotId);
  assertNotSymlinkTarget(botDir, "dir");
  ensurePrivateDir(botDir);

  const reportsDir = assertPathInside(botDir, path.join(botDir, "reports"));
  assertNotSymlinkTarget(reportsDir, "dir");
  ensurePrivateDir(reportsDir);

  const realBotDir = fs.realpathSync(botDir);
  const realReportsDir = fs.realpathSync(reportsDir);
  const expectedReportsDir = path.join(realBotDir, "reports");
  if (realReportsDir !== expectedReportsDir || !realReportsDir.startsWith(realBotDir + path.sep)) {
    throw new Error(`Refusing reports directory outside bot directory: ${realReportsDir}`);
  }

  const writeAtomicTarget = (name: string): string => {
    const validName = normalizeProgressReportFileName(name);
    const targetPath = assertPathInside(realReportsDir, path.join(realReportsDir, validName));
    assertNotSymlinkTarget(targetPath, "file");
    writeFileAtomicSecure(targetPath, rawMarkdown, 0o600);
    return targetPath;
  };

  const localPath = writeAtomicTarget(fileName);
  const latestPath =
    fileName === PROGRESS_REPORT_LATEST_FILENAME
      ? localPath
      : writeAtomicTarget(PROGRESS_REPORT_LATEST_FILENAME);

  return {
    fileName,
    localPath,
    latestPath,
    bytes,
    updatedAt,
    cardData,
  };
}

export async function appendProgressReportTimelineCardSafe(params: {
  data: ProgressReportTimelineCardData;
  agentId?: string | null;
  sourceThreadId?: string | null;
  memoryStore?: BotMemoryStore | null;
  paseo?: PaseoApi | null;
}): Promise<boolean> {
  const threadAgentId = params.sourceThreadId?.trim()
    ? params.memoryStore?.getThread(params.sourceThreadId.trim())?.agentId
    : null;
  const targetAgentId = params.agentId?.trim() || threadAgentId?.trim() || "";
  if (!targetAgentId || !params.paseo?.agents?.ref) {
    return false;
  }

  try {
    const handle = params.paseo.agents.ref(targetAgentId) as
      | {
          current?: () => { status?: unknown; archivedAt?: unknown } | null | undefined;
          timeline?: { append?: (item: unknown) => Promise<unknown> };
        }
      | null
      | undefined;
    const snap = handle?.current?.();
    if (snap && (snap.status === "closed" || snap.archivedAt)) {
      return false;
    }
    const timeline = handle?.timeline;
    if (typeof timeline?.append !== "function") {
      return false;
    }

    await timeline.append({
      type: "plugin",
      id: `prep_${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      kind: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_KIND,
      version: TEAM_COLLAB_PROGRESS_REPORT_TIMELINE_VERSION,
      data: params.data,
    });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[TeamCollab] Failed to append progress report timeline card (${params.data.botId}/${params.data.fileName}): ${msg}`,
    );
    return false;
  }
}

export interface CreateBotProgressReportToolOptions {
  bot: BotDefinition;
  botStore: BotStore;
  memoryStore?: BotMemoryStore;
  sourceThreadId?: string | null;
}

export function createBotProgressReportTool(
  options: CreateBotProgressReportToolOptions,
): AgentToolDefinition {
  return defineAgentTool({
    name: "bot_report_progress",
    title: "Emit Responsive Progress Report Card",
    description:
      "Write a sanitized Markdown progress report (<= 128KB) under this bot's reports/ directory, update progress-latest.md, and append a responsive progress card into the active timeline. Keep the follow-up chat message to a single summary sentence.",
    input: BotReportProgressToolInputSchema,
    execute: async (input, context) => {
      const liveBot = options.botStore.getBot(options.bot.id) ?? options.bot;
      let written: WriteBotProgressReportResult;
      try {
        written = writeBotProgressReport({
          botStore: options.botStore,
          botId: liveBot.id,
          reportKey: input.reportKey,
          title: input.title,
          pendingDecisionCount: input.pendingDecisionCount,
          pendingDecisionSummary: input.pendingDecisionSummary,
          items: input.items,
          verificationSummary: input.verificationSummary,
          upcomingPlan: input.upcomingPlan,
          markdown: input.markdown,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          text: msg,
          isError: true,
        };
      }

      const ctxAgentId =
        context?.agent?.id ?? (context as { agentId?: string } | undefined)?.agentId ?? null;
      const cardAppended = await appendProgressReportTimelineCardSafe({
        data: written.cardData,
        agentId: ctxAgentId,
        sourceThreadId: options.sourceThreadId,
        memoryStore: options.memoryStore,
        paseo: context?.paseo,
      });

      return {
        text: `进展卡片与 ${written.fileName} 已落盘。聊天正文仅补 1 句收口摘要，不要重复刷屏完整进展表。`,
        structuredContent: {
          ok: true,
          botId: liveBot.id,
          reportKey: written.cardData.reportKey,
          fileName: written.fileName,
          localPath: written.localPath,
          bytes: written.bytes,
          updatedAt: written.updatedAt,
          itemCount: written.cardData.items.length,
          cardAppended,
        },
      };
    },
  });
}

export interface ReadBotProgressReportInput {
  botStore: BotStore;
  botId: string;
  actorMemberId: string | null | undefined;
  fileName?: string | null;
  getRosterMembers?: () => readonly TeamMemberProfile[];
}

export function readBotProgressReport(
  params: ReadBotProgressReportInput,
): TeamCollabBotsProgressReportReadOutput {
  const validFileName = normalizeProgressReportFileName(params.fileName);
  const validBotId = BotIdSchema.parse(params.botId);

  const bot = params.botStore.getBot(validBotId);
  if (!bot) {
    return {
      found: false,
      markdown: "",
      updatedAt: null,
      fileName: validFileName,
      localPath: null,
    };
  }

  const actorTeams = resolveMemberTeams(params.actorMemberId, params.getRosterMembers);
  if (!canMemberViewBot(bot, params.actorMemberId, actorTeams)) {
    return {
      found: false,
      markdown: "",
      updatedAt: null,
      fileName: validFileName,
      localPath: null,
    };
  }

  const botDir = params.botStore.resolveBotDir(validBotId);
  const reportsDir = assertPathInside(botDir, path.join(botDir, "reports"));
  const targetPath = assertPathInside(reportsDir, path.join(reportsDir, validFileName));

  let botDirStat: fs.Stats;
  let reportsDirStat: fs.Stats;
  let targetStat: fs.Stats;
  try {
    botDirStat = fs.lstatSync(botDir);
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        found: false,
        markdown: "",
        updatedAt: null,
        fileName: validFileName,
        localPath: null,
      };
    }
    throw err;
  }
  if (botDirStat.isSymbolicLink() || !botDirStat.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink bot path: ${botDir}`);
  }

  try {
    reportsDirStat = fs.lstatSync(reportsDir);
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        found: false,
        markdown: "",
        updatedAt: null,
        fileName: validFileName,
        localPath: null,
      };
    }
    throw err;
  }
  if (reportsDirStat.isSymbolicLink() || !reportsDirStat.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink reports path: ${reportsDir}`);
  }

  try {
    targetStat = fs.lstatSync(targetPath);
  } catch (err) {
    if (isEnoentError(err)) {
      return {
        found: false,
        markdown: "",
        updatedAt: null,
        fileName: validFileName,
        localPath: null,
      };
    }
    throw err;
  }
  if (targetStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink progress report: ${validFileName}`);
  }
  if (!targetStat.isFile()) {
    throw new Error(`Refusing non-file progress report: ${validFileName}`);
  }

  const realBotDir = fs.realpathSync(botDir);
  const realReportsDir = fs.realpathSync(reportsDir);
  const realTarget = fs.realpathSync(targetPath);

  if (realReportsDir === realBotDir || !realReportsDir.startsWith(realBotDir + path.sep)) {
    throw new Error(`Refusing reports directory escaping bot directory: ${realReportsDir}`);
  }
  if (realTarget === realReportsDir || !realTarget.startsWith(realReportsDir + path.sep)) {
    throw new Error(`Refusing progress report escaping reports directory: ${validFileName}`);
  }

  if (targetStat.size > PROGRESS_REPORT_MAX_BYTES) {
    throw new Error(
      `Progress report exceeds ${PROGRESS_REPORT_MAX_BYTES} bytes limit (got ${targetStat.size} bytes)`,
    );
  }

  const raw = fs.readFileSync(realTarget, "utf8");
  const byteLen = Buffer.byteLength(raw, "utf8");
  if (byteLen > PROGRESS_REPORT_MAX_BYTES) {
    throw new Error(
      `Progress report exceeds ${PROGRESS_REPORT_MAX_BYTES} bytes limit (got ${byteLen} bytes)`,
    );
  }

  return {
    found: true,
    markdown: redactSecrets(raw),
    updatedAt: targetStat.mtime.toISOString(),
    fileName: validFileName,
    localPath: realTarget,
  };
}
