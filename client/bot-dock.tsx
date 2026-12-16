import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  BOT_STARTER_TEMPLATES,
  makeBotDockKey,
  pickUrgentBotThreadId,
  sortBotsForDock,
  type BotAvatarPresetId,
  type BotRuntimeSummary,
} from "../shared/contracts.js";
import { deepJsonEqual } from "../shared/sidebar-model.js";
import { BotAvatar } from "./bot-avatars.js";
import { BotEditorModal } from "./bot-editor-modal.js";
import { messages } from "./messages.js";
import {
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  openHostBotWorkbench,
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
} from "./host-registry.js";
import {
  reorderBotKeys,
  togglePinnedBot,
  updateSidebarPreferences,
  useSidebarPreferenceSelector,
} from "./web.js";

export interface BotDockProps {
  theme: PluginTheme;
  actorMemberId: string | null;
  isCompactOrTouch: boolean;
  onOpenBot?(params: {
    hostId: string;
    botId: string;
    threadId?: string;
    actorMemberId?: string;
  }): void;
}

type DockScopeFilter = "all" | "team" | "mine";

type BotStatusTranslationKey =
  | "bots.statusWaitingPermission"
  | "bots.statusNeedsInput"
  | "bots.statusError"
  | "bots.statusDelegated"
  | "bots.statusRunning"
  | "bots.statusUnreadCount"
  | "bots.statusUnread"
  | "bots.statusPaused";

interface BotDockStatusMeta {
  label: string;
  color: string;
  pillText: string | null;
  pillBg: string | null;
  chipBorderColor: string;
  dotColor: string | null;
}

function formatUnreadPillCount(count: number): string {
  const effective = Math.max(1, count);
  return effective > 9 ? "9+" : String(effective);
}

function resolveBotDockStatusMeta(
  item: BotRuntimeSummary,
  t: (key: BotStatusTranslationKey, params?: Record<string, string | number>) => string,
  theme: PluginTheme,
): BotDockStatusMeta | null {
  if (item.status === "waiting_permission") {
    return {
      label: t("bots.statusWaitingPermission"),
      color: theme.colors.statusWarning,
      pillText: "!",
      pillBg: theme.colors.statusWarning,
      chipBorderColor: theme.colors.statusWarning,
      dotColor: theme.colors.statusWarning,
    };
  }
  if (item.status === "needs_input") {
    return {
      label: t("bots.statusNeedsInput"),
      color: theme.colors.statusWarning,
      pillText: "?",
      pillBg: theme.colors.statusWarning,
      chipBorderColor: theme.colors.statusWarning,
      dotColor: theme.colors.statusWarning,
    };
  }
  if (item.status === "error") {
    return {
      label: t("bots.statusError"),
      color: theme.colors.statusDanger,
      pillText: "!",
      pillBg: theme.colors.statusDanger,
      chipBorderColor: theme.colors.statusDanger,
      dotColor: theme.colors.statusDanger,
    };
  }
  if (item.status === "running") {
    const label =
      (item.delegatedRunningCount ?? 0) > 0 ? t("bots.statusDelegated") : t("bots.statusRunning");
    return {
      label,
      color: theme.colors.accent,
      pillText: item.unreadCount > 0 ? formatUnreadPillCount(item.unreadCount) : null,
      pillBg: item.unreadCount > 0 ? theme.colors.statusDanger : null,
      chipBorderColor: theme.colors.accent,
      dotColor: theme.colors.accent,
    };
  }
  if (item.status === "unread" || item.unreadCount > 0) {
    const label =
      item.unreadCount > 1
        ? t("bots.statusUnreadCount", { count: item.unreadCount })
        : t("bots.statusUnread");
    return {
      label,
      color: theme.colors.accent,
      pillText: formatUnreadPillCount(item.unreadCount),
      pillBg: theme.colors.statusDanger,
      chipBorderColor: theme.colors.accent,
      dotColor: theme.colors.statusDanger,
    };
  }
  if (item.status === "paused") {
    return {
      label: t("bots.statusPaused"),
      color: theme.colors.foregroundMuted,
      pillText: null,
      pillBg: null,
      chipBorderColor: theme.colors.border,
      dotColor: theme.colors.foregroundMuted,
    };
  }
  return null;
}

