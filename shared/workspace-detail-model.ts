import {
  SYSTEM_BOT_DEFAULT_EMAIL,
  SYSTEM_BOT_MEMBER_ID,
  type SidebarCustomFields,
  type SidebarDensityMode,
  type SidebarFieldPlacements,
  type SidebarLabelLimit,
} from "./contracts.js";
import {
  filterDisplayWorkspaceLabels,
  resolveEffectiveFieldPlacements,
  resolveEffectiveRowFields,
} from "./faceted-filters.js";
import {
  resolveWorkspaceHandoffSignal,
  resolveWorkspaceRunningState,
  type SidebarWorkspaceItem,
} from "./sidebar-model.js";

export const MAX_INLINE_ISSUE_CHIPS = 3;

export interface WorkspaceDetailTranslator {
  (key: string, params?: Record<string, string | number>): string;
}

export interface WorkspaceDetailCopyAction {
  readonly label: string;
  readonly copiedLabel?: string;
  readonly onCopy: () => void | boolean | Promise<void | boolean>;
}

export interface WorkspaceDetailAlert {
  readonly id: string;
  readonly text: string;
  readonly severity: "warning" | "danger";
  readonly actionLabel?: string;
  readonly onAction?: () => void | Promise<void>;
}

export interface WorkspaceDetailInlineLink {
  readonly id: string;
  readonly label: string;
  readonly color?: string;
  readonly mono?: boolean;
  readonly onPress: () => void | Promise<void>;
}

export interface WorkspaceDetailRow {
  readonly id: string;
  readonly label: string;
  readonly value?: string;
  readonly subvalue?: string | null;
  readonly valueColor?: string;
  readonly mono?: boolean;
  readonly copyAction?: WorkspaceDetailCopyAction;
  readonly links?: readonly WorkspaceDetailInlineLink[];
}

export interface WorkspaceDetailModel {
  readonly subtitle: string | null;
  readonly subtitleColor?: string;
  readonly alerts: readonly WorkspaceDetailAlert[];
  readonly rows: readonly WorkspaceDetailRow[];
  readonly overflowLabels: readonly string[];
  readonly emptyHint: string | null;
}

export interface WorkspaceDetailColors {
  readonly foreground: string;
  readonly foregroundMuted: string;
  readonly accent: string;
  readonly statusWarning: string;
  readonly statusDanger: string;
  readonly statusSuccess: string;
  readonly ownerColor: string;
  readonly mergedStatusColor: string;
}

export interface BuildWorkspaceDetailModelInput {
  readonly item: SidebarWorkspaceItem;
  readonly showHostBadge: boolean;
  readonly densityMode: SidebarDensityMode;
  readonly customFields?: SidebarCustomFields;
  readonly fieldPlacements?: SidebarFieldPlacements;
  readonly labelLimit?: SidebarLabelLimit;
  readonly nowMs: number;
  readonly colors: WorkspaceDetailColors;
  readonly t: WorkspaceDetailTranslator;
  readonly formatDuration: (ms: number) => string;
  readonly formatCompactNumber: (n: number) => string;
  readonly formatUsd: (usd: number) => string;
  readonly migratedAlertText?: string | null;
  readonly onCopyPath?: () => void | boolean | Promise<void | boolean>;
  readonly onCopyBranch?: () => void | boolean | Promise<void | boolean>;
  readonly onOpenUrl?: (url: string) => void | Promise<void>;
}

function formatOwnerSubtitlePart(
  item: SidebarWorkspaceItem,
  pendingTeamId: string | null,
  t: WorkspaceDetailTranslator,
): string {
  if (item.owner) {
    const isBot = item.owner.kind === "bot" || item.owner.id === SYSTEM_BOT_MEMBER_ID;
    if (isBot) {
      const botEmail = item.owner.email || SYSTEM_BOT_DEFAULT_EMAIL;
      return `@${item.owner.id} · ${botEmail}`;
    }
    const idLower = item.owner.id.toLowerCase();
    const nameLower = item.owner.name.trim().toLowerCase();
    const identity =
      nameLower && nameLower !== idLower
        ? `${item.owner.name} (@${item.owner.id})`
        : `@${item.owner.id}`;
    return item.owner.email ? `${identity} · ${item.owner.email}` : identity;
  }
  if (item.teamCollabEnabledOnHost) {
    if (pendingTeamId) {
      return t("sidebarRow.detailPendingTeamValue", { team: pendingTeamId });
    }
    return t("sidebarRow.detailSubtitleUnclaimed");
  }
  return t("sidebarRow.detailOwnerExternal");
}

