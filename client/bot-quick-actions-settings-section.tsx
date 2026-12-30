import React, { useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import {
  BOT_QUICK_ACTION_ID_MAX_LEN,
  BOT_QUICK_ACTION_LABEL_MAX_LEN,
  BOT_QUICK_ACTION_PROMPT_MAX_LEN,
  MAX_BOT_QUICK_ACTIONS,
  type BotQuickAction,
} from "../shared/contracts.js";
import { botFormStyles } from "./bot-form-fields.js";
import { useTeamCollabTranslation } from "./messages.js";

export type QuickActionValidationErrorCode =
  | "label_required"
  | "label_too_long"
  | "prompt_required"
  | "prompt_too_long"
  | "duplicate_id";

export interface BotQuickActionsValidationResult {
  valid: boolean;
  tooMany: boolean;
  itemErrors: Record<number, QuickActionValidationErrorCode[]>;
}

export function validateBotQuickActionsDraft(
  items: readonly BotQuickAction[],
): BotQuickActionsValidationResult {
  const itemErrors: Record<number, QuickActionValidationErrorCode[]> = {};
  const seenIds = new Set<string>();
  const tooMany = items.length > MAX_BOT_QUICK_ACTIONS;
  let valid = !tooMany;

  items.forEach((item, index) => {
    const errors: QuickActionValidationErrorCode[] = [];
    const trimmedId = item.id.trim();
    const trimmedLabel = item.label.trim();
    const trimmedPrompt = item.prompt.trim();

    if (!trimmedId || seenIds.has(trimmedId)) {
      errors.push("duplicate_id");
    } else {
      seenIds.add(trimmedId);
    }

    if (!trimmedLabel) {
      errors.push("label_required");
    } else if (trimmedLabel.length > BOT_QUICK_ACTION_LABEL_MAX_LEN) {
      errors.push("label_too_long");
    }

    if (!trimmedPrompt) {
      errors.push("prompt_required");
    } else if (trimmedPrompt.length > BOT_QUICK_ACTION_PROMPT_MAX_LEN) {
      errors.push("prompt_too_long");
    }

    if (errors.length > 0) {
      itemErrors[index] = errors;
      valid = false;
    }
  });

  return { valid, tooMany, itemErrors };
}

export function normalizeBotQuickActionsDraft(items: readonly BotQuickAction[]): BotQuickAction[] {
  return items.map((item) => ({
    id: item.id.trim().slice(0, BOT_QUICK_ACTION_ID_MAX_LEN),
    label: item.label.trim(),
    prompt: item.prompt.trim(),
    kind: item.kind ?? "prompt",
  }));
}

export function generateQuickActionId(
  existingItems: readonly BotQuickAction[],
  seedCounter: number,
): string {
  const taken = new Set(existingItems.map((item) => item.id.trim()));
  const base = `qa-${Date.now().toString(36)}-${seedCounter.toString(36)}`;
  const candidates = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((suffix) =>
    (suffix === 0 ? base : `${base}-${suffix}`).slice(0, BOT_QUICK_ACTION_ID_MAX_LEN),
  );
  return (
    candidates.find((candidate) => !taken.has(candidate)) ??
    `qa-${Math.random().toString(36).slice(2, 10)}`.slice(0, BOT_QUICK_ACTION_ID_MAX_LEN)
  );
}

function getWebNoOutlineStyle(): ViewStyle | undefined {
  return Platform.OS === "web" ? ({ outlineStyle: "none" } as unknown as ViewStyle) : undefined;
}

export interface BotQuickActionsSettingsSectionProps {
  theme: PluginTheme;
  items: readonly BotQuickAction[];
  disabled?: boolean;
  highlighted?: boolean;
  onChangeItems: (next: BotQuickAction[] | ((prev: BotQuickAction[]) => BotQuickAction[])) => void;
  onLayout?: (y: number) => void;
}

export function BotQuickActionsSettingsSection({
  theme,
  items,
  disabled = false,
  highlighted = false,
  onChangeItems,
  onLayout,
}: BotQuickActionsSettingsSectionProps) {
  const { t } = useTeamCollabTranslation();
  const webNoOutlineStyle = getWebNoOutlineStyle();
  const idCounterRef = useRef(1);
  const [editingId, setEditingId] = useState<string | null>(null);

  const validation = useMemo(() => validateBotQuickActionsDraft(items), [items]);
  const atLimit = items.length >= MAX_BOT_QUICK_ACTIONS;

  const renderErrorText = (code: QuickActionValidationErrorCode): string => {
    switch (code) {
      case "label_required":
        return t("bots.quickActionsErrorLabelRequired");
      case "label_too_long":
        return t("bots.quickActionsErrorLabelTooLong", { max: BOT_QUICK_ACTION_LABEL_MAX_LEN });
      case "prompt_required":
        return t("bots.quickActionsErrorPromptRequired");
      case "prompt_too_long":
        return t("bots.quickActionsErrorPromptTooLong", { max: BOT_QUICK_ACTION_PROMPT_MAX_LEN });
      case "duplicate_id":
        return t("bots.quickActionsErrorDuplicateId");
    }
  };

  const handleAdd = () => {
    if (disabled || atLimit) return;
    const nextId = generateQuickActionId(items, idCounterRef.current++);
    const nextItem: BotQuickAction = {
      id: nextId,
      label: "",
      prompt: "",
      kind: "prompt",
    };
    onChangeItems((prev) => (prev.length >= MAX_BOT_QUICK_ACTIONS ? prev : [...prev, nextItem]));
    setEditingId(nextId);
  };

  const handleResetDefault = () => {
    if (disabled || items.length === 0) return;
    setEditingId(null);
    onChangeItems([]);
  };

  const handleUpdateItem = (index: number, patch: Partial<BotQuickAction>) => {
    if (disabled) return;
    onChangeItems((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    );
  };

  const resolveItemIndex = (
    list: readonly BotQuickAction[],
    targetId: string,
    fallbackIndex: number,
  ): number => {
    const matches = list.reduce<number[]>((acc, item, idx) => {
      if (item.id === targetId) {
        acc.push(idx);
      }
      return acc;
    }, []);
    if (matches.length === 1) {
      return matches[0]!;
    }
    if (fallbackIndex >= 0 && fallbackIndex < list.length && list[fallbackIndex]?.id === targetId) {
      return fallbackIndex;
    }
    return matches[0] ?? -1;
  };

  const handleDeleteItem = (targetId: string, fallbackIndex: number) => {
    if (disabled) return;
    if (editingId === targetId) {
      setEditingId(null);
    }
    onChangeItems((prev) => {
      const targetIdx = resolveItemIndex(prev, targetId, fallbackIndex);
      if (targetIdx < 0) return prev;
      return prev.filter((_, idx) => idx !== targetIdx);
    });
  };

  const handleMoveItem = (targetId: string, fallbackIndex: number, delta: -1 | 1) => {
    if (disabled) return;
    onChangeItems((prev) => {
      const currentIdx = resolveItemIndex(prev, targetId, fallbackIndex);
      if (currentIdx < 0) return prev;
      const targetIdx = currentIdx + delta;
      if (targetIdx < 0 || targetIdx >= prev.length) return prev;
      const next = [...prev];
      const current = next[currentIdx]!;
      const neighbor = next[targetIdx]!;
      next[currentIdx] = neighbor;
      next[targetIdx] = current;
      return next;
    });
  };

  const idTotalCounts = new Map<string, number>();
  items.forEach((entry) => {
    idTotalCounts.set(entry.id, (idTotalCounts.get(entry.id) ?? 0) + 1);
  });
  const idSeenCounts = new Map<string, number>();
  const itemKeys = items.map((entry) => {
    const total = idTotalCounts.get(entry.id) ?? 0;
    const seen = (idSeenCounts.get(entry.id) ?? 0) + 1;
    idSeenCounts.set(entry.id, seen);
    return total > 1 ? `${entry.id}#${seen}` : entry.id;
  });

  return (
    <View
      testID="bot-general-quick-actions-section"
      onLayout={(event) => {
        onLayout?.(event.nativeEvent.layout.y);
      }}
      style={[
        botFormStyles.section,
        highlighted
          ? [
              styles.highlightedCard,
              {
                borderColor: theme.colors.accent,
                backgroundColor: theme.colors.surface1,
              },
            ]
          : undefined,
      ]}
    >
      <View style={[botFormStyles.pickerHeaderRow, styles.sectionHeaderRow]}>
        <View style={styles.titleRow}>
          <Text style={[botFormStyles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
            {t("bots.quickActionsSection")}
          </Text>
          <Text style={[styles.countText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.quickActionsCount", {
              count: items.length,
              max: MAX_BOT_QUICK_ACTIONS,
            })}
          </Text>
        </View>

        {!disabled ? (
          <View style={styles.headerActions}>
            {items.length > 0 ? (
              <Pressable
                testID="bot-quick-actions-reset-btn"
                accessibilityRole="button"
                onPress={handleResetDefault}
                style={[
                  botFormStyles.smallActionBtn,
                  webNoOutlineStyle,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="RotateCcw" size={12} color={theme.colors.foregroundMuted} />
                <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
                  {t("bots.quickActionsResetDefaultAction")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              testID="bot-quick-actions-add-btn"
              accessibilityRole="button"
              disabled={atLimit}
              onPress={handleAdd}
              style={[
                botFormStyles.smallActionBtn,
                webNoOutlineStyle,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  opacity: atLimit ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Plus" size={12} color={theme.colors.foreground} />
              <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
                {t("bots.quickActionsAddAction")}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
        {t("bots.quickActionsSectionHint")}
      </Text>

      {validation.tooMany ? (
        <Text
          testID="bot-quick-actions-limit-error"
          style={[styles.errorText, { color: theme.colors.statusDanger }]}
        >
          {t("bots.quickActionsErrorTooMany", { max: MAX_BOT_QUICK_ACTIONS })}
        </Text>
      ) : null}

      {items.length === 0 ? (
        <View
          testID="bot-quick-actions-empty"
          style={[
            styles.emptyBox,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.quickActionsEmptyHint")}
          </Text>
        </View>
      ) : (
        <View style={styles.itemList}>
          {items.map((item, index) => {
            const errors = validation.itemErrors[index] ?? [];
            const hasErrors = errors.length > 0;
            const isEditing = !disabled && (editingId === item.id || hasErrors);
            const canMoveUp = index > 0;
            const canMoveDown = index < items.length - 1;
            const labelLen = item.label.trim().length;
            const promptLen = item.prompt.trim().length;

            return (
              <View
                key={itemKeys[index]}
                testID={`bot-quick-action-item-${index}`}
                style={[
                  styles.itemCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: hasErrors ? theme.colors.statusDanger : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.itemHeader}>
                  <View style={styles.itemMeta}>
                    <Text
                      numberOfLines={1}
                      style={[styles.itemLabel, { color: theme.colors.foreground }]}
                    >
                      {item.label.trim() || t("bots.quickActionsDefaultLabel")}
                    </Text>
                    {!isEditing ? (
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="tail"
                        style={[styles.itemPreview, { color: theme.colors.foregroundMuted }]}
                      >
                        {item.prompt.trim()}
                      </Text>
                    ) : null}
                  </View>

                  {!disabled ? (
                    <View style={styles.rowActions}>
                      <Pressable
                        testID={`bot-quick-action-up-${index}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("bots.quickActionsMoveUpA11y")}
                        disabled={!canMoveUp}
                        onPress={() => handleMoveItem(item.id, index, -1)}
                        style={[
                          styles.iconBtn,
                          webNoOutlineStyle,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                            opacity: canMoveUp ? 1 : 0.4,
                          },
                        ]}
                      >
                        <Icon name="ChevronUp" size={14} color={theme.colors.foregroundMuted} />
                      </Pressable>

                      <Pressable
                        testID={`bot-quick-action-down-${index}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("bots.quickActionsMoveDownA11y")}
                        disabled={!canMoveDown}
                        onPress={() => handleMoveItem(item.id, index, 1)}
                        style={[
                          styles.iconBtn,
                          webNoOutlineStyle,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                            opacity: canMoveDown ? 1 : 0.4,
                          },
                        ]}
                      >
                        <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
                      </Pressable>

                      <Pressable
                        testID={`bot-quick-action-edit-${index}`}
                        accessibilityRole="button"
                        accessibilityLabel={
                          isEditing
                            ? t("bots.quickActionsDoneAction")
                            : t("bots.quickActionsEditAction")
                        }
                        onPress={() => setEditingId(isEditing && !hasErrors ? null : item.id)}
                        style={[
                          styles.iconBtn,
                          webNoOutlineStyle,
                          {
                            backgroundColor: isEditing
                              ? theme.colors.surface2
                              : theme.colors.surface0,
                            borderColor: isEditing ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Icon
                          name={isEditing ? "Check" : "Pencil"}
                          size={12}
                          color={isEditing ? theme.colors.foreground : theme.colors.foregroundMuted}
                        />
                      </Pressable>

                      <Pressable
                        testID={`bot-quick-action-delete-${index}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("bots.quickActionsDeleteAction")}
                        onPress={() => handleDeleteItem(item.id, index)}
                        style={[
                          styles.iconBtn,
                          webNoOutlineStyle,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Icon name="Trash2" size={12} color={theme.colors.foregroundMuted} />
                      </Pressable>
                    </View>
                  ) : null}
                </View>

                {isEditing ? (
                  <View style={styles.editorFields}>
                    <View style={botFormStyles.fieldBlock}>
                      <View style={styles.fieldLabelRow}>
                        <Text
                          style={[
                            botFormStyles.fieldLabel,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("bots.quickActionsLabelField")}
                        </Text>
                        <Text
                          style={[
                            styles.counterText,
                            {
                              color:
                                labelLen > BOT_QUICK_ACTION_LABEL_MAX_LEN
                                  ? theme.colors.statusDanger
                                  : theme.colors.foregroundMuted,
                            },
                          ]}
                        >
                          {labelLen}/{BOT_QUICK_ACTION_LABEL_MAX_LEN}
                        </Text>
                      </View>
                      <TextInput
                        testID={`bot-quick-action-label-input-${index}`}
                        value={item.label}
                        onChangeText={(nextLabel) => handleUpdateItem(index, { label: nextLabel })}
                        placeholder={t("bots.quickActionsLabelPlaceholder")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        style={[
                          botFormStyles.input,
                          webNoOutlineStyle,
                          {
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface0,
                            borderColor:
                              errors.includes("label_required") || errors.includes("label_too_long")
                                ? theme.colors.statusDanger
                                : theme.colors.border,
                          },
                        ]}
                      />
                    </View>

                    <View style={botFormStyles.fieldBlock}>
                      <View style={styles.fieldLabelRow}>
                        <Text
                          style={[
                            botFormStyles.fieldLabel,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("bots.quickActionsPromptField")}
                        </Text>
                        <Text
                          style={[
                            styles.counterText,
                            {
                              color:
                                promptLen > BOT_QUICK_ACTION_PROMPT_MAX_LEN
                                  ? theme.colors.statusDanger
                                  : theme.colors.foregroundMuted,
                            },
                          ]}
                        >
                          {promptLen}/{BOT_QUICK_ACTION_PROMPT_MAX_LEN}
                        </Text>
                      </View>
                      <TextInput
                        testID={`bot-quick-action-prompt-input-${index}`}
                        multiline
                        value={item.prompt}
                        onChangeText={(nextPrompt) =>
                          handleUpdateItem(index, { prompt: nextPrompt })
                        }
                        placeholder={t("bots.quickActionsPromptPlaceholder")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        style={[
                          botFormStyles.input,
                          styles.promptInput,
                          webNoOutlineStyle,
                          {
                            color: theme.colors.foreground,
                            backgroundColor: theme.colors.surface0,
                            borderColor:
                              errors.includes("prompt_required") ||
                              errors.includes("prompt_too_long")
                                ? theme.colors.statusDanger
                                : theme.colors.border,
                          },
                        ]}
                      />
                    </View>
                  </View>
                ) : null}

                {hasErrors ? (
                  <View testID={`bot-quick-action-errors-${index}`} style={styles.errorList}>
                    {errors.map((code) => (
                      <Text
                        key={code}
                        style={[styles.errorText, { color: theme.colors.statusDanger }]}
                      >
                        {renderErrorText(code)}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  highlightedCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
  },
  sectionHeaderRow: {
    flexWrap: "wrap",
    minWidth: 0,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
    flexShrink: 1,
  },
  countText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  headerActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
    maxWidth: "100%",
  },
  smallBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  hintText: {
    fontSize: 11,
    lineHeight: 16,
  },
  emptyBox: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
  },
  itemList: {
    gap: 8,
  },
  itemCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
    minWidth: 0,
  },
  itemHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minWidth: 0,
  },
  itemMeta: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 140,
    minWidth: 0,
    gap: 2,
  },
  itemLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  itemPreview: {
    fontSize: 11,
    lineHeight: 16,
  },
  rowActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 4,
    maxWidth: "100%",
  },
  iconBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  editorFields: {
    gap: 8,
  },
  fieldLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  counterText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  promptInput: {
    minHeight: 72,
    maxHeight: 160,
    textAlignVertical: "top",
  },
  errorList: {
    gap: 2,
  },
  errorText: {
    fontSize: 11,
    lineHeight: 16,
  },
});
