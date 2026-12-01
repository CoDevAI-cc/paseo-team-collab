import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  formatTeamWorkspaceLabel,
  type CrossHostAgentCarryoverPayload,
  type HandoffAnnotation,
  type HandoffEvent,
  type PendingTeamMetadata,
  type WorkspaceHandoffBrief,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import { redactSecrets } from "../shared/turn-classifier.js";

const execFileAsync = promisify(execFile);

export const HANDOFF_MIRROR_DIR_NAME = ".paseo" as const;
export const HANDOFF_MIRROR_FILE_NAME = "HANDOFF.md" as const;
export const HANDOFF_MIRROR_RELATIVE_PATH = ".paseo/HANDOFF.md" as const;
const GIT_EXCLUDE_ENTRY = "/.paseo/HANDOFF.md" as const;
const MAX_RECENT_HOPS = 5;

export interface RenderHandoffMarkdownInput {
  workspaceId: string;
  owner: WorkspaceOwnerMetadata | null;
  pendingTeam?: PendingTeamMetadata | null;
  brief?: WorkspaceHandoffBrief | null;
  events: readonly HandoffEvent[];
  annotations: readonly HandoffAnnotation[];
  agentCarryover?: CrossHostAgentCarryoverPayload | null;
  generatedAt?: string;
}

export interface SyncHandoffFileMirrorInput extends RenderHandoffMarkdownInput {
  workspaceDir: string | null | undefined;
}

export type HandoffMirrorFailureReason =
  | "workspace_unavailable"
  | "symlink_rejected"
  | "not_a_directory"
  | "not_a_file"
  | "write_failed";

export interface SyncHandoffFileMirrorResult {
  synced: boolean;
  mirrorPath: string | null;
  reason?: HandoffMirrorFailureReason;
  gitExcludeUpdated: boolean;
}

function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function formatActorLabel(
  ownerId: string | null | undefined,
  ownerName: string | null | undefined,
  teamId: string | null | undefined,
): string {
  if (ownerId) {
    const namePart =
      ownerName && ownerName !== ownerId ? `${ownerName} (@${ownerId})` : `@${ownerId}`;
    return teamId ? `${namePart} · ${teamId}` : namePart;
  }
  if (teamId) {
    return formatTeamWorkspaceLabel(teamId);
  }
  return "Unclaimed";
}

function formatEventTargetLabel(ev: HandoffEvent): string {
  if (ev.toTargetKind === "team" && ev.toTeamId) {
    return formatTeamWorkspaceLabel(ev.toTeamId);
  }
  return formatActorLabel(ev.toMemberId, ev.toMemberName, ev.toTeamId);
}

function formatAnnotationKindTag(kind: HandoffAnnotation["kind"]): string {
  switch (kind) {
    case "action_required":
      return "ACTION_REQUIRED";
    case "question":
      return "QUESTION";
    default:
      return "NOTE";
  }
}

function singleLinePreview(raw: string | null | undefined, maxLen = 140): string {
  if (!raw) return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const chars = Array.from(compact);
  if (chars.length <= maxLen) {
    return compact;
  }
  return `${chars.slice(0, maxLen).join("")}…`;
}

