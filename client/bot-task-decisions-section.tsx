import React, { useEffect, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  type BotTaskAutoDecisionSummary,
  type BotTaskDecision,
  type DecisionRollbackCost,
  type DecisionStatus,
} from "../shared/contracts.js";
import { pickReadableForeground, withColorAlpha } from "./appearance.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

function formatDecisionTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function resolveDecisionChipMeta(summary: BotTaskAutoDecisionSummary, theme: PluginTheme) {
  if (summary.pendingReviewCount > 0) {
    return {
      icon: "Clock" as const,
      color: theme.colors.statusWarning,
      labelKey: "bots.tasksDecisionChipPending" as const,
      count: summary.pendingReviewCount,
    };
  }
  if (summary.autoAppliedCount > 0) {
    return {
      icon: "ShieldCheck" as const,
      color: theme.colors.statusSuccess,
      labelKey: "bots.tasksDecisionChipAuto" as const,
      count: summary.autoAppliedCount,
    };
  }
  if (summary.shadowCount > 0) {
    return {
      icon: "Shield" as const,
      color: theme.colors.foregroundMuted,
      labelKey: "bots.tasksDecisionChipShadow" as const,
      count: summary.shadowCount,
    };
  }
  if (summary.overriddenCount > 0) {
    return {
      icon: "RotateCcw" as const,
      color: theme.colors.statusDanger,
      labelKey: "bots.tasksDecisionChipOverridden" as const,
      count: summary.overriddenCount,
    };
  }
  return {
    icon: "User" as const,
    color: theme.colors.foregroundMuted,
    labelKey: "bots.tasksDecisionChipEscalated" as const,
    count: summary.escalatedCount > 0 ? summary.escalatedCount : summary.total,
  };
}

function resolveDecisionStatusMeta(status: DecisionStatus, theme: PluginTheme) {
  switch (status) {
    case "pending_review":
      return {
        labelKey: "bots.tasksDecisionStatusPending" as const,
        color: theme.colors.statusWarning,
      };
    case "auto_applied":
      return {
        labelKey: "bots.tasksDecisionStatusAuto" as const,
        color: theme.colors.statusSuccess,
      };
    case "committed":
      return {
        labelKey: "bots.tasksDecisionStatusCommitted" as const,
        color: theme.colors.accent,
      };
    case "shadow":
      return {
        labelKey: "bots.tasksDecisionStatusShadow" as const,
        color: theme.colors.foregroundMuted,
      };
    case "overridden":
      return {
        labelKey: "bots.tasksDecisionStatusOverridden" as const,
        color: theme.colors.statusDanger,
      };
    case "escalated_human":
    default:
      return {
        labelKey: "bots.tasksDecisionStatusEscalated" as const,
        color: theme.colors.foregroundMuted,
      };
  }
}

function resolveRollbackLabelKey(cost: DecisionRollbackCost) {
  switch (cost) {
    case "trivial":
      return "bots.tasksDecisionRollbackTrivial" as const;
    case "low":
      return "bots.tasksDecisionRollbackLow" as const;
    case "high":
      return "bots.tasksDecisionRollbackHigh" as const;
    case "irreversible":
      return "bots.tasksDecisionRollbackIrreversible" as const;
    case "medium":
    default:
      return "bots.tasksDecisionRollbackMedium" as const;
  }
}

export interface BotTaskDecisionChipProps {
  taskId: string;
  summary: BotTaskAutoDecisionSummary | null | undefined;
  theme: PluginTheme;
}

export function BotTaskDecisionChip({ taskId, summary, theme }: BotTaskDecisionChipProps) {
  const { t } = useTeamCollabTranslation();
  if (!summary || summary.total <= 0) {
    return null;
  }
  const meta = resolveDecisionChipMeta(summary, theme);
  return (
    <View
      testID={`bot-task-decision-chip-${taskId}`}
      style={[
        styles.metaChip,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: meta.color,
        },
      ]}
    >
      <Icon name={meta.icon} size={10} color={meta.color} />
      <Text numberOfLines={1} style={{ fontSize: 10, fontWeight: "600", color: meta.color }}>
        {t(meta.labelKey, { count: meta.count })}
      </Text>
    </View>
  );
}

export interface BotTaskDecisionsSectionProps {
  taskId: string;
  decisions: readonly BotTaskDecision[];
  canEdit: boolean;
  actorMemberId: string | null;
  hostEntry: TeamCollabHostEntry | null;
  theme: PluginTheme;
  onDecisionMutated?: (taskId: string) => void;
}

