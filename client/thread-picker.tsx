import React, { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import {
  groupAndSortBotThreads,
  resolveBotThreadKind,
  type BotRuntimeStatus,
  type BotThreadSummary,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import { useTeamCollabTranslation } from "./messages.js";

export interface ThreadPickerBodyProps {
  theme: PluginTheme;
  threads: readonly BotThreadSummary[];
  archivedCount: number;
  activeThreadId: string | null;
  viewingArchivedThread: BotThreadSummary | null;
  isTeamBot: boolean;
  canEdit?: boolean;
  busy: boolean;
  hasBatchArchive: boolean;
  resetSignal?: number;
  onSelectThread(thread: BotThreadSummary): void;
  onCreateThread(): void;
  onTogglePin(thread: BotThreadSummary): void;
  onSetPrimaryThread?(thread: BotThreadSummary): void;
  onRenameThread(thread: BotThreadSummary): void;
  onArchiveThread(thread: BotThreadSummary): void;
  onBatchArchiveIds(threadIds: readonly string[]): void;
  onBatchArchiveSettled(): void;
  onOpenArchived(): void;
}

export interface ThreadPickerModalProps extends Omit<ThreadPickerBodyProps, "resetSignal"> {
  open: boolean;
  onOpenChange(open: boolean): void;
}

function resolveThreadStatusDotColor(
  status: BotRuntimeStatus | undefined,
  unread: boolean | undefined,
  theme: PluginTheme,
): string | null {
  if (status === "waiting_permission" || status === "needs_input") {
    return theme.colors.statusWarning;
  }
  if (status === "error") {
    return theme.colors.statusDanger;
  }
  if (status === "running") {
    return theme.colors.accent;
  }
  if (status === "unread" || unread === true) {
    return theme.colors.statusDanger;
  }
  return null;
}

type ThreadRelativeTimeParts =
  | { readonly unit: "now" }
  | { readonly unit: "minutes" | "hours" | "days"; readonly count: number };

function computeThreadRelativeTimeParts(
  iso: string,
  nowMs: number = Date.now(),
): ThreadRelativeTimeParts | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) {
    return null;
  }
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) {
    return { unit: "now" };
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return { unit: "minutes", count: mins };
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return { unit: "hours", count: hours };
  }
  const days = Math.floor(hours / 24);
  return { unit: "days", count: days };
}

