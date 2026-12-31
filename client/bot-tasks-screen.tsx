import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type LayoutChangeEvent,
  Platform,
  Pressable,
  ScrollView as RNScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  openExternalUrl,
  useHosts,
  useSettings,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import {
  buildPluginSurfaceWebUrl,
  partitionBotsByVisibility,
  shouldShowOpenInBrowserButton,
  teamCollabSettings,
  type BotRuntimeSummary,
  type BotTaskListDirection,
  type BotThreadSummary,
} from "../shared/contracts.js";
import { pickReadableForeground } from "./appearance.js";
import {
  BotTasksPanel,
  type BotTasksDirection,
  type BotTasksLayoutMode,
} from "./bot-tasks-panel.js";
import {
  getTeamCollabHostEntry,
  notifyBotTasksChanged,
  openHostBotGraph,
  openHostBotWorkbench,
  subscribeBotTasksChanged,
  subscribeTeamBotsChanged,
  useTeamCollabHosts,
} from "./host-registry.js";
import { TEAM_BOT_TASKS_SCREEN_ID, useTeamCollabTranslation } from "./messages.js";
import { BoundNavHistoryControls } from "./nav-history-controls.js";
import { ActionButton } from "./ui-primitives.js";
import { useDefaultMemberId } from "./web.js";

const COMPACT_PILL_HIT_SLOP = { top: 8, bottom: 8, left: 4, right: 4 } as const;
const SPLIT_LAYOUT_MIN_WIDTH = 820;
const EMPTY_THREADS: readonly BotThreadSummary[] = [];

