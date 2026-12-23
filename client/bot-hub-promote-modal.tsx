import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type {
  BotDefinition,
  BotEvolutionProposal,
  BotSkillSummary,
  TeamCollabBotsHubPromoteSkillOutput,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { isEvolutionProposalPromotableToHub } from "./bot-evolution-proposals.js";
import type { TeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation, type TeamCollabTranslateFn } from "./messages.js";

export { isEvolutionProposalPromotableToHub };

type PromoteOkResult = Extract<TeamCollabBotsHubPromoteSkillOutput, { status: "ok" }>;
type PromoteBlockedLocalResult = Extract<
  TeamCollabBotsHubPromoteSkillOutput,
  { status: "blocked_local" }
>;
type PromoteRejectedHubResult = Extract<
  TeamCollabBotsHubPromoteSkillOutput,
  { status: "rejected_hub" }
>;
type PromoteConflictResult = Extract<TeamCollabBotsHubPromoteSkillOutput, { status: "conflict" }>;

function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  return /^https?:\/\//i.test(url.trim());
}

function makeIdempotencyKey(params: {
  botId: string;
  proposalId: string;
  sessionNonce: string;
  skillSlug: string;
  prTitle: string;
  confirmScripts: boolean;
}): string {
  const input = [
    params.botId,
    params.proposalId,
    params.sessionNonce,
    params.skillSlug,
    params.prTitle,
    params.confirmScripts ? "scripts1" : "scripts0",
  ].join("|");
  let hash = 2166136261;
  input.split("").forEach((ch) => {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  });
  return `promote-${(hash >>> 0).toString(16)}`;
}

function detectProactiveScriptPaths(
  proposal: BotEvolutionProposal | null,
  skills: readonly BotSkillSummary[] | undefined,
): string[] {
  if (!proposal) return [];
  const found: string[] = [];
  const normalizedTarget = (proposal.targetPath ?? "")
    .replace(/\\/g, "/")
    .trim()
    .replace(/^(?:\/+|\.\/)+/, "");
  if (normalizedTarget.toLowerCase().startsWith("scripts/")) {
    found.push(normalizedTarget);
  }
  if (proposal.target === "private_skill" && proposal.skillId && skills) {
    const matched = skills.find((s) => s.source === "private" && s.id === proposal.skillId);
    if (matched?.scriptFiles && matched.scriptFiles.length > 0) {
      matched.scriptFiles.forEach((scriptPath) => {
        if (!found.includes(scriptPath)) {
          found.push(scriptPath);
        }
      });
    }
  }
  return found;
}