function formatGitBranchName(
  projectName: string | null | undefined,
  branch: string | null | undefined,
): string | null {
  if (branch && projectName) {
    return `${projectName} › ${branch}`;
  }
  if (branch) {
    return branch;
  }
  return projectName ?? null;
}

function buildPrSummaryLabel(
  item: SidebarWorkspaceItem,
  t: WorkspaceDetailTranslator,
  colors: WorkspaceDetailColors,
): { label: string; color: string; hasExtraInfo: boolean } | null {
  const cr = item.changeRequest;
  if (!cr) {
    return null;
  }
  const prefix = cr.forgeKind === "gitlab" ? "MR !" : "PR #";
  const idStr = cr.number !== null ? `${prefix}${cr.number}` : t("sidebarRow.detailPrShort");
  let stateLabel = t("sidebarRow.prStateUnknown");
  let prColor = colors.foregroundMuted;
  if (cr.state === "open") {
    stateLabel = t("sidebarRow.prStateOpen");
    prColor = colors.statusSuccess;
  } else if (cr.state === "draft") {
    stateLabel = t("sidebarRow.prStateDraft");
  } else if (cr.state === "merged") {
    stateLabel = t("sidebarRow.prStateMerged");
    prColor = colors.mergedStatusColor;
  } else if (cr.state === "closed") {
    stateLabel = t("sidebarRow.prStateClosed");
    prColor = colors.statusDanger;
  }
  if (cr.hasConflict) {
    prColor = colors.statusDanger;
  }

  const metaParts: string[] = [stateLabel];
  if (cr.checksStatus === "success") {
    metaParts.push(t("sidebarRow.prChecksSuccess"));
  } else if (cr.checksStatus === "failure") {
    metaParts.push(t("sidebarRow.prChecksFailure"));
  } else if (cr.checksStatus === "pending") {
    metaParts.push(t("sidebarRow.prChecksPending"));
  }
  if (cr.reviewDecision === "approved") {
    metaParts.push(t("sidebarRow.prReviewApproved"));
  } else if (cr.reviewDecision === "changes_requested") {
    metaParts.push(t("sidebarRow.prReviewChangesRequested"));
  } else if (cr.reviewDecision === "pending") {
    metaParts.push(t("sidebarRow.prReviewPending"));
  }
  if (cr.hasConflict) {
    metaParts.push(t("sidebarRow.prConflictBadge"));
  }

  const hasExtraInfo =
    Boolean(cr.title) ||
    cr.reviewDecision !== null ||
    cr.state === "draft" ||
    cr.state === "merged" ||
    cr.state === "closed" ||
    cr.isAuthoritative !== true;

  const titleSeg = cr.title ? `${idStr} · ${cr.title}` : idStr;
  return {
    label: `${titleSeg} (${metaParts.join(" · ")})`,
    color: prColor,
    hasExtraInfo,
  };
}

