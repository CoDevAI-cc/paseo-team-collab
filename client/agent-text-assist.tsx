import React, { useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type {
  TeamCollabTextOptimizeInput,
  TeamCollabTextOptimizeOutput,
  TextOptimizeFieldKind,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { useTeamCollabTranslation } from "./messages.js";

export interface AgentTextAssistProps {
  theme: PluginTheme;
  fieldKind: TextOptimizeFieldKind;
  value: string;
  onApply: (nextText: string) => void;
  onApplyAndSave?: (nextText: string) => Promise<void> | void;
  onOptimize?: (input: TeamCollabTextOptimizeInput) => Promise<TeamCollabTextOptimizeOutput>;
  botId?: string;
  actorMemberId?: string | null;
  contextHints?: Record<string, string>;
  disabled?: boolean;
  label?: string;
  resetKey?: string | number;
}

export function AgentTextAssist({
  theme,
  fieldKind,
  value,
  onApply,
  onApplyAndSave,
  onOptimize,
  botId,
  actorMemberId,
  contextHints,
  disabled = false,
  label,
  resetKey,
}: AgentTextAssistProps) {
  const { t, locale } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();

  const [expanded, setExpanded] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [loading, setLoading] = useState(false);
  const [applyingSave, setApplyingSave] = useState(false);
  const [preview, setPreview] = useState<TeamCollabTextOptimizeOutput | null>(null);
  const [undoValue, setUndoValue] = useState<string | null>(null);
  const imeRef = useRef(false);
  const requestSeqRef = useRef(0);
  const contextSignature = `${fieldKind}::${botId ?? ""}::${resetKey === undefined ? "" : String(resetKey)}`;
  const contextRef = useRef(contextSignature);
  contextRef.current = contextSignature;

  useEffect(() => {
    requestSeqRef.current += 1;
    setExpanded(false);
    setInstruction("");
    setLoading(false);
    setApplyingSave(false);
    setPreview(null);
    setUndoValue(null);
  }, [contextSignature]);

  const hasContent = value.trim().length > 0;
  const resolvedLocale = locale?.toLowerCase().startsWith("zh") ? "zh-CN" : "en";

  const runOptimize = async (overrideInstruction?: string) => {
    if (!onOptimize || disabled || loading || applyingSave) return;
    const seq = ++requestSeqRef.current;
    const signatureAtStart = contextRef.current;
    setLoading(true);
    try {
      const effectiveInstruction = (overrideInstruction ?? instruction).trim();
      const res = await onOptimize({
        fieldKind,
        currentText: value,
        ...(effectiveInstruction ? { instruction: effectiveInstruction } : {}),
        locale: resolvedLocale,
        ...(botId ? { botId } : {}),
        ...(actorMemberId ? { actorMemberId } : {}),
        ...(contextHints ? { contextHints } : {}),
      });
      if (seq !== requestSeqRef.current || contextRef.current !== signatureAtStart) {
        return;
      }
      if (!res.ok) {
        toast.error(res.error ?? t("bots.aiOptimizeFailed"));
        return;
      }
      setPreview(res);
      setExpanded(true);
    } catch (error) {
      if (seq !== requestSeqRef.current || contextRef.current !== signatureAtStart) {
        return;
      }
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  };

  const handleApplyPreview = () => {
    if (!preview) return;
    setUndoValue(value);
    onApply(preview.optimizedText);
    setPreview(null);
    setInstruction("");
    setExpanded(false);
  };

  const handleApplyAndSave = async () => {
    if (!preview || !onApplyAndSave || applyingSave) return;
    const prev = value;
    const next = preview.optimizedText;
    const signatureAtStart = contextRef.current;
    setApplyingSave(true);
    try {
      await onApplyAndSave(next);
      if (contextRef.current !== signatureAtStart) {
        return;
      }
      setUndoValue(prev);
      setPreview(null);
      setInstruction("");
      setExpanded(false);
    } catch (error) {
      if (contextRef.current === signatureAtStart) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (contextRef.current === signatureAtStart) {
        setApplyingSave(false);
      }
    }
  };

  const handleUndo = () => {
    if (undoValue === null) return;
    const prev = undoValue;
    setUndoValue(null);
    onApply(prev);
  };

  const presets = hasContent
    ? [
        { key: "polish", label: t("bots.aiPresetPolish"), prompt: t("bots.aiPresetPolishPrompt") },
        {
          key: "concise",
          label: t("bots.aiPresetConcise"),
          prompt: t("bots.aiPresetConcisePrompt"),
        },
        {
          key: "structure",
          label: t("bots.aiPresetStructure"),
          prompt: t("bots.aiPresetStructurePrompt"),
        },
      ]
    : [{ key: "draft", label: t("bots.aiPresetDraft"), prompt: t("bots.aiPresetDraftPrompt") }];

  return (
    <View style={styles.wrapper}>
      <View style={styles.toolbarRow}>
        {label ? (
          <Text
            numberOfLines={1}
            style={[styles.labelText, { color: theme.colors.foregroundMuted }]}
          >
            {label}
          </Text>
        ) : (
          <View />
        )}
        <View style={styles.actionsRow}>
          {undoValue !== null && !disabled ? (
            <Pressable
              accessibilityRole="button"
              disabled={applyingSave}
              onPress={handleUndo}
              style={[
                styles.smallBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="RotateCcw" size={11} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.aiOptimizeUndo")}
              </Text>
            </Pressable>
          ) : null}
          {onOptimize && !disabled ? (
            <Pressable
              accessibilityRole="button"
              disabled={applyingSave}
              onPress={() => setExpanded((prev) => !prev)}
              style={[
                styles.smallBtn,
                {
                  backgroundColor: expanded ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: expanded ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Icon name="Sparkles" size={11} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}>
                {t("bots.aiOptimizeAction")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {expanded && onOptimize && !disabled ? (
        <View
          style={[
            styles.panelBox,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <View style={styles.presetRow}>
            {presets.map((preset) => (
              <Pressable
                key={preset.key}
                accessibilityRole="button"
                disabled={loading || applyingSave}
                onPress={() => void runOptimize(preset.prompt)}
                style={[
                  styles.presetChip,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    opacity: loading || applyingSave ? 0.6 : 1,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {preset.label}
                </Text>
              </Pressable>
            ))}
          </View>

          <View style={styles.promptRow}>
            <TextInput
              value={instruction}
              onChangeText={setInstruction}
              editable={!loading && !applyingSave}
              placeholder={t("bots.aiOptimizePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              onSubmitEditing={() => {
                if (!imeRef.current && !loading && !applyingSave) {
                  void runOptimize();
                }
              }}
              {...(Platform.OS === "web"
                ? ({
                    onCompositionStart: () => {
                      imeRef.current = true;
                    },
                    onCompositionEnd: () => {
                      imeRef.current = false;
                    },
                  } as object)
                : {})}
              style={[
                styles.promptInput,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            <Pressable
              accessibilityRole="button"
              disabled={loading || applyingSave}
              onPress={() => void runOptimize()}
              style={[
                styles.runBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: loading || applyingSave ? 0.6 : 1,
                },
              ]}
            >
              <Text style={[styles.runBtnText, { color: accentFg }]}>
                {loading ? t("bots.aiOptimizeRunning") : t("bots.aiOptimizeRun")}
              </Text>
            </Pressable>
          </View>

          {preview ? (
            <View
              style={[
                styles.previewCard,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.accent },
              ]}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
                {preview.summary}
              </Text>
              <Text
                selectable
                style={[styles.previewBody, { color: theme.colors.foregroundMuted }]}
              >
                {preview.optimizedText}
              </Text>
              <View style={styles.previewActions}>
                <Pressable
                  accessibilityRole="button"
                  disabled={applyingSave}
                  onPress={() => setPreview(null)}
                  style={[
                    styles.smallBtn,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("bots.aiOptimizeDiscard")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={applyingSave}
                  onPress={handleApplyPreview}
                  style={[
                    styles.smallBtn,
                    onApplyAndSave
                      ? { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border }
                      : { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                  ]}
                >
                  <Text
                    style={{
                      color: onApplyAndSave ? theme.colors.foreground : accentFg,
                      fontSize: 11,
                      fontWeight: onApplyAndSave ? "500" : "600",
                    }}
                  >
                    {t("bots.aiOptimizeApply")}
                  </Text>
                </Pressable>
                {onApplyAndSave ? (
                  <Pressable
                    accessibilityRole="button"
                    disabled={applyingSave}
                    onPress={() => void handleApplyAndSave()}
                    style={[
                      styles.smallBtn,
                      {
                        backgroundColor: theme.colors.accent,
                        borderColor: theme.colors.accent,
                        opacity: applyingSave ? 0.6 : 1,
                      },
                    ]}
                  >
                    <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                      {applyingSave ? t("bots.savingAction") : t("bots.aiOptimizeApplyAndSave")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    gap: 6,
  },
  toolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  labelText: {
    fontSize: 11,
    fontWeight: "600",
    flexShrink: 1,
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  panelBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 8,
  },
  presetRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  presetChip: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  promptRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  promptInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 12,
  },
  runBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
  },
  runBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  previewCard: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 8,
    gap: 6,
  },
  previewBody: {
    fontSize: 11,
  },
  previewActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 6,
  },
});
