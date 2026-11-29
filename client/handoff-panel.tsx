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
import {
  getPaseoClient,
  useRpc,
  useTranslation,
  type PluginFilePanelProps,
  type PluginHostProps,
  type PluginTab,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatTeamWorkspaceLabel,
  normalizeTeamSlug,
  teamCollabHandoffAnnotateRpc,
  teamCollabHandoffClaimRpc,
  teamCollabHandoffCreateRpc,
  teamCollabHandoffDetailRpc,
  teamCollabHandoffResolveAnnotationRpc,
  teamCollabRosterStatusRpc,
  type HandoffAnnotation,
  type HandoffAnnotationAnchorType,
  type HandoffAnnotationKind,
  type HandoffBlockedRunningAgent,
  type HandoffSuggestedReturnTarget,
  type HandoffTargetKind,
  type TeamCollabHandoffAnnotateInput,
  type TeamCollabHandoffAnnotateOutput,
  type TeamCollabHandoffClaimInput,
  type TeamCollabHandoffClaimOutput,
  type TeamCollabHandoffCreateInput,
  type TeamCollabHandoffCreateOutput,
  type TeamCollabHandoffDetailInput,
  type TeamCollabHandoffDetailOutput,
  type TeamCollabHandoffResolveAnnotationInput,
  type TeamCollabHandoffResolveAnnotationOutput,
  type TeamMemberProfile,
  type WorkspaceHandoffBrief,
} from "../shared/contracts.js";
import {
  hashIdentityColor,
  isDarkSurface,
  resolveIdentityForeground,
} from "../shared/identity-palette.js";
import {
  getTeamCollabHosts,
  isHandoffRpcUnsupportedError,
  refreshHostSnapshot,
} from "./host-registry.js";
import { formatHandoffConflictMessage, messages } from "./messages.js";
import type { HandoffConflictInfo } from "../shared/contracts.js";
import { setOptimisticCrossHostOwner } from "./remote-workspaces.js";
import {
  ActionButton,
  formatShortTimestamp,
  monoFontFamily,
  SegmentedTabs,
  StatusTag,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";
import { useDefaultMemberId } from "./web.js";
import { setLiveWorkspaceOwner, useRosterRefreshVersion } from "./workspace-store.js";

export const PRESET_TEAM_SLUGS: readonly string[] = ["fe", "be", "qa", "pm", "ops"] as const;

export type HandoffSlashFeedback =
  | { readonly kind: "conflict"; readonly conflict: HandoffConflictInfo | null }
  | { readonly kind: "error"; readonly error: string };

const pendingSlashFeedbackByWorkspace = new Map<string, HandoffSlashFeedback>();
const slashFeedbackListeners = new Set<() => void>();

export function publishHandoffSlashFeedback(
  workspaceId: string,
  feedback: HandoffSlashFeedback,
): void {
  pendingSlashFeedbackByWorkspace.set(workspaceId, feedback);
  for (const listener of slashFeedbackListeners) {
    listener();
  }
}

function consumeHandoffSlashFeedback(workspaceId: string): HandoffSlashFeedback | null {
  const found = pendingSlashFeedbackByWorkspace.get(workspaceId) ?? null;
  if (found) {
    pendingSlashFeedbackByWorkspace.delete(workspaceId);
  }
  return found;
}

export type ParsedHandoffSlashCommand =
  | { readonly kind: "open_panel" }
  | { readonly kind: "team"; readonly teamId: string; readonly note: string | null }
  | { readonly kind: "member"; readonly memberId: string; readonly note: string | null };

export function parseHandoffSlashArgs(rawArgs: string): ParsedHandoffSlashCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { kind: "open_panel" };
  }
  const spaceIdx = trimmed.search(/\s/);
  const targetToken = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const restNote = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
  const note = restNote.length > 0 ? restNote : null;

  const lower = targetToken.toLowerCase();
  if (lower.startsWith("@team:") || lower.startsWith("team:")) {
    const rawSlug = lower.startsWith("@team:")
      ? targetToken.slice("@team:".length)
      : targetToken.slice("team:".length);
    const slug = normalizeTeamSlug(rawSlug);
    if (slug) {
      return { kind: "team", teamId: slug, note };
    }
    return { kind: "open_panel" };
  }

  const memberId = targetToken.replace(/^@/, "").trim();
  if (!memberId) {
    return { kind: "open_panel" };
  }
  return { kind: "member", memberId, note };
}

function annotationKindPriority(kind: HandoffAnnotationKind): number {
  if (kind === "action_required") return 0;
  if (kind === "question") return 1;
  return 2;
}

export function buildAgentReworkPrompt(
  detail: Pick<
    TeamCollabHandoffDetailOutput,
    "annotations" | "brief" | "events" | "mirrorRelativePath"
  >,
): string {
  const mirrorPath = detail.mirrorRelativePath?.trim() || ".paseo/HANDOFF.md";
  const openAnnotations = detail.annotations
    .filter((ann) => ann.status === "open")
    .sort(
      (a, b) =>
        annotationKindPriority(a.kind) - annotationKindPriority(b.kind) ||
        a.createdAt.localeCompare(b.createdAt),
    );

  const lines: string[] = [
    `Please read ${mirrorPath} for the latest workspace handoff context and address the open review annotations below.`,
  ];

  const latestNote = detail.events[0]?.note ?? detail.brief?.note ?? null;
  if (latestNote && latestNote.trim()) {
    lines.push("", `Handoff note: ${latestNote.trim()}`);
  }

  if (openAnnotations.length > 0) {
    lines.push("", `Open annotations (${openAnnotations.length}):`);
    for (const ann of openAnnotations) {
      const kindTag = ann.kind.toUpperCase();
      let anchorTag = "general";
      if (ann.anchorType === "file") {
        anchorTag = `file: ${ann.anchorKey}`;
      } else if (ann.anchorType === "section") {
        anchorTag = `section: ${ann.anchorKey}`;
      }
      const authorTag = ann.authorTeamId
        ? `@${ann.authorId} · ${formatTeamWorkspaceLabel(ann.authorTeamId)}`
        : `@${ann.authorId}`;
      lines.push(`- [${kindTag}] [${anchorTag}] (${authorTag}): ${ann.body}`);
    }
  }

  return lines.join("\n");
}

function resolveTeamColor(teamId: string, isDark: boolean): string {
  return resolveIdentityForeground(hashIdentityColor(`team:${teamId}`), isDark);
}

function formatSuggestedTargetLabel(target: HandoffSuggestedReturnTarget): string {
  if (target.targetKind === "member" && target.memberId) {
    return target.memberName ? `${target.memberName} (@${target.memberId})` : `@${target.memberId}`;
  }
  if (target.teamId) {
    return formatTeamWorkspaceLabel(target.teamId);
  }
  return "";
}

function formatEventParticipant(
  memberId: string | null | undefined,
  memberName: string | null | undefined,
  teamId: string | null | undefined,
  unclaimedLabel: string,
): string {
  if (memberId) {
    return memberName ? `${memberName} (@${memberId})` : `@${memberId}`;
  }
  if (teamId) {
    return formatTeamWorkspaceLabel(teamId);
  }
  return unclaimedLabel;
}

interface ActiveAnnotationDraft {
  anchorType: HandoffAnnotationAnchorType;
  anchorKey: string;
  kind: HandoffAnnotationKind;
  body: string;
}

interface PendingRunningOverride {
  input: TeamCollabHandoffCreateInput;
  targetLabel: string;
  blockedAgents: HandoffBlockedRunningAgent[];
}

