import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type {
  BotGraphTopologyBotNode,
  BotGraphTopologyPayload,
  BotGraphTopologyTaskNode,
  CommandCenterErrorCode,
} from "../shared/contracts.js";
import { ensureContrastColor, pickReadableForeground, withColorAlpha } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import { getBotTaskStatusLabelKey } from "./bot-task-timeline-card.js";
import { getTeamCollabHostEntry, openHostBotWorkbench } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

const KNOWN_ERROR_CODE_KEYS: Readonly<
  Record<
    CommandCenterErrorCode,
    | "botGraph.errConflictStaleVersion"
    | "botGraph.errConflictAlreadySettled"
    | "botGraph.errConflictIdempotencyMismatch"
    | "botGraph.errPermissionDenied"
    | "botGraph.errInvalidTargetBot"
    | "botGraph.errInvalidIconKey"
    | "botGraph.errNotFound"
  >
> = Object.freeze({
  CONFLICT_STALE_VERSION: "botGraph.errConflictStaleVersion",
  CONFLICT_ALREADY_SETTLED: "botGraph.errConflictAlreadySettled",
  CONFLICT_IDEMPOTENCY_MISMATCH: "botGraph.errConflictIdempotencyMismatch",
  PERMISSION_DENIED: "botGraph.errPermissionDenied",
  INVALID_TARGET_BOT: "botGraph.errInvalidTargetBot",
  INVALID_ICON_KEY: "botGraph.errInvalidIconKey",
  NOT_FOUND: "botGraph.errNotFound",
});

function extractCommandCenterErrorCode(err: unknown): CommandCenterErrorCode | null {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && Object.hasOwn(KNOWN_ERROR_CODE_KEYS, code)) {
      return code as CommandCenterErrorCode;
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === "string" && Object.hasOwn(KNOWN_ERROR_CODE_KEYS, causeCode)) {
        return causeCode as CommandCenterErrorCode;
      }
    }
  }
  const message = err instanceof Error ? err.message : String(err ?? "");
  const codes = Object.keys(KNOWN_ERROR_CODE_KEYS) as CommandCenterErrorCode[];
  return codes.find((code) => message.includes(code)) ?? null;
}

function resolveCommandCenterErrorMessageKey(err: unknown): string | null {
  const code = extractCommandCenterErrorCode(err);
  return code ? KNOWN_ERROR_CODE_KEYS[code] : null;
}

