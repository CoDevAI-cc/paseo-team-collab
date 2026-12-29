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
  type PluginFilePanelProps,
  type PluginHostNavigationActions,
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
  teamCollabTextOptimizeRpc,
  type CrossHostBranchPlan,
  type CrossHostTargetMode,
  type HandoffAnnotation,
  type HandoffAnnotationAnchorType,
  type HandoffAnnotationKind,
  type HandoffBlockedRunningAgent,
  type HandoffConflictInfo,
  type HandoffSuggestedReturnTarget,
  type HandoffTargetKind,
  type TeamCollabHandoffAnnotateInput,
  type TeamCollabHandoffAnnotateOutput,
  type TeamCollabHandoffClaimInput,
  type TeamCollabHandoffClaimOutput,
  type TeamCollabHandoffCreateInput,
  type TeamCollabHandoffCreateOutput,
  type TeamCollabHandoffCrossHostPreflightInput,
  type TeamCollabHandoffCrossHostPreflightOutput,
  type TeamCollabHandoffCrossHostProbeOutput,
  type TeamCollabHandoffCrossHostUnlockInput,
  type TeamCollabHandoffCrossHostUnlockOutput,
  type TeamCollabHandoffDetailInput,
  type TeamCollabHandoffDetailOutput,
  type TeamCollabHandoffResolveAnnotationInput,
  type TeamCollabHandoffResolveAnnotationOutput,
  type TeamCollabTextOptimizeInput,
  type TeamMemberProfile,
  type WorkspaceHandoffBrief,
} from "../shared/contracts.js";
import {
  hashIdentityColor,
  isDarkSurface,
  resolveIdentityForeground,
} from "../shared/identity-palette.js";
import { withColorAlpha } from "./appearance.js";
import { AgentTextAssist } from "./agent-text-assist.js";
import {
  executeCrossHostHandoff,
  unlockCrossHostWorkspaceOnHost,
  type CrossHostOrchestrationProgress,
  type ExecuteCrossHostHandoffInput,
  type ExecuteCrossHostHandoffResult,
} from "./cross-host-handoff.js";
import {
  getTeamCollabHostEntry,
  getTeamCollabHosts,
  isHandoffRpcUnsupportedError,
  openHostHandoffPanel,
  openWorkspaceWithHistory,
  probeHostCrossHost,
  refreshHostSnapshot,
  useHostCrossHostCapabilities,
  useTeamCollabHosts,
} from "./host-registry.js";
import {
  formatCrossHostErrorMessage,
  formatHandoffConflictMessage,
  useTeamCollabTranslation,
} from "./messages.js";
import {
  resolveEffectiveWorkspaceColor,
  resolveEffectiveWorkspaceIcon,
  resolveEffectiveWorkspaceNote,
  setOptimisticCrossHostOwner,
} from "./remote-workspaces.js";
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
import {
  getLiveWorkspaceRecord,
  setLiveWorkspaceOwner,
  useRosterRefreshVersion,
} from "./workspace-store.js";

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

