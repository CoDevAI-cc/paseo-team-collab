import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  isBotFrontstageVisible,
  isManagedBotMetadata,
  normalizeAttachedBotRoles,
  parseAttachedBotIdsMetadata,
  parseAttachedBotRolesMetadata,
  TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY,
  TEAM_COLLAB_ATTACHED_BOTS_META_KEY,
  TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY,
  type BotAttachmentRole,
  type BotRuntimeSummary,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import {
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { useDefaultMemberId } from "./web.js";

function makeSyncNonce(): string {
  return `ab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function AgentBotComposerItem({ theme, host, layout }: PluginComposerItemProps) {
  const composer = useComposer();
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();
  const hosts = useTeamCollabHosts();
  const [actorMemberId] = useDefaultMemberId();
  const isCompact = Boolean(layout?.compact || (layout?.platform && layout.platform !== "web"));

  const [modalOpen, setModalOpen] = useState(false);
  const [openMoreBotId, setOpenMoreBotId] = useState<string | null>(null);
  const [availableBots, setAvailableBots] = useState<BotRuntimeSummary[]>([]);
  const [loadingBots, setLoadingBots] = useState(false);
  const [savingBotId, setSavingBotId] = useState<string | null>(null);
  const [optimisticState, setOptimisticState] = useState<{
    ids: string[];
    roles: Record<string, BotAttachmentRole>;
  } | null>(null);

  const isBotSession = isManagedBotMetadata(composer.agent.metadata);
  const metadataAttachedIds = useMemo(
    () => parseAttachedBotIdsMetadata(composer.agent.metadata) ?? [],
    [composer.agent.metadata],
  );
  const metadataAttachedRoles = useMemo(
    () => parseAttachedBotRolesMetadata(composer.agent.metadata),
    [composer.agent.metadata],
  );
  const attachedIds = optimisticState?.ids ?? metadataAttachedIds;
  const attachedRoles = optimisticState?.roles ?? metadataAttachedRoles;

  useEffect(() => {
    setOptimisticState(null);
  }, [composer.agent.metadata]);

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
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadAvailableBots = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const listBots = hostEntryRef.current?.listBots;
    if (!hostEntryRef.current || typeof listBots !== "function") {
      setAvailableBots([]);
      setLoadingBots(false);
      return;
    }
    setLoadingBots(true);
    try {
      const res = await listBots({ actorMemberId: actorMemberId ?? undefined });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setAvailableBots((res.bots ?? []).filter(isBotFrontstageVisible));
    } catch {
      // Ignore transient host list failure
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoadingBots(false);
      }
    }
  }, [hostEntry, actorMemberId]);

  useEffect(() => {
    if (!modalOpen) {
      setOpenMoreBotId(null);
      return;
    }
    void loadAvailableBots();
  }, [modalOpen, loadAvailableBots]);

  useEffect(
    () =>
      subscribeTeamBotsChanged(() => {
        if (modalOpen) {
          void loadAvailableBots();
        }
      }),
    [modalOpen, loadAvailableBots],
  );

  if (isBotSession || !hostEntry || typeof hostEntry.listBots !== "function") {
    return null;
  }

  const applyAttachedSelection = async (
    nextIds: string[],
    nextRolesInput: Record<string, BotAttachmentRole>,
  ) => {
    const defaultRoleById = new Map<string, BotAttachmentRole>();
    for (const item of availableBots) {
      if (item.bot.defaultAttachmentRole === "approver") {
        defaultRoleById.set(item.bot.id, "approver");
      } else if (item.bot.defaultAttachmentRole === "collaborator") {
        defaultRoleById.set(item.bot.id, "collaborator");
      }
    }
    const resolvedKnownRoles: Record<string, BotAttachmentRole> = {};
    for (const id of nextIds) {
      const explicit = nextRolesInput[id] ?? defaultRoleById.get(id);
      if (explicit === "approver" || explicit === "collaborator") {
        resolvedKnownRoles[id] = explicit;
      }
    }
    setOptimisticState({ ids: nextIds, roles: resolvedKnownRoles });
    if (composer.context !== "agent") {
      const cleanRoles = normalizeAttachedBotRoles(nextIds, resolvedKnownRoles);
      await composer.setMetadata({
        [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: nextIds,
        [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]: nextIds.length > 0 ? cleanRoles : null,
      });
      notifyTeamBotsChanged();
      return;
    }

    const nonce = makeSyncNonce();
    await composer.setMetadata({
      [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: nextIds,
      [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]:
        nextIds.length > 0 && Object.keys(resolvedKnownRoles).length > 0
          ? resolvedKnownRoles
          : null,
      [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: nonce,
    });
    const setAgentBots = hostEntryRef.current?.setAgentBots;
    if (typeof setAgentBots !== "function") {
      return;
    }
    try {
      const res = await setAgentBots({
        syncNonce: nonce,
        botIds: nextIds,
        botRoles: resolvedKnownRoles,
        actorMemberId: actorMemberId ?? undefined,
      });
      if (!res.ok) {
        throw new Error(res.reloadStatus || "Agent not found");
      }
      if (res.reloadStatus === "reloaded") {
        toast.show(t("bots.composerReloadedToast"), { variant: "success" });
      } else if (res.reloadStatus === "deferred_until_turn_end") {
        toast.show(t("bots.composerDeferredToast"), { variant: "success" });
      } else if (res.reloadStatus === "deferred_background_tasks") {
        toast.show(t("bots.composerDeferredBgToast"), { variant: "info" });
      } else {
        toast.show(t("bots.composerSavedToast"), { variant: "success" });
      }
      notifyTeamBotsChanged();
    } catch (error) {
      setOptimisticState(null);
      await composer
        .setMetadata({
          [TEAM_COLLAB_ATTACHED_BOTS_META_KEY]: metadataAttachedIds,
          [TEAM_COLLAB_ATTACHED_BOT_ROLES_META_KEY]:
            metadataAttachedIds.length > 0 ? metadataAttachedRoles : null,
          [TEAM_COLLAB_ATTACHED_BOTS_SYNC_META_KEY]: null,
        })
        .catch(() => {});
      throw error;
    }
  };

  const resolveSummaryRole = (summary: BotRuntimeSummary): BotAttachmentRole =>
    attachedRoles[summary.bot.id] ?? summary.bot.defaultAttachmentRole ?? "collaborator";

  const handleToggleBot = async (summary: BotRuntimeSummary) => {
    if (savingBotId) return;
    const isAttached = attachedIds.includes(summary.bot.id);
    const nextIds = isAttached
      ? attachedIds.filter((id) => id !== summary.bot.id)
      : [...attachedIds, summary.bot.id];
    const nextRoles: Record<string, BotAttachmentRole> = { ...attachedRoles };
    if (!isAttached) {
      nextRoles[summary.bot.id] = resolveSummaryRole(summary);
    } else {
      delete nextRoles[summary.bot.id];
    }
    setSavingBotId(summary.bot.id);
    try {
      await applyAttachedSelection(nextIds, nextRoles);
    } catch (error) {
      setOptimisticState(null);
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSavingBotId(null);
    }
  };

  const handleToggleRole = async (summary: BotRuntimeSummary) => {
    if (savingBotId || !attachedIds.includes(summary.bot.id)) return;
    const currentRole = resolveSummaryRole(summary);
    const nextRole: BotAttachmentRole = currentRole === "approver" ? "collaborator" : "approver";
    setSavingBotId(summary.bot.id);
    try {
      await applyAttachedSelection(attachedIds, {
        ...attachedRoles,
        [summary.bot.id]: nextRole,
      });
    } catch (error) {
      setOptimisticState(null);
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSavingBotId(null);
    }
  };

  const handleMentionBot = async (summary: BotRuntimeSummary) => {
    if (savingBotId) return;
    const isAttached = attachedIds.includes(summary.bot.id);
    setSavingBotId(summary.bot.id);
    try {
      if (!isAttached) {
        const nextRoles = {
          ...attachedRoles,
          [summary.bot.id]: resolveSummaryRole(summary),
        };
        await applyAttachedSelection([...attachedIds, summary.bot.id], nextRoles);
      }
      const handleLabel = summary.bot.shortName || summary.bot.name;
      composer.insertText(`@${handleLabel} `);
      setModalOpen(false);
    } catch (error) {
      setOptimisticState(null);
      toast.error(
        t("bots.toastError", { error: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSavingBotId(null);
    }
  };

  const hasAttached = attachedIds.length > 0;

  return (
    <View style={styles.root}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("bots.composerBtnA11y")}
        hitSlop={isCompact ? 4 : undefined}
        onPress={() => setModalOpen(true)}
        style={[
          styles.triggerBtn,
          isCompact && styles.compactTouchBtn,
          {
            backgroundColor: hasAttached ? theme.colors.surface2 : theme.colors.surface1,
            borderColor: hasAttached ? theme.colors.accent : theme.colors.border,
          },
        ]}
      >
        <Icon
          name="Bot"
          size={12}
          color={hasAttached ? theme.colors.accent : theme.colors.foregroundMuted}
        />
        <Text
          numberOfLines={1}
          style={[
            styles.triggerLabel,
            { color: hasAttached ? theme.colors.foreground : theme.colors.foregroundMuted },
          ]}
        >
          {hasAttached
            ? t("bots.composerCountBtn", { count: attachedIds.length })
            : t("bots.composerAddBtn")}
        </Text>
      </Pressable>

      <Modal
        open={modalOpen}
        onOpenChange={setModalOpen}
        title={t("bots.composerModalTitle")}
        icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content scrollable={false}>
          <Text style={[styles.modalHint, { color: theme.colors.foregroundMuted }]}>
            {t("bots.composerModalHint")}
          </Text>

          {loadingBots && availableBots.length === 0 ? (
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              {t("bots.loadingBots")}
            </Text>
          ) : null}

          {!loadingBots && availableBots.length === 0 ? (
            <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
              {t("bots.agentPanelEmptyAvailable")}
            </Text>
          ) : null}

          <ScrollView style={styles.listScroll} contentContainerStyle={styles.listContent}>
            {availableBots.map((summary) => {
              const isAttached = attachedIds.includes(summary.bot.id);
              const anyBusy = Boolean(savingBotId);
              const moreOpen = openMoreBotId === summary.bot.id;
              const roleLabel =
                resolveSummaryRole(summary) === "approver"
                  ? t("bots.roleApprover")
                  : t("bots.roleCollaborator");
              const isApprover = resolveSummaryRole(summary) === "approver";
              const renderRoleBtn = () => (
                <Pressable
                  accessibilityRole="button"
                  disabled={anyBusy}
                  hitSlop={isCompact ? 4 : undefined}
                  onPress={() => {
                    setOpenMoreBotId(null);
                    void handleToggleRole(summary);
                  }}
                  style={[
                    styles.actionBtn,
                    isCompact && styles.compactTouchBtn,
                    {
                      backgroundColor: isApprover ? theme.colors.surface2 : theme.colors.surface0,
                      borderColor: isApprover ? theme.colors.accent : theme.colors.border,
                      opacity: anyBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.actionBtnText,
                      {
                        color: isApprover ? theme.colors.accent : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {roleLabel}
                  </Text>
                </Pressable>
              );
              const renderMentionBtn = () => (
                <Pressable
                  accessibilityRole="button"
                  disabled={anyBusy}
                  hitSlop={isCompact ? 4 : undefined}
                  onPress={() => {
                    setOpenMoreBotId(null);
                    void handleMentionBot(summary);
                  }}
                  style={[
                    styles.actionBtn,
                    isCompact && styles.compactTouchBtn,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                      opacity: anyBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.actionBtnText, { color: theme.colors.foreground }]}>
                    {t("bots.mentionAction")}
                  </Text>
                </Pressable>
              );
              const renderToggleBotBtn = () => (
                <Pressable
                  accessibilityRole="button"
                  disabled={anyBusy}
                  hitSlop={isCompact ? 4 : undefined}
                  onPress={() => {
                    setOpenMoreBotId(null);
                    void handleToggleBot(summary);
                  }}
                  style={[
                    styles.actionBtn,
                    isCompact && styles.compactTouchBtn,
                    {
                      backgroundColor: isAttached ? theme.colors.surface2 : theme.colors.accent,
                      borderColor: isAttached ? theme.colors.border : theme.colors.accent,
                      opacity: anyBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.actionBtnText,
                      { color: isAttached ? theme.colors.foreground : accentFg },
                    ]}
                  >
                    {isAttached ? t("bots.detachAction") : t("bots.attachAction")}
                  </Text>
                </Pressable>
              );
              return (
                <View
                  key={summary.bot.id}
                  style={[
                    styles.botCard,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: isAttached ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <View style={styles.botRow}>
                    <BotAvatar
                      avatar={summary.bot.avatar}
                      avatarDataUri={summary.avatarDataUri}
                      size={28}
                      status={summary.status}
                      showBadges={false}
                      theme={theme}
                    />
                    <View style={styles.botMeta}>
                      <View style={styles.botTitleRow}>
                        <Text
                          numberOfLines={1}
                          style={[styles.botName, { color: theme.colors.foreground }]}
                        >
                          {summary.bot.name}
                        </Text>
                        <Text style={[styles.scopeTag, { color: theme.colors.foregroundMuted }]}>
                          {summary.bot.scope === "team"
                            ? t("bots.scopeTeam")
                            : t("bots.scopePersonal")}
                        </Text>
                      </View>
                      {summary.bot.description ? (
                        <Text
                          numberOfLines={2}
                          style={[styles.botDesc, { color: theme.colors.foregroundMuted }]}
                        >
                          {summary.bot.description}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.botActions}>
                      {isCompact ? (
                        <>
                          {isAttached ? renderMentionBtn() : renderToggleBotBtn()}
                          <Pressable
                            testID={`composer-bot-menu-${summary.bot.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={t("bots.moreActions")}
                            accessibilityState={{ expanded: moreOpen }}
                            disabled={anyBusy}
                            hitSlop={4}
                            onPress={() =>
                              setOpenMoreBotId((prev) =>
                                prev === summary.bot.id ? null : summary.bot.id,
                              )
                            }
                            style={[
                              styles.iconTouchBtn,
                              {
                                backgroundColor: moreOpen
                                  ? theme.colors.surface2
                                  : theme.colors.surface0,
                                borderColor: moreOpen ? theme.colors.accent : theme.colors.border,
                                opacity: anyBusy ? 0.5 : 1,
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
                          {isAttached ? renderRoleBtn() : null}
                          {renderMentionBtn()}
                          {renderToggleBotBtn()}
                        </>
                      )}
                    </View>
                  </View>
                  {isCompact && moreOpen ? (
                    <View
                      testID={`composer-bot-menu-items-${summary.bot.id}`}
                      style={[styles.compactMenuRow, { borderTopColor: theme.colors.border }]}
                    >
                      {isAttached ? (
                        <>
                          {renderRoleBtn()}
                          {renderToggleBotBtn()}
                        </>
                      ) : (
                        renderMentionBtn()
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
        </Modal.Content>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flexDirection: "row",
    alignItems: "center",
  },
  triggerBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  triggerLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  modalHint: {
    fontSize: 12,
    marginBottom: 10,
  },
  emptyText: {
    fontSize: 12,
    paddingVertical: 12,
  },
  listScroll: {
    maxHeight: 340,
  },
  listContent: {
    gap: 8,
  },
  botCard: {
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    gap: 8,
  },
  botRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  botMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  botTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  botName: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  scopeTag: {
    fontSize: 10,
    fontWeight: "500",
  },
  botDesc: {
    fontSize: 11,
  },
  botActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  actionBtn: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 7,
    borderWidth: 1,
  },
  actionBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  compactTouchBtn: {
    minHeight: 36,
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  iconTouchBtn: {
    width: 36,
    height: 36,
    borderRadius: 7,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  compactMenuRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
