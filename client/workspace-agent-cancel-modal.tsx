import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import {
  WORKSPACE_AGENT_CANCEL_REASON_MAX_CHARS,
  type BotGraphAgentCancelDisabledReason,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyWorkspaceGroup,
  type TeamCollabWorkspacesAgentCancelOutput,
} from "../shared/contracts.js";
import {
  blendOpaqueColor,
  ensureContrastColor,
  pickReadableForeground,
  withColorAlpha,
} from "./appearance.js";
import { getTeamCollabHostEntry } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { formatWorkspaceLabel } from "./bot-topology-view.js";

export interface WorkspaceAgentCancelTarget {
  workspace: BotGraphTopologyWorkspaceGroup;
  agent: BotGraphTopologyAgentSummary;
}

export interface WorkspaceAgentCancelModalProps {
  target: WorkspaceAgentCancelTarget | null;
  hostId: string;
  actorMemberId: string | null;
  theme: PluginHostProps["theme"];
  onClose(): void;
  onSuccess(result: TeamCollabWorkspacesAgentCancelOutput): void;
  onRefreshRequested(): void;
  onToast?(toast: { tone: "ok" | "warn" | "bad"; message: string }): void;
  onOpenChange?(open: boolean): void;
}

let cancelIdempCounter = 0;

function makeWorkspaceAgentCancelIdempotencyKey(workspaceId: string, agentId: string): string {
  cancelIdempCounter += 1;
  return `ws-cancel:${workspaceId}:${agentId}:${Date.now().toString(36)}-${cancelIdempCounter}`;
}

const CANCEL_OUTCOME_UNKNOWN_MESSAGE_RE =
  /while cancelling|timed?\s*out|timeout|disconnected|disconnect|econnreset|socket hang up|connection closed|network|fetch failed|abort/i;

const HOST_OFFLINE_IN_FLIGHT_RE = /while cancelling/i;

export function isCancelOutcomeUnknownError(message: string | null | undefined): boolean {
  if (!message) return false;
  return CANCEL_OUTCOME_UNKNOWN_MESSAGE_RE.test(message);
}

function isHostOfflineOutcomeUnknown(message: string | null | undefined): boolean {
  if (!message) return false;
  // Strip quoted host IDs so a serverId like "network-dev1" never triggers unknown-outcome copy.
  const stripped = message.replace(/'[^']*'|"[^"]*"/g, "");
  return HOST_OFFLINE_IN_FLIGHT_RE.test(stripped);
}

export function getAgentCancelDisabledReasonLabelKey(
  reason: BotGraphAgentCancelDisabledReason | null | undefined,
):
  | "botGraph.wsAgentCancelDisabledHostOffline"
  | "botGraph.wsAgentCancelDisabledPermission"
  | "botGraph.wsAgentCancelDisabledInternalBot"
  | "botGraph.wsAgentCancelDisabledMissingTurn"
  | null {
  switch (reason) {
    case "host_offline":
      return "botGraph.wsAgentCancelDisabledHostOffline";
    case "permission_denied":
      return "botGraph.wsAgentCancelDisabledPermission";
    case "internal_bot_protected":
      return "botGraph.wsAgentCancelDisabledInternalBot";
    case "missing_turn_id":
      return "botGraph.wsAgentCancelDisabledMissingTurn";
    default:
      return null;
  }
}

