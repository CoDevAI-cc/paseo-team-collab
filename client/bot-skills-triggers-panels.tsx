import React, { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_PERIODIC_LEARNING_SCHEDULE_ID,
  DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS,
  getRecommendedHostSkillIdsForTemplate,
  type BotBuiltinToolGroup,
  type BotDefinition,
  type BotEventKind,
  type BotEventSubscription,
  type BotEvolutionProposal,
  type BotGuardrailStatus,
  type BotSchedule,
  type BotScheduleKind,
  type BotScheduleNotifySeverity,
  type BotScheduleThreadMode,
  type BotScheduleThreadRotation,
  type BotSkillSummary,
  type BotTriggerRunRecord,
  type BotTriggerRunStatus,
  type BotWebhookChannel,
  type BotWebhookProvider,
  type BotWritePolicy,
  type BuiltinSkillInstallStatus,
  type BuiltinSkillStatusItem,
  type BuiltinSkillToolGroup,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { AgentTextAssist } from "./agent-text-assist.js";
import {
  BotEvolutionProposalsCard,
  enableBotPeriodicLearning,
  EvolutionProposalItem,
  isEvolutionProposalPromotableToHub,
} from "./bot-evolution-proposals.js";
import { BotHubPromoteModal } from "./bot-hub-promote-modal.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { setWebElementTitle } from "./web.js";

export interface BotSkillsTriggersPanelsProps {
  activeTab: "skills" | "triggers";
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  canEdit: boolean;
  skills: BotSkillSummary[];
  evolutionProposals?: BotEvolutionProposal[];
  configuredSecretKeys: string[];
  guardrailStatus?: BotGuardrailStatus;
  recentRuns: BotTriggerRunRecord[];
  onRefreshBrain(): Promise<void>;
  onOpenEvolutionCenter?: () => void;
}

const TOOL_GROUPS: readonly BotBuiltinToolGroup[] = ["orchestration", "ops", "notify"];
const SCHEDULE_THREAD_ROTATIONS: readonly BotScheduleThreadRotation[] = [
  "none",
  "daily",
  "per_run",
];
const SCHEDULE_NOTIFY_SEVERITIES: readonly BotScheduleNotifySeverity[] = [
  "info",
  "warning",
  "urgent",
];
const WEBHOOK_PROVIDERS: readonly BotWebhookProvider[] = [
  "feishu",
  "dingtalk",
  "wecom",
  "slack",
  "generic",
];
const EVENT_KINDS: readonly BotEventKind[] = [
  "handoff.created",
  "handoff.returned",
  "handoff.claim",
  "triage.live_issue",
  "permission.waiting",
  "turn.failed",
  "turn.pr_created",
  "budget.alert",
];

function getToolGroupLabelKey(group: BotBuiltinToolGroup) {
  if (group === "orchestration") return "bots.toolGroupOrchestration" as const;
  if (group === "ops") return "bots.toolGroupOps" as const;
  return "bots.toolGroupNotify" as const;
}

function getBuiltinToolGroupLabelKey(group: BuiltinSkillToolGroup) {
  if (group === "delegation") return "bots.builtinSkillsGroupDelegation" as const;
  if (group === "setup") return "bots.builtinSkillsGroupSetup" as const;
  return "bots.builtinSkillsGroupAlways" as const;
}

function getBuiltinInstallStatusMeta(
  status: BuiltinSkillInstallStatus,
  theme: PluginTheme,
): {
  labelKey:
    | "bots.builtinSkillsStatusInstalled"
    | "bots.builtinSkillsStatusUpdatable"
    | "bots.builtinSkillsStatusOverridden"
    | "bots.builtinSkillsStatusNotInstalled";
  color: string;
} {
  if (status === "installed") {
    return { labelKey: "bots.builtinSkillsStatusInstalled", color: theme.colors.statusSuccess };
  }
  if (status === "updatable") {
    return { labelKey: "bots.builtinSkillsStatusUpdatable", color: theme.colors.accent };
  }
  if (status === "overridden") {
    return { labelKey: "bots.builtinSkillsStatusOverridden", color: theme.colors.statusWarning };
  }
  return {
    labelKey: "bots.builtinSkillsStatusNotInstalled",
    color: theme.colors.foregroundMuted,
  };
}

function getWebhookProviderLabelKey(provider: BotWebhookProvider) {
  if (provider === "feishu") return "bots.webhookFeishu" as const;
  if (provider === "dingtalk") return "bots.webhookDingtalk" as const;
  if (provider === "wecom") return "bots.webhookWecom" as const;
  if (provider === "slack") return "bots.webhookSlack" as const;
  return "bots.webhookGeneric" as const;
}

function getWritePolicyLabelKey(policy: BotWritePolicy) {
  if (policy === "confirm") return "bots.writePolicyConfirm" as const;
  if (policy === "safe-auto") return "bots.writePolicySafeAuto" as const;
  return "bots.writePolicyAuto" as const;
}

function getScheduleThreadRotationLabelKey(rotation: BotScheduleThreadRotation) {
  if (rotation === "daily") return "bots.scheduleThreadRotationDaily" as const;
  if (rotation === "per_run") return "bots.scheduleThreadRotationPerRun" as const;
  return "bots.scheduleThreadRotationNone" as const;
}

function getScheduleNotifySeverityLabelKey(severity: BotScheduleNotifySeverity) {
  if (severity === "urgent") return "bots.scheduleNotifySeverityUrgent" as const;
  if (severity === "warning") return "bots.scheduleNotifySeverityWarning" as const;
  return "bots.scheduleNotifySeverityInfo" as const;
}

function getScheduleNotifySeverityColor(
  severity: BotScheduleNotifySeverity,
  theme: PluginTheme,
): string {
  if (severity === "urgent") return theme.colors.statusDanger;
  if (severity === "warning") return theme.colors.statusWarning;
  return theme.colors.accent;
}

function getRunStatusColor(status: BotTriggerRunStatus, theme: PluginTheme): string {
  if (status === "queued" || status === "completed") return theme.colors.statusSuccess;
  if (status === "skipped_quiet_hours" || status === "skipped_cooldown" || status === "canceled") {
    return theme.colors.foregroundMuted;
  }
  if (status === "blocked_budget" || status === "blocked_rate_limit" || status === "failed") {
    return theme.colors.statusDanger;
  }
  return theme.colors.statusWarning;
}

export function BotSkillsTriggersPanels({
  activeTab,
  theme,
  hostEntry,
  bot,
  actorMemberId,
  canEdit,
  skills,
  evolutionProposals = [],
  configuredSecretKeys,
  guardrailStatus,
  recentRuns,
  onRefreshBrain,
  onOpenEvolutionCenter,
}: BotSkillsTriggersPanelsProps) {
  const { t, locale } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [promoteProposal, setPromoteProposal] = useState<BotEvolutionProposal | null>(null);

  useEffect(() => {
    setPromoteProposal(null);
  }, [bot.id]);

  // Built-in baseline skills status & read-only preview state
  const mountedRef = useRef(true);
  const builtinStatusSeqRef = useRef(0);
  const builtinReadSeqRef = useRef(0);
  const [builtinStatusTargetDir, setBuiltinStatusTargetDir] = useState<string | null>(null);
  const [builtinCanInstall, setBuiltinCanInstall] = useState(false);
  const [builtinStatusItems, setBuiltinStatusItems] = useState<BuiltinSkillStatusItem[]>([]);
  const [builtinStatusError, setBuiltinStatusError] = useState<string | null>(null);
  const [builtinInstalling, setBuiltinInstalling] = useState(false);
  const [expandedBuiltinSkillId, setExpandedBuiltinSkillId] = useState<string | null>(null);
  const [builtinPreviewContent, setBuiltinPreviewContent] = useState<string>("");
  const [builtinPreviewLoading, setBuiltinPreviewLoading] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const statusSeq = ++builtinStatusSeqRef.current;
    builtinReadSeqRef.current += 1;
    setExpandedBuiltinSkillId(null);
    setBuiltinPreviewContent("");
    setBuiltinPreviewLoading(false);
    setBuiltinStatusError(null);
    setBuiltinCanInstall(false);
    if (activeTab !== "skills" || !hostEntry.getBuiltinSkillsStatus) {
      return;
    }
    void hostEntry
      .getBuiltinSkillsStatus({
        actorMemberId: actorMemberId ?? undefined,
        botId: bot.id,
      })
      .then((res) => {
        if (!mountedRef.current || builtinStatusSeqRef.current !== statusSeq) return;
        setBuiltinStatusTargetDir(res.targetDir);
        setBuiltinCanInstall(res.canInstall === true);
        setBuiltinStatusItems(res.skills);
        setBuiltinStatusError(null);
      })
      .catch((error) => {
        if (!mountedRef.current || builtinStatusSeqRef.current !== statusSeq) return;
        setBuiltinCanInstall(false);
        setBuiltinStatusError(error instanceof Error ? error.message : String(error));
      });
  }, [activeTab, actorMemberId, bot.id, hostEntry]);

  // Private skill draft & bundle reference management
  const [newSkillId, setNewSkillId] = useState("");
  const [newSkillMarkdown, setNewSkillMarkdown] = useState("");
  const [skillResetNonce, setSkillResetNonce] = useState(0);
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null);
  const [refPathDraft, setRefPathDraft] = useState("references/guide.md");
  const [refContentDraft, setRefContentDraft] = useState("");
  const [loadedBundleRefs, setLoadedBundleRefs] = useState<string[]>([]);
  const [loadedBundleScripts, setLoadedBundleScripts] = useState<string[]>([]);

  // Webhook draft
  const [newWhId, setNewWhId] = useState("");
  const [newWhName, setNewWhName] = useState("");
  const [newWhProvider, setNewWhProvider] = useState<BotWebhookProvider>("feishu");
  const [newWhUrl, setNewWhUrl] = useState("");
  const [newWhSigningSecret, setNewWhSigningSecret] = useState("");

  // Guardrails draft
  const [dailyBudgetInput, setDailyBudgetInput] = useState(String(bot.guardrails.dailyBudgetUsd));
  const [hourlyCapInput, setHourlyCapInput] = useState(String(bot.guardrails.maxAutoRunsPerHour));
  const [cooldownInput, setCooldownInput] = useState(String(bot.guardrails.eventCooldownSec));
  const [writePolicy, setWritePolicy] = useState<BotWritePolicy>(bot.guardrails.writePolicy);
  const [planGateEnabled, setPlanGateEnabled] = useState(bot.planGateEnabled !== false);
  const [allowedProjectsInput, setAllowedProjectsInput] = useState(
    bot.guardrails.allowedProjectKeys.join(", "),
  );
  const [taskAutoArchiveHours, setTaskAutoArchiveHours] = useState<number | null>(
    bot.guardrails.taskAutoArchiveHours ?? null,
  );

  // Schedule draft
  const [newSchedId, setNewSchedId] = useState("");
  const [newSchedName, setNewSchedName] = useState("");
  const [newSchedKind, setNewSchedKind] = useState<BotScheduleKind>("interval");
  const [newSchedInterval, setNewSchedInterval] = useState("60");
  const [newSchedCron, setNewSchedCron] = useState("0 9 * * 1-5");
  const [newSchedQuietStart, setNewSchedQuietStart] = useState("");
  const [newSchedQuietEnd, setNewSchedQuietEnd] = useState("");
  const [newSchedThreadMode, setNewSchedThreadMode] = useState<BotScheduleThreadMode>("dedicated");
  const [newSchedThreadRotation, setNewSchedThreadRotation] =
    useState<BotScheduleThreadRotation>("none");
  const [newSchedNotifyMemberIds, setNewSchedNotifyMemberIds] = useState<string[]>([]);
  const [newSchedNotifySeverity, setNewSchedNotifySeverity] =
    useState<BotScheduleNotifySeverity>("info");
  const [newSchedPrompt, setNewSchedPrompt] = useState("");
  const [schedResetNonce, setSchedResetNonce] = useState(0);
  const [evtResetNonce, setEvtResetNonce] = useState(0);

  // Event subscription draft
  const [newEvtId, setNewEvtId] = useState("");
  const [newEvtKind, setNewEvtKind] = useState<BotEventKind>("triage.live_issue");
  const [newEvtThreadMode, setNewEvtThreadMode] = useState<BotScheduleThreadMode>("dedicated");
  const [newEvtThreadRotation, setNewEvtThreadRotation] =
    useState<BotScheduleThreadRotation>("none");
  const [newEvtFilter, setNewEvtFilter] = useState("");
  const [newEvtTemplate, setNewEvtTemplate] = useState(
    "Inspect {workspace} ({agent}) triggered by {member}: {summary}",
  );

  useEffect(() => {
    setDailyBudgetInput(String(bot.guardrails.dailyBudgetUsd));
    setHourlyCapInput(String(bot.guardrails.maxAutoRunsPerHour));
    setCooldownInput(String(bot.guardrails.eventCooldownSec));
    setWritePolicy(bot.guardrails.writePolicy);
    setPlanGateEnabled(bot.planGateEnabled !== false);
    setAllowedProjectsInput(bot.guardrails.allowedProjectKeys.join(", "));
    setTaskAutoArchiveHours(bot.guardrails.taskAutoArchiveHours ?? null);
  }, [bot]);

  useEffect(() => {
    setNewSchedThreadRotation("none");
    setNewSchedNotifyMemberIds([]);
    setNewSchedNotifySeverity("info");
    setNewEvtThreadMode("dedicated");
    setNewEvtThreadRotation("none");
  }, [bot.id]);

  const memberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of hostEntry.latestSnapshot?.members ?? []) {
      map.set(member.id, member.name?.trim() || member.id);
    }
    return map;
  }, [hostEntry.latestSnapshot?.members]);

  const scheduleNotifyMemberChoices = useMemo(() => {
    const byId = new Map<string, string>();
    for (const member of hostEntry.latestSnapshot?.members ?? []) {
      if (member.enabled === false && !newSchedNotifyMemberIds.includes(member.id)) {
        continue;
      }
      const displayName = member.name?.trim() || member.id;
      byId.set(member.id, `${displayName} (@${member.id})`);
    }
    for (const selectedId of newSchedNotifyMemberIds) {
      if (!byId.has(selectedId)) {
        byId.set(selectedId, `@${selectedId}`);
      }
    }
    return Array.from(byId.entries()).map(([id, label]) => ({ id, label }));
  }, [hostEntry.latestSnapshot?.members, newSchedNotifyMemberIds]);

  const handleToggleScheduleNotifyMember = (memberId: string) => {
    setNewSchedNotifyMemberIds((prev) => {
      if (prev.includes(memberId)) {
        return prev.filter((id) => id !== memberId);
      }
      if (prev.length >= 20) {
        return prev;
      }
      return [...prev, memberId];
    });
  };

  const handleToggleToolGroup = async (group: BotBuiltinToolGroup) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const has = bot.enabledBuiltinToolGroups.includes(group);
    const nextGroups = has
      ? bot.enabledBuiltinToolGroups.filter((g) => g !== group)
      : [...bot.enabledBuiltinToolGroups, group];
    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        enabledBuiltinToolGroups: nextGroups,
      });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleToggleBuiltinSkillDisabled = async (skillId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const current = bot.disabledBuiltinSkillIds ?? [];
    const isDisabled = current.includes(skillId);
    const nextIds = isDisabled ? current.filter((id) => id !== skillId) : [...current, skillId];
    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        disabledBuiltinSkillIds: nextIds,
      });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleInstallBuiltinSkills = async () => {
    if (!builtinCanInstall || !actorMemberId || !hostEntry.installBuiltinSkills) return;
    const seq = ++builtinStatusSeqRef.current;
    setBuiltinInstalling(true);
    try {
      const res = await hostEntry.installBuiltinSkills({
        actorMemberId,
        force: false,
      });
      if (!mountedRef.current) return;
      if (builtinStatusSeqRef.current === seq) {
        setBuiltinStatusTargetDir(res.targetDir);
        setBuiltinStatusItems(res.skills);
        setBuiltinStatusError(null);
      }
      toast.show(
        t("bots.builtinSkillsToastInstalled", {
          installed: res.installed.length,
          updated: res.updated.length,
          unchanged: res.unchanged.length,
        }),
        { variant: "success" },
      );
      const customSkipped = res.skipped.filter((s) => s.reason === "overridden_by_custom_skill");
      if (customSkipped.length > 0) {
        toast.show(t("bots.builtinSkillsToastSkipped", { count: customSkipped.length }), {
          variant: "info",
        });
      }
      await onRefreshBrain();
    } catch (error) {
      if (mountedRef.current) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
    } finally {
      if (mountedRef.current) setBuiltinInstalling(false);
    }
  };

  const handleToggleBuiltinPreview = async (skillId: string) => {
    if (expandedBuiltinSkillId === skillId) {
      builtinReadSeqRef.current += 1;
      setExpandedBuiltinSkillId(null);
      setBuiltinPreviewContent("");
      setBuiltinPreviewLoading(false);
      return;
    }
    if (!hostEntry.readBotSkillFile) return;
    const seq = ++builtinReadSeqRef.current;
    setExpandedBuiltinSkillId(skillId);
    setBuiltinPreviewContent("");
    setBuiltinPreviewLoading(true);
    try {
      const res = await hostEntry.readBotSkillFile({
        botId: bot.id,
        skillId,
        relPath: "SKILL.md",
        actorMemberId: actorMemberId ?? undefined,
        preferSource: "builtin",
      });
      if (!mountedRef.current || builtinReadSeqRef.current !== seq) return;
      if (res.found) {
        setBuiltinPreviewContent(res.content);
      } else {
        setBuiltinPreviewContent(
          res.disabled ? t("bots.builtinSkillsStatusDisabled") : t("bots.builtinSkillsLoadFailed"),
        );
      }
    } catch (error) {
      if (!mountedRef.current || builtinReadSeqRef.current !== seq) return;
      setBuiltinPreviewContent(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current && builtinReadSeqRef.current === seq) {
        setBuiltinPreviewLoading(false);
      }
    }
  };

  const handleToggleHostSkill = async (skillId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const has = bot.enabledHostSkillIds.includes(skillId);
    const nextIds = has
      ? bot.enabledHostSkillIds.filter((id) => id !== skillId)
      : [...bot.enabledHostSkillIds, skillId];
    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        enabledHostSkillIds: nextIds,
      });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSavePrivateSkill = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.saveBotSkill) return;
    const skillId = newSkillId.trim().toLowerCase();
    if (!skillId || !newSkillMarkdown.trim()) return;
    setBusy(true);
    try {
      await hostEntry.saveBotSkill({
        botId: bot.id,
        actorMemberId,
        skillId,
        markdown: newSkillMarkdown,
      });
      setNewSkillId("");
      setNewSkillMarkdown("");
      setSkillResetNonce((n) => n + 1);
      toast.show(t("bots.toastSkillSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePrivateSkill = async (skillId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.deleteBotSkill) return;
    setBusy(true);
    try {
      await hostEntry.deleteBotSkill({
        botId: bot.id,
        actorMemberId,
        skillId,
      });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleAddWebhook = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const id = newWhId.trim().toLowerCase();
    const name = newWhName.trim();
    const url = newWhUrl.trim();
    if (!id || !name || !url) return;

    const urlSecretKey = `bot:${bot.id}:webhook:${id}`;
    const signingVal = newWhSigningSecret.trim();
    const signingSecretKey = signingVal ? `bot:${bot.id}:webhook-sign:${id}` : undefined;

    const nextChannel: BotWebhookChannel = {
      id,
      name,
      provider: newWhProvider,
      urlSecretKey,
      ...(signingSecretKey ? { signingSecretKey } : {}),
      enabled: true,
    };
    const nextWebhooks = [...bot.webhooks.filter((w) => w.id !== id), nextChannel];
    const inlineSecretValues: Record<string, string> = {
      [urlSecretKey]: url,
      ...(signingSecretKey && signingVal ? { [signingSecretKey]: signingVal } : {}),
    };

    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        webhooks: nextWebhooks,
        inlineSecretValues,
      });
      setNewWhId("");
      setNewWhName("");
      setNewWhUrl("");
      setNewWhSigningSecret("");
      toast.show(t("bots.toastWebhookSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveWebhook = async (channelId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        webhooks: bot.webhooks.filter((w) => w.id !== channelId),
      });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleTestWebhook = async (channelId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.testBotWebhook) return;
    setBusy(true);
    try {
      const res = await hostEntry.testBotWebhook({
        botId: bot.id,
        actorMemberId,
        channelId,
      });
      if (res.ok) {
        toast.show(t("bots.toastWebhookTestOk"), { variant: "success" });
      } else {
        toast.error(res.error ?? t("bots.webhookTestFailed"));
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSaveGuardrails = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const dailyBudgetUsd = Math.max(0, Number(dailyBudgetInput) || 0);
    const maxAutoRunsPerHour = Math.max(1, Math.min(120, Math.round(Number(hourlyCapInput) || 12)));
    const eventCooldownSec = Math.max(0, Math.min(86400, Math.round(Number(cooldownInput) || 120)));
    const allowedProjectKeys = allowedProjectsInput
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        planGateEnabled,
        guardrails: {
          ...bot.guardrails,
          dailyBudgetUsd,
          maxAutoRunsPerHour,
          eventCooldownSec,
          writePolicy,
          allowedProjectKeys,
          taskAutoArchiveHours,
        },
      });
      toast.show(t("bots.toastGuardrailsSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleResetGuardrail = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.resetBotGuardrail) return;
    setBusy(true);
    try {
      await hostEntry.resetBotGuardrail({ botId: bot.id, actorMemberId });
      toast.show(t("bots.toastGuardrailResumed"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleAddSchedule = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const id = newSchedId.trim().toLowerCase();
    const name = newSchedName.trim();
    const prompt = newSchedPrompt.trim();
    if (!id || !name || !prompt) return;

    const existingSchedule = bot.schedules.find((s) => s.id === id);
    const normalizedNotifyMemberIds = Array.from(
      new Set(newSchedNotifyMemberIds.map((m) => m.trim()).filter((m) => m.length > 0)),
    ).slice(0, 20);
    const entry: BotSchedule = {
      id,
      name,
      kind: newSchedKind,
      intervalMinutes: Math.max(5, Math.min(10080, Math.round(Number(newSchedInterval) || 60))),
      ...(newSchedKind === "cron" && newSchedCron.trim() ? { cronExpr: newSchedCron.trim() } : {}),
      ...(existingSchedule?.timezone ? { timezone: existingSchedule.timezone } : {}),
      prompt,
      ...(newSchedQuietStart.trim() ? { quietHoursStart: newSchedQuietStart.trim() } : {}),
      ...(newSchedQuietEnd.trim() ? { quietHoursEnd: newSchedQuietEnd.trim() } : {}),
      threadMode: newSchedThreadMode,
      threadRotation: newSchedThreadRotation,
      ...(normalizedNotifyMemberIds.length > 0
        ? {
            notifyMemberIds: normalizedNotifyMemberIds,
            notifySeverity: newSchedNotifySeverity,
          }
        : {}),
      enabled: existingSchedule?.enabled ?? true,
    };

    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        schedules: [...bot.schedules.filter((s) => s.id !== id), entry],
      });
      setNewSchedId("");
      setNewSchedName("");
      setNewSchedKind("interval");
      setNewSchedQuietStart("");
      setNewSchedQuietEnd("");
      setNewSchedThreadMode("dedicated");
      setNewSchedPrompt("");
      setNewSchedThreadRotation("none");
      setNewSchedNotifyMemberIds([]);
      setNewSchedNotifySeverity("info");
      setSchedResetNonce((n) => n + 1);
      toast.show(t("bots.toastTriggerSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleLoadScheduleForEdit = (sched: BotSchedule) => {
    setNewSchedId(sched.id);
    setNewSchedName(sched.name);
    setNewSchedKind(sched.kind);
    setNewSchedInterval(String(sched.intervalMinutes));
    setNewSchedCron(sched.cronExpr ?? "0 9 * * 1-5");
    setNewSchedQuietStart(sched.quietHoursStart ?? "");
    setNewSchedQuietEnd(sched.quietHoursEnd ?? "");
    setNewSchedThreadMode(sched.threadMode ?? "dedicated");
    setNewSchedThreadRotation(sched.threadRotation ?? "none");
    setNewSchedNotifyMemberIds(sched.notifyMemberIds ?? []);
    setNewSchedNotifySeverity(sched.notifySeverity ?? "info");
    setNewSchedPrompt(sched.prompt);
  };

  const handleUpdateScheduleThreadRotation = async (
    scheduleId: string,
    threadRotation: BotScheduleThreadRotation,
  ) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const existing = bot.schedules.find((s) => s.id === scheduleId);
    if (!existing || (existing.threadRotation ?? "none") === threadRotation) return;
    const next = bot.schedules.map((s) => (s.id === scheduleId ? { ...s, threadRotation } : s));
    setBusy(true);
    try {
      await hostEntry.updateBot({ botId: bot.id, actorMemberId, schedules: next });
      toast.show(t("bots.toastTriggerSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleToggleSchedule = async (scheduleId: string, enabled: boolean) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const next = bot.schedules.map((s) => (s.id === scheduleId ? { ...s, enabled } : s));
    setBusy(true);
    try {
      await hostEntry.updateBot({ botId: bot.id, actorMemberId, schedules: next });
      await onRefreshBrain();
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSchedule = async (scheduleId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        schedules: bot.schedules.filter((s) => s.id !== scheduleId),
      });
      await onRefreshBrain();
    } finally {
      setBusy(false);
    }
  };

  const handleRunScheduleNow = async (scheduleId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.triggerBotRun) return;
    setBusy(true);
    try {
      const res = await hostEntry.triggerBotRun({
        botId: bot.id,
        actorMemberId,
        scheduleId,
      });
      if (res.ok) {
        toast.show(t("bots.toastRunQueued"), { variant: "success" });
      } else {
        toast.error(res.run.summary);
      }
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleAddEventSub = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const id = newEvtId.trim().toLowerCase();
    const promptTemplate = newEvtTemplate.trim();
    if (!id || !promptTemplate) return;

    const existingSub = bot.eventSubscriptions.find((e) => e.id === id);
    const entry: BotEventSubscription = {
      id,
      eventKind: newEvtKind,
      promptTemplate,
      ...(newEvtFilter.trim() ? { projectFilter: newEvtFilter.trim() } : {}),
      threadMode: newEvtThreadMode,
      threadRotation: newEvtThreadRotation,
      enabled: existingSub?.enabled ?? true,
    };

    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        eventSubscriptions: [...bot.eventSubscriptions.filter((e) => e.id !== id), entry],
      });
      setNewEvtId("");
      setNewEvtFilter("");
      setNewEvtThreadMode("dedicated");
      setNewEvtThreadRotation("none");
      setEvtResetNonce((n) => n + 1);
      toast.show(t("bots.toastTriggerSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEventSub = async (subId: string, enabled: boolean) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const next = bot.eventSubscriptions.map((e) => (e.id === subId ? { ...e, enabled } : e));
    setBusy(true);
    try {
      await hostEntry.updateBot({ botId: bot.id, actorMemberId, eventSubscriptions: next });
      await onRefreshBrain();
    } finally {
      setBusy(false);
    }
  };

  const handleLoadEventSubForEdit = (sub: BotEventSubscription) => {
    setNewEvtId(sub.id);
    setNewEvtKind(sub.eventKind);
    setNewEvtFilter(sub.projectFilter ?? "");
    setNewEvtThreadMode(sub.threadMode ?? "dedicated");
    setNewEvtThreadRotation(sub.threadRotation ?? "none");
    setNewEvtTemplate(sub.promptTemplate);
  };

  const handleUpdateEventSubThreadRotation = async (
    subId: string,
    threadRotation: BotScheduleThreadRotation,
  ) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const existing = bot.eventSubscriptions.find((e) => e.id === subId);
    if (!existing || (existing.threadRotation ?? "none") === threadRotation) return;
    const next = bot.eventSubscriptions.map((e) => (e.id === subId ? { ...e, threadRotation } : e));
    setBusy(true);
    try {
      await hostEntry.updateBot({ botId: bot.id, actorMemberId, eventSubscriptions: next });
      toast.show(t("bots.toastTriggerSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEventSubThreadMode = async (
    subId: string,
    threadMode: BotScheduleThreadMode,
  ) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    const next = bot.eventSubscriptions.map((e) => (e.id === subId ? { ...e, threadMode } : e));
    setBusy(true);
    try {
      await hostEntry.updateBot({ botId: bot.id, actorMemberId, eventSubscriptions: next });
      toast.show(t("bots.toastTriggerSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteEventSub = async (subId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot) return;
    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        eventSubscriptions: bot.eventSubscriptions.filter((e) => e.id !== subId),
      });
      await onRefreshBrain();
    } finally {
      setBusy(false);
    }
  };

  const handleOpenSkillFiles = async (sk: BotSkillSummary) => {
    if (expandedSkillId === sk.id) {
      setExpandedSkillId(null);
      return;
    }
    setExpandedSkillId(sk.id);
    const defaultRef = sk.referenceFiles?.[0] ?? "references/guide.md";
    setRefPathDraft(defaultRef);
    setLoadedBundleRefs(sk.referenceFiles ?? []);
    setLoadedBundleScripts(sk.scriptFiles ?? []);
    if (sk.referenceFiles?.[0] && hostEntry.readBotSkillFile) {
      setBusy(true);
      try {
        const res = await hostEntry.readBotSkillFile({
          botId: bot.id,
          skillId: sk.id,
          relPath: sk.referenceFiles[0],
          actorMemberId: actorMemberId ?? undefined,
        });
        setRefContentDraft(res.content);
        setLoadedBundleRefs(res.referenceFiles);
        setLoadedBundleScripts(res.scriptFiles);
      } catch (error) {
        toast.error(
          t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
        );
      } finally {
        setBusy(false);
      }
    } else {
      setRefContentDraft("");
    }
  };

  const handleLoadSkillReference = async (skillId: string, relPath: string) => {
    if (!hostEntry.readBotSkillFile) return;
    setBusy(true);
    try {
      const res = await hostEntry.readBotSkillFile({
        botId: bot.id,
        skillId,
        relPath,
        actorMemberId: actorMemberId ?? undefined,
      });
      setRefPathDraft(res.relPath);
      setRefContentDraft(res.content);
      setLoadedBundleRefs(res.referenceFiles);
      setLoadedBundleScripts(res.scriptFiles);
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSkillReference = async (skillId: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.saveBotSkillFile) return;
    const targetRel = refPathDraft.trim();
    if (!targetRel || !refContentDraft.trim()) return;
    setBusy(true);
    try {
      await hostEntry.saveBotSkillFile({
        botId: bot.id,
        skillId,
        relPath: targetRel,
        content: refContentDraft,
        actorMemberId,
      });
      toast.show(t("bots.toastSkillRefSaved"), { variant: "success" });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSkillReference = async (skillId: string, relPath: string) => {
    if (!canEdit || !actorMemberId || !hostEntry.deleteBotSkillFile) return;
    setBusy(true);
    try {
      await hostEntry.deleteBotSkillFile({
        botId: bot.id,
        skillId,
        relPath,
        actorMemberId,
      });
      toast.show(t("bots.toastSkillRefDeleted"), { variant: "success" });
      if (refPathDraft === relPath) {
        setRefContentDraft("");
      }
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleResolveSkillProposal = async (
    proposal: BotEvolutionProposal,
    decision: "accept" | "reject",
  ) => {
    if (!canEdit || !actorMemberId || !hostEntry.resolveBotEvolution) return;
    setBusy(true);
    try {
      await hostEntry.resolveBotEvolution({
        botId: bot.id,
        proposalId: proposal.proposalId,
        actorMemberId,
        decision,
      });
      toast.show(
        decision === "accept"
          ? t("bots.toastEvolutionAccepted", { title: proposal.title })
          : t("bots.toastEvolutionRejected"),
        { variant: "success" },
      );
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleEnablePeriodicLearning = async () => {
    if (!canEdit || !actorMemberId) return;
    setBusy(true);
    try {
      const updated = await enableBotPeriodicLearning({
        bot,
        actorMemberId,
        hostEntry,
        locale,
      });
      if (updated) {
        toast.show(
          bot.memoryPolicy.mode === "mcp"
            ? t("bots.toastLearningEnabled")
            : t("bots.toastLearningEnabledWithExtract"),
          { variant: "success" },
        );
        await onRefreshBrain();
      }
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  const recommendedSkillIds = new Set(getRecommendedHostSkillIdsForTemplate(bot.templateId));

  const handleEnableRecommendedHostSkills = async (missingIds: readonly string[]) => {
    if (!canEdit || !actorMemberId || !hostEntry.updateBot || missingIds.length === 0) return;
    const nextIds = Array.from(new Set([...bot.enabledHostSkillIds, ...missingIds]));
    setBusy(true);
    try {
      await hostEntry.updateBot({
        botId: bot.id,
        actorMemberId,
        enabledHostSkillIds: nextIds,
      });
      toast.show(t("bots.toastRecommendedSkillsEnabled", { count: missingIds.length }), {
        variant: "success",
      });
      await onRefreshBrain();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setBusy(false);
    }
  };

  if (activeTab === "skills") {
    const hostSkills = skills.filter((s) => s.source === "host");
    const sortedHostSkills = [...hostSkills].sort((a, b) => {
      const aRec = recommendedSkillIds.has(a.id) ? 1 : 0;
      const bRec = recommendedSkillIds.has(b.id) ? 1 : 0;
      if (aRec !== bRec) return bRec - aRec;
      return a.name.localeCompare(b.name);
    });
    const missingRecommendedIds = hostSkills
      .filter((s) => recommendedSkillIds.has(s.id) && !s.enabled)
      .map((s) => s.id);
    const privateSkills = skills.filter((s) => s.source === "private");
    const builtinSkills = skills.filter((s) => s.source === "builtin");
    const builtinStatusById = new Map(builtinStatusItems.map((item) => [item.id, item]));
    const disabledBuiltinSet = new Set(bot.disabledBuiltinSkillIds ?? []);
    const showBuiltinSection = builtinSkills.length > 0 || builtinStatusItems.length > 0;
    const builtinRows =
      builtinSkills.length > 0
        ? builtinSkills.map((sk) => ({
            id: sk.id,
            name: sk.name,
            description: sk.description,
            version: sk.builtinVersion ?? builtinStatusById.get(sk.id)?.version ?? "1.0.0",
            toolGroup: (sk.builtinToolGroup ??
              builtinStatusById.get(sk.id)?.toolGroup ??
              "always") as BuiltinSkillToolGroup,
            disabled: sk.builtinDisabled === true || disabledBuiltinSet.has(sk.id),
            installStatus: builtinStatusById.get(sk.id)?.installStatus ?? null,
          }))
        : builtinStatusItems.map((item) => ({
            id: item.id,
            name: item.name,
            description: item.description,
            version: item.version,
            toolGroup: item.toolGroup,
            disabled: item.disabled === true || disabledBuiltinSet.has(item.id),
            installStatus: item.installStatus,
          }));
    const pendingSkillProposals = evolutionProposals.filter(
      (p) => p.status === "pending" && p.target === "private_skill",
    );
    const showPromotableSection =
      canEdit &&
      Boolean(actorMemberId) &&
      Boolean(hostEntry.promoteHubSkill) &&
      bot.hubBinding?.state !== "detached";
    const promotableProposals = showPromotableSection
      ? evolutionProposals.filter((p) => isEvolutionProposalPromotableToHub(p))
      : [];

    return (
      <View style={styles.section}>
        <BotEvolutionProposalsCard
          theme={theme}
          proposals={pendingSkillProposals}
          canEdit={canEdit}
          busy={busy}
          onResolve={(proposal, decision) => void handleResolveSkillProposal(proposal, decision)}
          onOpenEvolutionCenter={onOpenEvolutionCenter}
        />

        {promotableProposals.length > 0 ? (
          <View
            testID="hub-promotable-proposals-section"
            style={[
              styles.card,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("bots.hubPromotableSectionTitle", { count: promotableProposals.length })}
            </Text>
            {promotableProposals.map((proposal) => (
              <EvolutionProposalItem
                key={proposal.proposalId}
                theme={theme}
                proposal={proposal}
                canEdit={canEdit}
                busy={busy}
                onPromoteToHub={(item) => {
                  const full = promotableProposals.find((p) => p.proposalId === item.proposalId);
                  if (full) setPromoteProposal(full);
                }}
              />
            ))}
          </View>
        ) : null}

        <BotHubPromoteModal
          open={promoteProposal !== null}
          theme={theme}
          hostEntry={hostEntry}
          bot={bot}
          actorMemberId={actorMemberId}
          proposal={promoteProposal}
          skills={skills}
          onClose={() => setPromoteProposal(null)}
        />

        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          {t("bots.toolGroupsTitle")}
        </Text>
        <View style={styles.chipRow}>
          {TOOL_GROUPS.map((group) => {
            const active = bot.enabledBuiltinToolGroups.includes(group);
            return (
              <Pressable
                key={group}
                accessibilityRole="button"
                disabled={!canEdit || busy}
                onPress={() => void handleToggleToolGroup(group)}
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
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: active ? "600" : "400",
                  }}
                >
                  {t(getToolGroupLabelKey(group))}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {showBuiltinSection ? (
          <View
            testID="builtin-skills-section"
            style={[
              styles.card,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                gap: 8,
              },
            ]}
          >
            <View style={[styles.rowBetween, { flexWrap: "wrap", rowGap: 8 }]}>
              <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
                <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                  {t("bots.builtinSkillsTitle")}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {t("bots.builtinSkillsSubtitle")}
                </Text>
                {builtinStatusTargetDir ? (
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}
                  >
                    {t("bots.builtinSkillsTargetHint", { dir: builtinStatusTargetDir })}
                  </Text>
                ) : null}
              </View>
              {builtinCanInstall && hostEntry.installBuiltinSkills ? (
                <Pressable
                  testID="builtin-skills-install-btn"
                  accessibilityRole="button"
                  disabled={busy || builtinInstalling}
                  onPress={() => void handleInstallBuiltinSkills()}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: theme.colors.surface2,
                      borderColor: theme.colors.accent,
                      opacity: busy || builtinInstalling ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}>
                    {builtinInstalling
                      ? t("bots.builtinSkillsInstalling")
                      : t("bots.builtinSkillsInstallAction")}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {builtinStatusError ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                {t("bots.builtinSkillsStatusError", { error: builtinStatusError })}
              </Text>
            ) : null}

            <View style={{ gap: 8 }}>
              {builtinRows.map((item) => {
                const isExpanded = expandedBuiltinSkillId === item.id;
                const installMeta = item.installStatus
                  ? getBuiltinInstallStatusMeta(item.installStatus, theme)
                  : null;
                return (
                  <View
                    key={item.id}
                    testID={`builtin-skill-row-${item.id}`}
                    style={{
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      borderRadius: 8,
                      padding: 12,
                      gap: 8,
                    }}
                  >
                    <View style={[styles.rowBetween, { alignItems: "flex-start", gap: 8 }]}>
                      <View style={[styles.flexCol, { gap: 4 }]}>
                        <View style={[styles.chipRow, { alignItems: "center", gap: 8 }]}>
                          <Text
                            style={{
                              color: item.disabled
                                ? theme.colors.foregroundMuted
                                : theme.colors.foreground,
                              fontSize: 12,
                              fontWeight: "600",
                            }}
                          >
                            {item.name}
                          </Text>
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                            v{item.version}
                          </Text>
                          <View
                            style={[
                              styles.fallbackBadge,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.fallbackBadgeText,
                                { color: theme.colors.foregroundMuted, fontWeight: "500" },
                              ]}
                            >
                              {t(getBuiltinToolGroupLabelKey(item.toolGroup))}
                            </Text>
                          </View>
                          {item.disabled ? (
                            <View
                              style={[
                                styles.fallbackBadge,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface2,
                                },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.fallbackBadgeText,
                                  { color: theme.colors.foregroundMuted, fontWeight: "500" },
                                ]}
                              >
                                {t("bots.builtinSkillsStatusDisabled")}
                              </Text>
                            </View>
                          ) : null}
                          {installMeta ? (
                            <View
                              style={[
                                styles.fallbackBadge,
                                {
                                  borderColor: installMeta.color,
                                  backgroundColor: theme.colors.surface1,
                                },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.fallbackBadgeText,
                                  { color: installMeta.color, fontWeight: "500" },
                                ]}
                              >
                                {t(installMeta.labelKey)}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        {item.description ? (
                          <Text
                            numberOfLines={2}
                            style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                          >
                            {item.description}
                          </Text>
                        ) : null}
                      </View>
                      <View style={[styles.rowActions, { gap: 8 }]}>
                        {hostEntry.readBotSkillFile ? (
                          <Pressable
                            testID={`builtin-skill-view-${item.id}`}
                            accessibilityRole="button"
                            disabled={busy}
                            onPress={() => void handleToggleBuiltinPreview(item.id)}
                            style={[
                              styles.chipBtn,
                              {
                                backgroundColor: isExpanded
                                  ? theme.colors.surface2
                                  : theme.colors.surface1,
                                borderColor: isExpanded ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                              {isExpanded
                                ? t("bots.builtinSkillsHideAction")
                                : t("bots.builtinSkillsViewAction")}
                            </Text>
                          </Pressable>
                        ) : null}
                        <Switch
                          testID={`builtin-skill-switch-${item.id}`}
                          value={!item.disabled}
                          disabled={!canEdit || busy}
                          onValueChange={() => void handleToggleBuiltinSkillDisabled(item.id)}
                          accessibilityLabel={item.name}
                          trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                        />
                      </View>
                    </View>
                    {isExpanded ? (
                      <View
                        style={{
                          borderTopWidth: 1,
                          borderTopColor: theme.colors.border,
                          paddingTop: 8,
                        }}
                      >
                        <Text
                          selectable
                          style={{
                            color: theme.colors.foregroundMuted,
                            fontSize: 11,
                            lineHeight: 16,
                          }}
                        >
                          {builtinPreviewLoading ? "…" : builtinPreviewContent}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={styles.rowBetween}>
          <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
            {t("bots.hostSkillsTitle")}
          </Text>
          {canEdit && missingRecommendedIds.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void handleEnableRecommendedHostSkills(missingRecommendedIds)}
              style={[
                styles.chipBtn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                {t("bots.enableRecommendedSkillsAction", { count: missingRecommendedIds.length })}
              </Text>
            </Pressable>
          ) : null}
        </View>
        {sortedHostSkills.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("bots.hostSkillsNone")}
          </Text>
        ) : (
          <View style={styles.list}>
            {sortedHostSkills.map((sk) => {
              const isRec = recommendedSkillIds.has(sk.id);
              return (
                <View
                  key={sk.id}
                  style={[
                    styles.docRow,
                    {
                      borderColor: sk.enabled ? theme.colors.accent : theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    },
                  ]}
                >
                  <View style={styles.flexCol}>
                    <View style={styles.chipRow}>
                      <Text
                        style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
                      >
                        {sk.name} ({sk.id})
                      </Text>
                      {isRec ? (
                        <Text
                          style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}
                        >
                          {t("bots.recommendedBadge")}
                        </Text>
                      ) : null}
                    </View>
                    {sk.description ? (
                      <Text
                        numberOfLines={2}
                        style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                      >
                        {sk.description}
                      </Text>
                    ) : null}
                  </View>
                  <Switch
                    testID={`bot-host-skill-switch-${sk.id}`}
                    value={sk.enabled}
                    disabled={!canEdit || busy}
                    onValueChange={() => void handleToggleHostSkill(sk.id)}
                    accessibilityLabel={`${sk.name} (${sk.id})`}
                    trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                  />
                </View>
              );
            })}
          </View>
        )}

        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          {t("bots.privateSkillsTitle")}
        </Text>
        {privateSkills.length > 0 ? (
          <View style={styles.list}>
            {privateSkills.map((sk) => {
              const isExpanded = expandedSkillId === sk.id;
              const refs = isExpanded ? loadedBundleRefs : (sk.referenceFiles ?? []);
              const scripts = isExpanded ? loadedBundleScripts : (sk.scriptFiles ?? []);
              return (
                <View
                  key={sk.id}
                  style={[
                    styles.card,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={styles.flexCol}>
                      <View style={styles.chipRow}>
                        <Text
                          style={{
                            color: theme.colors.foreground,
                            fontSize: 12,
                            fontWeight: "600",
                          }}
                        >
                          {sk.name} ({sk.id})
                        </Text>
                        {sk.alwaysLoad ? (
                          <Text
                            style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}
                          >
                            {t("bots.skillAlwaysLoadBadge")}
                          </Text>
                        ) : null}
                      </View>
                      {sk.description ? (
                        <Text
                          numberOfLines={2}
                          style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                        >
                          {sk.description}
                        </Text>
                      ) : null}
                      {sk.whenToUse ? (
                        <Text
                          numberOfLines={1}
                          style={{ color: theme.colors.accent, fontSize: 11 }}
                        >
                          {t("bots.skillWhenToUse", { when: sk.whenToUse })}
                        </Text>
                      ) : null}
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                        {t("bots.skillRefsTitle", { count: refs.length })} ·{" "}
                        {t("bots.skillScriptsReadOnlyTitle", { count: scripts.length })}
                      </Text>
                    </View>
                    <View style={styles.rowActions}>
                      {hostEntry.readBotSkillFile || hostEntry.saveBotSkillFile ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => void handleOpenSkillFiles(sk)}
                          style={[
                            styles.chipBtn,
                            {
                              backgroundColor: isExpanded
                                ? theme.colors.surface2
                                : theme.colors.surface0,
                              borderColor: isExpanded ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                            {t("bots.skillManageFilesAction")}
                          </Text>
                        </Pressable>
                      ) : null}
                      {canEdit ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => void handleDeletePrivateSkill(sk.id)}
                          style={[
                            styles.smallDangerBtn,
                            { borderColor: theme.colors.statusDanger },
                          ]}
                        >
                          <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                            {t("bots.deleteAction")}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>

                  {isExpanded ? (
                    <View style={{ gap: 6, paddingTop: 4 }}>
                      {refs.map((refRel) => (
                        <View
                          key={refRel}
                          style={[
                            styles.docRow,
                            {
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface0,
                            },
                          ]}
                        >
                          <Pressable
                            accessibilityRole="button"
                            onPress={() => void handleLoadSkillReference(sk.id, refRel)}
                            style={{ flex: 1 }}
                          >
                            <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                              {refRel}
                            </Text>
                          </Pressable>
                          {canEdit && hostEntry.deleteBotSkillFile ? (
                            <Pressable
                              accessibilityRole="button"
                              disabled={busy}
                              onPress={() => void handleDeleteSkillReference(sk.id, refRel)}
                              style={styles.iconBtn}
                            >
                              <Icon name="Trash2" size={12} color={theme.colors.statusDanger} />
                            </Pressable>
                          ) : null}
                        </View>
                      ))}

                      {scripts.length > 0 ? (
                        <View style={{ gap: 2 }}>
                          <Text
                            style={{
                              color: theme.colors.foregroundMuted,
                              fontSize: 10,
                              fontWeight: "600",
                            }}
                          >
                            {t("bots.skillScriptsReadOnlyTitle", { count: scripts.length })}
                          </Text>
                          {scripts.map((sc) => (
                            <Text
                              key={sc}
                              style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                            >
                              {sc}
                            </Text>
                          ))}
                        </View>
                      ) : null}

                      {canEdit && hostEntry.saveBotSkillFile ? (
                        <View style={{ gap: 6 }}>
                          <TextInput
                            value={refPathDraft}
                            onChangeText={setRefPathDraft}
                            placeholder={t("bots.skillRefPathPlaceholder")}
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={[
                              styles.input,
                              {
                                color: theme.colors.foreground,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                              },
                            ]}
                          />
                          <TextInput
                            value={refContentDraft}
                            onChangeText={setRefContentDraft}
                            multiline
                            placeholder={t("bots.skillRefContentPlaceholder")}
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={[
                              styles.codeAreaSmall,
                              {
                                color: theme.colors.foreground,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                              },
                            ]}
                          />
                          <Pressable
                            accessibilityRole="button"
                            disabled={busy || !refPathDraft.trim() || !refContentDraft.trim()}
                            onPress={() => void handleSaveSkillReference(sk.id)}
                            style={[
                              styles.primaryBtn,
                              {
                                backgroundColor: theme.colors.accent,
                                opacity:
                                  busy || !refPathDraft.trim() || !refContentDraft.trim() ? 0.5 : 1,
                              },
                            ]}
                          >
                            <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                              {t("bots.skillRefSaveAction")}
                            </Text>
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

        {canEdit ? (
          <View
            style={[
              styles.card,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
              {t("bots.addPrivateSkillTitle")}
            </Text>
            <TextInput
              value={newSkillId}
              onChangeText={setNewSkillId}
              placeholder={t("bots.skillIdPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            <AgentTextAssist
              theme={theme}
              fieldKind="bot_skill"
              value={newSkillMarkdown}
              onApply={setNewSkillMarkdown}
              onOptimize={hostEntry.optimizeText}
              botId={bot.id}
              actorMemberId={actorMemberId}
              resetKey={skillResetNonce}
              contextHints={newSkillId.trim() ? { skillId: newSkillId.trim() } : undefined}
              disabled={!canEdit}
            />
            <TextInput
              value={newSkillMarkdown}
              onChangeText={setNewSkillMarkdown}
              multiline
              placeholder={t("bots.skillMarkdownPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.codeAreaSmall,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            <Pressable
              accessibilityRole="button"
              disabled={busy || !newSkillId.trim() || !newSkillMarkdown.trim()}
              onPress={() => void handleSavePrivateSkill()}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: busy || !newSkillId.trim() || !newSkillMarkdown.trim() ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                {t("bots.saveSkillAction")}
              </Text>
            </Pressable>
          </View>
        ) : null}

        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          {t("bots.webhooksTitle")}
        </Text>
        {bot.webhooks.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("bots.webhooksNone")}
          </Text>
        ) : (
          <View style={styles.list}>
            {bot.webhooks.map((ch) => {
              const hasSecret = configuredSecretKeys.includes(ch.urlSecretKey);
              return (
                <View
                  key={ch.id}
                  style={[
                    styles.docRow,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <View style={styles.flexCol}>
                    <Text
                      style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}
                    >
                      {ch.name} ({ch.id})
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                      {t(getWebhookProviderLabelKey(ch.provider))}
                      {hasSecret ? ` · ${t("bots.mcpSecretConfigured")}` : ""}
                    </Text>
                  </View>
                  {canEdit ? (
                    <View style={styles.rowActions}>
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => void handleTestWebhook(ch.id)}
                        style={[
                          styles.chipBtn,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                          {t("bots.testWebhookAction")}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => void handleRemoveWebhook(ch.id)}
                        style={styles.iconBtn}
                      >
                        <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                      </Pressable>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        )}

        {canEdit ? (
          <View
            style={[
              styles.card,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
              {t("bots.addWebhookTitle")}
            </Text>
            <View style={styles.chipRow}>
              {WEBHOOK_PROVIDERS.map((prov) => {
                const active = newWhProvider === prov;
                return (
                  <Pressable
                    key={prov}
                    accessibilityRole="button"
                    onPress={() => setNewWhProvider(prov)}
                    style={[
                      styles.chipBtn,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                      {t(getWebhookProviderLabelKey(prov))}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <TextInput
              value={newWhId}
              onChangeText={setNewWhId}
              placeholder={t("bots.webhookIdPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            <TextInput
              value={newWhName}
              onChangeText={setNewWhName}
              placeholder={t("bots.webhookNamePlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            <TextInput
              value={newWhUrl}
              onChangeText={setNewWhUrl}
              secureTextEntry
              placeholder={t("bots.webhookUrlPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            <TextInput
              value={newWhSigningSecret}
              onChangeText={setNewWhSigningSecret}
              secureTextEntry
              placeholder={t("bots.webhookSignPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            <Pressable
              accessibilityRole="button"
              disabled={busy || !newWhId.trim() || !newWhName.trim() || !newWhUrl.trim()}
              onPress={() => void handleAddWebhook()}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity:
                    busy || !newWhId.trim() || !newWhName.trim() || !newWhUrl.trim() ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                {t("bots.addWebhookAction")}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  }

  // Triggers & Guardrails tab
  const dailySpent = guardrailStatus?.dailySpentUsd ?? 0;
  const hourlyRuns = guardrailStatus?.autoRunsLastHour ?? 0;

  return (
    <View style={styles.section}>
      <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
        {t("bots.guardrailsTitle")}
      </Text>
      <View
        style={[
          styles.card,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
          {t("bots.guardrailMetrics", {
            spent: dailySpent.toFixed(2),
            budget: bot.guardrails.dailyBudgetUsd.toFixed(2),
            runs: String(hourlyRuns),
            cap: String(bot.guardrails.maxAutoRunsPerHour),
          })}
        </Text>
        {guardrailStatus?.pausedByGuardrail ? (
          <View
            style={[
              styles.pausedBanner,
              {
                borderColor: theme.colors.statusDanger,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12, flex: 1 }}>
              {guardrailStatus.pauseReason ?? t("bots.statusPaused")}
            </Text>
            {canEdit ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={() => void handleResetGuardrail()}
                style={[
                  styles.chipBtn,
                  { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                ]}
              >
                <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                  {t("bots.guardrailResumeAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <Text
          testID="bot-guardrails-write-policy-heading"
          style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}
        >
          {t("bots.writePolicyHeading")}
        </Text>
        <View style={styles.chipRow}>
          {(["confirm", "safe-auto", "auto"] as const).map((pol) => {
            const active = writePolicy === pol;
            return (
              <Pressable
                key={pol}
                accessibilityRole="button"
                disabled={!canEdit}
                onPress={() => setWritePolicy(pol)}
                style={[
                  styles.chipBtn,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                  {t(getWritePolicyLabelKey(pol))}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
          {t("bots.writePolicySyncHint")}
        </Text>

        <View style={styles.inlineInputsRow}>
          <View style={styles.flexCol}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("bots.guardrailBudgetLabel")}
            </Text>
            <TextInput
              editable={canEdit}
              value={dailyBudgetInput}
              onChangeText={setDailyBudgetInput}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
          </View>
          <View style={styles.flexCol}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("bots.guardrailHourlyLabel")}
            </Text>
            <TextInput
              editable={canEdit}
              value={hourlyCapInput}
              onChangeText={setHourlyCapInput}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
          </View>
          <View style={styles.flexCol}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("bots.guardrailCooldownLabel")}
            </Text>
            <TextInput
              editable={canEdit}
              value={cooldownInput}
              onChangeText={setCooldownInput}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
          </View>
        </View>

        <TextInput
          editable={canEdit}
          value={allowedProjectsInput}
          onChangeText={setAllowedProjectsInput}
          placeholder={t("bots.allowedProjectsPlaceholder")}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            styles.input,
            {
              color: theme.colors.foreground,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            },
          ]}
        />

        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.planGateLabel")}
        </Text>
        <View style={styles.chipRow}>
          {([true, false] as const).map((nextGate) => {
            const active = planGateEnabled === nextGate;
            const gateLabel = nextGate ? t("bots.planGateEnabled") : t("bots.planGateDisabled");
            return (
              <Pressable
                key={nextGate ? "panel-plan-gate-on" : "panel-plan-gate-off"}
                accessibilityRole="button"
                disabled={!canEdit}
                onPress={() => setPlanGateEnabled(nextGate)}
                style={[
                  styles.chipBtn,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>{gateLabel}</Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
          {t("bots.planGateHint")}
        </Text>

        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {t("bots.guardrailTaskAutoArchiveLabel")}
        </Text>
        <View style={styles.chipRow}>
          {(() => {
            const hostDefault =
              hostEntry.latestSnapshot?.policies?.botThreadTaskAutoArchiveHours ??
              DEFAULT_BOT_THREAD_TASK_AUTO_ARCHIVE_HOURS;
            const choices: Array<number | null> = [null, 0, 6, 24, 72, 168];
            if (taskAutoArchiveHours !== null && !choices.includes(taskAutoArchiveHours)) {
              choices.push(taskAutoArchiveHours);
            }
            return choices.map((opt) => {
              const active = taskAutoArchiveHours === opt;
              let label: string;
              if (opt === null) {
                label =
                  hostDefault > 0
                    ? t("bots.guardrailTaskAutoArchiveInherit", { hours: hostDefault })
                    : t("bots.guardrailTaskAutoArchiveInheritOff");
              } else if (opt === 0) {
                label = t("bots.guardrailTaskAutoArchiveOff");
              } else if (opt % 24 === 0 && opt >= 168) {
                label = t("bots.guardrailTaskAutoArchiveDays", { days: opt / 24 });
              } else {
                label = t("bots.guardrailTaskAutoArchiveHours", { hours: opt });
              }
              return (
                <Pressable
                  key={opt === null ? "auto-arch-inherit" : `auto-arch-${opt}`}
                  testID={`bot-guardrail-auto-archive-${opt === null ? "inherit" : String(opt)}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  disabled={!canEdit}
                  onPress={() => setTaskAutoArchiveHours(opt)}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            });
          })()}
        </View>

        {canEdit ? (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void handleSaveGuardrails()}
            style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
          >
            <Text style={[styles.primaryBtnText, { color: accentFg }]}>
              {t("bots.saveGuardrailsAction")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
        {t("bots.schedulesTitle")}
      </Text>
      {canEdit &&
      !bot.schedules.some((s) => s.id === BOT_PERIODIC_LEARNING_SCHEDULE_ID && s.enabled) ? (
        <View style={styles.chipRow}>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void handleEnablePeriodicLearning()}
            style={[
              styles.chipBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.accent },
            ]}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}>
              {t("bots.learningEnableAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {bot.schedules.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("bots.schedulesNone")}
        </Text>
      ) : (
        <View style={styles.list}>
          {bot.schedules.map((sched) => {
            const schedThreadMode: BotScheduleThreadMode = sched.threadMode ?? "dedicated";
            const schedThreadRotation: BotScheduleThreadRotation = sched.threadRotation ?? "none";
            return (
              <View
                key={sched.id}
                style={[
                  styles.docRow,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <View style={styles.flexCol}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {sched.name} ({sched.id})
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {sched.kind === "cron"
                      ? `cron: ${sched.cronExpr ?? "* * * * *"}`
                      : `interval: ${sched.intervalMinutes}m`}
                    {sched.quietHoursStart && sched.quietHoursEnd
                      ? ` · quiet ${sched.quietHoursStart}-${sched.quietHoursEnd}`
                      : ""}
                    {` · ${schedThreadMode === "dedicated" ? t("bots.scheduleThreadDedicated") : t("bots.scheduleThreadPrimary")}`}
                    {schedThreadMode === "dedicated"
                      ? ` · ${t(getScheduleThreadRotationLabelKey(schedThreadRotation))}`
                      : ""}
                  </Text>
                  {(sched.notifyMemberIds?.length ?? 0) > 0 ? (
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                    >
                      {t("bots.scheduleNotifySummary", {
                        targets: sched
                          .notifyMemberIds!.map((id) => memberNameById.get(id) ?? id)
                          .join(", "),
                        severity: t(
                          getScheduleNotifySeverityLabelKey(sched.notifySeverity ?? "info"),
                        ),
                      })}
                    </Text>
                  ) : null}
                  {canEdit && schedThreadMode === "dedicated" ? (
                    <View style={styles.chipRow}>
                      {SCHEDULE_THREAD_ROTATIONS.map((rot) => {
                        const active = schedThreadRotation === rot;
                        return (
                          <Pressable
                            key={rot}
                            testID={`bot-schedule-thread-rotation-${sched.id}-${rot}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            disabled={busy}
                            onPress={() => void handleUpdateScheduleThreadRotation(sched.id, rot)}
                            style={[
                              styles.chipBtn,
                              {
                                backgroundColor: active
                                  ? theme.colors.surface2
                                  : theme.colors.surface0,
                                borderColor: active ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            <Text style={{ color: theme.colors.foreground, fontSize: 10 }}>
                              {t(getScheduleThreadRotationLabelKey(rot))}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
                {canEdit ? (
                  <View style={styles.rowActions}>
                    <Pressable
                      testID={`bot-schedule-edit-${sched.id}`}
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => handleLoadScheduleForEdit(sched)}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {t("settings.editAction")}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleRunScheduleNow(sched.id)}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {t("bots.runNowAction")}
                      </Text>
                    </Pressable>
                    <Switch
                      value={sched.enabled}
                      onValueChange={(val) => void handleToggleSchedule(sched.id, val)}
                    />
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleDeleteSchedule(sched.id)}
                      style={styles.iconBtn}
                    >
                      <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                    </Pressable>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {canEdit ? (
        <View
          style={[
            styles.card,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
            {t("bots.addScheduleTitle")}
          </Text>
          <View style={styles.chipRow}>
            {(["interval", "cron"] as const).map((kind) => {
              const active = newSchedKind === kind;
              return (
                <Pressable
                  key={kind}
                  accessibilityRole="button"
                  onPress={() => setNewSchedKind(kind)}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    {kind === "interval"
                      ? t("bots.scheduleKindInterval")
                      : t("bots.scheduleKindCron")}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <View style={styles.chipRow}>
            {(["dedicated", "primary"] as const).map((tm) => {
              const active = newSchedThreadMode === tm;
              return (
                <Pressable
                  key={tm}
                  accessibilityRole="button"
                  onPress={() => setNewSchedThreadMode(tm)}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    {tm === "dedicated"
                      ? t("bots.scheduleThreadDedicated")
                      : t("bots.scheduleThreadPrimary")}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {newSchedThreadMode === "dedicated" ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.scheduleThreadRotationLabel")}
              </Text>
              <View style={styles.chipRow}>
                {SCHEDULE_THREAD_ROTATIONS.map((rot) => {
                  const active = newSchedThreadRotation === rot;
                  return (
                    <Pressable
                      key={rot}
                      testID={`bot-new-schedule-thread-rotation-${rot}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => setNewSchedThreadRotation(rot)}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {t(getScheduleThreadRotationLabelKey(rot))}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}
          <TextInput
            value={newSchedId}
            onChangeText={setNewSchedId}
            placeholder={t("bots.scheduleIdPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <TextInput
            value={newSchedName}
            onChangeText={setNewSchedName}
            placeholder={t("bots.scheduleNamePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          {newSchedKind === "interval" ? (
            <TextInput
              value={newSchedInterval}
              onChangeText={setNewSchedInterval}
              placeholder={t("bots.scheduleIntervalPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
          ) : (
            <TextInput
              value={newSchedCron}
              onChangeText={setNewSchedCron}
              placeholder="0 9 * * 1-5"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
          )}
          <View style={styles.inlineInputsRow}>
            <TextInput
              value={newSchedQuietStart}
              onChangeText={setNewSchedQuietStart}
              placeholder={t("bots.quietStartPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                styles.flexCol,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            <TextInput
              value={newSchedQuietEnd}
              onChangeText={setNewSchedQuietEnd}
              placeholder={t("bots.quietEndPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                styles.flexCol,
                {
                  color: theme.colors.foreground,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
          </View>
          <View style={styles.notifySection}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("bots.scheduleNotifyMembersLabel")}
            </Text>
            {scheduleNotifyMemberChoices.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.scheduleNotifyMembersEmpty")}
              </Text>
            ) : (
              <View style={styles.chipRow}>
                {scheduleNotifyMemberChoices.map((choice) => {
                  const selected = newSchedNotifyMemberIds.includes(choice.id);
                  return (
                    <Pressable
                      key={choice.id}
                      accessibilityRole="button"
                      accessibilityLabel={choice.label}
                      accessibilityState={{ selected }}
                      onPress={() => handleToggleScheduleNotifyMember(choice.id)}
                      style={[
                        styles.memberChipBtn,
                        {
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={selected ? "Check" : "UserCheck"}
                        size={12}
                        color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: 11,
                          fontWeight: selected ? "600" : "400",
                        }}
                      >
                        {choice.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
              {t("bots.scheduleNotifySeverityLabel")}
            </Text>
            <View style={styles.chipRow}>
              {SCHEDULE_NOTIFY_SEVERITIES.map((sev) => {
                const active = newSchedNotifySeverity === sev;
                const sevColor = getScheduleNotifySeverityColor(sev, theme);
                let textColor = theme.colors.foregroundMuted;
                if (active) {
                  textColor = sev === "info" ? theme.colors.foreground : sevColor;
                }
                return (
                  <Pressable
                    key={sev}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setNewSchedNotifySeverity(sev)}
                    style={[
                      styles.chipBtn,
                      {
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor: active ? sevColor : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: textColor,
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                      }}
                    >
                      {t(getScheduleNotifySeverityLabelKey(sev))}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          <AgentTextAssist
            theme={theme}
            fieldKind="bot_schedule_prompt"
            value={newSchedPrompt}
            onApply={setNewSchedPrompt}
            onOptimize={hostEntry.optimizeText}
            botId={bot.id}
            actorMemberId={actorMemberId}
            resetKey={schedResetNonce}
            contextHints={{
              scheduleKind: newSchedKind,
              ...(newSchedName.trim() ? { scheduleName: newSchedName.trim() } : {}),
            }}
            disabled={!canEdit}
          />
          <TextInput
            value={newSchedPrompt}
            onChangeText={setNewSchedPrompt}
            multiline
            placeholder={t("bots.schedulePromptPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.codeAreaSmall,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            disabled={busy || !newSchedId.trim() || !newSchedName.trim() || !newSchedPrompt.trim()}
            onPress={() => void handleAddSchedule()}
            style={[
              styles.primaryBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity:
                  busy || !newSchedId.trim() || !newSchedName.trim() || !newSchedPrompt.trim()
                    ? 0.5
                    : 1,
              },
            ]}
          >
            <Text style={[styles.primaryBtnText, { color: accentFg }]}>
              {t("bots.addScheduleAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
        {t("bots.eventsTitle")}
      </Text>
      {bot.eventSubscriptions.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("bots.eventsNone")}
        </Text>
      ) : (
        <View style={styles.list}>
          {bot.eventSubscriptions.map((sub) => {
            const subThreadMode: BotScheduleThreadMode = sub.threadMode ?? "dedicated";
            const subThreadRotation: BotScheduleThreadRotation = sub.threadRotation ?? "none";
            const nextThreadMode: BotScheduleThreadMode =
              subThreadMode === "dedicated" ? "primary" : "dedicated";
            return (
              <View
                key={sub.id}
                style={[
                  styles.docRow,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <View style={styles.flexCol}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                    {sub.eventKind} ({sub.id})
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {sub.projectFilter ? `${sub.projectFilter} · ` : ""}
                    {subThreadMode === "dedicated"
                      ? t("bots.eventThreadDedicated")
                      : t("bots.eventThreadPrimary")}
                    {subThreadMode === "dedicated"
                      ? ` · ${t(getScheduleThreadRotationLabelKey(subThreadRotation))}`
                      : ""}
                  </Text>
                  <Text
                    numberOfLines={2}
                    style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                  >
                    {sub.promptTemplate}
                  </Text>
                  {canEdit && subThreadMode === "dedicated" ? (
                    <View style={styles.chipRow}>
                      {SCHEDULE_THREAD_ROTATIONS.map((rot) => {
                        const active = subThreadRotation === rot;
                        return (
                          <Pressable
                            key={rot}
                            testID={`bot-event-thread-rotation-${sub.id}-${rot}`}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active }}
                            disabled={busy}
                            onPress={() => void handleUpdateEventSubThreadRotation(sub.id, rot)}
                            style={[
                              styles.chipBtn,
                              {
                                backgroundColor: active
                                  ? theme.colors.surface2
                                  : theme.colors.surface0,
                                borderColor: active ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            <Text style={{ color: theme.colors.foreground, fontSize: 10 }}>
                              {t(getScheduleThreadRotationLabelKey(rot))}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
                {canEdit ? (
                  <View style={styles.rowActions}>
                    <Pressable
                      testID={`bot-event-edit-${sub.id}`}
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => handleLoadEventSubForEdit(sub)}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {t("settings.editAction")}
                      </Text>
                    </Pressable>
                    <Pressable
                      testID={`bot-event-thread-mode-${sub.id}`}
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleToggleEventSubThreadMode(sub.id, nextThreadMode)}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {nextThreadMode === "dedicated"
                          ? t("bots.eventThreadDedicated")
                          : t("bots.eventThreadPrimary")}
                      </Text>
                    </Pressable>
                    <Switch
                      value={sub.enabled}
                      onValueChange={(val) => void handleToggleEventSub(sub.id, val)}
                    />
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void handleDeleteEventSub(sub.id)}
                      style={styles.iconBtn}
                    >
                      <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
                    </Pressable>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {canEdit ? (
        <View
          style={[
            styles.card,
            { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Text style={[styles.sectionSubTitle, { color: theme.colors.foreground }]}>
            {t("bots.addEventTitle")}
          </Text>
          <View style={styles.chipRow}>
            {EVENT_KINDS.map((kind) => {
              const active = newEvtKind === kind;
              return (
                <Pressable
                  key={kind}
                  accessibilityRole="button"
                  onPress={() => setNewEvtKind(kind)}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 10 }}>{kind}</Text>
                </Pressable>
              );
            })}
          </View>
          <View style={styles.chipRow}>
            {(["dedicated", "primary"] as const).map((tm) => {
              const active = newEvtThreadMode === tm;
              return (
                <Pressable
                  key={tm}
                  testID={`bot-new-event-thread-mode-${tm}`}
                  accessibilityRole="button"
                  onPress={() => setNewEvtThreadMode(tm)}
                  style={[
                    styles.chipBtn,
                    {
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                    {tm === "dedicated"
                      ? t("bots.eventThreadDedicated")
                      : t("bots.eventThreadPrimary")}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {newEvtThreadMode === "dedicated" ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {t("bots.scheduleThreadRotationLabel")}
              </Text>
              <View style={styles.chipRow}>
                {SCHEDULE_THREAD_ROTATIONS.map((rot) => {
                  const active = newEvtThreadRotation === rot;
                  return (
                    <Pressable
                      key={rot}
                      testID={`bot-new-event-thread-rotation-${rot}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => setNewEvtThreadRotation(rot)}
                      style={[
                        styles.chipBtn,
                        {
                          backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                        {t(getScheduleThreadRotationLabelKey(rot))}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}
          <TextInput
            value={newEvtId}
            onChangeText={setNewEvtId}
            placeholder={t("bots.eventIdPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <TextInput
            value={newEvtFilter}
            onChangeText={setNewEvtFilter}
            placeholder={t("bots.eventFilterPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <AgentTextAssist
            theme={theme}
            fieldKind="bot_event_prompt"
            value={newEvtTemplate}
            onApply={setNewEvtTemplate}
            onOptimize={hostEntry.optimizeText}
            botId={bot.id}
            actorMemberId={actorMemberId}
            resetKey={evtResetNonce}
            contextHints={{ eventKind: newEvtKind }}
            disabled={!canEdit}
          />
          <TextInput
            value={newEvtTemplate}
            onChangeText={setNewEvtTemplate}
            multiline
            placeholder={t("bots.eventPromptPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.codeAreaSmall,
              {
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              },
            ]}
          />
          <Pressable
            accessibilityRole="button"
            disabled={busy || !newEvtId.trim() || !newEvtTemplate.trim()}
            onPress={() => void handleAddEventSub()}
            style={[
              styles.primaryBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: busy || !newEvtId.trim() || !newEvtTemplate.trim() ? 0.5 : 1,
              },
            ]}
          >
            <Text style={[styles.primaryBtnText, { color: accentFg }]}>
              {t("bots.addEventAction")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
        {t("bots.recentRunsTitle")}
      </Text>
      {recentRuns.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {t("bots.recentRunsNone")}
        </Text>
      ) : (
        <View style={styles.list}>
          {recentRuns.map((run) => (
            <View
              key={run.runId}
              style={[
                styles.card,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <View style={[styles.rowBetween, styles.runHeaderRow]}>
                <View style={styles.runStatusRow}>
                  <Text
                    style={{
                      color: getRunStatusColor(run.status, theme),
                      fontSize: 11,
                      fontWeight: "600",
                    }}
                  >
                    {run.source} · {run.status}
                  </Text>
                  {run.delivery === "primary_fallback" ? (
                    <View
                      ref={
                        Platform.OS === "web"
                          ? (node) => setWebElementTitle(node, run.fallbackReason)
                          : undefined
                      }
                      testID={`bot-run-fallback-badge-${run.runId}`}
                      accessibilityLabel={t("bots.deliveryPrimaryFallback")}
                      {...(run.fallbackReason ? { accessibilityHint: run.fallbackReason } : {})}
                      style={[styles.fallbackBadge, { borderColor: theme.colors.statusWarning }]}
                    >
                      <Text
                        style={[styles.fallbackBadgeText, { color: theme.colors.statusWarning }]}
                      >
                        {t("bots.deliveryPrimaryFallback")}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                  {run.createdAt.slice(0, 19).replace("T", " ")}
                </Text>
              </View>
              <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>{run.summary}</Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    gap: 10,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  sectionSubTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipBtn: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  memberChipBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  notifySection: {
    gap: 6,
  },
  list: {
    gap: 8,
  },
  card: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  docRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  flexCol: {
    flex: 1,
    gap: 2,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  runHeaderRow: {
    flexWrap: "wrap",
    rowGap: 4,
  },
  runStatusRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  fallbackBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    borderWidth: 1,
  },
  fallbackBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  inlineInputsRow: {
    flexDirection: "row",
    gap: 6,
  },
  input: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
  },
  codeAreaSmall: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    minHeight: 84,
    fontSize: 12,
    textAlignVertical: "top",
  },
  primaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    alignItems: "center",
  },
  primaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  smallDangerBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  iconBtn: {
    padding: 4,
  },
  pausedBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 7,
    padding: 8,
  },
});
