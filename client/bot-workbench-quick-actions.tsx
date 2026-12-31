import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type {
  BotQuickAction,
  BotRuntimeSummary,
  BotSkillSummary,
  TeamCollabBotsSkillFileReadOutput,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";

export type QuickPromptTemplateId = "progress" | "readonly_check" | "plan_review";

interface QuickPromptTemplateSpec {
  id: QuickPromptTemplateId;
  labelKey:
    | "bots.quickTemplateProgressLabel"
    | "bots.quickTemplateReadonlyLabel"
    | "bots.quickTemplateReviewLabel";
  promptKey:
    | "bots.quickTemplateProgressPrompt"
    | "bots.quickTemplateReadonlyPrompt"
    | "bots.quickTemplateReviewPrompt";
  icon: "ListChecks" | "Search" | "FileText";
}

export const QUICK_PROMPT_TEMPLATES: readonly QuickPromptTemplateSpec[] = [
  {
    id: "progress",
    labelKey: "bots.quickTemplateProgressLabel",
    promptKey: "bots.quickTemplateProgressPrompt",
    icon: "ListChecks",
  },
  {
    id: "readonly_check",
    labelKey: "bots.quickTemplateReadonlyLabel",
    promptKey: "bots.quickTemplateReadonlyPrompt",
    icon: "Search",
  },
  {
    id: "plan_review",
    labelKey: "bots.quickTemplateReviewLabel",
    promptKey: "bots.quickTemplateReviewPrompt",
    icon: "FileText",
  },
];

export type MergedQuickActionItem =
  | {
      source: "custom";
      id: string;
      label: string;
      prompt: string;
      icon: "MessageSquare";
    }
  | {
      source: "builtin";
      id: QuickPromptTemplateId;
      labelKey: QuickPromptTemplateSpec["labelKey"];
      promptKey: QuickPromptTemplateSpec["promptKey"];
      icon: QuickPromptTemplateSpec["icon"];
    };

export function mergeQuickActionsForBar(
  customActions: readonly BotQuickAction[] | undefined,
  templates: readonly QuickPromptTemplateSpec[] = QUICK_PROMPT_TEMPLATES,
): MergedQuickActionItem[] {
  const seenIds = new Set<string>();
  const out: MergedQuickActionItem[] = [];

  (customActions ?? []).forEach((item) => {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    const label = typeof item?.label === "string" ? item.label.trim() : "";
    const prompt = typeof item?.prompt === "string" ? item.prompt.trim() : "";
    if (!id || !label || !prompt || seenIds.has(id)) {
      return;
    }
    seenIds.add(id);
    out.push({
      source: "custom",
      id,
      label,
      prompt,
      icon: "MessageSquare",
    });
  });

  templates.forEach((tpl) => {
    if (seenIds.has(tpl.id)) {
      return;
    }
    seenIds.add(tpl.id);
    out.push({
      source: "builtin",
      id: tpl.id,
      labelKey: tpl.labelKey,
      promptKey: tpl.promptKey,
      icon: tpl.icon,
    });
  });

  return out;
}

export interface BotWorkbenchQuickActionsProps {
  theme: PluginScreenProps["theme"];
  bot: BotRuntimeSummary["bot"];
  hostId: string;
  hostEntry: TeamCollabHostEntry | null;
  actorMemberId: string | null;
  skills: readonly BotSkillSummary[];
  sending: boolean;
  compact?: boolean;
  onPrefillDraft: (text: string) => void;
  onConfirmSend: (text: string) => Promise<boolean>;
  onSwitchBot: (target: { hostId: string; botId: string; botName?: string }) => boolean;
  onManageQuickActions?: () => void;
}

export function BotWorkbenchQuickActions({
  theme,
  bot,
  hostId,
  hostEntry,
  actorMemberId,
  skills,
  sending,
  compact = false,
  onPrefillDraft,
  onConfirmSend,
  onSwitchBot,
  onManageQuickActions,
}: BotWorkbenchQuickActionsProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const isPersonal = bot.scope === "personal";
  const botKey = `${hostId}:${bot.id}`;

  const mountedRef = useRef(true);
  const activeBotKeyRef = useRef(botKey);
  activeBotKeyRef.current = botKey;
  const skillReadSeqRef = useRef(0);
  const botsLoadSeqRef = useRef(0);
  const confirmSeqRef = useRef(0);
  const confirmInFlightRef = useRef(false);

  const [skillsOpen, setSkillsOpen] = useState(false);
  const [skillQuery, setSkillQuery] = useState("");
  const [selectedSkill, setSelectedSkill] = useState<BotSkillSummary | null>(null);
  const [skillPreview, setSkillPreview] = useState<TeamCollabBotsSkillFileReadOutput | null>(null);
  const [skillPreviewLoading, setSkillPreviewLoading] = useState(false);
  const [skillPreviewError, setSkillPreviewError] = useState<string | null>(null);

  const [botsOpen, setBotsOpen] = useState(false);
  const [botsLoading, setBotsLoading] = useState(false);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [botList, setBotList] = useState<readonly BotRuntimeSummary[]>([]);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmSourceLabel, setConfirmSourceLabel] = useState("");
  const [confirmDraft, setConfirmDraft] = useState("");
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    skillReadSeqRef.current += 1;
    botsLoadSeqRef.current += 1;
    confirmSeqRef.current += 1;
    confirmInFlightRef.current = false;
    setSkillsOpen(false);
    setSkillQuery("");
    setSelectedSkill(null);
    setSkillPreview(null);
    setSkillPreviewLoading(false);
    setSkillPreviewError(null);
    setBotsOpen(false);
    setBotsLoading(false);
    setBotsError(null);
    setBotList([]);
    setConfirmOpen(false);
    setConfirmSourceLabel("");
    setConfirmDraft("");
    setConfirmError(null);
    setConfirmBusy(false);
  }, [botKey]);

  const dispatchPrompt = useCallback(
    (text: string, sourceLabel: string) => {
      const normalized = text.trim();
      if (!normalized) return;
      if (isPersonal) {
        setConfirmSourceLabel(sourceLabel);
        setConfirmDraft(normalized);
        setConfirmError(null);
        setConfirmOpen(true);
        return;
      }
      onPrefillDraft(normalized);
    },
    [isPersonal, onPrefillDraft],
  );

  const loadSkillPreview = useCallback(
    async (skill: BotSkillSummary) => {
      const seq = ++skillReadSeqRef.current;
      const capturedBotKey = activeBotKeyRef.current;
      setSelectedSkill(skill);
      setSkillPreview(null);
      setSkillPreviewError(null);
      if (!hostEntry?.readBotSkillFile) {
        setSkillPreviewLoading(false);
        setSkillPreviewError(t("bots.quickActionsSkillUnavailable"));
        return;
      }
      setSkillPreviewLoading(true);
      try {
        const preferSource =
          skill.source === "builtin" || skill.source === "private" ? skill.source : undefined;
        const res = await hostEntry.readBotSkillFile({
          botId: bot.id,
          skillId: skill.id,
          relPath: "SKILL.md",
          actorMemberId: actorMemberId ?? undefined,
          ...(preferSource ? { preferSource } : {}),
        });
        if (
          !mountedRef.current ||
          activeBotKeyRef.current !== capturedBotKey ||
          skillReadSeqRef.current !== seq
        ) {
          return;
        }
        if (!res.found) {
          setSkillPreview(res);
          setSkillPreviewError(
            res.disabled
              ? t("bots.quickActionsSkillDisabledError")
              : t("bots.quickActionsSkillNotFound"),
          );
          return;
        }
        setSkillPreview(res);
      } catch (error) {
        if (
          !mountedRef.current ||
          activeBotKeyRef.current !== capturedBotKey ||
          skillReadSeqRef.current !== seq
        ) {
          return;
        }
        setSkillPreviewError(error instanceof Error ? error.message : String(error));
      } finally {
        if (
          mountedRef.current &&
          activeBotKeyRef.current === capturedBotKey &&
          skillReadSeqRef.current === seq
        ) {
          setSkillPreviewLoading(false);
        }
      }
    },
    [actorMemberId, bot.id, hostEntry, t],
  );

  const handleOpenSkills = useCallback(() => {
    setSkillQuery("");
    setSelectedSkill(null);
    setSkillPreview(null);
    setSkillPreviewError(null);
    setSkillPreviewLoading(false);
    setSkillsOpen(true);
  }, []);

  const handleSkillsOpenChange = useCallback((nextOpen: boolean) => {
    setSkillsOpen(nextOpen);
    if (!nextOpen) {
      skillReadSeqRef.current += 1;
      setSelectedSkill(null);
      setSkillPreview(null);
      setSkillPreviewError(null);
      setSkillPreviewLoading(false);
    }
  }, []);

  const handleBackToSkillList = useCallback(() => {
    skillReadSeqRef.current += 1;
    setSelectedSkill(null);
    setSkillPreview(null);
    setSkillPreviewError(null);
    setSkillPreviewLoading(false);
  }, []);

  const handleApplySelectedSkill = useCallback(() => {
    if (!selectedSkill) return;
    const text = t("bots.quickActionsSkillPrompt", {
      name: selectedSkill.name,
      id: selectedSkill.id,
    });
    const label = t("bots.quickActionsSkillSourceLabel", { name: selectedSkill.name });
    handleSkillsOpenChange(false);
    dispatchPrompt(text, label);
  }, [dispatchPrompt, handleSkillsOpenChange, selectedSkill, t]);

  const loadBots = useCallback(async () => {
    const seq = ++botsLoadSeqRef.current;
    const capturedBotKey = activeBotKeyRef.current;
    setBotsError(null);
    if (!hostEntry?.listBots) {
      setBotList([]);
      setBotsLoading(false);
      setBotsError(t("bots.quickActionsBotsUnavailable"));
      return;
    }
    setBotsLoading(true);
    try {
      const res = await hostEntry.listBots({
        actorMemberId: actorMemberId ?? undefined,
      });
      if (
        !mountedRef.current ||
        activeBotKeyRef.current !== capturedBotKey ||
        botsLoadSeqRef.current !== seq
      ) {
        return;
      }
      setBotList(Array.isArray(res?.bots) ? res.bots : []);
    } catch (error) {
      if (
        !mountedRef.current ||
        activeBotKeyRef.current !== capturedBotKey ||
        botsLoadSeqRef.current !== seq
      ) {
        return;
      }
      setBotsError(error instanceof Error ? error.message : String(error));
    } finally {
      if (
        mountedRef.current &&
        activeBotKeyRef.current === capturedBotKey &&
        botsLoadSeqRef.current === seq
      ) {
        setBotsLoading(false);
      }
    }
  }, [actorMemberId, hostEntry, t]);

  const handleOpenBots = useCallback(() => {
    setBotsOpen(true);
    void loadBots();
  }, [loadBots]);

  const handleBotsOpenChange = useCallback((nextOpen: boolean) => {
    setBotsOpen(nextOpen);
    if (!nextOpen) {
      botsLoadSeqRef.current += 1;
      setBotsLoading(false);
    }
  }, []);

  const handleSwitchTargetBot = useCallback(
    (item: BotRuntimeSummary) => {
      const ok = onSwitchBot({
        hostId: item.hostId || hostId,
        botId: item.bot.id,
        botName: item.bot.name,
      });
      if (ok) {
        handleBotsOpenChange(false);
        return;
      }
      toast.error(t("bots.quickActionsSwitchFailed"));
    },
    [handleBotsOpenChange, hostId, onSwitchBot, t, toast],
  );

  const handleDelegateTargetBot = useCallback(
    (item: BotRuntimeSummary) => {
      const text = t("bots.quickActionsDelegatePrompt", {
        name: item.bot.name,
        id: item.bot.id,
      });
      const label = t("bots.quickActionsDelegateSourceLabel", { name: item.bot.name });
      handleBotsOpenChange(false);
      dispatchPrompt(text, label);
    },
    [dispatchPrompt, handleBotsOpenChange, t],
  );

  const handleConfirmOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen && confirmInFlightRef.current) {
      return;
    }
    setConfirmOpen(nextOpen);
    if (!nextOpen) {
      setConfirmError(null);
    }
  }, []);

  const handleSubmitConfirm = useCallback(async () => {
    const text = confirmDraft.trim();
    if (!text || sending || confirmInFlightRef.current || !hostEntry?.sendBotMessage) {
      return;
    }
    const capturedBotKey = activeBotKeyRef.current;
    const seq = ++confirmSeqRef.current;
    confirmInFlightRef.current = true;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const ok = await onConfirmSend(text);
      if (
        !mountedRef.current ||
        activeBotKeyRef.current !== capturedBotKey ||
        confirmSeqRef.current !== seq
      ) {
        return;
      }
      if (ok) {
        setConfirmOpen(false);
        setConfirmDraft("");
        setConfirmSourceLabel("");
        setConfirmError(null);
      } else {
        setConfirmError(t("bots.quickActionsConfirmSendFailed"));
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        activeBotKeyRef.current !== capturedBotKey ||
        confirmSeqRef.current !== seq
      ) {
        return;
      }
      setConfirmError(error instanceof Error ? error.message : String(error));
    } finally {
      if (activeBotKeyRef.current === capturedBotKey && confirmSeqRef.current === seq) {
        confirmInFlightRef.current = false;
        if (mountedRef.current) {
          setConfirmBusy(false);
        }
      }
    }
  }, [confirmDraft, hostEntry?.sendBotMessage, onConfirmSend, sending, t]);

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (sk) =>
        sk.name.toLowerCase().includes(q) ||
        sk.id.toLowerCase().includes(q) ||
        sk.description.toLowerCase().includes(q),
    );
  }, [skillQuery, skills]);

  const sortedBots = useMemo(() => {
    return [...botList].sort((a, b) => {
      const aCurrent = a.bot.id === bot.id && (a.hostId || hostId) === hostId;
      const bCurrent = b.bot.id === bot.id && (b.hostId || hostId) === hostId;
      if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
      return a.bot.name.localeCompare(b.bot.name);
    });
  }, [bot.id, botList, hostId]);

  const mergedQuickActions = useMemo(
    () => mergeQuickActionsForBar(bot.quickActions, QUICK_PROMPT_TEMPLATES),
    [bot.quickActions],
  );

  const getSkillSourceLabel = (source: BotSkillSummary["source"]): string => {
    if (source === "builtin") return t("bots.quickActionsSkillSourceBuiltin");
    if (source === "private") return t("bots.quickActionsSkillSourcePrivate");
    return t("bots.quickActionsSkillSourceHost");
  };

  const getBotScopeLabel = (scope: BotRuntimeSummary["bot"]["scope"]): string =>
    scope === "team" ? t("bots.scopeTeam") : t("bots.scopePersonal");

  const confirmDisabled =
    sending || confirmBusy || !confirmDraft.trim() || !hostEntry?.sendBotMessage;

  const renderSkillPreviewBoxBody = (skill: BotSkillSummary) => {
    if (skillPreviewLoading) {
      return (
        <View style={styles.stateBox}>
          <Loading />
          <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.quickActionsSkillLoading")}
          </Text>
        </View>
      );
    }
    if (skillPreviewError) {
      return (
        <View style={styles.stateBox}>
          <Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />
          <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
            {skillPreviewError}
          </Text>
          <Pressable
            testID="bot-quick-skill-preview-retry"
            accessibilityRole="button"
            onPress={() => void loadSkillPreview(skill)}
            style={[
              styles.smallBtn,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
            <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
              {t("bots.quickActionsRetryAction")}
            </Text>
          </Pressable>
        </View>
      );
    }
    if (skillPreview && skillPreview.content.trim()) {
      return (
        <ScrollView style={styles.previewScroll}>
          <Text
            testID="bot-quick-skill-preview-content"
            style={[styles.previewText, { color: theme.colors.foreground }]}
          >
            {skillPreview.content}
          </Text>
        </ScrollView>
      );
    }
    return (
      <View style={styles.stateBox}>
        <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
          {t("bots.quickActionsSkillEmptyContent")}
        </Text>
      </View>
    );
  };

  const renderSkillsModalBody = () => {
    if (selectedSkill) {
      return (
        <>
          <View style={styles.previewHeaderRow}>
            <Pressable
              testID="bot-quick-skill-preview-back"
              accessibilityRole="button"
              onPress={handleBackToSkillList}
              style={[
                styles.smallBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="ChevronLeft" size={12} color={theme.colors.foregroundMuted} />
              <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
                {t("bots.quickActionsBackAction")}
              </Text>
            </Pressable>
            <Text
              numberOfLines={1}
              style={[styles.metaText, { color: theme.colors.foregroundMuted }]}
            >
              {getSkillSourceLabel(selectedSkill.source)}
              {selectedSkill.enabled === false || selectedSkill.builtinDisabled
                ? ` · ${t("bots.quickActionsSkillDisabledTag")}`
                : ""}
            </Text>
          </View>

          {selectedSkill.whenToUse ? (
            <Text style={[styles.captionText, { color: theme.colors.foregroundMuted }]}>
              {selectedSkill.whenToUse}
            </Text>
          ) : null}

          <View
            style={[
              styles.previewBox,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            {renderSkillPreviewBoxBody(selectedSkill)}
          </View>

          {skillPreview &&
          (skillPreview.referenceFiles.length > 0 || skillPreview.scriptFiles.length > 0) ? (
            <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
              {t("bots.quickActionsSkillAttachments", {
                refs: skillPreview.referenceFiles.length,
                scripts: skillPreview.scriptFiles.length,
              })}
            </Text>
          ) : null}

          <View style={styles.modalActions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => handleSkillsOpenChange(false)}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                {t("bots.quickActionsCloseAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="bot-quick-skill-preview-apply"
              accessibilityRole="button"
              onPress={handleApplySelectedSkill}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
            >
              <Text style={[styles.btnText, { color: accentFg, fontWeight: "600" }]}>
                {isPersonal
                  ? t("bots.quickActionsReviewSendAction")
                  : t("bots.quickActionsInsertDraftAction")}
              </Text>
            </Pressable>
          </View>
        </>
      );
    }
    if (skills.length === 0) {
      return (
        <View style={styles.stateBox}>
          <Icon name="FileText" size={16} color={theme.colors.foregroundMuted} />
          <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.quickActionsSkillsEmpty")}
          </Text>
        </View>
      );
    }
    return (
      <>
        <TextInput
          testID="bot-quick-skills-search"
          value={skillQuery}
          onChangeText={setSkillQuery}
          placeholder={t("bots.quickActionsSkillsSearchPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            styles.searchInput,
            {
              color: theme.colors.foreground,
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        />
        {filteredSkills.length === 0 ? (
          <View style={styles.stateBox}>
            <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
              {t("bots.quickActionsSkillsNoMatch")}
            </Text>
          </View>
        ) : (
          <ScrollView style={styles.listScroll}>
            <View style={styles.listCol}>
              {filteredSkills.map((skill) => {
                const isDisabled = skill.enabled === false || skill.builtinDisabled === true;
                return (
                  <Pressable
                    key={`${skill.source}:${skill.id}`}
                    testID={`bot-quick-skill-row-${skill.id}`}
                    accessibilityRole="button"
                    onPress={() => void loadSkillPreview(skill)}
                    style={[
                      styles.listRow,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                        opacity: isDisabled ? 0.6 : 1,
                      },
                    ]}
                  >
                    <View style={styles.listRowMeta}>
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="tail"
                        style={[styles.rowTitle, { color: theme.colors.foreground }]}
                      >
                        {skill.name}
                      </Text>
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="tail"
                        style={[styles.metaText, { color: theme.colors.foregroundMuted }]}
                      >
                        {getSkillSourceLabel(skill.source)}
                        {isDisabled ? ` · ${t("bots.quickActionsSkillDisabledTag")}` : ""}
                        {skill.description ? ` · ${skill.description}` : ""}
                      </Text>
                    </View>
                    <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        )}
      </>
    );
  };

  const renderBotsModalBody = () => {
    if (botsLoading) {
      return (
        <View style={styles.stateBox}>
          <Loading />
          <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.quickActionsBotsLoading")}
          </Text>
        </View>
      );
    }
    if (botsError) {
      return (
        <View style={styles.stateBox}>
          <Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />
          <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>{botsError}</Text>
          <Pressable
            testID="bot-quick-bots-retry"
            accessibilityRole="button"
            onPress={() => void loadBots()}
            style={[
              styles.smallBtn,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
            <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
              {t("bots.quickActionsRetryAction")}
            </Text>
          </Pressable>
        </View>
      );
    }
    if (sortedBots.length === 0) {
      return (
        <View style={styles.stateBox}>
          <Icon name="Bot" size={16} color={theme.colors.foregroundMuted} />
          <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.quickActionsBotsEmpty")}
          </Text>
        </View>
      );
    }
    return (
      <ScrollView style={styles.listScroll}>
        <View style={styles.listCol}>
          {sortedBots.map((item) => {
            const isCurrent = item.bot.id === bot.id && (item.hostId || hostId) === hostId;
            return (
              <View
                key={`${item.hostId || hostId}:${item.bot.id}`}
                style={[
                  styles.botRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.listRowMeta}>
                  <Text
                    numberOfLines={1}
                    style={[styles.rowTitle, { color: theme.colors.foreground }]}
                  >
                    {item.bot.name}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[styles.metaText, { color: theme.colors.foregroundMuted }]}
                  >
                    {getBotScopeLabel(item.bot.scope)}
                    {item.bot.description ? ` · ${item.bot.description}` : ""}
                  </Text>
                </View>
                {isCurrent ? (
                  <Text style={[styles.currentTag, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.quickActionsCurrentBot")}
                  </Text>
                ) : (
                  <View style={styles.rowActions}>
                    <Pressable
                      testID={`bot-quick-bot-switch-${item.bot.id}`}
                      accessibilityRole="button"
                      onPress={() => handleSwitchTargetBot(item)}
                      style={[
                        styles.smallBtn,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Icon name="ArrowRightLeft" size={12} color={theme.colors.foregroundMuted} />
                      <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
                        {t("bots.quickActionsSwitchAction")}
                      </Text>
                    </Pressable>
                    <Pressable
                      testID={`bot-quick-bot-delegate-${item.bot.id}`}
                      accessibilityRole="button"
                      onPress={() => handleDelegateTargetBot(item)}
                      style={[
                        styles.smallBtn,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Icon name="CornerDownRight" size={12} color={theme.colors.foregroundMuted} />
                      <Text style={[styles.smallBtnText, { color: theme.colors.foreground }]}>
                        {t("bots.quickActionsDelegateAction")}
                      </Text>
                    </Pressable>
                  </View>
                )}
              </View>
            );
          })}
        </View>
      </ScrollView>
    );
  };

  let confirmFeedbackText: string | null = null;
  if (!hostEntry?.sendBotMessage) {
    confirmFeedbackText = t("bots.quickActionsSendUnavailable");
  } else if (confirmError) {
    confirmFeedbackText = confirmError;
  }

  return (
    <View
      testID="bot-workbench-quick-actions"
      style={[
        styles.barOuter,
        {
          backgroundColor: theme.colors.surface1,
          borderTopColor: theme.colors.border,
        },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.barScroll}
        contentContainerStyle={[styles.barContent, compact ? styles.barContentCompact : undefined]}
      >
        <Pressable
          testID="bot-quick-action-skills"
          accessibilityRole="button"
          onPress={handleOpenSkills}
          style={[
            styles.actionBtn,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="FileText" size={12} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={[styles.actionText, { color: theme.colors.foreground }]}>
            {t("bots.quickActionsSkillsBtn")}
          </Text>
        </Pressable>

        <Pressable
          testID="bot-quick-action-bots"
          accessibilityRole="button"
          onPress={handleOpenBots}
          style={[
            styles.actionBtn,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Bot" size={12} color={theme.colors.foregroundMuted} />
          <Text numberOfLines={1} style={[styles.actionText, { color: theme.colors.foreground }]}>
            {t("bots.quickActionsBotsBtn")}
          </Text>
        </Pressable>

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

        {mergedQuickActions.map((item) => {
          const label = item.source === "custom" ? item.label : t(item.labelKey);
          const prompt = item.source === "custom" ? item.prompt : t(item.promptKey);
          const testId =
            item.source === "custom"
              ? `bot-quick-action-custom-${item.id}`
              : `bot-quick-action-template-${item.id}`;
          return (
            <Pressable
              key={`${item.source}:${item.id}`}
              testID={testId}
              accessibilityRole="button"
              onPress={() => dispatchPrompt(prompt, label)}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name={item.icon} size={12} color={theme.colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={[styles.actionText, { color: theme.colors.foreground }]}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}

        {onManageQuickActions ? (
          <Pressable
            testID="bot-quick-action-manage"
            accessibilityRole="button"
            accessibilityLabel={t("bots.quickActionsManageA11y")}
            onPress={onManageQuickActions}
            style={[
              styles.manageBtn,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="Plus" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </ScrollView>

      <Modal
        open={skillsOpen}
        onOpenChange={handleSkillsOpenChange}
        title={selectedSkill ? selectedSkill.name : t("bots.quickActionsSkillsTitle")}
        icon={<Icon name="FileText" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View testID="bot-quick-skills-modal" style={styles.modalBody}>
            {renderSkillsModalBody()}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={botsOpen}
        onOpenChange={handleBotsOpenChange}
        title={t("bots.quickActionsBotsTitle")}
        icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View testID="bot-quick-bots-modal" style={styles.modalBody}>
            {renderBotsModalBody()}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={confirmOpen}
        onOpenChange={handleConfirmOpenChange}
        title={t("bots.quickActionsConfirmTitle")}
        icon={<Icon name="Send" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <View testID="bot-quick-confirm-modal" style={styles.modalBody}>
            <Text
              testID="bot-quick-confirm-target"
              style={[styles.metaText, { color: theme.colors.foregroundMuted }]}
            >
              {t("bots.quickActionsConfirmTarget", {
                name: bot.name,
                scope: getBotScopeLabel(bot.scope),
              })}
              {confirmSourceLabel ? ` · ${confirmSourceLabel}` : ""}
            </Text>

            <TextInput
              testID="bot-quick-confirm-input"
              multiline
              value={confirmDraft}
              onChangeText={(next) => {
                setConfirmDraft(next);
                if (confirmError) setConfirmError(null);
              }}
              placeholder={t("bots.composerPlaceholder", { name: bot.name })}
              placeholderTextColor={theme.colors.foregroundMuted}
              editable={!confirmBusy && !sending}
              style={[
                styles.confirmInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            />

            {confirmFeedbackText ? (
              <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                {confirmFeedbackText}
              </Text>
            ) : null}

            <View style={styles.modalActions}>
              <Pressable
                testID="bot-quick-confirm-cancel"
                accessibilityRole="button"
                disabled={confirmBusy}
                onPress={() => handleConfirmOpenChange(false)}
                style={[
                  styles.secondaryBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    opacity: confirmBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                  {t("bots.quickActionsCancelAction")}
                </Text>
              </Pressable>
              <Pressable
                testID="bot-quick-confirm-submit"
                accessibilityRole="button"
                disabled={confirmDisabled}
                onPress={() => void handleSubmitConfirm()}
                style={[
                  styles.primaryBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    opacity: confirmDisabled ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={[styles.btnText, { color: accentFg, fontWeight: "600" }]}>
                  {confirmBusy || sending
                    ? t("bots.quickActionsSendingAction")
                    : t("bots.quickActionsConfirmSendAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  barOuter: {
    borderTopWidth: 1,
    flexGrow: 0,
    minWidth: 0,
    maxWidth: "100%",
    overflow: "hidden",
  },
  barScroll: {
    minWidth: 0,
    maxWidth: "100%",
  },
  barContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingLeft: 12,
    paddingRight: 16,
    paddingVertical: 8,
  },
  barContentCompact: {
    paddingLeft: 8,
    paddingRight: 14,
    paddingVertical: 6,
    gap: 6,
  },
  actionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minHeight: 28,
    borderRadius: 6,
    borderWidth: 1,
  },
  actionText: {
    fontSize: 11,
    fontWeight: "500",
  },
  manageBtn: {
    width: 28,
    height: 28,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  divider: {
    width: 1,
    height: 16,
  },
  modalBody: {
    gap: 12,
  },
  previewHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  previewBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    minHeight: 120,
    maxHeight: 280,
  },
  previewScroll: {
    maxHeight: 256,
  },
  previewText: {
    fontSize: 12,
    lineHeight: 18,
  },
  searchInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13,
  },
  confirmInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13,
    lineHeight: 18,
    minHeight: 112,
    maxHeight: 240,
    textAlignVertical: "top",
  },
  listScroll: {
    maxHeight: 320,
  },
  listCol: {
    gap: 8,
  },
  listRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 44,
  },
  botRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 44,
  },
  listRowMeta: {
    flex: 1,
    minWidth: 120,
    gap: 2,
  },
  rowTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minHeight: 28,
    borderRadius: 6,
    borderWidth: 1,
  },
  smallBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  metaText: {
    fontSize: 11,
  },
  captionText: {
    fontSize: 12,
    lineHeight: 16,
  },
  currentTag: {
    fontSize: 11,
    fontWeight: "500",
  },
  errorText: {
    fontSize: 12,
    lineHeight: 16,
    textAlign: "center",
  },
  stateBox: {
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 20,
    paddingHorizontal: 12,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  secondaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    minHeight: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    minHeight: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  btnText: {
    fontSize: 12,
    fontWeight: "500",
  },
});
