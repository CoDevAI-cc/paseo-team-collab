import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useComposers, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import type {
  BotAttachmentRole,
  BotDelegationRecord,
  BotDelegationStatus,
  BotReviewVerdict,
  BotRuntimeSummary,
  TeamCollabAgentBotsGetOutput,
} from "../shared/contracts.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import { pickReadableForeground } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import {
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  openHostBotWorkbench,
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { useDefaultMemberId } from "./web.js";

function resolveBotStatusLabel(
  summary: BotRuntimeSummary,
  t: (
    key:
      | "bots.statusWaitingPermission"
      | "bots.statusNeedsInput"
      | "bots.statusBlockedByCallee"
      | "bots.statusDelegationWaiting"
      | "bots.statusError"
      | "bots.statusDelegated"
      | "bots.statusRunning"
      | "bots.statusUnreadCount"
      | "bots.statusUnread"
      | "bots.statusPaused"
      | "bots.statusIdle",
    params?: Record<string, string | number>,
  ) => string,
): string {
  if (summary.status === "waiting_permission") return t("bots.statusWaitingPermission");
  if (summary.status === "needs_input") return t("bots.statusNeedsInput");
  if (summary.status === "error") return t("bots.statusError");
  if (summary.status === "running") {
    return (summary.delegatedRunningCount ?? 0) > 0
      ? t("bots.statusDelegated")
      : t("bots.statusRunning");
  }
  if ((summary.blockedByCalleeCount ?? 0) > 0) return t("bots.statusBlockedByCallee");
  if (summary.status === "delegation_waiting") return t("bots.statusDelegationWaiting");
  if (summary.status === "unread") {
    return summary.unreadCount > 1
      ? t("bots.statusUnreadCount", { count: summary.unreadCount })
      : t("bots.statusUnread");
  }
  if (summary.status === "paused") return t("bots.statusPaused");
  return t("bots.statusIdle");
}

function resolveDelegationBadgeStyle(
  status: BotDelegationStatus,
  theme: PluginTheme,
  t: (
    key:
      | "bots.delegationStatusRunning"
      | "bots.delegationStatusWaitingPermission"
      | "bots.delegationStatusNeedsInput"
      | "bots.delegationStatusCompleted"
      | "bots.delegationStatusFailed"
      | "bots.delegationStatusCanceled",
  ) => string,
): { label: string; color: string; requiresUserAction: boolean } {
  if (status === "waiting_permission") {
    return {
      label: t("bots.delegationStatusWaitingPermission"),
      color: theme.colors.statusWarning,
      requiresUserAction: true,
    };
  }
  if (status === "needs_input") {
    return {
      label: t("bots.delegationStatusNeedsInput"),
      color: theme.colors.statusWarning,
      requiresUserAction: true,
    };
  }
  if (status === "completed") {
    return {
      label: t("bots.delegationStatusCompleted"),
      color: theme.colors.statusSuccess,
      requiresUserAction: false,
    };
  }
  if (status === "failed") {
    return {
      label: t("bots.delegationStatusFailed"),
      color: theme.colors.statusDanger,
      requiresUserAction: false,
    };
  }
  if (status === "canceled") {
    return {
      label: t("bots.delegationStatusCanceled"),
      color: theme.colors.foregroundMuted,
      requiresUserAction: false,
    };
  }
  return {
    label: t("bots.delegationStatusRunning"),
    color: theme.colors.accent,
    requiresUserAction: false,
  };
}

function resolveVerdictBadgeStyle(
  verdict: BotReviewVerdict,
  theme: PluginTheme,
  t: (key: "bots.verdictApprove" | "bots.verdictRevise" | "bots.verdictEscalate") => string,
): { label: string; color: string } {
  if (verdict === "approve") {
    return { label: t("bots.verdictApprove"), color: theme.colors.statusSuccess };
  }
  if (verdict === "revise") {
    return { label: t("bots.verdictRevise"), color: theme.colors.statusWarning };
  }
  return { label: t("bots.verdictEscalate"), color: theme.colors.statusDanger };
}