export function BotTaskDecisionsSection({
  taskId,
  decisions,
  canEdit,
  actorMemberId,
  hostEntry,
  theme,
  onDecisionMutated,
}: BotTaskDecisionsSectionProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const webNoOutlineStyle =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
  const webTextNoOutlineStyle =
    Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as TextStyle) : undefined;
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const dangerFg = pickReadableForeground(theme.colors.statusDanger);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingOverrideId, setEditingOverrideId] = useState<string | null>(null);
  const [choiceById, setChoiceById] = useState<Record<string, string>>({});
  const [noteById, setNoteById] = useState<Record<string, string>>({});
  const [busyDecisionId, setBusyDecisionId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const mutationSeqRef = useRef(0);
  const busyDecisionIdRef = useRef<string | null>(null);
  const prevTaskIdRef = useRef(taskId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevTaskIdRef.current !== taskId) {
      prevTaskIdRef.current = taskId;
      mutationSeqRef.current += 1;
      busyDecisionIdRef.current = null;
      setExpandedId(null);
      setEditingOverrideId(null);
      setChoiceById({});
      setNoteById({});
      setBusyDecisionId(null);
    }
  }, [taskId]);

  useEffect(() => {
    if (!editingOverrideId) return;
    const current = decisions.find((d) => d.decisionId === editingOverrideId);
    if (current && current.status === "overridden") {
      setEditingOverrideId(null);
    }
  }, [decisions, editingOverrideId]);

  if (decisions.length === 0) {
    return null;
  }

  const cleanActor = actorMemberId?.trim() || "";
  const canConfirmViaHost = Boolean(canEdit && cleanActor && hostEntry?.confirmBotDecision);
  const canOverrideViaHost = Boolean(canEdit && cleanActor && hostEntry?.overrideBotDecision);

  const handleConfirm = async (decision: BotTaskDecision) => {
    if (!canConfirmViaHost || !hostEntry?.confirmBotDecision || busyDecisionIdRef.current) {
      return;
    }
    const seq = ++mutationSeqRef.current;
    const capturedTaskId = taskId;
    busyDecisionIdRef.current = decision.decisionId;
    setBusyDecisionId(decision.decisionId);
    try {
      const res = await hostEntry.confirmBotDecision({
        actorMemberId: cleanActor,
        decisionId: decision.decisionId,
      });
      if (
        !mountedRef.current ||
        seq !== mutationSeqRef.current ||
        prevTaskIdRef.current !== capturedTaskId
      ) {
        return;
      }
      if (!res.ok) {
        toast.error(t("bots.tasksDecisionToastError", { error: "rejected" }));
        return;
      }
      toast.show(
        t(
          res.alreadyConfirmed
            ? "bots.tasksDecisionToastAlreadyConfirmed"
            : "bots.tasksDecisionToastConfirmed",
        ),
        { variant: "success" },
      );
      onDecisionMutated?.(capturedTaskId);
    } catch (error) {
      if (
        !mountedRef.current ||
        seq !== mutationSeqRef.current ||
        prevTaskIdRef.current !== capturedTaskId
      ) {
        return;
      }
      toast.error(
        t("bots.tasksDecisionToastError", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      if (mountedRef.current && seq === mutationSeqRef.current) {
        busyDecisionIdRef.current = null;
        setBusyDecisionId(null);
      }
    }
  };

  const handleSubmitOverride = async (decision: BotTaskDecision) => {
    if (!canOverrideViaHost || !hostEntry?.overrideBotDecision || busyDecisionIdRef.current) {
      return;
    }
    const overrideChoice = (choiceById[decision.decisionId] ?? "").trim();
    if (!overrideChoice) {
      toast.error(t("bots.tasksDecisionToastEmptyChoice"));
      return;
    }
    const overrideNote = (noteById[decision.decisionId] ?? "").trim();
    const seq = ++mutationSeqRef.current;
    const capturedTaskId = taskId;
    busyDecisionIdRef.current = decision.decisionId;
    setBusyDecisionId(decision.decisionId);
    try {
      const res = await hostEntry.overrideBotDecision({
        actorMemberId: cleanActor,
        decisionId: decision.decisionId,
        overrideChoice,
        ...(overrideNote ? { overrideNote } : {}),
      });
      if (
        !mountedRef.current ||
        seq !== mutationSeqRef.current ||
        prevTaskIdRef.current !== capturedTaskId
      ) {
        return;
      }
      if (!res.ok) {
        toast.error(t("bots.tasksDecisionToastError", { error: "rejected" }));
        return;
      }
      toast.show(t("bots.tasksDecisionToastOverridden"), { variant: "success" });
      if (res.circuitBreakerTripped) {
        toast.show(t("bots.tasksDecisionToastCircuitBreaker", { count: res.dailyOverrideCount }), {
          variant: "warning",
        });
      }
      setEditingOverrideId(null);
      setChoiceById((prev) => {
        const next = { ...prev };
        delete next[decision.decisionId];
        return next;
      });
      setNoteById((prev) => {
        const next = { ...prev };
        delete next[decision.decisionId];
        return next;
      });
      onDecisionMutated?.(capturedTaskId);
    } catch (error) {
      if (
        !mountedRef.current ||
        seq !== mutationSeqRef.current ||
        prevTaskIdRef.current !== capturedTaskId
      ) {
        return;
      }
      toast.error(
        t("bots.tasksDecisionToastError", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      if (mountedRef.current && seq === mutationSeqRef.current) {
        busyDecisionIdRef.current = null;
        setBusyDecisionId(null);
      }
    }
  };

  return (
    <View
      testID={`bot-task-decisions-section-${taskId}`}
      style={[styles.section, { backgroundColor: "transparent" }]}
    >
      <View style={styles.sectionHeader}>
        <Icon name="Shield" size={11} color={theme.colors.accent} />
        <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foreground }}>
          {t("bots.tasksDecisionSectionTitle", { count: decisions.length })}
        </Text>
      </View>

      <View style={styles.list}>
        {decisions.map((decision) => {
          const isExpanded = expandedId === decision.decisionId;
          const isEditingOverride = editingOverrideId === decision.decisionId;
          const isBusy = busyDecisionId === decision.decisionId;
          const statusMeta = resolveDecisionStatusMeta(decision.status, theme);
          const displayConclusion = decision.overrideChoice ?? decision.conclusion;

          const metaParts: string[] = [decision.riskTier];
          if (typeof decision.confidence === "number" && Number.isFinite(decision.confidence)) {
            metaParts.push(
              t("bots.tasksDecisionConfidenceMeta", {
                pct: Math.round(decision.confidence * 100),
              }),
            );
          }
          metaParts.push(
            t("bots.tasksDecisionPrecedentMeta", { count: decision.precedentIds.length }),
          );
          const overriddenTime = formatDecisionTime(decision.overriddenAt);
          const commitAfterTime = formatDecisionTime(decision.commitAfter);
          if (overriddenTime) {
            metaParts.push(
              t("bots.tasksDecisionMetaOverriddenAt", {
                time: overriddenTime,
              }),
            );
          } else if (commitAfterTime) {
            metaParts.push(
              t("bots.tasksDecisionMetaCommitAfter", {
                time: commitAfterTime,
              }),
            );
          } else {
            metaParts.push(t(resolveRollbackLabelKey(decision.rollbackCost)));
          }

          let showConfirm = false;
          let confirmLabelKey:
            | "bots.tasksDecisionActionConfirmPending"
            | "bots.tasksDecisionActionConfirmShadow" = "bots.tasksDecisionActionConfirmPending";
          let showOverride = false;
          let overrideLabelKey:
            | "bots.tasksDecisionActionOverrideAuto"
            | "bots.tasksDecisionActionOverridePending"
            | "bots.tasksDecisionActionOverrideSave" = "bots.tasksDecisionActionOverrideSave";

          if (decision.status === "pending_review") {
            showConfirm = canConfirmViaHost;
            confirmLabelKey = "bots.tasksDecisionActionConfirmPending";
            showOverride = canOverrideViaHost;
            overrideLabelKey = "bots.tasksDecisionActionOverridePending";
          } else if (decision.status === "shadow") {
            showConfirm = canConfirmViaHost;
            confirmLabelKey = "bots.tasksDecisionActionConfirmShadow";
            showOverride = canOverrideViaHost;
            overrideLabelKey = "bots.tasksDecisionActionOverrideSave";
          } else if (decision.status === "auto_applied" || decision.status === "committed") {
            showOverride = canOverrideViaHost;
            overrideLabelKey = "bots.tasksDecisionActionOverrideAuto";
          } else if (decision.status === "escalated_human") {
            showOverride = canOverrideViaHost;
            overrideLabelKey = "bots.tasksDecisionActionOverrideSave";
          }

          const hasActions = showConfirm || showOverride;

          return (
            <View
              key={decision.decisionId}
              style={[
                styles.itemCard,
                {
                  backgroundColor: isExpanded
                    ? theme.colors.surface2
                    : withColorAlpha(theme.colors.surface0, 0.68),
                  borderLeftWidth: 2,
                  borderLeftColor: isExpanded
                    ? statusMeta.color
                    : withColorAlpha(statusMeta.color, 0.5),
                },
              ]}
            >
              <Pressable
                testID={`bot-task-decision-row-${decision.decisionId}`}
                accessibilityRole="button"
                accessibilityState={{ expanded: isExpanded }}
                onPress={() => {
                  setExpandedId((prev) =>
                    prev === decision.decisionId ? null : decision.decisionId,
                  );
                }}
                style={[styles.collapsedRow, webNoOutlineStyle]}
              >
                <View
                  style={[
                    styles.statusTag,
                    {
                      borderColor: statusMeta.color,
                      backgroundColor: withColorAlpha(statusMeta.color, 0.12),
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 10, fontWeight: "600", color: statusMeta.color }}
                  >
                    {t(statusMeta.labelKey)}
                  </Text>
                </View>
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    fontSize: 11,
                    color: theme.colors.foreground,
                  }}
                >
                  {`${decision.topic} → ${displayConclusion}`}
                </Text>
                <Icon
                  name={isExpanded ? "ChevronUp" : "ChevronDown"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>

              {isExpanded ? (
                <View
                  testID={`bot-task-decision-expanded-${decision.decisionId}`}
                  style={[styles.expandedBody, { borderTopColor: theme.colors.border }]}
                >
                  <Text numberOfLines={1} style={{ fontSize: 11, color: theme.colors.foreground }}>
                    {decision.status === "overridden" && decision.overrideNote
                      ? `${decision.rationale ? `${decision.rationale} · ` : ""}${t("bots.tasksDecisionOverrideNotePrefix", { note: decision.overrideNote })}`
                      : decision.rationale || displayConclusion}
                  </Text>

                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                  >
                    {metaParts.join(" · ")}
                  </Text>

                  {hasActions && !isEditingOverride ? (
                    <View style={styles.actionsRow}>
                      {showConfirm ? (
                        <Pressable
                          testID={`bot-task-decision-confirm-${decision.decisionId}`}
                          accessibilityRole="button"
                          disabled={Boolean(busyDecisionId)}
                          onPress={() => {
                            void handleConfirm(decision);
                          }}
                          style={[
                            styles.actionBtn,
                            webNoOutlineStyle,
                            {
                              backgroundColor: theme.colors.accent,
                              borderColor: theme.colors.accent,
                              opacity: isBusy ? 0.6 : 1,
                            },
                          ]}
                        >
                          <Icon name="Check" size={10} color={accentFg} />
                          <Text
                            numberOfLines={1}
                            style={{ fontSize: 10, fontWeight: "600", color: accentFg }}
                          >
                            {t(confirmLabelKey)}
                          </Text>
                        </Pressable>
                      ) : null}

                      {showOverride ? (
                        <Pressable
                          testID={`bot-task-decision-override-${decision.decisionId}`}
                          accessibilityRole="button"
                          disabled={Boolean(busyDecisionId)}
                          onPress={() => {
                            setEditingOverrideId(decision.decisionId);
                            setChoiceById((prev) =>
                              decision.decisionId in prev
                                ? prev
                                : { ...prev, [decision.decisionId]: "" },
                            );
                          }}
                          style={[
                            styles.actionBtn,
                            webNoOutlineStyle,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor:
                                decision.status === "auto_applied" ||
                                decision.status === "committed"
                                  ? theme.colors.statusDanger
                                  : theme.colors.border,
                              opacity: isBusy ? 0.6 : 1,
                            },
                          ]}
                        >
                          <Icon
                            name="RotateCcw"
                            size={10}
                            color={
                              decision.status === "auto_applied" || decision.status === "committed"
                                ? theme.colors.statusDanger
                                : theme.colors.foreground
                            }
                          />
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 10,
                              fontWeight: "600",
                              color:
                                decision.status === "auto_applied" ||
                                decision.status === "committed"
                                  ? theme.colors.statusDanger
                                  : theme.colors.foreground,
                            }}
                          >
                            {t(overrideLabelKey)}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}

                  {hasActions && isEditingOverride ? (
                    <View
                      testID={`bot-task-decision-override-editor-${decision.decisionId}`}
                      style={[
                        styles.overrideEditor,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      {decision.options.length > 0 ? (
                        <View style={styles.optionPillsRow}>
                          {decision.options.map((opt, idx) => {
                            const selected = (choiceById[decision.decisionId] ?? "") === opt;
                            return (
                              <Pressable
                                key={`${decision.decisionId}:opt:${idx}`}
                                testID={`bot-task-decision-option-${decision.decisionId}-${idx}`}
                                accessibilityRole="button"
                                onPress={() => {
                                  setChoiceById((prev) => ({
                                    ...prev,
                                    [decision.decisionId]: opt,
                                  }));
                                }}
                                style={[
                                  styles.optionPill,
                                  webNoOutlineStyle,
                                  {
                                    borderColor: selected
                                      ? theme.colors.accent
                                      : theme.colors.border,
                                    backgroundColor: selected
                                      ? withColorAlpha(theme.colors.accent, 0.14)
                                      : theme.colors.surface1,
                                  },
                                ]}
                              >
                                <Text
                                  numberOfLines={1}
                                  style={{
                                    fontSize: 10,
                                    color: selected ? theme.colors.accent : theme.colors.foreground,
                                  }}
                                >
                                  {opt}
                                </Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      ) : null}

                      <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                        {t("bots.tasksDecisionOverrideChoiceLabel")}
                      </Text>
                      <TextInput
                        testID={`bot-task-decision-override-choice-${decision.decisionId}`}
                        value={choiceById[decision.decisionId] ?? ""}
                        maxLength={200}
                        placeholder={t("bots.tasksDecisionOverrideChoicePlaceholder")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        onChangeText={(text: string) => {
                          setChoiceById((prev) => ({ ...prev, [decision.decisionId]: text }));
                        }}
                        style={[
                          styles.textInput,
                          webTextNoOutlineStyle,
                          {
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface1,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            borderRadius: 6,
                          },
                        ]}
                      />

                      <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                        {t("bots.tasksDecisionOverrideNoteLabel")}
                      </Text>
                      <TextInput
                        testID={`bot-task-decision-override-note-${decision.decisionId}`}
                        value={noteById[decision.decisionId] ?? ""}
                        maxLength={500}
                        placeholder={t("bots.tasksDecisionOverrideNotePlaceholder")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        onChangeText={(text: string) => {
                          setNoteById((prev) => ({ ...prev, [decision.decisionId]: text }));
                        }}
                        style={[
                          styles.textInput,
                          webTextNoOutlineStyle,
                          {
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface1,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            borderRadius: 6,
                          },
                        ]}
                      />

                      <View style={styles.actionsRow}>
                        <Pressable
                          testID={`bot-task-decision-override-submit-${decision.decisionId}`}
                          accessibilityRole="button"
                          disabled={Boolean(busyDecisionId)}
                          onPress={() => {
                            void handleSubmitOverride(decision);
                          }}
                          style={[
                            styles.actionBtn,
                            webNoOutlineStyle,
                            {
                              backgroundColor: theme.colors.statusDanger,
                              borderColor: theme.colors.statusDanger,
                              opacity: isBusy ? 0.6 : 1,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={{ fontSize: 10, fontWeight: "600", color: dangerFg }}
                          >
                            {t("bots.tasksDecisionOverrideSubmit")}
                          </Text>
                        </Pressable>

                        <Pressable
                          testID={`bot-task-decision-override-cancel-${decision.decisionId}`}
                          accessibilityRole="button"
                          disabled={isBusy}
                          onPress={() => {
                            setEditingOverrideId(null);
                          }}
                          style={[
                            styles.actionBtn,
                            webNoOutlineStyle,
                            {
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            numberOfLines={1}
                            style={{ fontSize: 10, color: theme.colors.foregroundMuted }}
                          >
                            {t("bots.tasksDecisionOverrideCancel")}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  metaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 2,
    maxWidth: "100%",
  },
  section: {
    borderWidth: 0,
    borderRadius: 6,
    paddingVertical: 4,
    paddingHorizontal: 2,
    gap: 6,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  list: {
    gap: 5,
  },
  itemCard: {
    borderWidth: 0,
    borderRadius: 6,
    overflow: "hidden",
  },
  collapsedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 28,
    maxHeight: 32,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  statusTag: {
    borderWidth: 1,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    flexShrink: 0,
  },
  expandedBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 4,
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingTop: 2,
  },
  actionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  overrideEditor: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 6,
    gap: 5,
    marginTop: 2,
  },
  optionPillsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
  },
  optionPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
    maxWidth: "100%",
  },
  textInput: {
    fontSize: 11,
    minHeight: 28,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
});
