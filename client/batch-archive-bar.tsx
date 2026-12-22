import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { getPaseoClient, useHosts } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  classifyBatchArchiveCandidate,
  selectIdleOverDaysKeys,
  selectSafeCleanMergedKeys,
  summarizeBatchArchiveSelection,
  verifyWorkspaceArchiveResult,
  type BatchArchiveRiskReason,
} from "../shared/batch-archive.js";
import type { SidebarWorkspaceItem } from "../shared/sidebar-model.js";
import { withColorAlpha } from "./appearance.js";
import { getTeamCollabHostEntry, refreshHostSnapshot } from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { ActionButton } from "./ui-primitives.js";
import { getDefaultMemberId } from "./web.js";

export const DEFAULT_BATCH_CONCURRENCY_PER_HOST = 3;

export interface ExecuteGuardedBatchArchiveParams {
  selectedKeys: readonly string[];
  actingMemberId: string | null;
  getLatestItemsByKey: () => ReadonlyMap<string, SidebarWorkspaceItem>;
  isHostOnline: (hostId: string) => boolean;
  archiveOnHost?: (
    hostId: string,
    workspaceId: string,
  ) => Promise<{ error?: unknown; archivedAt?: string | null }>;
  maxConcurrencyPerHost?: number;
}

export interface ExecuteGuardedBatchArchiveResult {
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  retainedKeys: string[];
  firstError: string | null;
}

