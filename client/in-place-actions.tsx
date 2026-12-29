import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  getPaseoClient,
  type PluginHostNavigationActions,
  type PluginHostProps,
} from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type {
  TriageAgentStatus,
  TriagePermissionAction,
  TriagePermissionSummary,
  TurnNudgeKind,
  WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import {
  buildPermissionResponseForAction,
  buildTriagePermissionSummary,
  canApprovePermissionInPlace,
  isPersistentPermissionAction,
  type PermissionRequestLike,
  type PermissionResponsePayload,
} from "../shared/permission-view.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import {
  getTeamCollabHostEntry,
  openAgentWithHistory,
  refreshHostSnapshot,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { assignCrossHostWorkspace } from "./remote-workspaces.js";
import { ActionButton, monoFontFamily, StatusTag } from "./ui-primitives.js";
import { getDeviceReaderId } from "./web.js";

const PREVIEW_CHAR_LIMIT = 240;

export type CrossMemberChoice = "act_only" | "takeover_and_act";

export interface LiveAgentSnapshotLike {
  id: string;
  workspaceId?: string | null;
  cwd?: string | null;
  status?: string | null;
  lastUserMessageAt?: string | null;
  activeTurn?: { id?: string | null; turnId?: string | null } | null;
  pendingPermissions?: readonly PermissionRequestLike[] | null;
}

export interface InPlaceAgentHandleLike {
  refresh(): Promise<{ agent?: LiveAgentSnapshotLike | null } | null>;
  respondToPermission(options: {
    requestId: string;
    response: PermissionResponsePayload;
  }): Promise<void>;
  send(
    text: string,
    options?: { activeTurnBehavior?: "interrupt" | "steer" | "queue" },
  ): Promise<void>;
}

export interface InPlaceHostClientLike {
  agents: {
    ref(agentId: string): InPlaceAgentHandleLike;
  };
}

export type InPlaceClientResolver = (hostId: string) => InPlaceHostClientLike;
export type InPlaceAssignWorkspaceFn = (
  hostId: string,
  workspaceId: string,
  memberId: string | null,
) => Promise<unknown>;

function defaultInPlaceClientResolver(hostId: string): InPlaceHostClientLike {
  return getPaseoClient(hostId) as unknown as InPlaceHostClientLike;
}

export function isCrossMemberSessionTarget(
  owner: WorkspaceOwnerMetadata | null | undefined,
  actingMemberId: string | null | undefined,
): boolean {
  if (!owner || owner.kind !== "member") {
    return false;
  }
  const normalizedActing = actingMemberId?.trim() || null;
  return normalizedActing === null || owner.id !== normalizedActing;
}

export interface PermissionInspectionDetail {
  command: string | null;
  filePath: string | null;
  cwd: string | null;
  argsText: string | null;
  description: string | null;
  fullText: string | null;
  previewText: string | null;
  isTruncated: boolean;
  totalChars: number;
}

export function extractPermissionInspectionDetails(
  summary: TriagePermissionSummary,
  liveRequest?: PermissionRequestLike | null,
  agentCwd?: string | null,
): PermissionInspectionDetail {
  let command = summary.command;
  let filePath = summary.filePath;
  let cwd = agentCwd ?? null;
  let description = summary.description;
  let argsText: string | null = null;

  if (liveRequest) {
    const detail = liveRequest.detail;
    if (detail && typeof detail === "object") {
      if (typeof detail.command === "string" && detail.command.trim()) {
        command = redactSecrets(detail.command.trim());
      }
      if (typeof detail.filePath === "string" && detail.filePath.trim()) {
        filePath = detail.filePath.trim();
      }
      if (typeof detail.cwd === "string" && detail.cwd.trim()) {
        cwd = detail.cwd.trim();
      }
    }
    if (typeof liveRequest.description === "string" && liveRequest.description.trim()) {
      description = redactSecrets(liveRequest.description.trim());
    }
    if (liveRequest.input !== undefined && liveRequest.input !== null) {
      if (typeof liveRequest.input === "string") {
        const cleaned = redactSecrets(liveRequest.input.trim());
        if (cleaned && cleaned !== command) {
          argsText = cleaned;
        }
      } else if (typeof liveRequest.input === "object") {
        const inputObj = liveRequest.input as Record<string, unknown>;
        if (!cwd && typeof inputObj.cwd === "string" && inputObj.cwd.trim()) {
          cwd = inputObj.cwd.trim();
        }
        if (!command && typeof inputObj.command === "string" && inputObj.command.trim()) {
          command = redactSecrets(inputObj.command.trim());
        }
        if (!filePath) {
          for (const key of ["filePath", "file_path", "path"]) {
            const val = inputObj[key];
            if (typeof val === "string" && val.trim()) {
              filePath = val.trim();
              break;
            }
          }
        }
        try {
          const serialized = redactSecrets(JSON.stringify(inputObj, null, 2));
          if (serialized && serialized !== "{}") {
            argsText = serialized;
          }
        } catch {
          argsText = null;
        }
      }
    }
  }

  const primaryBlock = command ?? argsText ?? description ?? null;
  const totalChars = primaryBlock ? Array.from(primaryBlock).length : 0;
  const isTruncated = totalChars > PREVIEW_CHAR_LIMIT;
  const previewText =
    primaryBlock && isTruncated
      ? `${Array.from(primaryBlock).slice(0, PREVIEW_CHAR_LIMIT).join("")}…`
      : primaryBlock;

  return {
    command,
    filePath,
    cwd,
    argsText,
    description,
    fullText: primaryBlock,
    previewText,
    isTruncated,
    totalChars,
  };
}

export type ExecutePermissionResult =
  | { status: "ok"; stillPending: boolean }
  | { status: "needs_persistent_confirm" }
  | { status: "needs_cross_member_confirm" }
  | { status: "stale_permission" }
  | { status: "requires_open_agent" }
  | { status: "error"; message: string };

export async function executeSafeInPlacePermission(params: {
  hostId: string;
  agentId: string;
  workspaceId: string | null;
  requestId: string;
  action: TriagePermissionAction;
  owner: WorkspaceOwnerMetadata | null;
  actingMemberId: string | null;
  confirmedPersistent?: boolean;
  crossMemberChoice?: CrossMemberChoice | null;
  interrupt?: boolean;
  denyMessage?: string;
  clientResolver?: InPlaceClientResolver;
  assignWorkspace?: InPlaceAssignWorkspaceFn;
}): Promise<ExecutePermissionResult> {
  const persistent = params.action.isPersistent || isPersistentPermissionAction(params.action);
  if (persistent && !params.confirmedPersistent) {
    return { status: "needs_persistent_confirm" };
  }

  if (
    isCrossMemberSessionTarget(params.owner, params.actingMemberId) &&
    !params.crossMemberChoice
  ) {
    return { status: "needs_cross_member_confirm" };
  }

  const resolveClient = params.clientResolver ?? defaultInPlaceClientResolver;
  const doAssign = params.assignWorkspace ?? assignCrossHostWorkspace;

  try {
    const handle = resolveClient(params.hostId).agents.ref(params.agentId);
    const before = await handle.refresh();
    const pendingList = before?.agent?.pendingPermissions ?? [];
    const liveRequest = pendingList.find((req) => req.id === params.requestId) ?? null;

    if (!liveRequest) {
      return { status: "stale_permission" };
    }

    if (!canApprovePermissionInPlace(liveRequest)) {
      return { status: "requires_open_agent" };
    }

    if (
      params.crossMemberChoice === "takeover_and_act" &&
      params.workspaceId &&
      params.actingMemberId
    ) {
      await doAssign(params.hostId, params.workspaceId, params.actingMemberId);
    }

    const response = buildPermissionResponseForAction(liveRequest, params.action, {
      interrupt: params.interrupt,
      denyMessage: params.denyMessage,
    });

    await handle.respondToPermission({
      requestId: params.requestId,
      response,
    });

    const summary = buildTriagePermissionSummary(liveRequest);
    await getTeamCollabHostEntry(params.hostId)
      ?.recordPermissionAudit?.({
        requestId: params.requestId,
        agentId: params.agentId,
        workspaceId: params.workspaceId,
        behavior: params.action.behavior,
        actionLabel: params.action.label,
        isPersistent: persistent,
        actorMemberId: params.actingMemberId,
        deviceReaderId: getDeviceReaderId(),
        crossMemberChoice: params.crossMemberChoice ?? null,
        targetOwnerId: params.owner?.id ?? null,
        targetOwnerName: params.owner?.name ?? null,
        command: summary.command,
        filePath: summary.filePath,
        toolName: liveRequest.name,
      })
      .catch(() => {
        // Non-blocking: audit persistence failure must not fail permission action
      });

    const after = await handle.refresh().catch(() => null);
    if (params.workspaceId) {
      void refreshHostSnapshot(params.hostId, [params.workspaceId]).catch(() => {});
    }
    const stillPending = Boolean(
      after?.agent?.pendingPermissions?.some((req) => req.id === params.requestId),
    );
    return { status: "ok", stillPending };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export type ExecuteReplyResult =
  | { status: "ok" }
  | { status: "empty_text" }
  | { status: "needs_cross_member_confirm" }
  | {
      status: "stale_turn";
      currentLastUserMessageAt: string | null;
      currentActiveTurnId: string | null;
    }
  | { status: "error"; message: string };

export async function executeSafeInPlaceReply(params: {
  hostId: string;
  agentId: string;
  workspaceId: string | null;
  text: string;
  expectedLastUserMessageAt: string | null;
  expectedActiveTurnId: string | null;
  activeTurnBehavior?: "steer" | "queue" | "interrupt";
  owner: WorkspaceOwnerMetadata | null;
  actingMemberId: string | null;
  crossMemberChoice?: CrossMemberChoice | null;
  clientResolver?: InPlaceClientResolver;
  assignWorkspace?: InPlaceAssignWorkspaceFn;
}): Promise<ExecuteReplyResult> {
  const trimmed = params.text.trim();
  if (!trimmed) {
    return { status: "empty_text" };
  }

  if (
    isCrossMemberSessionTarget(params.owner, params.actingMemberId) &&
    !params.crossMemberChoice
  ) {
    return { status: "needs_cross_member_confirm" };
  }

  const resolveClient = params.clientResolver ?? defaultInPlaceClientResolver;
  const doAssign = params.assignWorkspace ?? assignCrossHostWorkspace;

  try {
    const handle = resolveClient(params.hostId).agents.ref(params.agentId);
    const before = await handle.refresh();
    const liveAgent = before?.agent ?? null;
    if (!liveAgent) {
      return { status: "error", message: "Agent session unavailable" };
    }

    const currentLastUserMessageAt = liveAgent.lastUserMessageAt ?? null;
    const currentActiveTurnId = liveAgent.activeTurn?.turnId ?? liveAgent.activeTurn?.id ?? null;

    const userMsgChanged =
      params.expectedLastUserMessageAt !== null
        ? currentLastUserMessageAt !== params.expectedLastUserMessageAt
        : currentLastUserMessageAt !== null;
    const activeTurnChanged =
      params.expectedActiveTurnId !== null
        ? currentActiveTurnId !== params.expectedActiveTurnId
        : currentActiveTurnId !== null && params.activeTurnBehavior === undefined;

    if (userMsgChanged || activeTurnChanged) {
      return {
        status: "stale_turn",
        currentLastUserMessageAt,
        currentActiveTurnId,
      };
    }

    if (
      params.crossMemberChoice === "takeover_and_act" &&
      params.workspaceId &&
      params.actingMemberId
    ) {
      await doAssign(params.hostId, params.workspaceId, params.actingMemberId);
    }

    const sendOptions = params.activeTurnBehavior
      ? { activeTurnBehavior: params.activeTurnBehavior }
      : undefined;
    await handle.send(trimmed, sendOptions);
    return { status: "ok" };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface InPlacePermissionPanelProps {
  hostId: string;
  agentId: string;
  workspaceId: string | null;
  permission: TriagePermissionSummary;
  owner: WorkspaceOwnerMetadata | null;
  actingMemberId: string | null;
  navigation?: PluginHostNavigationActions;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  onCompleted?: () => void;
}

interface PendingPermissionConfirm {
  action: TriagePermissionAction;
  interrupt?: boolean;
  needsPersistent: boolean;
  needsCrossMember: boolean;
}

export const InPlacePermissionPanel = memo(function InPlacePermissionPanel({
  hostId,
  agentId,
  workspaceId,
  permission,
  owner,
  actingMemberId,
  navigation,
  theme,
  layout,
  onCompleted,
}: InPlacePermissionPanelProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);

  const [liveRequest, setLiveRequest] = useState<PermissionRequestLike | null>(null);
  const [agentCwd, setAgentCwd] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingPermissionConfirm | null>(null);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);

  useEffect(() => {
    setExpanded(false);
    setPendingConfirm(null);
    setInlineNotice(null);
    setLiveRequest(null);

    if (!permission.canApproveInPlace) {
      return;
    }

    let cancelled = false;
    try {
      const handle = defaultInPlaceClientResolver(hostId).agents.ref(agentId);
      void handle
        .refresh()
        .then((res) => {
          if (cancelled || !res?.agent) return;
          setAgentCwd(res.agent.cwd ?? null);
          const matched =
            res.agent.pendingPermissions?.find((req) => req.id === permission.requestId) ?? null;
          setLiveRequest(matched);
        })
        .catch(() => {});
    } catch {
      // Fall back to summary fields if host client is temporarily unavailable
    }

    return () => {
      cancelled = true;
    };
  }, [agentId, hostId, permission.canApproveInPlace, permission.requestId]);

  const inspection = useMemo(
    () => extractPermissionInspectionDetails(permission, liveRequest, agentCwd),
    [agentCwd, liveRequest, permission],
  );

  const handleOpenAgent = useCallback(() => {
    openAgentWithHistory(navigation, { agentId, serverId: hostId });
  }, [agentId, hostId, navigation]);

  const runAction = useCallback(
    async (
      action: TriagePermissionAction,
      opts?: {
        interrupt?: boolean;
        confirmedPersistent?: boolean;
        crossMemberChoice?: CrossMemberChoice | null;
      },
    ) => {
      if (busyActionId !== null) return;
      setInlineNotice(null);

      const persistent = action.isPersistent || isPersistentPermissionAction(action);
      const crossMember = isCrossMemberSessionTarget(owner, actingMemberId);
      const needsPersistent = persistent && !opts?.confirmedPersistent;
      const needsCrossMember = crossMember && !opts?.crossMemberChoice;

      if (needsPersistent || needsCrossMember) {
        setPendingConfirm({
          action,
          interrupt: opts?.interrupt,
          needsPersistent,
          needsCrossMember,
        });
        return;
      }

      setPendingConfirm(null);
      setBusyActionId(opts?.interrupt ? `${action.id}:interrupt` : action.id);
      try {
        const res = await executeSafeInPlacePermission({
          hostId,
          agentId,
          workspaceId,
          requestId: permission.requestId,
          action,
          owner,
          actingMemberId,
          confirmedPersistent: opts?.confirmedPersistent,
          crossMemberChoice: opts?.crossMemberChoice,
          interrupt: opts?.interrupt,
        });

        if (res.status === "ok") {
          toast.show(
            action.behavior === "allow" ? t("inPlace.toastApproved") : t("inPlace.toastDenied"),
            { variant: "success" },
          );
          onCompleted?.();
        } else if (res.status === "stale_permission") {
          setInlineNotice(t("inPlace.permissionStaleNotice"));
          onCompleted?.();
        } else if (res.status === "requires_open_agent") {
          handleOpenAgent();
        } else if (res.status === "error") {
          setInlineNotice(t("inPlace.actionFailed", { error: res.message }));
        }
      } finally {
        setBusyActionId(null);
      }
    },
    [
      actingMemberId,
      agentId,
      busyActionId,
      handleOpenAgent,
      hostId,
      onCompleted,
      owner,
      permission.requestId,
      t,
      toast,
      workspaceId,
    ],
  );

  // Plan and question permissions jump directly to the full agent session
  if (
    !permission.canApproveInPlace ||
    permission.kind === "plan" ||
    permission.kind === "question"
  ) {
    const promptCopy =
      permission.kind === "plan" ? t("inPlace.planJumpHint") : t("inPlace.questionJumpHint");
    return (
      <View
        style={[
          styles.panel,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <Icon
            name={permission.kind === "plan" ? "FileText" : "MessageSquare"}
            size={14}
            color={theme.colors.statusWarning}
          />
          <Text numberOfLines={1} style={[styles.headerTitle, { color: theme.colors.foreground }]}>
            {permission.title || permission.name}
          </Text>
        </View>
        <Text style={[styles.mutedBody, { color: theme.colors.foregroundMuted }]}>
          {promptCopy}
        </Text>
        <View style={styles.actionsRow}>
          <ActionButton
            label={t("inPlace.openAgentSessionAction")}
            icon="ExternalLink"
            variant="primary"
            compactSize
            theme={theme}
            compactLayout={layout.compact}
            onPress={handleOpenAgent}
          />
        </View>
      </View>
    );
  }

  const canTakeover = Boolean(actingMemberId && workspaceId);
  const denyAction = permission.actions.find((a) => a.behavior === "deny") ?? null;

  return (
    <View
      style={[
        styles.panel,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <Icon name="ShieldAlert" size={14} color={theme.colors.statusWarning} />
        <Text numberOfLines={1} style={[styles.headerTitle, { color: theme.colors.foreground }]}>
          {permission.title || permission.name}
        </Text>
        <StatusTag
          label={permission.name}
          mono
          tone="warning"
          platform={layout.platform}
          theme={theme}
        />
      </View>

      {inspection.filePath ? (
        <View style={styles.metaField}>
          <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
            {t("inPlace.filePathLabel")}
          </Text>
          <Text style={[styles.monoValue, { color: theme.colors.foreground, fontFamily: mono }]}>
            {inspection.filePath}
          </Text>
        </View>
      ) : null}

      {inspection.cwd ? (
        <View style={styles.metaField}>
          <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
            {t("inPlace.cwdLabel")}
          </Text>
          <Text
            style={[styles.monoValue, { color: theme.colors.foregroundMuted, fontFamily: mono }]}
          >
            {inspection.cwd}
          </Text>
        </View>
      ) : null}

      {inspection.previewText ? (
        <View
          style={[
            styles.codeBox,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={[styles.codeText, { color: theme.colors.foreground, fontFamily: mono }]}>
            {expanded ? inspection.fullText : inspection.previewText}
          </Text>
          {inspection.isTruncated ? (
            <View style={styles.truncateFooter}>
              <Text style={[styles.truncateNote, { color: theme.colors.foregroundMuted }]}>
                {expanded
                  ? t("inPlace.fullCharsShown", { count: inspection.totalChars })
                  : t("inPlace.truncatedCharsNote", {
                      shown: PREVIEW_CHAR_LIMIT,
                      total: inspection.totalChars,
                    })}
              </Text>
              <ActionButton
                label={expanded ? t("inPlace.collapseFullAction") : t("inPlace.expandFullAction")}
                variant="ghost"
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => setExpanded((v) => !v)}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {inlineNotice ? (
        <Text style={[styles.errorText, { color: theme.colors.statusWarning }]}>
          {inlineNotice}
        </Text>
      ) : null}

      {pendingConfirm ? (
        <View
          style={[
            styles.confirmBox,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusWarning,
            },
          ]}
        >
          <View style={styles.confirmHeader}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
            <Text style={[styles.confirmText, { color: theme.colors.foreground }]}>
              {pendingConfirm.needsCrossMember
                ? t("inPlace.crossMemberConfirmPrompt", {
                    owner: owner?.name || owner?.id || "",
                    id: owner?.id || "",
                  })
                : t("inPlace.persistentConfirmPrompt", { label: pendingConfirm.action.label })}
            </Text>
          </View>
          {pendingConfirm.needsCrossMember && pendingConfirm.needsPersistent ? (
            <Text style={[styles.mutedBody, { color: theme.colors.statusWarning }]}>
              {t("inPlace.persistentConfirmPrompt", { label: pendingConfirm.action.label })}
            </Text>
          ) : null}

          <View style={styles.actionsRow}>
            {pendingConfirm.needsCrossMember ? (
              <>
                <ActionButton
                  label={t("inPlace.actOnlyAction")}
                  variant="secondary"
                  compactSize
                  disabled={busyActionId !== null}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() =>
                    void runAction(pendingConfirm.action, {
                      interrupt: pendingConfirm.interrupt,
                      confirmedPersistent: true,
                      crossMemberChoice: "act_only",
                    })
                  }
                />
                {canTakeover ? (
                  <ActionButton
                    label={t("inPlace.takeoverAndActAction")}
                    variant="primary"
                    compactSize
                    disabled={busyActionId !== null}
                    theme={theme}
                    compactLayout={layout.compact}
                    onPress={() =>
                      void runAction(pendingConfirm.action, {
                        interrupt: pendingConfirm.interrupt,
                        confirmedPersistent: true,
                        crossMemberChoice: "takeover_and_act",
                      })
                    }
                  />
                ) : null}
              </>
            ) : (
              <ActionButton
                label={t("inPlace.confirmPersistentAction")}
                variant="primary"
                compactSize
                disabled={busyActionId !== null}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() =>
                  void runAction(pendingConfirm.action, {
                    interrupt: pendingConfirm.interrupt,
                    confirmedPersistent: true,
                    crossMemberChoice: null,
                  })
                }
              />
            )}
            <ActionButton
              label={t("inPlace.cancelAction")}
              variant="ghost"
              compactSize
              disabled={busyActionId !== null}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => setPendingConfirm(null)}
            />
          </View>
        </View>
      ) : (
        <View style={styles.actionsRow}>
          {permission.actions.map((act) => {
            let btnVariant: "primary" | "secondary" | "outline" = "outline";
            if (act.behavior === "allow" && !act.isPersistent) {
              btnVariant = "primary";
            } else if (act.behavior === "allow" && act.isPersistent) {
              btnVariant = "secondary";
            }
            const isBusy = busyActionId === act.id;
            return (
              <ActionButton
                key={act.id}
                label={isBusy ? t("inPlace.submittingAction") : act.label}
                variant={btnVariant}
                compactSize
                disabled={busyActionId !== null}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => void runAction(act)}
              />
            );
          })}
          {denyAction && permission.kind === "tool" ? (
            <ActionButton
              label={
                busyActionId === `${denyAction.id}:interrupt`
                  ? t("inPlace.submittingAction")
                  : t("inPlace.denyAndInterruptAction")
              }
              variant="outline"
              compactSize
              disabled={busyActionId !== null}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => void runAction(denyAction, { interrupt: true })}
            />
          ) : null}
        </View>
      )}
    </View>
  );
});

export interface InPlaceQuickReplyPanelProps {
  hostId: string;
  agentId: string;
  workspaceId: string | null;
  status: TriageAgentStatus;
  nudgeKind: TurnNudgeKind | null;
  nudgeQuote: string | null;
  expectedLastUserMessageAt: string | null;
  expectedActiveTurnId: string | null;
  owner: WorkspaceOwnerMetadata | null;
  actingMemberId: string | null;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  onSent?: () => void;
}

interface PendingReplyConfirm {
  text: string;
  behavior?: "steer" | "queue";
}

export const InPlaceQuickReplyPanel = memo(function InPlaceQuickReplyPanel({
  hostId,
  agentId,
  workspaceId,
  status,
  nudgeKind,
  nudgeQuote,
  expectedLastUserMessageAt,
  expectedActiveTurnId,
  owner,
  actingMemberId,
  theme,
  layout,
  onSent,
}: InPlaceQuickReplyPanelProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();

  const [inputExpanded, setInputExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [turnBehavior, setTurnBehavior] = useState<"steer" | "queue">("steer");
  const [sending, setSending] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingReplyConfirm | null>(null);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const imeComposingRef = useRef(false);

  useEffect(() => {
    setPendingConfirm(null);
    setInlineNotice(null);
  }, [agentId, hostId, expectedLastUserMessageAt, expectedActiveTurnId]);

  const isRunning = status === "running" || status === "initializing";
  const canTakeover = Boolean(actingMemberId && workspaceId);

  const performSend = useCallback(
    async (
      rawText: string,
      opts?: {
        behavior?: "steer" | "queue";
        crossMemberChoice?: CrossMemberChoice | null;
      },
    ) => {
      if (sending) return;
      const trimmed = rawText.trim();
      if (!trimmed) return;

      setInlineNotice(null);
      if (isCrossMemberSessionTarget(owner, actingMemberId) && !opts?.crossMemberChoice) {
        setPendingConfirm({ text: trimmed, behavior: opts?.behavior });
        return;
      }

      setPendingConfirm(null);
      setSending(true);
      try {
        const res = await executeSafeInPlaceReply({
          hostId,
          agentId,
          workspaceId,
          text: trimmed,
          expectedLastUserMessageAt,
          expectedActiveTurnId,
          activeTurnBehavior: isRunning ? (opts?.behavior ?? turnBehavior) : undefined,
          owner,
          actingMemberId,
          crossMemberChoice: opts?.crossMemberChoice,
        });

        if (res.status === "ok") {
          setDraft("");
          setInputExpanded(false);
          toast.show(t("inPlace.toastReplySent"), { variant: "success" });
          onSent?.();
        } else if (res.status === "stale_turn") {
          setInlineNotice(t("inPlace.staleTurnNotice"));
          onSent?.();
        } else if (res.status === "error") {
          setInlineNotice(t("inPlace.actionFailed", { error: res.message }));
        }
      } finally {
        setSending(false);
      }
    },
    [
      actingMemberId,
      agentId,
      expectedActiveTurnId,
      expectedLastUserMessageAt,
      hostId,
      isRunning,
      onSent,
      owner,
      sending,
      t,
      toast,
      turnBehavior,
      workspaceId,
    ],
  );

  const handleKeyPress = useCallback(
    (e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      const nativeEvt = e.nativeEvent as TextInputKeyPressEventData & { isComposing?: boolean };
      if (nativeEvt.isComposing || imeComposingRef.current) {
        return;
      }
      if (nativeEvt.key === "Enter" && draft.trim()) {
        void performSend(draft);
      }
    },
    [draft, performSend],
  );

  return (
    <View
      style={[
        styles.panel,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {nudgeKind && nudgeQuote ? (
        <View
          style={[
            styles.quoteBox,
            {
              backgroundColor: theme.colors.surface0,
              borderLeftColor: theme.colors.accent,
            },
          ]}
        >
          <Text style={[styles.quoteText, { color: theme.colors.foregroundMuted }]}>
            “{nudgeQuote}”
          </Text>
        </View>
      ) : null}

      {nudgeKind ? (
        <View style={styles.actionsRow}>
          <ActionButton
            label={t("inPlace.quickContinueAction")}
            icon="Play"
            variant="primary"
            compactSize
            disabled={sending}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => void performSend(t("inPlace.quickContinuePayload"))}
          />
          <ActionButton
            label={t("inPlace.quickPauseAction")}
            variant="outline"
            compactSize
            disabled={sending}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => void performSend(t("inPlace.quickPausePayload"))}
          />
          <ActionButton
            label={inputExpanded ? t("inPlace.hideInputAction") : t("inPlace.customReplyAction")}
            variant="ghost"
            compactSize
            disabled={sending}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => setInputExpanded((v) => !v)}
          />
        </View>
      ) : (
        <View style={styles.actionsRow}>
          <ActionButton
            label={inputExpanded ? t("inPlace.hideInputAction") : t("inPlace.inlineReplyAction")}
            icon="MessageSquare"
            variant="secondary"
            compactSize
            disabled={sending}
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => setInputExpanded((v) => !v)}
          />
        </View>
      )}

      {inputExpanded ? (
        <View style={styles.replyComposer}>
          {isRunning ? (
            <View style={styles.behaviorRow}>
              <Text style={[styles.metaLabel, { color: theme.colors.foregroundMuted }]}>
                {t("inPlace.runningBehaviorLabel")}
              </Text>
              <ActionButton
                label={t("inPlace.behaviorSteer")}
                variant={turnBehavior === "steer" ? "secondary" : "ghost"}
                compactSize
                disabled={sending}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => setTurnBehavior("steer")}
              />
              <ActionButton
                label={t("inPlace.behaviorQueue")}
                variant={turnBehavior === "queue" ? "secondary" : "ghost"}
                compactSize
                disabled={sending}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() => setTurnBehavior("queue")}
              />
            </View>
          ) : null}

          <View style={styles.inputRow}>
            <TextInput
              value={draft}
              onChangeText={setDraft}
              editable={!sending}
              placeholder={t("inPlace.replyPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              onKeyPress={handleKeyPress}
              onSubmitEditing={() => {
                if (!imeComposingRef.current && draft.trim()) {
                  void performSend(draft);
                }
              }}
              {...(Platform.OS === "web"
                ? ({
                    onCompositionStart: () => {
                      imeComposingRef.current = true;
                    },
                    onCompositionEnd: () => {
                      imeComposingRef.current = false;
                    },
                  } as object)
                : {})}
              style={[
                styles.replyInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <ActionButton
              label={sending ? t("inPlace.sendingAction") : t("inPlace.sendReplyAction")}
              variant="primary"
              compactSize
              disabled={sending || !draft.trim()}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => void performSend(draft)}
            />
          </View>
        </View>
      ) : null}

      {inlineNotice ? (
        <Text style={[styles.errorText, { color: theme.colors.statusWarning }]}>
          {inlineNotice}
        </Text>
      ) : null}

      {pendingConfirm ? (
        <View
          style={[
            styles.confirmBox,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusWarning,
            },
          ]}
        >
          <View style={styles.confirmHeader}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
            <Text style={[styles.confirmText, { color: theme.colors.foreground }]}>
              {t("inPlace.crossMemberReplyConfirmPrompt", {
                owner: owner?.name || owner?.id || "",
                id: owner?.id || "",
              })}
            </Text>
          </View>
          <View style={styles.actionsRow}>
            <ActionButton
              label={t("inPlace.actOnlyAction")}
              variant="secondary"
              compactSize
              disabled={sending}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() =>
                void performSend(pendingConfirm.text, {
                  behavior: pendingConfirm.behavior,
                  crossMemberChoice: "act_only",
                })
              }
            />
            {canTakeover ? (
              <ActionButton
                label={t("inPlace.takeoverAndActAction")}
                variant="primary"
                compactSize
                disabled={sending}
                theme={theme}
                compactLayout={layout.compact}
                onPress={() =>
                  void performSend(pendingConfirm.text, {
                    behavior: pendingConfirm.behavior,
                    crossMemberChoice: "takeover_and_act",
                  })
                }
              />
            ) : null}
            <ActionButton
              label={t("inPlace.cancelAction")}
              variant="ghost"
              compactSize
              disabled={sending}
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => setPendingConfirm(null)}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  panel: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  headerTitle: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  metaField: {
    gap: 2,
  },
  metaLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  monoValue: {
    fontSize: 12,
  },
  codeBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  codeText: {
    fontSize: 12,
    lineHeight: 18,
  },
  truncateFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  truncateNote: {
    fontSize: 11,
  },
  mutedBody: {
    fontSize: 12,
    lineHeight: 18,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 18,
  },
  confirmBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  confirmHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  confirmText: {
    fontSize: 12,
    lineHeight: 18,
    flex: 1,
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  quoteBox: {
    borderLeftWidth: 2,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  quoteText: {
    fontSize: 12,
    lineHeight: 18,
  },
  replyComposer: {
    gap: 8,
  },
  behaviorRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  replyInput: {
    flex: 1,
    minHeight: 34,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    fontSize: 13,
  },
});
