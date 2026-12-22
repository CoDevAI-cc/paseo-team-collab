import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  BotEvolutionTargetSchema,
  sortPendingEvolutionItems,
  type BotEvolutionTarget,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import {
  useCrossHostPendingEvolutions,
  type HostBotEvolutionPendingItem,
} from "./bot-evolution-hooks.js";
import {
  EvolutionProposalItem,
  type EvolutionProposalItemModel,
} from "./bot-evolution-proposals.js";
import {
  getTeamCollabHostEntry,
  notifyTeamBotsChanged,
  openHostBotWorkbench,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { useDefaultMemberId } from "./web.js";

type LearningTargetFilter = "all" | BotEvolutionTarget;

const TARGET_FILTERS: readonly LearningTargetFilter[] = [
  "all",
  "knowledge",
  "private_skill",
  "user_override",
  "agents",
  "soul",
];

function parseInitialTargetFilter(raw: unknown): LearningTargetFilter {
  const parsed = BotEvolutionTargetSchema.safeParse(raw);
  return parsed.success ? parsed.data : "all";
}

interface BotLearningGroup {
  groupKey: string;
  hostId: string;
  botId: string;
  botName: string;
  latestCreatedAt: string;
  knowledgeItems: HostBotEvolutionPendingItem[];
  otherItems: HostBotEvolutionPendingItem[];
  totalCount: number;
}

export function BotLearningTab({ theme, layout, params }: PluginScreenProps) {
  const { t } = useTeamCollabTranslation();
  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const toast = useToast();
  const [defaultMemberId] = useDefaultMemberId();

  const paramActorMemberId =
    typeof params.actorMemberId === "string" && params.actorMemberId.trim()
      ? params.actorMemberId.trim()
      : null;
  const effectiveActorMemberId = defaultMemberId ?? paramActorMemberId;

  const [targetFilter, setTargetFilter] = useState<LearningTargetFilter>(() =>
    parseInitialTargetFilter(params.target),
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const inFlightOpRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (params.target) {
      setTargetFilter(parseInitialTargetFilter(params.target));
    }
  }, [params.target]);

  const {
    items: allItems,
    loading,
    error,
    hostCount,
    reload,
  } = useCrossHostPendingEvolutions({
    actorMemberId: effectiveActorMemberId,
  });

  const filteredItems = useMemo(() => {
    if (targetFilter === "all") return allItems;
    return allItems.filter((item) => item.target === targetFilter);
  }, [allItems, targetFilter]);

  const groups = useMemo<BotLearningGroup[]>(() => {
    const map = new Map<string, HostBotEvolutionPendingItem[]>();
    for (const item of filteredItems) {
      const groupKey = `${item.hostId}:${item.botId}`;
      const list = map.get(groupKey);
      if (list) {
        list.push(item);
      } else {
        map.set(groupKey, [item]);
      }
    }
    const result: BotLearningGroup[] = [];
    for (const [groupKey, rawList] of map.entries()) {
      const sorted = sortPendingEvolutionItems(rawList);
      const first = sorted[0]!;
      const latestCreatedAt = sorted.reduce(
        (max, entry) => (entry.createdAt > max ? entry.createdAt : max),
        first.createdAt,
      );
      result.push({
        groupKey,
        hostId: first.hostId,
        botId: first.botId,
        botName: first.botName,
        latestCreatedAt,
        knowledgeItems: sorted.filter((entry) => entry.riskTier === "low"),
        otherItems: sorted.filter((entry) => entry.riskTier !== "low"),
        totalCount: sorted.length,
      });
    }
    result.sort((a, b) => {
      const timeCmp = b.latestCreatedAt.localeCompare(a.latestCreatedAt);
      if (timeCmp !== 0) return timeCmp;
      const nameCmp = a.botName.localeCompare(b.botName);
      if (nameCmp !== 0) return nameCmp;
      return a.groupKey.localeCompare(b.groupKey);
    });
    return result;
  }, [filteredItems]);

  const handleResolveSingle = useCallback(
    async (
      item: HostBotEvolutionPendingItem,
      _proposalModel: EvolutionProposalItemModel,
      decision: "accept" | "reject",
    ) => {
      if (!effectiveActorMemberId) {
        toast.error(t("bots.needActorNotice"));
        return;
      }
      if (!item.canEdit || inFlightOpRef.current !== null) return;
      const hostEntry = getTeamCollabHostEntry(item.hostId);
      if (!hostEntry?.resolveBotEvolution) return;
      const opKey = `single:${item.hostId}:${item.proposalId}`;
      inFlightOpRef.current = opKey;
      setBusyKey(opKey);
      try {
        await hostEntry.resolveBotEvolution({
          botId: item.botId,
          proposalId: item.proposalId,
          actorMemberId: effectiveActorMemberId,
          decision,
        });
        notifyTeamBotsChanged();
        await reload();
      } catch (err) {
        if (mountedRef.current) {
          toast.error(
            t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
          );
        }
      } finally {
        if (inFlightOpRef.current === opKey) {
          inFlightOpRef.current = null;
        }
        if (mountedRef.current) {
          setBusyKey((curr) => (curr === opKey ? null : curr));
        }
      }
    },
    [effectiveActorMemberId, reload, t, toast],
  );

  const handleBatchAcceptKnowledge = useCallback(
    async (group: BotLearningGroup) => {
      if (!effectiveActorMemberId) {
        toast.error(t("bots.needActorNotice"));
        return;
      }
      if (group.knowledgeItems.length === 0 || inFlightOpRef.current !== null) return;
      if (!group.knowledgeItems.every((entry) => entry.canEdit)) return;
      const hostEntry = getTeamCollabHostEntry(group.hostId);
      if (!hostEntry?.batchAcceptBotEvolutions) return;
      const opKey = `batch:${group.groupKey}`;
      inFlightOpRef.current = opKey;
      setBusyKey(opKey);
      try {
        const res = await hostEntry.batchAcceptBotEvolutions({
          botId: group.botId,
          proposalIds: group.knowledgeItems.map((entry) => entry.proposalId),
          actorMemberId: effectiveActorMemberId,
        });
        notifyTeamBotsChanged();
        if (mountedRef.current) {
          toast.show(t("bots.learningBatchAcceptSuccess", { count: res.accepted.length }), {
            variant: "success",
          });
        }
        await reload();
      } catch (err) {
        if (mountedRef.current) {
          toast.error(
            t("bots.toastError", { error: err instanceof Error ? err.message : String(err) }),
          );
        }
      } finally {
        if (inFlightOpRef.current === opKey) {
          inFlightOpRef.current = null;
        }
        if (mountedRef.current) {
          setBusyKey((curr) => (curr === opKey ? null : curr));
        }
      }
    },
    [effectiveActorMemberId, reload, t, toast],
  );

  const getFilterLabel = (filter: LearningTargetFilter): string => {
    switch (filter) {
      case "all":
        return t("bots.learningFilterAll");
      case "knowledge":
        return t("bots.learningFilterKnowledge");
      case "private_skill":
        return t("bots.learningFilterSkill");
      case "user_override":
        return t("bots.learningFilterUserOverride");
      case "agents":
        return t("bots.learningFilterAgents");
      case "soul":
        return t("bots.learningFilterSoul");
      default: {
        const _exhaustive: never = filter;
        return _exhaustive;
      }
    }
  };

  const showHostTag = hostCount > 1;

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.surface0 }]}>
      <View
        style={[
          styles.header,
          { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
        ]}
      >
        <View style={styles.headerTopRow}>
          <View style={styles.titleRow}>
            <Icon name="Sparkles" size={16} color={theme.colors.accent} />
            <Text style={[styles.title, { color: theme.colors.foreground }]}>
              {t("bots.learningTabTitle")}
            </Text>
            <View
              testID="bot-learning-pending-badge"
              style={[
                styles.countBadge,
                {
                  borderColor: allItems.length > 0 ? theme.colors.accent : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
              ]}
            >
              <Text
                style={{
                  color: allItems.length > 0 ? theme.colors.accent : theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {String(allItems.length)}
              </Text>
            </View>
          </View>

          <Pressable
            testID="bot-learning-refresh"
            accessibilityRole="button"
            accessibilityLabel={t("bots.learningRefreshAction")}
            disabled={loading}
            onPress={() => {
              if (loading) return;
              void reload();
            }}
            style={[
              styles.refreshBtn,
              {
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                opacity: loading ? 0.55 : 1,
              },
            ]}
          >
            <Icon name="RefreshCw" size={12} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {t("bots.learningRefreshAction")}
            </Text>
          </Pressable>
        </View>

        <View style={styles.filterRow}>
          {TARGET_FILTERS.map((filter) => {
            const active = targetFilter === filter;
            return (
              <Pressable
                key={filter}
                testID={`bot-learning-filter-${filter}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setTargetFilter(filter)}
                style={[
                  styles.filterChip,
                  {
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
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
                  {getFilterLabel(filter)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <ScrollView style={styles.bodyScroll} contentContainerStyle={styles.bodyContent}>
        {!effectiveActorMemberId ? (
          <View
            style={[
              styles.noticeBox,
              { borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
              {t("bots.needActorNotice")}
            </Text>
          </View>
        ) : null}

        {error ? (
          <View
            testID="bot-learning-error"
            style={[
              styles.noticeBox,
              { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>
          </View>
        ) : null}

        {loading && allItems.length === 0 ? (
          <View style={styles.centerBox}>
            <Loading />
          </View>
        ) : null}

        {!loading && allItems.length === 0 ? (
          <View
            testID="bot-learning-empty"
            style={[
              styles.emptyCard,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Icon name="Clock" size={20} color={theme.colors.foregroundMuted} />
            <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
              {t("bots.learningEmptyTitle")}
            </Text>
            <Text style={[styles.emptySubtitle, { color: theme.colors.foregroundMuted }]}>
              {t("bots.learningEmptySubtitle")}
            </Text>
          </View>
        ) : null}

        {!loading && allItems.length > 0 && filteredItems.length === 0 ? (
          <View
            style={[
              styles.emptyCard,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
            ]}
          >
            <Text style={[styles.emptySubtitle, { color: theme.colors.foregroundMuted }]}>
              {t("bots.learningEmptyFiltered")}
            </Text>
          </View>
        ) : null}

        {groups.map((group) => {
          const canBatchKnowledge =
            Boolean(effectiveActorMemberId) &&
            group.knowledgeItems.length > 0 &&
            group.knowledgeItems.every((entry) => entry.canEdit);
          const groupBatchBusy = busyKey === `batch:${group.groupKey}`;
          return (
            <View
              key={group.groupKey}
              testID={`bot-learning-group-${group.botId}`}
              style={[
                styles.groupCard,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
              ]}
            >
              <View style={styles.groupHeader}>
                <View style={styles.groupTitleRow}>
                  <Icon name="Bot" size={14} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={[styles.groupBotName, { color: theme.colors.foreground }]}
                  >
                    {group.botName}
                  </Text>
                  {showHostTag ? (
                    <View
                      style={[
                        styles.metaPill,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface0,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
                        {group.hostId}
                      </Text>
                    </View>
                  ) : null}
                  <View
                    style={[
                      styles.metaPill,
                      { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface0 },
                    ]}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 10, fontWeight: "600" }}>
                      {String(group.totalCount)}
                    </Text>
                  </View>
                </View>

                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    openHostBotWorkbench({
                      hostId: group.hostId,
                      botId: group.botId,
                      ...(group.botName?.trim() ? { botName: group.botName.trim() } : {}),
                      ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
                    })
                  }
                  style={[
                    styles.openBotBtn,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                  ]}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {t("bots.learningOpenBotAction")}
                  </Text>
                  <Icon name="ArrowUpRight" size={11} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>

              {group.knowledgeItems.length > 0 ? (
                <View style={styles.subGroup}>
                  <View style={styles.subGroupHeader}>
                    <Text style={[styles.subGroupTitle, { color: theme.colors.foregroundMuted }]}>
                      {t("bots.learningTierLowGroup", { count: group.knowledgeItems.length })}
                    </Text>
                    {canBatchKnowledge ? (
                      <Pressable
                        testID={`bot-learning-batch-accept-${group.botId}`}
                        accessibilityRole="button"
                        disabled={busyKey !== null}
                        onPress={() => {
                          if (busyKey !== null) return;
                          void handleBatchAcceptKnowledge(group);
                        }}
                        style={[
                          styles.batchAcceptBtn,
                          {
                            backgroundColor: theme.colors.accent,
                            borderColor: theme.colors.accent,
                            opacity: busyKey !== null ? 0.55 : 1,
                          },
                        ]}
                      >
                        <Icon name="Check" size={11} color={accentFg} />
                        <Text style={{ color: accentFg, fontSize: 11, fontWeight: "600" }}>
                          {groupBatchBusy
                            ? t("bots.savingAction")
                            : t("bots.learningBatchAcceptKnowledge", {
                                count: group.knowledgeItems.length,
                              })}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  {group.knowledgeItems.map((item) => (
                    <EvolutionProposalItem
                      key={`${item.hostId}:${item.proposalId}`}
                      theme={theme}
                      proposal={item}
                      currentMarkdown={item.currentMarkdown}
                      canEdit={Boolean(effectiveActorMemberId) && item.canEdit}
                      busy={busyKey !== null}
                      compactLayout={layout.compact}
                      showRiskBadge
                      requireDiffBeforeAccept={false}
                      expandLabelKey="bots.evolutionExpandDiffAction"
                      onResolve={(model, decision) =>
                        void handleResolveSingle(item, model, decision)
                      }
                    />
                  ))}
                </View>
              ) : null}

              {group.otherItems.length > 0 ? (
                <View style={styles.subGroup}>
                  {group.otherItems.map((item) => (
                    <EvolutionProposalItem
                      key={`${item.hostId}:${item.proposalId}`}
                      theme={theme}
                      proposal={item}
                      currentMarkdown={item.currentMarkdown}
                      canEdit={Boolean(effectiveActorMemberId) && item.canEdit}
                      busy={busyKey !== null}
                      compactLayout={layout.compact}
                      showRiskBadge
                      requireDiffBeforeAccept
                      expandLabelKey="bots.evolutionExpandDiffAction"
                      onResolve={(model, decision) =>
                        void handleResolveSingle(item, model, decision)
                      }
                    />
                  ))}
                </View>
              ) : null}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
    gap: 10,
  },
  headerTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 15,
    fontWeight: "600",
  },
  countBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  refreshBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  filterRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  filterChip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  bodyScroll: {
    flex: 1,
  },
  bodyContent: {
    padding: 14,
    gap: 12,
  },
  noticeBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
  },
  centerBox: {
    paddingVertical: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 28,
    alignItems: "center",
    gap: 6,
  },
  emptyTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  emptySubtitle: {
    fontSize: 12,
    textAlign: "center",
  },
  groupCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 10,
  },
  groupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  groupTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  groupBotName: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  metaPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  openBotBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  subGroup: {
    gap: 8,
  },
  subGroupHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  subGroupTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  batchAcceptBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
});