function clampUtf16Safe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) {
    return value;
  }
  const budget = Math.max(1, maxUnits - 1);
  let end = budget;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, end)}…`;
}

export function buildHandoffNoteDraft(params: {
  readonly resultSummary?: string | null;
  readonly changedFiles?: readonly string[];
  readonly openActionRequiredNotes?: readonly string[];
  readonly branch?: string | null;
  readonly labels?: {
    readonly actionRequiredHeading?: string;
    readonly changedFilesHeading?: string;
    readonly formatMoreFiles?: (count: number) => string;
  };
}): string {
  const sections: string[] = [];
  const summary = params.resultSummary?.trim();
  if (summary) {
    sections.push(summary);
  }
  const actions = (params.openActionRequiredNotes ?? [])
    .map((body) => body.trim())
    .filter((body) => body.length > 0)
    .slice(0, 3);
  if (actions.length > 0) {
    const heading = params.labels?.actionRequiredHeading?.trim() || "Action required:";
    sections.push(`${heading}\n${actions.map((a) => `- ${a}`).join("\n")}`);
  }
  const files = (params.changedFiles ?? []).map((f) => f.trim()).filter((f) => f.length > 0);
  if (files.length > 0) {
    const shown = files.slice(0, 8);
    const moreCount = files.length - 8;
    const more =
      moreCount > 0
        ? `\n- ${
            params.labels?.formatMoreFiles
              ? params.labels.formatMoreFiles(moreCount)
              : `... (+${moreCount} more)`
          }`
        : "";
    const filesHeading = params.labels?.changedFilesHeading?.trim() || "Changed files";
    const branchPrefix = params.branch?.trim() ? ` (${params.branch.trim()})` : "";
    sections.push(
      `${filesHeading}${branchPrefix}:\n${shown.map((f) => `- ${f}`).join("\n")}${more}`,
    );
  }
  const combined = sections.join("\n\n").trim();
  if (!combined) return "";
  return clampUtf16Safe(combined, 2000);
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

const LOCAL_HOST_OPTION_ID = "__local__" as const;

export interface CrossHostCompatibleHost {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly supportsBinaryPayloads?: boolean;
}

interface ActiveAnnotationDraft {
  anchorType: HandoffAnnotationAnchorType;
  anchorKey: string;
  kind: HandoffAnnotationKind;
  body: string;
}

type PendingRunningOverride =
  | {
      readonly mode: "local";
      readonly input: TeamCollabHandoffCreateInput;
      readonly targetLabel: string;
      readonly blockedAgents: HandoffBlockedRunningAgent[];
    }
  | {
      readonly mode: "cross_host";
      readonly input: ExecuteCrossHostHandoffInput;
      readonly targetLabel: string;
      readonly blockedAgents: HandoffBlockedRunningAgent[];
    };

export interface HandoffPanelProps {
  workspaceId: string;
  hostId?: string | null;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  tab?: PluginTab;
  navigation?: PluginHostNavigationActions & {
    readonly supportsFocusHost?: boolean;
  };
  rawFilePath?: string | null;
  initialDetail?: TeamCollabHandoffDetailOutput | null;
  initialReadOnlyBrief?: WorkspaceHandoffBrief | null;
  initialReadOnlyLegacy?: boolean;
  initialProbe?: TeamCollabHandoffCrossHostProbeOutput | null;
  compatibleHostsOverride?: readonly CrossHostCompatibleHost[];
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
  onProbeCrossHost?: (workspaceId: string) => Promise<TeamCollabHandoffCrossHostProbeOutput | null>;
  onPreflightCrossHost?: (
    targetHostId: string,
    input: TeamCollabHandoffCrossHostPreflightInput,
  ) => Promise<TeamCollabHandoffCrossHostPreflightOutput>;
  onExecuteCrossHostHandoff?: (
    input: ExecuteCrossHostHandoffInput,
  ) => Promise<ExecuteCrossHostHandoffResult>;
  onUnlockCrossHost?: (
    input: TeamCollabHandoffCrossHostUnlockInput,
  ) => Promise<TeamCollabHandoffCrossHostUnlockOutput>;
  onDispatchCurrentSession?: (prompt: string) => Promise<void>;
  onDispatchNewSession?: (prompt: string) => Promise<void>;
}

export const HandoffPanel = memo(function HandoffPanel({
  workspaceId,
  hostId,
  theme,
  layout,
  navigation,
  rawFilePath,
  initialDetail,
  initialReadOnlyBrief = null,
  initialReadOnlyLegacy = false,
  initialProbe = null,
  compatibleHostsOverride,
  rosterMembersOverride,
  actingMemberIdOverride,
  onFetchDetail,
  onCreateHandoff,
  onClaimHandoff,
  onAddAnnotation,
  onResolveAnnotation,
  onProbeCrossHost,
  onPreflightCrossHost,
  onExecuteCrossHostHandoff,
  onUnlockCrossHost,
  onDispatchCurrentSession,
  onDispatchNewSession,
}: HandoffPanelProps) {
  const { t } = useTeamCollabTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);
  const isDark = isDarkSurface(theme.colors.surface0);

  const detailRpc = useRpc(teamCollabHandoffDetailRpc);
  const createRpc = useRpc(teamCollabHandoffCreateRpc);
  const claimRpc = useRpc(teamCollabHandoffClaimRpc);
  const annotateRpc = useRpc(teamCollabHandoffAnnotateRpc);
  const resolveAnnotationRpc = useRpc(teamCollabHandoffResolveAnnotationRpc);
  const rosterRpc = useRpc(teamCollabRosterStatusRpc);
  const optimizeTextRpc = useRpc(teamCollabTextOptimizeRpc);
  const detailRpcRef = useRef(detailRpc);
  detailRpcRef.current = detailRpc;
  const rosterRpcRef = useRef(rosterRpc);
  rosterRpcRef.current = rosterRpc;

  const registeredHosts = useTeamCollabHosts();
  const optimizeHostEntry = hostId ? registeredHosts.find((h) => h.hostId === hostId) : null;
  const optimizeTextFn =
    optimizeHostEntry?.optimizeText ??
    ((input: TeamCollabTextOptimizeInput) => optimizeTextRpc(input));
  const hostCapabilities = useHostCrossHostCapabilities();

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
  const [noteResetNonce, setNoteResetNonce] = useState(0);
  const [targetKind, setTargetKind] = useState<HandoffTargetKind>("team");
  const [selectedTeamSlug, setSelectedTeamSlug] = useState<string>("");
  const [customTeamInput, setCustomTeamInput] = useState<string>("");
  const [selectedMemberId, setSelectedMemberId] = useState<string>("");
  const [submittingHandoff, setSubmittingHandoff] = useState(false);
  const [handoffFormError, setHandoffFormError] = useState<string | null>(null);
  const [pendingRunningOverride, setPendingRunningOverride] =
    useState<PendingRunningOverride | null>(null);

  const localHostChoiceId = hostId?.trim() || LOCAL_HOST_OPTION_ID;
  const [sourceProbe, setSourceProbe] = useState<TeamCollabHandoffCrossHostProbeOutput | null>(
    initialProbe ?? null,
  );
  const [unlockedLocally, setUnlockedLocally] = useState(false);
  const [unlockConfirmOpen, setUnlockConfirmOpen] = useState(false);
  const [unlockingBusy, setUnlockingBusy] = useState(false);

  const [selectedTargetHostId, setSelectedTargetHostId] = useState<string>(localHostChoiceId);
  const [targetMode, setTargetMode] = useState<CrossHostTargetMode>("existing_project");
  const [selectedTargetProjectId, setSelectedTargetProjectId] = useState<string>("");
  const [newProjectPathDraft, setNewProjectPathDraft] = useState<string>("");
  const [preflightData, setPreflightData] =
    useState<TeamCollabHandoffCrossHostPreflightOutput | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [archiveSource, setArchiveSource] = useState(false);
  const [carryoverAgents, setCarryoverAgents] = useState(true);
  const [autoLaunchAgent, setAutoLaunchAgent] = useState(false);
  const [crossHostProgress, setCrossHostProgress] = useState<CrossHostOrchestrationProgress | null>(
    null,
  );
  const [crossHostSuccessResult, setCrossHostSuccessResult] = useState<Extract<
    ExecuteCrossHostHandoffResult,
    { ok: true }
  > | null>(null);

  const annotationImeRef = useRef(false);
  const handoffNoteImeRef = useRef(false);
  const noteTouchedRef = useRef(false);
  const lastAutoDraftRef = useRef<string>("");
  const requestSeqRef = useRef(0);
  const probeSeqRef = useRef(0);
  const preflightSeqRef = useRef(0);
  const initialProbeRef = useRef(initialProbe);
  initialProbeRef.current = initialProbe;
  const preflightHostInitRef = useRef<string | null>(null);
  const lastPreflightKeyRef = useRef<string | null>(null);
  const returnPrefillActiveRef = useRef(false);
  const selectedMemberIdRef = useRef(selectedMemberId);
  selectedMemberIdRef.current = selectedMemberId;
  const targetKindRef = useRef(targetKind);
  targetKindRef.current = targetKind;
  const selectedTeamSlugRef = useRef(selectedTeamSlug);
  selectedTeamSlugRef.current = selectedTeamSlug;
  const customTeamInputRef = useRef(customTeamInput);
  customTeamInputRef.current = customTeamInput;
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
    void rosterRpcRef
      .current({})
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
  }, [rosterMembersOverride, rosterRefreshVersion]);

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
      const res = onFetchDetail ? await onFetchDetail(input) : await detailRpcRef.current(input);
      if (!mountedRef.current || requestSeqRef.current !== seq) {
        return;
      }
      if (res && Array.isArray(res.events) && Array.isArray(res.annotations)) {
        setDetail(res);
        setReadOnlyBrief(res.brief ?? null);
        setLiveWorkspaceOwner(workspaceId, res.owner, {
          pendingTeam: res.pendingTeam,
          ...(res.brief ? { migratedTo: res.brief.migratedTo ?? null } : {}),
        });
      }
      setReadOnlyLegacy(false);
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
  }, [actingMemberId, onFetchDetail, workspaceId]);

  useEffect(() => {
    if (initialDetail !== undefined || initialReadOnlyLegacy) {
      return;
    }
    void loadDetail();
  }, [initialDetail, initialReadOnlyLegacy, loadDetail]);

  const refreshCrossHostProbe = useCallback(async () => {
    if (readOnlyLegacy) {
      return;
    }
    const seq = probeSeqRef.current + 1;
    probeSeqRef.current = seq;
    if (onProbeCrossHost) {
      try {
        const probed = await onProbeCrossHost(workspaceId);
        if (mountedRef.current && probeSeqRef.current === seq && probed) {
          setSourceProbe(probed);
          if (probed.migratedTo) {
            setUnlockedLocally(false);
          }
        }
      } catch {
        // Silent probe failure
      }
      return;
    }
    const targetProbeHostId = hostId?.trim() || null;
    if (!targetProbeHostId || !getTeamCollabHostEntry(targetProbeHostId)) {
      return;
    }
    const cap = await probeHostCrossHost(targetProbeHostId, { workspaceId, force: true });
    if (
      mountedRef.current &&
      probeSeqRef.current === seq &&
      cap.status === "supported" &&
      cap.probe
    ) {
      setSourceProbe(cap.probe);
      if (cap.probe.migratedTo) {
        setUnlockedLocally(false);
      }
    }
  }, [hostId, onProbeCrossHost, readOnlyLegacy, workspaceId]);

  useEffect(() => {
    probeSeqRef.current += 1;
    preflightSeqRef.current += 1;
    setPreflightLoading(false);
    setSourceProbe(initialProbeRef.current ?? null);
    setUnlockedLocally(false);
    setUnlockConfirmOpen(false);
    setCrossHostSuccessResult(null);
    setCrossHostProgress(null);
    setPreflightData(null);
    setPreflightError(null);
    setArchiveSource(false);
    setCarryoverAgents(true);
    setAutoLaunchAgent(false);
    preflightHostInitRef.current = null;
    returnPrefillActiveRef.current = false;
    noteTouchedRef.current = false;
    lastAutoDraftRef.current = "";
    setHandoffNote("");
    setSelectedTargetHostId(localHostChoiceId);
  }, [localHostChoiceId, workspaceId]);

  useEffect(() => {
    if (initialProbe !== null && initialProbe !== undefined) {
      probeSeqRef.current += 1;
      setSourceProbe(initialProbe);
      return;
    }
    void refreshCrossHostProbe();
  }, [initialProbe, refreshCrossHostProbe]);

  useEffect(() => {
    if (compatibleHostsOverride !== undefined || readOnlyLegacy) {
      return;
    }
    for (const h of registeredHosts) {
      if (!h.hostId || h.hostId === localHostChoiceId) {
        continue;
      }
      void probeHostCrossHost(h.hostId);
    }
  }, [compatibleHostsOverride, localHostChoiceId, readOnlyLegacy, registeredHosts]);

  const compatibleTargetHosts = useMemo<readonly CrossHostCompatibleHost[]>(() => {
    if (compatibleHostsOverride !== undefined) {
      return compatibleHostsOverride.filter((h) => h.hostId !== localHostChoiceId);
    }
    const seen = new Set<string>();
    const list: CrossHostCompatibleHost[] = [];
    for (const h of registeredHosts) {
      const id = h.hostId?.trim();
      if (!id || id === localHostChoiceId || seen.has(id)) {
        continue;
      }
      const cap = hostCapabilities.get(id);
      if (cap?.status !== "supported") {
        continue;
      }
      seen.add(id);
      list.push({
        hostId: id,
        hostLabel: cap.probe?.hostLabel?.trim() || id,
        supportsBinaryPayloads: cap.probe?.supportsBinaryPayloads ?? true,
      });
    }
    return list;
  }, [compatibleHostsOverride, hostCapabilities, localHostChoiceId, registeredHosts]);

  const currentHostDisplayLabel =
    sourceProbe?.hostLabel?.trim() || hostId?.trim() || localHostChoiceId;

  const latestEvent = detail?.events?.[0] ?? null;
  const effectiveBrief = detail?.brief ?? readOnlyBrief;
  const effectiveOwner = detail?.owner ?? null;
  const effectivePendingTeam = detail?.pendingTeam ?? null;
  const effectiveStatus =
    effectivePendingTeam?.status ?? latestEvent?.status ?? effectiveBrief?.status ?? null;

  const effectiveMigratedTo = unlockedLocally
    ? null
    : (sourceProbe?.migratedTo ?? effectiveBrief?.migratedTo ?? null);

  const canShowCrossHostSelector =
    !effectiveMigratedTo &&
    !readOnlyLegacy &&
    Boolean(sourceProbe?.ok && sourceProbe?.eligible && sourceProbe?.fingerprint) &&
    compatibleTargetHosts.length >= 1;

  const isCrossHostMode = canShowCrossHostSelector && selectedTargetHostId !== localHostChoiceId;

  useEffect(() => {
    if (!canShowCrossHostSelector && selectedTargetHostId !== localHostChoiceId) {
      setSelectedTargetHostId(localHostChoiceId);
    }
  }, [canShowCrossHostSelector, localHostChoiceId, selectedTargetHostId]);

  const selectedTargetHostInfo = useMemo(
    () => compatibleTargetHosts.find((h) => h.hostId === selectedTargetHostId) ?? null,
    [compatibleTargetHosts, selectedTargetHostId],
  );

  const runTargetPreflight = useCallback(
    async (params: {
      readonly targetHostId: string;
      readonly targetProjectId: string | null;
      readonly newProjectPath: string | null;
      readonly isInitialForHost: boolean;
    }) => {
      const fingerprint = sourceProbe?.fingerprint;
      if (!fingerprint) {
        return;
      }
      const seq = preflightSeqRef.current + 1;
      preflightSeqRef.current = seq;
      setPreflightLoading(true);
      setPreflightError(null);
      if (params.isInitialForHost) {
        setPreflightData(null);
        setSelectedTargetProjectId("");
        setNewProjectPathDraft("");
      }

      const input: TeamCollabHandoffCrossHostPreflightInput = {
        sourceFingerprint: fingerprint,
        lineageId: sourceProbe?.lineageId ?? effectiveBrief?.lineageId ?? null,
        targetProjectId: params.targetProjectId,
        newProjectPath: params.newProjectPath,
        targetBranch: fingerprint.currentBranch ?? effectiveBrief?.branch ?? null,
        sourceMemberId: actingMemberId ?? effectiveOwner?.id ?? null,
      };

      try {
        let res: TeamCollabHandoffCrossHostPreflightOutput;
        if (onPreflightCrossHost) {
          res = await onPreflightCrossHost(params.targetHostId, input);
        } else {
          const targetEntry = getTeamCollabHostEntry(params.targetHostId);
          if (!targetEntry?.preflightCrossHost) {
            throw new Error(`Target host ${params.targetHostId} does not support preflight`);
          }
          res = await targetEntry.preflightCrossHost(input);
        }

        if (!mountedRef.current || preflightSeqRef.current !== seq) {
          return;
        }

        if (!res.ok) {
          setPreflightData(res);
          setPreflightError(formatCrossHostErrorMessage(res.errorCode, res.message, tRef.current));
          return;
        }

        setPreflightData(res);

        if (params.isInitialForHost) {
          const hasMatched = res.matchedProjects.length > 0;
          const nextMode: CrossHostTargetMode = hasMatched ? "existing_project" : "new_project";
          const nextProjectId = hasMatched
            ? (res.recommendedProjectId ?? res.matchedProjects[0]?.projectId ?? "")
            : "";
          const nextPath = res.suggestedNewProjectPath ?? "";
          lastPreflightKeyRef.current = `${params.targetHostId}:${nextMode}:${nextProjectId}:${nextPath.trim()}`;
          setTargetMode(nextMode);
          setSelectedTargetProjectId(nextProjectId);
          setNewProjectPathDraft(nextPath);
          const hasExistingTargetSelection =
            Boolean(selectedMemberIdRef.current.trim()) ||
            (targetKindRef.current === "team" &&
              Boolean(customTeamInputRef.current.trim() || selectedTeamSlugRef.current.trim()));
          if (!returnPrefillActiveRef.current && !hasExistingTargetSelection) {
            if (res.suggestedTargetMemberId) {
              setTargetKind("member");
              setSelectedMemberId(res.suggestedTargetMemberId);
            }
          }
        }
      } catch (error) {
        if (!mountedRef.current || preflightSeqRef.current !== seq) {
          return;
        }
        if (params.isInitialForHost) {
          setPreflightData(null);
        }
        setPreflightError(error instanceof Error ? error.message : String(error));
      } finally {
        if (mountedRef.current && preflightSeqRef.current === seq) {
          setPreflightLoading(false);
        }
      }
    },
    [
      actingMemberId,
      effectiveBrief?.branch,
      effectiveBrief?.lineageId,
      effectiveOwner?.id,
      onPreflightCrossHost,
      sourceProbe?.fingerprint,
      sourceProbe?.lineageId,
    ],
  );

  const selectTargetHost = useCallback((nextHostId: string) => {
    preflightSeqRef.current += 1;
    lastPreflightKeyRef.current = null;
    preflightHostInitRef.current = null;
    setPreflightLoading(false);
    setPreflightData(null);
    setPreflightError(null);
    setSelectedTargetProjectId("");
    setNewProjectPathDraft("");
    setCrossHostSuccessResult(null);
    setHandoffFormError(null);
    setSelectedTargetHostId(nextHostId);
  }, []);

  useEffect(() => {
    if (!isCrossHostMode) {
      lastPreflightKeyRef.current = null;
      return;
    }
    const isInitialForHost = preflightHostInitRef.current !== selectedTargetHostId;
    if (isInitialForHost) {
      preflightHostInitRef.current = selectedTargetHostId;
      void runTargetPreflight({
        targetHostId: selectedTargetHostId,
        targetProjectId: null,
        newProjectPath: null,
        isInitialForHost: true,
      });
      return;
    }
    const currentKey = `${selectedTargetHostId}:${targetMode}:${selectedTargetProjectId}:${newProjectPathDraft.trim()}`;
    if (lastPreflightKeyRef.current === currentKey) {
      return;
    }
    if (targetMode === "existing_project") {
      if (!selectedTargetProjectId) {
        return;
      }
      lastPreflightKeyRef.current = currentKey;
      void runTargetPreflight({
        targetHostId: selectedTargetHostId,
        targetProjectId: selectedTargetProjectId,
        newProjectPath: null,
        isInitialForHost: false,
      });
      return;
    }
    const trimmedPath = newProjectPathDraft.trim();
    if (!trimmedPath) {
      return;
    }
    const timer = setTimeout(() => {
      lastPreflightKeyRef.current = currentKey;
      void runTargetPreflight({
        targetHostId: selectedTargetHostId,
        targetProjectId: null,
        newProjectPath: trimmedPath,
        isInitialForHost: false,
      });
    }, 250);
    return () => {
      clearTimeout(timer);
    };
  }, [
    isCrossHostMode,
    newProjectPathDraft,
    runTargetPreflight,
    selectedTargetHostId,
    selectedTargetProjectId,
    targetMode,
  ]);

  const compatibleHostIdSet = useMemo(
    () => new Set(compatibleTargetHosts.map((h) => h.hostId)),
    [compatibleTargetHosts],
  );

  const { enabledMembers, memberHostIdsMap, localMemberIds } = useMemo(() => {
    const byId = new Map<string, TeamMemberProfile>();
    const hostMap = new Map<string, Set<string>>();
    const localIds = new Set<string>();

    const registerMember = (member: TeamMemberProfile, sourceHostId: string | null) => {
      if (member.enabled === false) {
        return;
      }
      if (!byId.has(member.id)) {
        byId.set(member.id, member);
      }
      if (sourceHostId) {
        let hosts = hostMap.get(member.id);
        if (!hosts) {
          hosts = new Set<string>();
          hostMap.set(member.id, hosts);
        }
        hosts.add(sourceHostId);
      }
    };

    for (const member of rosterMembers) {
      if (member.enabled !== false) {
        localIds.add(member.id);
      }
      registerMember(member, localHostChoiceId);
    }

    if (canShowCrossHostSelector) {
      for (const entry of registeredHosts) {
        const entryHostId = entry.hostId?.trim();
        if (!entryHostId || !compatibleHostIdSet.has(entryHostId)) {
          continue;
        }
        const snapMembers = entry.latestSnapshot?.members ?? [];
        for (const member of snapMembers) {
          registerMember(member, entryHostId);
        }
      }
    }

    if (isCrossHostMode && preflightData?.ok) {
      for (const member of preflightData.targetMembers ?? []) {
        registerMember(member, selectedTargetHostId);
      }
    }

    return {
      enabledMembers: Array.from(byId.values()),
      memberHostIdsMap: hostMap,
      localMemberIds: localIds,
    };
  }, [
    canShowCrossHostSelector,
    compatibleHostIdSet,
    isCrossHostMode,
    localHostChoiceId,
    preflightData,
    registeredHosts,
    rosterMembers,
    selectedTargetHostId,
  ]);

  const selectedMemberMissingOnTargetHost = useMemo(() => {
    if (targetKind !== "member") {
      return false;
    }
    const targetId = selectedMemberId.trim();
    if (!targetId) {
      return false;
    }
    if (!isCrossHostMode) {
      return !localMemberIds.has(targetId);
    }
    if (!preflightData?.ok) {
      return false;
    }
    const targetMembers = preflightData.targetMembers ?? [];
    return !targetMembers.some((m) => m.id === targetId && m.enabled !== false);
  }, [isCrossHostMode, localMemberIds, preflightData, selectedMemberId, targetKind]);

  const targetHostHasNoEnabledMembers = useMemo(() => {
    if (!isCrossHostMode || !preflightData?.ok) {
      return false;
    }
    const targetMembers = preflightData.targetMembers ?? [];
    return targetMembers.every((m) => m.enabled === false);
  }, [isCrossHostMode, preflightData]);

  const actingMemberProfile = useMemo(
    () => (actingMemberId ? (rosterMembers.find((m) => m.id === actingMemberId) ?? null) : null),
    [actingMemberId, rosterMembers],
  );

  const availableTeams = useMemo(() => {
    const set = new Set<string>(PRESET_TEAM_SLUGS);
    for (const member of rosterMembers) {
      if (member.enabled === false) continue;
      for (const rawTeam of member.teams ?? []) {
        const slug = normalizeTeamSlug(rawTeam);
        if (slug) {
          set.add(slug);
        }
      }
    }
    if (canShowCrossHostSelector) {
      for (const entry of registeredHosts) {
        const entryHostId = entry.hostId?.trim();
        if (!entryHostId || !compatibleHostIdSet.has(entryHostId)) {
          continue;
        }
        for (const member of entry.latestSnapshot?.members ?? []) {
          if (member.enabled === false) continue;
          for (const rawTeam of member.teams ?? []) {
            const slug = normalizeTeamSlug(rawTeam);
            if (slug) {
              set.add(slug);
            }
          }
        }
      }
    }
    if (isCrossHostMode) {
      for (const rawTeam of preflightData?.targetTeams ?? []) {
        const slug = normalizeTeamSlug(rawTeam);
        if (slug) {
          set.add(slug);
        }
      }
      for (const member of preflightData?.targetMembers ?? []) {
        if (member.enabled === false) continue;
        for (const rawTeam of member.teams ?? []) {
          const slug = normalizeTeamSlug(rawTeam);
          if (slug) {
            set.add(slug);
          }
        }
      }
    }
    if (detail?.pendingTeam?.teamId) {
      set.add(detail.pendingTeam.teamId);
    }
    return Array.from(set);
  }, [
    canShowCrossHostSelector,
    compatibleHostIdSet,
    detail?.pendingTeam?.teamId,
    isCrossHostMode,
    preflightData?.targetMembers,
    preflightData?.targetTeams,
    registeredHosts,
    rosterMembers,
  ]);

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

  const autoNoteDraft = useMemo(
    () =>
      buildHandoffNoteDraft({
        resultSummary: effectiveBrief?.resultSummary ?? latestEvent?.resultSummarySnapshot ?? null,
        changedFiles,
        openActionRequiredNotes: annotations
          .filter((a) => a.status === "open" && a.kind === "action_required")
          .map((a) => a.body),
        branch: sourceProbe?.fingerprint?.currentBranch ?? effectiveBrief?.branch ?? null,
        labels: {
          actionRequiredHeading: t("handoffPanel.draftActionRequiredHeading"),
          changedFilesHeading: t("handoffPanel.draftChangedFilesHeading"),
          formatMoreFiles: (count) => t("handoffPanel.draftMoreFilesSuffix", { count }),
        },
      }),
    [
      annotations,
      changedFiles,
      effectiveBrief?.branch,
      effectiveBrief?.resultSummary,
      latestEvent?.resultSummarySnapshot,
      sourceProbe?.fingerprint?.currentBranch,
      t,
    ],
  );

  useEffect(() => {
    if (!autoNoteDraft || noteTouchedRef.current) {
      return;
    }
    const matchesPreviousAutoDraft =
      handoffNote.trim().length === 0 || handoffNote === lastAutoDraftRef.current;
    if (!matchesPreviousAutoDraft || handoffNote === autoNoteDraft) {
      return;
    }
    lastAutoDraftRef.current = autoNoteDraft;
    setHandoffNote(autoNoteDraft);
  }, [autoNoteDraft, handoffNote]);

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
            mode: "local",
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
        noteTouchedRef.current = true;
        lastAutoDraftRef.current = "";
        setHandoffNote("");
        setNoteResetNonce((n) => n + 1);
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

  const handleOpenTargetWorkspace = useCallback(
    (targetHostId: string, targetWorkspaceId: string) => {
      if (navigation?.openWorkspace) {
        openWorkspaceWithHistory(navigation, {
          serverId: targetHostId,
          workspaceId: targetWorkspaceId,
          focusHost: true,
        });
        return;
      }
      openHostHandoffPanel(targetHostId, targetWorkspaceId);
    },
    [navigation],
  );

  const handleForceUnlock = useCallback(async () => {
    if (unlockingBusy || !effectiveMigratedTo) {
      return;
    }
    const sourceHostId =
      hostId?.trim() || getTeamCollabHosts().find((h) => Boolean(h.hostId))?.hostId;
    if (!sourceHostId && !onUnlockCrossHost) {
      toast.error(t("handoffPanel.toastUnlockFailed", { error: "No host resolved" }));
      return;
    }
    setUnlockingBusy(true);
    try {
      const unlockInput: TeamCollabHandoffCrossHostUnlockInput = {
        workspaceId,
        actorMemberId: actingMemberId,
      };
      const res = onUnlockCrossHost
        ? await onUnlockCrossHost(unlockInput)
        : await unlockCrossHostWorkspaceOnHost({
            hostId: sourceHostId!,
            workspaceId,
            actorMemberId: actingMemberId,
          });
      if (!res.ok || !res.unlocked) {
        const errMsg = formatCrossHostErrorMessage(res.errorCode, res.message, t);
        toast.error(t("handoffPanel.toastUnlockFailed", { error: errMsg }));
        return;
      }
      setUnlockedLocally(true);
      setUnlockConfirmOpen(false);
      setCrossHostSuccessResult(null);
      setSourceProbe((prev) => (prev ? { ...prev, migratedTo: null } : prev));
      const liveRec = getLiveWorkspaceRecord(workspaceId);
      setLiveWorkspaceOwner(workspaceId, liveRec?.owner ?? effectiveOwner ?? null, {
        pendingTeam: liveRec?.pendingTeam ?? effectivePendingTeam ?? null,
        migratedTo: null,
      });
      toast.show(t("handoffPanel.toastUnlocked"), { variant: "success" });
      await Promise.allSettled([loadDetail(), refreshCrossHostProbe()]);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("handoffPanel.toastUnlockFailed", { error: msg }));
    } finally {
      setUnlockingBusy(false);
    }
  }, [
    actingMemberId,
    effectiveMigratedTo,
    effectiveOwner,
    effectivePendingTeam,
    hostId,
    loadDetail,
    onUnlockCrossHost,
    refreshCrossHostProbe,
    t,
    toast,
    unlockingBusy,
    workspaceId,
  ]);

  const executeCrossHostTransfer = useCallback(
    async (input: ExecuteCrossHostHandoffInput, targetLabel: string) => {
      setSubmittingHandoff(true);
      setHandoffFormError(null);
      setCrossHostSuccessResult(null);
      setCrossHostProgress({
        channel: "app_relay",
        phase: "probing",
        transferId: null,
        progress: 0.02,
      });

      const inputWithProgress: ExecuteCrossHostHandoffInput = {
        ...input,
        onProgress: (prog) => {
          if (mountedRef.current) {
            setCrossHostProgress(prog);
          }
          input.onProgress?.(prog);
        },
      };

      try {
        const res = onExecuteCrossHostHandoff
          ? await onExecuteCrossHostHandoff(inputWithProgress)
          : await executeCrossHostHandoff(inputWithProgress);

        if (!mountedRef.current) {
          return;
        }

        if (!res.ok) {
          if (res.blockedByRunningAgents.length > 0) {
            setPendingRunningOverride({
              mode: "cross_host",
              input,
              targetLabel,
              blockedAgents: [...res.blockedByRunningAgents],
            });
            setCrossHostProgress(null);
            return;
          }
          const formattedErr = formatCrossHostErrorMessage(res.errorCode, res.message, t);
          setHandoffFormError(formattedErr);
          setCrossHostProgress(null);
          toast.error(formattedErr);
          return;
        }

        setPendingRunningOverride(null);
        noteTouchedRef.current = true;
        lastAutoDraftRef.current = "";
        setHandoffNote("");
        setNoteResetNonce((n) => n + 1);
        setCrossHostProgress(null);
        setCrossHostSuccessResult(res);
        if (res.migratedTo && !res.sourceArchived) {
          setUnlockedLocally(false);
          setSourceProbe((prev) => (prev ? { ...prev, migratedTo: res.migratedTo } : prev));
          setLiveWorkspaceOwner(workspaceId, null, {
            pendingTeam: null,
            migratedTo: res.migratedTo,
          });
        }

        toast.show(
          t("handoffPanel.toastCrossHostSuccess", {
            host: res.targetHostLabel,
            branch: res.targetBranch,
          }),
          { variant: "success" },
        );
        if (res.launchAgentWarning) {
          toast.show(res.launchAgentWarning, { variant: "warning" });
        }

        if (res.sourceArchived && navigation?.openWorkspace) {
          openWorkspaceWithHistory(navigation, {
            serverId: res.targetHostId,
            workspaceId: res.targetWorkspaceId,
            focusHost: true,
          });
          return;
        }

        await Promise.allSettled([loadDetail(), refreshCrossHostProbe()]);
      } catch (error) {
        if (!mountedRef.current) {
          return;
        }
        const msg = error instanceof Error ? error.message : String(error);
        setHandoffFormError(msg);
        setCrossHostProgress(null);
        toast.error(t("handoffPanel.toastHandoffFailed", { error: msg }));
      } finally {
        if (mountedRef.current) {
          setSubmittingHandoff(false);
        }
      }
    },
    [
      loadDetail,
      navigation,
      onExecuteCrossHostHandoff,
      refreshCrossHostProbe,
      t,
      toast,
      workspaceId,
    ],
  );

  const handleCrossHostSubmit = useCallback(
    (overrideTarget?: {
      readonly targetKind: HandoffTargetKind;
      readonly targetMemberId: string | null;
      readonly targetTeamId: string | null;
    }) => {
      if (submittingHandoff || readOnlyLegacy || effectiveMigratedTo || !sourceProbe) {
        return;
      }

      const resolvedTargetKind = overrideTarget?.targetKind ?? targetKind;
      const effectiveTeamSlug = overrideTarget
        ? normalizeTeamSlug(overrideTarget.targetTeamId)
        : (normalizeTeamSlug(customTeamInput) ?? normalizeTeamSlug(selectedTeamSlug));
      const effectiveMember = overrideTarget
        ? (overrideTarget.targetMemberId?.trim() ?? "")
        : selectedMemberId.trim();

      if (resolvedTargetKind === "team" && !effectiveTeamSlug) {
        setHandoffFormError(t("handoffPanel.noTargetSelectedError"));
        return;
      }
      if (resolvedTargetKind === "member" && !effectiveMember) {
        setHandoffFormError(t("handoffPanel.noTargetSelectedError"));
        return;
      }
      if (targetMode === "existing_project" && !selectedTargetProjectId.trim()) {
        setHandoffFormError(t("handoffPanel.crossHostPathRequiredError"));
        return;
      }
      if (targetMode === "new_project" && !newProjectPathDraft.trim()) {
        setHandoffFormError(t("handoffPanel.crossHostPathRequiredError"));
        return;
      }
      if (targetMode === "new_project" && preflightData?.newProjectPathConflict) {
        setHandoffFormError(t("handoffPanel.crossHostPathConflictWarn"));
        return;
      }

      const sourceHostId =
        hostId?.trim() ||
        sourceProbe.hostId?.trim() ||
        getTeamCollabHosts().find((h) => Boolean(h.hostId))?.hostId ||
        "";
      if (!sourceHostId || !selectedTargetHostId || selectedTargetHostId === localHostChoiceId) {
        return;
      }

      const targetHostLabel = selectedTargetHostInfo?.hostLabel ?? selectedTargetHostId;
      const targetLabel =
        resolvedTargetKind === "team"
          ? `${targetHostLabel} · ${formatTeamWorkspaceLabel(effectiveTeamSlug!)}`
          : `${targetHostLabel} · @${effectiveMember}`;

      let launchPrompt: string | null = null;
      if (autoLaunchAgent) {
        const rawPrompt = detail
          ? buildAgentReworkPrompt(detail)
          : (() => {
              const trimmedNote = handoffNote.trim();
              return trimmedNote
                ? `Please read .paseo/HANDOFF.md for the latest workspace handoff context.\n\nHandoff note: ${trimmedNote}`
                : "Please read .paseo/HANDOFF.md for the latest workspace handoff context and continue the task.";
            })();
        const suffix = "\n… (truncated; see .paseo/HANDOFF.md)";
        const codepoints = Array.from(rawPrompt);
        launchPrompt =
          codepoints.length <= 4000
            ? rawPrompt
            : `${codepoints.slice(0, 4000 - suffix.length).join("")}${suffix}`;
      }

      const isExistingProjectTarget = targetMode === "existing_project";
      const liveWsRecord = getLiveWorkspaceRecord(workspaceId);
      const effectiveNote =
        resolveEffectiveWorkspaceNote(sourceHostId, workspaceId) ?? liveWsRecord?.note ?? null;
      const effectiveIcon =
        resolveEffectiveWorkspaceIcon(sourceHostId, workspaceId) ?? liveWsRecord?.icon ?? null;
      const effectiveColor =
        resolveEffectiveWorkspaceColor(sourceHostId, workspaceId) ?? liveWsRecord?.color ?? null;
      const transferInput: ExecuteCrossHostHandoffInput = {
        sourceHostId,
        targetHostId: selectedTargetHostId,
        targetHostLabel,
        workspaceId,
        targetMode,
        targetProjectId: isExistingProjectTarget ? selectedTargetProjectId.trim() : null,
        newProjectPath: targetMode === "new_project" ? newProjectPathDraft.trim() : null,
        targetBranch:
          (isExistingProjectTarget ? preflightData?.branchPlan?.resolvedBranch : null) ??
          sourceProbe.fingerprint?.currentBranch ??
          effectiveBrief?.branch ??
          null,
        targetKnownBranchShas: isExistingProjectTarget
          ? (preflightData?.targetKnownBranchShas ?? [])
          : [],
        targetHeadSha: isExistingProjectTarget ? (preflightData?.targetHeadSha ?? null) : null,
        targetKind: resolvedTargetKind,
        targetMemberId: resolvedTargetKind === "member" ? effectiveMember : null,
        targetTeamId: resolvedTargetKind === "team" ? effectiveTeamSlug : null,
        note: handoffNote.trim() || null,
        ...(detail ? { checklist: detail.events[0]?.checklist ?? [] } : {}),
        ...(detail
          ? {
              resultSummary:
                effectiveBrief?.resultSummary ?? detail.events[0]?.resultSummarySnapshot ?? null,
              changedFiles,
              prUrl: effectiveBrief?.prUrl ?? detail.events[0]?.prUrl ?? null,
              blockingSummary: effectiveBrief?.blockingSummary ?? null,
              actionKind: openActionRequiredCount > 0 ? "return_changes" : "handoff",
            }
          : {}),
        ...(effectiveNote !== null ? { workspaceNote: effectiveNote } : {}),
        ...(effectiveIcon !== null ? { workspaceIcon: effectiveIcon } : {}),
        ...(effectiveColor !== null ? { workspaceColor: effectiveColor } : {}),
        actorMemberId: actingMemberId,
        actorMemberName: actingMemberProfile?.name ?? null,
        actorTeamId: actingMemberProfile?.teams?.[0] ?? null,
        archiveSource,
        interruptRunning: false,
        carryoverAgents,
        launchAgentPrompt: launchPrompt,
        sourceProbe,
        targetSupportsBinaryPayloads: selectedTargetHostInfo?.supportsBinaryPayloads ?? true,
        collaborationEvents: detail?.events,
        collaborationAnnotations: detail?.annotations,
        sourceHostLabel: sourceProbe.hostLabel ?? sourceHostId,
      };

      void executeCrossHostTransfer(transferInput, targetLabel);
    },
    [
      actingMemberId,
      actingMemberProfile?.name,
      actingMemberProfile?.teams,
      archiveSource,
      autoLaunchAgent,
      carryoverAgents,
      changedFiles,
      customTeamInput,
      detail,
      effectiveBrief?.blockingSummary,
      effectiveBrief?.branch,
      effectiveBrief?.prUrl,
      effectiveBrief?.resultSummary,
      effectiveMigratedTo,
      executeCrossHostTransfer,
      handoffNote,
      hostId,
      localHostChoiceId,
      newProjectPathDraft,
      openActionRequiredCount,
      preflightData?.branchPlan?.resolvedBranch,
      preflightData?.newProjectPathConflict,
      preflightData?.targetHeadSha,
      preflightData?.targetKnownBranchShas,
      readOnlyLegacy,
      selectedMemberId,
      selectedTargetHostId,
      selectedTargetHostInfo?.hostLabel,
      selectedTargetHostInfo?.supportsBinaryPayloads,
      selectedTargetProjectId,
      selectedTeamSlug,
      sourceProbe,
      submittingHandoff,
      t,
      targetKind,
      targetMode,
      workspaceId,
    ],
  );

  const handleReturnToPrevious = useCallback(() => {
    const suggested = detail?.suggestedReturnTarget;
    if (!suggested || submittingHandoff || readOnlyLegacy || effectiveMigratedTo) {
      return;
    }

    const suggestedHostId = suggested.hostId?.trim() || null;
    const isCrossHostSuggested = Boolean(suggestedHostId && suggestedHostId !== localHostChoiceId);

    if (
      isCrossHostSuggested &&
      suggestedHostId &&
      canShowCrossHostSelector &&
      compatibleTargetHosts.some((h) => h.hostId === suggestedHostId)
    ) {
      returnPrefillActiveRef.current = true;
      selectTargetHost(suggestedHostId);
      setTargetKind(suggested.targetKind);
      setSelectedMemberId(suggested.targetKind === "member" ? (suggested.memberId ?? "") : "");
      setSelectedTeamSlug(suggested.targetKind === "team" ? (suggested.teamId ?? "") : "");
      setCustomTeamInput("");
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
    canShowCrossHostSelector,
    compatibleTargetHosts,
    detail?.suggestedReturnTarget,
    effectiveMigratedTo,
    effectivePendingTeam?.handoffId,
    executeHandoffCreate,
    handoffNote,
    latestEvent?.handoffId,
    localHostChoiceId,
    readOnlyLegacy,
    selectTargetHost,
    submittingHandoff,
    workspaceId,
  ]);

  const handleForwardHandoff = useCallback(() => {
    if (submittingHandoff || readOnlyLegacy || effectiveMigratedTo) {
      return;
    }
    if (isCrossHostMode) {
      handleCrossHostSubmit();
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
    if (targetKind === "member" && !localMemberIds.has(effectiveMember)) {
      setHandoffFormError(
        t("handoffPanel.crossHostSelectedMemberMissingOnHost", {
          member: effectiveMember,
          host: currentHostDisplayLabel,
        }),
      );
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
    effectiveMigratedTo,
    effectivePendingTeam?.handoffId,
    executeHandoffCreate,
    handleCrossHostSubmit,
    handoffNote,
    isCrossHostMode,
    latestEvent?.handoffId,
    localMemberIds,
    openActionRequiredCount,
    readOnlyLegacy,
    selectedMemberId,
    selectedTeamSlug,
    submittingHandoff,
    t,
    targetKind,
    workspaceId,
    currentHostDisplayLabel,
  ]);

  const handleConfirmInterruptHandoff = useCallback(() => {
    if (!pendingRunningOverride || submittingHandoff) {
      return;
    }
    if (pendingRunningOverride.mode === "cross_host") {
      const retryInput: ExecuteCrossHostHandoffInput = {
        ...pendingRunningOverride.input,
        interruptRunning: true,
      };
      void executeCrossHostTransfer(retryInput, pendingRunningOverride.targetLabel);
      return;
    }
    const retryInput: TeamCollabHandoffCreateInput = {
      ...pendingRunningOverride.input,
      interruptRunning: true,
    };
    void executeHandoffCreate(retryInput, pendingRunningOverride.targetLabel);
  }, [executeCrossHostTransfer, executeHandoffCreate, pendingRunningOverride, submittingHandoff]);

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
              testID={`handoff-annotation-card-${ann.annotationId}`}
              style={[
                styles.annotationCard,
                {
                  backgroundColor:
                    isOpen && ann.kind === "action_required"
                      ? withColorAlpha(theme.colors.statusDanger, 0.08)
                      : theme.colors.surface0,
                  borderColor: theme.colors.border,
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
            <AgentTextAssist
              theme={theme}
              fieldKind="handoff_annotation"
              value={activeDraft.body}
              onApply={(nextText) =>
                setActiveDraft((prev) => (prev ? { ...prev, body: nextText } : prev))
              }
              onOptimize={optimizeTextFn}
              actorMemberId={actingMemberId}
              resetKey={`${workspaceId}:${activeDraft.anchorType}:${activeDraft.anchorKey ?? ""}`}
              contextHints={{
                workspaceId,
                kind: activeDraft.kind,
                anchorType: activeDraft.anchorType,
                ...(activeDraft.anchorKey ? { anchorKey: activeDraft.anchorKey } : {}),
              }}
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
    !readOnlyLegacy &&
    !effectiveMigratedTo &&
    (effectivePendingTeam !== null || effectiveOwner === null);
  const canShowDispatchBtns =
    !effectiveMigratedTo && effectiveOwner !== null && effectivePendingTeam === null;

  const latestNoteText = latestEvent?.note ?? effectiveBrief?.note ?? null;
  const latestChecklist = latestEvent?.checklist ?? [];
  const suggestedReturn = detail?.suggestedReturnTarget ?? null;

  const isCrossHostSuggestedReturn = Boolean(
    suggestedReturn?.hostId && suggestedReturn.hostId.trim() !== localHostChoiceId,
  );

  let branchPlanText: string | null = null;
  if (preflightData?.branchPlan) {
    const bp: CrossHostBranchPlan = preflightData.branchPlan;
    if (bp.resolution === "create") {
      branchPlanText = t("handoffPanel.branchPlanCreate", { branch: bp.resolvedBranch });
    } else if (bp.resolution === "fast_forward") {
      branchPlanText = t("handoffPanel.branchPlanFastForward", { branch: bp.resolvedBranch });
    } else if (bp.resolution === "reuse_lineage") {
      branchPlanText = t("handoffPanel.branchPlanReuseLineage", { branch: bp.resolvedBranch });
    } else {
      branchPlanText = t("handoffPanel.branchPlanSuffix", {
        requested: bp.requestedBranch,
        resolved: bp.resolvedBranch,
      });
    }
  }

  let progressLabelText: string | null = null;
  let progressPct = 0;
  if (crossHostProgress) {
    if (typeof crossHostProgress.progress === "number") {
      progressPct = Math.max(0, Math.min(100, Math.round(crossHostProgress.progress * 100)));
    }
    switch (crossHostProgress.phase) {
      case "probing":
        progressLabelText = t("handoffPanel.progressPreparing");
        break;
      case "exporting":
        progressLabelText = t("handoffPanel.progressExporting");
        break;
      case "transferring_chunks":
        progressLabelText = t("handoffPanel.progressTransferringChunks", {
          current: (crossHostProgress.chunkIndex ?? 0) + 1,
          total: crossHostProgress.totalChunks ?? 1,
        });
        break;
      case "importing":
        progressLabelText = t("handoffPanel.progressImporting");
        break;
      case "reconciling":
        progressLabelText = t("handoffPanel.progressReconciling");
        break;
      case "committing_source":
        progressLabelText = t("handoffPanel.progressCommittingSource");
        break;
      case "refreshing":
        progressLabelText = t("handoffPanel.progressRefreshing");
        break;
      default:
        progressLabelText = t("handoffPanel.crossHostSubmittingAction");
        break;
    }
  }

  let submitButtonLabel = t("handoffPanel.forwardAction");
  if (isCrossHostMode) {
    submitButtonLabel = submittingHandoff
      ? t("handoffPanel.crossHostSubmittingAction")
      : t("handoffPanel.crossHostSubmitAction");
  } else if (submittingHandoff) {
    submitButtonLabel = t("handoffPanel.submittingHandoffAction");
  }

  let returnButtonLabel = "";
  if (suggestedReturn) {
    const targetText = formatSuggestedTargetLabel(suggestedReturn);
    if (submittingHandoff) {
      returnButtonLabel = t("handoffPanel.submittingHandoffAction");
    } else if (isCrossHostSuggestedReturn) {
      returnButtonLabel = t("handoffPanel.returnCrossHostAction", {
        host: suggestedReturn.hostLabel ?? suggestedReturn.hostId ?? "",
        target: targetText,
      });
    } else {
      returnButtonLabel = t("handoffPanel.returnToTargetAction", {
        target: targetText,
      });
    }
  }

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      <ScrollView
        style={styles.scrollFlex}
        contentContainerStyle={[styles.scrollContent, { padding: layout.compact ? 12 : 16 }]}
      >
        <View
          testID="handoff-panel-inner"
          style={[styles.contentInner, !layout.compact && styles.contentInnerDesktop]}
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

          {/* Migrated-Out Read-Only Banner */}
          {effectiveMigratedTo ? (
            <View
              style={[
                styles.sectionCard,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.statusWarning,
                },
              ]}
            >
              <View style={styles.runningGuardHeader}>
                <Icon name="ArrowUpRight" size={14} color={theme.colors.statusWarning} />
                <Text style={[styles.runningGuardTitle, { color: theme.colors.foreground }]}>
                  {t("handoffPanel.migratedBannerTitle", {
                    host: effectiveMigratedTo.targetHostLabel,
                  })}
                </Text>
              </View>

              <Text
                numberOfLines={2}
                style={[
                  styles.migratedMetaText,
                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                ]}
              >
                {t("handoffPanel.migratedBannerMeta", {
                  branch: effectiveMigratedTo.targetBranch,
                  workspaceId: effectiveMigratedTo.targetWorkspaceId,
                  commit: effectiveMigratedTo.targetCommitSha.slice(0, 7),
                })}
              </Text>

              <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
                {t("handoffPanel.migratedBannerDesc")}
              </Text>

              {unlockConfirmOpen ? (
                <View
                  style={[
                    styles.runningGuardCard,
                    {
                      backgroundColor: theme.colors.surface2,
                      borderColor: theme.colors.statusDanger,
                    },
                  ]}
                >
                  <Text style={[styles.runningGuardDesc, { color: theme.colors.foreground }]}>
                    {t("handoffPanel.migratedUnlockConfirmPrompt")}
                  </Text>
                  <View style={styles.rowActions}>
                    <ActionButton
                      label={t("handoffPanel.cancelAction")}
                      variant="ghost"
                      compactSize
                      disabled={unlockingBusy}
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() => setUnlockConfirmOpen(false)}
                    />
                    <ActionButton
                      label={
                        unlockingBusy
                          ? t("handoffPanel.migratedUnlockingAction")
                          : t("handoffPanel.migratedUnlockConfirmAction")
                      }
                      icon="Unlock"
                      variant="danger"
                      compactSize
                      disabled={unlockingBusy}
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() => void handleForceUnlock()}
                    />
                  </View>
                </View>
              ) : (
                <View style={styles.rowActions}>
                  <ActionButton
                    label={t("handoffPanel.migratedOpenTargetAction")}
                    icon="ExternalLink"
                    variant="primary"
                    compactSize
                    disabled={unlockingBusy}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() =>
                      handleOpenTargetWorkspace(
                        effectiveMigratedTo.targetHostId,
                        effectiveMigratedTo.targetWorkspaceId,
                      )
                    }
                  />
                  <ActionButton
                    label={t("handoffPanel.migratedForceUnlockAction")}
                    icon="Unlock"
                    variant="outline"
                    compactSize
                    disabled={unlockingBusy}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => setUnlockConfirmOpen(true)}
                  />
                </View>
              )}
            </View>
          ) : null}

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
                      claimingBusy
                        ? t("handoffPanel.claimingAction")
                        : t("handoffPanel.claimAction")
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
                    style={({ pressed }) => [
                      styles.timelineToggleBtn,
                      pressed && styles.pressedDim,
                    ]}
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
                              style={[
                                styles.timelineItem,
                                { borderLeftColor: theme.colors.border },
                              ]}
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
                        color={
                          item.done ? theme.colors.statusSuccess : theme.colors.foregroundMuted
                        }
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
          {!readOnlyLegacy && detail && effectiveMigratedTo ? (
            <View
              style={[
                styles.noticeCard,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="Lock" size={14} color={theme.colors.foregroundMuted} />
              <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
                {t("handoffPanel.migratedDisabledNotice")}
              </Text>
            </View>
          ) : null}

          {!readOnlyLegacy && detail && !effectiveMigratedTo ? (
            <View
              style={[
                styles.sectionCard,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("handoffPanel.actionBarTitle")}
              </Text>

              {/* Step 1: Target Kind Picker (Member / Team first) */}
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
                    {(isCrossHostMode && enabledMembers.length === 0) ||
                    targetHostHasNoEnabledMembers ? (
                      <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                        {t("handoffPanel.crossHostNoTargetMembers")}
                      </Text>
                    ) : null}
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
                              returnPrefillActiveRef.current = false;
                              setSelectedMemberId(member.id);
                              setHandoffFormError(null);
                              if (
                                canShowCrossHostSelector &&
                                selectedTargetHostId === localHostChoiceId &&
                                !localMemberIds.has(member.id)
                              ) {
                                const knownHosts = memberHostIdsMap.get(member.id);
                                const matchingRemote = knownHosts
                                  ? compatibleTargetHosts.filter((h) => knownHosts.has(h.hostId))
                                  : [];
                                if (matchingRemote.length === 1) {
                                  selectTargetHost(matchingRemote[0]!.hostId);
                                }
                              }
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
                    {selectedMemberMissingOnTargetHost ? (
                      <Text style={[styles.errorText, { color: theme.colors.statusWarning }]}>
                        {t("handoffPanel.crossHostSelectedMemberMissingOnHost", {
                          member: selectedMemberId.trim(),
                          host: isCrossHostMode
                            ? (selectedTargetHostInfo?.hostLabel ?? selectedTargetHostId)
                            : currentHostDisplayLabel,
                        })}
                      </Text>
                    ) : null}
                  </View>
                )}
              </View>

              {/* Step 2: Progressive-Enhancement Cross-Host Target Host Selector */}
              {canShowCrossHostSelector ? (
                <View style={styles.targetPickerStack}>
                  <Text style={[styles.subHeading, { color: theme.colors.foregroundMuted }]}>
                    {t("handoffPanel.targetHostLabel")}
                  </Text>
                  <View style={styles.chipsWrap}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: selectedTargetHostId === localHostChoiceId }}
                      disabled={submittingHandoff}
                      onPress={() => {
                        returnPrefillActiveRef.current = false;
                        selectTargetHost(localHostChoiceId);
                      }}
                      style={({ pressed }) => [
                        styles.selectorChip,
                        {
                          minHeight: layout.compact ? 36 : 28,
                          backgroundColor:
                            selectedTargetHostId === localHostChoiceId
                              ? theme.colors.surface2
                              : theme.colors.surface0,
                          borderColor:
                            selectedTargetHostId === localHostChoiceId
                              ? theme.colors.accent
                              : theme.colors.border,
                        },
                        pressed && styles.pressedDim,
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.selectorChipText,
                          {
                            color:
                              selectedTargetHostId === localHostChoiceId
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
                            fontWeight: selectedTargetHostId === localHostChoiceId ? "500" : "400",
                          },
                        ]}
                      >
                        {t("handoffPanel.targetHostCurrent", { host: currentHostDisplayLabel })}
                      </Text>
                    </Pressable>

                    {compatibleTargetHosts.map((hostOpt) => {
                      const selected = selectedTargetHostId === hostOpt.hostId;
                      return (
                        <Pressable
                          key={hostOpt.hostId}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          disabled={submittingHandoff}
                          onPress={() => {
                            returnPrefillActiveRef.current = false;
                            selectTargetHost(hostOpt.hostId);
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
                            {hostOpt.hostLabel}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {/* Cross-Host Main Checkout Hint */}
              {isCrossHostMode && sourceProbe?.isMainCheckout ? (
                <View
                  style={[
                    styles.crossHostInfoBox,
                    {
                      backgroundColor: theme.colors.surface2,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.noticeText, { color: theme.colors.foregroundMuted }]}>
                    {t("handoffPanel.crossHostMainCheckoutHint")}
                  </Text>
                </View>
              ) : null}

              {/* Cross-Host Target Project, Clone Path & Branch Plan */}
              {isCrossHostMode ? (
                <View style={styles.crossHostConfigStack}>
                  {preflightLoading && !preflightData ? (
                    <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                      {t("handoffPanel.crossHostPreflightLoading")}
                    </Text>
                  ) : null}

                  {preflightError ? (
                    <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                      {t("handoffPanel.crossHostPreflightFailed", { error: preflightError })}
                    </Text>
                  ) : null}

                  {preflightData && preflightData.ok ? (
                    <>
                      <View style={styles.targetPickerStack}>
                        <Text style={[styles.subHeading, { color: theme.colors.foregroundMuted }]}>
                          {t("handoffPanel.targetProjectLabel")}
                        </Text>
                        <View style={styles.chipsWrap}>
                          {preflightData.matchedProjects.map((proj) => {
                            const selected =
                              targetMode === "existing_project" &&
                              selectedTargetProjectId === proj.projectId;
                            const matchTag =
                              proj.matchKind === "exact"
                                ? t("handoffPanel.targetProjectMatchExact")
                                : t("handoffPanel.targetProjectMatchMatched");
                            return (
                              <Pressable
                                key={proj.projectId}
                                accessibilityRole="button"
                                accessibilityState={{ selected }}
                                disabled={submittingHandoff}
                                onPress={() => {
                                  setTargetMode("existing_project");
                                  setSelectedTargetProjectId(proj.projectId);
                                  setHandoffFormError(null);
                                }}
                                style={({ pressed }) => [
                                  styles.selectorChip,
                                  {
                                    minHeight: layout.compact ? 36 : 28,
                                    backgroundColor: selected
                                      ? theme.colors.surface2
                                      : theme.colors.surface0,
                                    borderColor: selected
                                      ? theme.colors.accent
                                      : theme.colors.border,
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
                                  {proj.projectName} · {matchTag}
                                </Text>
                              </Pressable>
                            );
                          })}

                          <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ selected: targetMode === "new_project" }}
                            disabled={submittingHandoff}
                            onPress={() => {
                              setTargetMode("new_project");
                              setHandoffFormError(null);
                            }}
                            style={({ pressed }) => [
                              styles.selectorChip,
                              {
                                minHeight: layout.compact ? 36 : 28,
                                backgroundColor:
                                  targetMode === "new_project"
                                    ? theme.colors.surface2
                                    : theme.colors.surface0,
                                borderColor:
                                  targetMode === "new_project"
                                    ? theme.colors.accent
                                    : theme.colors.border,
                              },
                              pressed && styles.pressedDim,
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.selectorChipText,
                                {
                                  color:
                                    targetMode === "new_project"
                                      ? theme.colors.foreground
                                      : theme.colors.foregroundMuted,
                                  fontWeight: targetMode === "new_project" ? "500" : "400",
                                },
                              ]}
                            >
                              {t("handoffPanel.targetProjectNewOption")}
                            </Text>
                          </Pressable>
                        </View>
                      </View>

                      {targetMode === "new_project" ? (
                        <View style={styles.targetPickerStack}>
                          <Text
                            style={[styles.subHeading, { color: theme.colors.foregroundMuted }]}
                          >
                            {t("handoffPanel.newProjectPathLabel")}
                          </Text>
                          <TextInput
                            value={newProjectPathDraft}
                            onChangeText={(text) => {
                              setNewProjectPathDraft(text);
                              if (handoffFormError) setHandoffFormError(null);
                            }}
                            autoCapitalize="none"
                            autoCorrect={false}
                            placeholder={t("handoffPanel.newProjectPathPlaceholder")}
                            placeholderTextColor={theme.colors.foregroundMuted}
                            editable={!submittingHandoff}
                            style={[
                              styles.singleLineInput,
                              {
                                color: theme.colors.foreground,
                                backgroundColor: theme.colors.surface0,
                                borderColor: preflightData.newProjectPathConflict
                                  ? theme.colors.statusWarning
                                  : theme.colors.border,
                                fontFamily: mono,
                              },
                            ]}
                          />
                          {preflightData.newProjectPathConflict ? (
                            <Text style={[styles.errorText, { color: theme.colors.statusWarning }]}>
                              {t("handoffPanel.crossHostPathConflictWarn")}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}

                      {branchPlanText ? (
                        <View
                          style={[
                            styles.branchPlanCard,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={[styles.subHeading, { color: theme.colors.foregroundMuted }]}
                          >
                            {t("handoffPanel.branchPlanLabel")}
                          </Text>
                          <Text
                            style={[
                              styles.branchPlanText,
                              { color: theme.colors.foreground, fontFamily: mono },
                            ]}
                          >
                            {branchPlanText}
                          </Text>
                        </View>
                      ) : null}
                    </>
                  ) : null}
                </View>
              ) : null}

              <View style={styles.sectionHeaderRow}>
                <Text style={[styles.subHeading, { color: theme.colors.foregroundMuted }]}>
                  {t("handoffPanel.noteSectionLabel")}
                </Text>
                {autoNoteDraft ? (
                  <ActionButton
                    label={t("handoffPanel.fillDraftAction")}
                    variant="ghost"
                    compactSize
                    disabled={submittingHandoff}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() => {
                      noteTouchedRef.current = true;
                      setHandoffNote(autoNoteDraft);
                      if (handoffFormError) setHandoffFormError(null);
                    }}
                  />
                ) : null}
              </View>
              <AgentTextAssist
                theme={theme}
                fieldKind="handoff_note"
                value={handoffNote}
                onApply={(nextText) => {
                  noteTouchedRef.current = true;
                  setHandoffNote(nextText);
                  if (handoffFormError) setHandoffFormError(null);
                }}
                onOptimize={optimizeTextFn}
                actorMemberId={actingMemberId}
                resetKey={`${workspaceId}:${noteResetNonce}`}
                contextHints={{
                  workspaceId,
                  targetKind,
                  ...(effectiveBrief?.branch ? { branch: effectiveBrief.branch } : {}),
                }}
                disabled={submittingHandoff}
              />
              <TextInput
                value={handoffNote}
                onChangeText={(text) => {
                  noteTouchedRef.current = true;
                  setHandoffNote(text);
                  if (handoffFormError) setHandoffFormError(null);
                }}
                placeholder={t("handoffPanel.noteInputPlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                maxLength={2000}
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

              {/* Cross-Host Options & Progress */}
              {isCrossHostMode ? (
                <View style={styles.crossHostOptionsStack}>
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: archiveSource, disabled: submittingHandoff }}
                    disabled={submittingHandoff}
                    onPress={() => setArchiveSource((prev) => !prev)}
                    style={({ pressed }) => [
                      styles.toggleRow,
                      { minHeight: layout.compact ? 40 : 32 },
                      pressed && styles.pressedDim,
                    ]}
                  >
                    <Icon
                      name={archiveSource ? "CheckSquare" : "Square"}
                      size={16}
                      color={archiveSource ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text style={[styles.toggleLabel, { color: theme.colors.foreground }]}>
                      {t("handoffPanel.optionArchiveSource")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: carryoverAgents, disabled: submittingHandoff }}
                    disabled={submittingHandoff}
                    onPress={() => setCarryoverAgents((prev) => !prev)}
                    style={({ pressed }) => [
                      styles.toggleRow,
                      { minHeight: layout.compact ? 40 : 32 },
                      pressed && styles.pressedDim,
                    ]}
                  >
                    <Icon
                      name={carryoverAgents ? "CheckSquare" : "Square"}
                      size={16}
                      color={carryoverAgents ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text style={[styles.toggleLabel, { color: theme.colors.foreground }]}>
                      {t("handoffPanel.optionCarryoverAgents")}
                    </Text>
                  </Pressable>

                  {carryoverAgents && (sourceProbe?.workspaceAgents?.length ?? 0) > 0 ? (
                    <Text
                      style={[styles.migratedMetaText, { color: theme.colors.foregroundMuted }]}
                    >
                      {t("handoffPanel.carryoverAgentsSummary", {
                        count: sourceProbe!.workspaceAgents!.length,
                        primary: sourceProbe!.workspaceAgents![0]!.model
                          ? `${sourceProbe!.workspaceAgents![0]!.provider}/${sourceProbe!.workspaceAgents![0]!.model}`
                          : sourceProbe!.workspaceAgents![0]!.provider,
                      })}
                    </Text>
                  ) : null}

                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: autoLaunchAgent, disabled: submittingHandoff }}
                    disabled={submittingHandoff}
                    onPress={() => setAutoLaunchAgent((prev) => !prev)}
                    style={({ pressed }) => [
                      styles.toggleRow,
                      { minHeight: layout.compact ? 40 : 32 },
                      pressed && styles.pressedDim,
                    ]}
                  >
                    <Icon
                      name={autoLaunchAgent ? "CheckSquare" : "Square"}
                      size={16}
                      color={autoLaunchAgent ? theme.colors.accent : theme.colors.foregroundMuted}
                    />
                    <Text style={[styles.toggleLabel, { color: theme.colors.foreground }]}>
                      {t("handoffPanel.optionAutoLaunchAgent")}
                    </Text>
                  </Pressable>

                  {progressLabelText ? (
                    <View
                      style={[
                        styles.progressBox,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View style={styles.progressHeaderRow}>
                        <Text style={[styles.progressLabel, { color: theme.colors.foreground }]}>
                          {progressLabelText}
                        </Text>
                        <Text
                          style={[
                            styles.progressPctText,
                            { color: theme.colors.foregroundMuted, fontFamily: mono },
                          ]}
                        >
                          {progressPct}%
                        </Text>
                      </View>
                      <View
                        style={[styles.progressTrack, { backgroundColor: theme.colors.surface2 }]}
                      >
                        <View
                          style={[
                            styles.progressFill,
                            {
                              backgroundColor: theme.colors.accent,
                              width: `${progressPct}%`,
                            },
                          ]}
                        />
                      </View>
                    </View>
                  ) : null}
                </View>
              ) : null}

              {crossHostSuccessResult ? (
                <View
                  style={[
                    styles.runningGuardCard,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.statusSuccess,
                    },
                  ]}
                >
                  <View style={styles.runningGuardHeader}>
                    <Icon name="Check" size={14} color={theme.colors.statusSuccess} />
                    <Text style={[styles.runningGuardTitle, { color: theme.colors.foreground }]}>
                      {t("handoffPanel.crossHostSuccessTitle", {
                        host: crossHostSuccessResult.targetHostLabel,
                        branch: crossHostSuccessResult.targetBranch,
                      })}
                    </Text>
                  </View>
                  <Text style={[styles.runningGuardDesc, { color: theme.colors.foregroundMuted }]}>
                    {t("handoffPanel.crossHostSuccessHint")}
                  </Text>
                  {(crossHostSuccessResult.launchedAgentIds?.length ?? 0) > 0 && (
                    <Text
                      style={[styles.migratedMetaText, { color: theme.colors.foregroundMuted }]}
                    >
                      {t("handoffPanel.crossHostAgentsCreated", {
                        count: crossHostSuccessResult.launchedAgentIds!.length,
                        provider: crossHostSuccessResult.launchedAgentProvider ?? "default",
                      })}
                    </Text>
                  )}
                  {(crossHostSuccessResult.launchedAgentIds?.length ?? 0) === 0 &&
                    (crossHostSuccessResult.reusedAgentIds?.length ?? 0) > 0 && (
                      <Text
                        style={[styles.migratedMetaText, { color: theme.colors.foregroundMuted }]}
                      >
                        {t("handoffPanel.crossHostAgentsReused", {
                          count: crossHostSuccessResult.reusedAgentIds!.length,
                          provider: crossHostSuccessResult.launchedAgentProvider ?? "default",
                        })}
                      </Text>
                    )}
                  {(crossHostSuccessResult.launchedAgentIds?.length ?? 0) === 0 &&
                    (crossHostSuccessResult.reusedAgentIds?.length ?? 0) === 0 &&
                    Boolean(crossHostSuccessResult.launchedAgentId) && (
                      <Text
                        style={[styles.migratedMetaText, { color: theme.colors.foregroundMuted }]}
                      >
                        {t("handoffPanel.crossHostAgentsCreated", {
                          count: 1,
                          provider: crossHostSuccessResult.launchedAgentProvider ?? "default",
                        })}
                      </Text>
                    )}
                  {crossHostSuccessResult.launchAgentWarning ? (
                    <Text style={[styles.migratedMetaText, { color: theme.colors.statusWarning }]}>
                      {crossHostSuccessResult.launchAgentWarning}
                    </Text>
                  ) : null}
                  <View style={styles.rowActions}>
                    <ActionButton
                      label={t("handoffPanel.migratedOpenTargetAction")}
                      icon="ExternalLink"
                      variant="primary"
                      compactSize
                      theme={theme}
                      compactLayout={layout.compact}
                      onPress={() =>
                        handleOpenTargetWorkspace(
                          crossHostSuccessResult.targetHostId,
                          crossHostSuccessResult.targetWorkspaceId,
                        )
                      }
                    />
                  </View>
                </View>
              ) : null}

              {handoffFormError ? (
                <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                  {handoffFormError}
                </Text>
              ) : null}

              {/* Dual Routing Actions: Return to Previous vs Forward / Cross-Host Transfer */}
              <View style={styles.rowActions}>
                {suggestedReturn ? (
                  <ActionButton
                    label={returnButtonLabel}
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
                  label={submitButtonLabel}
                  icon="ArrowRightLeft"
                  variant="primary"
                  compactSize
                  disabled={submittingHandoff || (isCrossHostMode && preflightLoading)}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={handleForwardHandoff}
                />
              </View>
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
});

export function HandoffWorkspacePanelHost({
  workspaceId,
  host,
  navigation,
  theme,
  layout,
  tab,
}: PluginWorkspacePanelProps) {
  return (
    <HandoffPanel
      key={workspaceId}
      workspaceId={workspaceId}
      hostId={host?.id ?? null}
      navigation={navigation}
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
  navigation,
  theme,
  layout,
  tab,
}: PluginFilePanelProps) {
  return (
    <HandoffPanel
      key={`${workspaceId}:${file.path}`}
      workspaceId={workspaceId}
      hostId={host?.id ?? null}
      navigation={navigation}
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
    paddingBottom: 24,
  },
  contentInner: {
    width: "100%",
    gap: 12,
  },
  contentInnerDesktop: {
    maxWidth: 880,
    alignSelf: "center",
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
  migratedMetaText: {
    fontSize: 11,
    lineHeight: 16,
  },
  crossHostInfoBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
  },
  crossHostConfigStack: {
    gap: 12,
  },
  branchPlanCard: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    gap: 4,
  },
  branchPlanText: {
    fontSize: 12,
    lineHeight: 18,
  },
  crossHostOptionsStack: {
    gap: 4,
  },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  toggleLabel: {
    fontSize: 12,
    lineHeight: 18,
    flex: 1,
  },
  progressBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    gap: 8,
    marginTop: 4,
  },
  progressHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  progressLabel: {
    fontSize: 12,
    fontWeight: "500",
    flex: 1,
  },
  progressPctText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  progressTrack: {
    height: 4,
    borderRadius: 999,
    overflow: "hidden",
  },
  progressFill: {
    height: 4,
    borderRadius: 999,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