export function BotDock({ theme, actorMemberId, isCompactOrTouch, onOpenBot }: BotDockProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const hosts = useTeamCollabHosts();

  const botDockCollapsed = useSidebarPreferenceSelector((p) => p.botDockCollapsed);
  const botDockDismissed = useSidebarPreferenceSelector((p) => p.botDockDismissed);
  const pinnedBotKeys = useSidebarPreferenceSelector((p) => p.pinnedBotKeys);
  const botOrder = useSidebarPreferenceSelector((p) => p.botOrder);

  const [scopeFilter, setScopeFilter] = useState<DockScopeFilter>("all");
  const [summaries, setSummaries] = useState<BotRuntimeSummary[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editorTemplateId, setEditorTemplateId] = useState<BotAvatarPresetId>("conductor");
  const [editingSummary, setEditingSummary] = useState<BotRuntimeSummary | null>(null);
  const [menuTarget, setMenuTarget] = useState<BotRuntimeSummary | null>(null);
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<BotRuntimeSummary | null>(null);

  useEffect(() => subscribeTeamBotsChanged(() => setRefreshTick((n) => n + 1)), []);

  const capableHosts = useMemo(
    () => hosts.filter((h) => h.hostId && typeof h.listBots === "function"),
    [hosts],
  );
  const capableHostsRef = useRef(capableHosts);
  capableHostsRef.current = capableHosts;
  const capableHostIdsKey = capableHosts.map((h) => h.hostId ?? "").join(",");

  useEffect(() => {
    if (!capableHostIdsKey) {
      setSummaries([]);
      return;
    }
    let cancelled = false;
    const loadAll = async () => {
      const results = await Promise.all(
        capableHostsRef.current.map(async (host) => {
          try {
            const res = await host.listBots!({ actorMemberId: actorMemberId ?? undefined });
            return res.bots ?? [];
          } catch {
            return [];
          }
        }),
      );
      if (cancelled) return;
      const next = results.flat();
      setSummaries((prev) => (deepJsonEqual(prev, next) ? prev : next));
    };

    void loadAll();
    const timer = setInterval(() => {
      void loadAll();
    }, 5_000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [capableHostIdsKey, actorMemberId, refreshTick]);

  const sortedBots = useMemo(
    () => sortBotsForDock(summaries, pinnedBotKeys, botOrder),
    [summaries, pinnedBotKeys, botOrder],
  );

  const filteredBots = useMemo(() => {
    if (scopeFilter === "all") return sortedBots;
    if (scopeFilter === "team") {
      return sortedBots.filter((item) => item.bot.scope === "team");
    }
    return sortedBots.filter(
      (item) =>
        item.bot.scope === "personal" ||
        (actorMemberId && item.bot.ownerMemberId === actorMemberId),
    );
  }, [sortedBots, scopeFilter, actorMemberId]);

  const openBot = useCallback(
    (item: BotRuntimeSummary, threadId?: string) => {
      const target = {
        hostId: item.hostId,
        botId: item.bot.id,
        threadId: threadId ?? pickUrgentBotThreadId(item.threads),
        ...(actorMemberId ? { actorMemberId } : {}),
      };
      if (onOpenBot) {
        onOpenBot(target);
        return;
      }
      openHostBotWorkbench(target);
    },
    [actorMemberId, onOpenBot],
  );

  const openCreateWizard = useCallback((templateId: BotAvatarPresetId = "conductor") => {
    setEditingSummary(null);
    setEditorTemplateId(templateId);
    setEditorOpen(true);
  }, []);

  const handleMoveBot = useCallback(
    (item: BotRuntimeSummary, delta: -1 | 1) => {
      const keys = sortedBots.map((s) => makeBotDockKey(s.hostId, s.bot.id));
      const targetKey = makeBotDockKey(item.hostId, item.bot.id);
      const idx = keys.indexOf(targetKey);
      const nextIdx = idx + delta;
      if (idx === -1 || nextIdx < 0 || nextIdx >= keys.length) {
        return;
      }
      const nextKeys = [...keys];
      const [moved] = nextKeys.splice(idx, 1);
      nextKeys.splice(nextIdx, 0, moved);
      reorderBotKeys(nextKeys);
      setMenuTarget(null);
    },
    [sortedBots],
  );

  const handleNewThreadFromMenu = useCallback(
    async (item: BotRuntimeSummary) => {
      const entry = getTeamCollabHostEntry(item.hostId);
      if (!entry?.createBotThread || !actorMemberId) {
        toast.error(t("bots.needActorNotice"));
        return;
      }
      try {
        const res = await entry.createBotThread({
          botId: item.bot.id,
          actorMemberId,
        });
        setMenuTarget(null);
        notifyTeamBotsChanged();
        openBot(item, res.thread.threadId);
      } catch (err) {
        toast.error(
          t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
        );
      }
    },
    [actorMemberId, openBot, t, toast],
  );

  const handleConfirmDelete = useCallback(async () => {
    const target = confirmDeleteTarget;
    if (!target || !actorMemberId) return;
    const entry = getTeamCollabHostEntry(target.hostId);
    if (!entry?.deleteBot) return;
    try {
      await entry.deleteBot({ botId: target.bot.id, actorMemberId });
      setConfirmDeleteTarget(null);
      setMenuTarget(null);
      notifyTeamBotsChanged();
      toast.show(t("bots.toastDeleted", { name: target.bot.name }), { variant: "success" });
    } catch (err) {
      toast.error(
        t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }, [actorMemberId, confirmDeleteTarget, t, toast]);

  if (capableHosts.length === 0) {
    return null;
  }

  const pinnedSet = new Set(pinnedBotKeys);
  const teamBadgeText = t("bots.scopeTeam").slice(0, 1);
  const personalBadgeText = t("bots.scopePersonal").slice(0, 1);

  const renderModals = () => (
    <>
      <BotEditorModal
        open={editorOpen}
        onOpenChange={setEditorOpen}
        theme={theme}
        actorMemberId={actorMemberId}
        defaultHostId={capableHosts[0]?.hostId ?? null}
        initialTemplateId={editorTemplateId}
        editingSummary={editingSummary}
        onSaved={(summary) => {
          if (!editingSummary) {
            openBot(summary);
          }
        }}
      />

      <Modal
        open={Boolean(menuTarget)}
        onOpenChange={(next) => {
          if (!next) setMenuTarget(null);
        }}
        title={menuTarget?.bot.name ?? t("bots.dockTitle")}
        icon={<Icon name="Bot" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          {menuTarget ? (
            <View style={styles.menuList}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const target = menuTarget;
                  setMenuTarget(null);
                  openBot(target);
                }}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon name="MessageSquare" size={14} color={theme.colors.foreground} />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {t("bots.menuOpenWorkbench")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => void handleNewThreadFromMenu(menuTarget)}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon name="PlusCircle" size={14} color={theme.colors.foreground} />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {t("bots.menuNewThread")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  togglePinnedBot(makeBotDockKey(menuTarget.hostId, menuTarget.bot.id));
                  setMenuTarget(null);
                }}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon name="Pin" size={14} color={theme.colors.foreground} />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {pinnedSet.has(makeBotDockKey(menuTarget.hostId, menuTarget.bot.id))
                    ? t("bots.menuUnpin")
                    : t("bots.menuPin")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => handleMoveBot(menuTarget, -1)}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon name="ArrowLeft" size={14} color={theme.colors.foreground} />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {t("bots.menuMoveLeft")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => handleMoveBot(menuTarget, 1)}
                style={[styles.menuRow, { borderColor: theme.colors.border }]}
              >
                <Icon name="ArrowRight" size={14} color={theme.colors.foreground} />
                <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                  {t("bots.menuMoveRight")}
                </Text>
              </Pressable>

              {menuTarget.canEdit ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setEditingSummary(menuTarget);
                      setMenuTarget(null);
                      setEditorOpen(true);
                    }}
                    style={[styles.menuRow, { borderColor: theme.colors.border }]}
                  >
                    <Icon name="Settings" size={14} color={theme.colors.foreground} />
                    <Text style={[styles.menuLabel, { color: theme.colors.foreground }]}>
                      {t("bots.menuEdit")}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setConfirmDeleteTarget(menuTarget);
                      setMenuTarget(null);
                    }}
                    style={[styles.menuRow, { borderColor: theme.colors.border }]}
                  >
                    <Icon name="Trash2" size={14} color={theme.colors.statusDanger} />
                    <Text style={[styles.menuLabel, { color: theme.colors.statusDanger }]}>
                      {t("bots.menuDelete")}
                    </Text>
                  </Pressable>
                </>
              ) : null}
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      <Modal
        open={Boolean(confirmDeleteTarget)}
        onOpenChange={(next) => {
          if (!next) setConfirmDeleteTarget(null);
        }}
        title={t("bots.menuDelete")}
        icon={<Icon name="Trash2" size={16} color={theme.colors.statusDanger} />}
      >
        <Modal.Content>
          <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>
            {t("bots.menuDeleteConfirm", { name: confirmDeleteTarget?.bot.name ?? "" })}
          </Text>
          <View style={styles.confirmRow}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setConfirmDeleteTarget(null)}
              style={[
                styles.confirmBtn,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                {t("bots.cancelAction")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => void handleConfirmDelete()}
              style={[
                styles.confirmBtn,
                {
                  backgroundColor: theme.colors.statusDanger,
                  borderColor: theme.colors.statusDanger,
                },
              ]}
            >
              <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "600" }}>
                {t("bots.deleteAction")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </>
  );

  // Empty state: compact starter bar (zero fixed slots; user creates any bot on demand)
  if (summaries.length === 0) {
    if (botDockDismissed) {
      return renderModals();
    }
    return (
      <View
        style={[
          styles.dockContainer,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          },
        ]}
      >
        <View style={styles.emptyBarRow}>
          <Text style={[styles.dockHeaderTitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.dockTitle")}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.horizontalScroll}
            contentContainerStyle={styles.emptyChipsContent}
          >
            {BOT_STARTER_TEMPLATES.map((tpl) => {
              let label = t("bots.templateMessenger");
              if (tpl.id === "conductor") {
                label = t("bots.templateConductor");
              } else if (tpl.id === "ops") {
                label = t("bots.templateOps");
              }
              return (
                <Pressable
                  key={tpl.id}
                  accessibilityRole="button"
                  onPress={() => openCreateWizard(tpl.id)}
                  style={[
                    styles.starterPill,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Icon name="Plus" size={11} color={theme.colors.accent} />
                  <Text style={[styles.starterPillText, { color: theme.colors.foreground }]}>
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.newBotTitle")}
            onPress={() => openCreateWizard("conductor")}
            hitSlop={4}
            style={[
              styles.iconActionBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="Plus" size={12} color={theme.colors.foreground} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.dismissStarter")}
            onPress={() => updateSidebarPreferences({ botDockDismissed: true })}
            hitSlop={4}
            style={styles.iconActionBtnPlain}
          >
            <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
        {renderModals()}
      </View>
    );
  }

  // Collapsed 1-line compact strip
  if (botDockCollapsed) {
    return (
      <View
        style={[
          styles.dockContainer,
          {
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          },
        ]}
      >
        <View style={styles.collapsedRow}>
          <Text style={[styles.dockHeaderTitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.dockTitle")}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.horizontalScroll}
            contentContainerStyle={styles.collapsedChipsContent}
          >
            {filteredBots.map((item) => {
              const dockKey = makeBotDockKey(item.hostId, item.bot.id);
              const label = item.bot.shortName || item.bot.name;
              const statusMeta = resolveBotDockStatusMeta(item, t, theme);
              return (
                <Pressable
                  key={dockKey}
                  accessibilityRole="button"
                  accessibilityLabel={item.bot.name}
                  accessibilityHint={statusMeta?.label}
                  onPress={() => openBot(item)}
                  onLongPress={() => setMenuTarget(item)}
                  style={[
                    styles.compactChip,
                    {
                      backgroundColor: theme.colors.surface1,
                      borderColor: statusMeta ? statusMeta.chipBorderColor : theme.colors.border,
                    },
                  ]}
                >
                  <BotAvatar
                    avatar={item.bot.avatar}
                    avatarDataUri={item.avatarDataUri}
                    size={18}
                    status={item.status}
                    showBadges={false}
                    theme={theme}
                  />
                  <Text
                    numberOfLines={1}
                    style={[styles.compactChipLabel, { color: theme.colors.foreground }]}
                  >
                    {label}
                  </Text>
                  {statusMeta?.pillText && statusMeta.pillBg ? (
                    <View
                      style={[styles.compactStatusPill, { backgroundColor: statusMeta.pillBg }]}
                    >
                      <Text style={styles.compactStatusPillText}>{statusMeta.pillText}</Text>
                    </View>
                  ) : null}
                  {!statusMeta?.pillText && statusMeta?.dotColor ? (
                    <View
                      style={[styles.compactStatusDot, { backgroundColor: statusMeta.dotColor }]}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.newBotTitle")}
            onPress={() => openCreateWizard("conductor")}
            hitSlop={4}
            style={[
              styles.iconActionBtn,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="Plus" size={12} color={theme.colors.foreground} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.expandDock")}
            onPress={() => updateSidebarPreferences({ botDockCollapsed: false })}
            hitSlop={4}
            style={styles.iconActionBtnPlain}
          >
            <Icon name="ChevronDown" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
        {renderModals()}
      </View>
    );
  }

  return (
    <View
      style={[
        styles.dockContainer,
        {
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        },
      ]}
    >
      <View style={styles.dockHeaderRow}>
        <Text style={[styles.dockHeaderTitle, { color: theme.colors.foregroundMuted }]}>
          {t("bots.dockCountTitle", { count: filteredBots.length })}
        </Text>
        <View style={styles.dockHeaderRight}>
          <View
            style={[
              styles.scopeSegment,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
            ]}
          >
            {(["all", "team", "mine"] as const).map((nextFilter) => {
              const active = scopeFilter === nextFilter;
              let label = t("bots.filterMine");
              if (nextFilter === "all") {
                label = t("bots.filterAll");
              } else if (nextFilter === "team") {
                label = t("bots.filterTeam");
              }
              return (
                <Pressable
                  key={nextFilter}
                  accessibilityRole="button"
                  onPress={() => setScopeFilter(nextFilter)}
                  style={[
                    styles.scopeSegmentBtn,
                    active ? { backgroundColor: theme.colors.surface2 } : null,
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: active ? "600" : "400",
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("bots.collapseDock")}
            onPress={() => updateSidebarPreferences({ botDockCollapsed: true })}
            hitSlop={4}
            style={styles.iconActionBtnPlain}
          >
            <Icon name="ChevronUp" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.tilesScrollContent}
      >
        {filteredBots.map((item) => {
          const dockKey = makeBotDockKey(item.hostId, item.bot.id);
          const displayName = item.bot.shortName || item.bot.name;
          const statusMeta = resolveBotDockStatusMeta(item, t, theme);
          return (
            <Pressable
              key={dockKey}
              accessibilityRole="button"
              accessibilityLabel={item.bot.name}
              accessibilityHint={statusMeta?.label}
              onPress={() => openBot(item)}
              onLongPress={() => setMenuTarget(item)}
              style={({ pressed }) => [
                styles.botTile,
                isCompactOrTouch ? styles.botTileCompact : null,
                pressed ? styles.pressedDim : null,
              ]}
            >
              <BotAvatar
                avatar={item.bot.avatar}
                avatarDataUri={item.avatarDataUri}
                size={isCompactOrTouch ? 38 : 36}
                status={item.status}
                scope={item.bot.scope}
                hostId={item.hostId}
                unreadCount={item.unreadCount}
                pinned={pinnedSet.has(dockKey)}
                teamBadgeText={teamBadgeText}
                personalBadgeText={personalBadgeText}
                theme={theme}
              />
              <Text
                numberOfLines={1}
                style={[styles.botTileName, { color: theme.colors.foreground }]}
              >
                {displayName}
              </Text>
              {statusMeta ? (
                <Text numberOfLines={1} style={[styles.botTileStatus, { color: statusMeta.color }]}>
                  {statusMeta.label}
                </Text>
              ) : null}
            </Pressable>
          );
        })}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("bots.newBotTitle")}
          onPress={() => openCreateWizard("conductor")}
          style={({ pressed }) => [
            styles.botTile,
            isCompactOrTouch ? styles.botTileCompact : null,
            pressed ? styles.pressedDim : null,
          ]}
        >
          <View
            style={[
              styles.addTileBox,
              {
                width: isCompactOrTouch ? 38 : 36,
                height: isCompactOrTouch ? 38 : 36,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              },
            ]}
          >
            <Icon name="Plus" size={16} color={theme.colors.foregroundMuted} />
          </View>
          <Text
            numberOfLines={1}
            style={[styles.botTileName, { color: theme.colors.foregroundMuted }]}
          >
            {t("bots.newAction")}
          </Text>
        </Pressable>
      </ScrollView>

      {renderModals()}
    </View>
  );
}

const styles = StyleSheet.create({
  dockContainer: {
    paddingHorizontal: 10,
    paddingTop: 6,
    paddingBottom: 7,
    borderBottomWidth: 1,
    gap: 6,
  },
  emptyBarRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  emptyChipsContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingRight: 4,
  },
  starterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 7,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: 1,
  },
  starterPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  collapsedRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  horizontalScroll: {
    flex: 1,
    minWidth: 0,
  },
  collapsedChipsContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingRight: 4,
  },
  compactChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    maxWidth: 136,
  },
  compactChipLabel: {
    fontSize: 11,
    fontWeight: "500",
    flexShrink: 1,
  },
  compactStatusPill: {
    minWidth: 14,
    height: 14,
    paddingHorizontal: 3,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  compactStatusPillText: {
    color: "#ffffff",
    fontSize: 9,
    fontWeight: "700",
    lineHeight: 11,
  },
  compactStatusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  dockHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  dockHeaderTitle: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.4,
  },
  dockHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  scopeSegment: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 6,
    borderWidth: 1,
    overflow: "hidden",
  },
  scopeSegmentBtn: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  iconActionBtn: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  iconActionBtnPlain: {
    width: 22,
    height: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  tilesScrollContent: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    paddingTop: 2,
    paddingRight: 6,
  },
  botTile: {
    width: 56,
    alignItems: "center",
    gap: 3,
    paddingVertical: 2,
  },
  botTileCompact: {
    width: 60,
  },
  addTileBox: {
    borderRadius: 12,
    borderWidth: 1,
    borderStyle: "dashed",
    alignItems: "center",
    justifyContent: "center",
  },
  botTileName: {
    fontSize: 10,
    fontWeight: "500",
    textAlign: "center",
    maxWidth: 56,
  },
  botTileStatus: {
    fontSize: 9,
    fontWeight: "600",
    textAlign: "center",
    maxWidth: 56,
  },
  pressedDim: {
    opacity: 0.7,
  },
  menuList: {
    gap: 6,
  },
  menuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  menuLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  confirmRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 12,
  },
  confirmBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
});