function parseTrimmedString(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

function parseInitialDirection(raw: unknown): BotTasksDirection | null {
  if (raw === "received" || raw === "outbound") {
    return raw;
  }
  return null;
}

export function BotTasksScreen({
  theme,
  host,
  layout,
  params,
  navigation,
  onOpenScreen,
}: PluginScreenProps & {
  onOpenScreen?: (target: { screenId: string; params?: Record<string, string> }) => void;
}) {
  const effectiveOpenScreen = onOpenScreen;
  const { t } = useTeamCollabTranslation();
  const hosts = useTeamCollabHosts();
  const paseoHosts = useHosts();
  const hostSettingsState = useSettings(teamCollabSettings);
  const [defaultMemberId] = useDefaultMemberId();

  const paramHostId = parseTrimmedString(params.hostId);
  const paramBotId = parseTrimmedString(params.botId);
  const paramDirection = parseInitialDirection(params.direction as BotTaskListDirection | unknown);
  const paramFocusTaskId = parseTrimmedString(params.focusTaskId);
  const paramActorMemberId = parseTrimmedString(params.actorMemberId);
  const effectiveActorMemberId = defaultMemberId ?? paramActorMemberId;

  const [selectedHostId, setSelectedHostId] = useState<string>(
    () => paramHostId ?? host?.id ?? hosts[0]?.hostId ?? "",
  );
  const [selectedBotId, setSelectedBotId] = useState<string | null>(() => paramBotId);
  const [pendingDirection, setPendingDirection] = useState<BotTasksDirection | null>(
    () => paramDirection,
  );
  const [pendingFocusTaskId, setPendingFocusTaskId] = useState<string | null>(
    () => paramFocusTaskId,
  );

  const [bots, setBots] = useState<BotRuntimeSummary[]>([]);
  const [archivedThreadsByBot, setArchivedThreadsByBot] = useState<
    Record<string, BotThreadSummary[]>
  >({});
  const [brainThreadsByBot, setBrainThreadsByBot] = useState<Record<string, BotThreadSummary[]>>(
    {},
  );
  const [loadingBots, setLoadingBots] = useState(false);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [botsLoadedHostId, setBotsLoadedHostId] = useState<string | null>(null);
  const [liveAllBotsActiveCount, setLiveAllBotsActiveCount] = useState<number | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(() => {
    const rawW = (layout as { width?: number }).width;
    if (typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0) {
      return Math.round(rawW);
    }
    return layout.compact ? 390 : 1200;
  });

  const mountedRef = useRef(true);
  const botsSeqRef = useRef(0);
  const brainSeqRef = useRef(0);
  const [brainRefreshSeq, setBrainRefreshSeq] = useState(0);
  const prevParamHostIdRef = useRef(paramHostId);
  const prevParamBotIdRef = useRef(paramBotId);
  const prevParamDirectionRef = useRef(paramDirection);
  const prevParamFocusTaskIdRef = useRef(paramFocusTaskId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync keep-alive screen route parameter transitions without clobbering local selections.
  useEffect(() => {
    if (prevParamHostIdRef.current !== paramHostId) {
      prevParamHostIdRef.current = paramHostId;
      if (paramHostId) {
        setSelectedHostId(paramHostId);
      }
    }
  }, [paramHostId]);

  useEffect(() => {
    if (prevParamBotIdRef.current !== paramBotId) {
      prevParamBotIdRef.current = paramBotId;
      setSelectedBotId(paramBotId);
      setLiveAllBotsActiveCount(null);
    }
  }, [paramBotId]);

  useEffect(() => {
    if (prevParamDirectionRef.current !== paramDirection) {
      prevParamDirectionRef.current = paramDirection;
      setPendingDirection(paramDirection);
    }
  }, [paramDirection]);

  useEffect(() => {
    if (prevParamFocusTaskIdRef.current !== paramFocusTaskId) {
      prevParamFocusTaskIdRef.current = paramFocusTaskId;
      setPendingFocusTaskId(paramFocusTaskId);
    }
  }, [paramFocusTaskId]);

  const resolvedHostId = useMemo(() => {
    if (selectedHostId) {
      return selectedHostId;
    }
    if (host?.id && getTeamCollabHostEntry(host.id)) {
      return host.id;
    }
    return hosts[0]?.hostId ?? host?.id ?? "";
  }, [host?.id, hosts, selectedHostId]);

  const activeHostEntry = useMemo(
    () => (resolvedHostId ? getTeamCollabHostEntry(resolvedHostId) : null),
    [hosts, resolvedHostId],
  );

  const resolvedHostIdRef = useRef(resolvedHostId);
  resolvedHostIdRef.current = resolvedHostId;
  const prevResolvedHostIdRef = useRef(resolvedHostId);

  useEffect(() => {
    if (prevResolvedHostIdRef.current === resolvedHostId) {
      return;
    }
    prevResolvedHostIdRef.current = resolvedHostId;
    botsSeqRef.current += 1;
    brainSeqRef.current += 1;
    setBots([]);
    setArchivedThreadsByBot({});
    setBrainThreadsByBot({});
    setBotsError(null);
    setBotsLoadedHostId(null);
    setLiveAllBotsActiveCount(null);
    const matchesParamHost = Boolean(paramHostId && paramHostId === resolvedHostId);
    setSelectedBotId(matchesParamHost ? paramBotId : null);
    setPendingDirection(matchesParamHost ? paramDirection : null);
    setPendingFocusTaskId(matchesParamHost ? paramFocusTaskId : null);
  }, [paramBotId, paramDirection, paramFocusTaskId, paramHostId, resolvedHostId]);

  const loadBots = useCallback(
    async (options?: { silent?: boolean }) => {
      const seq = ++botsSeqRef.current;
      const capturedHostId = resolvedHostId;
      if (!activeHostEntry?.listBots) {
        if (mountedRef.current && seq === botsSeqRef.current) {
          setBots([]);
          setArchivedThreadsByBot({});
          setBrainThreadsByBot({});
          setBotsError(null);
          setBotsLoadedHostId(null);
          setLoadingBots(false);
        }
        return;
      }
      if (!options?.silent) {
        setLoadingBots(true);
      }
      try {
        const res = await activeHostEntry.listBots({
          actorMemberId: effectiveActorMemberId ?? undefined,
        });
        if (
          !mountedRef.current ||
          seq !== botsSeqRef.current ||
          resolvedHostIdRef.current !== capturedHostId
        ) {
          return;
        }
        setBots(res.bots ?? []);
        setBotsError(null);
        setBotsLoadedHostId(capturedHostId);
      } catch (err) {
        if (
          !mountedRef.current ||
          seq !== botsSeqRef.current ||
          resolvedHostIdRef.current !== capturedHostId
        ) {
          return;
        }
        setBotsError(err instanceof Error ? err.message : String(err));
      } finally {
        if (
          mountedRef.current &&
          seq === botsSeqRef.current &&
          resolvedHostIdRef.current === capturedHostId
        ) {
          setLoadingBots(false);
        }
      }
    },
    [activeHostEntry, effectiveActorMemberId, resolvedHostId],
  );

  useEffect(() => {
    void loadBots();
  }, [loadBots]);

  useEffect(() => {
    const unsubBots = subscribeTeamBotsChanged(() => {
      void loadBots({ silent: true });
    });
    const unsubTasks = subscribeBotTasksChanged(() => {
      void loadBots({ silent: true });
    });
    return () => {
      unsubBots();
      unsubTasks();
    };
  }, [loadBots]);

  const botsRef = useRef(bots);
  botsRef.current = bots;
  const readBotBrainRef = useRef(activeHostEntry?.readBotBrain);
  readBotBrainRef.current = activeHostEntry?.readBotBrain;

  const botsBrainSyncKey = useMemo(() => {
    if (!resolvedHostId || botsLoadedHostId !== resolvedHostId || bots.length === 0) {
      return "";
    }
    return `${resolvedHostId}:${effectiveActorMemberId ?? ""}:${bots
      .map((item) => {
        const threadSig = (item.threads ?? []).map((thr) => thr.threadId).join(",");
        return `${item.bot.id}@${item.activeThreadCount ?? 0}:${threadSig}`;
      })
      .join("|")}`;
  }, [bots, botsLoadedHostId, effectiveActorMemberId, resolvedHostId]);

  const hasReadBotBrain = Boolean(activeHostEntry?.readBotBrain);
  useEffect(() => {
    const readBotBrain = readBotBrainRef.current;
    if (!readBotBrain || !botsBrainSyncKey) {
      if (!readBotBrain) {
        setArchivedThreadsByBot({});
        setBrainThreadsByBot({});
      }
      return;
    }
    const seq = ++brainSeqRef.current;
    const capturedHostId = resolvedHostId;
    const targetBots = botsRef.current;
    void Promise.allSettled(
      targetBots.map(async (item) => {
        const res = await readBotBrain({
          botId: item.bot.id,
          actorMemberId: effectiveActorMemberId ?? undefined,
        });
        return {
          botId: item.bot.id,
          threads: res.threads ?? [],
          archivedThreads: res.archivedThreads ?? [],
        };
      }),
    ).then((results) => {
      if (
        !mountedRef.current ||
        seq !== brainSeqRef.current ||
        resolvedHostIdRef.current !== capturedHostId
      ) {
        return;
      }
      const nextArchived: Record<string, BotThreadSummary[]> = {};
      const nextThreads: Record<string, BotThreadSummary[]> = {};
      results.forEach((entry) => {
        if (entry.status === "rejected") {
          console.warn("[team-collab] Failed to read bot brain in BotTasksScreen:", entry.reason);
          return;
        }
        nextArchived[entry.value.botId] = entry.value.archivedThreads;
        nextThreads[entry.value.botId] = entry.value.threads;
      });
      setArchivedThreadsByBot(nextArchived);
      setBrainThreadsByBot(nextThreads);
    });
  }, [botsBrainSyncKey, brainRefreshSeq, effectiveActorMemberId, hasReadBotBrain, resolvedHostId]);

  const selectedBotSummary = useMemo(
    () => (selectedBotId ? (bots.find((item) => item.bot.id === selectedBotId) ?? null) : null),
    [bots, selectedBotId],
  );

  const allBotThreads = useMemo<BotThreadSummary[]>(() => {
    const byId = new Map<string, BotThreadSummary>();
    bots.forEach((item) => {
      (item.threads ?? []).forEach((thr) => {
        byId.set(thr.threadId, thr);
      });
      (brainThreadsByBot[item.bot.id] ?? []).forEach((thr) => {
        if (!byId.has(thr.threadId)) {
          byId.set(thr.threadId, thr);
        }
      });
    });
    return Array.from(byId.values());
  }, [bots, brainThreadsByBot]);

  const allArchivedThreads = useMemo<BotThreadSummary[]>(() => {
    const byId = new Map<string, BotThreadSummary>();
    Object.values(archivedThreadsByBot).forEach((list) => {
      list.forEach((thr) => {
        if (!byId.has(thr.threadId)) {
          byId.set(thr.threadId, thr);
        }
      });
    });
    return Array.from(byId.values());
  }, [archivedThreadsByBot]);

  const selectedBotThreads = useMemo<readonly BotThreadSummary[]>(() => {
    if (!selectedBotSummary) return allBotThreads;
    const byId = new Map<string, BotThreadSummary>();
    (selectedBotSummary.threads ?? []).forEach((thr) => {
      byId.set(thr.threadId, thr);
    });
    (brainThreadsByBot[selectedBotSummary.bot.id] ?? []).forEach((thr) => {
      if (!byId.has(thr.threadId)) {
        byId.set(thr.threadId, thr);
      }
    });
    return Array.from(byId.values());
  }, [allBotThreads, brainThreadsByBot, selectedBotSummary]);

  const selectedBotArchivedThreads = useMemo<readonly BotThreadSummary[]>(() => {
    if (!selectedBotSummary) return allArchivedThreads;
    return archivedThreadsByBot[selectedBotSummary.bot.id] ?? EMPTY_THREADS;
  }, [allArchivedThreads, archivedThreadsByBot, selectedBotSummary]);

  // Fall back to All Bots when a requested/selected bot no longer exists on the loaded host.
  useEffect(() => {
    if (
      botsLoadedHostId !== resolvedHostId ||
      loadingBots ||
      botsError ||
      !selectedBotId ||
      selectedBotSummary
    ) {
      return;
    }
    setSelectedBotId(null);
    setLiveAllBotsActiveCount(null);
  }, [botsError, botsLoadedHostId, loadingBots, resolvedHostId, selectedBotId, selectedBotSummary]);

  const chipBots = useMemo(() => {
    const { visible } = partitionBotsByVisibility(bots);
    if (selectedBotSummary && !visible.some((item) => item.bot.id === selectedBotSummary.bot.id)) {
      return [...visible, selectedBotSummary];
    }
    return visible;
  }, [bots, selectedBotSummary]);

  const summedActiveTasks = useMemo(
    () => bots.reduce((sum, item) => sum + Math.max(0, item.activeTaskCount ?? 0), 0),
    [bots],
  );
  const allBotsActiveCount = liveAllBotsActiveCount ?? summedActiveTasks;
  const anyBotCanEdit = useMemo(() => bots.some((item) => item.canEdit), [bots]);

  const selectableHostEntries = useMemo(
    () =>
      hosts
        .filter((h) => Boolean(h.hostId))
        .map((h) => {
          const hId = h.hostId!;
          const matched = paseoHosts.find((p) => p.serverId === hId);
          let hostLabel = hId;
          if (matched?.label?.trim()) {
            hostLabel = matched.label.trim();
          } else if (host?.id === hId && host.label?.trim()) {
            hostLabel = host.label.trim();
          }
          return { hId, hostLabel };
        }),
    [host?.id, host?.label, hosts, paseoHosts],
  );

  const panelLayoutMode: BotTasksLayoutMode =
    layout.compact || containerWidth < SPLIT_LAYOUT_MIN_WIDTH ? "drilldown" : "split";

  const handleLayout = useCallback((ev: LayoutChangeEvent) => {
    const nextWidth = Math.round(ev.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setContainerWidth(nextWidth);
    }
  }, []);

  const handleOpenSelectedBotWorkbench = useCallback(() => {
    if (!selectedBotSummary || !resolvedHostId) return;
    openHostBotWorkbench({
      hostId: resolvedHostId,
      botId: selectedBotSummary.bot.id,
      botName: selectedBotSummary.bot.name,
      ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
    });
  }, [effectiveActorMemberId, resolvedHostId, selectedBotSummary]);

  const handleOpenGraph = useCallback(() => {
    openHostBotGraph({
      hostId: resolvedHostId || null,
      tab: "task_flow",
      ...(selectedBotSummary ? { focusBotId: selectedBotSummary.bot.id } : {}),
      ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
    });
  }, [effectiveActorMemberId, resolvedHostId, selectedBotSummary]);

  const handleRefresh = useCallback(() => {
    void loadBots();
    setBrainRefreshSeq((n) => n + 1);
    notifyBotTasksChanged();
  }, [loadBots]);

  const handleConsumeDirection = useCallback(() => {
    setPendingDirection(null);
  }, []);

  const handleConsumeFocusTask = useCallback(() => {
    setPendingFocusTaskId(null);
  }, []);

  const handleTasksChanged = useCallback(() => {
    void loadBots({ silent: true });
  }, [loadBots]);

  const handleActiveTaskCountChange = useCallback(
    (count: number) => {
      if (!selectedBotId) {
        setLiveAllBotsActiveCount(count);
      }
    },
    [selectedBotId],
  );

  const accentFg = pickReadableForeground(theme.colors.accent, theme.colors.accentForeground);
  const allChipActive = selectedBotId === null;
  const configuredWebBaseUrl =
    hostSettingsState?.status === "ready" ? hostSettingsState.values?.webBaseUrl : undefined;
  const hasConfiguredWebBaseUrl = Boolean(configuredWebBaseUrl?.trim());
  const openInBrowserUrl = useMemo(() => {
    if (!resolvedHostId) return null;
    return buildPluginSurfaceWebUrl({
      baseUrl: configuredWebBaseUrl,
      serverId: resolvedHostId,
      surfaceId: TEAM_BOT_TASKS_SCREEN_ID,
      params: {
        hostId: resolvedHostId,
        botId: selectedBotId,
        direction: pendingDirection ?? paramDirection,
        focusTaskId: pendingFocusTaskId ?? paramFocusTaskId,
      },
    });
  }, [
    configuredWebBaseUrl,
    paramDirection,
    paramFocusTaskId,
    pendingDirection,
    pendingFocusTaskId,
    resolvedHostId,
    selectedBotId,
  ]);
  const showOpenInBrowser = shouldShowOpenInBrowserButton({
    platformOs: Platform.OS,
    url: openInBrowserUrl,
    hasConfiguredWebBaseUrl,
  });
  const handleOpenInBrowser = useCallback(() => {
    if (!openInBrowserUrl) return;
    void openExternalUrl(openInBrowserUrl).catch((err: unknown) => {
      console.warn("[team-collab] Failed to open bot tasks URL in browser:", err);
    });
  }, [openInBrowserUrl]);

  return (
    <View
      testID="bot-tasks-screen"
      onLayout={handleLayout}
      style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}
    >
      <View
        testID="bot-tasks-screen-topbar"
        style={[
          styles.topBar,
          layout.compact && styles.topBarCompact,
          { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
        ]}
      >
        <View style={styles.titleBlock}>
          <BoundNavHistoryControls
            theme={theme}
            compact={layout.compact}
            showSourcePill={false}
            showHistoryMenu={!layout.compact}
            currentHostId={resolvedHostId || host.id}
            currentHostLabel={host.label}
            testIDPrefix="bot-tasks-nav"
            navigation={navigation}
            openScreen={effectiveOpenScreen}
          />
          <Icon name="ListChecks" size={16} color={theme.colors.accent} />
          <Text
            numberOfLines={1}
            style={[styles.screenTitleText, { color: theme.colors.foreground }]}
          >
            {t("screen.botTasksTitle")}
          </Text>
          {!layout.compact && selectableHostEntries.length > 1 ? (
            <View style={styles.hostPills}>
              {selectableHostEntries.map(({ hId, hostLabel }) => {
                const active = hId === resolvedHostId;
                return (
                  <Pressable
                    key={hId}
                    testID={`bot-tasks-host-pill-${hId}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => {
                      if (hId !== resolvedHostId) {
                        setSelectedHostId(hId);
                      }
                    }}
                    style={[
                      styles.hostPill,
                      {
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      }}
                    >
                      {hostLabel}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>

        <View testID="bot-tasks-screen-actions" style={styles.actionsRow}>
          {selectedBotSummary ? (
            <ActionButton
              testID="bot-tasks-screen-open-workbench-btn"
              accessibilityLabel={t("bots.tasksOpenBotWorkbenchA11y", {
                name: selectedBotSummary.bot.name,
              })}
              label={layout.compact ? undefined : t("bots.tasksOpenWorkbenchAction")}
              icon="MessageSquare"
              variant="secondary"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={handleOpenSelectedBotWorkbench}
              style={layout.compact ? styles.compactIconActionBtn : undefined}
            />
          ) : null}
          <ActionButton
            testID="bot-tasks-screen-open-graph-btn"
            accessibilityLabel={t("bots.openGraphAction")}
            label={layout.compact ? undefined : t("bots.openGraphAction")}
            icon="GitMerge"
            variant="outline"
            compactSize
            theme={theme}
            compactLayout={layout.compact}
            onPress={handleOpenGraph}
            style={layout.compact ? styles.compactIconActionBtn : undefined}
          />
          {showOpenInBrowser ? (
            <ActionButton
              testID="bot-tasks-screen-open-browser-btn"
              accessibilityLabel={t("bots.openInBrowserAction")}
              icon="ExternalLink"
              variant="outline"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={handleOpenInBrowser}
              style={layout.compact ? styles.compactIconActionBtn : undefined}
            />
          ) : null}
          <ActionButton
            testID="bot-tasks-screen-refresh-btn"
            accessibilityLabel={t("bots.tasksScreenRefreshAction")}
            label={layout.compact ? undefined : t("bots.tasksScreenRefreshAction")}
            icon="RefreshCw"
            variant="outline"
            compactSize
            theme={theme}
            compactLayout={layout.compact}
            onPress={handleRefresh}
            style={layout.compact ? styles.compactIconActionBtn : undefined}
          />
        </View>
      </View>

      {layout.compact && selectableHostEntries.length > 1 ? (
        <View
          testID="bot-tasks-compact-host-row"
          style={[
            styles.compactHostRow,
            { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
          ]}
        >
          {selectableHostEntries.map(({ hId, hostLabel }) => {
            const active = hId === resolvedHostId;
            return (
              <Pressable
                key={hId}
                testID={`bot-tasks-host-pill-${hId}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                hitSlop={COMPACT_PILL_HIT_SLOP}
                onPress={() => {
                  if (hId !== resolvedHostId) {
                    setSelectedHostId(hId);
                  }
                }}
                style={[
                  styles.hostPill,
                  {
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: active ? "600" : "400",
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {hostLabel}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <View
        style={[
          styles.botBarWrap,
          { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
        ]}
      >
        <RNScrollView
          testID="bot-tasks-screen-bot-bar"
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.botBarContent}
        >
          <Pressable
            testID="bot-tasks-screen-bot-chip-all"
            accessibilityRole="button"
            accessibilityState={{ selected: allChipActive }}
            hitSlop={layout.compact ? COMPACT_PILL_HIT_SLOP : undefined}
            onPress={() => {
              setSelectedBotId(null);
              setLiveAllBotsActiveCount(null);
            }}
            style={[
              styles.botChip,
              {
                backgroundColor: allChipActive ? theme.colors.accent : theme.colors.surface1,
                borderColor: allChipActive ? theme.colors.accent : theme.colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 11,
                fontWeight: allChipActive ? "600" : "500",
                color: allChipActive ? accentFg : theme.colors.foreground,
              }}
            >
              {allBotsActiveCount > 0
                ? t("bots.tasksFilterAllBotsWithCount", { count: allBotsActiveCount })
                : t("bots.tasksFilterAllBots")}
            </Text>
          </Pressable>

          {chipBots.map((summary) => {
            const active = selectedBotId === summary.bot.id;
            const activeCount = Math.max(0, summary.activeTaskCount ?? 0);
            const hasDrift = (summary.driftAlertTaskCount ?? 0) > 0;
            let chipBorderColor = theme.colors.border;
            if (active) {
              chipBorderColor = theme.colors.accent;
            } else if (hasDrift) {
              chipBorderColor = theme.colors.statusDanger;
            }
            return (
              <Pressable
                key={summary.bot.id}
                testID={`bot-tasks-screen-bot-chip-${summary.bot.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                hitSlop={layout.compact ? COMPACT_PILL_HIT_SLOP : undefined}
                onPress={() => {
                  setSelectedBotId(summary.bot.id);
                }}
                style={[
                  styles.botChip,
                  {
                    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: chipBorderColor,
                  },
                ]}
              >
                <Icon
                  name="Bot"
                  size={11}
                  color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: 11,
                    fontWeight: active ? "600" : "400",
                    color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  }}
                >
                  {activeCount > 0 ? `${summary.bot.name} (${activeCount})` : summary.bot.name}
                </Text>
                {hasDrift ? (
                  <View style={[styles.driftDot, { backgroundColor: theme.colors.statusDanger }]} />
                ) : null}
              </Pressable>
            );
          })}
        </RNScrollView>
      </View>

      {botsError ? (
        <View
          style={[
            styles.errorBanner,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
          <Text style={{ fontSize: 12, color: theme.colors.statusDanger, flex: 1 }}>
            {botsError}
          </Text>
        </View>
      ) : null}

      <View style={styles.mainBody}>
        {(() => {
          if (!activeHostEntry) {
            const targetHostSummary = resolvedHostId
              ? (paseoHosts.find((p) => p.serverId === resolvedHostId) ?? null)
              : null;
            const resolvedHostDisplayName =
              targetHostSummary?.label?.trim() ||
              (host?.id === resolvedHostId ? host.label?.trim() : undefined) ||
              resolvedHostId;
            const isHostUnreachable =
              targetHostSummary?.status === "offline" || targetHostSummary?.status === "error";
            const hasPendingHostRegistration = hosts.some((h) => h.hostId === null);
            const isHostConnecting = Boolean(
              resolvedHostId &&
              !isHostUnreachable &&
              (targetHostSummary?.status === "connecting" ||
                targetHostSummary?.status === "idle" ||
                hasPendingHostRegistration),
            );
            if (isHostConnecting) {
              return (
                <View
                  testID="bot-tasks-screen-host-connecting"
                  style={[
                    styles.emptyHostCard,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Loading />
                  <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
                    {t("bots.tasksScreenHostConnecting", { host: resolvedHostDisplayName })}
                  </Text>
                </View>
              );
            }
            if (resolvedHostId) {
              return (
                <View
                  testID="bot-tasks-screen-host-offline"
                  style={[
                    styles.emptyHostCard,
                    { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                  ]}
                >
                  <Icon name="AlertTriangle" size={16} color={theme.colors.statusWarning} />
                  <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
                    {t("bots.tasksScreenHostOffline", { host: resolvedHostDisplayName })}
                  </Text>
                </View>
              );
            }
            return (
              <View
                testID="bot-tasks-screen-no-host"
                style={[
                  styles.emptyHostCard,
                  { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="ListChecks" size={16} color={theme.colors.foregroundMuted} />
                <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>
                  {t("bots.tasksScreenNoHost")}
                </Text>
              </View>
            );
          }
          if (selectedBotId && !selectedBotSummary && !botsError) {
            return (
              <View style={styles.loadingWrap}>
                <Loading />
              </View>
            );
          }
          return (
            <BotTasksPanel
              theme={theme}
              hostEntry={activeHostEntry}
              bot={selectedBotSummary?.bot ?? null}
              availableBots={bots}
              actorMemberId={effectiveActorMemberId}
              canEdit={selectedBotSummary ? selectedBotSummary.canEdit : anyBotCanEdit}
              layoutMode={panelLayoutMode}
              threads={selectedBotThreads}
              archivedThreads={selectedBotArchivedThreads}
              focusedTaskId={pendingFocusTaskId}
              focusedTasksDirection={pendingDirection}
              onFocusTaskConsumed={handleConsumeFocusTask}
              onFocusTasksDirectionConsumed={handleConsumeDirection}
              onTasksChanged={handleTasksChanged}
              onActiveTaskCountChange={handleActiveTaskCountChange}
            />
          );
        })()}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    minHeight: 0,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    zIndex: 30,
  },
  topBarCompact: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  titleBlock: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    flex: 1,
    minWidth: 0,
    zIndex: 40,
  },
  screenTitleText: {
    fontSize: 15,
    fontWeight: "700",
    flexShrink: 1,
  },
  hostPills: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  compactHostRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  hostPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
    maxWidth: "100%",
  },
  actionsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
    gap: 6,
  },
  compactIconActionBtn: {
    minWidth: 34,
    minHeight: 34,
    paddingHorizontal: 0,
  },
  botBarWrap: {
    borderBottomWidth: 1,
  },
  botBarContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  botChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    flexShrink: 0,
  },
  driftDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    marginHorizontal: 12,
    marginTop: 8,
    padding: 9,
  },
  mainBody: {
    flex: 1,
    minHeight: 0,
  },
  loadingWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyHostCard: {
    margin: 16,
    padding: 16,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
});