export interface HandoffPanelProps {
  workspaceId: string;
  hostId?: string | null;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  tab?: PluginTab;
  rawFilePath?: string | null;
  initialDetail?: TeamCollabHandoffDetailOutput | null;
  initialReadOnlyBrief?: WorkspaceHandoffBrief | null;
  initialReadOnlyLegacy?: boolean;
  rosterMembersOverride?: readonly TeamMemberProfile[];
  actingMemberIdOverride?: string | null;
  onFetchDetail?: (input: TeamCollabHandoffDetailInput) => Promise<TeamCollabHandoffDetailOutput>;
  onCreateHandoff?: (input: TeamCollabHandoffCreateInput) => Promise<TeamCollabHandoffCreateOutput>;
  onClaimHandoff?: (input: TeamCollabHandoffClaimInput) => Promise<TeamCollabHandoffClaimOutput>;
  onAddAnnotation?: (
    input: TeamCollabHandoffAnnotateInput,
  ) => Promise<TeamCollabHandoffAnnotateOutput>;
  onResolveAnnotation?: (
    input: TeamCollabHandoffResolveAnnotationInput,
  ) => Promise<TeamCollabHandoffResolveAnnotationOutput>;
  onDispatchCurrentSession?: (prompt: string) => Promise<void>;
  onDispatchNewSession?: (prompt: string) => Promise<void>;
}