let blockedIdempotencyCounter = 0;
function createCommandCenterIdempotencyKey(prefix: string): string {
  blockedIdempotencyCounter += 1;
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    try {
      return `${prefix}_${cryptoApi.randomUUID()}`.slice(0, 128);
    } catch {
      // Fallback to monotonic key below
    }
  }
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${ts}_${blockedIdempotencyCounter}_${rand}`.slice(0, 128);
}

export interface PendingBlockedRetryEntry {
  readonly hostId: string;
  readonly actorMemberId: string;
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly title: string;
  readonly originalOwnerBotId: string;
  readonly targetOwnerBotId: string;
  readonly retainedBlockedReason: string | null;
  readonly note: string;
  readonly errorMsg: string;
  readonly parentTaskCompleted: boolean;
  readonly drawerBotId: string;
  readonly observedPending: boolean;
  readonly createdAtGeneratedAt: string | null;
}

export interface DispatchedBlockedThreadEntry {
  readonly hostId: string;
  readonly actorMemberId: string;
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly title: string;
  readonly botId: string;
  readonly botName: string;
  readonly threadId: string;
  readonly drawerBotId: string;
  readonly dispatchedAtGeneratedAt: string | null;
  readonly observedNonBlocked: boolean;
}

interface BlockedHostBotOption {
  readonly botId: string;
  readonly name: string;
  readonly shortName: string | null;
  readonly scope: "personal" | "team";
  readonly canEdit: boolean | null;
}

const MAX_NOTE_INPUT_LENGTH = 1000;
const MAX_RPC_NOTE_UTF16_LENGTH = 2000;

export function makeBlockedEntryKey(hostId: string, actorMemberId: string, taskId: string): string {
  return `${hostId}\0${actorMemberId}\0${taskId}`;
}

/**
 * Truncate to at most `maxUnits` UTF-16 code units without splitting a surrogate pair.
 */
export function truncateUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) {
    return text;
  }
  if (maxUnits <= 0) {
    return "";
  }
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export function buildBlockedDispatchPromptNote(params: {
  blockedReason: string | null | undefined;
  note: string | null | undefined;
}): string | undefined {
  const parts: string[] = [];
  const reason = params.blockedReason?.trim();
  const userNote = params.note?.trim();
  if (reason) {
    parts.push(`Original blocked reason: ${reason}`);
  }
  if (userNote) {
    parts.push(`User note: ${userNote}`);
  }
  if (parts.length === 0) return undefined;
  return truncateUtf16Safe(parts.join("\n"), MAX_RPC_NOTE_UTF16_LENGTH);
}

function isNewerTopologySnapshot(
  currentGeneratedAt: string | null | undefined,
  previousGeneratedAt: string | null | undefined,
): boolean {
  if (!currentGeneratedAt || !previousGeneratedAt) return false;
  const curMs = Date.parse(currentGeneratedAt);
  const prevMs = Date.parse(previousGeneratedAt);
  if (!Number.isFinite(curMs) || !Number.isFinite(prevMs)) {
    return currentGeneratedAt > previousGeneratedAt;
  }
  return curMs > prevMs;
}

export function reconcileBlockedPendingRetries(
  prev: Record<string, PendingBlockedRetryEntry>,
  params: {
    hostId: string;
    actorMemberId: string | null;
    topology: BotGraphTopologyPayload | null;
  },
): Record<string, PendingBlockedRetryEntry> {
  const actor = params.actorMemberId?.trim() ?? "";
  if (!params.hostId || !actor || !params.topology || params.topology.hostId !== params.hostId) {
    return prev;
  }
  const taskById = new Map((params.topology.tasks ?? []).map((tk) => [tk.taskId, tk]));
  const tasksTruncated = params.topology.truncated?.tasks === true;
  let changed = false;
  const next: Record<string, PendingBlockedRetryEntry> = {};

  for (const [key, entry] of Object.entries(prev)) {
    if (entry.hostId !== params.hostId || entry.actorMemberId !== actor) {
      next[key] = entry;
      continue;
    }
    const tk = taskById.get(entry.taskId);
    if (tk) {
      if (tk.status === "pending") {
        if (!entry.observedPending) {
          changed = true;
          next[key] = { ...entry, observedPending: true };
        } else {
          next[key] = entry;
        }
      } else {
        if (
          !entry.observedPending &&
          entry.createdAtGeneratedAt &&
          !isNewerTopologySnapshot(params.topology.generatedAt, entry.createdAtGeneratedAt)
        ) {
          next[key] = entry;
          continue;
        }
        // Externally transitioned out of pending (in_progress / done / cancelled / blocked / etc.)
        changed = true;
      }
      continue;
    }
    if (entry.observedPending && !tasksTruncated) {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? next : prev;
}

export function reconcileDispatchedBlockedThreads(
  prev: Record<string, DispatchedBlockedThreadEntry>,
  params: {
    hostId: string;
    actorMemberId: string | null;
    topology: BotGraphTopologyPayload | null;
  },
): Record<string, DispatchedBlockedThreadEntry> {
  const actor = params.actorMemberId?.trim() ?? "";
  if (!params.hostId || !actor || !params.topology || params.topology.hostId !== params.hostId) {
    return prev;
  }
  const taskById = new Map((params.topology.tasks ?? []).map((tk) => [tk.taskId, tk]));
  let changed = false;
  const next: Record<string, DispatchedBlockedThreadEntry> = {};

  for (const [key, entry] of Object.entries(prev)) {
    if (entry.hostId !== params.hostId || entry.actorMemberId !== actor) {
      next[key] = entry;
      continue;
    }
    const tk = taskById.get(entry.taskId);
    if (!tk || tk.status !== "blocked") {
      if (!entry.observedNonBlocked) {
        changed = true;
        next[key] = { ...entry, observedNonBlocked: true };
      } else {
        next[key] = entry;
      }
      continue;
    }
    // Task is currently status === "blocked": invalidate if it previously left blocked
    // or if this snapshot is strictly newer than the dispatch snapshot.
    if (
      entry.observedNonBlocked ||
      isNewerTopologySnapshot(params.topology.generatedAt, entry.dispatchedAtGeneratedAt)
    ) {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? next : prev;
}

export interface BotGraphBlockedDrawerBodyProps {
  bot: BotGraphTopologyBotNode;
  focusRootTaskId?: string | null;
  hostId: string;
  actorMemberId: string | null;
  topology: BotGraphTopologyPayload | null;
  theme: PluginHostProps["theme"];
  compactTouch?: boolean;
  pendingBlockedRetries: Record<string, PendingBlockedRetryEntry>;
  onChangePendingBlockedRetries: React.Dispatch<
    React.SetStateAction<Record<string, PendingBlockedRetryEntry>>
  >;
  dispatchedBlockedThreads: Record<string, DispatchedBlockedThreadEntry>;
  onChangeDispatchedBlockedThreads: React.Dispatch<
    React.SetStateAction<Record<string, DispatchedBlockedThreadEntry>>
  >;
  resolveBotName(targetBotId: string): string | undefined;
  onOpenTaskFlow(rootTaskId: string | readonly string[], taskId?: string | null): void;
  onTaskMutated(): void;
  onToast?(toast: { tone: "ok" | "warn" | "bad"; message: string }): void;
}

export function BotGraphBlockedDrawerBody({
  bot,
  focusRootTaskId,
  hostId,
  actorMemberId,
  topology,
  theme,
  compactTouch = false,
  pendingBlockedRetries,
  onChangePendingBlockedRetries,
  dispatchedBlockedThreads,
  onChangeDispatchedBlockedThreads,
  resolveBotName,
  onOpenTaskFlow,
  onTaskMutated,
  onToast,
}: BotGraphBlockedDrawerBodyProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();

  const activeActor = actorMemberId?.trim() ?? "";
  const focusRootId = focusRootTaskId?.trim() || null;
  const blockedActorKey = `${hostId}\0${activeActor}`;
  const blockedContextKey = `${blockedActorKey}\0${bot.botId}\0${focusRootId ?? ""}`;

  const [blockedShowAllForBot, setBlockedShowAllForBot] = useState(false);
  const [blockedHostBotsState, setBlockedHostBotsState] = useState<{
    key: string;
    status: "idle" | "loading" | "ready" | "error";
    items: BlockedHostBotOption[];
  }>({ key: "", status: "idle", items: [] });
  const [blockedOwnerPermState, setBlockedOwnerPermState] = useState<{
    key: string;
    ownerCanEditById: Record<string, boolean>;
    taskCanEditOverrideById: Record<string, boolean>;
    reasonById: Record<string, string | null>;
  }>({ key: "", ownerCanEditById: {}, taskCanEditOverrideById: {}, reasonById: {} });
  const [blockedActionPanel, setBlockedActionPanel] = useState<{
    taskId: string;
    mode: "handoff" | "confirm_cancel";
  } | null>(null);
  const [handoffTargetBotId, setHandoffTargetBotId] = useState("");
  const [handoffNote, setHandoffNote] = useState("");
  const [blockedMutatingTaskId, setBlockedMutatingTaskId] = useState<string | null>(null);
  const [blockedInlineErrors, setBlockedInlineErrors] = useState<Record<string, string>>({});
  const [replyDraftByThreadId, setReplyDraftByThreadId] = useState<Record<string, string>>({});
  const [replyTargetByThreadId, setReplyTargetByThreadId] = useState<Record<string, string>>({});
  const [replyBusyByThreadId, setReplyBusyByThreadId] = useState<Record<string, boolean>>({});
  const [replyErrorByThreadId, setReplyErrorByThreadId] = useState<Record<string, string>>({});
  const [settledThreadIds, setSettledThreadIds] = useState<Record<string, boolean>>({});
  const inFlightReplyThreadsRef = useRef<Set<string>>(new Set());
  const replyIdempRef = useRef<Record<string, { sig: string; key: string }>>({});

  const mountedRef = useRef(true);
  const blockedBotsSeqRef = useRef(0);
  const blockedPermSeqRef = useRef(0);
  const blockedActorKeyRef = useRef(blockedActorKey);
  blockedActorKeyRef.current = blockedActorKey;
  const prevActorKeyRef = useRef(blockedActorKey);
  const prevContextKeyRef = useRef(blockedContextKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevActorKeyRef.current !== blockedActorKey) {
      prevActorKeyRef.current = blockedActorKey;
      setBlockedMutatingTaskId(null);
      setBlockedActionPanel(null);
      setHandoffTargetBotId("");
      setHandoffNote("");
      setBlockedInlineErrors({});
      setReplyDraftByThreadId({});
      setReplyTargetByThreadId({});
      setReplyBusyByThreadId({});
      setReplyErrorByThreadId({});
      setSettledThreadIds({});
      inFlightReplyThreadsRef.current.clear();
      replyIdempRef.current = {};
    }
    if (prevContextKeyRef.current !== blockedContextKey) {
      prevContextKeyRef.current = blockedContextKey;
      setBlockedShowAllForBot(false);
      setBlockedActionPanel(null);
      setHandoffTargetBotId("");
      setHandoffNote("");
    }
  }, [blockedActorKey, blockedContextKey]);

  const activeHostEntry = hostId ? getTeamCollabHostEntry(hostId) : null;

  // Step 1: Load host bot list first (tracks loading/ready/error to prevent double getBotTask prefetch).
  useEffect(() => {
    const seq = ++blockedBotsSeqRef.current;
    if (!hostId || !activeActor) {
      setBlockedHostBotsState({ key: blockedActorKey, status: "ready", items: [] });
      return;
    }
    const hostEntry = getTeamCollabHostEntry(hostId);
    if (!hostEntry?.listBots) {
      setBlockedHostBotsState({ key: blockedActorKey, status: "ready", items: [] });
      return;
    }
    setBlockedHostBotsState({ key: blockedActorKey, status: "loading", items: [] });
    void hostEntry
      .listBots({ actorMemberId: activeActor })
      .then((res) => {
        if (!mountedRef.current || seq !== blockedBotsSeqRef.current) return;
        const items: BlockedHostBotOption[] = res.bots.map((item) => ({
          botId: item.bot.id,
          name: item.bot.name,
          shortName: item.bot.shortName ?? null,
          scope: item.bot.scope,
          canEdit: Boolean(item.canEdit),
        }));
        setBlockedHostBotsState({ key: blockedActorKey, status: "ready", items });
      })
      .catch(() => {
        if (!mountedRef.current || seq !== blockedBotsSeqRef.current) return;
        setBlockedHostBotsState({ key: blockedActorKey, status: "error", items: [] });
      });
  }, [hostId, activeActor, blockedActorKey]);

  const isHostBotsSettled =
    blockedHostBotsState.key === blockedActorKey &&
    (blockedHostBotsState.status === "ready" || blockedHostBotsState.status === "error");
  const activeHostBotsStatus =
    blockedHostBotsState.key === blockedActorKey ? blockedHostBotsState.status : "loading";
  const activeHostBots =
    blockedHostBotsState.key === blockedActorKey ? blockedHostBotsState.items : [];
  const activeHostBotById = new Map<string, BlockedHostBotOption>(
    activeHostBots.map((item) => [item.botId, item]),
  );

  // Build deduplicated ownerBotId sample pairs prioritized by currently visible blocked tasks.
  // Sampling 1 representative task per unique ownerBotId derives true server canMemberWriteBot
  // without starving tasks past a fixed count cap.
  const allTopoTasks = topology?.tasks ?? [];
  const samplePairs: Array<{ ownerBotId: string; taskId: string }> = [];
  const seenSampleOwnerIds = new Set<string>();
  const addSampleTask = (ownerBotId: string, taskId: string) => {
    if (!ownerBotId || !taskId || seenSampleOwnerIds.has(ownerBotId)) return;
    seenSampleOwnerIds.add(ownerBotId);
    samplePairs.push({ ownerBotId, taskId });
  };
  if (focusRootId) {
    for (const tk of allTopoTasks) {
      if (tk.rootTaskId === focusRootId && tk.status === "blocked") {
        addSampleTask(tk.ownerBotId, tk.taskId);
      }
    }
  }
  for (const tk of allTopoTasks) {
    if (tk.ownerBotId === bot.botId && tk.status === "blocked") {
      addSampleTask(tk.ownerBotId, tk.taskId);
    }
  }
  for (const entry of Object.values(pendingBlockedRetries)) {
    if (entry.hostId === hostId && entry.actorMemberId === activeActor) {
      addSampleTask(entry.targetOwnerBotId, entry.taskId);
    }
  }
  for (const tk of allTopoTasks) {
    addSampleTask(tk.ownerBotId, tk.taskId);
  }
  const samplePairsKey = samplePairs.map((p) => `${p.ownerBotId}:${p.taskId}`).join(",");

  // Step 2: Only after listBots settles, sample 1 getBotTask per unique ownerBotId whose write permission is unconfirmed.
  useEffect(() => {
    const seq = ++blockedPermSeqRef.current;
    if (!isHostBotsSettled || !hostId || !activeActor || !samplePairsKey) {
      return;
    }
    const hostEntry = getTeamCollabHostEntry(hostId);
    if (!hostEntry?.getBotTask) {
      return;
    }
    const hostBotMap = new Map<string, BlockedHostBotOption>(
      (blockedHostBotsState.key === blockedActorKey && blockedHostBotsState.status === "ready"
        ? blockedHostBotsState.items
        : []
      ).map((item) => [item.botId, item]),
    );
    const parsedPairs = samplePairsKey
      .split(",")
      .filter(Boolean)
      .map((raw) => {
        const idx = raw.indexOf(":");
        return { ownerBotId: raw.slice(0, idx), taskId: raw.slice(idx + 1) };
      });
    const toFetch = parsedPairs.filter((pair) => hostBotMap.get(pair.ownerBotId)?.canEdit !== true);
    if (toFetch.length === 0) {
      return;
    }
    void Promise.all(
      toFetch.map(async (pair) => {
        try {
          const res = await hostEntry.getBotTask!({
            actorMemberId: activeActor,
            taskId: pair.taskId,
          });
          return {
            ownerBotId: pair.ownerBotId,
            taskId: pair.taskId,
            canEdit: Boolean(res.found && res.canEdit),
            blockedReason: res.found && res.detail ? (res.detail.task.blockedReason ?? null) : null,
          };
        } catch {
          return {
            ownerBotId: pair.ownerBotId,
            taskId: pair.taskId,
            canEdit: false,
            blockedReason: null,
          };
        }
      }),
    ).then((results) => {
      if (!mountedRef.current || seq !== blockedPermSeqRef.current) return;
      setBlockedOwnerPermState((prev) => {
        const baseOwners = prev.key === blockedActorKey ? { ...prev.ownerCanEditById } : {};
        const baseOverrides =
          prev.key === blockedActorKey ? { ...prev.taskCanEditOverrideById } : {};
        const baseReasons = prev.key === blockedActorKey ? { ...prev.reasonById } : {};
        results.forEach((r) => {
          baseOwners[r.ownerBotId] = r.canEdit;
          baseOverrides[r.taskId] = r.canEdit;
          if (r.blockedReason !== null) {
            baseReasons[r.taskId] = r.blockedReason;
          }
        });
        return {
          key: blockedActorKey,
          ownerCanEditById: baseOwners,
          taskCanEditOverrideById: baseOverrides,
          reasonById: baseReasons,
        };
      });
    });
  }, [
    isHostBotsSettled,
    hostId,
    activeActor,
    blockedActorKey,
    samplePairsKey,
    blockedHostBotsState,
  ]);

  const activeOwnerPermById =
    blockedOwnerPermState.key === blockedActorKey ? blockedOwnerPermState.ownerCanEditById : {};
  const activeTaskPermOverrideById =
    blockedOwnerPermState.key === blockedActorKey
      ? blockedOwnerPermState.taskCanEditOverrideById
      : {};
  const activeTaskReasonById =
    blockedOwnerPermState.key === blockedActorKey ? blockedOwnerPermState.reasonById : {};

  const rootChoices = topology?.rootTaskChoices ?? [];
  const rootChoiceById = new Map(rootChoices.map((rc) => [rc.rootTaskId, rc]));
  const canMutateTask = Boolean(activeActor && activeHostEntry?.updateBotTask);
  const canDispatchTask = Boolean(canMutateTask && activeHostEntry?.dispatchBotTask);

  const resolveOwnerCanEdit = (ownerBotId: string): boolean => {
    if (!canMutateTask) return false;
    const sampled = activeOwnerPermById[ownerBotId];
    if (sampled !== undefined) return sampled;
    if (activeHostBotsStatus === "ready" && activeHostBotById.get(ownerBotId)?.canEdit === true) {
      return true;
    }
    return false;
  };

  const resolveBlockedTaskCanEdit = (tk: BotGraphTopologyTaskNode): boolean => {
    if (!canMutateTask) return false;
    const override = activeTaskPermOverrideById[tk.taskId];
    if (override !== undefined) return override;
    return resolveOwnerCanEdit(tk.ownerBotId);
  };

  const resolveBlockedTaskReason = (tk: BotGraphTopologyTaskNode): string | null => {
    const fromTopo = tk.blockedReason?.trim();
    if (fromTopo) return fromTopo;
    const fromDetail = activeTaskReasonById[tk.taskId]?.trim();
    return fromDetail || null;
  };

  const isTaskParentDone = (tk: BotGraphTopologyTaskNode): boolean => {
    if (tk.parentTaskCompleted === true) return true;
    const rootChoice = rootChoiceById.get(tk.rootTaskId);
    return Boolean(
      rootChoice && rootChoice.rootTaskId !== tk.taskId && rootChoice.status === "done",
    );
  };

  const targetBotOptions: BlockedHostBotOption[] =
    activeHostBotsStatus === "ready" && activeHostBots.length > 0
      ? activeHostBots
      : (topology?.bots ?? []).map((tb) => ({
          botId: tb.botId,
          name: tb.name,
          shortName: tb.shortName ?? null,
          scope: tb.scope,
          canEdit: null,
        }));

  // Isolate retries & dispatched cards strictly by BOTH hostId AND actorMemberId.
  const allPendingRetriesForActor = Object.values(pendingBlockedRetries).filter(
    (entry) => entry.hostId === hostId && entry.actorMemberId === activeActor,
  );
  const allDispatchedForActor = Object.values(dispatchedBlockedThreads).filter((entry) => {
    if (entry.hostId !== hostId || entry.actorMemberId !== activeActor) return false;
    const liveTask = allTopoTasks.find((tk) => tk.taskId === entry.taskId);
    if (
      liveTask &&
      liveTask.status === "blocked" &&
      (entry.observedNonBlocked ||
        isNewerTopologySnapshot(topology?.generatedAt, entry.dispatchedAtGeneratedAt))
    ) {
      return false;
    }
    return true;
  });

  const focusedBlockedTasks = focusRootId
    ? allTopoTasks.filter((tk) => tk.rootTaskId === focusRootId && tk.status === "blocked")
    : [];
  const focusedRetries = focusRootId
    ? allPendingRetriesForActor.filter((entry) => entry.rootTaskId === focusRootId)
    : [];
  const focusedDispatched = focusRootId
    ? allDispatchedForActor.filter((entry) => entry.rootTaskId === focusRootId)
    : [];
  const isFocusedView =
    Boolean(focusRootId) &&
    !blockedShowAllForBot &&
    (focusedBlockedTasks.length > 0 || focusedRetries.length > 0 || focusedDispatched.length > 0);

  const botBlockedTasks = allTopoTasks.filter(
    (tk) => tk.ownerBotId === bot.botId && tk.status === "blocked",
  );
  const botRetries = allPendingRetriesForActor.filter(
    (entry) =>
      entry.drawerBotId === bot.botId ||
      entry.originalOwnerBotId === bot.botId ||
      entry.targetOwnerBotId === bot.botId,
  );
  const botDispatched = allDispatchedForActor.filter(
    (entry) => entry.drawerBotId === bot.botId || entry.botId === bot.botId,
  );

  const activeRetries = isFocusedView ? focusedRetries : botRetries;
  const activeDispatched = isFocusedView ? focusedDispatched : botDispatched;
  const retryTaskIdSet = new Set(activeRetries.map((entry) => entry.taskId));
  const dispatchedTaskIdSet = new Set(activeDispatched.map((entry) => entry.taskId));
  const displayedTasks = (isFocusedView ? focusedBlockedTasks : botBlockedTasks).filter(
    (tk) => !retryTaskIdSet.has(tk.taskId) && !dispatchedTaskIdSet.has(tk.taskId),
  );

  const blockedRootIdsFromTasks = new Set([
    ...displayedTasks.map((tk) => tk.rootTaskId),
    ...activeRetries.map((entry) => entry.rootTaskId),
  ]);
  const blockedRoots = isFocusedView
    ? []
    : rootChoices
        .filter(
          (rc) =>
            rc.ownerBotId === bot.botId &&
            (rc.status === "blocked" || rc.blockedTasks > 0) &&
            !blockedRootIdsFromTasks.has(rc.rootTaskId) &&
            !displayedTasks.some((tk) => tk.taskId === rc.rootTaskId),
        )
        .sort((aRc, bRc) => {
          if (focusRootId) {
            if (aRc.rootTaskId === focusRootId) return -1;
            if (bRc.rootTaskId === focusRootId) return 1;
          }
          return 0;
        });

  const handleDismissRetry = (entry: PendingBlockedRetryEntry) => {
    const key = makeBlockedEntryKey(entry.hostId, entry.actorMemberId, entry.taskId);
    onChangePendingBlockedRetries((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleBlockedHandoffSubmit = async (tk: BotGraphTopologyTaskNode) => {
    const startActorKey = blockedActorKeyRef.current;
    const actor = activeActor;
    const startHostId = hostId;
    const hostEntry = getTeamCollabHostEntry(startHostId);
    if (!actor || !hostEntry?.updateBotTask || !hostEntry?.dispatchBotTask) {
      return;
    }
    if (!resolveBlockedTaskCanEdit(tk) || blockedMutatingTaskId) return;
    const targetOwnerBotId = handoffTargetBotId.trim() || tk.ownerBotId;
    if (!resolveOwnerCanEdit(targetOwnerBotId)) return;

    const trimmedNote = truncateUtf16Safe(handoffNote.trim(), MAX_RPC_NOTE_UTF16_LENGTH);
    const originalBlockedReason = resolveBlockedTaskReason(tk);
    const parentDone = isTaskParentDone(tk);
    const entryKey = makeBlockedEntryKey(startHostId, actor, tk.taskId);
    const isStillCurrent = () => mountedRef.current && blockedActorKeyRef.current === startActorKey;

    setBlockedMutatingTaskId(tk.taskId);
    setBlockedInlineErrors((prev) => {
      const next = { ...prev };
      delete next[entryKey];
      return next;
    });

    try {
      await hostEntry.updateBotTask({
        actorMemberId: actor,
        taskId: tk.taskId,
        ownerBotId: targetOwnerBotId,
        status: "pending",
        ...(trimmedNote ? { progressNote: trimmedNote } : {}),
      });
    } catch (err) {
      if (isStillCurrent()) {
        const msg = err instanceof Error ? err.message : String(err);
        setBlockedInlineErrors((prev) => ({
          ...prev,
          [entryKey]: t("botGraph.liveBlockedUpdateFailedError", { error: msg }),
        }));
        setBlockedMutatingTaskId(null);
      }
      return;
    }

    // Context switched while updateBotTask was in flight: abort follow-up dispatch and UI mutations.
    if (!isStillCurrent()) {
      return;
    }

    const promptNote = buildBlockedDispatchPromptNote({
      blockedReason: originalBlockedReason,
      note: trimmedNote,
    });
    try {
      const dispatchRes = await hostEntry.dispatchBotTask({
        actorMemberId: actor,
        taskId: tk.taskId,
        ignoreDependencies: false,
        ...(promptNote ? { promptNote } : {}),
      });
      if (!isStillCurrent()) return;
      const targetName =
        targetBotOptions.find((opt) => opt.botId === targetOwnerBotId)?.name ??
        resolveBotName(targetOwnerBotId) ??
        targetOwnerBotId;
      onChangePendingBlockedRetries((prev) => {
        if (!(entryKey in prev)) return prev;
        const next = { ...prev };
        delete next[entryKey];
        return next;
      });
      onChangeDispatchedBlockedThreads((prev) => ({
        ...prev,
        [entryKey]: {
          hostId: startHostId,
          actorMemberId: actor,
          taskId: tk.taskId,
          rootTaskId: tk.rootTaskId,
          title: tk.title,
          botId: targetOwnerBotId,
          botName: targetName,
          threadId: dispatchRes.threadId,
          drawerBotId: bot.botId,
          dispatchedAtGeneratedAt: topology?.generatedAt ?? null,
          observedNonBlocked: false,
        },
      }));
      setBlockedActionPanel(null);
      setHandoffNote("");
      emitSuccessToast(t("botGraph.liveBlockedDispatchedSuccess", { name: targetName }));
      onTaskMutated();
    } catch (err) {
      if (!isStillCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      onChangePendingBlockedRetries((prev) => ({
        ...prev,
        [entryKey]: {
          hostId: startHostId,
          actorMemberId: actor,
          taskId: tk.taskId,
          rootTaskId: tk.rootTaskId,
          title: tk.title,
          originalOwnerBotId: tk.ownerBotId,
          targetOwnerBotId,
          retainedBlockedReason: originalBlockedReason,
          note: trimmedNote,
          errorMsg: msg,
          parentTaskCompleted: parentDone,
          drawerBotId: bot.botId,
          observedPending: false,
          createdAtGeneratedAt: topology?.generatedAt ?? null,
        },
      }));
      setBlockedActionPanel(null);
      onTaskMutated();
    } finally {
      if (isStillCurrent()) {
        setBlockedMutatingTaskId(null);
      }
    }
  };

  const emitSuccessToast = (message: string) => {
    if (onToast) {
      onToast({ tone: "ok", message });
    } else {
      toast.show(message, { variant: "success" });
    }
  };

  const handleBlockedRetryDispatch = async (entry: PendingBlockedRetryEntry) => {
    const startActorKey = blockedActorKeyRef.current;
    const actor = activeActor;
    const hostEntry = getTeamCollabHostEntry(entry.hostId);
    if (!actor || actor !== entry.actorMemberId || !hostEntry?.dispatchBotTask) {
      return;
    }
    if (!resolveOwnerCanEdit(entry.targetOwnerBotId) || blockedMutatingTaskId) {
      return;
    }
    const entryKey = makeBlockedEntryKey(entry.hostId, entry.actorMemberId, entry.taskId);
    const promptNote = buildBlockedDispatchPromptNote({
      blockedReason: entry.retainedBlockedReason,
      note: entry.note,
    });
    const isStillCurrent = () => mountedRef.current && blockedActorKeyRef.current === startActorKey;

    setBlockedMutatingTaskId(entry.taskId);
    try {
      const dispatchRes = await hostEntry.dispatchBotTask({
        actorMemberId: actor,
        taskId: entry.taskId,
        ignoreDependencies: false,
        ...(promptNote ? { promptNote } : {}),
      });
      if (!isStillCurrent()) return;
      const targetName =
        targetBotOptions.find((opt) => opt.botId === entry.targetOwnerBotId)?.name ??
        resolveBotName(entry.targetOwnerBotId) ??
        entry.targetOwnerBotId;
      onChangePendingBlockedRetries((prev) => {
        if (!(entryKey in prev)) return prev;
        const next = { ...prev };
        delete next[entryKey];
        return next;
      });
      onChangeDispatchedBlockedThreads((prev) => ({
        ...prev,
        [entryKey]: {
          hostId: entry.hostId,
          actorMemberId: entry.actorMemberId,
          taskId: entry.taskId,
          rootTaskId: entry.rootTaskId,
          title: entry.title,
          botId: entry.targetOwnerBotId,
          botName: targetName,
          threadId: dispatchRes.threadId,
          drawerBotId: entry.drawerBotId,
          dispatchedAtGeneratedAt: topology?.generatedAt ?? null,
          observedNonBlocked: false,
        },
      }));
      emitSuccessToast(t("botGraph.liveBlockedDispatchedSuccess", { name: targetName }));
      onTaskMutated();
    } catch (err) {
      if (!isStillCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      onChangePendingBlockedRetries((prev) => ({
        ...prev,
        [entryKey]: {
          ...entry,
          errorMsg: msg,
        },
      }));
    } finally {
      if (isStillCurrent()) {
        setBlockedMutatingTaskId(null);
      }
    }
  };

  const handleBlockedSetStatus = async (
    tk: BotGraphTopologyTaskNode,
    nextStatus: "done" | "cancelled",
  ) => {
    const startActorKey = blockedActorKeyRef.current;
    const actor = activeActor;
    const startHostId = hostId;
    const hostEntry = getTeamCollabHostEntry(startHostId);
    if (!actor || !hostEntry?.updateBotTask || !resolveBlockedTaskCanEdit(tk)) {
      return;
    }
    if (blockedMutatingTaskId) return;
    const entryKey = makeBlockedEntryKey(startHostId, actor, tk.taskId);
    const isStillCurrent = () => mountedRef.current && blockedActorKeyRef.current === startActorKey;

    setBlockedMutatingTaskId(tk.taskId);
    setBlockedInlineErrors((prev) => {
      const next = { ...prev };
      delete next[entryKey];
      return next;
    });
    try {
      await hostEntry.updateBotTask({
        actorMemberId: actor,
        taskId: tk.taskId,
        status: nextStatus,
      });
      if (!isStillCurrent()) return;
      setBlockedActionPanel(null);
      emitSuccessToast(
        t(
          nextStatus === "done"
            ? "botGraph.liveBlockedDoneToast"
            : "botGraph.liveBlockedCancelledToast",
        ),
      );
      onTaskMutated();
    } catch (err) {
      if (!isStillCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      setBlockedInlineErrors((prev) => ({
        ...prev,
        [entryKey]: t("botGraph.liveBlockedUpdateFailedError", { error: msg }),
      }));
    } finally {
      if (isStillCurrent()) {
        setBlockedMutatingTaskId(null);
      }
    }
  };

  const renderFlowButton = (rootTaskId: string, taskId: string, emphasize = false) => (
    <Pressable
      testID={`bot-graph-blocked-task-flow-${taskId}`}
      accessibilityRole="button"
      onPress={() => onOpenTaskFlow(rootTaskId, taskId)}
      hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
      style={[
        styles.smallBtn,
        compactTouch && styles.compactTouchBtn,
        {
          borderColor: emphasize ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      <Icon
        name="GitBranch"
        size={11}
        color={emphasize ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text
        style={{
          fontSize: 11,
          fontWeight: emphasize ? "600" : "500",
          color: emphasize ? theme.colors.accent : theme.colors.foregroundMuted,
        }}
      >
        {t("botGraph.viewTaskFlowAction")}
      </Text>
    </Pressable>
  );

  const renderInlineError = (message: string, testID?: string) => (
    <View
      testID={testID}
      style={[
        styles.blockerCallout,
        { backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08) },
      ]}
    >
      <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
      <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>{message}</Text>
    </View>
  );

  const renderParentDonePill = (testID?: string) => (
    <View
      testID={testID}
      style={[
        styles.pill,
        {
          borderColor: withColorAlpha(theme.colors.statusWarning, 0.45),
          backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.08),
        },
      ]}
    >
      <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
        {t("botGraph.liveBlockedParentDoneBadge")}
      </Text>
    </View>
  );

  const needsReplyThreads = (topology?.threads ?? []).filter(
    (thr) =>
      (thr.needsReply || thr.runtimeStatus === "needs_input") && !settledThreadIds[thr.threadId],
  );
  const botNeedsReplyThreads = needsReplyThreads.filter((thr) => thr.botId === bot.botId);
  let displayedReplyThreads: typeof needsReplyThreads;
  if (focusRootId) {
    const focusedThreads = needsReplyThreads.filter((thr) =>
      (thr.relatedRootTaskIds ?? []).includes(focusRootId),
    );
    const focusedBotThreads = focusedThreads.filter((thr) => thr.botId === bot.botId);
    displayedReplyThreads = focusedBotThreads.length > 0 ? focusedBotThreads : focusedThreads;
  } else {
    displayedReplyThreads =
      botNeedsReplyThreads.length > 0 ? botNeedsReplyThreads : needsReplyThreads;
  }

  const handleReplyAndDispatch = async (threadId: string, sourceBotId: string) => {
    if (inFlightReplyThreadsRef.current.has(threadId)) {
      return;
    }
    const actorKeyAtStart = blockedActorKeyRef.current;
    const draft = (replyDraftByThreadId[threadId] ?? "").trim();
    const targetBotId = (replyTargetByThreadId[threadId] ?? sourceBotId ?? bot.botId).trim();
    if (!draft) {
      setReplyErrorByThreadId((prev) => ({
        ...prev,
        [threadId]: t("botGraph.drawerFeedbackErrEmpty"),
      }));
      return;
    }
    if (!activeActor) {
      setReplyErrorByThreadId((prev) => ({
        ...prev,
        [threadId]: t("botGraph.errPermissionDenied"),
      }));
      return;
    }
    if (!activeHostEntry?.threadReplyAndDispatch) {
      setReplyErrorByThreadId((prev) => ({
        ...prev,
        [threadId]: t("botGraph.drawerFeedbackErrUnavailable"),
      }));
      return;
    }
    const sig = `${hostId}\0${activeActor}\0${threadId}\0${targetBotId}\0${draft}`;
    const existing = replyIdempRef.current[threadId];
    const idempotencyKey =
      existing && existing.sig === sig
        ? existing.key
        : createCommandCenterIdempotencyKey("cc_reply");
    replyIdempRef.current[threadId] = { sig, key: idempotencyKey };

    inFlightReplyThreadsRef.current.add(threadId);
    setReplyBusyByThreadId((prev) => ({ ...prev, [threadId]: true }));
    setReplyErrorByThreadId((prev) => {
      const next = { ...prev };
      delete next[threadId];
      return next;
    });
    try {
      await activeHostEntry.threadReplyAndDispatch({
        actorMemberId: activeActor,
        threadId,
        decisionText: draft,
        targetBotId,
        idempotencyKey,
      });
      if (!mountedRef.current || blockedActorKeyRef.current !== actorKeyAtStart) return;
      setSettledThreadIds((prev) => ({ ...prev, [threadId]: true }));
      setReplyDraftByThreadId((prev) => {
        const next = { ...prev };
        delete next[threadId];
        return next;
      });
      delete replyIdempRef.current[threadId];
      const targetName = resolveBotName(targetBotId) ?? targetBotId;
      emitSuccessToast(t("botGraph.drawerFeedbackSuccessToast", { name: targetName }));
      onTaskMutated();
    } catch (err) {
      const errCode = extractCommandCenterErrorCode(err);
      if (!mountedRef.current || blockedActorKeyRef.current !== actorKeyAtStart) return;
      if (errCode === "CONFLICT_IDEMPOTENCY_MISMATCH") {
        delete replyIdempRef.current[threadId];
      }
      if (errCode === "CONFLICT_ALREADY_SETTLED") {
        delete replyIdempRef.current[threadId];
        setSettledThreadIds((prev) => ({ ...prev, [threadId]: true }));
        onTaskMutated();
      }
      const codeKey = resolveCommandCenterErrorMessageKey(err);
      let message: string;
      if (codeKey) {
        message = t(codeKey as Parameters<typeof t>[0]);
      } else if (err instanceof Error) {
        message = err.message;
      } else {
        message = t("botGraph.drawerFeedbackErrGeneric");
      }
      setReplyErrorByThreadId((prev) => ({ ...prev, [threadId]: message }));
    } finally {
      if (blockedActorKeyRef.current === actorKeyAtStart) {
        inFlightReplyThreadsRef.current.delete(threadId);
      }
      if (mountedRef.current && blockedActorKeyRef.current === actorKeyAtStart) {
        setReplyBusyByThreadId((prev) => {
          if (!prev[threadId]) return prev;
          const next = { ...prev };
          delete next[threadId];
          return next;
        });
      }
    }
  };

  const hasAnyVisibleCard =
    displayedTasks.length > 0 ||
    activeRetries.length > 0 ||
    activeDispatched.length > 0 ||
    blockedRoots.length > 0 ||
    displayedReplyThreads.length > 0;

  return (
    <View testID={`bot-graph-blocked-drawer-${bot.botId}`} style={styles.bodyStack}>
      {isFocusedView ? (
        <View
          testID="bot-graph-blocked-focus-banner"
          style={[
            styles.focusBanner,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
          ]}
        >
          <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}>
            {t("botGraph.liveBlockedFocusBanner")}
          </Text>
          <Pressable
            testID="bot-graph-blocked-show-all-btn"
            accessibilityRole="button"
            onPress={() => setBlockedShowAllForBot(true)}
            hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
            style={[
              styles.smallBtn,
              compactTouch && styles.compactTouchBtn,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={{ fontSize: 11, fontWeight: "500", color: theme.colors.foreground }}>
              {t("botGraph.liveBlockedShowAllAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {!hasAnyVisibleCard ? (
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
          {t("botGraph.liveBlockedDrawerEmpty")}
        </Text>
      ) : null}

      {displayedReplyThreads.map((thr) => {
        const selectedTarget = replyTargetByThreadId[thr.threadId] ?? thr.botId;
        const draftValue = replyDraftByThreadId[thr.threadId] ?? "";
        const isDraftEmpty = draftValue.trim().length === 0;
        const isBusy = Boolean(replyBusyByThreadId[thr.threadId]);
        const replyErr = replyErrorByThreadId[thr.threadId];
        const sourceBotNode = (topology?.bots ?? []).find((b) => b.botId === thr.botId);
        const visibleTopoBots = (topology?.bots ?? []).filter((b) => !b.hidden);
        const dispatchCandidates =
          visibleTopoBots.length > 0
            ? visibleTopoBots.map((b) => ({
                botId: b.botId,
                label: b.shortName?.trim() || b.name,
              }))
            : activeHostBots.map((opt) => ({
                botId: opt.botId,
                label: opt.shortName?.trim() || opt.name,
              }));

        return (
          <View
            key={`reply-thread:${thr.threadId}`}
            testID={`cc-feedback-thread-${thr.threadId}`}
            style={[
              styles.itemCard,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: withColorAlpha(theme.colors.statusWarning, 0.55),
              },
            ]}
          >
            <View style={styles.rowBetween}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                {sourceBotNode ? (
                  <BotAvatar
                    avatar={sourceBotNode.avatar}
                    avatarDataUri={sourceBotNode.avatarDataUri}
                    size={18}
                    showBadges={false}
                    theme={theme}
                  />
                ) : null}
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 12,
                    fontWeight: "600",
                    color: theme.colors.foreground,
                    flex: 1,
                  }}
                >
                  {thr.title || thr.threadId}
                </Text>
              </View>
              <View
                style={[
                  styles.pill,
                  {
                    borderColor: withColorAlpha(theme.colors.statusWarning, 0.55),
                    backgroundColor: withColorAlpha(theme.colors.statusWarning, 0.12),
                  },
                ]}
              >
                <Text
                  style={{ fontSize: 10, fontWeight: "600", color: theme.colors.statusWarning }}
                >
                  {t("botGraph.drawerReplyBadge")}
                </Text>
              </View>
            </View>

            <TextInput
              testID={`cc-feedback-input-${thr.threadId}`}
              value={draftValue}
              onChangeText={(next: string) => {
                setReplyDraftByThreadId((prev) => ({ ...prev, [thr.threadId]: next }));
                if (replyErr) {
                  setReplyErrorByThreadId((prev) => {
                    const copy = { ...prev };
                    delete copy[thr.threadId];
                    return copy;
                  });
                }
              }}
              maxLength={4000}
              multiline
              editable={!isBusy}
              placeholder={t("botGraph.drawerFeedbackInputPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel={t("botGraph.drawerFeedbackInputPlaceholder")}
              style={[
                styles.noteInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  minHeight: 54,
                },
              ]}
            />

            <View style={styles.metaChips}>
              {dispatchCandidates.map((opt) => {
                const selected = selectedTarget === opt.botId;
                return (
                  <Pressable
                    key={opt.botId}
                    testID={`cc-feedback-target-${thr.threadId}-${opt.botId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    disabled={isBusy}
                    onPress={() =>
                      setReplyTargetByThreadId((prev) => ({ ...prev, [thr.threadId]: opt.botId }))
                    }
                    style={[
                      styles.pill,
                      {
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                        backgroundColor: selected
                          ? withColorAlpha(theme.colors.accent, 0.12)
                          : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: selected ? "600" : "400",
                        color: selected ? theme.colors.accent : theme.colors.foreground,
                      }}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {replyErr ? renderInlineError(replyErr, `cc-feedback-error-${thr.threadId}`) : null}

            <View style={styles.rowBetween}>
              <Pressable
                testID={`cc-feedback-open-thread-${thr.threadId}`}
                accessibilityRole="button"
                onPress={() =>
                  openHostBotWorkbench({
                    hostId,
                    botId: thr.botId,
                    ...(sourceBotNode?.name ? { botName: sourceBotNode.name } : {}),
                    threadId: thr.threadId,
                    ...(activeActor ? { actorMemberId: activeActor } : {}),
                  })
                }
                hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.smallBtn,
                  compactTouch && styles.compactTouchBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                  {t("botGraph.openThreadAction")}
                </Text>
              </Pressable>

              <Pressable
                testID={`cc-feedback-submit-${thr.threadId}`}
                accessibilityRole="button"
                disabled={isBusy || isDraftEmpty}
                onPress={() => void handleReplyAndDispatch(thr.threadId, thr.botId)}
                hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.smallBtn,
                  compactTouch && styles.compactTouchBtn,
                  {
                    borderColor: isDraftEmpty ? theme.colors.border : theme.colors.accent,
                    backgroundColor: isDraftEmpty ? theme.colors.surface1 : theme.colors.accent,
                    opacity: isBusy ? 0.6 : 1,
                  },
                ]}
              >
                <Icon
                  name="Send"
                  size={11}
                  color={isDraftEmpty ? theme.colors.foregroundMuted : accentFg}
                />
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: "600",
                    color: isDraftEmpty ? theme.colors.foregroundMuted : accentFg,
                  }}
                >
                  {isBusy
                    ? t("botGraph.drawerFeedbackSubmitting")
                    : t("botGraph.drawerFeedbackDispatchAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        );
      })}

      {activeDispatched.map((entry) => (
        <View
          key={`dispatched:${entry.taskId}`}
          testID={`bot-graph-blocked-dispatched-card-${entry.taskId}`}
          style={[
            styles.itemCard,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: withColorAlpha(theme.colors.statusSuccess, 0.45),
            },
          ]}
        >
          <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
            {entry.title}
          </Text>
          <Text style={{ fontSize: 11, color: theme.colors.statusSuccess }}>
            {t("botGraph.liveBlockedDispatchedSuccess", { name: entry.botName })}
          </Text>
          <View style={styles.actionRow}>
            <Pressable
              testID={`bot-graph-blocked-open-thread-${entry.taskId}`}
              accessibilityRole="button"
              onPress={() =>
                openHostBotWorkbench({
                  hostId,
                  botId: entry.botId,
                  ...(entry.botName ? { botName: entry.botName } : {}),
                  threadId: entry.threadId,
                  ...(activeActor ? { actorMemberId: activeActor } : {}),
                })
              }
              hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
              style={[
                styles.smallBtn,
                compactTouch && styles.compactTouchBtn,
                { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                {t("botGraph.liveBlockedOpenThreadAction")}
              </Text>
            </Pressable>
            {renderFlowButton(entry.rootTaskId, entry.taskId)}
          </View>
        </View>
      ))}

      {activeRetries.map((entry) => {
        const isBusy = blockedMutatingTaskId === entry.taskId;
        const canRetryEntry = canDispatchTask && resolveOwnerCanEdit(entry.targetOwnerBotId);
        return (
          <View
            key={`retry:${entry.taskId}`}
            testID={`bot-graph-blocked-retry-card-${entry.taskId}`}
            style={[
              styles.itemCard,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: withColorAlpha(theme.colors.statusWarning, 0.55),
              },
            ]}
          >
            <View style={styles.rowBetween}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "600",
                  color: theme.colors.foreground,
                  flex: 1,
                }}
              >
                {entry.title}
              </Text>
              {entry.parentTaskCompleted ? renderParentDonePill() : null}
            </View>
            {renderInlineError(
              t("botGraph.liveBlockedDispatchFailedError", { error: entry.errorMsg }),
              `bot-graph-blocked-retry-error-${entry.taskId}`,
            )}
            {entry.retainedBlockedReason ? (
              <Text
                testID={`bot-graph-blocked-retry-reason-${entry.taskId}`}
                style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
              >
                {t("botGraph.liveBlockedRetainedReasonLabel", {
                  reason: entry.retainedBlockedReason,
                })}
              </Text>
            ) : null}
            {entry.note ? (
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {t("botGraph.liveBlockedRetainedNoteLabel", { note: entry.note })}
              </Text>
            ) : null}
            <View style={styles.actionRow}>
              {canRetryEntry ? (
                <Pressable
                  testID={`bot-graph-blocked-retry-btn-${entry.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => void handleBlockedRetryDispatch(entry)}
                  hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                  style={[
                    styles.smallBtn,
                    compactTouch && styles.compactTouchBtn,
                    {
                      borderColor: theme.colors.accent,
                      backgroundColor: theme.colors.accent,
                      opacity: isBusy ? 0.55 : 1,
                    },
                  ]}
                >
                  <Icon name="RefreshCw" size={11} color={accentFg} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                    {t("botGraph.liveBlockedDispatchRetryAction")}
                  </Text>
                </Pressable>
              ) : (
                <Text
                  testID={`bot-graph-blocked-retry-readonly-${entry.taskId}`}
                  style={{
                    fontSize: 11,
                    color: ensureContrastColor(
                      theme.colors.foregroundMuted,
                      theme.colors.surface0,
                      4.5,
                    ),
                  }}
                >
                  {t("botGraph.liveBlockedReadonlyHint")}
                </Text>
              )}
              <Pressable
                testID={`bot-graph-blocked-retry-dismiss-btn-${entry.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => handleDismissRetry(entry)}
                hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.smallBtn,
                  compactTouch && styles.compactTouchBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.liveBlockedDismissAction")}
                </Text>
              </Pressable>
              {renderFlowButton(entry.rootTaskId, entry.taskId)}
            </View>
          </View>
        );
      })}

      {displayedTasks.map((tk) => {
        const canEditThisTask = resolveBlockedTaskCanEdit(tk);
        const reasonText = resolveBlockedTaskReason(tk);
        const parentDone = isTaskParentDone(tk);
        const isBusy = blockedMutatingTaskId === tk.taskId;
        const entryKey = makeBlockedEntryKey(hostId, activeActor, tk.taskId);
        const inlineErr = blockedInlineErrors[entryKey];
        const isHandoffOpen =
          blockedActionPanel?.taskId === tk.taskId && blockedActionPanel.mode === "handoff";
        const isCancelConfirmOpen =
          blockedActionPanel?.taskId === tk.taskId && blockedActionPanel.mode === "confirm_cancel";
        const ownerLabel = resolveBotName(tk.ownerBotId) ?? tk.ownerBotId;
        const selectedTargetId = handoffTargetBotId || tk.ownerBotId;
        const canSubmitHandoff = resolveOwnerCanEdit(selectedTargetId);

        let taskActionFooter: React.ReactNode;
        if (!canEditThisTask) {
          taskActionFooter = (
            <Text
              testID={`bot-graph-blocked-readonly-${tk.taskId}`}
              style={{
                fontSize: 11,
                color: ensureContrastColor(
                  theme.colors.foregroundMuted,
                  theme.colors.surface0,
                  4.5,
                ),
              }}
            >
              {t("botGraph.liveBlockedReadonlyHint")}
            </Text>
          );
        } else if (isCancelConfirmOpen) {
          taskActionFooter = (
            <View
              testID={`bot-graph-blocked-cancel-confirm-${tk.taskId}`}
              style={[
                styles.inlinePanel,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: withColorAlpha(theme.colors.statusDanger, 0.35),
                },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t("botGraph.liveBlockedCancelConfirmTitle")}
              </Text>
              <View style={styles.actionRow}>
                <Pressable
                  testID={`bot-graph-blocked-cancel-confirm-btn-${tk.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => void handleBlockedSetStatus(tk, "cancelled")}
                  hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                  style={[
                    styles.smallBtn,
                    compactTouch && styles.compactTouchBtn,
                    {
                      borderColor: theme.colors.statusDanger,
                      backgroundColor: theme.colors.statusDanger,
                      opacity: isBusy ? 0.55 : 1,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.surface0 }}>
                    {t("botGraph.liveBlockedCancelConfirmAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID={`bot-graph-blocked-cancel-back-btn-${tk.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => setBlockedActionPanel(null)}
                  hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                  style={[
                    styles.smallBtn,
                    compactTouch && styles.compactTouchBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                    {t("botGraph.liveBlockedBackAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        } else if (isHandoffOpen) {
          taskActionFooter = (
            <View
              testID={`bot-graph-blocked-handoff-panel-${tk.taskId}`}
              style={[
                styles.inlinePanel,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text
                style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}
              >
                {t("botGraph.liveBlockedHandoffTargetLabel")}
              </Text>
              <View style={styles.metaChips}>
                {targetBotOptions.map((opt) => {
                  const selected = selectedTargetId === opt.botId;
                  const targetWritable = resolveOwnerCanEdit(opt.botId);
                  return (
                    <Pressable
                      key={opt.botId}
                      testID={`bot-graph-blocked-handoff-target-${tk.taskId}-${opt.botId}`}
                      accessibilityRole="button"
                      disabled={!targetWritable || isBusy}
                      onPress={() => setHandoffTargetBotId(opt.botId)}
                      style={[
                        styles.pill,
                        {
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected
                            ? withColorAlpha(theme.colors.accent, 0.12)
                            : theme.colors.surface0,
                          opacity: targetWritable ? 1 : 0.45,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: selected ? "600" : "400",
                          color: selected ? theme.colors.accent : theme.colors.foreground,
                        }}
                      >
                        {opt.shortName?.trim() || opt.name}
                        {targetWritable ? "" : ` · ${t("botGraph.liveBlockedHandoffReadonlyTag")}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text
                style={{ fontSize: 10, fontWeight: "600", color: theme.colors.foregroundMuted }}
              >
                {t("botGraph.liveBlockedHandoffNoteLabel")}
              </Text>
              <TextInput
                testID={`bot-graph-blocked-handoff-note-${tk.taskId}`}
                value={handoffNote}
                onChangeText={setHandoffNote}
                maxLength={MAX_NOTE_INPUT_LENGTH}
                placeholder={t("botGraph.liveBlockedHandoffNotePlaceholder")}
                placeholderTextColor={theme.colors.foregroundMuted}
                editable={!isBusy}
                style={[
                  styles.noteInput,
                  {
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              />
              <View style={styles.actionRow}>
                <Pressable
                  testID={`bot-graph-blocked-handoff-submit-${tk.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy || !canSubmitHandoff}
                  onPress={() => void handleBlockedHandoffSubmit(tk)}
                  hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                  style={[
                    styles.smallBtn,
                    compactTouch && styles.compactTouchBtn,
                    {
                      borderColor: theme.colors.accent,
                      backgroundColor: theme.colors.accent,
                      opacity: isBusy || !canSubmitHandoff ? 0.55 : 1,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
                    {t("botGraph.liveBlockedHandoffConfirmAction")}
                  </Text>
                </Pressable>
                <Pressable
                  testID={`bot-graph-blocked-handoff-back-${tk.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => {
                    setBlockedActionPanel(null);
                    setHandoffNote("");
                  }}
                  hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                  style={[
                    styles.smallBtn,
                    compactTouch && styles.compactTouchBtn,
                    {
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    },
                  ]}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                    {t("botGraph.liveBlockedBackAction")}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        } else {
          taskActionFooter = (
            <View style={styles.actionRow}>
              {canDispatchTask ? (
                <Pressable
                  testID={`bot-graph-blocked-handoff-btn-${tk.taskId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => {
                    setBlockedActionPanel({ taskId: tk.taskId, mode: "handoff" });
                    setHandoffTargetBotId(tk.ownerBotId);
                    setHandoffNote("");
                  }}
                  hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                  style={[
                    styles.smallBtn,
                    compactTouch && styles.compactTouchBtn,
                    {
                      borderColor: theme.colors.accent,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <Icon name="Send" size={11} color={theme.colors.accent} />
                  <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                    {t("botGraph.liveBlockedHandoffAction")}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                testID={`bot-graph-blocked-done-btn-${tk.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => void handleBlockedSetStatus(tk, "done")}
                hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.smallBtn,
                  compactTouch && styles.compactTouchBtn,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Icon name="CheckSquare" size={11} color={theme.colors.statusSuccess} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("botGraph.liveBlockedMarkDoneAction")}
                </Text>
              </Pressable>
              <Pressable
                testID={`bot-graph-blocked-cancel-btn-${tk.taskId}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => setBlockedActionPanel({ taskId: tk.taskId, mode: "confirm_cancel" })}
                hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
                style={[
                  styles.smallBtn,
                  compactTouch && styles.compactTouchBtn,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.liveBlockedCancelAction")}
                </Text>
              </Pressable>
            </View>
          );
        }

        return (
          <View
            key={tk.taskId}
            testID={`bot-graph-blocked-task-${tk.taskId}`}
            style={[
              styles.itemCard,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: withColorAlpha(theme.colors.statusDanger, 0.45),
              },
            ]}
          >
            <View style={styles.rowBetween}>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "600",
                  color: theme.colors.foreground,
                  flex: 1,
                }}
              >
                {tk.title}
              </Text>
              {parentDone
                ? renderParentDonePill(`bot-graph-blocked-parent-done-${tk.taskId}`)
                : null}
            </View>

            <Text
              testID={`bot-graph-blocked-reason-${tk.taskId}`}
              style={{
                fontSize: 11,
                color: reasonText ? theme.colors.foreground : theme.colors.foregroundMuted,
              }}
            >
              {reasonText ?? t("botGraph.liveBlockedReasonEmpty")}
            </Text>

            <View style={styles.rowBetween}>
              <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
                {`${t(getBotTaskStatusLabelKey(tk.status))}${tk.ownerBotId !== bot.botId ? ` · ${ownerLabel}` : ""}`}
              </Text>
              {renderFlowButton(tk.rootTaskId, tk.taskId)}
            </View>

            {inlineErr ? renderInlineError(inlineErr) : null}

            {taskActionFooter}
          </View>
        );
      })}

      {blockedRoots.map((rc) => (
        <View
          key={`root:${rc.rootTaskId}`}
          testID={`bot-graph-blocked-root-${rc.rootTaskId}`}
          style={[
            styles.itemCard,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: withColorAlpha(theme.colors.statusDanger, 0.45),
            },
          ]}
        >
          <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
            {rc.title}
          </Text>
          <View style={styles.rowBetween}>
            <Text style={{ fontSize: 11, color: theme.colors.statusDanger }}>
              {rc.blockedTasks > 0
                ? `${t(getBotTaskStatusLabelKey(rc.status))} · ${t("botGraph.liveOutSummaryBlocked", { count: rc.blockedTasks })}`
                : t(getBotTaskStatusLabelKey(rc.status))}
            </Text>
            <Pressable
              testID={`bot-graph-blocked-root-flow-${rc.rootTaskId}`}
              accessibilityRole="button"
              onPress={() => onOpenTaskFlow(rc.rootTaskId, rc.rootTaskId)}
              hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
              style={[
                styles.smallBtn,
                compactTouch && styles.compactTouchBtn,
                {
                  borderColor: theme.colors.accent,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Icon name="GitBranch" size={11} color={theme.colors.accent} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                {t("botGraph.viewTaskFlowAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ))}

      <View style={styles.actionRow}>
        <Pressable
          testID={`bot-graph-blocked-open-tasks-${bot.botId}`}
          accessibilityRole="button"
          onPress={() =>
            openHostBotWorkbench({
              hostId,
              botId: bot.botId,
              ...(bot.name?.trim() ? { botName: bot.name.trim() } : {}),
              inspectorTab: "tasks",
              ...(activeActor ? { actorMemberId: activeActor } : {}),
            })
          }
          hitSlop={compactTouch ? { top: 4, bottom: 4, left: 2, right: 2 } : undefined}
          style={[
            styles.btn,
            compactTouch && styles.compactTouchBtn,
            { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
          ]}
        >
          <Icon name="ListChecks" size={12} color={accentFg} />
          <Text style={{ fontSize: 11, fontWeight: "600", color: accentFg }}>
            {t("botGraph.liveBlockedDrawerOpenAll")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bodyStack: {
    gap: 12,
  },
  metaChips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  compactTouchBtn: {
    minHeight: 36,
    paddingHorizontal: 10,
  },
  itemCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 9,
    gap: 6,
  },
  blockerCallout: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 7,
    padding: 8,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  focusBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  inlinePanel: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 8,
  },
  noteInput: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 12,
  },
});