export function WorkspaceAgentCancelModal({
  target,
  hostId,
  actorMemberId,
  theme,
  onClose,
  onSuccess,
  onRefreshRequested,
  onToast,
  onOpenChange,
}: WorkspaceAgentCancelModalProps) {
  const { t } = useTeamCollabTranslation();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [dirtyRequired, setDirtyRequired] = useState(false);
  const [dirtyUnknown, setDirtyUnknown] = useState(false);
  const [dirtyFileCount, setDirtyFileCount] = useState<number | null>(null);
  const [dirtyFiles, setDirtyFiles] = useState<string[]>([]);
  const [dirtyAck, setDirtyAck] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);

  const mountedRef = useRef(true);
  const submitSeqRef = useRef(0);
  const idempotencyKeyRef = useRef<string | null>(null);
  const wasOpenRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const openSessionKey = target
    ? `${hostId}:${target.workspace.workspaceId ?? target.workspace.nodeKey}:${target.agent.agentId}:${target.agent.activeTurnId ?? ""}`
    : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        onOpenChangeRef.current?.(false);
      }
    };
  }, []);

  useEffect(() => {
    const isOpen = Boolean(target);
    if (isOpen !== wasOpenRef.current) {
      wasOpenRef.current = isOpen;
      onOpenChangeRef.current?.(isOpen);
    }
  }, [target]);

  // Key form state strictly by open session identity so background snapshots never wipe drafts.
  useEffect(() => {
    submitSeqRef.current += 1;
    setBusy(false);
    setReason("");
    setErrorMessage(null);
    setNeedsRefresh(false);
    setDirtyAck(false);
    setDirtyFiles([]);
    setDirtyFileCount(null);
    if (target) {
      const wsDirty = target.workspace.isDirty === true;
      setDirtyRequired(wsDirty);
      setDirtyUnknown(false);
      const wsId = target.workspace.workspaceId ?? target.workspace.nodeKey;
      idempotencyKeyRef.current = makeWorkspaceAgentCancelIdempotencyKey(
        wsId,
        target.agent.agentId,
      );
    } else {
      setDirtyRequired(false);
      setDirtyUnknown(false);
      idempotencyKeyRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openSessionKey]);

  if (!target) {
    return null;
  }

  const wsId = target.workspace.workspaceId ?? "";
  const activeTurnId = target.agent.activeTurnId ?? "";
  const targetServerId = target.agent.serverId ?? target.workspace.hostId ?? hostId;
  const workspaceLabel = formatWorkspaceLabel(target.workspace);

  const warnBg = blendOpaqueColor(theme.colors.surface0, theme.colors.statusWarning, 0.14);
  const warnBorder = withColorAlpha(theme.colors.statusWarning, 0.45);
  const warnFg = ensureContrastColor(theme.colors.statusWarning, warnBg, 4.5);

  const dangerBg = blendOpaqueColor(theme.colors.surface0, theme.colors.statusDanger, 0.14);
  const dangerBorder = withColorAlpha(theme.colors.statusDanger, 0.45);
  const dangerFg = ensureContrastColor(theme.colors.statusDanger, dangerBg, 4.5);

  const confirmDisabled =
    busy ||
    needsRefresh ||
    !wsId ||
    !activeTurnId ||
    !actorMemberId ||
    (dirtyRequired && !dirtyAck);

  const rotateIdempotencyKey = () => {
    if (!wsId) return;
    idempotencyKeyRef.current = makeWorkspaceAgentCancelIdempotencyKey(wsId, target.agent.agentId);
  };

  const handleSubmit = async () => {
    if (confirmDisabled) return;
    const hostEntry = getTeamCollabHostEntry(hostId);
    if (!hostEntry?.cancelWorkspaceAgent) {
      setErrorMessage(t("botGraph.wsAgentCancelErrUnsupported"));
      return;
    }
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = makeWorkspaceAgentCancelIdempotencyKey(
        wsId,
        target.agent.agentId,
      );
    }
    const seq = ++submitSeqRef.current;
    setBusy(true);
    setErrorMessage(null);
    setNeedsRefresh(false);
    try {
      const trimmedReason = reason.trim();
      const res = await hostEntry.cancelWorkspaceAgent({
        workspaceId: wsId,
        agentId: target.agent.agentId,
        actorMemberId: actorMemberId!,
        expectedTurnId: activeTurnId,
        idempotencyKey: idempotencyKeyRef.current,
        serverId: targetServerId || null,
        confirmDirty: dirtyRequired ? dirtyAck : false,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      });
      if (!mountedRef.current || seq !== submitSeqRef.current) return;

      if (res.ok) {
        onToast?.({
          tone: "ok",
          message: t(
            res.replayed ? "botGraph.wsAgentCancelReplayedToast" : "botGraph.wsAgentCancelOkToast",
            { name: target.agent.title },
          ),
        });
        onSuccess(res);
        onClose();
        return;
      }

      if (res.code === "dirty_confirmation_required") {
        setDirtyRequired(true);
        setDirtyUnknown(res.dirtyUnknown === true);
        setDirtyFileCount(typeof res.dirtyFileCount === "number" ? res.dirtyFileCount : null);
        setDirtyFiles(Array.isArray(res.dirtyFiles) ? res.dirtyFiles : []);
        setDirtyAck(false);
        // Mint a fresh idempotency key for the confirmed retry (payload fingerprint changes).
        rotateIdempotencyKey();
        return;
      }

      // Rotate idempotency key after any non-ok terminal outcome so retries never collide.
      rotateIdempotencyKey();
      if (res.code === "host_offline") {
        setErrorMessage(
          t(
            isHostOfflineOutcomeUnknown(res.message)
              ? "botGraph.wsAgentCancelErrUnknownOutcome"
              : "botGraph.wsAgentCancelErrHostOffline",
          ),
        );
        onRefreshRequested();
      } else if (res.code === "permission_denied") {
        setErrorMessage(t("botGraph.wsAgentCancelErrPermission"));
      } else if (res.code === "internal_bot_protected") {
        setErrorMessage(t("botGraph.wsAgentCancelErrInternalBot"));
      } else if (res.code === "turn_conflict") {
        setErrorMessage(t("botGraph.wsAgentCancelErrTurnConflict"));
        setNeedsRefresh(true);
        onRefreshRequested();
      } else if (res.code === "not_found") {
        setErrorMessage(t("botGraph.wsAgentCancelErrNotFound"));
        setNeedsRefresh(true);
        onRefreshRequested();
      } else if (res.code === "not_running") {
        setErrorMessage(t("botGraph.wsAgentCancelErrNotRunning"));
        setNeedsRefresh(true);
        onRefreshRequested();
      } else if (res.code === "cancel_unsupported") {
        setErrorMessage(t("botGraph.wsAgentCancelErrUnsupported"));
      } else if (res.code === "cancel_failed") {
        if (isCancelOutcomeUnknownError(res.message)) {
          setErrorMessage(t("botGraph.wsAgentCancelErrUnknownOutcome"));
          onRefreshRequested();
        } else {
          setErrorMessage(
            res.message
              ? t("botGraph.wsAgentCancelErrGeneric", { message: res.message })
              : t("botGraph.wsAgentCancelErrFailed"),
          );
        }
      } else {
        setErrorMessage(
          t("botGraph.wsAgentCancelErrGeneric", {
            message: res.message ?? res.code,
          }),
        );
      }
    } catch (err) {
      if (!mountedRef.current || seq !== submitSeqRef.current) return;
      rotateIdempotencyKey();
      const msg = err instanceof Error ? err.message : String(err ?? "");
      if (isCancelOutcomeUnknownError(msg)) {
        setErrorMessage(t("botGraph.wsAgentCancelErrUnknownOutcome"));
        onRefreshRequested();
      } else {
        setErrorMessage(t("botGraph.wsAgentCancelErrGeneric", { message: msg }));
      }
    } finally {
      if (mountedRef.current && seq === submitSeqRef.current) {
        setBusy(false);
      }
    }
  };

  let dirtyWarningTitle = t("botGraph.wsAgentCancelDirtyWarningTitle");
  let dirtyWarningBody =
    typeof dirtyFileCount === "number"
      ? t("botGraph.wsAgentCancelDirtyWarningBody", { count: dirtyFileCount })
      : t("botGraph.wsAgentCancelDirtyWarningBodyNoCount");
  if (dirtyUnknown) {
    dirtyWarningTitle = t("botGraph.wsAgentCancelDirtyUnknownTitle");
    dirtyWarningBody = t("botGraph.wsAgentCancelDirtyUnknownBody");
  }

  let confirmLabel = t("botGraph.wsAgentCancelConfirmBtn");
  if (busy) {
    confirmLabel = t("botGraph.wsAgentCancelBusyBtn");
  } else if (dirtyRequired) {
    confirmLabel = t("botGraph.wsAgentCancelConfirmDirtyBtn");
  }

  let confirmBtnBg = theme.colors.statusDanger;
  let confirmBtnBorder = theme.colors.statusDanger;
  let confirmBtnTextColor = pickReadableForeground(theme.colors.statusDanger, "#0b1220");
  if (confirmDisabled) {
    confirmBtnBg = theme.colors.surface2;
    confirmBtnBorder = theme.colors.border;
    confirmBtnTextColor = theme.colors.foregroundMuted;
  } else if (dirtyRequired) {
    confirmBtnBg = theme.colors.statusWarning;
    confirmBtnBorder = theme.colors.statusWarning;
    confirmBtnTextColor = pickReadableForeground(theme.colors.statusWarning, "#0b1220");
  }

  return (
    <Modal
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose();
      }}
      title={t("botGraph.wsAgentCancelModalTitle")}
      icon={<Icon name="Square" size={14} color={theme.colors.statusWarning} />}
    >
      <Modal.Content>
        <View testID="ws-agent-cancel-modal-body" style={styles.body}>
          <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
            {t("botGraph.wsAgentCancelModalSubtitle")}
          </Text>

          <View
            style={[
              styles.metaBox,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.wsAgentCancelTargetLabel")}
              </Text>
              <Text
                numberOfLines={1}
                style={[styles.metaValue, { color: theme.colors.foreground }]}
              >
                {target.agent.title}
              </Text>
            </View>
            <View style={styles.metaRow}>
              <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.wsAgentCancelWorkspaceLabel")}
              </Text>
              <Text
                numberOfLines={1}
                style={[styles.metaValue, { color: theme.colors.foreground }]}
              >
                {workspaceLabel}
              </Text>
            </View>
            {activeTurnId ? (
              <View style={styles.metaRow}>
                <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
                  {t("botGraph.wsAgentCancelTurnLabel")}
                </Text>
                <Text
                  numberOfLines={1}
                  style={[styles.metaValueMono, { color: theme.colors.foregroundMuted }]}
                >
                  {activeTurnId}
                </Text>
              </View>
            ) : null}
          </View>

          {dirtyRequired ? (
            <View
              testID={
                dirtyUnknown
                  ? "ws-agent-cancel-dirty-unknown-banner"
                  : "ws-agent-cancel-dirty-warning-banner"
              }
              style={[styles.warningBox, { backgroundColor: warnBg, borderColor: warnBorder }]}
            >
              <View style={styles.warningHeader}>
                <Icon name="AlertTriangle" size={14} color={warnFg} />
                <Text style={[styles.warningTitle, { color: warnFg }]}>{dirtyWarningTitle}</Text>
              </View>
              <Text style={[styles.warningBody, { color: theme.colors.foreground }]}>
                {dirtyWarningBody}
              </Text>
              {dirtyFiles.length > 0 ? (
                <View style={styles.dirtyFileList}>
                  {dirtyFiles.map((file) => (
                    <Text
                      key={file}
                      numberOfLines={1}
                      style={[styles.dirtyFileItem, { color: theme.colors.foregroundMuted }]}
                    >
                      {file}
                    </Text>
                  ))}
                </View>
              ) : null}
              <Pressable
                testID="ws-agent-cancel-dirty-ack-toggle"
                accessibilityRole="checkbox"
                accessibilityState={{ checked: dirtyAck }}
                onPress={() => setDirtyAck((prev) => !prev)}
                style={styles.ackRow}
              >
                <View
                  style={[
                    styles.checkbox,
                    {
                      borderColor: dirtyAck ? warnFg : withColorAlpha(warnFg, 0.55),
                      backgroundColor: dirtyAck ? warnFg : theme.colors.surface0,
                    },
                  ]}
                >
                  {dirtyAck ? (
                    <Icon
                      name="Check"
                      size={10}
                      color={pickReadableForeground(warnFg, theme.colors.surface0)}
                    />
                  ) : null}
                </View>
                <Text style={[styles.ackLabel, { color: theme.colors.foreground }]}>
                  {t("botGraph.wsAgentCancelDirtyAcknowledge")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          <View style={styles.fieldGroup}>
            <View style={styles.fieldHeader}>
              <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                {t("botGraph.wsAgentCancelReasonLabel")}
              </Text>
              <Text style={[styles.counter, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.wsAgentCancelReasonCounter", {
                  count: reason.length,
                  max: WORKSPACE_AGENT_CANCEL_REASON_MAX_CHARS,
                })}
              </Text>
            </View>
            <TextInput
              testID="ws-agent-cancel-reason-input"
              value={reason}
              onChangeText={(next) => {
                setReason(next.slice(0, WORKSPACE_AGENT_CANCEL_REASON_MAX_CHARS));
                rotateIdempotencyKey();
              }}
              maxLength={WORKSPACE_AGENT_CANCEL_REASON_MAX_CHARS}
              placeholder={t("botGraph.wsAgentCancelReasonPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              multiline
              numberOfLines={2}
              editable={!busy}
              style={[
                styles.reasonInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            />
          </View>

          {errorMessage ? (
            <View
              testID="ws-agent-cancel-error-banner"
              style={[styles.errorBox, { backgroundColor: dangerBg, borderColor: dangerBorder }]}
            >
              <Text style={[styles.errorText, { color: dangerFg }]}>{errorMessage}</Text>
            </View>
          ) : null}

          <View style={styles.actions}>
            <Pressable
              testID="ws-agent-cancel-dismiss-btn"
              accessibilityRole="button"
              disabled={busy}
              onPress={onClose}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[styles.actionBtnText, { color: theme.colors.foreground }]}>
                {t("botGraph.wsAgentCancelCancelBtn")}
              </Text>
            </Pressable>
            <Pressable
              testID="ws-agent-cancel-confirm-btn"
              accessibilityRole="button"
              accessibilityState={{ disabled: confirmDisabled, busy }}
              disabled={confirmDisabled}
              onPress={() => {
                void handleSubmit();
              }}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: confirmBtnBg,
                  borderColor: confirmBtnBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.actionBtnText,
                  {
                    fontWeight: "600",
                    color: confirmBtnTextColor,
                  },
                ]}
              >
                {confirmLabel}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: {
    gap: 12,
  },
  subtitle: {
    fontSize: 12,
    lineHeight: 18,
  },
  metaBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    gap: 6,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  metaLabel: {
    fontSize: 11,
  },
  metaValue: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  metaValueMono: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
  warningBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    gap: 8,
  },
  warningHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  warningTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  warningBody: {
    fontSize: 12,
    lineHeight: 17,
  },
  dirtyFileList: {
    gap: 2,
    paddingLeft: 4,
  },
  dirtyFileItem: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  ackRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingTop: 4,
  },
  checkbox: {
    width: 16,
    height: 16,
    borderWidth: 1,
    borderRadius: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  ackLabel: {
    fontSize: 12,
    flex: 1,
  },
  fieldGroup: {
    gap: 4,
  },
  fieldHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  fieldLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  counter: {
    fontSize: 10,
    fontVariant: ["tabular-nums"],
  },
  reasonInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 12,
    minHeight: 56,
    textAlignVertical: "top",
  },
  errorBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 16,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 4,
  },
  actionBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  actionBtnText: {
    fontSize: 12,
  },
});