export const HandoffPanel = memo(function HandoffPanel({
  workspaceId,
  hostId,
  theme,
  layout,
  rawFilePath,
  initialDetail,
  initialReadOnlyBrief = null,
  initialReadOnlyLegacy = false,
  rosterMembersOverride,
  actingMemberIdOverride,
  onFetchDetail,
  onCreateHandoff,
  onClaimHandoff,
  onAddAnnotation,
  onResolveAnnotation,
  onDispatchCurrentSession,
  onDispatchNewSession,
}: HandoffPanelProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);
  const isDark = isDarkSurface(theme.colors.surface0);

  const detailRpc = useRpc(teamCollabHandoffDetailRpc);
  const createRpc = useRpc(teamCollabHandoffCreateRpc);
  const claimRpc = useRpc(teamCollabHandoffClaimRpc);
  const annotateRpc = useRpc(teamCollabHandoffAnnotateRpc);
  const resolveAnnotationRpc = useRpc(teamCollabHandoffResolveAnnotationRpc);
  const rosterRpc = useRpc(teamCollabRosterStatusRpc);

  const [storedMemberId] = useDefaultMemberId();
  const actingMemberId =
    actingMemberIdOverride !== undefined ? actingMemberIdOverride : storedMemberId;
  const rosterRefreshVersion = useRosterRefreshVersion();

  const [detail, setDetail] = useState<TeamCollabHandoffDetailOutput | null>(initialDetail ?? null);
  const [readOnlyLegacy, setReadOnlyLegacy] = useState<boolean>(initialReadOnlyLegacy);
  const [readOnlyBrief, setReadOnlyBrief] = useState<WorkspaceHandoffBrief | null>(
    initialReadOnlyBrief,
  );
  const [loading, setLoading] = useState<boolean>(!initialDetail && !initialReadOnlyLegacy);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rosterMembers, setRosterMembers] = useState<readonly TeamMemberProfile[]>(
    rosterMembersOverride ?? [],
  );

  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [activeDraft, setActiveDraft] = useState<ActiveAnnotationDraft | null>(null);
  const [savingAnnotation, setSavingAnnotation] = useState(false);
  const [busyAnnotationId, setBusyAnnotationId] = useState<string | null>(null);

  const [claimingBusy, setClaimingBusy] = useState(false);
  const [dispatchingMode, setDispatchingMode] = useState<"current" | "new" | null>(null);

  const [handoffNote, setHandoffNote] = useState("");
  const [targetKind, setTargetKind] = useState<HandoffTargetKind>("team");
  const [selectedTeamSlug, setSelectedTeamSlug] = useState<string>("");
  const [customTeamInput, setCustomTeamInput] = useState<string>("");
  const [selectedMemberId, setSelectedMemberId] = useState<string>("");
  const [submittingHandoff, setSubmittingHandoff] = useState(false);
  const [handoffFormError, setHandoffFormError] = useState<string | null>(null);
  const [pendingRunningOverride, setPendingRunningOverride] =
    useState<PendingRunningOverride | null>(null);

  const annotationImeRef = useRef(false);
  const handoffNoteImeRef = useRef(false);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const flushFeedback = () => {
      const feedback = consumeHandoffSlashFeedback(workspaceId);
      if (!feedback) return;
      if (feedback.kind === "conflict") {
        toast.show(formatHandoffConflictMessage(feedback.conflict, t), { variant: "warning" });
      } else {
        toast.error(t("handoffPanel.toastHandoffFailed", { error: feedback.error }));
      }
    };
    flushFeedback();
    slashFeedbackListeners.add(flushFeedback);
    return () => {
      slashFeedbackListeners.delete(flushFeedback);
    };
  }, [t, toast, workspaceId]);

  useEffect(() => {
    if (rosterMembersOverride) {
      setRosterMembers(rosterMembersOverride);
      return;
    }
    let cancelled = false;
    void rosterRpc({})
      .then((res) => {
        if (!cancelled) {
          setRosterMembers(res.members);
        }
      })
      .catch(() => {
        // Non-blocking fallback
      });
    return () => {
      cancelled = true;
    };
  }, [rosterMembersOverride, rosterRefreshVersion, rosterRpc]);

  const loadDetail = useCallback(async () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setLoading(true);
    setLoadError(null);
    const input: TeamCollabHandoffDetailInput = {
      workspaceId,
      actorMemberId: actingMemberId,
      limitEvents: 20,
    };
    try {
      const res = onFetchDetail ? await onFetchDetail(input) : await detailRpc(input);
      if (!mountedRef.current || requestSeqRef.current !== seq) {
        return;
      }
      setDetail(res);
      setReadOnlyLegacy(false);
      setReadOnlyBrief(res.brief ?? null);
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq) {
        return;
      }
      if (isHandoffRpcUnsupportedError(error)) {
        setReadOnlyLegacy(true);
        setLoadError(null);
      } else {
        setLoadError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [actingMemberId, detailRpc, onFetchDetail, workspaceId]);

  useEffect(() => {
    if (initialDetail !== undefined || initialReadOnlyLegacy) {
      return;
    }
    void loadDetail();
  }, [initialDetail, initialReadOnlyLegacy, loadDetail]);

  const enabledMembers = useMemo(
    () => rosterMembers.filter((m) => m.enabled !== false),
    [rosterMembers],
  );

  const actingMemberProfile = useMemo(
    () => (actingMemberId ? (rosterMembers.find((m) => m.id === actingMemberId) ?? null) : null),
    [actingMemberId, rosterMembers],
  );

  const availableTeams = useMemo(() => {
    const set = new Set<string>(PRESET_TEAM_SLUGS);
    for (const member of rosterMembers) {
      for (const rawTeam of member.teams ?? []) {
        const slug = normalizeTeamSlug(rawTeam);
        if (slug) {
          set.add(slug);
        }
      }
    }
    if (detail?.pendingTeam?.teamId) {
      set.add(detail.pendingTeam.teamId);
    }
    return Array.from(set);
  }, [detail?.pendingTeam?.teamId, rosterMembers]);

  const latestEvent = detail?.events[0] ?? null;
  const effectiveBrief = detail?.brief ?? readOnlyBrief;
  const effectiveOwner = detail?.owner ?? null;
  const effectivePendingTeam = detail?.pendingTeam ?? null;
  const effectiveStatus =
    effectivePendingTeam?.status ?? latestEvent?.status ?? effectiveBrief?.status ?? null;

  const annotations = useMemo(() => detail?.annotations ?? [], [detail?.annotations]);
  const openAnnotationCount =
    detail?.openAnnotationCount ?? annotations.filter((a) => a.status === "open").length;
  const openActionRequiredCount =
    detail?.openActionRequiredCount ??
    annotations.filter((a) => a.status === "open" && a.kind === "action_required").length;

  const changedFiles = useMemo(() => {
    const set = new Set<string>();
    for (const f of detail?.changedFiles ?? []) {
      if (f.trim()) set.add(f.trim());
    }
    for (const f of effectiveBrief?.changedFiles?.files ?? []) {
      if (f.trim()) set.add(f.trim());
    }
    for (const ann of annotations) {
      if (ann.anchorType === "file" && ann.anchorKey.trim()) {
        set.add(ann.anchorKey.trim());
      }
    }
    return Array.from(set);
  }, [annotations, detail?.changedFiles, effectiveBrief?.changedFiles?.files]);

  const noteAnnotations = useMemo(
    () => annotations.filter((a) => a.anchorType === "section" && a.anchorKey === "note"),
    [annotations],
  );
  const summaryAnnotations = useMemo(
    () =>
      annotations.filter(
        (a) =>
          a.anchorType === "section" && (a.anchorKey === "summary" || a.anchorKey === "blocker"),
      ),
    [annotations],
  );
  const fileAnnotationsByPath = useMemo(() => {
    const map = new Map<string, HandoffAnnotation[]>();
    for (const ann of annotations) {
      if (ann.anchorType !== "file") continue;
      const list = map.get(ann.anchorKey) ?? [];
      list.push(ann);
      map.set(ann.anchorKey, list);
    }
    return map;
  }, [annotations]);
  const generalAnnotations = useMemo(
    () =>
      annotations.filter(
        (a) =>
          a.anchorType === "general" ||
          (a.anchorType === "section" &&
            a.anchorKey !== "note" &&
            a.anchorKey !== "summary" &&
            a.anchorKey !== "blocker"),
      ),
    [annotations],
  );

  const syncOptimisticState = useCallback(
    (
      owner: TeamCollabHandoffCreateOutput["owner"],
      pendingTeam: TeamCollabHandoffCreateOutput["pendingTeam"],
      isWorktree?: boolean,
    ) => {
      setLiveWorkspaceOwner(workspaceId, owner, { isWorktree, pendingTeam });
      if (hostId) {
        setOptimisticCrossHostOwner(hostId, workspaceId, owner, isWorktree, pendingTeam);
        void refreshHostSnapshot(hostId, [workspaceId]).catch(() => {});
      }
    },
    [hostId, workspaceId],
  );

  const handleClaim = useCallback(async () => {
    if (claimingBusy || readOnlyLegacy) {
      return;
    }
    if (!actingMemberId) {
      toast.show(t("handoffPanel.claimSelectIdentityHint"), { variant: "warning" });
      return;
    }
    setClaimingBusy(true);
    try {
      const input: TeamCollabHandoffClaimInput = {
        workspaceId,
        memberId: actingMemberId,
        expectedHandoffId: effectivePendingTeam ? effectivePendingTeam.handoffId : null,
      };
      const res = onClaimHandoff ? await onClaimHandoff(input) : await claimRpc(input);
      if (res.conflict) {
        toast.show(formatHandoffConflictMessage(res.conflict, t), { variant: "warning" });
        await loadDetail();
        return;
      }
      syncOptimisticState(res.owner, res.pendingTeam, res.isWorktree);
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              owner: res.owner,
              pendingTeam: res.pendingTeam,
              brief: res.brief ?? prev.brief,
              events: res.event ? [res.event, ...prev.events] : prev.events,
            }
          : prev,
      );
      toast.show(t("handoffPanel.toastClaimed", { id: res.owner?.id ?? actingMemberId }), {
        variant: "success",
      });
      if (!res.mirrorSynced) {
        toast.show(t("handoffPanel.mirrorUnsyncedHint"), { variant: "info" });
      }
    } catch (error) {
      if (isHandoffRpcUnsupportedError(error)) {
        setReadOnlyLegacy(true);
        toast.show(t("handoffPanel.readOnlyWriteBlocked"), { variant: "warning" });
      } else {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("handoffPanel.toastHandoffFailed", { error: msg }));
      }
    } finally {
      setClaimingBusy(false);
    }
  }, [
    actingMemberId,
    claimRpc,
    claimingBusy,
    effectivePendingTeam,
    loadDetail,
    onClaimHandoff,
    readOnlyLegacy,
    syncOptimisticState,
    t,
    toast,
    workspaceId,
  ]);

  const handleOpenAnnotationForm = useCallback(
    (anchorType: HandoffAnnotationAnchorType, anchorKey: string) => {
      if (readOnlyLegacy) {
        toast.show(t("handoffPanel.readOnlyWriteBlocked"), { variant: "warning" });
        return;
      }
      setActiveDraft({
        anchorType,
        anchorKey,
        kind: "action_required",
        body: "",
      });
    },
    [readOnlyLegacy, t, toast],
  );

  const handleSubmitAnnotation = useCallback(async () => {
    if (!activeDraft || savingAnnotation || annotationImeRef.current) {
      return;
    }
    const trimmedBody = activeDraft.body.trim();
    if (!trimmedBody) {
      return;
    }
    const authorId = actingMemberId ?? effectiveOwner?.id ?? "reviewer";
    const authorName = actingMemberProfile?.name ?? effectiveOwner?.name ?? authorId;
    const authorTeamId = actingMemberProfile?.teams?.[0] ?? null;

    setSavingAnnotation(true);
    try {
      const input: TeamCollabHandoffAnnotateInput = {
        workspaceId,
        handoffId: effectivePendingTeam?.handoffId ?? latestEvent?.handoffId ?? null,
        anchorType: activeDraft.anchorType,
        anchorKey: activeDraft.anchorKey,
        kind: activeDraft.kind,
        body: trimmedBody,
        authorId,
        authorName,
        authorTeamId,
      };
      const res = onAddAnnotation ? await onAddAnnotation(input) : await annotateRpc(input);
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              annotations: [...prev.annotations, res.annotation],
              openAnnotationCount: res.openAnnotationCount,
              openActionRequiredCount: res.openActionRequiredCount,
            }
          : prev,
      );
      setActiveDraft(null);
      if (hostId) {
        void refreshHostSnapshot(hostId, [workspaceId]).catch(() => {});
      }
      toast.show(t("handoffPanel.toastAnnotationAdded"), { variant: "success" });
    } catch (error) {
      if (isHandoffRpcUnsupportedError(error)) {
        setReadOnlyLegacy(true);
        toast.show(t("handoffPanel.readOnlyWriteBlocked"), { variant: "warning" });
      } else {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("handoffPanel.toastAnnotationFailed", { error: msg }));
      }
    } finally {
      setSavingAnnotation(false);
    }
  }, [
    actingMemberId,
    actingMemberProfile?.name,
    actingMemberProfile?.teams,
    activeDraft,
    annotateRpc,
    effectiveOwner?.id,
    effectiveOwner?.name,
    effectivePendingTeam?.handoffId,
    hostId,
    latestEvent?.handoffId,
    onAddAnnotation,
    savingAnnotation,
    t,
    toast,
    workspaceId,
  ]);

  const handleToggleAnnotationStatus = useCallback(
    async (ann: HandoffAnnotation) => {
      if (busyAnnotationId !== null || readOnlyLegacy) {
        return;
      }
      const nextStatus = ann.status === "open" ? "resolved" : "open";
      const actorId = actingMemberId ?? effectiveOwner?.id ?? "reviewer";
      const actorName = actingMemberProfile?.name ?? effectiveOwner?.name ?? actorId;
      setBusyAnnotationId(ann.annotationId);
      try {
        const input: TeamCollabHandoffResolveAnnotationInput = {
          workspaceId,
          annotationId: ann.annotationId,
          status: nextStatus,
          actorId,
          actorName,
        };
        const res = onResolveAnnotation
          ? await onResolveAnnotation(input)
          : await resolveAnnotationRpc(input);
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                annotations: prev.annotations.map((item) =>
                  item.annotationId === res.annotation.annotationId ? res.annotation : item,
                ),
                openAnnotationCount: res.openAnnotationCount,
                openActionRequiredCount: res.openActionRequiredCount,
              }
            : prev,
        );
        if (hostId) {
          void refreshHostSnapshot(hostId, [workspaceId]).catch(() => {});
        }
        toast.show(t("handoffPanel.toastAnnotationUpdated"), { variant: "success" });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("handoffPanel.toastAnnotationFailed", { error: msg }));
      } finally {
        setBusyAnnotationId(null);
      }
    },
    [
      actingMemberId,
      actingMemberProfile?.name,
      busyAnnotationId,
      effectiveOwner?.id,
      effectiveOwner?.name,
      hostId,
      onResolveAnnotation,
      readOnlyLegacy,
      resolveAnnotationRpc,
      t,
      toast,
      workspaceId,
    ],
  );

  const executeHandoffCreate = useCallback(
    async (input: TeamCollabHandoffCreateInput, targetLabel: string) => {
      setSubmittingHandoff(true);
      setHandoffFormError(null);
      try {
        const res = onCreateHandoff ? await onCreateHandoff(input) : await createRpc(input);
        if (res.blockedByRunningAgents.length > 0 && !res.ok) {
          setPendingRunningOverride({
            input,
            targetLabel,
            blockedAgents: res.blockedByRunningAgents,
          });
          return;
        }
        if (res.conflict) {
          toast.show(formatHandoffConflictMessage(res.conflict, t), {
            variant: "warning",
          });
          await loadDetail();
          return;
        }
        setPendingRunningOverride(null);
        setHandoffNote("");
        syncOptimisticState(res.owner, res.pendingTeam, res.isWorktree);
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                owner: res.owner,
                pendingTeam: res.pendingTeam,
                brief: res.brief ?? prev.brief,
                events: res.event ? [res.event, ...prev.events] : prev.events,
              }
            : prev,
        );
        toast.show(
          input.actionKind === "return_changes"
            ? t("handoffPanel.toastHandoffReturned", { target: targetLabel })
            : t("handoffPanel.toastHandoffCreated", { target: targetLabel }),
          { variant: "success" },
        );
        if (!res.mirrorSynced) {
          toast.show(t("handoffPanel.mirrorUnsyncedHint"), { variant: "info" });
        }
      } catch (error) {
        if (isHandoffRpcUnsupportedError(error)) {
          setReadOnlyLegacy(true);
          toast.show(t("handoffPanel.readOnlyWriteBlocked"), { variant: "warning" });
        } else {
          const msg = error instanceof Error ? error.message : String(error);
          setHandoffFormError(msg);
          toast.error(t("handoffPanel.toastHandoffFailed", { error: msg }));
        }
      } finally {
        setSubmittingHandoff(false);
      }
    },
    [createRpc, loadDetail, onCreateHandoff, syncOptimisticState, t, toast],
  );

  const handleReturnToPrevious = useCallback(() => {
    const suggested = detail?.suggestedReturnTarget;
    if (!suggested || submittingHandoff || readOnlyLegacy) {
      return;
    }
    const input: TeamCollabHandoffCreateInput = {
      workspaceId,
      targetKind: suggested.targetKind,
      targetMemberId: suggested.targetKind === "member" ? suggested.memberId : null,
      targetTeamId: suggested.targetKind === "team" ? suggested.teamId : null,
      actionKind: "return_changes",
      note: handoffNote.trim() || null,
      actorMemberId: actingMemberId,
      actorTeamId: actingMemberProfile?.teams?.[0] ?? null,
      expectedHandoffId: effectivePendingTeam?.handoffId ?? latestEvent?.handoffId ?? null,
      interruptRunning: false,
    };
    void executeHandoffCreate(input, formatSuggestedTargetLabel(suggested));
  }, [
    actingMemberId,
    actingMemberProfile?.teams,
    detail?.suggestedReturnTarget,
    effectivePendingTeam?.handoffId,
    executeHandoffCreate,
    handoffNote,
    latestEvent?.handoffId,
    readOnlyLegacy,
    submittingHandoff,
    workspaceId,
  ]);

  const handleForwardHandoff = useCallback(() => {
    if (submittingHandoff || readOnlyLegacy) {
      return;
    }
    const effectiveTeamSlug =
      normalizeTeamSlug(customTeamInput) ?? normalizeTeamSlug(selectedTeamSlug);
    const effectiveMember = selectedMemberId.trim();

    if (targetKind === "team" && !effectiveTeamSlug) {
      setHandoffFormError(t("handoffPanel.noTargetSelectedError"));
      return;
    }
    if (targetKind === "member" && !effectiveMember) {
      setHandoffFormError(t("handoffPanel.noTargetSelectedError"));
      return;
    }

    const actionKind = openActionRequiredCount > 0 ? "return_changes" : "handoff";
    const targetLabel =
      targetKind === "team" ? formatTeamWorkspaceLabel(effectiveTeamSlug!) : `@${effectiveMember}`;

    const input: TeamCollabHandoffCreateInput = {
      workspaceId,
      targetKind,
      targetMemberId: targetKind === "member" ? effectiveMember : null,
      targetTeamId: targetKind === "team" ? effectiveTeamSlug : null,
      actionKind,
      note: handoffNote.trim() || null,
      actorMemberId: actingMemberId,
      actorTeamId: actingMemberProfile?.teams?.[0] ?? null,
      expectedHandoffId: effectivePendingTeam?.handoffId ?? latestEvent?.handoffId ?? null,
      interruptRunning: false,
    };
    void executeHandoffCreate(input, targetLabel);
  }, [
    actingMemberId,
    actingMemberProfile?.teams,
    customTeamInput,
    effectivePendingTeam?.handoffId,
    executeHandoffCreate,
    handoffNote,
    latestEvent?.handoffId,
    openActionRequiredCount,
    readOnlyLegacy,
    selectedMemberId,
    selectedTeamSlug,
    submittingHandoff,
    t,
    targetKind,
    workspaceId,
  ]);

  const handleConfirmInterruptHandoff = useCallback(() => {
    if (!pendingRunningOverride || submittingHandoff) {
      return;
    }
    const retryInput: TeamCollabHandoffCreateInput = {
      ...pendingRunningOverride.input,
      interruptRunning: true,
    };
    void executeHandoffCreate(retryInput, pendingRunningOverride.targetLabel);
  }, [executeHandoffCreate, pendingRunningOverride, submittingHandoff]);

  const handleDispatchToAgent = useCallback(
    async (mode: "current" | "new") => {
      if (!detail || dispatchingMode !== null) {
        return;
      }
      const prompt = buildAgentReworkPrompt(detail);
      setDispatchingMode(mode);
      try {
        if (mode === "current") {
          if (onDispatchCurrentSession) {
            await onDispatchCurrentSession(prompt);
          } else {
            const resolvedHostId =
              hostId?.trim() || getTeamCollabHosts().find((h) => Boolean(h.hostId))?.hostId || null;
            if (!resolvedHostId) {
              toast.error(
                t("handoffPanel.toastDispatchFailed", { error: "No connected host resolved" }),
              );
              return;
            }
            const paseo = getPaseoClient(resolvedHostId);
            const listed = await paseo.agents.list();
            const candidates = (listed.entries ?? [])
              .map((entry) => ("agent" in entry ? entry.agent : entry))
              .filter(
                (ag) =>
                  ag &&
                  ag.workspaceId === workspaceId &&
                  !ag.background &&
                  !ag.archivedAt &&
                  !ag.labels?.["paseo.parent-agent-id"] &&
                  ag.status !== "closed",
              )
              .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));

            const mainAgent = candidates[0];
            if (!mainAgent) {
              toast.show(t("handoffPanel.toastDispatchNoAgent"), { variant: "warning" });
              return;
            }
            const sendOpts =
              mainAgent.status === "running" ? { activeTurnBehavior: "queue" as const } : undefined;
            await paseo.agents.ref(mainAgent.id).send(prompt, sendOpts);
          }
          toast.show(t("handoffPanel.toastDispatchedCurrent", { count: openAnnotationCount }), {
            variant: "success",
          });
          return;
        }

        if (onDispatchNewSession) {
          await onDispatchNewSession(prompt);
        } else {
          const resolvedHostId =
            hostId?.trim() || getTeamCollabHosts().find((h) => Boolean(h.hostId))?.hostId || null;
          if (!resolvedHostId) {
            toast.error(
              t("handoffPanel.toastDispatchFailed", { error: "No connected host resolved" }),
            );
            return;
          }
          const paseo = getPaseoClient(resolvedHostId);
          let provider = "claude";
          let model: string | undefined;
          try {
            const listed = await paseo.agents.list();
            const existing = (listed.entries ?? [])
              .map((entry) => ("agent" in entry ? entry.agent : entry))
              .find((ag) => ag && ag.workspaceId === workspaceId && ag.provider);
            if (existing?.provider) {
              provider = existing.provider;
              if (existing.model) {
                model = existing.model;
              }
            }
          } catch {
            // Fall back to default provider
          }
          const providerSpec = model && !provider.includes("/") ? `${provider}/${model}` : provider;
          await paseo.workspaces.ref(workspaceId).agents.create({
            config: { provider: providerSpec },
            title: t("handoffPanel.title"),
            prompt,
          });
        }
        toast.show(t("handoffPanel.toastDispatchedNew"), { variant: "success" });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("handoffPanel.toastDispatchFailed", { error: msg }));
      } finally {
        setDispatchingMode(null);
      }
    },
    [
      detail,
      dispatchingMode,
      hostId,
      onDispatchCurrentSession,
      onDispatchNewSession,
      openAnnotationCount,
      t,
      toast,
      workspaceId,
    ],
  );

  const kindOptions: readonly SegmentedOption<HandoffAnnotationKind>[] = useMemo(
    () => [
      { value: "action_required", label: t("handoffPanel.annotationKindActionRequired") },
      { value: "question", label: t("handoffPanel.annotationKindQuestion") },
      { value: "note", label: t("handoffPanel.annotationKindNote") },
    ],
    [t],
  );

  const targetKindOptions: readonly SegmentedOption<HandoffTargetKind>[] = useMemo(
    () => [
      { value: "team", label: t("handoffPanel.targetKindTeam") },
      { value: "member", label: t("handoffPanel.targetKindMember") },
    ],
    [t],
  );

  const renderAnnotationList = (
    list: readonly HandoffAnnotation[],
    anchorType: HandoffAnnotationAnchorType,
    anchorKey: string,
  ) => {
    const isDraftHere =
      activeDraft !== null &&
      activeDraft.anchorType === anchorType &&
      activeDraft.anchorKey === anchorKey;

    return (
      <View style={styles.annotationStack}>
        {list.map((ann) => {
          const isOpen = ann.status === "open";
          let kindTone: StatusTone = "neutral";
          let kindLabel = t("handoffPanel.annotationKindNote");
          if (ann.kind === "action_required") {
            kindTone = isOpen ? "danger" : "neutral";
            kindLabel = t("handoffPanel.annotationKindActionRequired");
          } else if (ann.kind === "question") {
            kindTone = isOpen ? "warning" : "neutral";
            kindLabel = t("handoffPanel.annotationKindQuestion");
          }
          const teamColor = ann.authorTeamId ? resolveTeamColor(ann.authorTeamId, isDark) : null;
          return (
            <View
              key={ann.annotationId}
              style={[
                styles.annotationCard,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor:
                    isOpen && ann.kind === "action_required"
                      ? theme.colors.statusDanger
                      : theme.colors.border,
                  opacity: isOpen ? 1 : 0.72,
                },
              ]}
            >
              <View style={styles.annotationHeaderRow}>
                <View style={styles.annotationMetaLeft}>
                  <StatusTag
                    label={kindLabel}
                    tone={kindTone}
                    platform={layout.platform}
                    theme={theme}
                  />
                  <StatusTag
                    label={
                      isOpen
                        ? t("handoffPanel.annotationStatusOpen")
                        : t("handoffPanel.annotationStatusResolved")
                    }
                    tone={isOpen ? "warning" : "success"}
                    platform={layout.platform}
                    theme={theme}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.annotationAuthor,
                      { color: theme.colors.foregroundMuted, fontFamily: mono },
                    ]}
                  >
                    @{ann.authorId}
                  </Text>
                  {ann.authorTeamId && teamColor ? (
                    <Text
                      numberOfLines={1}
                      style={[styles.annotationTeamTag, { color: teamColor, fontFamily: mono }]}
                    >
                      {formatTeamWorkspaceLabel(ann.authorTeamId)}
                    </Text>
                  ) : null}
                </View>

                {!readOnlyLegacy ? (
                  <ActionButton
                    label={
                      isOpen ? t("handoffPanel.resolveAction") : t("handoffPanel.reopenAction")
                    }
                    icon={isOpen ? "Check" : "RotateCcw"}
                    variant="ghost"
                    compactSize
                    disabled={busyAnnotationId === ann.annotationId}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleToggleAnnotationStatus(ann)}
                  />
                ) : null}
              </View>

              <Text style={[styles.annotationBody, { color: theme.colors.foreground }]}>
                {ann.body}
              </Text>

              <Text
                style={[
                  styles.annotationTime,
                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                ]}
              >
                {formatShortTimestamp(ann.createdAt)}
              </Text>
            </View>
          );
        })}

        {isDraftHere ? (
          <View
            style={[
              styles.inlineDraftCard,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.accent,
              },
            ]}
          >
            <SegmentedTabs<HandoffAnnotationKind>
              options={kindOptions}
              value={activeDraft.kind}
              onChange={(nextKind) =>
                setActiveDraft((prev) => (prev ? { ...prev, kind: nextKind } : prev))
              }
              theme={theme}
              compactLayout={layout.compact}
              disabled={savingAnnotation}
            />
            <TextInput
              value={activeDraft.body}
              onChangeText={(text) =>
                setActiveDraft((prev) => (prev ? { ...prev, body: text } : prev))
              }
              placeholder={t("handoffPanel.annotationPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              editable={!savingAnnotation}
              onKeyPress={(e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
                const evt = e.nativeEvent as TextInputKeyPressEventData & {
                  isComposing?: boolean;
                };
                if (evt.isComposing || annotationImeRef.current) return;
                if (evt.key === "Escape") {
                  setActiveDraft(null);
                }
              }}
              {...(Platform.OS === "web"
                ? ({
                    onCompositionStart: () => {
                      annotationImeRef.current = true;
                    },
                    onCompositionEnd: () => {
                      annotationImeRef.current = false;
                    },
                  } as object)
                : {})}
              style={[
                styles.multilineInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <View style={styles.inlineDraftActions}>
              <ActionButton
                label={t("handoffPanel.cancelAction")}
                variant="ghost"
                compactSize
                disabled={savingAnnotation}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => setActiveDraft(null)}
              />
              <ActionButton
                label={
                  savingAnnotation
                    ? t("handoffPanel.submittingAction")
                    : t("handoffPanel.submitAnnotationAction")
                }
                icon="Check"
                variant="primary"
                compactSize
                disabled={savingAnnotation || !activeDraft.body.trim()}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => void handleSubmitAnnotation()}
              />
            </View>
          </View>
        ) : null}
      </View>
    );
  };

  let statusTagLabel: string | null = null;
  let statusTagTone: StatusTone = "neutral";
  if (effectiveStatus === "changes_requested") {
    statusTagLabel = t("handoffPanel.statusChangesRequested");
    statusTagTone = "danger";
  } else if (effectiveStatus === "handed_off") {
    statusTagLabel = t("handoffPanel.statusHandedOff");
    statusTagTone = "warning";
  } else if (effectiveStatus === "claimed") {
    statusTagLabel = t("handoffPanel.statusClaimed");
    statusTagTone = "success";
  }

  const pendingTeamColor = effectivePendingTeam
    ? resolveTeamColor(effectivePendingTeam.teamId, isDark)
    : null;
  const canShowClaimBtn =
    !readOnlyLegacy && (effectivePendingTeam !== null || effectiveOwner === null);
  const canShowDispatchBtns = effectiveOwner !== null && effectivePendingTeam === null;

  const latestNoteText = latestEvent?.note ?? effectiveBrief?.note ?? null;
  const latestChecklist = latestEvent?.checklist ?? [];
  const suggestedReturn = detail?.suggestedReturnTarget ?? null;

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      <ScrollView
        style={styles.scrollFlex}
        contentContainerStyle={[styles.scrollContent, { padding: layout.compact ? 12 : 16 }]}
      >
        {/* Header Bar */}
        <View style={styles.headerRow}>
          <View style={styles.headerTitleCol}>
            <Text style={[styles.pageTitle, { color: theme.colors.foreground }]}>
              {t("handoffPanel.title")}
            </Text>
            {rawFilePath ? (
              <Text
                numberOfLines={1}
                style={[
                  styles.fileSubtitle,
                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                ]}
              >
                {t("handoffPanel.filePanelSubtitle", { path: rawFilePath })}
              </Text>
            ) : null}
          </View>
          <ActionButton
            accessibilityLabel={t("handoffPanel.refreshAction")}
            icon="RefreshCw"
            variant="outline"
            compactSize
            disabled={loading}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => void loadDetail()}
          />
        </View>

        {/* Legacy Read-Only Banner */}
        {readOnlyLegacy ? (
          <View
            style={[
              styles.noticeCard,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.statusWarning,
              },
            ]}
          >
            <Icon name="Info" size={14} color={theme.colors.statusWarning} />
            <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
              {t("handoffPanel.readOnlyLegacyNotice")}
            </Text>
          </View>
        ) : null}

        {/* Loading / Error State */}
        {loading && !detail ? (
          <View
            style={[
              styles.sectionCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              {t("handoffPanel.loading")}
            </Text>
          </View>
        ) : null}

        {loadError && !detail ? (
          <View
            style={[
              styles.sectionCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusDanger },
            ]}
          >
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
              {t("handoffPanel.loadFailed", { error: loadError })}
            </Text>
            <View style={styles.rowActions}>
              <ActionButton
                label={t("handoffPanel.retryAction")}
                icon="RefreshCw"
                variant="secondary"
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => void loadDetail()}
              />
            </View>
          </View>
        ) : null}

        {/* Top Status Strip */}
        {detail || effectiveBrief ? (
          <View
            style={[
              styles.sectionCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.statusTagRow}>
              {effectivePendingTeam && pendingTeamColor ? (
                <View
                  style={[
                    styles.teamBadgePill,
                    {
                      backgroundColor: theme.colors.surface2,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="Users" size={12} color={pendingTeamColor} />
                  <Text
                    numberOfLines={1}
                    style={[styles.teamBadgeText, { color: pendingTeamColor, fontFamily: mono }]}
                  >
                    {t("handoffPanel.pendingPoolBadge", { team: effectivePendingTeam.teamId })}
                  </Text>
                </View>
              ) : null}
              {!(effectivePendingTeam && pendingTeamColor) && effectiveOwner ? (
                <StatusTag
                  icon={effectiveOwner.kind === "bot" ? "Bot" : "UserCheck"}
                  label={t("handoffPanel.claimedByBadge", {
                    name: effectiveOwner.name,
                    id: effectiveOwner.id,
                  })}
                  tone="success"
                  platform={layout.platform}
                  theme={theme}
                />
              ) : null}
              {!(effectivePendingTeam && pendingTeamColor) && !effectiveOwner ? (
                <StatusTag
                  icon="AlertTriangle"
                  label={t("handoffPanel.unclaimedLabel")}
                  tone="warning"
                  platform={layout.platform}
                  theme={theme}
                />
              ) : null}

              {statusTagLabel ? (
                <StatusTag
                  label={statusTagLabel}
                  tone={statusTagTone}
                  platform={layout.platform}
                  theme={theme}
                />
              ) : null}

              {openActionRequiredCount > 0 ? (
                <StatusTag
                  icon="CircleAlert"
                  label={t("handoff.actionRequiredTag", { count: openActionRequiredCount })}
                  tone="danger"
                  platform={layout.platform}
                  theme={theme}
                />
              ) : null}

              {openAnnotationCount > 0 ? (
                <StatusTag
                  icon="MessageSquare"
                  label={t("handoff.openAnnotationsTag", { count: openAnnotationCount })}
                  tone={openActionRequiredCount > 0 ? "warning" : "neutral"}
                  platform={layout.platform}
                  theme={theme}
                />
              ) : null}
            </View>

            {/* Primary Top Actions: Claim OR Dual-Mode Agent Dispatch */}
            <View style={styles.rowActions}>
              {canShowClaimBtn ? (
                <ActionButton
                  label={
                    claimingBusy ? t("handoffPanel.claimingAction") : t("handoffPanel.claimAction")
                  }
                  icon="UserCheck"
                  variant="primary"
                  compactSize
                  disabled={claimingBusy}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => void handleClaim()}
                />
              ) : null}

              {canShowDispatchBtns ? (
                <>
                  <ActionButton
                    label={
                      dispatchingMode === "current"
                        ? t("handoffPanel.dispatchingAction")
                        : t("handoffPanel.dispatchCurrentAction")
                    }
                    icon="Send"
                    variant="primary"
                    compactSize
                    disabled={dispatchingMode !== null}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleDispatchToAgent("current")}
                  />
                  <ActionButton
                    label={
                      dispatchingMode === "new"
                        ? t("handoffPanel.dispatchingAction")
                        : t("handoffPanel.dispatchNewAction")
                    }
                    icon="Plus"
                    variant="outline"
                    compactSize
                    disabled={dispatchingMode !== null}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => void handleDispatchToAgent("new")}
                  />
                </>
              ) : null}
            </View>

            {/* Collapsible Multi-Hop Timeline */}
            {detail ? (
              <View style={[styles.timelineBox, { borderTopColor: theme.colors.border }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: timelineExpanded }}
                  onPress={() => setTimelineExpanded((prev) => !prev)}
                  style={({ pressed }) => [styles.timelineToggleBtn, pressed && styles.pressedDim]}
                >
                  <Icon
                    name={timelineExpanded ? "ChevronDown" : "ChevronRight"}
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text
                    style={[styles.timelineToggleText, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("handoffPanel.timelineToggle", { count: detail.events.length })}
                  </Text>
                </Pressable>

                {timelineExpanded ? (
                  <View style={styles.timelineList}>
                    {detail.events.length === 0 ? (
                      <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                        {t("handoffPanel.timelineEmpty")}
                      </Text>
                    ) : (
                      detail.events.map((ev) => {
                        const fromLabel = formatEventParticipant(
                          ev.fromOwnerId,
                          ev.fromOwnerName,
                          ev.fromTeamId,
                          t("handoffPanel.unclaimedLabel"),
                        );
                        const toLabel = formatEventParticipant(
                          ev.toMemberId,
                          ev.toMemberName,
                          ev.toTeamId,
                          t("handoffPanel.unclaimedLabel"),
                        );
                        let actionLabel = t("handoffPanel.timelineActionHandoff");
                        let actionTone: StatusTone = "neutral";
                        if (ev.actionKind === "return_changes") {
                          actionLabel = t("handoffPanel.timelineActionReturn");
                          actionTone = "danger";
                        } else if (ev.actionKind === "claim") {
                          actionLabel = t("handoffPanel.timelineActionClaim");
                          actionTone = "success";
                        }
                        return (
                          <View
                            key={ev.handoffId}
                            style={[styles.timelineItem, { borderLeftColor: theme.colors.border }]}
                          >
                            <View style={styles.timelineItemTop}>
                              <StatusTag
                                label={actionLabel}
                                tone={actionTone}
                                platform={layout.platform}
                                theme={theme}
                              />
                              <Text
                                style={[
                                  styles.timelineHopText,
                                  { color: theme.colors.foreground, fontFamily: mono },
                                ]}
                              >
                                {t("handoffPanel.timelineHopSummary", {
                                  seq: ev.seq,
                                  from: fromLabel,
                                  to: toLabel,
                                })}
                              </Text>
                              <Text
                                style={[
                                  styles.timelineTimeText,
                                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                                ]}
                              >
                                {formatShortTimestamp(ev.createdAt)}
                              </Text>
                            </View>
                            {ev.note ? (
                              <Text
                                style={[
                                  styles.timelineNote,
                                  { color: theme.colors.foregroundMuted },
                                ]}
                              >
                                {ev.note}
                              </Text>
                            ) : null}
                          </View>
                        );
                      })
                    )}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Structured Section 1: Handoff Note & Checklist */}
        {detail || effectiveBrief ? (
          <View
            style={[
              styles.sectionCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("handoffPanel.sectionNoteTitle")}
              </Text>
              {!readOnlyLegacy ? (
                <ActionButton
                  label={t("handoffPanel.addAnnotationAction")}
                  variant="ghost"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => handleOpenAnnotationForm("section", "note")}
                />
              ) : null}
            </View>

            {latestNoteText ? (
              <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
                {latestNoteText}
              </Text>
            ) : (
              <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                {t("handoffPanel.emptyNote")}
              </Text>
            )}

            {latestChecklist.length > 0 ? (
              <View style={styles.checklistWrap}>
                <Text style={[styles.subHeading, { color: theme.colors.foregroundMuted }]}>
                  {t("handoffPanel.checklistHeading")}
                </Text>
                {latestChecklist.map((item) => (
                  <View key={item.id} style={styles.checklistRow}>
                    <Icon
                      name={item.done ? "CheckSquare" : "Square"}
                      size={14}
                      color={item.done ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
                    />
                    <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
                      {item.text}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {renderAnnotationList(noteAnnotations, "section", "note")}
          </View>
        ) : null}

        {/* Structured Section 2: Automated Outcome & Blocker Summary */}
        {detail || effectiveBrief ? (
          <View
            style={[
              styles.sectionCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("handoffPanel.sectionSummaryTitle")}
              </Text>
              {!readOnlyLegacy ? (
                <ActionButton
                  label={t("handoffPanel.addAnnotationAction")}
                  variant="ghost"
                  compactSize
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => handleOpenAnnotationForm("section", "summary")}
                />
              ) : null}
            </View>

            {effectiveBrief?.branch ? (
              <View style={styles.statusTagRow}>
                <StatusTag
                  icon="GitBranch"
                  label={effectiveBrief.branch}
                  mono
                  platform={layout.platform}
                  theme={theme}
                />
                {effectiveBrief.isDirty === true ? (
                  <StatusTag
                    label={
                      effectiveBrief.dirtyFileCount
                        ? t("handoff.dirtyFilesCount", { count: effectiveBrief.dirtyFileCount })
                        : t("handoff.dirtyTag")
                    }
                    tone="warning"
                    platform={layout.platform}
                    theme={theme}
                  />
                ) : null}
                {effectiveBrief.isDirty === false ? (
                  <StatusTag
                    label={t("handoff.cleanTag")}
                    tone="success"
                    platform={layout.platform}
                    theme={theme}
                  />
                ) : null}
              </View>
            ) : null}

            {effectiveBrief?.blockingSummary ? (
              <View
                style={[
                  styles.blockerCard,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.statusWarning,
                  },
                ]}
              >
                <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                <Text style={[styles.bodyText, { color: theme.colors.foreground, flex: 1 }]}>
                  {effectiveBrief.blockingSummary}
                </Text>
              </View>
            ) : null}

            {effectiveBrief?.resultSummary ? (
              <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
                {effectiveBrief.resultSummary}
              </Text>
            ) : (
              <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                {t("handoffPanel.emptySummary")}
              </Text>
            )}

            {renderAnnotationList(summaryAnnotations, "section", "summary")}
          </View>
        ) : null}

        {/* Structured Section 3: Changed Files with Per-File Anchored Annotations */}
        {detail || effectiveBrief ? (
          <View
            style={[
              styles.sectionCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("handoffPanel.sectionFilesTitle", { count: changedFiles.length })}
              </Text>
            </View>

            {changedFiles.length === 0 ? (
              <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                {t("handoffPanel.emptyFiles")}
              </Text>
            ) : (
              <View style={styles.fileListStack}>
                {changedFiles.map((filePath) => {
                  const fileAnns = fileAnnotationsByPath.get(filePath) ?? [];
                  return (
                    <View
                      key={filePath}
                      style={[
                        styles.fileBlock,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View style={styles.fileHeaderRow}>
                        <View style={styles.fileNameWrap}>
                          <Icon name="FileCode" size={13} color={theme.colors.foregroundMuted} />
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.filePathText,
                              { color: theme.colors.foreground, fontFamily: mono },
                            ]}
                          >
                            {filePath}
                          </Text>
                        </View>
                        {!readOnlyLegacy ? (
                          <ActionButton
                            label={t("handoffPanel.addAnnotationAction")}
                            variant="ghost"
                            compactSize
                            theme={theme}
                            compactLayout={layout.compact}
                            onPress={() => handleOpenAnnotationForm("file", filePath)}
                          />
                        ) : null}
                      </View>
                      {renderAnnotationList(fileAnns, "file", filePath)}
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        ) : null}

        {/* General Annotations (if any) */}
        {generalAnnotations.length > 0 ? (
          <View
            style={[
              styles.sectionCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("handoffPanel.sectionGeneralAnnotationsTitle")}
            </Text>
            {renderAnnotationList(generalAnnotations, "general", "general")}
          </View>
        ) : null}

        {/* Bottom Routing Action Bar: Return to Previous & Forward to Team / Member */}
        {!readOnlyLegacy && detail ? (
          <View
            style={[
              styles.sectionCard,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("handoffPanel.actionBarTitle")}
            </Text>

            <TextInput
              value={handoffNote}
              onChangeText={(text) => {
                setHandoffNote(text);
                if (handoffFormError) setHandoffFormError(null);
              }}
              placeholder={t("handoffPanel.noteInputPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              editable={!submittingHandoff}
              onKeyPress={(e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
                const evt = e.nativeEvent as TextInputKeyPressEventData & {
                  isComposing?: boolean;
                };
                if (evt.isComposing || handoffNoteImeRef.current) return;
              }}
              {...(Platform.OS === "web"
                ? ({
                    onCompositionStart: () => {
                      handoffNoteImeRef.current = true;
                    },
                    onCompositionEnd: () => {
                      handoffNoteImeRef.current = false;
                    },
                  } as object)
                : {})}
              style={[
                styles.multilineInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            />

            {/* Running Agents Inline Guard Confirmation */}
            {pendingRunningOverride ? (
              <View
                style={[
                  styles.runningGuardCard,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.statusWarning,
                  },
                ]}
              >
                <View style={styles.runningGuardHeader}>
                  <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                  <Text style={[styles.runningGuardTitle, { color: theme.colors.foreground }]}>
                    {t("handoffPanel.runningGuardTitle")}
                  </Text>
                </View>
                <Text style={[styles.runningGuardDesc, { color: theme.colors.foregroundMuted }]}>
                  {t("handoffPanel.runningGuardDesc", {
                    agents: pendingRunningOverride.blockedAgents
                      .map((a) => a.title || a.agentId)
                      .join(", "),
                  })}
                </Text>
                <View style={styles.rowActions}>
                  <ActionButton
                    label={t("handoffPanel.waitRunningAction")}
                    variant="outline"
                    compactSize
                    disabled={submittingHandoff}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => setPendingRunningOverride(null)}
                  />
                  <ActionButton
                    label={t("handoffPanel.interruptAndHandoffAction")}
                    icon="AlertTriangle"
                    variant="danger"
                    compactSize
                    disabled={submittingHandoff}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={handleConfirmInterruptHandoff}
                  />
                </View>
              </View>
            ) : null}

            {/* Target Kind Picker */}
            <View style={styles.targetSection}>
              <SegmentedTabs<HandoffTargetKind>
                options={targetKindOptions}
                value={targetKind}
                onChange={(next) => {
                  setTargetKind(next);
                  setHandoffFormError(null);
                }}
                theme={theme}
                compactLayout={layout.compact}
                disabled={submittingHandoff}
              />

              {targetKind === "team" ? (
                <View style={styles.targetPickerStack}>
                  <Text style={[styles.subHeading, { color: theme.colors.foregroundMuted }]}>
                    {t("handoffPanel.selectTeamLabel")}
                  </Text>
                  <View style={styles.chipsWrap}>
                    {availableTeams.map((slug) => {
                      const selected = !customTeamInput.trim() && selectedTeamSlug === slug;
                      const teamColor = resolveTeamColor(slug, isDark);
                      return (
                        <Pressable
                          key={slug}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          disabled={submittingHandoff}
                          onPress={() => {
                            setSelectedTeamSlug(slug);
                            setCustomTeamInput("");
                            setHandoffFormError(null);
                          }}
                          style={({ pressed }) => [
                            styles.selectorChip,
                            {
                              minHeight: layout.compact ? 36 : 28,
                              backgroundColor: selected
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              borderColor: selected ? theme.colors.accent : theme.colors.border,
                            },
                            pressed && styles.pressedDim,
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.selectorChipText,
                              {
                                color: selected ? teamColor : theme.colors.foregroundMuted,
                                fontFamily: mono,
                                fontWeight: selected ? "500" : "400",
                              },
                            ]}
                          >
                            {formatTeamWorkspaceLabel(slug)}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  <TextInput
                    value={customTeamInput}
                    onChangeText={(text) => {
                      setCustomTeamInput(text);
                      if (handoffFormError) setHandoffFormError(null);
                    }}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder={t("handoffPanel.customTeamPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    editable={!submittingHandoff}
                    style={[
                      styles.singleLineInput,
                      {
                        color: theme.colors.foreground,
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        fontFamily: mono,
                      },
                    ]}
                  />
                </View>
              ) : (
                <View style={styles.targetPickerStack}>
                  <Text style={[styles.subHeading, { color: theme.colors.foregroundMuted }]}>
                    {t("handoffPanel.selectMemberLabel")}
                  </Text>
                  <View style={styles.chipsWrap}>
                    {enabledMembers.map((member) => {
                      const selected = selectedMemberId === member.id;
                      return (
                        <Pressable
                          key={member.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          disabled={submittingHandoff}
                          onPress={() => {
                            setSelectedMemberId(member.id);
                            setHandoffFormError(null);
                          }}
                          style={({ pressed }) => [
                            styles.selectorChip,
                            {
                              minHeight: layout.compact ? 36 : 28,
                              backgroundColor: selected
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              borderColor: selected ? theme.colors.accent : theme.colors.border,
                            },
                            pressed && styles.pressedDim,
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.selectorChipText,
                              {
                                color: selected
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                                fontWeight: selected ? "500" : "400",
                              },
                            ]}
                          >
                            {member.name} · @{member.id}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              )}
            </View>

            {handoffFormError ? (
              <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                {handoffFormError}
              </Text>
            ) : null}

            {/* Dual Routing Actions: Return to Previous vs Forward */}
            <View style={styles.rowActions}>
              {suggestedReturn ? (
                <ActionButton
                  label={
                    submittingHandoff
                      ? t("handoffPanel.submittingHandoffAction")
                      : t("handoffPanel.returnToTargetAction", {
                          target: formatSuggestedTargetLabel(suggestedReturn),
                        })
                  }
                  icon="CornerUpLeft"
                  variant={openActionRequiredCount > 0 ? "danger" : "outline"}
                  compactSize
                  disabled={submittingHandoff}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={handleReturnToPrevious}
                />
              ) : null}
              <ActionButton
                label={
                  submittingHandoff
                    ? t("handoffPanel.submittingHandoffAction")
                    : t("handoffPanel.forwardAction")
                }
                icon="ArrowRightLeft"
                variant="primary"
                compactSize
                disabled={submittingHandoff}
                theme={theme}
                compactLayout={layout.compact}
                onPress={handleForwardHandoff}
              />
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
});

export function HandoffWorkspacePanelHost({
  workspaceId,
  host,
  theme,
  layout,
  tab,
}: PluginWorkspacePanelProps) {
  return (
    <HandoffPanel
      key={workspaceId}
      workspaceId={workspaceId}
      hostId={host?.id ?? null}
      theme={theme}
      layout={layout}
      tab={tab}
    />
  );
}

export function HandoffFilePanelHost({
  workspaceId,
  file,
  host,
  theme,
  layout,
  tab,
}: PluginFilePanelProps) {
  return (
    <HandoffPanel
      key={`${workspaceId}:${file.path}`}
      workspaceId={workspaceId}
      hostId={host?.id ?? null}
      theme={theme}
      layout={layout}
      tab={tab}
      rawFilePath={file.path}
    />
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scrollFlex: {
    flex: 1,
  },
  scrollContent: {
    gap: 12,
    paddingBottom: 24,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  headerTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  pageTitle: {
    fontSize: 15,
    fontWeight: "500",
  },
  fileSubtitle: {
    fontSize: 11,
  },
  noticeCard: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
  },
  noticeText: {
    fontSize: 12,
    lineHeight: 18,
    flex: 1,
  },
  sectionCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  subHeading: {
    fontSize: 11,
    fontWeight: "500",
  },
  statusTagRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  teamBadgePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  teamBadgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  rowActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  timelineBox: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 8,
  },
  timelineToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
  },
  timelineToggleText: {
    fontSize: 12,
    fontWeight: "500",
  },
  timelineList: {
    gap: 8,
    paddingLeft: 4,
  },
  timelineItem: {
    borderLeftWidth: 2,
    paddingLeft: 12,
    gap: 4,
  },
  timelineItemTop: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  timelineHopText: {
    fontSize: 12,
    flexShrink: 1,
  },
  timelineTimeText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  timelineNote: {
    fontSize: 12,
    lineHeight: 18,
  },
  bodyText: {
    fontSize: 13,
    lineHeight: 20,
  },
  emptyText: {
    fontSize: 12,
    lineHeight: 18,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 18,
  },
  checklistWrap: {
    gap: 4,
  },
  checklistRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  blockerCard: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
  },
  fileListStack: {
    gap: 8,
  },
  fileBlock: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  fileHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  fileNameWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  filePathText: {
    fontSize: 12,
    flexShrink: 1,
  },
  annotationStack: {
    gap: 8,
  },
  annotationCard: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  annotationHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  annotationMetaLeft: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  annotationAuthor: {
    fontSize: 11,
  },
  annotationTeamTag: {
    fontSize: 11,
    fontWeight: "500",
  },
  annotationBody: {
    fontSize: 12,
    lineHeight: 18,
  },
  annotationTime: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  inlineDraftCard: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  inlineDraftActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 8,
  },
  multilineInput: {
    minHeight: 68,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 12,
    textAlignVertical: "top",
  },
  singleLineInput: {
    minHeight: 36,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 12,
  },
  targetSection: {
    gap: 12,
  },
  targetPickerStack: {
    gap: 8,
  },
  chipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  selectorChip: {
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  selectorChipText: {
    fontSize: 12,
  },
  runningGuardCard: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    gap: 8,
  },
  runningGuardHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  runningGuardTitle: {
    fontSize: 13,
    fontWeight: "500",
  },
  runningGuardDesc: {
    fontSize: 12,
    lineHeight: 18,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
