import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  type BotDefinition,
  type BotTaskDeliverable,
  type BotTaskDeliverableInput,
  type BotTaskDeliverableKind,
  type BotTaskPriority,
  type BotTaskRecord,
  type BotTaskStatus,
} from "../shared/contracts.js";
import { getBotTaskPriorityLabelKey, getBotTaskStatusLabelKey } from "./bot-task-timeline-card.js";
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
  sourceThreadId?: string | null;
  onSaved?(task: BotTaskRecord): void;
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
  sourceThreadId = null,
  onSaved,
}: BotTaskEditorModalProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const isEditing = Boolean(editingTask);

  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [status, setStatus] = useState<BotTaskStatus>("pending");
  const [priority, setPriority] = useState<BotTaskPriority>("normal");
  const [ownerBotId, setOwnerBotId] = useState(bot.id);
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

  const [botOptions, setBotOptions] = useState<Array<{ id: string; name: string }>>([
    { id: bot.id, name: bot.name },
  ]);
  const [submitting, setSubmitting] = useState(false);

  const mountedRef = useRef(true);
  const botsSeqRef = useRef(0);
  const lastInitKeyRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  let sessionKey: string | null = null;
  if (open) {
    sessionKey = editingTask ? `edit:${editingTask.taskId}` : `create:${bot.id}`;
  }

  useEffect(() => {
    if (!open || !sessionKey) {
      lastInitKeyRef.current = null;
      return;
    }
    if (lastInitKeyRef.current === sessionKey) {
      return;
    }
    lastInitKeyRef.current = sessionKey;
    if (editingTask) {
      setTitle(editingTask.title);
      setSummary(editingTask.summary);
      setStatus(editingTask.status);
      setPriority(editingTask.priority);
      setOwnerBotId(editingTask.ownerBotId);
      setParentTaskId(editingTask.parentTaskId ?? "");
      setDependsOnText(editingTask.dependsOn.join(", "));
      setBlockedReason(editingTask.blockedReason ?? "");
      setOpenspecRef(editingTask.openspecRef ?? "");
      setCriteriaText(editingTask.acceptanceCriteria.join("\n"));
      setExistingDeliverables(editingTask.deliverables);
    } else {
      setTitle("");
      setSummary("");
      setStatus("pending");
      setPriority("normal");
      setOwnerBotId(bot.id);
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
  }, [bot.id, editingTask, open, sessionKey]);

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

  const handleSubmit = async () => {
    if (!actorMemberId) {
      toast.error(t("bots.needActorNotice"));
      return;
    }
    const cleanTitle = title.trim();
    if (!cleanTitle || submitting) return;

    setSubmitting(true);
    try {
      if (isEditing && editingTask && hostEntry.updateBotTask) {
        const cleanParent = parentTaskId.trim();
        const cleanBlocked = blockedReason.trim();
        const cleanSpec = openspecRef.trim();

        const nextParentPatch: { parentTaskId?: string | null } = {};
        if (cleanParent) {
          nextParentPatch.parentTaskId = cleanParent;
        } else if (editingTask.parentTaskId) {
          nextParentPatch.parentTaskId = null;
        }

        const nextBlockedPatch: { blockedReason?: string | null } = {};
        if (cleanBlocked) {
          nextBlockedPatch.blockedReason = cleanBlocked;
        } else if (editingTask.blockedReason) {
          nextBlockedPatch.blockedReason = null;
        }

        const nextSpecPatch: { openspecRef?: string | null } = {};
        if (cleanSpec) {
          nextSpecPatch.openspecRef = cleanSpec;
        } else if (editingTask.openspecRef) {
          nextSpecPatch.openspecRef = null;
        }

        const res = await hostEntry.updateBotTask({
          actorMemberId,
          taskId: editingTask.taskId,
          title: cleanTitle,
          summary,
          status,
          priority,
          ownerBotId,
          ...nextParentPatch,
          dependsOn: parsedDependsOn,
          ...nextBlockedPatch,
          ...nextSpecPatch,
          acceptanceCriteria: parsedCriteria,
          ...(pendingDeliverables.length > 0 ? { deliverablesAdd: pendingDeliverables } : {}),
          ...(removedDeliverableIds.length > 0
            ? { deliverablesRemoveIds: removedDeliverableIds }
            : {}),
        });
        toast.show(t("bots.tasksToastSaved", { id: res.task.taskId }), { variant: "success" });
        onSaved?.(res.task);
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
          ...(parsedCriteria.length > 0 ? { acceptanceCriteria: parsedCriteria } : {}),
          ...(sourceThreadId ? { sourceThreadId } : {}),
        });
        let finalTask = res.task;
        if (pendingDeliverables.length > 0 && hostEntry.updateBotTask) {
          const updated = await hostEntry.updateBotTask({
            actorMemberId,
            taskId: res.task.taskId,
            deliverablesAdd: pendingDeliverables,
          });
          finalTask = updated.task;
        }
        toast.show(t("bots.tasksToastCreated", { id: finalTask.taskId }), { variant: "success" });
        onSaved?.(finalTask);
        onOpenChange(false);
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const canSave = Boolean(actorMemberId && title.trim() && !submitting);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={
        isEditing && editingTask
          ? t("bots.tasksModalEditTitle", { id: editingTask.taskId })
          : t("bots.tasksModalCreateTitle")
      }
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
                    onPress={() => setOwnerBotId(opt.id)}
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
                  {d.kind}: {d.ref}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={() => setPendingDeliverables((prev) => prev.filter((_, i) => i !== idx))}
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
                      {kind}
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

          <View style={styles.footer}>
            <Pressable
              accessibilityRole="button"
              onPress={() => onOpenChange(false)}
              style={[
                styles.footerBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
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
              onPress={() => void handleSubmit()}
              style={[
                styles.footerBtn,
                {
                  backgroundColor: theme.colors.accent,
                  borderColor: theme.colors.accent,
                  opacity: canSave ? 1 : 0.5,
                },
              ]}
            >
              <Text style={{ color: "#ffffff", fontSize: 12, fontWeight: "600" }}>
                {submitting
                  ? t("bots.savingAction")
                  : t(isEditing ? "bots.tasksSaveSubmit" : "bots.tasksCreateSubmit")}
              </Text>
            </Pressable>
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
  footer: {
    flexDirection: "row",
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
});