export function buildWorkspaceDetailModel(
  input: BuildWorkspaceDetailModelInput,
): WorkspaceDetailModel {
  const {
    item,
    showHostBadge,
    densityMode,
    customFields,
    fieldPlacements,
    labelLimit = "2",
    nowMs,
    colors,
    t,
    formatDuration,
    formatCompactNumber,
    formatUsd,
    migratedAlertText,
    onCopyPath,
    onCopyBranch,
    onOpenUrl,
  } = input;

  const effectiveFields = resolveEffectiveRowFields(densityMode, customFields, labelLimit);
  const placements = resolveEffectiveFieldPlacements(densityMode, fieldPlacements, customFields);
  const handoffSignal = resolveWorkspaceHandoffSignal(item);
  const runningState = resolveWorkspaceRunningState(item);

  // 1. Header subtitle: owner + optional host (multi-host) + isolation mode
  const subtitleParts: string[] = [formatOwnerSubtitlePart(item, handoffSignal.pendingTeamId, t)];
  if (showHostBadge && (item.hostName || item.hostId)) {
    subtitleParts.push(item.hostName ?? item.hostId);
  }
  if (item.isWorktree) {
    subtitleParts.push(t("sidebarRow.worktreeBadge"));
  } else if (item.guard?.isSharedMainCheckout) {
    subtitleParts.push(t("sidebarRow.sharedDirBadge"));
  }
  const subtitle = subtitleParts.length > 0 ? subtitleParts.join(" · ") : null;

  let subtitleColor = colors.foregroundMuted;
  if (item.owner) {
    subtitleColor = colors.ownerColor;
  } else if (item.teamCollabEnabledOnHost && !handoffSignal.pendingTeamId && !item.migratedTo) {
    subtitleColor = colors.statusWarning;
  }

  // 2. Alerts: shown only for blocking / abnormal / actionable states
  const alerts: WorkspaceDetailAlert[] = [];

  if (item.migratedTo) {
    const fallbackMigrated = t("sidebarRow.detailMigratedValue", {
      host: item.migratedTo.targetHostLabel,
      branch: item.migratedTo.targetBranch,
    });
    const baseText = migratedAlertText ?? fallbackMigrated;
    alerts.push({
      id: "migrated",
      text: `${baseText} · ${item.migratedTo.targetWorkspaceId}`,
      severity: "warning",
    });
  }

  if (item.guard?.commitPushBlocked) {
    const isUnclaimedBlock = item.guard.blockReason === "unclaimed_workspace";
    alerts.push({
      id: "guard-blocked",
      text: isUnclaimedBlock
        ? t("sidebarRow.detailGuardBlockedUnclaimed")
        : t("sidebarRow.detailGuardBlockedShared"),
      severity: isUnclaimedBlock ? "danger" : "warning",
    });
  }

  if (item.setupStatus === "failed" || item.setupStatus === "blocked") {
    alerts.push({
      id: "setup-status",
      text:
        item.setupStatus === "failed"
          ? t("sidebarRow.setupFailedBadge")
          : t("sidebarRow.setupBlockedBadge"),
      severity: item.setupStatus === "failed" ? "danger" : "warning",
    });
  }

  if (handoffSignal.openAnnotationCount > 0) {
    alerts.push({
      id: "handoff-annotations",
      text: t("sidebarRow.detailAnnotationsValue", {
        total: handoffSignal.openAnnotationCount,
        actionRequired: handoffSignal.openActionRequiredCount,
      }),
      severity: handoffSignal.openActionRequiredCount > 0 ? "danger" : "warning",
    });
  } else if (handoffSignal.hasChangesRequested) {
    alerts.push({
      id: "handoff-changes",
      text: t("sidebarRow.handoffChangesBadge"),
      severity: "danger",
    });
  }

  if (item.changeRequest?.isAuthoritative === true) {
    const cr = item.changeRequest;
    const problemParts: string[] = [];
    if (cr.hasConflict) {
      problemParts.push(t("sidebarRow.prConflictBadge"));
    }
    if (cr.checksStatus === "failure") {
      problemParts.push(t("sidebarRow.prChecksFailure"));
    }
    if (cr.reviewDecision === "changes_requested") {
      problemParts.push(t("sidebarRow.prReviewChangesRequested"));
    }
    if (problemParts.length > 0) {
      const prefix = cr.forgeKind === "gitlab" ? "MR !" : "PR #";
      const idStr = cr.number !== null ? `${prefix}${cr.number}` : t("sidebarRow.detailPrShort");
      alerts.push({
        id: "pr-attention",
        text: `${idStr} · ${problemParts.join(" · ")}`,
        severity: cr.hasConflict || cr.checksStatus === "failure" ? "danger" : "warning",
        ...(onOpenUrl
          ? {
              actionLabel: t("sidebarRow.detailOpenAction"),
              onAction: () => onOpenUrl(cr.url),
            }
          : {}),
      });
    }
  }

  // 3. Compact delta rows (omit empty & clean/idle noise)
  const rows: WorkspaceDetailRow[] = [];

  // 3a. Directory path
  if (item.cwd) {
    rows.push({
      id: "path",
      label: t("sidebarRow.detailPathLabel"),
      value: item.cwd,
      mono: true,
      ...(onCopyPath
        ? {
            copyAction: {
              label: t("sidebarRow.detailCopyAction"),
              copiedLabel: t("sidebarRow.detailCopiedAction"),
              onCopy: onCopyPath,
            },
          }
        : {}),
    });
  }

  // 3b. Git delta (omit when clean, no ahead/behind/diff, and branch already shown inline or absent)
  const hasBranchOrProject = Boolean(item.projectName || item.branch);
  const inlineShowsBranch =
    placements.projectBranch !== "hidden" &&
    effectiveFields.showProjectBranch &&
    hasBranchOrProject;
  const inlineShowsDiff = placements.diffStat !== "hidden" && effectiveFields.showDiffStat;
  const hasAhead = (item.gitAhead ?? 0) > 0;
  const hasBehind = (item.gitBehind ?? 0) > 0;
  const hasDiff = Boolean(
    item.diffStat && (item.diffStat.additions > 0 || item.diffStat.deletions > 0),
  );
  const isGitRepo = item.projectKind === "git" || Boolean(item.branch);
  const isGitUnhydrated = isGitRepo && item.gitStateKnown === false;
  const hasGitDelta =
    item.gitDirty || isGitUnhydrated || hasAhead || hasBehind || (hasDiff && !inlineShowsDiff);

  if ((hasBranchOrProject && !inlineShowsBranch) || hasGitDelta) {
    const gitStateParts: string[] = [];
    if (isGitUnhydrated) {
      gitStateParts.push(t("sidebarRow.detailGitUnknown"));
    } else if (item.gitDirty) {
      gitStateParts.push(t("sidebarRow.detailGitDirty"));
    }
    if (hasAhead) {
      gitStateParts.push(`↑${item.gitAhead}`);
    }
    if (hasBehind) {
      gitStateParts.push(`↓${item.gitBehind}`);
    }
    if (hasDiff && item.diffStat) {
      gitStateParts.push(`+${item.diffStat.additions} / -${item.diffStat.deletions}`);
    }

    const branchTitle = formatGitBranchName(item.projectName, item.branch);
    let gitValue = "";
    let gitSubvalue: string | undefined;

    if (!inlineShowsBranch) {
      gitValue = branchTitle ?? t("sidebarRow.detailGitNoBranch");
      if (gitStateParts.length > 0) {
        gitSubvalue = gitStateParts.join(" · ");
      }
    } else if (item.branch) {
      gitValue =
        gitStateParts.length > 0 ? `${item.branch} · ${gitStateParts.join(" · ")}` : item.branch;
    } else {
      gitValue = gitStateParts.join(" · ");
    }

    if (gitValue) {
      rows.push({
        id: "git",
        label: t("sidebarRow.detailGitLabel"),
        value: gitValue,
        subvalue: gitSubvalue,
        valueColor: item.gitDirty ? colors.statusWarning : colors.foreground,
        mono: true,
        ...(item.branch && onCopyBranch
          ? {
              copyAction: {
                label: t("sidebarRow.detailCopyAction"),
                copiedLabel: t("sidebarRow.detailCopiedAction"),
                onCopy: onCopyBranch,
              },
            }
          : {}),
      });
    }
  }

  // 3c. Agent / model / thinking / plan / subagents (omit when purely idle with no metadata)
  const isMainRunning = runningState.isMainRunning;
  const isDelegatedRunning = runningState.isDelegatedRunning;
  const isActiveRunning = runningState.isRunning;

  let agentStatusText: string | null = null;
  let agentStatusColor = colors.foreground;

  if (isMainRunning) {
    const totalRunning = Math.max(1, runningState.runningCount);
    const subCount = Math.max(0, item.runningSubagentCount ?? 0);
    if (subCount > 0 && totalRunning > subCount) {
      agentStatusText = t(
        subCount === 1
          ? "sidebarRow.detailAgentRunningWithSub"
          : "sidebarRow.detailAgentRunningWithSubPlural",
        { count: totalRunning, subCount },
      );
    } else if (totalRunning === 1) {
      agentStatusText = t("sidebarRow.detailAgentRunningOne");
    } else {
      agentStatusText = t("sidebarRow.detailAgentRunning", { count: totalRunning });
    }
    agentStatusColor = colors.accent;
  } else if (item.agentStatus === "waiting_permission") {
    agentStatusText = t("sidebarRow.detailAgentWaitingPermission");
    agentStatusColor = colors.statusWarning;
  } else if (item.agentStatus === "needs_input") {
    agentStatusText = t("sidebarRow.detailAgentNeedsInput");
    agentStatusColor = colors.statusWarning;
  } else if (item.agentStatus === "error") {
    agentStatusText = t("sidebarRow.detailAgentError");
    agentStatusColor = colors.statusDanger;
  } else if (isDelegatedRunning) {
    const subCount = Math.max(1, runningState.delegatedRunningCount);
    agentStatusText =
      subCount === 1
        ? t("sidebarRow.detailAgentDelegatedRunningOne")
        : t("sidebarRow.detailAgentDelegatedRunning", { count: subCount });
    agentStatusColor = colors.accent;
  }

  const agentSubParts: string[] = [];
  if ((isMainRunning || isDelegatedRunning) && item.runningAgentSummary) {
    agentSubParts.push(item.runningAgentSummary);
  } else {
    if (item.agentLabel) agentSubParts.push(item.agentLabel);
    if (item.modelLabel) agentSubParts.push(item.modelLabel);
  }
  if (item.thinkingLabel) {
    agentSubParts.push(item.thinkingLabel);
  }
  if (item.currentModeId === "plan") {
    agentSubParts.push(t("sidebarRow.planModeBadge"));
  }
  if (item.todoProgress && item.todoProgress.total > 0) {
    agentSubParts.push(
      t("triage.todoProgressLine", {
        completed: item.todoProgress.completed,
        total: item.todoProgress.total,
      }),
    );
  }
  if ((item.backgroundWorkCount ?? 0) > 0) {
    agentSubParts.push(t("sidebarRow.detailBgWorkSub", { count: item.backgroundWorkCount ?? 0 }));
  }

  if (agentStatusText) {
    rows.push({
      id: "agent",
      label: t("sidebarRow.detailAgentLabel"),
      value: agentStatusText,
      subvalue: agentSubParts.length > 0 ? agentSubParts.join(" · ") : undefined,
      valueColor: agentStatusColor,
    });
  } else if (agentSubParts.length > 0) {
    rows.push({
      id: "agent",
      label: t("sidebarRow.detailAgentLabel"),
      value: agentSubParts.join(" · "),
      valueColor: colors.foreground,
    });
  }

  // 3c-ii. Dispatched Bots (independent from team-collab.owner)
  if (item.botAttribution && item.botAttribution.allBots.length > 0) {
    const primaryBot = item.botAttribution.primaryBot ?? item.botAttribution.allBots[0]!;
    const formatBotEntry = (b: (typeof item.botAttribution.allBots)[number]): string => {
      const baseName = b.isDeleted
        ? t("sidebarView.groupBotDeletedSuffix", { name: b.name })
        : b.name;
      const tags: string[] = [];
      if (b.hasActiveAgent || b.hasActiveTask) {
        tags.push(t("sidebarRow.detailBotActiveTag"));
      }
      if (b.isInitial) {
        tags.push(t("sidebarRow.detailBotInitialTag"));
      }
      return tags.length > 0 ? `${baseName} (${tags.join(" · ")})` : baseName;
    };
    const primaryText = formatBotEntry(primaryBot);
    const otherText =
      item.botAttribution.otherBots.length > 0
        ? item.botAttribution.otherBots.map(formatBotEntry).join(", ")
        : undefined;
    rows.push({
      id: "dispatched-bot",
      label: t("sidebarRow.detailDispatchedByLabel"),
      value: primaryText,
      ...(otherText ? { subvalue: otherText } : {}),
      valueColor: primaryBot.isDeleted ? colors.foregroundMuted : colors.accent,
    });
  }

  // 3d. Combined usage & duration (omit empty usage placeholder)
  const hasUsage = Boolean(item.usage && (item.usage.turns > 0 || item.usage.totalCostUsd > 0));
  const workspaceAgeMs = item.createdAtMs > 0 ? Math.max(0, nowMs - item.createdAtMs) : null;
  const currentRunMs =
    isActiveRunning && item.runStartedAtMs && item.runStartedAtMs > 0
      ? Math.max(0, nowMs - item.runStartedAtMs)
      : null;
  const agentTotalMs =
    item.usage?.totalDurationMs && item.usage.totalDurationMs > 0
      ? item.usage.totalDurationMs
      : null;

  const durationParts: string[] = [];
  if (workspaceAgeMs !== null) {
    durationParts.push(
      t("sidebarRow.detailDurationWorkspaceAge", { duration: formatDuration(workspaceAgeMs) }),
    );
  }
  if (currentRunMs !== null) {
    durationParts.push(
      t("sidebarRow.detailDurationCurrentRun", { duration: formatDuration(currentRunMs) }),
    );
  }
  if (agentTotalMs !== null) {
    durationParts.push(
      t("sidebarRow.detailDurationAgentTotal", { duration: formatDuration(agentTotalMs) }),
    );
  }

  if (hasUsage && item.usage) {
    rows.push({
      id: "usage",
      label: t("sidebarRow.detailUsageAndDurationLabel"),
      value: t("sidebarRow.detailUsageCompact", {
        total: formatUsd(item.usage.totalCostUsd),
        today: formatUsd(item.usage.todayCostUsd),
        turns: item.usage.turns,
        input: formatCompactNumber(item.usage.inputTokens),
        output: formatCompactNumber(item.usage.outputTokens),
      }),
      subvalue: durationParts.length > 0 ? durationParts.join(" · ") : undefined,
      mono: true,
    });
  } else if (durationParts.length > 0) {
    rows.push({
      id: "duration",
      label: t("sidebarRow.detailDurationLabel"),
      value: durationParts.join(" · "),
      mono: true,
    });
  }

  // 3e. Links (PR delta + hidden/overflow issues) — clickable links instead of raw URLs
  const linkItems: WorkspaceDetailInlineLink[] = [];
  const plainIssueLabels: string[] = [];

  const prSummary = buildPrSummaryLabel(item, t, colors);
  const inlineShowsPr =
    placements.prLinks !== "hidden" && item.changeRequest?.isAuthoritative === true;
  if (prSummary && item.changeRequest && (!inlineShowsPr || prSummary.hasExtraInfo)) {
    const crUrl = item.changeRequest.url;
    if (onOpenUrl) {
      linkItems.push({
        id: "pr",
        label: prSummary.label,
        color: prSummary.color,
        onPress: () => onOpenUrl(crUrl),
      });
    } else {
      plainIssueLabels.push(prSummary.label);
    }
  }

  if (item.linkedIssues && item.linkedIssues.length > 0) {
    const inlineShowsIssues =
      placements.linkedIssues !== "hidden" && effectiveFields.showLinkedIssues;
    const detailIssues = inlineShowsIssues
      ? item.linkedIssues.slice(MAX_INLINE_ISSUE_CHIPS)
      : item.linkedIssues;
    // Hermes disables ES6BlockScoping by default; use .forEach so deferred onPress callbacks get per-iteration closure slots.
    detailIssues.forEach((issue) => {
      if (issue.url && onOpenUrl) {
        const issueUrl = issue.url;
        linkItems.push({
          id: `issue:${issue.kind}:${issue.number}`,
          label: issue.label,
          mono: true,
          onPress: () => onOpenUrl(issueUrl),
        });
      } else {
        plainIssueLabels.push(issue.label);
      }
    });
  }

  if (linkItems.length > 0 || plainIssueLabels.length > 0) {
    rows.push({
      id: "links",
      label: t("sidebarRow.detailLinksLabel"),
      ...(plainIssueLabels.length > 0 ? { value: plainIssueLabels.join(" · "), mono: true } : {}),
      ...(linkItems.length > 0 ? { links: linkItems } : {}),
    });
  }

  // 3f. Service ports (shows scriptName & health status omitted from inline :port pills)
  if (item.servicePorts && item.servicePorts.length > 0) {
    const portLinks: WorkspaceDetailInlineLink[] = [];
    const plainPortTexts: string[] = [];
    // Hermes disables ES6BlockScoping by default; use .forEach so deferred onPress callbacks get per-iteration closure slots.
    item.servicePorts.forEach((svc) => {
      let stText = t("sidebarRow.detailPortRunning");
      let portColor = colors.foreground;
      if (svc.status === "healthy") {
        stText = t("sidebarRow.detailPortHealthy");
        portColor = colors.statusSuccess;
      } else if (svc.status === "error") {
        stText = t("sidebarRow.detailPortError");
        portColor = colors.statusDanger;
      }
      const label = `:${svc.port} (${svc.scriptName} · ${stText})`;
      if (svc.proxyUrl && onOpenUrl) {
        const proxyUrl = svc.proxyUrl;
        portLinks.push({
          id: `port:${svc.scriptName}:${svc.port}`,
          label,
          color: portColor,
          mono: true,
          onPress: () => onOpenUrl(proxyUrl),
        });
      } else {
        plainPortTexts.push(label);
      }
    });

    rows.push({
      id: "ports",
      label: t("sidebarRow.detailPortsLabel"),
      ...(plainPortTexts.length > 0 ? { value: plainPortTexts.join(" · "), mono: true } : {}),
      ...(portLinks.length > 0 ? { links: portLinks } : {}),
    });
  }

  // 3g. Workspace note (full text when present)
  if (item.note) {
    rows.push({
      id: "note",
      label: t("sidebarRow.detailNoteLabel"),
      value: item.note,
      valueColor: colors.foreground,
    });
  }

  // 3h. Handoff brief (without duplicating raw prUrl text)
  const handoffBrief = item.triage?.handoff ?? null;
  if (handoffBrief) {
    const ownerPart = handoffBrief.previousOwnerName
      ? t("handoff.previousOwnerOnly", { from: handoffBrief.previousOwnerName })
      : null;
    const primaryText =
      handoffBrief.resultSummary ||
      handoffBrief.blockingSummary ||
      handoffBrief.promptPreview ||
      ownerPart ||
      "";
    const fileCount = handoffBrief.changedFiles
      ? Math.max(handoffBrief.changedFiles.totalFiles, handoffBrief.changedFiles.files.length)
      : 0;
    const subParts: string[] = [];
    if (ownerPart && primaryText !== ownerPart) {
      subParts.push(ownerPart);
    }
    if (fileCount > 0) {
      subParts.push(t("triage.changedFilesShort", { count: fileCount }));
    }
    if (primaryText) {
      rows.push({
        id: "handoff",
        label: t("handoff.title"),
        value: primaryText,
        subvalue: subParts.length > 0 ? subParts.join(" · ") : undefined,
        valueColor: handoffBrief.blockingSummary ? colors.statusWarning : colors.foreground,
      });
    }
  }

  // 4. Overflow labels only (deduped against owner handle & already-visible row labels)
  const filteredLabels = filterDisplayWorkspaceLabels(item.labels, item.owner?.id);
  let inlineVisibleLabelCount = 0;
  if (
    placements.labels !== "hidden" &&
    effectiveFields.showLabels &&
    effectiveFields.maxVisibleLabels > 0
  ) {
    inlineVisibleLabelCount = Number.isFinite(effectiveFields.maxVisibleLabels)
      ? Math.min(filteredLabels.length, effectiveFields.maxVisibleLabels)
      : filteredLabels.length;
  }
  const overflowLabels = filteredLabels.slice(inlineVisibleLabelCount);

  const emptyHint =
    alerts.length === 0 && rows.length === 0 && overflowLabels.length === 0
      ? t("sidebarRow.detailEmptyHint")
      : null;

  return {
    subtitle,
    subtitleColor,
    alerts,
    rows,
    overflowLabels,
    emptyHint,
  };
}
