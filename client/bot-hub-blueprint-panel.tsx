import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Loading, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type {
  BotDefinition,
  HubBlueprintMergeStrategyContract,
  TeamCollabBotsHubBlueprintApplyOutput,
  TeamCollabBotsHubBlueprintPreviewOutput,
} from "../shared/contracts.js";
import { hasUnresolvedConflictMarkers } from "../shared/hub-three-way-merge.js";
import { pickReadableForeground } from "./appearance.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation, type TeamCollabTranslateFn } from "./messages.js";

type BlueprintPreviewOk = Extract<TeamCollabBotsHubBlueprintPreviewOutput, { status: "ok" }>;
type BlueprintMergeFile = BlueprintPreviewOk["soul"];
type BlueprintErrorBranch = Exclude<TeamCollabBotsHubBlueprintPreviewOutput, { status: "ok" }>;
type BlueprintFileKey = "soul" | "agents";
type UiMergeStrategy = HubBlueprintMergeStrategyContract | "resolved";

const UI_STRATEGIES: readonly UiMergeStrategy[] = ["merge", "keep_local", "use_remote", "resolved"];

function shortDigest(value: string | null | undefined): string {
  if (!value) return "";
  return value.slice(0, 8);
}

export function formatRelativeSyncTime(
  iso: string,
  t: TeamCollabTranslateFn,
  nowMs: number = Date.now(),
): string {
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) {
    return iso;
  }
  const deltaMs = nowMs - parsedMs;
  if (deltaMs < -60_000) {
    return iso;
  }
  const diffMs = Math.max(0, deltaMs);
  if (diffMs < 60_000) {
    return t("bots.relativeTimeJustNow");
  }
  if (diffMs < 3_600_000) {
    return t("bots.relativeTimeMinutesAgo", { count: Math.floor(diffMs / 60_000) });
  }
  if (diffMs < 86_400_000) {
    return t("bots.relativeTimeHoursAgo", { count: Math.floor(diffMs / 3_600_000) });
  }
  return t("bots.relativeTimeDaysAgo", { count: Math.floor(diffMs / 86_400_000) });
}

function getStrategyLabelKey(strategy: UiMergeStrategy) {
  switch (strategy) {
    case "merge":
      return "bots.hubStrategyMerge" as const;
    case "keep_local":
      return "bots.hubStrategyKeepLocal" as const;
    case "use_remote":
      return "bots.hubStrategyUseRemote" as const;
    case "resolved":
      return "bots.hubStrategyResolved" as const;
  }
}