export function renderHandoffMarkdown(input: RenderHandoffMarkdownInput): string {
  const sortedEvents = [...input.events].sort((a, b) => b.seq - a.seq);
  const latestEvent = sortedEvents[0] ?? null;
  const openAnnotations = input.annotations.filter((ann) => ann.status === "open");

  let ownerLabel = "Unclaimed";
  if (input.pendingTeam) {
    ownerLabel = `${formatTeamWorkspaceLabel(input.pendingTeam.teamId)} (pending claim)`;
  } else if (input.owner) {
    ownerLabel = `@${input.owner.id} (${input.owner.name})`;
  }

  const statusLabel =
    input.pendingTeam?.status ??
    latestEvent?.status ??
    input.brief?.status ??
    (input.owner ? "active" : "unclaimed");

  const branch = input.brief?.branch ?? latestEvent?.gitBranch ?? null;
  const isDirty = input.brief?.isDirty ?? latestEvent?.isDirty ?? null;
  const dirtyFileCount = input.brief?.dirtyFileCount ?? latestEvent?.dirtyFileCount ?? null;
  const prUrl = input.brief?.prUrl ?? latestEvent?.prUrl ?? null;
  const updatedAt =
    input.generatedAt ??
    latestEvent?.createdAt ??
    input.pendingTeam?.assignedAt ??
    input.owner?.assignedAt ??
    new Date().toISOString();

  const lines: string[] = [];
  lines.push("# Workspace Handoff");
  lines.push("");
  lines.push(`- **Workspace**: \`${input.workspaceId}\``);
  lines.push(`- **Assignee / Pool**: ${ownerLabel}`);
  lines.push(`- **Status**: \`${statusLabel}\``);
  if (branch) {
    lines.push(`- **Branch**: \`${branch}\``);
  }
  if (isDirty !== null) {
    const dirtyDesc = isDirty ? `dirty (${dirtyFileCount ?? "?"} file(s))` : "clean";
    lines.push(`- **Working Tree**: ${dirtyDesc}`);
  }
  if (prUrl) {
    lines.push(`- **PR / MR**: ${prUrl}`);
  }
  lines.push(`- **Updated At**: ${updatedAt}`);
  lines.push("");

  // Section 1: Open Annotations
  lines.push("## Open Annotations");
  lines.push("");
  if (openAnnotations.length === 0) {
    lines.push("_None._");
  } else {
    for (const ann of openAnnotations) {
      const kindTag = formatAnnotationKindTag(ann.kind);
      const authorMeta = ann.authorTeamId
        ? `@${ann.authorId} · ${ann.authorTeamId}`
        : `@${ann.authorId}`;
      const body = ann.body.replace(/\r\n?/g, "\n").trim().replace(/\n+/g, " ");
      lines.push(`- [${kindTag}] [${ann.anchorType}: ${ann.anchorKey}] (${authorMeta}): ${body}`);
    }
  }
  lines.push("");

  // Section 2: Handoff Note & Checklist
  lines.push("## Handoff Note & Checklist");
  lines.push("");
  const noteText = latestEvent?.note ?? input.brief?.note ?? null;
  if (noteText) {
    lines.push(noteText);
  } else {
    lines.push("_No handoff note._");
  }
  const checklist = latestEvent?.checklist ?? [];
  if (checklist.length > 0) {
    lines.push("");
    for (const item of checklist) {
      lines.push(`- [${item.done ? "x" : " "}] ${item.text}`);
    }
  }
  lines.push("");

  // Section 3: Latest Summary & Changed Files
  lines.push("## Latest Summary & Changed Files");
  lines.push("");
  const summaryText = input.brief?.resultSummary ?? latestEvent?.resultSummarySnapshot ?? null;
  const blockingText = input.brief?.blockingSummary ?? null;
  if (summaryText) {
    lines.push(summaryText);
  } else {
    lines.push("_No recent turn summary._");
  }
  if (blockingText) {
    lines.push("");
    lines.push(`- **Blocking**: ${blockingText}`);
  }

  const changedFileSet = new Set<string>();
  for (const file of latestEvent?.changedFiles ?? []) {
    if (file.trim()) changedFileSet.add(file.trim());
  }
  for (const file of input.brief?.changedFiles?.files ?? []) {
    if (file.trim()) changedFileSet.add(file.trim());
  }
  if (changedFileSet.size > 0) {
    lines.push("");
    lines.push("### Changed Files");
    lines.push("");
    for (const file of changedFileSet) {
      lines.push(`- \`${file}\``);
    }
  }
  lines.push("");

  // Section 4: Agent Carryover Context (cross-host)
  if (input.agentCarryover && input.agentCarryover.agents.length > 0) {
    lines.push("## Agent Carryover Context");
    lines.push("");
    for (const ag of input.agentCarryover.agents) {
      const isPrimary = input.agentCarryover.primaryAgentId === ag.sourceAgentId;
      const modelLabel = ag.model ? `${ag.provider}/${ag.model}` : ag.provider;
      const titleLabel = ag.title?.trim() ? `**${ag.title.trim()}** ` : "";
      const primaryTag = isPrimary ? " [primary]" : "";
      const harnessParts = [
        ag.agentHarness?.role ? `role=${ag.agentHarness.role}` : null,
        ag.agentHarness?.phase ? `phase=${ag.agentHarness.phase}` : null,
        ag.agentHarness?.currentTier ? `tier=${ag.agentHarness.currentTier}` : null,
      ].filter((p): p is string => Boolean(p));
      const harnessTag = harnessParts.length > 0 ? ` · ${harnessParts.join(", ")}` : "";
      lines.push(
        `### ${titleLabel}(\`${modelLabel}\`${primaryTag}${harnessTag}) — \`${ag.sourceAgentId}\``,
      );
      lines.push("");
      if (ag.recentTurns.length > 0) {
        for (const turn of ag.recentTurns) {
          const promptPart = singleLinePreview(turn.promptPreview, 300);
          const resultPart = singleLinePreview(turn.resultSummary, 400);
          const stopPart = turn.stopKind ? ` [${turn.stopKind}]` : "";
          const filesPart =
            turn.changedFiles.length > 0
              ? ` (files: ${turn.changedFiles.slice(0, 12).join(", ")}${turn.changedFiles.length > 12 ? ", …" : ""})`
              : "";
          lines.push(
            `- Turn${stopPart}: ${promptPart ? `Q: ${promptPart}` : ""}${promptPart && resultPart ? " → " : ""}${resultPart ? `A: ${resultPart}` : ""}${filesPart}`,
          );
        }
      }
      if (ag.timelineTail.length > 0) {
        if (ag.recentTurns.length > 0) {
          lines.push("- Recent conversation:");
        }
        for (const item of ag.timelineTail) {
          const prefix = ag.recentTurns.length > 0 ? "  - " : "- ";
          lines.push(`${prefix}[${item.role}] ${singleLinePreview(item.text, 600)}`);
        }
      }
      if (ag.recentTurns.length === 0 && ag.timelineTail.length === 0) {
        lines.push("_No recorded turns or timeline context._");
      }
      lines.push("");
    }
  }

  // Section 5: Recent Handoff History (max 5 hops)
  lines.push("## Recent Handoff History");
  lines.push("");
  const recentHops = sortedEvents.slice(0, MAX_RECENT_HOPS);
  if (recentHops.length === 0) {
    lines.push("_No handoff events yet._");
  } else {
    for (const ev of recentHops) {
      const fromLabel = formatActorLabel(ev.fromOwnerId, ev.fromOwnerName, ev.fromTeamId);
      const toLabel = formatEventTargetLabel(ev);
      const noteSnippet = singleLinePreview(ev.note, 100);
      const suffix = noteSnippet ? ` — ${noteSnippet}` : "";
      lines.push(
        `- #${ev.seq} [${ev.createdAt}] \`${ev.actionKind}\` (\`${ev.status}\`): ${fromLabel} -> ${toLabel}${suffix}`,
      );
    }
  }
  lines.push("");

  return redactSecrets(`${lines.join("\n").trimEnd()}\n`);
}

