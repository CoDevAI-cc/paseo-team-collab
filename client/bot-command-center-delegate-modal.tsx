import React, { useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import {
  BOT_TASK_ICON_KEYS,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyWorkspaceGroup,
  type BotTaskIconKey,
  type BotTaskPriority,
  type TeamCollabBotsDirectDelegateOutput,
} from "../shared/contracts.js";
import { BotAvatar } from "./bot-avatars.js";
import {
  BOT_TASK_ICON_META,
  createCommandCenterIdempotencyKey,
  extractCommandCenterErrorCode,
  resolveCommandCenterErrorMessageKey,
  type CommandCenterPalette,
} from "./bot-command-center-theme.js";
import { sanitizeLiveText } from "./bot-graph-live-model.js";
import { formatWorkspaceLabel } from "./bot-topology-view.js";
import { getTeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

export interface BotCommandCenterDelegateModalProps {
  open: boolean;
  hostId: string;
  actorMemberId: string | null;
  bots: readonly BotGraphTopologyBotNode[];
  workspaces: readonly BotGraphTopologyWorkspaceGroup[];
  palette: CommandCenterPalette;
  theme: PluginTheme;
  compact?: boolean;
  onClose(): void;
  onDelegated(result: TeamCollabBotsDirectDelegateOutput, meta: { targetBotName: string }): void;
}

const PRIORITY_OPTIONS: readonly {
  readonly value: BotTaskPriority;
  readonly labelKey:
    | "botGraph.delegatePriorityLow"
    | "botGraph.delegatePriorityNormal"
    | "botGraph.delegatePriorityHigh"
    | "botGraph.delegatePriorityUrgent";
}[] = [
  { value: "low", labelKey: "botGraph.delegatePriorityLow" },
  { value: "normal", labelKey: "botGraph.delegatePriorityNormal" },
  { value: "high", labelKey: "botGraph.delegatePriorityHigh" },
  { value: "urgent", labelKey: "botGraph.delegatePriorityUrgent" },
];

export function BotCommandCenterDelegateModal({
  open,
  hostId,
  actorMemberId,
  bots,
  workspaces,
  palette,
  theme,
  compact = false,
  onClose,
  onDelegated,
}: BotCommandCenterDelegateModalProps) {
  const { t } = useTeamCollabTranslation();

  const selectableBots = useMemo(() => bots.filter((b) => !b.hidden), [bots]);
  const selectableWorkspaces = useMemo(
    () => workspaces.filter((ws) => Boolean(ws.workspaceId)),
    [workspaces],
  );

  const [targetBotId, setTargetBotId] = useState<string>("");
  const [priority, setPriority] = useState<BotTaskPriority>("normal");
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [iconKey, setIconKey] = useState<BotTaskIconKey>("rocket");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [wsContainerHeight, setWsContainerHeight] = useState(0);
  const [wsContentHeight, setWsContentHeight] = useState(0);
  const showDesktopWsFade = wsContainerHeight > 0 && wsContentHeight > wsContainerHeight + 2;

  const idempotencyRef = useRef<{ sig: string; key: string } | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const prevOpenRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      setTargetBotId((cur) =>
        cur && selectableBots.some((b) => b.botId === cur) ? cur : (selectableBots[0]?.botId ?? ""),
      );
      setPriority("normal");
      setWorkspaceId(null);
      setIconKey("rocket");
      setTitle("");
      setSummary("");
      setErrorText(null);
      setSubmitting(false);
      idempotencyRef.current = null;
    }
    prevOpenRef.current = open;
  }, [open, selectableBots]);

  const handleClose = () => {
    if (submitting || submittingRef.current) return;
    onClose();
  };

  const handleSubmit = async () => {
    if (submitting || submittingRef.current) return;
    const cleanTitle = title.trim();
    const cleanSummary = summary.trim();
    const cleanActor = actorMemberId?.trim() || "";
    const resolvedTarget = targetBotId.trim();

    if (!resolvedTarget) {
      setErrorText(t("botGraph.delegateErrTargetRequired"));
      return;
    }
    if (!cleanTitle) {
      setErrorText(t("botGraph.delegateErrTitleRequired"));
      return;
    }
    if (!cleanActor) {
      setErrorText(t("botGraph.errPermissionDenied"));
      return;
    }

    const hostEntry = hostId ? getTeamCollabHostEntry(hostId) : null;
    if (!hostEntry?.directDelegate) {
      setErrorText(t("botGraph.delegateErrUnavailable"));
      return;
    }

    const sig = JSON.stringify({
      hostId,
      cleanActor,
      resolvedTarget,
      cleanTitle,
      cleanSummary,
      priority,
      iconKey,
      workspaceId,
    });
    if (!idempotencyRef.current || idempotencyRef.current.sig !== sig) {
      idempotencyRef.current = {
        sig,
        key: createCommandCenterIdempotencyKey("cc_del"),
      };
    }

    submittingRef.current = true;
    setSubmitting(true);
    setErrorText(null);
    try {
      const result = await hostEntry.directDelegate({
        actorMemberId: cleanActor,
        targetBotId: resolvedTarget,
        title: cleanTitle,
        summary: cleanSummary,
        priority,
        iconKey,
        workspaceId: workspaceId ?? null,
        idempotencyKey: idempotencyRef.current.key,
      });
      const targetBot = selectableBots.find((b) => b.botId === resolvedTarget);
      const targetBotName =
        targetBot?.shortName?.trim() || targetBot?.name?.trim() || resolvedTarget;
      idempotencyRef.current = null;
      if (!mountedRef.current) return;
      onDelegated(result, { targetBotName });
      onClose();
    } catch (err) {
      if (extractCommandCenterErrorCode(err) === "CONFLICT_IDEMPOTENCY_MISMATCH") {
        idempotencyRef.current = null;
      }
      if (!mountedRef.current) return;
      const codeKey = resolveCommandCenterErrorMessageKey(err);
      let message: string;
      if (codeKey) {
        message = t(codeKey as Parameters<typeof t>[0]);
      } else if (err instanceof Error) {
        message = err.message;
      } else {
        message = t("botGraph.delegateErrGeneric");
      }
      setErrorText(message);
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const chipHitSlop = compact ? ({ top: 4, bottom: 4, left: 2, right: 2 } as const) : undefined;
  const formFields = (
    <>
      <View style={styles.fieldGroup}>
        <Text style={[styles.label, { color: palette.textSecondary }]}>
          {t("botGraph.delegateTargetLabel")}
        </Text>
        <View style={styles.chipWrap}>
          {selectableBots.map((bot) => {
            const selected = bot.botId === targetBotId;
            const shortLabel = bot.shortName?.trim() || sanitizeLiveText(bot.name) || bot.botId;
            return (
              <Pressable
                key={bot.botId}
                testID={`cc-delegate-target-${bot.botId}`}
                accessibilityRole="button"
                accessibilityLabel={shortLabel}
                accessibilityState={{ selected }}
                hitSlop={chipHitSlop}
                disabled={submitting}
                onPress={() => {
                  setTargetBotId(bot.botId);
                  setErrorText(null);
                }}
                style={[
                  styles.botChip,
                  compact && styles.botChipCompact,
                  {
                    backgroundColor: selected ? palette.accentSoft : palette.surface2,
                    borderColor: selected ? palette.accent : palette.border,
                  },
                ]}
              >
                <BotAvatar
                  avatar={bot.avatar}
                  avatarDataUri={bot.avatarDataUri}
                  size={18}
                  status={bot.status}
                  showBadges={false}
                  theme={theme}
                />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.botChipText,
                    {
                      color: selected ? palette.accent : palette.text,
                      fontWeight: selected ? "600" : "500",
                    },
                  ]}
                >
                  {shortLabel}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.fieldRow}>
        <View style={[styles.fieldGroup, styles.flexHalf]}>
          <Text style={[styles.label, { color: palette.textSecondary }]}>
            {t("botGraph.delegatePriorityLabel")}
          </Text>
          <View style={styles.chipWrap}>
            {PRIORITY_OPTIONS.map((opt) => {
              const selected = priority === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  testID={`cc-delegate-priority-${opt.value}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  hitSlop={chipHitSlop}
                  disabled={submitting}
                  onPress={() => setPriority(opt.value)}
                  style={[
                    styles.smallChip,
                    compact && styles.smallChipCompact,
                    {
                      backgroundColor: selected ? palette.accentSoft : palette.surface2,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.smallChipText,
                      {
                        color: selected ? palette.accent : palette.text,
                        fontWeight: selected ? "600" : "400",
                      },
                    ]}
                  >
                    {t(opt.labelKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>

      {selectableWorkspaces.length > 0 ? (
        <View style={styles.fieldGroup}>
          <Text style={[styles.label, { color: palette.textSecondary }]}>
            {workspaces.length > selectableWorkspaces.length
              ? t("botGraph.delegateWorkspaceLabelPartial", {
                  shown: selectableWorkspaces.length,
                  total: workspaces.length,
                })
              : t("botGraph.delegateWorkspaceLabel", {
                  count: selectableWorkspaces.length,
                })}
          </Text>
          {compact ? (
            <View style={styles.iconStripOuter}>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                testID="cc-delegate-workspace-strip"
                style={styles.workspaceStrip}
                contentContainerStyle={styles.workspaceStripContent}
              >
                <Pressable
                  testID="cc-delegate-ws-auto"
                  accessibilityRole="button"
                  accessibilityState={{ selected: workspaceId === null }}
                  hitSlop={chipHitSlop}
                  disabled={submitting}
                  onPress={() => setWorkspaceId(null)}
                  style={[
                    styles.smallChip,
                    styles.smallChipCompact,
                    {
                      backgroundColor: workspaceId === null ? palette.accentSoft : palette.surface2,
                      borderColor: workspaceId === null ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.smallChipText,
                      {
                        color: workspaceId === null ? palette.accent : palette.text,
                        fontWeight: workspaceId === null ? "600" : "400",
                      },
                    ]}
                  >
                    {t("botGraph.delegateWorkspaceAuto")}
                  </Text>
                </Pressable>
                {selectableWorkspaces.map((ws) => {
                  const wsId = ws.workspaceId!;
                  const selected = workspaceId === wsId;
                  const label = sanitizeLiveText(formatWorkspaceLabel(ws)) || wsId;
                  return (
                    <Pressable
                      key={wsId}
                      testID={`cc-delegate-ws-${wsId}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      hitSlop={chipHitSlop}
                      disabled={submitting}
                      onPress={() => setWorkspaceId(wsId)}
                      style={[
                        styles.smallChip,
                        styles.smallChipCompact,
                        {
                          backgroundColor: selected ? palette.accentSoft : palette.surface2,
                          borderColor: selected ? palette.accent : palette.border,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.smallChipText,
                          {
                            color: selected ? palette.accent : palette.text,
                            fontWeight: selected ? "600" : "400",
                          },
                        ]}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              <View
                testID="cc-delegate-workspace-strip-fade"
                pointerEvents="none"
                style={[styles.iconStripFade, { backgroundColor: palette.surface1 }]}
              />
            </View>
          ) : (
            <View style={styles.workspaceScrollOuter}>
              <ScrollView
                testID="cc-delegate-workspace-scroll"
                nestedScrollEnabled
                showsVerticalScrollIndicator
                style={styles.workspaceScroll}
                contentContainerStyle={[
                  styles.chipWrap,
                  showDesktopWsFade && styles.workspaceScrollContentOverflow,
                ]}
                onLayout={(ev) => {
                  const h = ev.nativeEvent?.layout?.height ?? 0;
                  if (h !== wsContainerHeight) setWsContainerHeight(h);
                }}
                onContentSizeChange={(_w, h) => {
                  if (h !== wsContentHeight) setWsContentHeight(h);
                }}
              >
                <Pressable
                  testID="cc-delegate-ws-auto"
                  accessibilityRole="button"
                  accessibilityState={{ selected: workspaceId === null }}
                  disabled={submitting}
                  onPress={() => setWorkspaceId(null)}
                  style={[
                    styles.smallChip,
                    {
                      backgroundColor: workspaceId === null ? palette.accentSoft : palette.surface2,
                      borderColor: workspaceId === null ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.smallChipText,
                      {
                        color: workspaceId === null ? palette.accent : palette.text,
                        fontWeight: workspaceId === null ? "600" : "400",
                      },
                    ]}
                  >
                    {t("botGraph.delegateWorkspaceAuto")}
                  </Text>
                </Pressable>
                {selectableWorkspaces.map((ws) => {
                  const wsId = ws.workspaceId!;
                  const selected = workspaceId === wsId;
                  const label = sanitizeLiveText(formatWorkspaceLabel(ws)) || wsId;
                  return (
                    <Pressable
                      key={wsId}
                      testID={`cc-delegate-ws-${wsId}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      disabled={submitting}
                      onPress={() => setWorkspaceId(wsId)}
                      style={[
                        styles.smallChip,
                        {
                          backgroundColor: selected ? palette.accentSoft : palette.surface2,
                          borderColor: selected ? palette.accent : palette.border,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.smallChipText,
                          {
                            color: selected ? palette.accent : palette.text,
                            fontWeight: selected ? "600" : "400",
                          },
                        ]}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              {showDesktopWsFade ? (
                <View
                  testID="cc-delegate-workspace-scroll-fade"
                  pointerEvents="none"
                  style={[styles.workspaceScrollFade, { backgroundColor: palette.surface1 }]}
                />
              ) : null}
            </View>
          )}
        </View>
      ) : null}

      <View style={styles.fieldGroup}>
        <Text style={[styles.label, { color: palette.textSecondary }]}>
          {t("botGraph.delegateIconLabel")}
        </Text>
        {compact ? (
          <View style={styles.iconStripOuter}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              testID="cc-delegate-icon-grid"
              contentContainerStyle={styles.iconStripContent}
            >
              {BOT_TASK_ICON_KEYS.map((key) => {
                const meta = BOT_TASK_ICON_META[key];
                const selected = iconKey === key;
                const label = t(meta.labelKey);
                return (
                  <Pressable
                    key={key}
                    testID={`cc-delegate-icon-${key}`}
                    accessibilityRole="button"
                    accessibilityLabel={label}
                    accessibilityState={{ selected }}
                    disabled={submitting}
                    onPress={() => setIconKey(key)}
                    style={[
                      styles.iconOptionCompact,
                      {
                        backgroundColor: selected ? palette.accentSoft : palette.surface2,
                        borderColor: selected ? palette.accent : palette.border,
                      },
                    ]}
                  >
                    <Icon
                      name={meta.lucideName}
                      size={16}
                      color={selected ? palette.accent : palette.textSecondary}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.iconOptionLabel,
                        {
                          color: selected ? palette.accent : palette.textMuted,
                          fontWeight: selected ? "600" : "400",
                        },
                      ]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
            <View
              testID="cc-delegate-icon-strip-fade"
              pointerEvents="none"
              style={[styles.iconStripFade, { backgroundColor: palette.surface1 }]}
            />
          </View>
        ) : (
          <View testID="cc-delegate-icon-grid" style={styles.iconGrid}>
            {BOT_TASK_ICON_KEYS.map((key) => {
              const meta = BOT_TASK_ICON_META[key];
              const selected = iconKey === key;
              const label = t(meta.labelKey);
              return (
                <Pressable
                  key={key}
                  testID={`cc-delegate-icon-${key}`}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected }}
                  disabled={submitting}
                  onPress={() => setIconKey(key)}
                  style={[
                    styles.iconOption,
                    {
                      backgroundColor: selected ? palette.accentSoft : palette.surface2,
                      borderColor: selected ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Icon
                    name={meta.lucideName}
                    size={16}
                    color={selected ? palette.accent : palette.textSecondary}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.iconOptionLabel,
                      {
                        color: selected ? palette.accent : palette.textMuted,
                        fontWeight: selected ? "600" : "400",
                      },
                    ]}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </View>

      <View style={styles.fieldGroup}>
        <Text style={[styles.label, { color: palette.textSecondary }]}>
          {t("botGraph.delegateTitleLabel")}
        </Text>
        <TextInput
          testID="cc-delegate-title-input"
          autoFocus={!compact}
          value={title}
          onChangeText={(next: string) => {
            setTitle(next);
            if (errorText) setErrorText(null);
          }}
          maxLength={160}
          editable={!submitting}
          placeholder={t("botGraph.delegateTitlePlaceholder")}
          placeholderTextColor={palette.textMuted}
          accessibilityLabel={t("botGraph.delegateTitleLabel")}
          style={[
            styles.textInput,
            {
              color: palette.text,
              backgroundColor: palette.bg,
              borderColor: errorText && !title.trim() ? palette.bad : palette.borderStrong,
            },
          ]}
        />
      </View>

      <View style={styles.fieldGroup}>
        <Text style={[styles.label, { color: palette.textSecondary }]}>
          {t("botGraph.delegateSummaryLabel")}
        </Text>
        <TextInput
          testID="cc-delegate-summary-input"
          value={summary}
          onChangeText={setSummary}
          maxLength={4000}
          multiline
          editable={!submitting}
          placeholder={t("botGraph.delegateSummaryPlaceholder")}
          placeholderTextColor={palette.textMuted}
          accessibilityLabel={t("botGraph.delegateSummaryLabel")}
          style={[
            styles.textArea,
            compact && styles.textAreaCompact,
            {
              color: palette.text,
              backgroundColor: palette.bg,
              borderColor: palette.border,
            },
          ]}
        />
      </View>

      {errorText ? (
        <View
          testID="cc-delegate-error"
          style={[
            styles.errorBox,
            { backgroundColor: palette.badSoft, borderColor: palette.badBorder },
          ]}
        >
          <Icon name="AlertTriangle" size={12} color={palette.bad} />
          <Text style={[styles.errorText, { color: palette.bad }]}>{errorText}</Text>
        </View>
      ) : null}
    </>
  );

  const footerRow = (
    <View
      style={[
        styles.footerRow,
        compact && [styles.footerRowCompact, { borderTopColor: palette.border }],
      ]}
    >
      <Pressable
        testID="cc-delegate-cancel-btn"
        accessibilityRole="button"
        hitSlop={compact ? ({ top: 2, bottom: 2, left: 4, right: 4 } as const) : undefined}
        disabled={submitting}
        onPress={handleClose}
        style={[
          styles.secondaryBtn,
          compact && styles.footerBtnCompact,
          {
            backgroundColor: palette.surface2,
            borderColor: palette.border,
            opacity: submitting ? 0.6 : 1,
          },
        ]}
      >
        <Text style={[styles.secondaryBtnText, { color: palette.text }]}>
          {t("botGraph.delegateCancelAction")}
        </Text>
      </Pressable>
      <Pressable
        testID="cc-delegate-submit-btn"
        accessibilityRole="button"
        hitSlop={compact ? ({ top: 2, bottom: 2, left: 4, right: 4 } as const) : undefined}
        disabled={submitting}
        onPress={() => void handleSubmit()}
        style={[
          styles.primaryBtn,
          compact && styles.footerBtnCompact,
          {
            backgroundColor: palette.ok,
            borderColor: palette.ok,
            opacity: submitting ? 0.65 : 1,
          },
        ]}
      >
        <Icon name="Send" size={12} color={palette.okFg} />
        <Text style={[styles.primaryBtnText, { color: palette.okFg }]}>
          {submitting ? t("botGraph.delegateSubmittingAction") : t("botGraph.delegateSubmitAction")}
        </Text>
      </Pressable>
    </View>
  );

  return (
    <Modal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose();
      }}
      title={t("botGraph.delegateModalTitle")}
      icon={<Icon name="Send" size={16} color={palette.accent} />}
    >
      <Modal.Content
        scrollable={false}
        style={[styles.modalBodyShell, { backgroundColor: palette.surface1 }]}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          style={styles.keyboardAvoiding}
        >
          <ScrollView
            style={styles.formScroll}
            contentContainerStyle={[styles.modalBody, compact && styles.modalBodyCompact]}
          >
            {formFields}
          </ScrollView>
          {footerRow}
        </KeyboardAvoidingView>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modalBodyShell: {
    flexShrink: 1,
    minHeight: 0,
    padding: 0,
  },
  keyboardAvoiding: {
    flexShrink: 1,
    minHeight: 0,
  },
  formScroll: {
    flexShrink: 1,
    minHeight: 0,
  },
  modalBody: {
    padding: 16,
    gap: 12,
  },
  modalBodyCompact: {
    padding: 12,
    gap: 10,
  },
  fieldGroup: {
    gap: 6,
  },
  fieldRow: {
    flexDirection: "row",
    gap: 12,
  },
  flexHalf: {
    flex: 1,
    minWidth: 0,
  },
  label: {
    fontSize: 12,
    fontWeight: "600",
  },
  chipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  workspaceScrollOuter: {
    position: "relative",
  },
  workspaceScroll: {
    maxHeight: 96,
  },
  workspaceScrollContentOverflow: {
    paddingBottom: 14,
  },
  workspaceScrollFade: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: 14,
    opacity: 0.72,
  },
  workspaceStrip: {
    flexGrow: 0,
  },
  workspaceStripContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingRight: 20,
  },
  botChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    maxWidth: "100%",
  },
  botChipCompact: {
    minHeight: 40,
  },
  botChipText: {
    fontSize: 12,
    flexShrink: 1,
  },
  smallChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    maxWidth: 220,
    justifyContent: "center",
  },
  smallChipCompact: {
    minHeight: 36,
    paddingHorizontal: 10,
  },
  smallChipText: {
    fontSize: 11,
  },
  iconStripOuter: {
    position: "relative",
  },
  iconStripContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingRight: 20,
  },
  iconStripFade: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    width: 14,
    opacity: 0.72,
  },
  iconGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  iconOption: {
    width: "18%",
    minWidth: 72,
    flexGrow: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  iconOptionCompact: {
    minWidth: 76,
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 6,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  iconOptionLabel: {
    fontSize: 10,
  },
  textInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  textArea: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 12,
    minHeight: 72,
    textAlignVertical: "top",
  },
  textAreaCompact: {
    minHeight: 56,
  },
  errorBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  errorText: {
    fontSize: 12,
    flex: 1,
  },
  footerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "transparent",
  },
  footerRowCompact: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderTopWidth: 1,
  },
  footerBtnCompact: {
    minHeight: 40,
    justifyContent: "center",
  },
  secondaryBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  secondaryBtnText: {
    fontSize: 12,
    fontWeight: "500",
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  primaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