function getMergeStatusColor(status: BlueprintMergeFile["status"], theme: PluginTheme): string {
  if (status === "conflict") return theme.colors.statusDanger;
  if (status === "clean") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function getMergeStatusLabelKey(status: BlueprintMergeFile["status"]) {
  if (status === "conflict") return "bots.hubMergeStatusConflict" as const;
  if (status === "clean") return "bots.hubMergeStatusClean" as const;
  return "bots.hubMergeStatusUnchanged" as const;
}

function describeHubBlueprintError(err: BlueprintErrorBranch, t: TeamCollabTranslateFn): string {
  switch (err.status) {
    case "standalone":
      switch (err.reason) {
        case "no_credentials":
          return t("bots.hubErrStandaloneNoCredentials");
        case "invalid_credentials":
          return t("bots.hubErrStandaloneInvalidCredentials");
        case "no_binding":
          return t("bots.hubErrStandaloneNoBinding");
        case "detached":
          return t("bots.hubErrStandaloneDetached");
        case "binding_mismatch":
          return t("bots.hubErrStandaloneBindingMismatch");
      }
      break;
    case "hub_unreachable":
      return err.reason === "timeout"
        ? t("bots.hubErrUnreachableTimeout")
        : t("bots.hubErrUnreachableNetwork");
    case "unauthorized":
      return t("bots.hubErrUnauthorized");
    case "env_owner_required":
      return t("bots.hubErrEnvOwnerRequired");
    case "forbidden":
      return err.code
        ? t("bots.hubErrForbiddenCode", { code: err.code })
        : t("bots.hubErrForbidden");
    case "blueprint_not_found":
      return t("bots.hubErrBlueprintNotFound");
    case "hub_not_deployed":
      return t("bots.hubErrNotDeployed");
    case "invalid_response":
      return t("bots.hubErrInvalidResponse");
    case "http_error":
      return err.code
        ? t("bots.hubErrHttpStatusCode", { status: err.httpStatus, code: err.code })
        : t("bots.hubErrHttpStatus", { status: err.httpStatus });
    case "error":
      switch (err.reason) {
        case "bot_not_found":
          return t("bots.hubErrBotNotFound");
        case "member_id_required":
          return t("bots.hubErrMemberIdRequired");
        case "invalid_blueprint_id":
          return t("bots.hubErrInvalidBlueprintId");
        case "expected_detail_digest_required":
          return t("bots.hubErrDigestRequired");
        case "binding_changed":
          return t("bots.hubErrBindingChanged");
      }
      break;
  }
  return t("bots.hubErrInvalidResponse");
}

function isBlueprintApplyErrorBranch(
  res: TeamCollabBotsHubBlueprintApplyOutput,
): res is BlueprintErrorBranch {
  return res.status !== "ok" && res.status !== "stale_preview" && res.status !== "conflict";
}

export interface BotHubBlueprintPanelProps {
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  canEdit: boolean;
  onRefreshBrain(): Promise<void>;
}

export function BotHubBlueprintPanel({
  theme,
  hostEntry,
  bot,
  actorMemberId,
  canEdit,
  onRefreshBrain,
}: BotHubBlueprintPanelProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const dangerFg = pickReadableForeground(theme.colors.statusDanger);
  const toast = useToast();

  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [detachModalOpen, setDetachModalOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewData, setPreviewData] = useState<BlueprintPreviewOk | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [detaching, setDetaching] = useState(false);
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);
  const [staleNotice, setStaleNotice] = useState<{ expected: string; actual: string } | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [soulChoice, setSoulChoice] = useState<UiMergeStrategy>("merge");
  const [agentsChoice, setAgentsChoice] = useState<UiMergeStrategy>("merge");
  const [resolvedSoulDraft, setResolvedSoulDraft] = useState("");
  const [resolvedAgentsDraft, setResolvedAgentsDraft] = useState("");

  const mountedRef = useRef(true);
  const previewSeqRef = useRef(0);
  const applySeqRef = useRef(0);
  const detachSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewSeqRef.current += 1;
      applySeqRef.current += 1;
      detachSeqRef.current += 1;
    };
  }, []);

  const resetDiffState = () => {
    previewSeqRef.current += 1;
    applySeqRef.current += 1;
    setPreviewLoading(false);
    setApplying(false);
    setConfirmApplyOpen(false);
    setPreviewData(null);
    setPreviewError(null);
    setStaleNotice(null);
    setApplyError(null);
    setSoulChoice("merge");
    setAgentsChoice("merge");
    setResolvedSoulDraft("");
    setResolvedAgentsDraft("");
  };

  useEffect(() => {
    resetDiffState();
    detachSeqRef.current += 1;
    setDetaching(false);
    setDiffModalOpen(false);
    setDetachModalOpen(false);
  }, [bot.id]);

  const hydratePreviewDrafts = (data: BlueprintPreviewOk) => {
    setPreviewData(data);
    setSoulChoice("merge");
    setAgentsChoice("merge");
    setResolvedSoulDraft(data.soul.merged);
    setResolvedAgentsDraft(data.agents.merged);
    setConfirmApplyOpen(false);
    setStaleNotice(null);
    setApplyError(null);
  };

  const runPreview = async (forceRefresh: boolean) => {
    if (!hostEntry.previewHubBlueprint) return;
    const seq = previewSeqRef.current + 1;
    previewSeqRef.current = seq;
    setPreviewLoading(true);
    setPreviewError(null);
    setStaleNotice(null);
    setApplyError(null);
    setConfirmApplyOpen(false);
    try {
      const res = await hostEntry.previewHubBlueprint({
        botId: bot.id,
        actorMemberId: actorMemberId ?? undefined,
        ...(forceRefresh ? { forceRefresh: true } : {}),
      });
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      if (res.status === "ok") {
        hydratePreviewDrafts(res);
      } else {
        setPreviewData(null);
        setPreviewError(describeHubBlueprintError(res, t));
      }
    } catch (error) {
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setPreviewData(null);
      setPreviewError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  const handleOpenDiffModal = () => {
    setDiffModalOpen(true);
    void runPreview(false);
  };

  const handleDiffModalOpenChange = (nextOpen: boolean) => {
    setDiffModalOpen(nextOpen);
    if (!nextOpen) {
      resetDiffState();
    }
  };

  const handleConfirmDetach = async () => {
    if (!canEdit || !actorMemberId || !hostEntry.detachHubBinding || detaching) return;
    const seq = detachSeqRef.current + 1;
    detachSeqRef.current = seq;
    setDetaching(true);
    try {
      const res = await hostEntry.detachHubBinding({
        botId: bot.id,
        actorMemberId,
        confirmed: true,
      });
      if (!mountedRef.current || seq !== detachSeqRef.current) return;
      if (!res.ok) {
        toast.error(t("bots.hubDetachFailed"));
        return;
      }
      toast.show(
        res.alreadyDetached ? t("bots.hubToastAlreadyDetached") : t("bots.hubToastDetached"),
        { variant: "success" },
      );
      setDetachModalOpen(false);
      await onRefreshBrain();
    } catch (error) {
      if (!mountedRef.current || seq !== detachSeqRef.current) return;
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      if (mountedRef.current && seq === detachSeqRef.current) {
        setDetaching(false);
      }
    }
  };

  const soulHasMarkers =
    soulChoice === "resolved" && hasUnresolvedConflictMarkers(resolvedSoulDraft);
  const agentsHasMarkers =
    agentsChoice === "resolved" && hasUnresolvedConflictMarkers(resolvedAgentsDraft);
  const soulBlocksApply =
    previewData !== null &&
    ((soulChoice === "merge" && previewData.soul.hasConflicts) || soulHasMarkers);
  const agentsBlocksApply =
    previewData !== null &&
    ((agentsChoice === "merge" && previewData.agents.hasConflicts) || agentsHasMarkers);
  const canApplyNow =
    canEdit &&
    Boolean(actorMemberId) &&
    Boolean(hostEntry.applyHubBlueprint) &&
    previewData !== null &&
    !previewLoading &&
    !applying &&
    !soulBlocksApply &&
    !agentsBlocksApply;

  const handleConfirmApply = async () => {
    if (!canApplyNow || !previewData || !actorMemberId || !hostEntry.applyHubBlueprint) return;
    const seq = applySeqRef.current + 1;
    applySeqRef.current = seq;
    setApplying(true);
    setApplyError(null);
    setStaleNotice(null);
    try {
      const res = await hostEntry.applyHubBlueprint({
        botId: bot.id,
        actorMemberId,
        expectedDetailDigest: previewData.expectedDetailDigest,
        soulStrategy: soulChoice === "resolved" ? "merge" : soulChoice,
        agentsStrategy: agentsChoice === "resolved" ? "merge" : agentsChoice,
        ...(soulChoice === "resolved" ? { resolvedSoulMarkdown: resolvedSoulDraft } : {}),
        ...(agentsChoice === "resolved" ? { resolvedAgentsMarkdown: resolvedAgentsDraft } : {}),
        confirmed: true,
      });
      if (!mountedRef.current || seq !== applySeqRef.current) return;
      if (res.status === "ok") {
        toast.show(t("bots.hubToastApplied", { name: res.blueprintName }), { variant: "success" });
        setDiffModalOpen(false);
        resetDiffState();
        await onRefreshBrain();
        return;
      }
      setConfirmApplyOpen(false);
      if (res.status === "stale_preview") {
        setStaleNotice({
          expected: shortDigest(res.expectedDetailDigest),
          actual: shortDigest(res.actualDetailDigest),
        });
        return;
      }
      if (res.status === "conflict") {
        setPreviewData((prev) =>
          prev
            ? {
                ...prev,
                hasConflicts: res.soul.hasConflicts || res.agents.hasConflicts,
                soul: res.soul,
                agents: res.agents,
              }
            : prev,
        );
        setApplyError(
          res.reason === "unresolved_conflict_markers"
            ? t("bots.hubConflictMarkersWarning")
            : t("bots.hubApplyConflictNotice"),
        );
        return;
      }
      if (isBlueprintApplyErrorBranch(res)) {
        setApplyError(describeHubBlueprintError(res, t));
      }
    } catch (error) {
      if (!mountedRef.current || seq !== applySeqRef.current) return;
      setConfirmApplyOpen(false);
      setApplyError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current && seq === applySeqRef.current) {
        setApplying(false);
      }
    }
  };

  const binding = bot.hubBinding;
  const hasUpdateAvailable = Boolean(
    binding &&
    binding.state === "attached" &&
    binding.lastSeenDigest &&
    binding.lastSeenDigest !== binding.lastSyncedDigest,
  );
  const canDetach = Boolean(
    binding &&
    binding.state === "attached" &&
    canEdit &&
    actorMemberId &&
    hostEntry.detachHubBinding,
  );
  const canPreview = Boolean(
    binding && binding.state === "attached" && hostEntry.previewHubBlueprint,
  );

  let statusPill = (
    <View
      testID="hub-binding-pill-standalone"
      style={[
        styles.pill,
        { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
      ]}
    >
      <Text style={[styles.pillText, { color: theme.colors.foregroundMuted }]}>
        {t("bots.hubStatusStandalone")}
      </Text>
    </View>
  );
  if (binding?.state === "detached") {
    statusPill = (
      <View
        testID="hub-binding-pill-detached"
        style={[
          styles.pill,
          { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface0 },
        ]}
      >
        <Text style={[styles.pillText, { color: theme.colors.statusWarning }]}>
          {t("bots.hubStatusDetached")}
        </Text>
      </View>
    );
  } else if (binding?.state === "attached") {
    statusPill = (
      <View
        testID="hub-binding-pill-attached"
        style={[
          styles.pill,
          { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
        ]}
      >
        <Text style={[styles.pillText, { color: theme.colors.accent }]}>
          {t("bots.hubStatusAttached")}
        </Text>
      </View>
    );
  }

  const renderMergeFileSection = (
    fileKey: BlueprintFileKey,
    label: string,
    merge: BlueprintMergeFile,
    strategy: UiMergeStrategy,
    resolvedDraft: string,
    hasMarkers: boolean,
    onChangeStrategy: (next: UiMergeStrategy) => void,
    onChangeResolved: (next: string) => void,
  ) => {
    const statusColor = getMergeStatusColor(merge.status, theme);
    return (
      <View
        key={fileKey}
        testID={`hub-merge-section-${fileKey}`}
        style={[
          styles.fileCard,
          {
            borderColor: merge.hasConflicts ? theme.colors.statusDanger : theme.colors.border,
            backgroundColor: theme.colors.surface1,
          },
        ]}
      >
        <View style={styles.rowBetween}>
          <Text style={[styles.fileTitle, { color: theme.colors.foreground }]}>{label}</Text>
          <View style={[styles.pill, { borderColor: statusColor }]}>
            <Text style={[styles.pillText, { color: statusColor }]}>
              {t(getMergeStatusLabelKey(merge.status))}
            </Text>
          </View>
        </View>

        {canEdit ? (
          <View style={styles.chipRow}>
            {UI_STRATEGIES.map((opt) => {
              const active = strategy === opt;
              return (
                <Pressable
                  key={opt}
                  testID={`hub-strategy-${fileKey}-${opt}`}
                  accessibilityRole="button"
                  disabled={applying}
                  onPress={() => {
                    onChangeStrategy(opt);
                    setConfirmApplyOpen(false);
                  }}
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
                    {t(getStrategyLabelKey(opt))}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {merge.conflicts.length > 0 ? (
          <View style={styles.conflictList}>
            {merge.conflicts.map((conflict) => (
              <View
                key={`${fileKey}-conflict-${conflict.index}`}
                testID={`hub-conflict-block-${fileKey}-${conflict.index}`}
                style={[
                  styles.conflictBlock,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={[styles.conflictHeader, { color: theme.colors.statusDanger }]}>
                  {t("bots.hubConflictBlockTitle", { index: conflict.index + 1 })}
                </Text>
                {conflict.baseLines.length > 0 ? (
                  <Text
                    selectable
                    style={[styles.diffLine, { color: theme.colors.foregroundMuted }]}
                  >
                    {`${t("bots.hubConflictBaseLabel")}: ${conflict.baseLines.join("\n")}`}
                  </Text>
                ) : null}
                <Text selectable style={[styles.diffLine, { color: theme.colors.statusWarning }]}>
                  {`${t("bots.hubConflictLocalLabel")}: ${conflict.localLines.join("\n")}`}
                </Text>
                <Text selectable style={[styles.diffLine, { color: theme.colors.accent }]}>
                  {`${t("bots.hubConflictRemoteLabel")}: ${conflict.remoteLines.join("\n")}`}
                </Text>
              </View>
            ))}
          </View>
        ) : null}

        {canEdit && strategy === "resolved" ? (
          <View style={styles.resolvedWrap}>
            <TextInput
              testID={`hub-resolved-input-${fileKey}`}
              value={resolvedDraft}
              onChangeText={(txt) => {
                onChangeResolved(txt);
                setConfirmApplyOpen(false);
              }}
              multiline
              style={[
                styles.resolvedArea,
                {
                  color: theme.colors.foreground,
                  borderColor: hasMarkers ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            />
            {hasMarkers ? (
              <Text
                testID={`hub-resolved-markers-warning-${fileKey}`}
                style={[styles.warningText, { color: theme.colors.statusDanger }]}
              >
                {t("bots.hubConflictMarkersWarning")}
              </Text>
            ) : null}
          </View>
        ) : null}

        {merge.diffFromLocal.length > 0 ? (
          <View
            style={[
              styles.diffBox,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            {merge.diffFromLocal.map((line, idx) => {
              if (line.kind === "ellipsis") {
                return (
                  <Text
                    key={`${fileKey}-el-${idx}`}
                    style={[styles.diffEllipsis, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("bots.learningDiffHiddenLines", { count: line.hiddenCount })}
                  </Text>
                );
              }
              let prefix = " ";
              let color = theme.colors.foregroundMuted;
              let backgroundColor: string | undefined;
              if (line.kind === "add") {
                prefix = "+";
                color = theme.colors.accent;
                backgroundColor = theme.colors.surface2;
              } else if (line.kind === "remove") {
                prefix = "-";
                color = theme.colors.statusDanger;
                backgroundColor = theme.colors.surface2;
              }
              return (
                <Text
                  key={`${fileKey}-${line.kind}-${idx}`}
                  selectable
                  style={[
                    styles.diffLine,
                    { color, ...(backgroundColor ? { backgroundColor } : {}) },
                  ]}
                >
                  {`${prefix} ${line.text}`}
                </Text>
              );
            })}
          </View>
        ) : (
          <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
            {t("bots.hubNoTextChanges")}
          </Text>
        )}
      </View>
    );
  };

  const totalConflicts = previewData
    ? previewData.soul.conflicts.length + previewData.agents.conflicts.length
    : 0;

  const canShowApplyFooter = Boolean(canEdit && actorMemberId && hostEntry.applyHubBlueprint);
  let applyFooter: React.ReactNode = null;
  if (canShowApplyFooter && previewData) {
    if (confirmApplyOpen) {
      applyFooter = (
        <View
          testID="hub-apply-confirm-box"
          style={[
            styles.alertBox,
            {
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface1,
            },
          ]}
        >
          <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
            {t("bots.hubApplyConfirmSummary", {
              soul: t(getStrategyLabelKey(soulChoice)),
              agents: t(getStrategyLabelKey(agentsChoice)),
              digest: shortDigest(previewData.expectedDetailDigest),
            })}
          </Text>
          <View style={styles.actionRow}>
            <Pressable
              accessibilityRole="button"
              disabled={applying}
              onPress={() => setConfirmApplyOpen(false)}
              style={[
                styles.secondaryBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                {t("bots.cancelAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="hub-apply-confirm-submit"
              accessibilityRole="button"
              disabled={!canApplyNow}
              onPress={() => void handleConfirmApply()}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: canApplyNow ? 1 : 0.45,
                },
              ]}
            >
              <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                {applying ? t("bots.hubApplyingAction") : t("bots.hubConfirmApplyAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      );
    } else {
      applyFooter = (
        <Pressable
          testID="hub-apply-open-confirm-btn"
          accessibilityRole="button"
          disabled={!canApplyNow}
          accessibilityState={{ disabled: !canApplyNow }}
          onPress={() => {
            if (!canApplyNow) return;
            setConfirmApplyOpen(true);
          }}
          style={[
            styles.primaryBtn,
            {
              backgroundColor: theme.colors.accent,
              opacity: canApplyNow ? 1 : 0.45,
            },
          ]}
        >
          <Text style={[styles.primaryBtnText, { color: accentFg }]}>
            {t("bots.hubApplyMergeAction")}
          </Text>
        </Pressable>
      );
    }
  }

  return (
    <>
      <View
        testID="hub-blueprint-status-card"
        style={[
          styles.card,
          { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.rowBetween}>
          <View style={styles.titleRow}>
            <Icon name="Globe" size={13} color={theme.colors.accent} />
            <Text style={[styles.cardTitle, { color: theme.colors.foreground }]}>
              {t("bots.hubCardTitle")}
            </Text>
          </View>
          <View style={styles.badgeGroup}>
            {hasUpdateAvailable ? (
              <View
                testID="hub-binding-update-badge"
                style={[styles.pill, { borderColor: theme.colors.statusWarning }]}
              >
                <Text style={[styles.pillText, { color: theme.colors.statusWarning }]}>
                  {t("bots.hubUpdateAvailableBadge")}
                </Text>
              </View>
            ) : null}
            {statusPill}
          </View>
        </View>

        {!binding ? (
          <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
            {t("bots.hubStandaloneHint")}
          </Text>
        ) : null}

        {binding?.state === "detached" ? (
          <View style={styles.metaCol}>
            <Text style={[styles.metaLine, { color: theme.colors.foregroundMuted }]}>
              {t("bots.hubBindingTargetMeta", {
                blueprintId: binding.blueprintId,
                envSlug: binding.envSlug,
              })}
            </Text>
            <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
              {t("bots.hubDetachedHint")}
            </Text>
          </View>
        ) : null}

        {binding?.state === "attached" ? (
          <View style={styles.metaCol}>
            <Text style={[styles.metaLine, { color: theme.colors.foreground }]}>
              {t("bots.hubBindingTargetMeta", {
                blueprintId: binding.blueprintId,
                envSlug: binding.envSlug,
              })}
            </Text>
            <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
              {binding.lastSyncedAt
                ? t("bots.hubLastSyncedAtMeta", {
                    time: formatRelativeSyncTime(binding.lastSyncedAt, t),
                  })
                : t("bots.hubNeverSynced")}
            </Text>
            {binding.lastSyncedDigest ? (
              <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                {binding.lastSeenDigest && binding.lastSeenDigest !== binding.lastSyncedDigest
                  ? t("bots.hubDigestDiffMeta", {
                      synced: shortDigest(binding.lastSyncedDigest),
                      seen: shortDigest(binding.lastSeenDigest),
                    })
                  : t("bots.hubDigestSyncedMeta", {
                      digest: shortDigest(binding.lastSyncedDigest),
                    })}
              </Text>
            ) : null}
            {canPreview || canDetach ? (
              <View style={styles.actionRow}>
                {canPreview ? (
                  <Pressable
                    testID="hub-blueprint-preview-btn"
                    accessibilityRole="button"
                    onPress={handleOpenDiffModal}
                    style={[
                      styles.secondaryBtn,
                      {
                        borderColor: theme.colors.accent,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  >
                    <Icon name="GitMerge" size={12} color={theme.colors.accent} />
                    <Text style={[styles.btnText, { color: theme.colors.accent }]}>
                      {t("bots.hubPreviewDiffAction")}
                    </Text>
                  </Pressable>
                ) : null}
                {canDetach ? (
                  <Pressable
                    testID="hub-blueprint-detach-btn"
                    accessibilityRole="button"
                    disabled={detaching}
                    onPress={() => setDetachModalOpen(true)}
                    style={[
                      styles.secondaryBtn,
                      {
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                      },
                    ]}
                  >
                    <Text style={[styles.btnText, { color: theme.colors.statusDanger }]}>
                      {t("bots.hubDetachAction")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      <Modal
        open={detachModalOpen}
        onOpenChange={setDetachModalOpen}
        title={t("bots.hubDetachModalTitle")}
      >
        <Modal.Content>
          <View testID="hub-detach-confirm-body" style={styles.modalBody}>
            <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
              {t("bots.hubDetachConfirmBody", { blueprintId: binding?.blueprintId ?? "" })}
            </Text>
            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                disabled={detaching}
                onPress={() => setDetachModalOpen(false)}
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                  {t("bots.cancelAction")}
                </Text>
              </Pressable>
              <Pressable
                testID="hub-detach-confirm-submit"
                accessibilityRole="button"
                disabled={detaching}
                onPress={() => void handleConfirmDetach()}
                style={[
                  styles.dangerBtn,
                  { backgroundColor: theme.colors.statusDanger, opacity: detaching ? 0.6 : 1 },
                ]}
              >
                <Text style={[styles.primaryBtnText, { color: dangerFg }]}>
                  {detaching ? t("bots.hubDetachingAction") : t("bots.hubDetachConfirmAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        open={diffModalOpen}
        onOpenChange={handleDiffModalOpenChange}
        title={t("bots.hubDiffModalTitle")}
      >
        <Modal.Content>
          <View style={styles.modalBody}>
            {previewLoading ? (
              <View style={styles.loadingWrap}>
                <Loading />
                <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.hubPreviewLoading")}
                </Text>
              </View>
            ) : null}

            {!previewLoading && previewError ? (
              <View
                testID="hub-preview-error-box"
                style={[
                  styles.alertBox,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <View style={styles.titleRow}>
                  <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
                  <Text style={[styles.alertTitle, { color: theme.colors.statusDanger }]}>
                    {t("bots.hubPreviewErrorTitle")}
                  </Text>
                </View>
                <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
                  {previewError}
                </Text>
                <Pressable
                  testID="hub-preview-retry-btn"
                  accessibilityRole="button"
                  onPress={() => void runPreview(false)}
                  style={[
                    styles.secondaryBtn,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
                  <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                    {t("bots.hubRetryAction")}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {!previewLoading && previewData ? (
              <View style={styles.modalBody}>
                <View style={styles.rowBetween}>
                  <View style={styles.metaCol}>
                    <Text style={[styles.cardTitle, { color: theme.colors.foreground }]}>
                      {`${previewData.blueprintName} (${previewData.blueprintSlug})`}
                    </Text>
                    <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                      {t("bots.hubPreviewDigestMeta", {
                        digest: shortDigest(previewData.expectedDetailDigest),
                        base: previewData.hasBaseSnapshot
                          ? t("bots.hubBaseSnapshotPresent")
                          : t("bots.hubBaseSnapshotMissing"),
                      })}
                    </Text>
                  </View>
                  <Pressable
                    testID="hub-preview-force-refresh-btn"
                    accessibilityRole="button"
                    disabled={previewLoading || applying}
                    onPress={() => void runPreview(true)}
                    style={[
                      styles.secondaryBtn,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Icon name="RefreshCw" size={12} color={theme.colors.foreground} />
                    <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                      {t("bots.hubForceRefreshAction")}
                    </Text>
                  </Pressable>
                </View>

                {previewData.notModified ? (
                  <View
                    testID="hub-preview-not-modified"
                    style={[
                      styles.noticeBox,
                      {
                        borderColor: theme.colors.accent,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <View style={styles.titleRow}>
                      <Icon name="Check" size={13} color={theme.colors.accent} />
                      <Text style={[styles.alertTitle, { color: theme.colors.accent }]}>
                        {t("bots.hubNotModifiedBadge")}
                      </Text>
                    </View>
                    <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                      {previewData.localChangedFromBase
                        ? t("bots.hubNotModifiedLocalDiverged")
                        : t("bots.hubNotModifiedHint")}
                    </Text>
                  </View>
                ) : null}

                {previewData.hasConflicts ? (
                  <View
                    testID="hub-preview-conflict-banner"
                    style={[
                      styles.alertBox,
                      {
                        borderColor: theme.colors.statusDanger,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <View style={styles.titleRow}>
                      <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
                      <Text style={[styles.alertTitle, { color: theme.colors.statusDanger }]}>
                        {t("bots.hubConflictBannerTitle", { count: totalConflicts })}
                      </Text>
                    </View>
                    <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
                      {t("bots.hubConflictBannerBody")}
                    </Text>
                  </View>
                ) : null}

                {staleNotice ? (
                  <View
                    testID="hub-apply-stale-notice"
                    style={[
                      styles.alertBox,
                      {
                        borderColor: theme.colors.statusWarning,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text style={[styles.bodyText, { color: theme.colors.statusWarning }]}>
                      {t("bots.hubStalePreviewNotice", staleNotice)}
                    </Text>
                    <Pressable
                      testID="hub-apply-stale-refresh-btn"
                      accessibilityRole="button"
                      onPress={() => void runPreview(true)}
                      style={[
                        styles.secondaryBtn,
                        {
                          borderColor: theme.colors.statusWarning,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text style={[styles.btnText, { color: theme.colors.statusWarning }]}>
                        {t("bots.hubRePreviewAction")}
                      </Text>
                    </Pressable>
                  </View>
                ) : null}

                {applyError ? (
                  <View
                    testID="hub-apply-error-notice"
                    style={[
                      styles.alertBox,
                      {
                        borderColor: theme.colors.statusDanger,
                        backgroundColor: theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text style={[styles.bodyText, { color: theme.colors.statusDanger }]}>
                      {applyError}
                    </Text>
                  </View>
                ) : null}

                {renderMergeFileSection(
                  "soul",
                  "SOUL.md",
                  previewData.soul,
                  soulChoice,
                  resolvedSoulDraft,
                  soulHasMarkers,
                  setSoulChoice,
                  setResolvedSoulDraft,
                )}

                {renderMergeFileSection(
                  "agents",
                  "AGENTS.md",
                  previewData.agents,
                  agentsChoice,
                  resolvedAgentsDraft,
                  agentsHasMarkers,
                  setAgentsChoice,
                  setResolvedAgentsDraft,
                )}

                <View
                  testID="hub-skills-advisory-card"
                  style={[
                    styles.fileCard,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                  ]}
                >
                  <View style={styles.titleRow}>
                    <Icon name="Info" size={13} color={theme.colors.foregroundMuted} />
                    <Text style={[styles.fileTitle, { color: theme.colors.foreground }]}>
                      {t("bots.hubSkillsAdvisoryTitle")}
                    </Text>
                  </View>
                  <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.hubSkillsAdvisorySummary", {
                      added: previewData.skills.added.length,
                      removed: previewData.skills.removed.length,
                      changed: previewData.skills.changed.length,
                      remote: previewData.skills.remote.length,
                    })}
                  </Text>
                  {previewData.style.changed ? (
                    <Text style={[styles.mutedSmall, { color: theme.colors.statusWarning }]}>
                      {t("bots.hubStyleChangedHint")}
                    </Text>
                  ) : null}
                  {previewData.knowledgeLoadout.changed ? (
                    <Text style={[styles.mutedSmall, { color: theme.colors.statusWarning }]}>
                      {t("bots.hubKnowledgeLoadoutChangedHint")}
                    </Text>
                  ) : null}
                  <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.hubApplyBoundaryNotice")}
                  </Text>
                </View>

                {applyFooter}
              </View>
            ) : null}
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  badgeGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  cardTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  pill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  pillText: {
    fontSize: 10,
    fontWeight: "600",
  },
  metaCol: {
    gap: 4,
    flexShrink: 1,
  },
  metaLine: {
    fontSize: 11,
    fontWeight: "500",
  },
  mutedSmall: {
    fontSize: 11,
  },
  bodyText: {
    fontSize: 12,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    paddingTop: 2,
  },
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  primaryBtn: {
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  dangerBtn: {
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  btnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  primaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  modalBody: {
    gap: 10,
  },
  loadingWrap: {
    alignItems: "center",
    gap: 6,
    paddingVertical: 12,
  },
  alertBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  noticeBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 4,
  },
  alertTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  fileCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  fileTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chipBtn: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  conflictList: {
    gap: 6,
  },
  conflictBlock: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 8,
    gap: 4,
  },
  conflictHeader: {
    fontSize: 11,
    fontWeight: "600",
  },
  resolvedWrap: {
    gap: 4,
  },
  resolvedArea: {
    borderWidth: 1,
    borderRadius: 7,
    padding: 8,
    minHeight: 120,
    fontSize: 11,
    textAlignVertical: "top",
  },
  warningText: {
    fontSize: 11,
    fontWeight: "600",
  },
  diffBox: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 6,
    gap: 2,
  },
  diffEllipsis: {
    fontSize: 10,
    paddingVertical: 2,
  },
  diffLine: {
    fontSize: 11,
    paddingHorizontal: 4,
    paddingVertical: 1,
    borderRadius: 2,
  },
});