export async function executeGuardedBatchArchive(
  params: ExecuteGuardedBatchArchiveParams,
): Promise<ExecuteGuardedBatchArchiveResult> {
  const {
    selectedKeys,
    actingMemberId,
    getLatestItemsByKey,
    isHostOnline,
    archiveOnHost = (hostId, workspaceId) => getPaseoClient(hostId).workspaces.archive(workspaceId),
    maxConcurrencyPerHost = DEFAULT_BATCH_CONCURRENCY_PER_HOST,
  } = params;

  const concurrency = Math.max(1, Math.floor(maxConcurrencyPerHost));
  const uniqueKeys = Array.from(new Set(selectedKeys));
  const initialMap = getLatestItemsByKey();

  let succeededCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  const retainedSet = new Set<string>();
  let firstError: string | null = null;

  const bucketsByHost = new Map<string, string[]>();

  for (const key of uniqueKeys) {
    const item = initialMap.get(key);
    if (!item) {
      continue;
    }
    if (!isHostOnline(item.hostId)) {
      skippedCount += 1;
      retainedSet.add(key);
      continue;
    }
    if (classifyBatchArchiveCandidate(item, actingMemberId).tier === "forbidden") {
      skippedCount += 1;
      retainedSet.add(key);
      continue;
    }
    let hostQueue = bucketsByHost.get(item.hostId);
    if (!hostQueue) {
      hostQueue = [];
      bucketsByHost.set(item.hostId, hostQueue);
    }
    hostQueue.push(key);
  }

  const runHostBucket = async (hostKeys: readonly string[]) => {
    let cursor = 0;
    const workerCount = Math.min(concurrency, hostKeys.length);

    const runWorker = async () => {
      while (cursor < hostKeys.length) {
        const currentIdx = cursor;
        cursor += 1;
        const key = hostKeys[currentIdx];
        if (!key) continue;

        const latestItem = getLatestItemsByKey().get(key);
        if (!latestItem) {
          continue;
        }
        if (
          !isHostOnline(latestItem.hostId) ||
          classifyBatchArchiveCandidate(latestItem, actingMemberId).tier === "forbidden"
        ) {
          skippedCount += 1;
          retainedSet.add(key);
          continue;
        }

        try {
          const response = await archiveOnHost(latestItem.hostId, latestItem.workspaceId);
          const check = verifyWorkspaceArchiveResult(response);
          if (check.ok) {
            succeededCount += 1;
          } else {
            failedCount += 1;
            retainedSet.add(key);
            if (firstError === null) {
              firstError = check.error;
            }
          }
        } catch (err) {
          failedCount += 1;
          retainedSet.add(key);
          if (firstError === null) {
            firstError = err instanceof Error ? err.message : String(err);
          }
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);
  };

  await Promise.all(Array.from(bucketsByHost.values(), (hostKeys) => runHostBucket(hostKeys)));

  const retainedKeys = uniqueKeys.filter((k) => retainedSet.has(k));

  return {
    succeededCount,
    failedCount,
    skippedCount,
    retainedKeys,
    firstError,
  };
}

export interface BatchArchiveBarProps {
  items: readonly SidebarWorkspaceItem[];
  itemsByKey: ReadonlyMap<string, SidebarWorkspaceItem>;
  selectedKeys: ReadonlySet<string>;
  actingMemberId: string | null;
  activeWorkspaceKey?: string | null;
  compactLayout: boolean;
  mono: string;
  theme: PluginTheme;
  onChangeSelectedKeys(nextKeys: string[]): void;
  onExitBatchMode(): void;
}

export const BatchArchiveBar = memo(function BatchArchiveBar({
  items,
  itemsByKey,
  selectedKeys,
  actingMemberId,
  activeWorkspaceKey = null,
  compactLayout,
  mono,
  theme,
  onChangeSelectedKeys,
  onExitBatchMode,
}: BatchArchiveBarProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const hosts = useHosts();

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [quickSelectOpen, setQuickSelectOpen] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [renameConfirmOpen, setRenameConfirmOpen] = useState(false);
  const [renamingBatch, setRenamingBatch] = useState(false);
  const [forceOverwriteLocked, setForceOverwriteLocked] = useState(false);
  const [renameProgress, setRenameProgress] = useState<{ done: number; total: number } | null>(
    null,
  );

  const latestItemsByKeyRef = useRef(itemsByKey);
  latestItemsByKeyRef.current = itemsByKey;

  const latestHostsRef = useRef(hosts);
  latestHostsRef.current = hosts;

  const summary = useMemo(
    () => summarizeBatchArchiveSelection(items, selectedKeys, actingMemberId),
    [actingMemberId, items, selectedKeys],
  );

  const selectedItemsForRename = useMemo(() => {
    const out: SidebarWorkspaceItem[] = [];
    for (const key of selectedKeys) {
      const item = itemsByKey.get(key);
      if (item) {
        out.push(item);
      }
    }
    return out;
  }, [itemsByKey, selectedKeys]);

  const lockedSelectedCount = useMemo(
    () => selectedItemsForRename.filter((it) => Boolean(it.naming?.locked)).length,
    [selectedItemsForRename],
  );

  useEffect(() => {
    if (summary.executableItems.length === 0 && confirmOpen && !archiving) {
      setConfirmOpen(false);
    }
  }, [archiving, confirmOpen, summary.executableItems.length]);

  useEffect(() => {
    if (selectedItemsForRename.length === 0 && renameConfirmOpen && !renamingBatch) {
      setRenameConfirmOpen(false);
      setForceOverwriteLocked(false);
    }
  }, [renameConfirmOpen, renamingBatch, selectedItemsForRename.length]);

  const formatRiskReason = useCallback(
    (reason: BatchArchiveRiskReason): string => {
      switch (reason) {
        case "unknown_git_state":
          return t("batchArchive.riskUnknownGitState");
        case "dirty_worktree":
          return t("batchArchive.riskDirtyWorktree");
        case "unpushed_commits":
          return t("batchArchive.riskUnpushedCommits");
        case "unclaimed_workspace":
          return t("batchArchive.riskUnclaimedWorkspace");
        case "teammate_owned":
          return t("batchArchive.riskTeammateOwned");
        case "unmerged_or_no_pr":
          return t("batchArchive.riskUnmergedOrNoPr");
        case "shared_git_checkout":
          return t("batchArchive.riskSharedDirectory");
      }
    },
    [t],
  );

  const handleSelectSafeMerged = useCallback(() => {
    if (!actingMemberId) {
      toast.show(t("batchArchive.noPerspectiveToast"), { variant: "info" });
      return;
    }
    const safeKeys = selectSafeCleanMergedKeys(items, actingMemberId);
    if (safeKeys.length === 0) {
      toast.show(t("batchArchive.noSafeCandidatesToast", { id: actingMemberId }), {
        variant: "info",
      });
      return;
    }
    setConfirmOpen(false);
    onChangeSelectedKeys(safeKeys);
  }, [actingMemberId, items, onChangeSelectedKeys, t, toast]);

  const handleSelectIdleOver7Days = useCallback(() => {
    const idleKeys = selectIdleOverDaysKeys(items, actingMemberId, {
      days: 7,
      activeWorkspaceKey,
    });
    if (idleKeys.length === 0) {
      toast.show(t("batchArchive.noIdleCandidatesToast"), { variant: "info" });
      return;
    }
    setConfirmOpen(false);
    onChangeSelectedKeys(idleKeys);
  }, [actingMemberId, activeWorkspaceKey, items, onChangeSelectedKeys, t, toast]);

  const handleExecuteArchive = useCallback(async () => {
    if (archiving || summary.executableItems.length === 0) {
      return;
    }
    setArchiving(true);
    try {
      const targetKeys = summary.executableItems.map((it) => it.key);
      const result = await executeGuardedBatchArchive({
        selectedKeys: targetKeys,
        actingMemberId,
        getLatestItemsByKey: () => latestItemsByKeyRef.current,
        isHostOnline: (hostId) => {
          const currentHosts = latestHostsRef.current;
          if (currentHosts.length === 0) {
            return true;
          }
          const matching = currentHosts.find((h) => h.serverId === hostId);
          if (!matching) {
            return true;
          }
          return matching.status === "online";
        },
      });

      const failedTotal = result.failedCount + result.skippedCount;
      const errDetail = result.firstError ?? t("batchArchive.skippedOfflineOrRunning");

      if (failedTotal === 0) {
        onChangeSelectedKeys([]);
        setConfirmOpen(false);
        onExitBatchMode();
        if (result.succeededCount > 0) {
          toast.show(t("batchArchive.toastSuccess", { count: result.succeededCount }), {
            variant: "success",
          });
        }
        return;
      }

      onChangeSelectedKeys(result.retainedKeys);
      setConfirmOpen(false);

      if (result.succeededCount > 0) {
        toast.error(
          t("batchArchive.toastPartial", {
            succeeded: result.succeededCount,
            failed: failedTotal,
            error: errDetail,
          }),
        );
      } else {
        toast.error(
          t("batchArchive.toastAllFailed", {
            failed: failedTotal,
            error: errDetail,
          }),
        );
      }
    } finally {
      setArchiving(false);
    }
  }, [
    actingMemberId,
    archiving,
    onChangeSelectedKeys,
    onExitBatchMode,
    summary.executableItems,
    t,
    toast,
  ]);

  const handleExecuteBatchRename = useCallback(async () => {
    if (renamingBatch || selectedItemsForRename.length === 0) {
      return;
    }
    setRenamingBatch(true);
    const total = selectedItemsForRename.length;
    setRenameProgress({ done: 0, total });

    try {
      const byHost = new Map<string, string[]>();
      for (const it of selectedItemsForRename) {
        const list = byHost.get(it.hostId) ?? [];
        list.push(it.workspaceId);
        byHost.set(it.hostId, list);
      }

      let succeeded = 0;
      let skippedLocked = 0;
      let skippedEmpty = 0;
      let degraded = 0;
      let failed = 0;
      let processed = 0;
      const actorMemberId = getDefaultMemberId();

      const CHUNK_SIZE = 3;
      for (const [hostId, wsIds] of byHost.entries()) {
        const hostEntry = getTeamCollabHostEntry(hostId);
        if (!hostEntry?.batchNamingWorkspaces) {
          failed += wsIds.length;
          processed += wsIds.length;
          setRenameProgress({ done: processed, total });
          continue;
        }
        for (let i = 0; i < wsIds.length; i += CHUNK_SIZE) {
          const chunk = wsIds.slice(i, i + CHUNK_SIZE);
          try {
            const res = await hostEntry.batchNamingWorkspaces({
              workspaceIds: chunk,
              forceOverwriteLocked,
              actorMemberId,
            });
            succeeded += res.succeededCount;
            skippedLocked += res.skippedLockedCount;
            skippedEmpty += res.skippedEmptyCount ?? 0;
            degraded += res.degradedCount;
            failed += res.failedCount;
          } catch {
            failed += chunk.length;
          }
          processed += chunk.length;
          setRenameProgress({ done: Math.min(total, processed), total });
        }
        void refreshHostSnapshot(hostId, wsIds).catch(() => {});
      }

      setRenameConfirmOpen(false);
      setForceOverwriteLocked(false);
      onChangeSelectedKeys([]);
      onExitBatchMode();

      if (failed === 0 && skippedLocked === 0 && skippedEmpty === 0 && degraded === 0) {
        toast.show(t("batchRename.toastSuccess", { count: succeeded }), { variant: "success" });
      } else {
        toast.show(
          t("batchRename.toastSummary", {
            succeeded,
            skippedLocked,
            skippedEmpty,
            degraded,
            failed,
          }),
          { variant: failed > 0 ? "info" : "success" },
        );
      }
    } finally {
      setRenamingBatch(false);
      setRenameProgress(null);
      setForceOverwriteLocked(false);
    }
  }, [
    forceOverwriteLocked,
    onChangeSelectedKeys,
    onExitBatchMode,
    renamingBatch,
    selectedItemsForRename,
    t,
    toast,
  ]);

  const executableCount = summary.executableItems.length;
  const renameCount = selectedItemsForRename.length;
  const hasRisks = summary.requiresRiskConfirmation;
  const busy = archiving || renamingBatch;

  let borderColor = theme.colors.border;
  if (confirmOpen && hasRisks) {
    borderColor = theme.colors.statusDanger;
  } else if (executableCount > 0) {
    borderColor = theme.colors.accent;
  }

  let confirmButtonLabel = t("batchArchive.confirmArchiveAction");
  if (archiving) {
    confirmButtonLabel = t("batchArchive.archivingAction");
  } else if (hasRisks) {
    confirmButtonLabel = t("batchArchive.confirmRiskyArchiveAction", {
      count: executableCount,
    });
  }

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.surface1,
          borderColor,
        },
      ]}
    >
      {/* Top Status Row */}
      <View style={styles.headerRow}>
        <View style={styles.headerTitleGroup}>
          <Icon
            name="Archive"
            size={13}
            color={hasRisks && confirmOpen ? theme.colors.statusDanger : theme.colors.accent}
          />
          <Text style={[styles.headingText, { color: theme.colors.foreground }]}>
            {t("batchArchive.heading")}
          </Text>
          <Text
            style={[
              styles.selectedCountText,
              { color: theme.colors.foregroundMuted, fontFamily: mono },
            ]}
          >
            {t("batchArchive.selectedCount", { count: executableCount })}
          </Text>
        </View>
        <ActionButton
          label={t("batchArchive.cancelAction")}
          variant="ghost"
          compactSize
          disabled={busy}
          theme={theme}
          compactLayout={compactLayout}
          onPress={onExitBatchMode}
        />
      </View>

      {renameConfirmOpen ? (
        <View style={styles.confirmBlock}>
          <View style={styles.confirmPromptRow}>
            <Icon name="Sparkles" size={14} color={theme.colors.accent} />
            <Text style={[styles.confirmPromptText, { color: theme.colors.foreground }]}>
              {t("batchRename.confirmPrompt", {
                count: renameCount,
                locked: lockedSelectedCount,
              })}
            </Text>
          </View>
          <Pressable
            disabled={renamingBatch}
            onPress={() => setForceOverwriteLocked((prev) => !prev)}
            style={({ pressed }) => [
              styles.overwriteToggleRow,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: forceOverwriteLocked ? theme.colors.accent : theme.colors.border,
              },
              pressed && { opacity: 0.8 },
            ]}
          >
            <Icon
              name={forceOverwriteLocked ? "CheckSquare" : "Square"}
              size={14}
              color={forceOverwriteLocked ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text style={[styles.overwriteToggleText, { color: theme.colors.foreground }]}>
              {t("batchRename.forceOverwriteLabel")}
            </Text>
          </Pressable>
          <View style={styles.actionsRowRight}>
            <ActionButton
              label={t("batchArchive.backToSelectionAction")}
              variant="ghost"
              compactSize
              disabled={renamingBatch}
              theme={theme}
              compactLayout={compactLayout}
              onPress={() => {
                setRenameConfirmOpen(false);
                setForceOverwriteLocked(false);
              }}
            />
            <ActionButton
              label={
                renamingBatch && renameProgress
                  ? t("batchRename.runningProgress", {
                      done: renameProgress.done,
                      total: renameProgress.total,
                    })
                  : t("batchRename.confirmAction", { count: renameCount })
              }
              variant="primary"
              compactSize
              disabled={renamingBatch || renameCount === 0}
              theme={theme}
              compactLayout={compactLayout}
              onPress={() => void handleExecuteBatchRename()}
            />
          </View>
        </View>
      ) : null}

      {!renameConfirmOpen && confirmOpen ? (
        <View style={styles.confirmBlock}>
          <View style={styles.confirmPromptRow}>
            {hasRisks ? (
              <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
            ) : null}
            <Text
              style={[
                styles.confirmPromptText,
                {
                  color: hasRisks ? theme.colors.statusDanger : theme.colors.foreground,
                },
              ]}
            >
              {hasRisks
                ? t("batchArchive.confirmRiskyPrompt", { count: summary.riskyItems.length })
                : t("batchArchive.confirmSafePrompt", { count: executableCount })}
            </Text>
          </View>

          {hasRisks ? (
            <ScrollView
              style={styles.riskyListScroll}
              contentContainerStyle={styles.riskyListContent}
            >
              {summary.riskyItems.map((entry) => (
                <View
                  key={entry.item.key}
                  style={[
                    styles.riskyItemCard,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[styles.riskyItemTitle, { color: theme.colors.foreground }]}
                  >
                    {entry.item.title}
                  </Text>
                  <View style={styles.riskyReasonsWrap}>
                    {entry.riskReasons.map((reason) => (
                      <View
                        key={reason}
                        testID={`batch-archive-risk-pill-${entry.item.key}-${reason}`}
                        style={[
                          styles.riskReasonPill,
                          {
                            backgroundColor: withColorAlpha(theme.colors.statusDanger, 0.08),
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[styles.riskReasonText, { color: theme.colors.statusDanger }]}
                        >
                          {formatRiskReason(reason)}
                        </Text>
                      </View>
                    ))}
                  </View>
                </View>
              ))}
            </ScrollView>
          ) : null}

          <View style={styles.actionsRowRight}>
            <ActionButton
              label={t("batchArchive.backToSelectionAction")}
              variant="ghost"
              compactSize
              disabled={archiving}
              theme={theme}
              compactLayout={compactLayout}
              onPress={() => setConfirmOpen(false)}
            />
            <ActionButton
              label={confirmButtonLabel}
              variant={hasRisks ? "danger" : "primary"}
              compactSize
              disabled={archiving || executableCount === 0}
              theme={theme}
              compactLayout={compactLayout}
              onPress={() => void handleExecuteArchive()}
            />
          </View>
        </View>
      ) : null}

      {!renameConfirmOpen && !confirmOpen ? (
        <View style={styles.selectionControlsStack}>
          <View style={styles.selectionControlsRow}>
            <View style={styles.selectionLeftActions}>
              <Pressable
                testID="batch-archive-quick-select-trigger"
                accessibilityRole="button"
                accessibilityState={{ expanded: quickSelectOpen, disabled: busy }}
                disabled={busy}
                hitSlop={compactLayout ? 4 : 2}
                onPress={() => setQuickSelectOpen((prev) => !prev)}
                style={({ pressed }) => [
                  styles.quickSelectTrigger,
                  {
                    minHeight: compactLayout ? 36 : 28,
                    backgroundColor: quickSelectOpen
                      ? theme.colors.surface2
                      : theme.colors.surface0,
                    borderColor: quickSelectOpen ? theme.colors.accent : theme.colors.border,
                    opacity: busy ? 0.5 : 1,
                  },
                  pressed && !busy && { opacity: 0.78 },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.quickSelectTriggerText, { color: theme.colors.foreground }]}
                >
                  {t("batchArchive.quickSelectTrigger")}
                </Text>
              </Pressable>
            </View>
            <View style={styles.selectionRightActions}>
              <ActionButton
                label={t("batchRename.triggerAction", { count: renameCount })}
                variant="outline"
                compactSize
                disabled={busy || renameCount === 0}
                theme={theme}
                compactLayout={compactLayout}
                onPress={() => {
                  setQuickSelectOpen(false);
                  setConfirmOpen(false);
                  setRenameConfirmOpen(true);
                }}
              />
              <ActionButton
                label={t("batchArchive.archiveCountAction", { count: executableCount })}
                variant={hasRisks ? "danger" : "primary"}
                compactSize
                disabled={busy || executableCount === 0}
                theme={theme}
                compactLayout={compactLayout}
                onPress={() => {
                  setQuickSelectOpen(false);
                  setRenameConfirmOpen(false);
                  setConfirmOpen(true);
                }}
              />
            </View>
          </View>
          {quickSelectOpen ? (
            <View
              testID="batch-archive-quick-select-menu"
              style={[
                styles.quickSelectMenu,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <ActionButton
                label={t("batchArchive.selectSafeMergedAction")}
                variant="outline"
                compactSize
                disabled={busy}
                theme={theme}
                compactLayout={compactLayout}
                onPress={() => {
                  setQuickSelectOpen(false);
                  handleSelectSafeMerged();
                }}
              />
              <ActionButton
                label={t("batchArchive.selectIdleOver7dAction")}
                variant="outline"
                compactSize
                disabled={busy}
                theme={theme}
                compactLayout={compactLayout}
                onPress={() => {
                  setQuickSelectOpen(false);
                  handleSelectIdleOver7Days();
                }}
              />
              {selectedKeys.size > 0 ? (
                <ActionButton
                  label={t("batchArchive.clearSelectionAction")}
                  variant="ghost"
                  compactSize
                  disabled={busy}
                  theme={theme}
                  compactLayout={compactLayout}
                  onPress={() => {
                    setQuickSelectOpen(false);
                    onChangeSelectedKeys([]);
                  }}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    marginHorizontal: 8,
    marginTop: 4,
    padding: 8,
    borderRadius: 8,
    borderWidth: 1,
    gap: 8,
    zIndex: 42,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  headerTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    minWidth: 0,
  },
  headingText: {
    fontSize: 12,
    fontWeight: "500",
  },
  selectedCountText: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  selectionControlsStack: {
    gap: 6,
  },
  selectionControlsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  selectionLeftActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  quickSelectTrigger: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
  },
  quickSelectTriggerText: {
    fontSize: 12,
    fontWeight: "500",
  },
  quickSelectMenu: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    padding: 6,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  confirmBlock: {
    gap: 8,
  },
  confirmPromptRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  confirmPromptText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "400",
  },
  riskyListScroll: {
    maxHeight: 156,
  },
  riskyListContent: {
    gap: 4,
  },
  riskyItemCard: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  riskyItemTitle: {
    fontSize: 12,
    fontWeight: "500",
  },
  riskyReasonsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  riskReasonPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 4,
    borderWidth: 0,
  },
  riskReasonText: {
    fontSize: 12,
    fontWeight: "500",
  },
  actionsRowRight: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
  selectionRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  overwriteToggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  overwriteToggleText: {
    flex: 1,
    fontSize: 12,
  },
});
