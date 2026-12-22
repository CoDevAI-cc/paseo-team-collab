import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_TASK_MAX_ACCEPTANCE_CRITERIA,
  isBotTaskActiveStatus,
  isBotTaskTerminalStatus,
  normalizeAcceptanceCriteria,
  resolveBotThreadKind,
  type BotDefinition,
  type BotTaskAcceptanceCriterion,
  type BotTaskAcceptanceCriterionInput,
  type BotTaskDeliverable,
  type BotTaskDeliverableInput,
  type BotTaskDeliverableKind,
  type BotTaskLingeringAgent,
  type BotTaskPriority,
  type BotTaskRecord,
  type BotTaskStatus,
  type BotThreadSummary,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import {
  getBotTaskPriorityLabelKey,
  getBotTaskStatusLabelKey,
  getDeliverableKindLabelKey,
} from "./bot-task-timeline-card.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

export interface BotTaskEditorModalProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  editingTask?: BotTaskRecord | null;
  threads?: readonly BotThreadSummary[];
  archivedThreads?: readonly BotThreadSummary[];
  sourceThreadId?: string | null;
  onSaved?(
    task: BotTaskRecord,
    meta?: { dispatchedThreadId?: string | null; lingeringAgents?: BotTaskLingeringAgent[] },
  ): void;
}

interface InitialAdvancedDraft {
  status: BotTaskStatus;
  priority: BotTaskPriority;
  ownerBotId: string;
  sourceThreadId: string | null;
  parentTaskId: string;
  dependsOn: string[];
  blockedReason: string;
  openspecRef: string;
  acceptanceCriteria: string[];
  initialCriteriaItems: BotTaskAcceptanceCriterion[];
}

function normalizeTokenList(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((s) => s.trim()).filter(Boolean)));
}

export function extractCriterionTextList(
  values: readonly BotTaskAcceptanceCriterionInput[],
): string[] {
  const out: string[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const entry = values[i];
    const text = typeof entry === "string" ? entry.trim() : (entry?.text ?? "").trim();
    if (text) out.push(text);
  }
  return out;
}

