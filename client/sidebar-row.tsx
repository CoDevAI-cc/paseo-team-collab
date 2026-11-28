import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { getPaseoClient, useTranslation, type PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  SYSTEM_BOT_DEFAULT_EMAIL,
  SYSTEM_BOT_MEMBER_ID,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  requiresTeammateRunningConfirmation,
  resolveWorkspaceRunningState,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import { formatHandoffBriefText } from "./handoff-card.js";
import { messages } from "./messages.js";
import { assignCrossHostWorkspace } from "./remote-workspaces.js";
import {
  computeCacheWarmthDisplay,
  formatCompactNumber,
  formatUsd,
  monoFontFamily,
  StatusSpinner,
} from "./ui-primitives.js";
import {
  canShowFloatingDetailCard,
  showFloatingDetailCard,
  togglePinnedWorkspace,
  useActiveWorkspaceDrag,
  useWebWorkspaceDragSource,
  type FloatingDetailCardHandle,
  type FloatingDetailCardUpdateSpec,
  type FloatingDetailRowSpec,
} from "./web.js";

const HOVER_DETAIL_DELAY_MS = 500;
const HOVER_CLOSE_GRACE_MS = 120;
const ARCHIVE_CONFIRM_TIMEOUT_MS = 5_000;
const SOLID_DANGER_FOREGROUND = "#ffffff";

type MenuSubmode = "main" | "assign";

type PendingTeammateAction =
  | { readonly kind: "assign"; readonly targetMemberId: string | null }
  | { readonly kind: "archive" };

interface MeasurableView {
  measureInWindow?: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
}

export interface SidebarWorkspaceRowProps {
  item: SidebarWorkspaceItem;
  active: boolean;
  isMenuOpen: boolean;
  actingMemberId: string | null;
  hostMembers: readonly TeamMemberProfile[];
  showHostBadge: boolean;
  titleLines: 1 | 2 | 3;
  dragEnabled: boolean;
  nowMs: number;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  activeRowRef?: (node: unknown) => void;
  menuRowRef?: (node: unknown) => void;
  onToggleMenu(key: string, open: boolean): void;
  onOpenWorkspace(item: SidebarWorkspaceItem): void;
  onOpenSettings(): void;
}

type RelativeTimeParts =
  | { readonly unit: "now" }
  | { readonly unit: "minutes" | "hours" | "days"; readonly count: number };

function computeRelativeTimeParts(activityAtMs: number, nowMs: number): RelativeTimeParts | null {
  if (!Number.isFinite(activityAtMs) || activityAtMs <= 0) {
    return null;
  }
  const diffSec = Math.max(0, Math.floor((nowMs - activityAtMs) / 1000));
  if (diffSec < 60) {
    return { unit: "now" };
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return { unit: "minutes", count: mins };
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return { unit: "hours", count: hours };
  }
  const days = Math.floor(hours / 24);
  return { unit: "days", count: days };
}

function formatGitBranchSummary(
  projectName: string | null | undefined,
  branch: string | null | undefined,
  noBranchLabel: string,
): string {
  if (branch && projectName) {
    return `${projectName} › ${branch}`;
  }
  if (branch) {
    return branch;
  }
  return projectName ?? noBranchLabel;
}

export const SidebarWorkspaceRow = memo(function SidebarWorkspaceRow({
  item,
  active,
  isMenuOpen,
  actingMemberId,
  hostMembers,
  showHostBadge,
  titleLines,
  dragEnabled,
  nowMs,
  theme,
  layout,
  activeRowRef,
  menuRowRef,
  onToggleMenu,
  onOpenWorkspace,
  onOpenSettings,
}: SidebarWorkspaceRowProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);

  const isCompactOrTouch = layout.compact || layout.platform !== "web";
  const activeDrag = useActiveWorkspaceDrag();
  const isAnyDragging = activeDrag !== null;

  const [isRowHovered, setIsRowHovered] = useState(false);
  const [menuSubmode, setMenuSubmode] = useState<MenuSubmode>("main");
  const [menuOpenedFromMain, setMenuOpenedFromMain] = useState(false);
  const [menuOpenUpward, setMenuOpenUpward] = useState(false);

  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(item.title);
  const [savingRename, setSavingRename] = useState(false);
  const isImeComposingRef = useRef(false);

  const [assigningBusy, setAssigningBusy] = useState(false);
  const [pendingTeammateAction, setPendingTeammateAction] = useState<PendingTeammateAction | null>(
    null,
  );
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [archivingBusy, setArchivingBusy] = useState(false);

  const [hoverCardOpen, setHoverCardOpen] = useState(false);
  const [mobileDetailExpanded, setMobileDetailExpanded] = useState(false);

  const rowNodeRef = useRef<View | null>(null);
  const pointerOnRowRef = useRef(false);
  const pointerOnFloatingRef = useRef(false);
  const floatingCardHandleRef = useRef<FloatingDetailCardHandle | null>(null);
  const hoverOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const menuOpen = isMenuOpen;
  const latestMenuOpenRef = useRef(menuOpen);
  latestMenuOpenRef.current = menuOpen;

  const closeRowMenu = useCallback(() => {
    onToggleMenu(item.key, false);
  }, [item.key, onToggleMenu]);

  const dragRef = useWebWorkspaceDragSource({
    enabled: dragEnabled && !renaming && !menuOpen,
    payload: {
      key: item.key,
      hostId: item.hostId,
      workspaceId: item.workspaceId,
      ownerId: item.owner?.id ?? null,
    },
    label: item.title,
  });

  const setCombinedRowRef = useCallback(
    (node: View | null) => {
      rowNodeRef.current = node;
      dragRef(node);
      activeRowRef?.(node);
      menuRowRef?.(node);
    },
    [activeRowRef, dragRef, menuRowRef],
  );

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearHoverTimers();
    };
  }, [clearHoverTimers]);

  useEffect(() => {
    const currentKey = item.key;
    return () => {
      if (latestMenuOpenRef.current) {
        onToggleMenu(currentKey, false);
      }
    };
  }, [item.key, onToggleMenu]);

  useEffect(() => {
    if (!archiveConfirmOpen) {
      return;
    }
    const timer = setTimeout(() => {
      setArchiveConfirmOpen(false);
    }, ARCHIVE_CONFIRM_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [archiveConfirmOpen]);

  useEffect(() => {
    if (
      menuOpen ||
      renaming ||
      isAnyDragging ||
      pendingTeammateAction !== null ||
      archiveConfirmOpen
    ) {
      clearHoverTimers();
      setHoverCardOpen(false);
    }
  }, [
    archiveConfirmOpen,
    clearHoverTimers,
    isAnyDragging,
    menuOpen,
    pendingTeammateAction,
    renaming,
  ]);

  const scheduleCloseHoverCardIfOutside = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      clearTimeout(hoverCloseTimerRef.current);
    }
    hoverCloseTimerRef.current = setTimeout(() => {
      hoverCloseTimerRef.current = null;
      if (!pointerOnRowRef.current && !pointerOnFloatingRef.current) {
        setHoverCardOpen(false);
      }
    }, HOVER_CLOSE_GRACE_MS);
  }, []);

  const handlePointerEnter = useCallback(() => {
    pointerOnRowRef.current = true;
    setIsRowHovered(true);
    if (hoverCloseTimerRef.current !== null) {
      clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
    if (
      !isCompactOrTouch &&
      canShowFloatingDetailCard() &&
      !menuOpen &&
      !renaming &&
      !isAnyDragging &&
      pendingTeammateAction === null &&
      !archiveConfirmOpen
    ) {
      if (hoverOpenTimerRef.current !== null) {
        clearTimeout(hoverOpenTimerRef.current);
      }
      hoverOpenTimerRef.current = setTimeout(() => {
        hoverOpenTimerRef.current = null;
        if (pointerOnRowRef.current) {
          setHoverCardOpen(true);
        }
      }, HOVER_DETAIL_DELAY_MS);
    }
  }, [
    archiveConfirmOpen,
    isAnyDragging,
    isCompactOrTouch,
    menuOpen,
    pendingTeammateAction,
    renaming,
  ]);

  const handlePointerLeave = useCallback(() => {
    pointerOnRowRef.current = false;
    setIsRowHovered(false);
    if (hoverOpenTimerRef.current !== null) {
      clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    scheduleCloseHoverCardIfOutside();
  }, [scheduleCloseHoverCardIfOutside]);

  const enabledHostMembers = useMemo(
    () => hostMembers.filter((m) => m.enabled !== false),
    [hostMembers],
  );

  const canDirectClaimAsActing = useMemo(() => {
    if (!actingMemberId) {
      return false;
    }
    if (actingMemberId === SYSTEM_BOT_MEMBER_ID) {
      return true;
    }
    return enabledHostMembers.some((m) => m.id === actingMemberId);
  }, [actingMemberId, enabledHostMembers]);

  const openMenuWithPlacement = useCallback(
    (mode: MenuSubmode, fromMain: boolean) => {
      const measurable = rowNodeRef.current as MeasurableView | null;
      const winHeight =
        Platform.OS === "web"
          ? ((globalThis as { window?: { innerHeight?: number } }).window?.innerHeight ?? 800)
          : 800;
      if (measurable?.measureInWindow) {
        try {
          measurable.measureInWindow((_x, y) => {
            setMenuOpenUpward(y > winHeight - 260);
          });
        } catch {
          setMenuOpenUpward(false);
        }
      }
      setMenuOpenedFromMain(fromMain);
      setMenuSubmode(mode);
      onToggleMenu(item.key, true);
    },
    [item.key, onToggleMenu],
  );

  const executeAssign = useCallback(
    async (targetMemberId: string | null) => {
      if (assigningBusy) {
        return;
      }
      setAssigningBusy(true);
      setPendingTeammateAction(null);
      closeRowMenu();
      try {
        const res = await assignCrossHostWorkspace(item.hostId, item.workspaceId, targetMemberId);
        if (res.owner) {
          toast.show(t("sidebarRow.toastAssigned", { id: res.owner.id }), {
            variant: "success",
          });
        } else {
          toast.show(t("sidebarRow.toastReleased"), { variant: "info" });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("sidebarRow.toastAssignFailed", { error: msg }));
      } finally {
        setAssigningBusy(false);
      }
    },
    [assigningBusy, closeRowMenu, item.hostId, item.workspaceId, t, toast],
  );

  const requestAssign = useCallback(
    (targetMemberId: string | null) => {
      closeRowMenu();
      setArchiveConfirmOpen(false);
      const currentOwnerId = item.owner?.id ?? null;
      if (currentOwnerId === targetMemberId) {
        return;
      }
      const action = targetMemberId === null ? "release" : "transfer";
      if (
        requiresTeammateRunningConfirmation({
          item,
          actingMemberId,
          action,
        })
      ) {
        setPendingTeammateAction({ kind: "assign", targetMemberId });
        return;
      }
      void executeAssign(targetMemberId);
    },
    [actingMemberId, closeRowMenu, executeAssign, item],
  );

  const handlePressQuickClaim = useCallback(() => {
    if (assigningBusy) {
      return;
    }
    if (canDirectClaimAsActing && actingMemberId) {
      void executeAssign(actingMemberId);
      return;
    }
    openMenuWithPlacement("assign", false);
  }, [actingMemberId, assigningBusy, canDirectClaimAsActing, executeAssign, openMenuWithPlacement]);

  const handleRequestArchive = useCallback(() => {
    closeRowMenu();
    if (
      requiresTeammateRunningConfirmation({
        item,
        actingMemberId,
        action: "archive",
      })
    ) {
      setPendingTeammateAction({ kind: "archive" });
      return;
    }
    setPendingTeammateAction(null);
    setArchiveConfirmOpen(true);
  }, [actingMemberId, closeRowMenu, item]);

  const handleExecuteArchive = useCallback(async () => {
    if (archivingBusy) {
      return;
    }
    setArchivingBusy(true);
    try {
      const client = getPaseoClient(item.hostId);
      await client.workspaces.archive(item.workspaceId);
      setArchiveConfirmOpen(false);
      toast.show(t("sidebarRow.toastArchived"), { variant: "success" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("sidebarRow.toastArchiveFailed", { error: msg }));
    } finally {
      setArchivingBusy(false);
    }
  }, [archivingBusy, item.hostId, item.workspaceId, t, toast]);

  const handleBeginRename = useCallback(() => {
    closeRowMenu();
    setRenameDraft(item.title);
    setRenaming(true);
  }, [closeRowMenu, item.title]);

  const handleSubmitRename = useCallback(async () => {
    if (savingRename || isImeComposingRef.current) {
      return;
    }
    const trimmed = renameDraft.trim();
    if (trimmed === item.title) {
      setRenaming(false);
      return;
    }
    setSavingRename(true);
    try {
      const client = getPaseoClient(item.hostId);
      await client.workspaces.ref(item.workspaceId).setTitle(trimmed.length > 0 ? trimmed : null);
      setRenaming(false);
      toast.show(t("sidebarRow.toastRenamed"), { variant: "success" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("sidebarRow.toastRenameFailed", { error: msg }));
    } finally {
      setSavingRename(false);
    }
  }, [item.hostId, item.title, item.workspaceId, renameDraft, savingRename, t, toast]);

  const handleRenameKeyPress = useCallback(
    (e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      const nativeEvt = e.nativeEvent as TextInputKeyPressEventData & { isComposing?: boolean };
      if (nativeEvt.isComposing || isImeComposingRef.current) {
        return;
      }
      if (nativeEvt.key === "Escape") {
        setRenaming(false);
      }
    },
    [],
  );

  const handleCopyPath = useCallback(() => {
    closeRowMenu();
    if (!item.cwd) return;
    void copyText(item.cwd).then(
      () => toast.show(t("sidebarRow.toastPathCopied"), { variant: "success" }),
      () => toast.error(t("sidebarRow.toastCopyFailed")),
    );
  }, [closeRowMenu, item.cwd, t, toast]);

  const handleCopyBranch = useCallback(() => {
    closeRowMenu();
    if (!item.branch) return;
    void copyText(item.branch).then(
      () => toast.show(t("sidebarRow.toastBranchCopied"), { variant: "success" }),
      () => toast.error(t("sidebarRow.toastCopyFailed")),
    );
  }, [closeRowMenu, item.branch, t, toast]);

  const handoffBrief = item.triage?.handoff ?? null;
  const topUrgencyBadge = item.triage?.topUrgencyBadge ?? null;
  const urgencyHasError =
    topUrgencyBadge?.kind === "stop_error" || topUrgencyBadge?.kind === "live_issue";
  const urgencyHasWarn =
    topUrgencyBadge?.kind === "permission" || topUrgencyBadge?.kind === "question";

  const runningState = resolveWorkspaceRunningState(item);
  const isMainRunning = runningState.isMainRunning;
  const isDelegatedRunning = runningState.isDelegatedRunning;
  const isActiveRunning = runningState.isRunning;
  const isWarning =
    item.agentStatus === "needs_input" || Boolean(item.guard?.commitPushBlocked) || urgencyHasWarn;
  const isError = item.agentStatus === "error" || urgencyHasError;
  const isUnclaimedOnTeamHost = item.teamCollabEnabledOnHost && item.owner === null;

  const handleCopyHandoff = useCallback(async () => {
    if (!handoffBrief) return;
    const text = formatHandoffBriefText(handoffBrief, {
      hostLabel: item.hostName ?? item.hostId,
      workspaceTitle: item.title,
      t: (key, params) => t(key, params),
    });
    if (!text) return;
    try {
      await copyText(text);
      toast.show(t("handoff.toastCopied"), { variant: "success" });
    } catch {
      toast.error(t("handoff.toastCopyFailed"));
    }
  }, [handoffBrief, item.hostId, item.hostName, item.title, t, toast]);

  const detailRows: readonly FloatingDetailRowSpec[] = useMemo(() => {
    const rows: FloatingDetailRowSpec[] = [];

    // 1. Owner attribution
    if (item.owner) {
      const isBot = item.owner.kind === "bot" || item.owner.id === SYSTEM_BOT_MEMBER_ID;
      rows.push({
        label: t("sidebarRow.detailOwnerLabel"),
        value: `${item.owner.name} (@${item.owner.id})`,
        subvalue: isBot
          ? t("sidebarRow.detailOwnerBot", {
              email: item.owner.email || SYSTEM_BOT_DEFAULT_EMAIL,
            })
          : item.owner.email,
        valueColor: isBot ? theme.colors.accent : theme.colors.foreground,
      });
    } else if (item.teamCollabEnabledOnHost) {
      rows.push({
        label: t("sidebarRow.detailOwnerLabel"),
        value: t("sidebarRow.detailOwnerUnclaimed"),
        valueColor: theme.colors.statusWarning,
      });
    } else {
      rows.push({
        label: t("sidebarRow.detailOwnerLabel"),
        value: t("sidebarRow.detailOwnerExternal"),
        valueColor: theme.colors.foregroundMuted,
      });
    }

    // 2. Safety isolation & commit guard
    if (item.guard?.commitPushBlocked) {
      const blockText =
        item.guard.blockReason === "unclaimed_workspace"
          ? t("sidebarRow.detailGuardBlockedUnclaimed")
          : t("sidebarRow.detailGuardBlockedShared");
      rows.push({
        label: t("sidebarRow.detailGuardLabel"),
        value: blockText,
        valueColor: theme.colors.statusWarning,
      });
    } else if (item.isWorktree) {
      rows.push({
        label: t("sidebarRow.detailGuardLabel"),
        value: t("sidebarRow.detailGuardWorktreeOk"),
        valueColor: theme.colors.statusSuccess,
      });
    } else if (item.teamCollabEnabledOnHost) {
      rows.push({
        label: t("sidebarRow.detailGuardLabel"),
        value: t("sidebarRow.detailGuardSharedOk"),
        valueColor: theme.colors.foregroundMuted,
      });
    }

    // 3. Host & directory path
    rows.push({
      label: t("sidebarRow.detailHostLabel"),
      value: item.hostName ?? item.hostId,
      subvalue: item.cwd ?? undefined,
      mono: Boolean(item.cwd),
    });

    // 4. Git branch & status
    const gitStateParts: string[] = [
      item.gitDirty ? t("sidebarRow.detailGitDirty") : t("sidebarRow.detailGitClean"),
    ];
    if (item.gitAhead && item.gitAhead > 0) {
      gitStateParts.push(`↑${item.gitAhead}`);
    }
    if (item.gitBehind && item.gitBehind > 0) {
      gitStateParts.push(`↓${item.gitBehind}`);
    }
    rows.push({
      label: t("sidebarRow.detailGitLabel"),
      value: formatGitBranchSummary(
        item.projectName,
        item.branch,
        t("sidebarRow.detailGitNoBranch"),
      ),
      subvalue: gitStateParts.join(" · "),
      valueColor: item.gitDirty ? theme.colors.statusWarning : theme.colors.foreground,
      mono: true,
    });

    // 5. Agent / Model / Thinking & live status
    let statusText = t("sidebarRow.detailAgentIdle");
    let statusColor = theme.colors.foregroundMuted;
    if (isMainRunning) {
      statusText = t("sidebarRow.detailAgentRunning", {
        count: Math.max(1, runningState.runningCount),
      });
      statusColor = theme.colors.accent;
    } else if (item.agentStatus === "needs_input") {
      statusText = t("sidebarRow.detailAgentNeedsInput");
      statusColor = theme.colors.statusWarning;
    } else if (item.agentStatus === "error") {
      statusText = t("sidebarRow.detailAgentError");
      statusColor = theme.colors.statusDanger;
    } else if (isDelegatedRunning) {
      statusText = t("sidebarRow.detailAgentDelegatedRunning", {
        count: Math.max(1, runningState.delegatedRunningCount),
      });
      statusColor = theme.colors.accent;
    }
    const modelLine = [item.agentLabel, item.modelLabel, item.thinkingLabel]
      .filter(Boolean)
      .join(" · ");
    rows.push({
      label: t("sidebarRow.detailAgentLabel"),
      value: statusText,
      subvalue: modelLine || undefined,
      valueColor: statusColor,
    });

    // 6. Workspace usage statistics
    if (item.usage && (item.usage.turns > 0 || item.usage.totalCostUsd > 0)) {
      rows.push({
        label: t("sidebarRow.detailUsageLabel"),
        value: t("sidebarRow.detailUsageCost", {
          total: formatUsd(item.usage.totalCostUsd),
          today: formatUsd(item.usage.todayCostUsd),
        }),
        subvalue: t("sidebarRow.detailUsageSummary", {
          turns: item.usage.turns,
          input: formatCompactNumber(item.usage.inputTokens),
          output: formatCompactNumber(item.usage.outputTokens),
        }),
        mono: true,
      });
    } else if (item.teamCollabEnabledOnHost) {
      rows.push({
        label: t("sidebarRow.detailUsageLabel"),
        value: t("sidebarRow.detailUsageNone"),
        valueColor: theme.colors.foregroundMuted,
      });
    }

    // 7. Latest workspace handoff brief
    if (handoffBrief) {
      const summaryParts: string[] = [];
      if (handoffBrief.previousOwnerName) {
        summaryParts.push(t("handoff.previousOwnerOnly", { from: handoffBrief.previousOwnerName }));
      }
      if (handoffBrief.blockingSummary) {
        summaryParts.push(handoffBrief.blockingSummary);
      }
      const primaryText =
        handoffBrief.resultSummary ||
        handoffBrief.blockingSummary ||
        handoffBrief.promptPreview ||
        summaryParts.join(" · ");
      const fileCount = handoffBrief.changedFiles
        ? Math.max(handoffBrief.changedFiles.totalFiles, handoffBrief.changedFiles.files.length)
        : 0;
      const subParts: string[] = [];
      if (handoffBrief.previousOwnerName && primaryText !== summaryParts.join(" · ")) {
        subParts.push(t("handoff.previousOwnerOnly", { from: handoffBrief.previousOwnerName }));
      }
      if (fileCount > 0) {
        subParts.push(t("triage.changedFilesShort", { count: fileCount }));
      }
      if (handoffBrief.prUrl) {
        subParts.push(handoffBrief.prUrl);
      }
      if (primaryText) {
        rows.push({
          label: t("handoff.title"),
          value: primaryText,
          subvalue: subParts.length > 0 ? subParts.join(" · ") : undefined,
          valueColor: handoffBrief.blockingSummary
            ? theme.colors.statusWarning
            : theme.colors.foreground,
        });
      }
    }

    return rows;
  }, [
    handoffBrief,
    isDelegatedRunning,
    isMainRunning,
    item,
    runningState.delegatedRunningCount,
    runningState.runningCount,
    t,
    theme.colors,
  ]);

  const floatingPayload: FloatingDetailCardUpdateSpec = useMemo(
    () => ({
      title: item.title,
      ariaLabel: `${item.title} — ${t("sidebarRow.detailsAction")}`,
      rows: detailRows,
      labels: item.labels,
      labelsHeading: t("sidebarRow.detailLabelsLabel"),
      actionButton: handoffBrief
        ? {
            label: t("handoff.copyAction"),
            copiedLabel: t("handoff.copiedAction"),
            onPress: handleCopyHandoff,
          }
        : null,
      colors: {
        surface1: theme.colors.surface1,
        surface2: theme.colors.surface2,
        border: theme.colors.border,
        foreground: theme.colors.foreground,
        foregroundMuted: theme.colors.foregroundMuted,
      },
    }),
    [detailRows, handleCopyHandoff, handoffBrief, item.labels, item.title, t, theme.colors],
  );

  const latestFloatingPayloadRef = useRef(floatingPayload);
  latestFloatingPayloadRef.current = floatingPayload;

  const latestScheduleCloseRef = useRef(scheduleCloseHoverCardIfOutside);
  latestScheduleCloseRef.current = scheduleCloseHoverCardIfOutside;

  useEffect(() => {
    if (!hoverCardOpen || isCompactOrTouch || !canShowFloatingDetailCard()) {
      floatingCardHandleRef.current?.close();
      floatingCardHandleRef.current = null;
      pointerOnFloatingRef.current = false;
      return;
    }
    const measurable = rowNodeRef.current as MeasurableView | null;
    if (!measurable?.measureInWindow) {
      return;
    }

    let cancelled = false;

    measurable.measureInWindow((x, y, width, height) => {
      if (cancelled || width <= 0 || height <= 0) {
        return;
      }
      const handle = showFloatingDetailCard({
        anchor: { x, y, width, height },
        fontSource: rowNodeRef.current,
        ...latestFloatingPayloadRef.current,
        onPointerPresence: (inside) => {
          pointerOnFloatingRef.current = inside;
          if (inside) {
            if (hoverCloseTimerRef.current !== null) {
              clearTimeout(hoverCloseTimerRef.current);
              hoverCloseTimerRef.current = null;
            }
          } else {
            latestScheduleCloseRef.current();
          }
        },
        onDismiss: () => {
          floatingCardHandleRef.current = null;
          pointerOnFloatingRef.current = false;
          setHoverCardOpen(false);
        },
      });
      floatingCardHandleRef.current = handle;
      handle.update(latestFloatingPayloadRef.current);
    });

    return () => {
      cancelled = true;
      pointerOnFloatingRef.current = false;
      floatingCardHandleRef.current?.close();
      floatingCardHandleRef.current = null;
    };
  }, [hoverCardOpen, isCompactOrTouch]);

  useEffect(() => {
    if (!hoverCardOpen || !floatingCardHandleRef.current) {
      return;
    }
    floatingCardHandleRef.current.update(floatingPayload);
  }, [floatingPayload, hoverCardOpen]);

  let railColor: string | null = null;
  if (isError) {
    railColor = theme.colors.statusDanger;
  } else if (isWarning) {
    railColor = theme.colors.statusWarning;
  } else if (isActiveRunning) {
    railColor = theme.colors.accent;
  } else if (active) {
    railColor = theme.colors.accent;
  }

  let rowBackground = "transparent";
  if (active) {
    rowBackground = theme.colors.surface2;
  } else if (isRowHovered || menuOpen) {
    rowBackground = theme.colors.surface1;
  }

  const relativeTime = useMemo(() => {
    const parts = computeRelativeTimeParts(item.lastActivityAtMs, nowMs);
    if (!parts) return null;
    switch (parts.unit) {
      case "now":
        return t("sidebarRow.timeNow");
      case "minutes":
        return t("sidebarRow.timeMinutes", { count: parts.count });
      case "hours":
        return t("sidebarRow.timeHours", { count: parts.count });
      case "days":
        return t("sidebarRow.timeDays", { count: parts.count });
    }
  }, [item.lastActivityAtMs, nowMs, t]);

  const showKebab = isCompactOrTouch || isRowHovered || menuOpen;
  const showActionOverlay = isUnclaimedOnTeamHost || showKebab;

  // Constant right padding on Line 1 based on non-hover structural state so hover NEVER shifts text wrapping
  let titleRightClearance = 0;
  if (isUnclaimedOnTeamHost) {
    titleRightClearance = isCompactOrTouch ? 116 : 84;
  } else if (isCompactOrTouch) {
    titleRightClearance = 60;
  }

  const projectBranchText = useMemo(() => {
    if (item.projectName && item.branch) {
      return `${item.projectName} › ${item.branch}`;
    }
    return item.branch || item.projectName || null;
  }, [item.branch, item.projectName]);

  const isBotOwner = Boolean(
    item.owner && (item.owner.kind === "bot" || item.owner.id === SYSTEM_BOT_MEMBER_ID),
  );

  let rowZIndex = 1;
  if (menuOpen) {
    rowZIndex = 1000;
  } else if (isRowHovered) {
    rowZIndex = 10;
  }

  let leadingStatusNode: React.ReactNode = null;
  if (isError) {
    leadingStatusNode = (
      <View style={[styles.statusDot, { backgroundColor: theme.colors.statusDanger }]} />
    );
  } else if (isWarning) {
    leadingStatusNode = (
      <View style={[styles.statusDot, { backgroundColor: theme.colors.statusWarning }]} />
    );
  } else if (isActiveRunning) {
    leadingStatusNode = (
      <StatusSpinner
        size={11}
        color={theme.colors.accent}
        trackColor={theme.colors.border}
        accessibilityLabel={
          isDelegatedRunning
            ? t("sidebarRow.urgencyDelegatedRunning")
            : t("sidebarRow.urgencyRunning")
        }
      />
    );
  }

  let attributionBadgeNode: React.ReactNode = null;
  if (item.owner) {
    attributionBadgeNode = (
      <View style={styles.metaSegment}>
        {isBotOwner ? <Icon name="Bot" size={11} color={theme.colors.accent} /> : null}
        <Text
          numberOfLines={1}
          style={[
            styles.ownerHandleText,
            {
              color: isBotOwner ? theme.colors.accent : theme.colors.foreground,
              fontFamily: mono,
            },
          ]}
        >
          @{item.owner.id}
        </Text>
      </View>
    );
  } else if (isUnclaimedOnTeamHost) {
    attributionBadgeNode = (
      <View
        style={[
          styles.inlinePillBadge,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="AlertTriangle" size={10} color={theme.colors.statusWarning} />
        <Text
          numberOfLines={1}
          style={[styles.inlinePillText, { color: theme.colors.statusWarning }]}
        >
          {t("sidebarRow.unclaimedBadge")}
        </Text>
      </View>
    );
  }

  let urgencyMarkerNode: React.ReactNode = null;
  if (topUrgencyBadge) {
    let badgeText: string | null = null;
    let badgeColor = theme.colors.foregroundMuted;
    let badgeIcon: string | null = null;
    let badgeMono = false;

    if (topUrgencyBadge.kind === "permission") {
      badgeText = t("sidebarRow.urgencyPermission");
      badgeColor = theme.colors.statusWarning;
      badgeIcon = "ShieldAlert";
    } else if (topUrgencyBadge.kind === "question") {
      badgeText = t("sidebarRow.urgencyQuestion");
      badgeColor = theme.colors.statusWarning;
      badgeIcon = "MessageSquare";
    } else if (topUrgencyBadge.kind === "stop_error") {
      badgeColor = theme.colors.statusDanger;
      badgeIcon = "CircleAlert";
      if (topUrgencyBadge.stopKind === "quota") {
        badgeText = t("sidebarRow.urgencyQuota");
      } else {
        badgeText = t("sidebarRow.urgencyStopError");
      }
    } else if (topUrgencyBadge.kind === "live_issue") {
      badgeColor = theme.colors.statusDanger;
      badgeIcon = "AlertTriangle";
      badgeText =
        topUrgencyBadge.liveIssueKind === "looping"
          ? t("sidebarRow.urgencyLooping")
          : t("sidebarRow.urgencyStuck");
    } else if (topUrgencyBadge.kind === "running") {
      const runCount = topUrgencyBadge.count ?? 1;
      badgeColor = theme.colors.accent;
      badgeIcon = "Activity";
      badgeText =
        runCount > 1
          ? t("sidebarRow.urgencyRunningCount", { count: runCount })
          : t("sidebarRow.urgencyRunning");
    } else if (topUrgencyBadge.kind === "delegated_running") {
      const delegatedCount = topUrgencyBadge.count ?? 1;
      badgeColor = theme.colors.accent;
      badgeIcon = "Layers";
      badgeText =
        delegatedCount > 1
          ? t("sidebarRow.urgencyDelegatedRunningCount", { count: delegatedCount })
          : t("sidebarRow.urgencyDelegatedRunning");
    } else if (topUrgencyBadge.kind === "unread") {
      badgeText = t("sidebarRow.urgencyUnread");
      badgeColor = theme.colors.accent;
    } else if (topUrgencyBadge.kind === "cache_warmth" && topUrgencyBadge.cacheWarmth) {
      const display = computeCacheWarmthDisplay(topUrgencyBadge.cacheWarmth, nowMs);
      if (display.state !== "cold") {
        badgeIcon = "Clock";
        badgeMono = true;
        badgeColor =
          display.state === "expiring" ? theme.colors.statusWarning : theme.colors.foregroundMuted;
        badgeText = display.estimated
          ? t("triage.cacheEstimatedCountdown", { time: display.countdownText })
          : t("triage.cacheCountdown", { time: display.countdownText });
      }
    }

    if (badgeText) {
      urgencyMarkerNode = (
        <View style={styles.metaSegment}>
          <Text style={[styles.metaDotSep, { color: theme.colors.foregroundMuted }]}>·</Text>
          <View
            style={[
              styles.inlinePillBadge,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            {badgeIcon ? <Icon name={badgeIcon} size={10} color={badgeColor} /> : null}
            <Text
              numberOfLines={1}
              style={[
                styles.inlinePillText,
                {
                  color: badgeColor,
                  fontFamily: badgeMono ? mono : undefined,
                },
              ]}
            >
              {badgeText}
            </Text>
          </View>
        </View>
      );
    }
  }

  let guardMarkerNode: React.ReactNode = null;
  if (item.guard?.commitPushBlocked) {
    guardMarkerNode = (
      <View style={styles.metaSegment}>
        <Text style={[styles.metaDotSep, { color: theme.colors.foregroundMuted }]}>·</Text>
        <View
          style={[
            styles.inlinePillBadge,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="ShieldAlert" size={10} color={theme.colors.statusDanger} />
          <Text
            numberOfLines={1}
            style={[styles.inlinePillText, { color: theme.colors.statusDanger }]}
          >
            {t("sidebarRow.commitBlockedBadge")}
          </Text>
        </View>
      </View>
    );
  } else if (item.guard?.isSharedMainCheckout) {
    guardMarkerNode = (
      <View style={styles.metaSegment}>
        <Text style={[styles.metaDotSep, { color: theme.colors.foregroundMuted }]}>·</Text>
        <Text
          numberOfLines={1}
          style={[styles.metaMutedText, { color: theme.colors.statusWarning }]}
        >
          {t("sidebarRow.sharedDirBadge")}
        </Text>
      </View>
    );
  } else if (item.isWorktree) {
    guardMarkerNode = (
      <View style={styles.metaSegment}>
        <Text style={[styles.metaDotSep, { color: theme.colors.foregroundMuted }]}>·</Text>
        <Icon name="GitBranch" size={10} color={theme.colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={[styles.metaMutedText, { color: theme.colors.foregroundMuted }]}
        >
          {t("sidebarRow.worktreeBadge")}
        </Text>
      </View>
    );
  }

  return (
    <View
      ref={setCombinedRowRef}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      style={[
        styles.rowEnvelope,
        {
          backgroundColor: rowBackground,
          zIndex: rowZIndex,
        },
      ]}
    >
      {/* Left Status Rail (non-interactive) */}
      {railColor ? (
        <View pointerEvents="none" style={[styles.statusRail, { backgroundColor: railColor }]} />
      ) : null}

      {/* Active Workspace Outline (non-interactive, zero layout shift) */}
      {active ? (
        <View
          pointerEvents="none"
          style={[styles.activeOutline, { borderColor: theme.colors.accent }]}
        />
      ) : null}

      {/* Main Navigation Click Area (Sibling #1 — NEVER contains nested Pressables) */}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        accessibilityLabel={item.title}
        onPress={() => {
          if (menuOpen) {
            closeRowMenu();
            return;
          }
          onOpenWorkspace(item);
        }}
        onLongPress={isCompactOrTouch ? () => setMobileDetailExpanded((prev) => !prev) : undefined}
        style={({ pressed }) => [styles.mainClickArea, pressed && styles.pressedDim]}
      >
        {/* First Line: Pin + Status Dot + Title + Relative Time */}
        <View style={[styles.firstLineRow, { paddingRight: titleRightClearance }]}>
          <View style={styles.titleLeadingGroup}>
            {item.pinned ? <Icon name="Pin" size={12} color={theme.colors.accent} /> : null}
            {leadingStatusNode}
            <Text
              numberOfLines={titleLines}
              style={[styles.titleText, { color: theme.colors.foreground }]}
            >
              {item.title}
            </Text>
          </View>

          {relativeTime && !isUnclaimedOnTeamHost && !isCompactOrTouch ? (
            <Text
              numberOfLines={1}
              style={[
                styles.relativeTimeText,
                {
                  color: theme.colors.foregroundMuted,
                  opacity: showKebab ? 0 : 1,
                },
              ]}
            >
              {relativeTime}
            </Text>
          ) : null}
        </View>

        {/* Second Line: Host · Project › Branch · Attribution Badge · Isolation/Guard Marker */}
        <View style={styles.metaWrapRow}>
          {showHostBadge && item.hostName ? (
            <View style={styles.metaSegment}>
              <Icon name="Server" size={11} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={[styles.metaMutedText, { color: theme.colors.foregroundMuted }]}
              >
                {item.hostName}
              </Text>
              <Text style={[styles.metaDotSep, { color: theme.colors.foregroundMuted }]}>·</Text>
            </View>
          ) : null}

          {projectBranchText ? (
            <View style={styles.metaSegmentShrink}>
              {item.gitDirty ? (
                <View
                  accessibilityLabel={t("sidebarRow.dirtyChangesLabel")}
                  style={[styles.dirtyDot, { backgroundColor: theme.colors.statusWarning }]}
                />
              ) : null}
              <Text
                numberOfLines={1}
                style={[
                  styles.metaBranchText,
                  {
                    color: theme.colors.foregroundMuted,
                    fontFamily: mono,
                  },
                ]}
              >
                {projectBranchText}
              </Text>
              {(item.gitAhead ?? 0) > 0 || (item.gitBehind ?? 0) > 0 ? (
                <Text
                  numberOfLines={1}
                  style={[
                    styles.metaSyncCountText,
                    { color: theme.colors.foregroundMuted, fontFamily: mono },
                  ]}
                >
                  {`${(item.gitAhead ?? 0) > 0 ? `↑${item.gitAhead}` : ""}${(item.gitBehind ?? 0) > 0 ? `↓${item.gitBehind}` : ""}`}
                </Text>
              ) : null}
              <Text style={[styles.metaDotSep, { color: theme.colors.foregroundMuted }]}>·</Text>
            </View>
          ) : null}

          {/* Attribution Badge */}
          {attributionBadgeNode}

          {/* Single Highest-Priority Triage / Cache Urgency Badge */}
          {urgencyMarkerNode}

          {/* Guard / Worktree Isolation Marker */}
          {guardMarkerNode}
        </View>
      </Pressable>

      {/* Sibling #2: Right-Side Quick Actions (Strictly sibling Pressables, never nested) */}
      <View
        pointerEvents={showActionOverlay ? "box-none" : "none"}
        style={[
          styles.trailingActionsOverlay,
          {
            opacity: showActionOverlay ? 1 : 0,
            backgroundColor: rowBackground,
          },
        ]}
      >
        {isUnclaimedOnTeamHost ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("sidebarRow.claimAction")}
            disabled={assigningBusy}
            onPress={handlePressQuickClaim}
            hitSlop={4}
            style={({ pressed }) => [
              styles.claimQuickBtn,
              {
                minHeight: isCompactOrTouch ? 28 : 22,
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.accent,
              },
              assigningBusy && styles.disabledDim,
              pressed && styles.pressedDim,
            ]}
          >
            <Icon name="UserCheck" size={11} color={theme.colors.accent} />
            <Text
              numberOfLines={1}
              style={[styles.claimQuickBtnText, { color: theme.colors.accent }]}
            >
              {assigningBusy ? t("sidebarRow.claimingAction") : t("sidebarRow.claimAction")}
            </Text>
          </Pressable>
        ) : null}

        {isCompactOrTouch ? (
          <RowIconButton
            icon="Info"
            label={t("sidebarRow.detailsAction")}
            compactTouch
            active={mobileDetailExpanded}
            theme={theme}
            onPress={() => setMobileDetailExpanded((prev) => !prev)}
          />
        ) : null}

        {showKebab ? (
          <RowIconButton
            icon="Ellipsis"
            label={t("sidebarRow.moreActions")}
            compactTouch={isCompactOrTouch}
            active={menuOpen}
            theme={theme}
            onPress={() => {
              if (menuOpen) {
                closeRowMenu();
              } else {
                openMenuWithPlacement("main", true);
              }
            }}
          />
        ) : null}
      </View>

      {/* Sibling #3: Inline Rename Bar */}
      {renaming ? (
        <View
          style={[
            styles.inlineBar,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          <TextInput
            value={renameDraft}
            onChangeText={setRenameDraft}
            placeholder={t("sidebarRow.renamePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            autoFocus
            editable={!savingRename}
            onKeyPress={handleRenameKeyPress}
            onSubmitEditing={() => void handleSubmitRename()}
            {...(Platform.OS === "web"
              ? ({
                  onCompositionStart: () => {
                    isImeComposingRef.current = true;
                  },
                  onCompositionEnd: () => {
                    isImeComposingRef.current = false;
                  },
                } as object)
              : {})}
            style={[
              styles.renameInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          />
          <View style={styles.inlineConfirmBtns}>
            <InlineSmallButton
              label={t("sidebarRow.cancelAction")}
              variant="ghost"
              disabled={savingRename}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setRenaming(false)}
            />
            <InlineSmallButton
              label={savingRename ? t("sidebarRow.renameSaving") : t("sidebarRow.renameSave")}
              variant="secondary"
              disabled={savingRename}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => void handleSubmitRename()}
            />
          </View>
        </View>
      ) : null}

      {/* Sibling #4: Anti-Misfire Confirmation #1 — Teammate Running Warning */}
      {pendingTeammateAction !== null ? (
        <View
          style={[
            styles.inlineBar,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.statusWarning,
            },
          ]}
        >
          <View style={styles.inlineWarnRow}>
            <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
            <Text style={[styles.inlineWarnText, { color: theme.colors.foreground }]}>
              {t("sidebarRow.teammateRunningWarn", { id: item.owner?.id ?? "" })}
            </Text>
          </View>
          <View style={styles.inlineConfirmBtns}>
            <InlineSmallButton
              label={t("sidebarRow.cancelAction")}
              variant="ghost"
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setPendingTeammateAction(null)}
            />
            <InlineSmallButton
              label={t("sidebarRow.confirmAction")}
              variant="warning"
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => {
                const action = pendingTeammateAction;
                setPendingTeammateAction(null);
                if (action.kind === "assign") {
                  void executeAssign(action.targetMemberId);
                } else {
                  setArchiveConfirmOpen(true);
                }
              }}
            />
          </View>
        </View>
      ) : null}

      {/* Sibling #5: Anti-Misfire Confirmation #2 — 5s Safe Archive Confirmation */}
      {archiveConfirmOpen ? (
        <View
          style={[
            styles.inlineBar,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text style={[styles.inlineWarnText, { color: theme.colors.foreground }]}>
            {t("sidebarRow.archiveConfirmPrompt")}
          </Text>
          <View style={styles.inlineConfirmBtns}>
            <InlineSmallButton
              label={t("sidebarRow.cancelAction")}
              variant="ghost"
              disabled={archivingBusy}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setArchiveConfirmOpen(false)}
            />
            <InlineSmallButton
              label={
                archivingBusy
                  ? t("sidebarRow.archivingAction")
                  : t("sidebarRow.archiveConfirmAction")
              }
              variant="danger"
              disabled={archivingBusy}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => void handleExecuteArchive()}
            />
          </View>
        </View>
      ) : null}

      {/* Sibling #6: Mobile / Compact Expandable Detail Panel */}
      {isCompactOrTouch && mobileDetailExpanded ? (
        <View
          style={[
            styles.mobileDetailBox,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          {detailRows.map((dRow) => (
            <View key={dRow.label} style={styles.mobileDetailField}>
              <Text style={[styles.mobileDetailLabel, { color: theme.colors.foregroundMuted }]}>
                {dRow.label}
              </Text>
              <Text
                style={[
                  styles.mobileDetailValue,
                  {
                    color: dRow.valueColor ?? theme.colors.foreground,
                    fontFamily: dRow.mono ? mono : undefined,
                  },
                ]}
              >
                {dRow.value}
              </Text>
              {dRow.subvalue ? (
                <Text
                  style={[
                    styles.mobileDetailSubvalue,
                    {
                      color: theme.colors.foregroundMuted,
                      fontFamily: dRow.mono ? mono : undefined,
                    },
                  ]}
                >
                  {dRow.subvalue}
                </Text>
              ) : null}
            </View>
          ))}
          {item.labels.length > 0 ? (
            <View style={styles.mobileLabelsWrap}>
              {item.labels.map((tag) => (
                <View
                  key={tag}
                  style={[
                    styles.inlinePillBadge,
                    {
                      backgroundColor: theme.colors.surface2,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.inlinePillText, { color: theme.colors.foregroundMuted }]}>
                    {tag}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
          {handoffBrief ? (
            <View style={styles.inlineConfirmBtns}>
              <InlineSmallButton
                label={t("handoff.copyAction")}
                variant="secondary"
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => void handleCopyHandoff()}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Sibling #7: Compact Floating Overflow / Member Assignment Menu */}
      {menuOpen ? (
        <View
          accessibilityRole="menu"
          style={[
            styles.floatingMenu,
            menuOpenUpward ? styles.floatingMenuUpward : styles.floatingMenuDownward,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {menuSubmode === "main" ? (
            <>
              {item.teamCollabEnabledOnHost ? (
                <MenuRowButton
                  icon="UserCheck"
                  label={t("sidebarRow.menuAssignMember")}
                  trailingChevron
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => setMenuSubmode("assign")}
                />
              ) : null}

              {item.teamCollabEnabledOnHost && item.owner !== null ? (
                <MenuRowButton
                  icon="UserMinus"
                  label={t("sidebarRow.menuReleaseOwner")}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => requestAssign(null)}
                />
              ) : null}

              <MenuRowButton
                icon="Pin"
                label={item.pinned ? t("sidebarRow.menuUnpin") : t("sidebarRow.menuPin")}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => {
                  closeRowMenu();
                  togglePinnedWorkspace(item.key);
                }}
              />

              <MenuRowButton
                icon="Pencil"
                label={t("sidebarRow.menuRename")}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={handleBeginRename}
              />

              {item.cwd ? (
                <MenuRowButton
                  icon="Copy"
                  label={t("sidebarRow.menuCopyPath")}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={handleCopyPath}
                />
              ) : null}

              {item.branch ? (
                <MenuRowButton
                  icon="GitBranch"
                  label={t("sidebarRow.menuCopyBranch")}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={handleCopyBranch}
                />
              ) : null}

              <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />

              <MenuRowButton
                icon="Archive"
                label={t("sidebarRow.menuArchive")}
                danger
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={handleRequestArchive}
              />
            </>
          ) : (
            <>
              {menuOpenedFromMain ? (
                <>
                  <MenuRowButton
                    icon="ArrowLeft"
                    label={t("sidebarRow.menuBackToActions")}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() => setMenuSubmode("main")}
                  />
                  <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />
                </>
              ) : null}

              {enabledHostMembers.length === 0 ? (
                <View style={styles.emptyMembersMenuBlock}>
                  <Text
                    style={[styles.emptyMembersMenuText, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("sidebarRow.menuNoMembers")}
                  </Text>
                  <MenuRowButton
                    icon="KeyRound"
                    label={t("sidebarRow.menuOpenSettings")}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() => {
                      closeRowMenu();
                      onOpenSettings();
                    }}
                  />
                </View>
              ) : (
                enabledHostMembers.map((member) => {
                  const selected = item.owner?.kind === "member" && item.owner.id === member.id;
                  return (
                    <MenuRowButton
                      key={member.id}
                      icon={selected ? "Check" : "User"}
                      label={`${member.name} · @${member.id}`}
                      selected={selected}
                      isCompactOrTouch={isCompactOrTouch}
                      theme={theme}
                      onPress={() => requestAssign(member.id)}
                    />
                  );
                })
              )}

              <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />

              <MenuRowButton
                icon={isBotOwner ? "Check" : "Bot"}
                label={t("sidebarRow.menuAssignBot")}
                selected={isBotOwner}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => requestAssign(SYSTEM_BOT_MEMBER_ID)}
              />
            </>
          )}
        </View>
      ) : null}
    </View>
  );
});

const RowIconButton = memo(function RowIconButton({
  icon,
  label,
  compactTouch,
  active = false,
  theme,
  onPress,
}: {
  icon: string;
  label: string;
  compactTouch: boolean;
  active?: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const boxSize = compactTouch ? 28 : 22;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.iconBtn,
        {
          width: boxSize,
          height: boxSize,
          backgroundColor: hovered || active ? theme.colors.surface2 : "transparent",
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon
        name={icon}
        size={14}
        color={hovered || active ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
    </Pressable>
  );
});

const MenuRowButton = memo(function MenuRowButton({
  icon,
  label,
  danger = false,
  selected = false,
  trailingChevron = false,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  icon: string;
  label: string;
  danger?: boolean;
  selected?: boolean;
  trailingChevron?: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  let fgColor = theme.colors.foreground;
  let iconColor = theme.colors.foregroundMuted;
  if (danger) {
    fgColor = theme.colors.statusDanger;
    iconColor = theme.colors.statusDanger;
  } else if (selected) {
    fgColor = theme.colors.accent;
    iconColor = theme.colors.accent;
  }

  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.menuItemRow,
        {
          minHeight: isCompactOrTouch ? 36 : 30,
          backgroundColor: hovered || selected ? theme.colors.surface2 : "transparent",
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon name={icon} size={13} color={iconColor} />
      <Text numberOfLines={1} style={[styles.menuItemLabel, { color: fgColor }]}>
        {label}
      </Text>
      {trailingChevron ? (
        <Icon name="ChevronRight" size={12} color={theme.colors.foregroundMuted} />
      ) : null}
    </Pressable>
  );
});

const InlineSmallButton = memo(function InlineSmallButton({
  label,
  variant,
  disabled = false,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  label: string;
  variant: "ghost" | "secondary" | "warning" | "danger";
  disabled?: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  let bg = "transparent";
  let border = "transparent";
  let fg = theme.colors.foregroundMuted;
  if (variant === "secondary") {
    bg = hovered ? theme.colors.surface0 : theme.colors.surface2;
    border = theme.colors.border;
    fg = theme.colors.foreground;
  } else if (variant === "warning") {
    bg = theme.colors.surface2;
    border = theme.colors.statusWarning;
    fg = theme.colors.statusWarning;
  } else if (variant === "danger") {
    bg = theme.colors.statusDanger;
    border = theme.colors.statusDanger;
    fg = SOLID_DANGER_FOREGROUND;
  } else if (hovered) {
    bg = theme.colors.surface2;
    fg = theme.colors.foreground;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.inlineSmallBtn,
        {
          minHeight: isCompactOrTouch ? 32 : 24,
          backgroundColor: bg,
          borderColor: border,
          borderWidth: border === "transparent" ? 0 : 1,
        },
        disabled && styles.disabledDim,
        pressed && !disabled && styles.pressedDim,
      ]}
    >
      <Text numberOfLines={1} style={[styles.inlineSmallBtnText, { color: fg }]}>
        {label}
      </Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  rowEnvelope: {
    position: "relative",
    borderRadius: 8,
    marginVertical: 2,
  },
  statusRail: {
    position: "absolute",
    left: 0,
    top: 8,
    bottom: 8,
    width: 3,
    borderRadius: 2,
    zIndex: 4,
  },
  activeOutline: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderRadius: 8,
    borderWidth: 1,
    zIndex: 5,
  },
  mainClickArea: {
    paddingVertical: 8,
    paddingLeft: 12,
    paddingRight: 8,
    gap: 4,
  },
  firstLineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
    minHeight: 20,
  },
  titleLeadingGroup: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  titleText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "400",
  },
  relativeTimeText: {
    fontSize: 11,
    lineHeight: 18,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  metaWrapRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 4,
    rowGap: 4,
  },
  metaSegment: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  metaSegmentShrink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  dirtyDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  metaMutedText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
  },
  metaBranchText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
    flexShrink: 1,
  },
  metaSyncCountText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  metaDotSep: {
    fontSize: 11,
    lineHeight: 16,
  },
  ownerHandleText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
  },
  inlinePillBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inlinePillText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  trailingActionsOverlay: {
    position: "absolute",
    top: 6,
    right: 6,
    minHeight: 22,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingLeft: 4,
    borderRadius: 6,
    zIndex: 12,
  },
  claimQuickBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    borderRadius: 999,
    borderWidth: 1,
  },
  claimQuickBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  iconBtn: {
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  inlineBar: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderTopWidth: 1,
    gap: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
  },
  renameInput: {
    fontSize: 12,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  inlineWarnRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  inlineWarnText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "400",
  },
  inlineConfirmBtns: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
  inlineSmallBtn: {
    paddingHorizontal: 10,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  inlineSmallBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  mobileDetailBox: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
  },
  mobileDetailField: {
    gap: 2,
  },
  mobileDetailLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  mobileDetailValue: {
    fontSize: 12,
    fontWeight: "400",
  },
  mobileDetailSubvalue: {
    fontSize: 11,
    fontWeight: "400",
  },
  mobileLabelsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
    paddingTop: 4,
  },
  floatingMenu: {
    position: "absolute",
    right: 8,
    minWidth: 196,
    maxWidth: 260,
    padding: 4,
    borderRadius: 8,
    borderWidth: 1,
    gap: 2,
    zIndex: 60,
    elevation: 6,
  },
  floatingMenuDownward: {
    top: 32,
  },
  floatingMenuUpward: {
    bottom: "100%",
    marginBottom: 4,
  },
  menuItemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
  },
  menuItemLabel: {
    flex: 1,
    fontSize: 12,
    fontWeight: "400",
  },
  menuDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 2,
  },
  emptyMembersMenuBlock: {
    paddingHorizontal: 4,
    paddingVertical: 4,
    gap: 4,
  },
  emptyMembersMenuText: {
    fontSize: 11,
    paddingHorizontal: 6,
  },
  disabledDim: {
    opacity: 0.5,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