function describePromoteError(
  res: Exclude<
    TeamCollabBotsHubPromoteSkillOutput,
    { status: "ok" | "blocked_local" | "rejected_hub" | "conflict" }
  >,
  t: TeamCollabTranslateFn,
): string {
  switch (res.status) {
    case "standalone":
      switch (res.reason) {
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
      return res.reason === "timeout"
        ? t("bots.hubErrUnreachableTimeout")
        : t("bots.hubErrUnreachableNetwork");
    case "unauthorized":
      return t("bots.hubErrUnauthorized");
    case "env_owner_required":
      return t("bots.hubErrEnvOwnerRequired");
    case "forbidden":
      return res.code
        ? t("bots.hubErrForbiddenCode", { code: res.code })
        : t("bots.hubErrForbidden");
    case "not_found":
      return t("bots.hubPromoteErrNotFound", { code: res.code });
    case "hub_not_deployed":
      return t("bots.hubErrNotDeployed");
    case "payload_too_large":
      return res.code
        ? t("bots.hubPromoteErrPayloadTooLargeCode", { code: res.code })
        : t("bots.hubPromoteErrPayloadTooLarge");
    case "invalid_response":
      return t("bots.hubErrInvalidResponse");
    case "http_error":
      return res.code
        ? t("bots.hubErrHttpStatusCode", { status: res.httpStatus, code: res.code })
        : t("bots.hubErrHttpStatus", { status: res.httpStatus });
    case "error":
      return res.reason === "bot_not_found"
        ? t("bots.hubErrBotNotFound")
        : t("bots.hubErrMemberIdRequired");
  }
  return t("bots.hubErrInvalidResponse");
}

export interface BotHubPromoteModalProps {
  open: boolean;
  theme: PluginTheme;
  hostEntry: TeamCollabHostEntry;
  bot: BotDefinition;
  actorMemberId: string | null;
  proposal: BotEvolutionProposal | null;
  skills?: readonly BotSkillSummary[];
  onClose(): void;
}

export function BotHubPromoteModal({
  open,
  theme,
  hostEntry,
  bot,
  actorMemberId,
  proposal,
  skills,
  onClose,
}: BotHubPromoteModalProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();

  const [skillSlugDraft, setSkillSlugDraft] = useState("");
  const [prTitleDraft, setPrTitleDraft] = useState("");
  const [confirmScripts, setConfirmScripts] = useState(false);
  const [serverScriptPaths, setServerScriptPaths] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [sessionNonce, setSessionNonce] = useState("init");
  const [okResult, setOkResult] = useState<PromoteOkResult | null>(null);
  const [blockedResult, setBlockedResult] = useState<PromoteBlockedLocalResult | null>(null);
  const [rejectedResult, setRejectedResult] = useState<PromoteRejectedHubResult | null>(null);
  const [conflictResult, setConflictResult] = useState<PromoteConflictResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const submitSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitSeqRef.current += 1;
    };
  }, []);

  const sessionKey = open && proposal ? `${bot.id}:${proposal.proposalId}` : "";
  useEffect(() => {
    submitSeqRef.current += 1;
    setSubmitting(false);
    setSkillSlugDraft("");
    setPrTitleDraft("");
    setConfirmScripts(false);
    setServerScriptPaths([]);
    setOkResult(null);
    setBlockedResult(null);
    setRejectedResult(null);
    setConflictResult(null);
    setErrorMessage(null);
    if (sessionKey) {
      setSessionNonce(Date.now().toString(36));
    }
  }, [sessionKey]);

  const detectedScriptPaths = useMemo(() => {
    const proactive = detectProactiveScriptPaths(proposal, skills);
    const merged = [...proactive];
    serverScriptPaths.forEach((scriptPath) => {
      if (!merged.includes(scriptPath)) {
        merged.push(scriptPath);
      }
    });
    return merged;
  }, [proposal, skills, serverScriptPaths]);

  const requiresScriptConfirm = detectedScriptPaths.length > 0;
  const submitDisabled =
    submitting ||
    !actorMemberId ||
    !proposal ||
    !hostEntry.promoteHubSkill ||
    (requiresScriptConfirm && !confirmScripts);

  const handleSubmit = async () => {
    if (submitDisabled || !proposal || !actorMemberId || !hostEntry.promoteHubSkill) return;
    const seq = submitSeqRef.current + 1;
    submitSeqRef.current = seq;
    const trimmedSlug = skillSlugDraft.trim();
    const trimmedPrTitle = prTitleDraft.trim();
    const idempotencyKey = makeIdempotencyKey({
      botId: bot.id,
      proposalId: proposal.proposalId,
      sessionNonce,
      skillSlug: trimmedSlug,
      prTitle: trimmedPrTitle,
      confirmScripts,
    });

    setSubmitting(true);
    setOkResult(null);
    setBlockedResult(null);
    setRejectedResult(null);
    setConflictResult(null);
    setErrorMessage(null);

    try {
      const res = await hostEntry.promoteHubSkill({
        botId: bot.id,
        actorMemberId,
        proposalId: proposal.proposalId,
        ...(trimmedSlug ? { skillSlug: trimmedSlug } : {}),
        ...(trimmedPrTitle ? { prTitle: trimmedPrTitle } : {}),
        confirmScripts,
        idempotencyKey,
        confirmed: true,
      });
      if (!mountedRef.current || seq !== submitSeqRef.current) return;

      if (res.status === "ok") {
        setOkResult(res);
        toast.show(
          isSafeHttpUrl(res.prUrl)
            ? t("bots.hubPromoteToastPrCreated")
            : t("bots.hubPromoteToastStaged"),
          { variant: "success" },
        );
        return;
      }
      if (res.status === "blocked_local") {
        setBlockedResult(res);
        if (res.code === "SCRIPTS_CONFIRMATION_REQUIRED" && res.scriptPaths.length > 0) {
          setServerScriptPaths(res.scriptPaths);
        }
        return;
      }
      if (res.status === "rejected_hub") {
        setRejectedResult(res);
        return;
      }
      if (res.status === "conflict") {
        setConflictResult(res);
        return;
      }
      setErrorMessage(describePromoteError(res, t));
    } catch (error) {
      if (!mountedRef.current || seq !== submitSeqRef.current) return;
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current && seq === submitSeqRef.current) {
        setSubmitting(false);
      }
    }
  };

  const renderDiagnosticsList = (
    diagnostics: ReadonlyArray<{
      path: string;
      code: string;
      category: string;
      line?: number;
      message: string;
    }>,
  ) => {
    if (diagnostics.length === 0) return null;
    return (
      <View style={styles.diagList}>
        {diagnostics.map((diag, idx) => (
          <View
            key={`${diag.code}-${diag.path}-${idx}`}
            style={[
              styles.diagRow,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={[styles.diagHeader, { color: theme.colors.statusDanger }]}>
              {`${diag.code} · ${diag.category} · ${diag.line ? `${diag.path}:${diag.line}` : diag.path}`}
            </Text>
            <Text style={[styles.mutedSmall, { color: theme.colors.foreground }]}>
              {diag.message}
            </Text>
          </View>
        ))}
      </View>
    );
  };

  const hasSafePrUrl = okResult !== null && isSafeHttpUrl(okResult.prUrl);
  const isStagedResult =
    okResult !== null && (okResult.promoteStatus === "staged_hub_local" || !okResult.prUrl);
  const showPrResultCard =
    okResult !== null && okResult.promoteStatus !== "staged_hub_local" && Boolean(okResult.prUrl);

  return (
    <Modal
      open={open && proposal !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title={t("bots.hubPromoteModalTitle")}
    >
      <Modal.Content>
        {proposal ? (
          <View testID="hub-promote-modal-body" style={styles.modalBody}>
            <View
              style={[
                styles.infoBox,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <Text style={[styles.titleText, { color: theme.colors.foreground }]}>
                {proposal.title}
              </Text>
              <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                {t("bots.hubPromotePrOnlyNotice")}
              </Text>
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("bots.hubPromoteSlugLabel")}
              </Text>
              <TextInput
                testID="hub-promote-slug-input"
                value={skillSlugDraft}
                onChangeText={setSkillSlugDraft}
                editable={!submitting}
                placeholder={proposal.skillId ?? t("bots.hubPromoteSlugPlaceholder")}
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
            </View>

            <View style={styles.fieldGroup}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("bots.hubPromotePrTitleLabel")}
              </Text>
              <TextInput
                testID="hub-promote-pr-title-input"
                value={prTitleDraft}
                onChangeText={setPrTitleDraft}
                editable={!submitting}
                placeholder={t("bots.hubPromotePrTitlePlaceholder")}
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
            </View>

            {requiresScriptConfirm ? (
              <View
                testID="hub-promote-scripts-gate"
                style={[
                  styles.alertBox,
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <View style={styles.inlineRow}>
                  <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
                  <Text style={[styles.titleText, { color: theme.colors.statusWarning }]}>
                    {t("bots.hubPromoteScriptsTitle")}
                  </Text>
                </View>
                <View style={styles.scriptList}>
                  {detectedScriptPaths.map((scriptPath) => (
                    <Text
                      key={scriptPath}
                      style={[styles.mutedSmall, { color: theme.colors.foreground }]}
                    >
                      {scriptPath}
                    </Text>
                  ))}
                </View>
                <Pressable
                  testID="hub-promote-confirm-scripts-toggle"
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: confirmScripts }}
                  disabled={submitting}
                  onPress={() => setConfirmScripts((prev) => !prev)}
                  style={styles.checkboxRow}
                >
                  <Icon
                    name={confirmScripts ? "CheckSquare" : "Square"}
                    size={16}
                    color={confirmScripts ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text style={[styles.bodyText, { color: theme.colors.foreground, flex: 1 }]}>
                    {t("bots.hubPromoteConfirmScriptsLabel")}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {okResult && showPrResultCard ? (
              <View
                testID="hub-promote-result-pr"
                style={[
                  styles.alertBox,
                  {
                    borderColor: theme.colors.statusSuccess,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text style={[styles.titleText, { color: theme.colors.statusSuccess }]}>
                    {t("bots.hubPromotePrCreatedTitle")}
                  </Text>
                  {okResult.deduplicated ? (
                    <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                      {t("bots.hubPromoteDeduplicatedBadge")}
                    </Text>
                  ) : null}
                </View>
                {hasSafePrUrl ? (
                  <Pressable
                    testID="hub-promote-pr-url-btn"
                    accessibilityRole="link"
                    onPress={() => {
                      if (isSafeHttpUrl(okResult.prUrl)) {
                        void openExternalUrl(okResult.prUrl.trim()).catch(() => {});
                      }
                    }}
                    style={[
                      styles.linkBtn,
                      { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Icon name="ExternalLink" size={12} color={theme.colors.accent} />
                    <Text style={[styles.linkText, { color: theme.colors.accent }]}>
                      {okResult.prUrl}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                    {okResult.prUrl}
                  </Text>
                )}
                <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.hubPromoteMetaSummary", {
                    slug: okResult.skillSlug,
                    candidateId: okResult.candidateId,
                    branch: okResult.branch ?? "-",
                    prNumber: okResult.prNumber !== null ? `#${okResult.prNumber}` : "-",
                  })}
                </Text>
                {okResult.warnings.length > 0 ? (
                  <View style={styles.scriptList}>
                    {okResult.warnings.map((w, idx) => (
                      <Text
                        key={`warn-${idx}`}
                        style={[styles.mutedSmall, { color: theme.colors.statusWarning }]}
                      >
                        {w}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}

            {okResult && !showPrResultCard && isStagedResult ? (
              <View
                testID="hub-promote-result-staged"
                style={[
                  styles.alertBox,
                  { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface1 },
                ]}
              >
                <View style={styles.rowBetween}>
                  <Text style={[styles.titleText, { color: theme.colors.accent }]}>
                    {t("bots.hubPromoteStagedBadge")}
                  </Text>
                  {okResult.deduplicated ? (
                    <Text style={[styles.badgeText, { color: theme.colors.foregroundMuted }]}>
                      {t("bots.hubPromoteDeduplicatedBadge")}
                    </Text>
                  ) : null}
                </View>
                <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.hubPromoteStagedMeta", {
                    slug: okResult.skillSlug,
                    candidateId: okResult.candidateId,
                    stagedSkillId: okResult.stagedSkillId ?? "-",
                  })}
                </Text>
                {okResult.prUrl && !isSafeHttpUrl(okResult.prUrl) ? (
                  <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                    {okResult.prUrl}
                  </Text>
                ) : null}
                {okResult.manualHint ? (
                  <Text style={[styles.bodyText, { color: theme.colors.foreground }]}>
                    {okResult.manualHint}
                  </Text>
                ) : null}
                {okResult.warnings.length > 0 ? (
                  <View style={styles.scriptList}>
                    {okResult.warnings.map((w, idx) => (
                      <Text
                        key={`swarn-${idx}`}
                        style={[styles.mutedSmall, { color: theme.colors.statusWarning }]}
                      >
                        {w}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}

            {rejectedResult ? (
              <View
                testID="hub-promote-result-rejected"
                style={[
                  styles.alertBox,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Text style={[styles.titleText, { color: theme.colors.statusDanger }]}>
                  {t("bots.hubPromoteRejectedTitle", {
                    code: rejectedResult.code ?? "REJECTED",
                  })}
                </Text>
                {rejectedResult.candidateId ? (
                  <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.hubPromoteCandidateMeta", {
                      candidateId: rejectedResult.candidateId,
                    })}
                  </Text>
                ) : null}
                {renderDiagnosticsList(rejectedResult.diagnostics)}
              </View>
            ) : null}

            {blockedResult ? (
              <View
                testID="hub-promote-result-blocked-local"
                style={[
                  styles.alertBox,
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Text style={[styles.titleText, { color: theme.colors.statusWarning }]}>
                  {t("bots.hubPromoteBlockedLocalTitle", { code: blockedResult.code })}
                </Text>
                <Text style={[styles.mutedSmall, { color: theme.colors.foreground }]}>
                  {blockedResult.error}
                </Text>
                {renderDiagnosticsList(blockedResult.diagnostics)}
              </View>
            ) : null}

            {conflictResult ? (
              <View
                testID="hub-promote-result-conflict"
                style={[
                  styles.alertBox,
                  {
                    borderColor: theme.colors.statusWarning,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Text style={[styles.titleText, { color: theme.colors.statusWarning }]}>
                  {t("bots.hubPromoteConflictTitle", {
                    code: conflictResult.code ?? "CONFLICT",
                  })}
                </Text>
                <Text style={[styles.mutedSmall, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.hubPromoteConflictMeta", {
                    candidateId: conflictResult.candidateId ?? "-",
                    stagedSkillId: conflictResult.stagedSkillId ?? "-",
                  })}
                </Text>
              </View>
            ) : null}

            {errorMessage ? (
              <View
                testID="hub-promote-result-error"
                style={[
                  styles.alertBox,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface1,
                  },
                ]}
              >
                <Text style={[styles.bodyText, { color: theme.colors.statusDanger }]}>
                  {errorMessage}
                </Text>
              </View>
            ) : null}

            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                disabled={submitting}
                onPress={onClose}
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
                testID="hub-promote-submit-btn"
                accessibilityRole="button"
                disabled={submitDisabled}
                accessibilityState={{ disabled: submitDisabled }}
                onPress={() => void handleSubmit()}
                style={[
                  styles.primaryBtn,
                  {
                    backgroundColor: theme.colors.accent,
                    opacity: submitDisabled ? 0.45 : 1,
                  },
                ]}
              >
                <Text style={[styles.primaryBtnText, { color: accentFg }]}>
                  {submitting
                    ? t("bots.hubPromoteSubmittingAction")
                    : t("bots.hubPromoteSubmitAction")}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modalBody: {
    gap: 10,
  },
  infoBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 4,
  },
  alertBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  fieldGroup: {
    gap: 4,
  },
  fieldLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  input: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 12,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  checkboxRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 4,
  },
  scriptList: {
    gap: 2,
  },
  diagList: {
    gap: 6,
  },
  diagRow: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 7,
    gap: 2,
  },
  diagHeader: {
    fontSize: 11,
    fontWeight: "600",
  },
  titleText: {
    fontSize: 12,
    fontWeight: "600",
  },
  bodyText: {
    fontSize: 12,
  },
  mutedSmall: {
    fontSize: 11,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  linkBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  linkText: {
    fontSize: 11,
    fontWeight: "600",
    flexShrink: 1,
  },
  actionRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 8,
    paddingTop: 2,
  },
  secondaryBtn: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  primaryBtn: {
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
  },
  btnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  primaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