export function ThreadPickerBody({
  theme,
  threads,
  archivedCount,
  activeThreadId,
  viewingArchivedThread,
  isTeamBot,
  canEdit = false,
  busy,
  hasBatchArchive,
  resetSignal = 0,
  onSelectThread,
  onCreateThread,
  onTogglePin,
  onSetPrimaryThread,
  onRenameThread,
  onArchiveThread,
  onBatchArchiveIds,
  onBatchArchiveSettled,
  onOpenArchived,
}: ThreadPickerBodyProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const [query, setQuery] = useState("");
  const [multiSelect, setMultiSelect] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [expandedMenuThreadId, setExpandedMenuThreadId] = useState<string | null>(null);
  const [delegationCollapsedOverride, setDelegationCollapsedOverride] = useState<boolean | null>(
    null,
  );
  const [scheduleCollapsedOverride, setScheduleCollapsedOverride] = useState<boolean | null>(null);

  useEffect(() => {
    setQuery("");
    setMultiSelect(false);
    setSelectedIds([]);
    setExpandedMenuThreadId(null);
    setDelegationCollapsedOverride(null);
    setScheduleCollapsedOverride(null);
  }, [resetSignal]);

  const grouped = useMemo(() => groupAndSortBotThreads(threads, query), [threads, query]);
  const hasSearchQuery = query.trim().length > 0;

  let delegationExpanded = true;
  if (!hasSearchQuery) {
    if (delegationCollapsedOverride !== null) {
      delegationExpanded = !delegationCollapsedOverride;
    } else {
      delegationExpanded = grouped.delegationHasActiveOrAlert;
    }
  }

  let scheduleExpanded = true;
  if (!hasSearchQuery) {
    if (scheduleCollapsedOverride !== null) {
      scheduleExpanded = !scheduleCollapsedOverride;
    } else {
      scheduleExpanded = grouped.scheduleHasAlertOrUnread;
    }
  }

  const activeNonPrimaryIds = useMemo(
    () =>
      new Set(
        threads.filter((thr) => !thr.archivedAt && !thr.isPrimary).map((thr) => thr.threadId),
      ),
    [threads],
  );
  const selectableSelectedIds = useMemo(
    () => selectedIds.filter((id) => activeNonPrimaryIds.has(id)),
    [selectedIds, activeNonPrimaryIds],
  );
  const selectedIdSet = useMemo(() => new Set(selectableSelectedIds), [selectableSelectedIds]);

  const toggleSelectId = (threadId: string) => {
    setSelectedIds((prev) =>
      prev.includes(threadId) ? prev.filter((id) => id !== threadId) : [...prev, threadId],
    );
  };

  const renderThreadRow = (thr: BotThreadSummary) => {
    const isSelectedActive = !viewingArchivedThread && activeThreadId === thr.threadId;
    const isChecked = selectedIdSet.has(thr.threadId);
    const dotColor = resolveThreadStatusDotColor(thr.liveStatus, thr.unread, theme);
    const kind = resolveBotThreadKind(thr);
    const isDelegationSettled = kind === "delegation" && Boolean(thr.delegationSettledAt);
    const relParts = computeThreadRelativeTimeParts(thr.lastActivityAt);
    let relTime = "";
    if (relParts?.unit === "now") {
      relTime = t("bots.threadRelativeNow");
    } else if (relParts?.unit === "minutes") {
      relTime = t("bots.threadRelativeMinutes", { count: relParts.count });
    } else if (relParts?.unit === "hours") {
      relTime = t("bots.threadRelativeHours", { count: relParts.count });
    } else if (relParts?.unit === "days") {
      relTime = t("bots.threadRelativeDays", { count: relParts.count });
    }
    const showCreator = Boolean((isTeamBot || thr.createdByMemberId) && thr.createdByMemberId);
    const pendingCount = thr.pendingPermissions ?? 0;
    const isMenuExpanded = !multiSelect && expandedMenuThreadId === thr.threadId;
    const canManagePrimary = Boolean(
      canEdit && onSetPrimaryThread && !thr.archivedAt && kind === "human",
    );

    let rowBorderColor = theme.colors.border;
    let rowBackground = theme.colors.surface1;
    if (multiSelect && isChecked) {
      rowBorderColor = theme.colors.accent;
      rowBackground = theme.colors.surface2;
    } else if (!multiSelect && isSelectedActive) {
      rowBorderColor = theme.colors.accent;
      rowBackground = theme.colors.surface2;
    }

    return (
      <View
        key={thr.threadId}
        style={[
          styles.rowCard,
          {
            backgroundColor: rowBackground,
            borderColor: rowBorderColor,
          },
        ]}
      >
        <View style={styles.rowOuter}>
          {multiSelect ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`select:${thr.threadId}`}
              disabled={busy || thr.isPrimary}
              onPress={() => toggleSelectId(thr.threadId)}
              style={[
                styles.checkboxBtn,
                {
                  borderColor: isChecked ? theme.colors.accent : theme.colors.border,
                  backgroundColor: isChecked ? theme.colors.accent : theme.colors.surface0,
                  opacity: thr.isPrimary ? 0.35 : 1,
                },
              ]}
            >
              {isChecked ? <Icon name="Check" size={11} color={accentFg} /> : null}
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={thr.title}
            disabled={multiSelect && thr.isPrimary}
            onPress={() => {
              if (multiSelect) {
                if (!thr.isPrimary) {
                  toggleSelectId(thr.threadId);
                }
                return;
              }
              setExpandedMenuThreadId(null);
              onSelectThread(thr);
            }}
            style={styles.rowMain}
          >
            <View style={styles.rowTitleLine}>
              {dotColor ? <View style={[styles.statusDot, { backgroundColor: dotColor }]} /> : null}
              {thr.pinnedAt ? <Icon name="Pin" size={11} color={theme.colors.accent} /> : null}
              <Text
                numberOfLines={1}
                style={[
                  styles.rowTitleText,
                  {
                    color: theme.colors.foreground,
                    fontWeight: isSelectedActive ? "600" : "500",
                  },
                ]}
              >
                {thr.title}
              </Text>
            </View>

            <View style={styles.rowMetaLine}>
              {thr.isPrimary ? (
                <View
                  style={[
                    styles.metaTag,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={[styles.metaTagText, { color: theme.colors.accent }]}>
                    {t("bots.threadPrimaryBadge")}
                  </Text>
                </View>
              ) : null}
              {isDelegationSettled ? (
                <View
                  style={[
                    styles.metaTag,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={[styles.metaTagText, { color: theme.colors.foregroundMuted }]}>
                    {t("bots.threadSettledBadge")}
                  </Text>
                </View>
              ) : null}
              {pendingCount > 0 ? (
                <View
                  style={[
                    styles.metaTag,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.statusWarning,
                    },
                  ]}
                >
                  <Text style={[styles.metaTagText, { color: theme.colors.statusWarning }]}>
                    {t("bots.threadPendingPermPill", { count: pendingCount })}
                  </Text>
                </View>
              ) : null}
              {(() => {
                const ts = thr.taskSummary;
                if (!ts || ts.totalCount <= 0) return null;
                let pillTestId: string;
                let pillColor: string;
                let pillLabel: string;
                if (ts.readyToArchive) {
                  pillTestId = `thread-task-ready-${thr.threadId}`;
                  pillColor = theme.colors.statusWarning;
                  pillLabel = t("bots.threadReadyToArchiveBadge");
                } else if (ts.activeCount > 0) {
                  pillTestId = `thread-task-active-${thr.threadId}`;
                  pillColor = theme.colors.accent;
                  pillLabel = t("bots.threadActiveTasksBadge", { count: ts.activeCount });
                } else if (ts.allTasksTerminal && (thr.isPrimary || Boolean(thr.pinnedAt))) {
                  pillTestId = `thread-task-done-${thr.threadId}`;
                  pillColor = theme.colors.statusSuccess;
                  pillLabel = t("bots.threadAllTasksDoneBadge", { count: ts.totalCount });
                } else {
                  return null;
                }
                return (
                  <View
                    testID={pillTestId}
                    style={[
                      styles.metaTag,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: pillColor,
                      },
                    ]}
                  >
                    <Text style={[styles.metaTagText, { color: pillColor }]}>{pillLabel}</Text>
                  </View>
                );
              })()}
              {showCreator && thr.createdByMemberId ? (
                <Text
                  numberOfLines={1}
                  style={[styles.metaText, { color: theme.colors.foregroundMuted }]}
                >
                  @{thr.createdByMemberId}
                </Text>
              ) : null}
              {relTime ? (
                <Text style={[styles.metaText, { color: theme.colors.foregroundMuted }]}>
                  {relTime}
                </Text>
              ) : null}
            </View>
          </Pressable>

          {!multiSelect ? (
            <View style={styles.rowActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  thr.pinnedAt ? t("bots.threadUnpinAction") : t("bots.threadPinAction")
                }
                disabled={busy}
                hitSlop={4}
                onPress={() => onTogglePin(thr)}
                style={[
                  styles.iconActionBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: thr.pinnedAt ? theme.colors.accent : theme.colors.border,
                    opacity: busy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon
                  name="Pin"
                  size={11}
                  color={thr.pinnedAt ? theme.colors.accent : theme.colors.foregroundMuted}
                />
              </Pressable>
              <Pressable
                testID={`thread-row-more-${thr.threadId}`}
                accessibilityRole="button"
                accessibilityLabel={t("bots.threadRowMoreA11y", { title: thr.title })}
                accessibilityState={{ expanded: isMenuExpanded }}
                disabled={busy}
                hitSlop={4}
                onPress={() =>
                  setExpandedMenuThreadId((prev) => (prev === thr.threadId ? null : thr.threadId))
                }
                style={[
                  styles.iconActionBtn,
                  {
                    backgroundColor: isMenuExpanded ? theme.colors.surface2 : theme.colors.surface0,
                    borderColor: isMenuExpanded ? theme.colors.accent : theme.colors.border,
                    opacity: busy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon
                  name="MoreHorizontal"
                  size={12}
                  color={isMenuExpanded ? theme.colors.accent : theme.colors.foregroundMuted}
                />
              </Pressable>
            </View>
          ) : null}
        </View>

        {isMenuExpanded ? (
          <View style={[styles.rowExpandedActions, { borderTopColor: theme.colors.border }]}>
            {canManagePrimary ? (
              <Pressable
                testID={`thread-set-primary-${thr.threadId}`}
                accessibilityRole="button"
                accessibilityLabel={
                  thr.isPrimary
                    ? t("bots.threadAlreadyPrimaryLabel")
                    : t("bots.threadSetPrimaryAction")
                }
                accessibilityState={{ disabled: busy || thr.isPrimary }}
                disabled={busy || thr.isPrimary}
                onPress={() => {
                  if (thr.isPrimary) return;
                  setExpandedMenuThreadId(null);
                  onSetPrimaryThread?.(thr);
                }}
                style={[
                  styles.expandedActionBtn,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: thr.isPrimary ? theme.colors.border : theme.colors.accent,
                    opacity: busy || thr.isPrimary ? 0.5 : 1,
                  },
                ]}
              >
                <Icon
                  name="Sparkles"
                  size={11}
                  color={thr.isPrimary ? theme.colors.foregroundMuted : theme.colors.accent}
                />
                <Text
                  style={[
                    styles.expandedActionText,
                    {
                      color: thr.isPrimary ? theme.colors.foregroundMuted : theme.colors.foreground,
                    },
                  ]}
                >
                  {thr.isPrimary
                    ? t("bots.threadAlreadyPrimaryLabel")
                    : t("bots.threadSetPrimaryAction")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              testID={`thread-rename-${thr.threadId}`}
              accessibilityRole="button"
              accessibilityLabel={t("bots.renameThreadAction")}
              disabled={busy}
              onPress={() => {
                setExpandedMenuThreadId(null);
                onRenameThread(thr);
              }}
              style={[
                styles.expandedActionBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Pencil" size={11} color={theme.colors.foregroundMuted} />
              <Text style={[styles.expandedActionText, { color: theme.colors.foreground }]}>
                {t("bots.renameThreadAction")}
              </Text>
            </Pressable>

            <Pressable
              testID={`thread-archive-${thr.threadId}`}
              accessibilityRole="button"
              accessibilityLabel={t("bots.archiveThreadAction")}
              disabled={busy}
              onPress={() => {
                setExpandedMenuThreadId(null);
                onArchiveThread(thr);
              }}
              style={[
                styles.expandedActionBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: busy ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Archive" size={11} color={theme.colors.statusWarning} />
              <Text style={[styles.expandedActionText, { color: theme.colors.statusWarning }]}>
                {t("bots.archiveThreadAction")}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View style={styles.root}>
      <View style={styles.toolbar}>
        <View
          style={[
            styles.searchBox,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t("bots.threadPickerSearchPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[styles.searchInput, { color: theme.colors.foreground }]}
          />
          {hasSearchQuery ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("bots.cancelAction")}
              hitSlop={4}
              onPress={() => setQuery("")}
              style={styles.clearSearchBtn}
            >
              <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={onCreateThread}
          style={[
            styles.toolbarBtn,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              opacity: busy ? 0.5 : 1,
            },
          ]}
        >
          <Icon name="Plus" size={12} color={theme.colors.accent} />
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
            {t("bots.newThreadAction")}
          </Text>
        </Pressable>

        {hasBatchArchive && activeNonPrimaryIds.size > 0 ? (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => {
              setExpandedMenuThreadId(null);
              setMultiSelect((prev) => {
                if (prev) {
                  setSelectedIds([]);
                }
                return !prev;
              });
            }}
            style={[
              styles.toolbarBtn,
              {
                backgroundColor: multiSelect ? theme.colors.surface2 : theme.colors.surface1,
                borderColor: multiSelect ? theme.colors.accent : theme.colors.border,
                opacity: busy ? 0.5 : 1,
              },
            ]}
          >
            <Text
              style={{
                color: multiSelect ? theme.colors.accent : theme.colors.foreground,
                fontSize: 12,
                fontWeight: "500",
              }}
            >
              {multiSelect
                ? t("bots.threadPickerMultiSelectCancel")
                : t("bots.threadPickerMultiSelect")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {multiSelect ? (
        <View
          style={[
            styles.multiBar,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {t("bots.threadPickerSelectedCount", { count: selectableSelectedIds.length })}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={busy || selectableSelectedIds.length === 0}
            onPress={() => {
              const targetIds = [...selectableSelectedIds];
              setSelectedIds([]);
              setMultiSelect(false);
              onBatchArchiveIds(targetIds);
            }}
            style={[
              styles.batchArchiveBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: busy || selectableSelectedIds.length === 0 ? 0.45 : 1,
              },
            ]}
          >
            <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
              {t("bots.threadPickerArchiveSelected", { count: selectableSelectedIds.length })}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {grouped.totalMatched === 0 ? (
        <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
          {hasSearchQuery
            ? t("bots.threadPickerEmptySearch", { query: query.trim() })
            : t("bots.threadPickerEmptyAll")}
        </Text>
      ) : null}

      {grouped.human.length > 0 ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
            {t("bots.threadPickerGroupHuman", { count: grouped.human.length })}
          </Text>
          <View style={styles.groupList}>{grouped.human.map(renderThreadRow)}</View>
        </View>
      ) : null}

      {grouped.delegation.length > 0 ? (
        <View style={styles.sectionBlock}>
          <View style={styles.groupHeaderRow}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setDelegationCollapsedOverride(delegationExpanded)}
              style={styles.groupToggleBtn}
            >
              <Icon
                name={delegationExpanded ? "ChevronDown" : "ChevronRight"}
                size={13}
                color={theme.colors.foregroundMuted}
              />
              <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
                {t("bots.threadPickerGroupDelegation", { count: grouped.delegation.length })}
              </Text>
            </Pressable>
            {hasBatchArchive && grouped.settledDelegationCount > 0 ? (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={onBatchArchiveSettled}
                style={[
                  styles.settledBtn,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    opacity: busy ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="Archive" size={11} color={theme.colors.foregroundMuted} />
                <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "500" }}>
                  {t("bots.threadPickerArchiveSettled", {
                    count: grouped.settledDelegationCount,
                  })}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {delegationExpanded ? (
            <View style={styles.groupList}>{grouped.delegation.map(renderThreadRow)}</View>
          ) : null}
        </View>
      ) : null}

      {grouped.schedule.length > 0 ? (
        <View style={styles.sectionBlock}>
          <View style={styles.groupHeaderRow}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setScheduleCollapsedOverride(scheduleExpanded)}
              style={styles.groupToggleBtn}
            >
              <Icon
                name={scheduleExpanded ? "ChevronDown" : "ChevronRight"}
                size={13}
                color={theme.colors.foregroundMuted}
              />
              <Text style={[styles.groupTitle, { color: theme.colors.foregroundMuted }]}>
                {t("bots.threadPickerGroupSchedule", { count: grouped.schedule.length })}
              </Text>
            </Pressable>
          </View>
          {scheduleExpanded ? (
            <View style={styles.groupList}>{grouped.schedule.map(renderThreadRow)}</View>
          ) : null}
        </View>
      ) : null}

      {archivedCount > 0 ? (
        <Pressable
          accessibilityRole="button"
          onPress={onOpenArchived}
          style={[
            styles.archivedFooterBtn,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Icon name="Archive" size={13} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
            {t("bots.archivedThreadsAction", { count: archivedCount })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function ThreadPickerModal({
  open,
  onOpenChange,
  threads,
  theme,
  ...rest
}: ThreadPickerModalProps) {
  const { t } = useTeamCollabTranslation();
  const [resetSignal, setResetSignal] = useState(0);

  useEffect(() => {
    if (open) {
      setResetSignal((n) => n + 1);
    }
  }, [open]);

  const activeCount = useMemo(() => threads.filter((thr) => !thr.archivedAt).length, [threads]);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t("bots.threadPickerTitle", { count: activeCount })}
      icon={<Icon name="MessageSquare" size={16} color={theme.colors.accent} />}
    >
      <Modal.Content>
        <ThreadPickerBody theme={theme} threads={threads} resetSignal={resetSignal} {...rest} />
      </Modal.Content>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 12,
  },
  toolbar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  searchBox: {
    flex: 1,
    minWidth: 180,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    paddingVertical: 0,
  },
  clearSearchBtn: {
    padding: 2,
  },
  toolbarBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  multiBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  batchArchiveBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
  },
  emptyText: {
    fontSize: 12,
    textAlign: "center",
    paddingVertical: 16,
  },
  sectionBlock: {
    gap: 6,
  },
  groupHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  groupToggleBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 2,
    flexShrink: 1,
  },
  groupTitle: {
    fontSize: 11,
    fontWeight: "700",
    letterSpacing: 0.3,
  },
  settledBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  groupList: {
    gap: 6,
  },
  rowCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  rowOuter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  rowExpandedActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    borderTopWidth: 1,
    paddingTop: 7,
  },
  expandedActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
  },
  expandedActionText: {
    fontSize: 11,
    fontWeight: "500",
  },
  checkboxBtn: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  rowTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    flexShrink: 0,
  },
  rowTitleText: {
    fontSize: 13,
    flex: 1,
    minWidth: 0,
  },
  rowMetaLine: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  metaTag: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 5,
    borderWidth: 1,
  },
  metaTagText: {
    fontSize: 10,
    fontWeight: "600",
  },
  metaText: {
    fontSize: 11,
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  iconActionBtn: {
    width: 26,
    height: 26,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  archivedFooterBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
  },
});