export function AgentBotsPanel({ theme, host, params, layout }: PluginAgentPanelProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const hosts = useTeamCollabHosts();
  const [actorMemberId] = useDefaultMemberId();
  const isCompact = Boolean(layout?.compact || (layout?.platform && layout.platform !== "web"));

  const agentId = params.agentId;
  const composers = useComposers({ agentId });

  const targetHostId = host?.id?.trim() || "";
  const hostEntry = useMemo(() => {
    if (targetHostId) {
      return (
        getTeamCollabHostEntry(targetHostId) ?? hosts.find((h) => h.hostId === targetHostId) ?? null
      );
    }
    if (hosts.length === 1 && !hosts[0]?.hostId) {
      return hosts[0] ?? null;
    }
    return null;
  }, [hosts, targetHostId]);
  const hostEntryRef = useRef(hostEntry);
  hostEntryRef.current = hostEntry;
  const resolvedHostId = hostEntry?.hostId ?? "";
  const hasRpc = Boolean(hostEntry?.getAgentBots && hostEntry?.setAgentBots);

  const [data, setData] = useState<TeamCollabAgentBotsGetOutput | null>(null);
  const [loading, setLoading] = useState(true);
  const [mutatingBotId, setMutatingBotId] = useState<string | null>(null);
  const [openMoreBotId, setOpenMoreBotId] = useState<string | null>(null);
  const [deferredBgReload, setDeferredBgReload] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const prevPendingReloadRef = useRef(false);
  const targetKey = `${resolvedHostId}:${agentId}:${actorMemberId ?? ""}`;
  const loadedTargetKeyRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => subscribeTeamBotsChanged(() => setRefreshTick((n) => n + 1)), []);

  const loadData = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const getAgentBots = hostEntryRef.current?.getAgentBots;
    if (!hostEntryRef.current || !hasRpc || !agentId || typeof getAgentBots !== "function") {
      if (seq === loadSeqRef.current && mountedRef.current) {
        setLoading(false);
      }
      return;
    }
    try {
      const next = await getAgentBots({
        agentId,
        actorMemberId: actorMemberId ?? undefined,
      });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      loadedTargetKeyRef.current = targetKey;
      if (prevPendingReloadRef.current && !next.pendingReload) {
        setDeferredBgReload(false);
      }
      prevPendingReloadRef.current = Boolean(next.pendingReload);
      setData((prev) => (prev && deepJsonEqual(prev, next) ? prev : next));
    } catch {
      // Ignore transient RPC read failures
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [resolvedHostId, hasRpc, agentId, actorMemberId, targetKey]);

  useEffect(() => {
    setOpenMoreBotId(null);
  }, [agentId]);

  useEffect(() => {
    if (loadedTargetKeyRef.current !== targetKey) {
      prevPendingReloadRef.current = false;
      setDeferredBgReload(false);
      setData(null);
      setLoading(true);
    }
    void loadData();
    const timer = setInterval(() => {
      void loadData();
    }, 5_000);
    return () => clearInterval(timer);
  }, [loadData, refreshTick, targetKey]);

  const handleSetBots = async (
    botId: string,
    nextIds: string[],
    nextRoles?: Record<string, BotAttachmentRole>,
    forceReload = false,
  ) => {
    const setAgentBots = hostEntryRef.current?.setAgentBots;
    if (!setAgentBots || mutatingBotId) return;
    setMutatingBotId(botId);
    try {
      const res = await setAgentBots({
        agentId,
        botIds: nextIds,
        ...(nextRoles ? { botRoles: nextRoles } : {}),
        ...(forceReload ? { forceReload: true } : {}),
        actorMemberId: actorMemberId ?? undefined,
      });
      if (!res.ok) {
        toast.error(t("bots.toastError", { error: res.reloadStatus || "not_found" }));
        await loadData();
        return;
      }
      if (res.reloadStatus === "deferred_background_tasks") {
        setDeferredBgReload(true);
        toast.show(t("bots.composerDeferredBgToast"), { variant: "info" });
      } else {
        setDeferredBgReload(false);
        if (res.reloadStatus === "reloaded") {
          toast.show(t("bots.composerReloadedToast"), { variant: "success" });
        } else if (res.reloadStatus === "deferred_until_turn_end") {
          toast.show(t("bots.composerDeferredToast"), { variant: "success" });
        }
      }
      notifyTeamBotsChanged();
      await loadData();
    } catch (error) {
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setMutatingBotId(null);
    }
  };

  const handleOpenBot = (botId: string, threadId?: string, botName?: string) => {
    const cleanName = botName?.trim() || undefined;
    openHostBotWorkbench({
      hostId: resolvedHostId || targetHostId,
      botId,
      ...(cleanName ? { botName: cleanName } : {}),
      ...(threadId ? { threadId } : {}),
      ...(actorMemberId ? { actorMemberId } : {}),
    });
  };

  const handleMentionBot = (summary: BotRuntimeSummary) => {
    const targetComposer = composers[0];
    if (!targetComposer) return;
    targetComposer.insertText(`@${summary.bot.shortName || summary.bot.name} `);
    void targetComposer.focus().catch(() => {});
  };

  if (loading && !data) {
    return (
      <View style={[styles.centerBox, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  }

  const attachedBots = data?.attachedBots ?? [];
  const attachedBotRoles = data?.attachedBotRoles ?? {};
  const showDeferredBgReload = deferredBgReload || Boolean(data?.pendingReload);
  const attachedIdSet = new Set(data?.attachedBotIds ?? []);
  const unattachedBots = (data?.availableBots ?? []).filter((b) => !attachedIdSet.has(b.bot.id));
  const delegations: BotDelegationRecord[] = data?.delegations ?? [];

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}
      contentContainerStyle={styles.content}
    >
      {data && data.ownerClaimed === false ? (
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
          ]}
        >
          <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.agentPanelUnclaimedHint")}
          </Text>
        </View>
      ) : null}

      {showDeferredBgReload ? (
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.accent },
          ]}
        >
          <Text style={[styles.emptyText, { color: theme.colors.foreground }]}>
            {t("bots.composerDeferredBgToast")}
          </Text>
          <View style={styles.actionsRow}>
            <Pressable
              accessibilityRole="button"
              disabled={Boolean(mutatingBotId)}
              hitSlop={isCompact ? 4 : undefined}
              onPress={() =>
                void handleSetBots(
                  "__force_reload__",
                  data?.attachedBotIds ?? [],
                  attachedBotRoles,
                  true,
                )
              }
              style={[
                styles.pillBtn,
                isCompact && styles.compactTouchBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.accent,
                  opacity: mutatingBotId ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[styles.pillBtnText, { color: theme.colors.accent }]}>
                {t("bots.agentPanelForceReloadAction")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <View style={styles.sectionHeader}>
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          {t("bots.agentPanelAttachedTitle", { count: attachedBots.length })}
        </Text>
      </View>

      {attachedBots.length === 0 ? (
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.agentPanelEmptyAttached")}
          </Text>
        </View>
      ) : (
        <View style={styles.stack}>
          {attachedBots.map((item) => {
            const anyBusy = Boolean(mutatingBotId);
            const statusLabel = resolveBotStatusLabel(item, t);
            const role: BotAttachmentRole =
              attachedBotRoles[item.bot.id] ?? item.bot.defaultAttachmentRole ?? "collaborator";
            const nextRole: BotAttachmentRole = role === "approver" ? "collaborator" : "approver";
            const roleLabel =
              role === "approver" ? t("bots.roleApprover") : t("bots.roleCollaborator");
            const moreOpen = openMoreBotId === item.bot.id;
            const hasComposer = Boolean(composers[0]);
            const renderRoleBtn = () => (
              <Pressable
                accessibilityRole="button"
                disabled={Boolean(mutatingBotId)}
                hitSlop={isCompact ? 4 : undefined}
                onPress={() => {
                  setOpenMoreBotId(null);
                  void handleSetBots(item.bot.id, data?.attachedBotIds ?? [], {
                    ...attachedBotRoles,
                    [item.bot.id]: nextRole,
                  });
                }}
                style={[
                  styles.pillBtn,
                  isCompact && styles.compactTouchBtn,
                  {
                    backgroundColor:
                      role === "approver" ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor: role === "approver" ? theme.colors.accent : theme.colors.border,
                    opacity: anyBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.pillBtnText,
                    {
                      color:
                        role === "approver" ? theme.colors.accent : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  {role === "approver"
                    ? t("bots.roleSetCollaboratorAction")
                    : t("bots.roleSetApproverAction")}
                </Text>
              </Pressable>
            );
            const renderMentionBtn = () => (
              <Pressable
                accessibilityRole="button"
                hitSlop={isCompact ? 4 : undefined}
                onPress={() => {
                  setOpenMoreBotId(null);
                  handleMentionBot(item);
                }}
                style={[
                  styles.pillBtn,
                  isCompact && styles.compactTouchBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.pillBtnText, { color: theme.colors.foreground }]}>
                  {t("bots.mentionAction")}
                </Text>
              </Pressable>
            );
            const renderOpenWorkbenchBtn = () => (
              <Pressable
                accessibilityRole="button"
                hitSlop={isCompact ? 4 : undefined}
                onPress={() => {
                  setOpenMoreBotId(null);
                  handleOpenBot(item.bot.id, undefined, item.bot.name);
                }}
                style={[
                  styles.pillBtn,
                  isCompact && styles.compactTouchBtn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Text style={[styles.pillBtnText, { color: theme.colors.foreground }]}>
                  {t("bots.menuOpenWorkbench")}
                </Text>
              </Pressable>
            );
            const renderDetachBtn = () => (
              <Pressable
                accessibilityRole="button"
                disabled={Boolean(mutatingBotId)}
                hitSlop={isCompact ? 4 : undefined}
                onPress={() => {
                  setOpenMoreBotId(null);
                  void handleSetBots(
                    item.bot.id,
                    (data?.attachedBotIds ?? []).filter((id) => id !== item.bot.id),
                  );
                }}
                style={[
                  styles.pillBtn,
                  isCompact && styles.compactTouchBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                    opacity: anyBusy ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={[styles.pillBtnText, { color: theme.colors.foregroundMuted }]}>
                  {t("bots.detachAction")}
                </Text>
              </Pressable>
            );
            return (
              <View
                key={item.bot.id}
                style={[
                  styles.card,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <View style={styles.cardTop}>
                  <BotAvatar
                    avatar={item.bot.avatar}
                    avatarDataUri={item.avatarDataUri}
                    size={26}
                    status={item.status}
                    showBadges={false}
                    theme={theme}
                  />
                  <View style={styles.cardMeta}>
                    <Text
                      numberOfLines={1}
                      style={[styles.cardTitle, { color: theme.colors.foreground }]}
                    >
                      {item.bot.name}
                    </Text>
                    <Text style={[styles.cardSub, { color: theme.colors.foregroundMuted }]}>
                      {statusLabel} · {roleLabel}
                    </Text>
                  </View>
                </View>

                {item.bot.description ? (
                  <Text
                    numberOfLines={2}
                    style={[styles.cardDesc, { color: theme.colors.foregroundMuted }]}
                  >
                    {item.bot.description}
                  </Text>
                ) : null}

                <View style={styles.actionsRow}>
                  {isCompact ? (
                    <>
                      {hasComposer ? renderMentionBtn() : renderOpenWorkbenchBtn()}
                      <Pressable
                        testID={`agent-bot-more-${item.bot.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("bots.moreActions")}
                        accessibilityState={{ expanded: moreOpen }}
                        hitSlop={4}
                        onPress={() =>
                          setOpenMoreBotId((prev) => (prev === item.bot.id ? null : item.bot.id))
                        }
                        style={[
                          styles.iconTouchBtn,
                          {
                            backgroundColor: moreOpen
                              ? theme.colors.surface2
                              : theme.colors.surface0,
                            borderColor: moreOpen ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Icon
                          name="MoreHorizontal"
                          size={16}
                          color={moreOpen ? theme.colors.accent : theme.colors.foregroundMuted}
                        />
                      </Pressable>
                    </>
                  ) : (
                    <>
                      {renderRoleBtn()}
                      {hasComposer ? renderMentionBtn() : null}
                      {renderOpenWorkbenchBtn()}
                      {renderDetachBtn()}
                    </>
                  )}
                </View>
                {isCompact && moreOpen ? (
                  <View
                    testID={`agent-bot-menu-${item.bot.id}`}
                    style={[styles.compactMenuRow, { borderTopColor: theme.colors.border }]}
                  >
                    {renderRoleBtn()}
                    {hasComposer ? renderOpenWorkbenchBtn() : null}
                    {renderDetachBtn()}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {unattachedBots.length > 0 ? (
        <>
          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("bots.agentPanelAddTitle")}
            </Text>
          </View>
          <View style={styles.addGrid}>
            {unattachedBots.map((item) => {
              const anyBusy = Boolean(mutatingBotId);
              return (
                <Pressable
                  key={item.bot.id}
                  accessibilityRole="button"
                  disabled={Boolean(mutatingBotId)}
                  hitSlop={isCompact ? 4 : undefined}
                  onPress={() =>
                    void handleSetBots(
                      item.bot.id,
                      [...(data?.attachedBotIds ?? []), item.bot.id],
                      {
                        ...attachedBotRoles,
                        [item.bot.id]: item.bot.defaultAttachmentRole ?? "collaborator",
                      },
                    )
                  }
                  style={[
                    styles.addChip,
                    isCompact && styles.compactTouchBtn,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      opacity: anyBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Icon name="Plus" size={11} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={[styles.addChipText, { color: theme.colors.foreground }]}
                  >
                    {item.bot.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </>
      ) : null}

      <View style={styles.sectionHeader}>
        <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
          {t("bots.agentPanelDelegationsTitle", { count: delegations.length })}
        </Text>
      </View>

      {delegations.length === 0 ? (
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("bots.agentPanelEmptyDelegations")}
          </Text>
        </View>
      ) : (
        <View style={styles.stack}>
          {delegations.map((del) => {
            const badge = resolveDelegationBadgeStyle(del.status, theme, t);
            const verdictBadge = del.verdict
              ? resolveVerdictBadgeStyle(del.verdict, theme, t)
              : null;
            return (
              <View
                key={del.delegationId}
                style={[
                  styles.card,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: badge.requiresUserAction
                      ? theme.colors.statusWarning
                      : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.delegationTop}>
                  <Text
                    numberOfLines={1}
                    style={[styles.cardTitle, { color: theme.colors.foreground }]}
                  >
                    {del.botName}
                  </Text>
                  <View style={styles.delegationBadges}>
                    {verdictBadge ? (
                      <Text style={[styles.delegationStatus, { color: verdictBadge.color }]}>
                        {verdictBadge.label}
                      </Text>
                    ) : null}
                    <Text style={[styles.delegationStatus, { color: badge.color }]}>
                      {badge.label}
                    </Text>
                  </View>
                </View>

                <Text
                  numberOfLines={2}
                  style={[styles.cardDesc, { color: theme.colors.foreground }]}
                >
                  {del.taskSummary}
                </Text>

                {del.resultSummary ? (
                  <Text
                    numberOfLines={4}
                    style={[styles.resultPreview, { color: theme.colors.foregroundMuted }]}
                  >
                    {del.resultSummary}
                  </Text>
                ) : null}

                <View style={styles.actionsRow}>
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={isCompact ? 4 : undefined}
                    onPress={() => handleOpenBot(del.botId, del.botThreadId, del.botName)}
                    style={[
                      styles.pillBtn,
                      isCompact && styles.compactTouchBtn,
                      {
                        backgroundColor: badge.requiresUserAction
                          ? theme.colors.statusWarning
                          : theme.colors.surface0,
                        borderColor: badge.requiresUserAction
                          ? theme.colors.statusWarning
                          : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.pillBtnText,
                        {
                          color: badge.requiresUserAction
                            ? pickReadableForeground(theme.colors.statusWarning)
                            : theme.colors.foreground,
                        },
                      ]}
                    >
                      {badge.requiresUserAction
                        ? t("bots.delegationRespondAction")
                        : t("bots.delegationViewThreadAction")}
                    </Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  centerBox: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  content: {
    padding: 12,
    gap: 10,
  },
  sectionHeader: {
    marginTop: 4,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "700",
  },
  emptyCard: {
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  emptyText: {
    fontSize: 11,
  },
  stack: {
    gap: 8,
  },
  card: {
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    gap: 6,
  },
  cardTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  cardMeta: {
    flex: 1,
    minWidth: 0,
  },
  cardTitle: {
    fontSize: 12,
    fontWeight: "600",
    flexShrink: 1,
  },
  cardSub: {
    fontSize: 10,
  },
  cardDesc: {
    fontSize: 11,
  },
  resultPreview: {
    fontSize: 11,
  },
  delegationTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  delegationBadges: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  delegationStatus: {
    fontSize: 10,
    fontWeight: "700",
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
  },
  pillBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  pillBtnText: {
    fontSize: 10,
    fontWeight: "600",
  },
  addGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  addChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    maxWidth: 180,
  },
  addChipText: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 1,
  },
  compactTouchBtn: {
    minHeight: 36,
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  iconTouchBtn: {
    width: 36,
    height: 36,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  compactMenuRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