async function ensureGitLocalExclude(workspaceDir: string): Promise<boolean> {
  try {
    const out = await execFileAsync(
      "git",
      ["-C", workspaceDir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      {
        timeout: 1_500,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    );
    const gitCommonDir = out.stdout.trim();
    if (!gitCommonDir) {
      return false;
    }

    const commonStat = lstatOrNull(gitCommonDir);
    if (!commonStat || !commonStat.isDirectory() || commonStat.isSymbolicLink()) {
      return false;
    }

    const infoDir = path.join(gitCommonDir, "info");
    const infoStat = lstatOrNull(infoDir);
    if (infoStat) {
      if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) {
        return false;
      }
    } else {
      fs.mkdirSync(infoDir, { recursive: true });
    }

    const excludePath = path.join(infoDir, "exclude");
    const excludeStat = lstatOrNull(excludePath);
    if (excludeStat && (excludeStat.isSymbolicLink() || !excludeStat.isFile())) {
      return false;
    }

    const existing = excludeStat ? fs.readFileSync(excludePath, "utf8") : "";
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (lines.includes(GIT_EXCLUDE_ENTRY) || lines.includes(HANDOFF_MIRROR_RELATIVE_PATH)) {
      return false;
    }

    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.writeFileSync(excludePath, `${existing}${prefix}${GIT_EXCLUDE_ENTRY}\n`, "utf8");
    return true;
  } catch {
    // Non-git workspace or git unavailable: skip exclude cleanly
    return false;
  }
}

export async function syncHandoffFileMirror(
  input: SyncHandoffFileMirrorInput,
): Promise<SyncHandoffFileMirrorResult> {
  const rawDir = typeof input.workspaceDir === "string" ? input.workspaceDir.trim() : "";
  if (!rawDir) {
    return {
      synced: false,
      mirrorPath: null,
      reason: "workspace_unavailable",
      gitExcludeUpdated: false,
    };
  }

  let workspaceStat: fs.Stats | null;
  try {
    workspaceStat = lstatOrNull(rawDir);
  } catch {
    return {
      synced: false,
      mirrorPath: null,
      reason: "workspace_unavailable",
      gitExcludeUpdated: false,
    };
  }

  if (!workspaceStat) {
    return {
      synced: false,
      mirrorPath: null,
      reason: "workspace_unavailable",
      gitExcludeUpdated: false,
    };
  }
  if (workspaceStat.isSymbolicLink()) {
    return {
      synced: false,
      mirrorPath: null,
      reason: "symlink_rejected",
      gitExcludeUpdated: false,
    };
  }
  if (!workspaceStat.isDirectory()) {
    return {
      synced: false,
      mirrorPath: null,
      reason: "not_a_directory",
      gitExcludeUpdated: false,
    };
  }

  const paseoDir = path.join(rawDir, HANDOFF_MIRROR_DIR_NAME);
  let paseoStat: fs.Stats | null;
  try {
    paseoStat = lstatOrNull(paseoDir);
  } catch {
    return {
      synced: false,
      mirrorPath: null,
      reason: "write_failed",
      gitExcludeUpdated: false,
    };
  }

  if (paseoStat) {
    if (paseoStat.isSymbolicLink()) {
      return {
        synced: false,
        mirrorPath: null,
        reason: "symlink_rejected",
        gitExcludeUpdated: false,
      };
    }
    if (!paseoStat.isDirectory()) {
      return {
        synced: false,
        mirrorPath: null,
        reason: "not_a_directory",
        gitExcludeUpdated: false,
      };
    }
  } else {
    try {
      fs.mkdirSync(paseoDir, { mode: 0o700 });
      try {
        fs.chmodSync(paseoDir, 0o700);
      } catch {
        // Ignore chmod failure on non-POSIX filesystems
      }
    } catch {
      return {
        synced: false,
        mirrorPath: null,
        reason: "write_failed",
        gitExcludeUpdated: false,
      };
    }
  }

  // Re-verify realpath containment after directory creation
  try {
    const realWorkspaceDir = fs.realpathSync(rawDir);
    const realPaseoDir = fs.realpathSync(paseoDir);
    if (
      realPaseoDir !== path.join(realWorkspaceDir, HANDOFF_MIRROR_DIR_NAME) ||
      !realPaseoDir.startsWith(realWorkspaceDir + path.sep)
    ) {
      return {
        synced: false,
        mirrorPath: null,
        reason: "symlink_rejected",
        gitExcludeUpdated: false,
      };
    }
  } catch {
    return {
      synced: false,
      mirrorPath: null,
      reason: "write_failed",
      gitExcludeUpdated: false,
    };
  }

  const targetPath = path.join(paseoDir, HANDOFF_MIRROR_FILE_NAME);
  let targetStat: fs.Stats | null;
  try {
    targetStat = lstatOrNull(targetPath);
  } catch {
    return {
      synced: false,
      mirrorPath: null,
      reason: "write_failed",
      gitExcludeUpdated: false,
    };
  }

  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      return {
        synced: false,
        mirrorPath: null,
        reason: "symlink_rejected",
        gitExcludeUpdated: false,
      };
    }
    if (!targetStat.isFile()) {
      return {
        synced: false,
        mirrorPath: null,
        reason: "not_a_file",
        gitExcludeUpdated: false,
      };
    }
  }

  // Register Git local exclude before placing file so git status never sees an untracked file
  const gitExcludeUpdated = await ensureGitLocalExclude(rawDir);

  const rendered = renderHandoffMarkdown(input);
  const tmpName = `.HANDOFF.md.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(paseoDir, tmpName);

  try {
    const fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    try {
      fs.writeFileSync(fd, rendered, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod error on non-POSIX systems
    }

    // Re-check target right before atomic rename
    const preRenameTarget = lstatOrNull(targetPath);
    if (preRenameTarget?.isSymbolicLink()) {
      fs.unlinkSync(tmpPath);
      return {
        synced: false,
        mirrorPath: null,
        reason: "symlink_rejected",
        gitExcludeUpdated,
      };
    }

    fs.renameSync(tmpPath, targetPath);
    return {
      synced: true,
      mirrorPath: targetPath,
      gitExcludeUpdated,
    };
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failure
    }
    return {
      synced: false,
      mirrorPath: null,
      reason: "write_failed",
      gitExcludeUpdated,
    };
  }
}
