import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { getPaseoClient, useHosts, useTranslation } from "@getpaseo/plugin/client";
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
import { messages } from "./messages.js";
import { ActionButton } from "./ui-primitives.js";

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
  const { t } = useTranslation(messages);
  const toast = useToast();
  const hosts = useHosts();

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [archiving, setArchiving] = useState(false);

  const latestItemsByKeyRef = useRef(itemsByKey);
  latestItemsByKeyRef.current = itemsByKey;

  const latestHostsRef = useRef(hosts);
  latestHostsRef.current = hosts;

  const summary = useMemo(
    () => summarizeBatchArchiveSelection(items, selectedKeys, actingMemberId),
    [actingMemberId, items, selectedKeys],
  );

  useEffect(() => {
    if (summary.executableItems.length === 0 && confirmOpen && !archiving) {
      setConfirmOpen(false);
    }
  }, [archiving, confirmOpen, summary.executableItems.length]);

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

  const executableCount = summary.executableItems.length;
  const hasRisks = summary.requiresRiskConfirmation;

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
          disabled={archiving}
          theme={theme}
          compactLayout={compactLayout}
          onPress={onExitBatchMode}
        />
      </View>

      {confirmOpen ? (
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
                        style={[
                          styles.riskReasonPill,
                          {
                            backgroundColor: theme.colors.surface2,
                            borderColor: theme.colors.statusDanger,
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
      ) : (
        <View style={styles.selectionControlsRow}>
          <View style={styles.selectionLeftActions}>
            <ActionButton
              label={t("batchArchive.selectSafeMergedAction")}
              variant="outline"
              compactSize
              disabled={archiving}
              theme={theme}
              compactLayout={compactLayout}
              onPress={handleSelectSafeMerged}
            />
            <ActionButton
              label={t("batchArchive.selectIdleOver7dAction")}
              variant="outline"
              compactSize
              disabled={archiving}
              theme={theme}
              compactLayout={compactLayout}
              onPress={handleSelectIdleOver7Days}
            />
            {selectedKeys.size > 0 ? (
              <ActionButton
                label={t("batchArchive.clearSelectionAction")}
                variant="ghost"
                compactSize
                disabled={archiving}
                theme={theme}
                compactLayout={compactLayout}
                onPress={() => onChangeSelectedKeys([])}
              />
            ) : null}
          </View>
          <ActionButton
            label={t("batchArchive.archiveCountAction", { count: executableCount })}
            variant={hasRisks ? "danger" : "primary"}
            compactSize
            disabled={archiving || executableCount === 0}
            theme={theme}
            compactLayout={compactLayout}
            onPress={() => setConfirmOpen(true)}
          />
        </View>
      )}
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
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  riskReasonText: {
    fontSize: 10,
    fontWeight: "400",
  },
  actionsRowRight: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
});