export function mapCriterionLinesPreservingState(
  lines: readonly string[],
  existing: readonly BotTaskAcceptanceCriterion[],
): BotTaskAcceptanceCriterionInput[] {
  const usedIndices = new Set<number>();
  const out: BotTaskAcceptanceCriterionInput[] = [];
  for (let i = 0; i < lines.length && out.length < BOT_TASK_MAX_ACCEPTANCE_CRITERIA; i += 1) {
    const text = lines[i]!.trim();
    if (!text) continue;
    let matched: BotTaskAcceptanceCriterion | null = null;
    for (let j = 0; j < existing.length; j += 1) {
      if (usedIndices.has(j)) continue;
      const cand = existing[j]!;
      if (cand.text.trim() === text) {
        usedIndices.add(j);
        matched = cand;
        break;
      }
    }
    if (matched) {
      out.push({
        id: matched.id,
        text,
        done: matched.done,
        doneAt: matched.doneAt,
        doneBy: matched.doneBy,
      });
    } else {
      out.push({ text, done: false });
    }
  }
  return out;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const ALL_STATUSES: readonly BotTaskStatus[] = [
  "pending",
  "in_progress",
  "waiting",
  "blocked",
  "done",
  "cancelled",
];

const ALL_PRIORITIES: readonly BotTaskPriority[] = ["urgent", "high", "normal", "low"];
const DELIVERABLE_KINDS: readonly BotTaskDeliverableKind[] = [
  "pr",
  "commit",
  "file",
  "openspec",
  "url",
  "note",
];

export function BotTaskEditorModal({
  open,
  onOpenChange,
  theme,
  hostEntry,
  bot,
  actorMemberId,
  editingTask = null,
  threads,
  archivedThreads,
  sourceThreadId = null,
  onSaved,
}: BotTaskEditorModalProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();
  const isEditing = Boolean(editingTask);

  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [status, setStatus] = useState<BotTaskStatus>("pending");
  const [priority, setPriority] = useState<BotTaskPriority>("normal");
  const [ownerBotId, setOwnerBotId] = useState(bot.id);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [threadChoices, setThreadChoices] = useState<BotThreadSummary[]>([]);
  const [parentTaskId, setParentTaskId] = useState("");
  const [dependsOnText, setDependsOnText] = useState("");
  const [blockedReason, setBlockedReason] = useState("");
  const [openspecRef, setOpenspecRef] = useState("");
  const [criteriaText, setCriteriaText] = useState("");

  const [existingDeliverables, setExistingDeliverables] = useState<BotTaskDeliverable[]>([]);
  const [removedDeliverableIds, setRemovedDeliverableIds] = useState<string[]>([]);
  const [pendingDeliverables, setPendingDeliverables] = useState<BotTaskDeliverableInput[]>([]);
  const [delivKind, setDelivKind] = useState<BotTaskDeliverableKind>("pr");
  const [delivRef, setDelivRef] = useState("");
  const [delivLabel, setDelivLabel] = useState("");

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showArchivedThreads, setShowArchivedThreads] = useState(false);

  const [botOptions, setBotOptions] = useState<Array<{ id: string; name: string }>>([
    { id: bot.id, name: bot.name },
  ]);
  const [submittingMode, setSubmittingMode] = useState<"save_only" | "save_and_dispatch" | null>(
    null,
  );
  const submitting = submittingMode !== null;

  const mountedRef = useRef(true);
  const botsSeqRef = useRef(0);
  const threadsSeqRef = useRef(0);
  const submitSeqRef = useRef(0);
  const submittingRef = useRef(false);
  const lastInitKeyRef = useRef<string | null>(null);
  const initialDraftRef = useRef<InitialAdvancedDraft | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitSeqRef.current += 1;
      submittingRef.current = false;
    };
  }, []);

  let sessionKey: string | null = null;
  if (open) {
    sessionKey = editingTask ? `edit:${editingTask.taskId}` : `create:${bot.id}`;
  }

  useEffect(() => {
    if (!open || !sessionKey) {
      lastInitKeyRef.current = null;
      initialDraftRef.current = null;
      submitSeqRef.current += 1;
      submittingRef.current = false;
      setSubmittingMode(null);
      return;
    }
    if (lastInitKeyRef.current === sessionKey) {
      return;
    }
    lastInitKeyRef.current = sessionKey;
    submitSeqRef.current += 1;
    submittingRef.current = false;
    setSubmittingMode(null);
    setAdvancedOpen(false);
    setShowArchivedThreads(false);
    if (editingTask) {
      const cleanParent = (editingTask.parentTaskId ?? "").trim();
      const cleanBlocked = (editingTask.blockedReason ?? "").trim();
      const cleanSpec = (editingTask.openspecRef ?? "").trim();
      const normDeps = normalizeTokenList(editingTask.dependsOn);
      const initialCriteriaItems = normalizeAcceptanceCriteria(
        editingTask.acceptanceCriteria as readonly BotTaskAcceptanceCriterionInput[],
      );
      const normCriteria = initialCriteriaItems.map((item) => item.text);
      const initThreadId = editingTask.sourceThreadId ?? null;
      initialDraftRef.current = {
        status: editingTask.status,
        priority: editingTask.priority,
        ownerBotId: editingTask.ownerBotId,
        sourceThreadId: initThreadId,
        parentTaskId: cleanParent,
        dependsOn: normDeps,
        blockedReason: cleanBlocked,
        openspecRef: cleanSpec,
        acceptanceCriteria: normCriteria,
        initialCriteriaItems,
      };
      setTitle(editingTask.title);
      setSummary(editingTask.summary);
      setStatus(editingTask.status);
      setPriority(editingTask.priority);
      setOwnerBotId(editingTask.ownerBotId);
      setSelectedThreadId(initThreadId);
      setParentTaskId(editingTask.parentTaskId ?? "");
      setDependsOnText(editingTask.dependsOn.join(", "));
      setBlockedReason(editingTask.blockedReason ?? "");
      setOpenspecRef(editingTask.openspecRef ?? "");
      setCriteriaText(normCriteria.join("\n"));
      setExistingDeliverables(editingTask.deliverables);
    } else {
      const initThreadId = sourceThreadId ?? null;
      initialDraftRef.current = {
        status: "pending",
        priority: "normal",
        ownerBotId: bot.id,
        sourceThreadId: initThreadId,
        parentTaskId: "",
        dependsOn: [],
        blockedReason: "",
        openspecRef: "",
        acceptanceCriteria: [],
        initialCriteriaItems: [],
      };
      setTitle("");
      setSummary("");
      setStatus("pending");
      setPriority("normal");
      setOwnerBotId(bot.id);
      setSelectedThreadId(initThreadId);
      setParentTaskId("");
      setDependsOnText("");
      setBlockedReason("");
      setOpenspecRef("");
      setCriteriaText("");
      setExistingDeliverables([]);
    }
    setRemovedDeliverableIds([]);
    setPendingDeliverables([]);
    setDelivRef("");
    setDelivLabel("");
  }, [bot.id, editingTask, open, sessionKey, sourceThreadId]);

  useEffect(() => {
    if (!open) return;
    const seq = ++threadsSeqRef.current;
    const mergeSelectable = (
      active: readonly BotThreadSummary[],
      archived: readonly BotThreadSummary[],
    ): BotThreadSummary[] => {
      const byId = new Map<string, BotThreadSummary>();
      for (const thr of active) {
        if (thr.archivedReason === "paseo_archived") continue;
        byId.set(thr.threadId, thr);
      }
      for (const thr of archived) {
        if (thr.archivedReason === "paseo_archived" || byId.has(thr.threadId)) continue;
        byId.set(thr.threadId, thr);
      }
      if (
        editingTask &&
        editingTask.ownerBotId === ownerBotId &&
        editingTask.sourceThread &&
        editingTask.sourceThread.archivedReason !== "paseo_archived" &&
        !byId.has(editingTask.sourceThread.threadId)
      ) {
        const st = editingTask.sourceThread;
        byId.set(st.threadId, {
          threadId: st.threadId,
          botId: st.botId,
          agentId: st.threadId,
          title: st.title,
          isPrimary: st.isPrimary,
          kind: st.kind,
          createdByMemberId: null,
          pinnedAt: st.pinned ? (st.archivedAt ?? "pinned") : null,
          archivedAt: st.archivedAt ?? null,
          archivedReason: st.archivedReason ?? null,
          createdAt: st.archivedAt ?? "",
          lastActivityAt: st.archivedAt ?? "",
        });
      }
      return Array.from(byId.values());
    };

    const hasPassedThreads =
      ownerBotId === bot.id && ((threads?.length ?? 0) > 0 || (archivedThreads?.length ?? 0) > 0);
    if (hasPassedThreads) {
      setThreadChoices(mergeSelectable(threads ?? [], archivedThreads ?? []));
      return;
    }
    if (!hostEntry.readBotBrain) {
      setThreadChoices(mergeSelectable([], []));
      return;
    }
    setThreadChoices(mergeSelectable([], []));
    void (async () => {
      try {
        const res = await hostEntry.readBotBrain?.({
          botId: ownerBotId,
          actorMemberId: actorMemberId ?? undefined,
        });
        if (!mountedRef.current || seq !== threadsSeqRef.current) return;
        setThreadChoices(mergeSelectable(res?.threads ?? [], res?.archivedThreads ?? []));
      } catch {
        if (!mountedRef.current || seq !== threadsSeqRef.current) return;
        setThreadChoices(mergeSelectable([], []));
      }
    })();
  }, [actorMemberId, archivedThreads, bot.id, editingTask, hostEntry, open, ownerBotId, threads]);

  useEffect(() => {
    if (!open) return;
    const baseOption = { id: bot.id, name: bot.name };
    const seq = ++botsSeqRef.current;
    if (!hostEntry.listBots) {
      setBotOptions([baseOption]);
      return;
    }
    void (async () => {
      try {
        const res = await hostEntry.listBots?.({
          actorMemberId: actorMemberId ?? undefined,
        });
        if (!mountedRef.current || seq !== botsSeqRef.current) return;
        const map = new Map<string, string>();
        map.set(bot.id, bot.name);
        for (const item of res?.bots ?? []) {
          map.set(item.bot.id, item.bot.name);
        }
        setBotOptions(Array.from(map.entries(), ([id, name]) => ({ id, name })));
      } catch {
        if (!mountedRef.current || seq !== botsSeqRef.current) return;
        setBotOptions([baseOption]);
      }
    })();
  }, [actorMemberId, bot.id, bot.name, hostEntry, open]);

  const parsedDependsOn = useMemo(
    () =>
      Array.from(
        new Set(
          dependsOnText
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ),
    [dependsOnText],
  );

  const parsedCriteria = useMemo(
    () =>
      criteriaText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    [criteriaText],
  );

  const visibleExistingDeliverables = existingDeliverables.filter(
    (d) => !removedDeliverableIds.includes(d.deliverableId),
  );

  const archivedThreadChoices = useMemo(
    () => threadChoices.filter((thr) => Boolean(thr.archivedAt)),
    [threadChoices],
  );
  const hiddenArchivedCount = useMemo(
    () =>
      showArchivedThreads
        ? 0
        : archivedThreadChoices.filter((thr) => thr.threadId !== selectedThreadId).length,
    [archivedThreadChoices, selectedThreadId, showArchivedThreads],
  );
  const visibleThreadChoices = useMemo(
    () =>
      showArchivedThreads
        ? threadChoices
        : threadChoices.filter((thr) => !thr.archivedAt || thr.threadId === selectedThreadId),
    [selectedThreadId, showArchivedThreads, threadChoices],
  );

  const handleAddDeliverable = () => {
    const cleanRef = delivRef.trim();
    if (!cleanRef) return;
    const cleanLabel = delivLabel.trim() || cleanRef;
    setPendingDeliverables((prev) => [
      ...prev,
      {
        kind: delivKind,
        label: cleanLabel.slice(0, 160),
        ref: cleanRef.slice(0, 500),
      },
    ]);
    setDelivRef("");
    setDelivLabel("");
  };

  const handleModalOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && (submitting || submittingRef.current)) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const handleSubmit = async (mode: "save_only" | "save_and_dispatch") => {
    if (!actorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const cleanTitle = title.trim();
    if (!cleanTitle || submittingRef.current || submitting) return;

    submittingRef.current = true;
    const seq = ++submitSeqRef.current;
    setSubmittingMode(mode);
    const isStale = () => !mountedRef.current || seq !== submitSeqRef.current;

    try {
      if (isEditing && editingTask && hostEntry.updateBotTask) {
        const init = initialDraftRef.current;
        const cleanParent = parentTaskId.trim();
        const cleanBlocked = blockedReason.trim();
        const cleanSpec = openspecRef.trim();

        const patch: Parameters<NonNullable<TeamCollabHostEntry["updateBotTask"]>>[0] = {
          actorMemberId,
          taskId: editingTask.taskId,
          title: cleanTitle,
          summary,
        };

        if (init && status !== init.status) {
          patch.status = status;
        }
        if (init && priority !== init.priority) {
          patch.priority = priority;
        }
        if (init && ownerBotId !== init.ownerBotId) {
          patch.ownerBotId = ownerBotId;
        }
        if (init && selectedThreadId !== init.sourceThreadId) {
          patch.sourceThreadId = selectedThreadId;
        }
        if (init && cleanParent !== init.parentTaskId) {
          patch.parentTaskId = cleanParent ? cleanParent : null;
        }
        if (init && !stringArraysEqual(parsedDependsOn, init.dependsOn)) {
          patch.dependsOn = parsedDependsOn;
        }
        if (init && cleanBlocked !== init.blockedReason) {
          patch.blockedReason = cleanBlocked ? cleanBlocked : null;
        }
        if (init && cleanSpec !== init.openspecRef) {
          patch.openspecRef = cleanSpec ? cleanSpec : null;
        }
        if (init && !stringArraysEqual(parsedCriteria, init.acceptanceCriteria)) {
          patch.acceptanceCriteria = mapCriterionLinesPreservingState(
            parsedCriteria,
            init.initialCriteriaItems,
          );
        }
        if (pendingDeliverables.length > 0) {
          patch.deliverablesAdd = pendingDeliverables;
        }
        if (removedDeliverableIds.length > 0) {
          patch.deliverablesRemoveIds = removedDeliverableIds;
        }

        const res = await hostEntry.updateBotTask(patch);
        if (isStale()) {
          if (mountedRef.current) {
            onSaved?.(res.task, { lingeringAgents: res.lingeringAgents });
          }
          return;
        }
        if (res.lingeringAgents && res.lingeringAgents.length > 0) {
          toast.show(
            t("bots.tasksToastSavedWithLingering", { count: res.lingeringAgents.length }),
            { variant: "warning" },
          );
        } else {
          toast.show(t("bots.tasksToastSaved"), { variant: "success" });
        }
        onSaved?.(res.task, { lingeringAgents: res.lingeringAgents });
        onOpenChange(false);
        return;
      }

      if (!isEditing && hostEntry.createBotTask) {
        const res = await hostEntry.createBotTask({
          actorMemberId,
          ownerBotId,
          title: cleanTitle,
          summary,
          status: "pending",
          priority,
          ...(parentTaskId.trim() ? { parentTaskId: parentTaskId.trim() } : {}),
          ...(parsedDependsOn.length > 0 ? { dependsOn: parsedDependsOn } : {}),
          ...(openspecRef.trim() ? { openspecRef: openspecRef.trim() } : {}),
          ...(blockedReason.trim() ? { blockedReason: blockedReason.trim() } : {}),
          ...(parsedCriteria.length > 0
            ? {
                acceptanceCriteria: parsedCriteria
                  .slice(0, BOT_TASK_MAX_ACCEPTANCE_CRITERIA)
                  .map((text) => ({
                    text,
                    done: false,
                  })),
              }
            : {}),
          ...(selectedThreadId ? { sourceThreadId: selectedThreadId } : {}),
        });
        let finalTask = res.task;
        if (isStale()) {
          if (mountedRef.current) {
            onSaved?.(finalTask);
          }
          return;
        }
        if (pendingDeliverables.length > 0 && hostEntry.updateBotTask) {
          try {
            const updated = await hostEntry.updateBotTask({
              actorMemberId,
              taskId: res.task.taskId,
              deliverablesAdd: pendingDeliverables,
            });
            finalTask = updated.task;
            if (isStale()) {
              if (mountedRef.current) {
                onSaved?.(finalTask);
              }
              return;
            }
          } catch (delivError) {
            if (isStale()) {
              if (mountedRef.current) {
                onSaved?.(finalTask);
              }
              return;
            }
            toast.error(
              t("bots.tasksToastCreatedDeliverablesFailed", {
                error: delivError instanceof Error ? delivError.message : String(delivError),
              }),
            );
            onSaved?.(finalTask);
            onOpenChange(false);
            return;
          }
        }

        if (mode === "save_and_dispatch" && hostEntry.dispatchBotTask) {
          try {
            const dispatched = await hostEntry.dispatchBotTask({
              actorMemberId,
              taskId: finalTask.taskId,
              ...(selectedThreadId ? { threadId: selectedThreadId } : {}),
              ignoreDependencies: false,
            });
            if (isStale()) {
              if (mountedRef.current) {
                onSaved?.(dispatched.task);
              }
              return;
            }
            toast.show(t("bots.tasksToastCreatedAndDispatched"), { variant: "success" });
            onSaved?.(dispatched.task, { dispatchedThreadId: dispatched.threadId });
            onOpenChange(false);
            return;
          } catch (dispatchError) {
            if (isStale()) {
              if (mountedRef.current) {
                onSaved?.(finalTask);
              }
              return;
            }
            toast.error(
              t("bots.tasksToastCreatedDispatchFailed", {
                error:
                  dispatchError instanceof Error ? dispatchError.message : String(dispatchError),
              }),
            );
            onSaved?.(finalTask);
            onOpenChange(false);
            return;
          }
        }

        toast.show(t("bots.tasksToastCreated"), { variant: "success" });
        onSaved?.(finalTask);
        onOpenChange(false);
      }
    } catch (error) {
      if (isStale()) return;
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (seq === submitSeqRef.current) {
        submittingRef.current = false;
        if (mountedRef.current) {
          setSubmittingMode(null);
        }
      }
    }
  };

  const canSave = Boolean(actorMemberId && title.trim() && !submitting);
  const showDualCreateActions = !isEditing && Boolean(hostEntry.dispatchBotTask);
  const showBlockedHint =
    isEditing &&
    !advancedOpen &&
    (status === "blocked" || status === "waiting" || Boolean(blockedReason.trim()));

  return (
    <Modal
      open={open}
      onOpenChange={handleModalOpenChange}
      title={isEditing ? t("bots.tasksModalEditTitle") : t("bots.tasksModalCreateTitle")}
      icon={<Icon name="ListChecks" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content>
        <View style={styles.root}>
          <View style={styles.field}>
            <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
              {t("bots.tasksFieldTitle")}
            </Text>
            <TextInput
              testID="bot-task-editor-title-input"
              value={title}
              onChangeText={setTitle}
              placeholder={t("bots.tasksFieldTitlePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            />
          </View>

          <View style={styles.field}>
            <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
              {t("bots.tasksFieldSummary")}
            </Text>
            <TextInput
              testID="bot-task-editor-summary-input"
              value={summary}
              onChangeText={setSummary}
              multiline
              numberOfLines={3}
              placeholder={t("bots.tasksFieldSummaryPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.textarea,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            />
          </View>

          <View style={styles.field}>
            <View style={styles.labelBetweenRow}>
              <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                {t("bots.tasksLinkedThreadLabel")}
              </Text>
              {hiddenArchivedCount > 0 ||
              (showArchivedThreads && archivedThreadChoices.length > 0) ? (
                <Pressable
                  testID="bot-task-editor-show-archived-toggle"
                  accessibilityRole="button"
                  onPress={() => setShowArchivedThreads((prev) => !prev)}
                  style={styles.inlineTextLink}
                >
                  <Text style={{ fontSize: 11, color: theme.colors.accent, fontWeight: "500" }}>
                    {showArchivedThreads
                      ? t("bots.tasksHideArchivedThreads")
                      : t("bots.tasksShowArchivedThreads", { count: hiddenArchivedCount })}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <View style={styles.chipRow}>
              <Pressable
                testID="bot-task-editor-thread-none"
                accessibilityRole="button"
                accessibilityState={{ selected: selectedThreadId === null }}
                onPress={() => setSelectedThreadId(null)}
                style={[
                  styles.chipBtn,
                  {
                    backgroundColor:
                      selectedThreadId === null ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor:
                      selectedThreadId === null ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: selectedThreadId === null ? "600" : "400",
                    color:
                      selectedThreadId === null
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                  }}
                >
                  {t("bots.tasksLinkedThreadNone")}
                </Text>
              </Pressable>
              {visibleThreadChoices.map((thr) => {
                const active = selectedThreadId === thr.threadId;
                const kind = resolveBotThreadKind(thr);
                let kindKey:
                  | "bots.threadKindHuman"
                  | "bots.threadKindDelegation"
                  | "bots.threadKindSchedule" = "bots.threadKindHuman";
                if (kind === "delegation") {
                  kindKey = "bots.threadKindDelegation";
                } else if (kind === "schedule") {
                  kindKey = "bots.threadKindSchedule";
                }
                const isArchived = Boolean(thr.archivedAt);
                const archKey =
                  thr.archivedReason === "user"
                    ? "bots.threadLifecycleUserArchived"
                    : "bots.threadLifecycleArchived";
                return (
                  <Pressable
                    key={thr.threadId}
                    testID={`bot-task-editor-thread-${thr.threadId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setSelectedThreadId(thr.threadId)}
                    style={[
                      styles.chipBtn,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      }}
                    >
                      {thr.title}
                      {kind !== "human" ? ` · ${t(kindKey)}` : ""}
                      {isArchived ? ` · ${t(archKey)}` : ""}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {(() => {
              const chosen = selectedThreadId
                ? threadChoices.find((thr) => thr.threadId === selectedThreadId)
                : null;
              if (!chosen?.archivedAt || chosen.archivedReason === "paseo_archived") {
                return null;
              }
              const effectiveStatus = isEditing ? status : "pending";
              if (!isBotTaskActiveStatus(effectiveStatus)) {
                return null;
              }
              const initSourceThreadId =
                initialDraftRef.current?.sourceThreadId ?? editingTask?.sourceThreadId ?? null;
              const initOwnerBotId =
                initialDraftRef.current?.ownerBotId ?? editingTask?.ownerBotId ?? bot.id;
              const initStatus =
                initialDraftRef.current?.status ?? editingTask?.status ?? "pending";
              const threadBindingChanged =
                selectedThreadId !== initSourceThreadId || ownerBotId !== initOwnerBotId;
              const shouldShowHint =
                !isEditing ||
                threadBindingChanged ||
                (chosen.archivedReason === "tasks_completed" &&
                  isBotTaskTerminalStatus(initStatus));
              if (shouldShowHint) {
                return (
                  <Text
                    testID="bot-task-editor-thread-reopen-hint"
                    style={{ fontSize: 11, color: theme.colors.statusWarning }}
                  >
                    {t("bots.tasksThreadReopenHint")}
                  </Text>
                );
              }
              return null;
            })()}
          </View>

          <Pressable
            testID="bot-task-editor-advanced-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: advancedOpen }}
            onPress={() => setAdvancedOpen((prev) => !prev)}
            style={[
              styles.advancedToggle,
              {
                borderBottomColor: theme.colors.border,
              },
            ]}
          >
            <Icon
              name={advancedOpen ? "ChevronDown" : "ChevronRight"}
              size={13}
              color={theme.colors.foregroundMuted}
            />
            <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
              {t("bots.tasksAdvancedToggle")}
            </Text>
            {showBlockedHint ? (
              <View
                style={[
                  styles.hintChip,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.statusWarning,
                  },
                ]}
              >
                <Text style={{ fontSize: 10, color: theme.colors.statusWarning }}>
                  {t(getBotTaskStatusLabelKey(status === "waiting" ? "waiting" : "blocked"))}
                </Text>
              </View>
            ) : null}
          </Pressable>

          {advancedOpen ? (
            <View
              testID="bot-task-editor-advanced-section"
              style={[styles.advancedSection, { borderColor: theme.colors.border }]}
            >
              {isEditing && editingTask ? (
                <View style={styles.readonlyIdRow}>
                  <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.tasksFieldTaskId")}
                  </Text>
                  <Text
                    testID="bot-task-editor-task-id"
                    selectable
                    style={[styles.readonlyId, { color: theme.colors.foregroundMuted }]}
                  >
                    {editingTask.taskId}
                  </Text>
                </View>
              ) : null}

              <View style={styles.field}>
                <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.tasksFieldPriority")}
                </Text>
                <View style={styles.chipRow}>
                  {ALL_PRIORITIES.map((p) => {
                    const active = priority === p;
                    return (
                      <Pressable
                        key={p}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setPriority(p)}
                        style={[
                          styles.chipBtn,
                          {
                            backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: active ? "600" : "400",
                            color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          }}
                        >
                          {t(getBotTaskPriorityLabelKey(p))}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              {isEditing ? (
                <View style={styles.field}>
                  <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.tasksFieldStatus")}
                  </Text>
                  <View style={styles.chipRow}>
                    {ALL_STATUSES.map((st) => {
                      const active = status === st;
                      return (
                        <Pressable
                          key={st}
                          testID={`bot-task-editor-status-${st}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          onPress={() => setStatus(st)}
                          style={[
                            styles.chipBtn,
                            {
                              backgroundColor: active
                                ? theme.colors.surface2
                                : theme.colors.surface1,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: active ? "600" : "400",
                              color: active
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
                            }}
                          >
                            {t(getBotTaskStatusLabelKey(st))}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <View style={styles.field}>
                <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.tasksFieldOwnerBot")}
                </Text>
                <View style={styles.chipRow}>
                  {botOptions.map((opt) => {
                    const active = ownerBotId === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        testID={`bot-task-editor-owner-${opt.id}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => {
                          if (opt.id !== ownerBotId) {
                            setOwnerBotId(opt.id);
                            setSelectedThreadId(null);
                            setShowArchivedThreads(false);
                          }
                        }}
                        style={[
                          styles.chipBtn,
                          {
                            backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: active ? "600" : "400",
                            color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          }}
                        >
                          {opt.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              {isEditing || status === "blocked" || status === "waiting" ? (
                <View style={styles.field}>
                  <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.tasksFieldBlockedReason")}
                  </Text>
                  <TextInput
                    testID="bot-task-editor-blocked-input"
                    value={blockedReason}
                    onChangeText={setBlockedReason}
                    placeholder={t("bots.tasksFieldBlockedReasonPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      {
                        color: theme.colors.foreground,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  />
                </View>
              ) : null}

              <View style={styles.field}>
                <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.tasksFieldParentTask")}
                </Text>
                <TextInput
                  testID="bot-task-editor-parent-input"
                  value={parentTaskId}
                  onChangeText={setParentTaskId}
                  placeholder={t("bots.tasksFieldParentTaskPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.input,
                    {
                      color: theme.colors.foreground,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.tasksFieldDependsOn")}
                </Text>
                <TextInput
                  testID="bot-task-editor-depends-input"
                  value={dependsOnText}
                  onChangeText={setDependsOnText}
                  placeholder={t("bots.tasksFieldDependsOnPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.input,
                    {
                      color: theme.colors.foreground,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.tasksFieldOpenspecRef")}
                </Text>
                <TextInput
                  testID="bot-task-editor-openspec-input"
                  value={openspecRef}
                  onChangeText={setOpenspecRef}
                  placeholder={t("bots.tasksFieldOpenspecRefPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.input,
                    {
                      color: theme.colors.foreground,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.tasksFieldCriteria")}
                </Text>
                <TextInput
                  testID="bot-task-editor-criteria-input"
                  value={criteriaText}
                  onChangeText={setCriteriaText}
                  multiline
                  numberOfLines={3}
                  placeholder={t("bots.tasksFieldCriteriaPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={[
                    styles.textarea,
                    {
                      color: theme.colors.foreground,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[styles.label, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.tasksFieldDeliverables")}
                </Text>
                {visibleExistingDeliverables.map((d) => (
                  <View
                    key={d.deliverableId}
                    style={[
                      styles.delivRow,
                      { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                    ]}
                  >
                    <Icon
                      name={d.kind === "pr" ? "GitPullRequest" : "FileText"}
                      size={12}
                      color={theme.colors.accent}
                    />
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}
                    >
                      {d.label !== d.ref ? `${d.label} (${d.ref})` : d.ref}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={4}
                      onPress={() => setRemovedDeliverableIds((prev) => [...prev, d.deliverableId])}
                    >
                      <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  </View>
                ))}
                {pendingDeliverables.map((d, idx) => (
                  <View
                    key={`pending:${idx}:${d.ref}`}
                    style={[
                      styles.delivRow,
                      { backgroundColor: theme.colors.surface2, borderColor: theme.colors.accent },
                    ]}
                  >
                    <Icon name="Plus" size={11} color={theme.colors.accent} />
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: 11, color: theme.colors.foreground, flex: 1 }}
                    >
                      {t(getDeliverableKindLabelKey(d.kind))}: {d.ref}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={4}
                      onPress={() =>
                        setPendingDeliverables((prev) => prev.filter((_, i) => i !== idx))
                      }
                    >
                      <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                    </Pressable>
                  </View>
                ))}
                <View style={styles.chipRow}>
                  {DELIVERABLE_KINDS.map((kind) => {
                    const active = delivKind === kind;
                    return (
                      <Pressable
                        key={kind}
                        accessibilityRole="button"
                        onPress={() => setDelivKind(kind)}
                        style={[
                          styles.miniChip,
                          {
                            backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            fontSize: 10,
                            color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                          }}
                        >
                          {t(getDeliverableKindLabelKey(kind))}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <View style={styles.addDelivRow}>
                  <TextInput
                    value={delivRef}
                    onChangeText={setDelivRef}
                    placeholder={t("bots.tasksAddDeliverablePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      styles.flexInput,
                      {
                        color: theme.colors.foreground,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  />
                  <TextInput
                    value={delivLabel}
                    onChangeText={setDelivLabel}
                    placeholder={t("bots.tasksAddDeliverableLabelPlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[
                      styles.input,
                      styles.labelInput,
                      {
                        color: theme.colors.foreground,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  />
                  <Pressable
                    accessibilityRole="button"
                    disabled={!delivRef.trim()}
                    onPress={handleAddDeliverable}
                    style={[
                      styles.smallBtn,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        opacity: delivRef.trim() ? 1 : 0.45,
                      },
                    ]}
                  >
                    <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                      {t("bots.tasksAddDeliverableAction")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            </View>
          ) : null}

          <View style={styles.footer}>
            <Pressable
              testID="bot-task-editor-cancel-btn"
              accessibilityRole="button"
              disabled={submitting}
              onPress={() => handleModalOpenChange(false)}
              style={[
                styles.footerCancelLink,
                {
                  opacity: submitting ? 0.5 : 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t("bots.cancelAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="bot-task-editor-submit-btn"
              accessibilityRole="button"
              disabled={!canSave}
              onPress={() => void handleSubmit("save_only")}
              style={[
                styles.footerBtn,
                showDualCreateActions
                  ? {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.accent,
                      opacity: canSave ? 1 : 0.5,
                    }
                  : {
                      backgroundColor: theme.colors.accent,
                      borderColor: theme.colors.accent,
                      opacity: canSave ? 1 : 0.5,
                    },
              ]}
            >
              <Text
                style={{
                  color: showDualCreateActions ? theme.colors.accent : accentFg,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {submittingMode === "save_only"
                  ? t("bots.savingAction")
                  : t(isEditing ? "bots.tasksSaveSubmit" : "bots.tasksCreateSubmit")}
              </Text>
            </Pressable>
            {showDualCreateActions ? (
              <Pressable
                testID="bot-task-editor-submit-dispatch-btn"
                accessibilityRole="button"
                disabled={!canSave}
                onPress={() => void handleSubmit("save_and_dispatch")}
                style={[
                  styles.footerBtn,
                  styles.footerPrimaryWithIcon,
                  {
                    backgroundColor: theme.colors.accent,
                    borderColor: theme.colors.accent,
                    opacity: canSave ? 1 : 0.5,
                  },
                ]}
              >
                <Icon name="Play" size={11} color={accentFg} />
                <Text style={{ color: accentFg, fontSize: 12, fontWeight: "600" }}>
                  {submittingMode === "save_and_dispatch"
                    ? t("bots.savingAction")
                    : t("bots.tasksCreateAndDispatchSubmit")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 10,
  },
  field: {
    gap: 5,
  },
  labelBetweenRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  inlineTextLink: {
    paddingHorizontal: 2,
    paddingVertical: 2,
    backgroundColor: "transparent",
    borderWidth: 0,
  },
  label: {
    fontSize: 11,
    fontWeight: "600",
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
  },
  textarea: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
    minHeight: 62,
    textAlignVertical: "top",
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  miniChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  delivRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  addDelivRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  flexInput: {
    flex: 1,
    minWidth: 0,
  },
  labelInput: {
    width: 110,
  },
  smallBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  advancedToggle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: "transparent",
    borderWidth: 0,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderRadius: 0,
    paddingHorizontal: 2,
    paddingVertical: 8,
  },
  hintChip: {
    marginLeft: "auto",
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  advancedSection: {
    gap: 10,
    paddingLeft: 10,
    borderLeftWidth: 2,
  },
  readonlyIdRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  readonlyId: {
    fontSize: 11,
  },
  footer: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 6,
  },
  footerBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  footerCancelLink: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 0,
    backgroundColor: "transparent",
    justifyContent: "center",
    alignItems: "center",
  },
  footerPrimaryWithIcon: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
});
