import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type LayoutChangeEvent, Pressable, StyleSheet, Text, View } from "react-native";
import { useHosts, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import {
  type BotGraphTaskFlowLayoutMode,
  type BotGraphTaskFlowPayload,
  type BotGraphTopologyPayload,
  type BotGraphViewMode,
} from "../shared/contracts.js";
import { BotGraphDetailDrawer, type BotGraphSelection } from "./bot-graph-detail-drawer.js";
import { BotTaskFlowView } from "./bot-task-flow-view.js";
import { BotTopologyView } from "./bot-topology-view.js";
import {
  getTeamCollabHostEntry,
  subscribeBotTasksChanged,
  useTeamCollabHosts,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { ActionButton, SegmentedTabs } from "./ui-primitives.js";
import { updateSidebarPreferences, useDefaultMemberId, useSidebarPreferences } from "./web.js";

function parseInitialViewMode(raw: unknown): BotGraphViewMode {
  return raw === "task_flow" ? "task_flow" : "topology";
}

function getSelectionKey(selection: BotGraphSelection | null): string | null {
  if (!selection) return null;
  if (selection.kind === "edge") return selection.edge.edgeKey;
  if (selection.kind === "task_node") return selection.task.taskId;
  if (selection.kind === "workspace" || selection.kind === "archived_agents") {
    return selection.workspace.nodeKey;
  }
  if (selection.kind === "member") return selection.member.nodeKey;
  if (selection.kind === "trigger") return selection.trigger.nodeKey;
  if (selection.kind === "bot") return selection.bot.nodeKey;
  return selection.agent.nodeKey;
}

export function BotGraphScreen({ theme, host, layout, params, navigation }: PluginScreenProps) {
  const { t } = useTeamCollabTranslation();
  const hosts = useTeamCollabHosts();
  const paseoHosts = useHosts();
  const [defaultMemberId] = useDefaultMemberId();
  const [sidebarPrefs] = useSidebarPreferences();

  const paramHostId =
    typeof params.hostId === "string" && params.hostId.trim() ? params.hostId.trim() : null;
  const paramActorMemberId =
    typeof params.actorMemberId === "string" && params.actorMemberId.trim()
      ? params.actorMemberId.trim()
      : null;
  const paramRootTaskId =
    typeof params.rootTaskId === "string" && params.rootTaskId.trim()
      ? params.rootTaskId.trim()
      : null;
  const paramFocusBotId =
    typeof params.focusBotId === "string" && params.focusBotId.trim()
      ? params.focusBotId.trim()
      : null;

  const effectiveActorMemberId = defaultMemberId ?? paramActorMemberId;
  const showHistory30d = sidebarPrefs.botGraphShowHistory30d;

  const [selectedHostId, setSelectedHostId] = useState<string>(
    () => paramHostId ?? host?.id ?? hosts[0]?.hostId ?? "",
  );
  const [viewMode, setViewMode] = useState<BotGraphViewMode>(() =>
    parseInitialViewMode(params.tab),
  );
  const [selectedRootTaskId, setSelectedRootTaskId] = useState<string | null>(paramRootTaskId);
  const [layoutMode, setLayoutMode] = useState<BotGraphTaskFlowLayoutMode>("swimlane");
  const [focusRootTaskId, setFocusRootTaskId] = useState<string | null>(paramRootTaskId);
  const [focusNodeKey, setFocusNodeKey] = useState<string | null>(
    paramFocusBotId ? `bot:${paramFocusBotId}` : null,
  );
  const [selection, setSelection] = useState<BotGraphSelection | null>(null);

  const [topology, setTopology] = useState<BotGraphTopologyPayload | null>(null);
  const [flow, setFlow] = useState<BotGraphTaskFlowPayload | null>(null);
  const [loadingTopo, setLoadingTopo] = useState(false);
  const [loadingFlow, setLoadingFlow] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(layout.compact ? 360 : 1200);

  useEffect(() => {
    if (paramHostId) {
      setSelectedHostId(paramHostId);
    }
  }, [paramHostId]);

  useEffect(() => {
    if (params.tab) {
      setViewMode(parseInitialViewMode(params.tab));
    }
    if (paramRootTaskId) {
      setSelectedRootTaskId(paramRootTaskId);
      setFocusRootTaskId(paramRootTaskId);
    }
    if (paramFocusBotId) {
      setFocusNodeKey(`bot:${paramFocusBotId}`);
    }
  }, [params.tab, paramRootTaskId, paramFocusBotId]);

  const resolvedHostId = useMemo(() => {
    if (selectedHostId && getTeamCollabHostEntry(selectedHostId)) {
      return selectedHostId;
    }
    if (host?.id && getTeamCollabHostEntry(host.id)) {
      return host.id;
    }
    return hosts[0]?.hostId ?? host?.id ?? "";
  }, [selectedHostId, host?.id, hosts]);

  const activeHostEntry = useMemo(
    () => (resolvedHostId ? getTeamCollabHostEntry(resolvedHostId) : null),
    [resolvedHostId],
  );

  const topoSeqRef = useRef(0);
  const flowSeqRef = useRef(0);

  const loadTopology = useCallback(async () => {
    if (!activeHostEntry?.getBotTopology) {
      setTopology(null);
      return;
    }
    const seq = ++topoSeqRef.current;
    setLoadingTopo(true);
    setErrorMsg(null);
    try {
      const payload = await activeHostEntry.getBotTopology({
        actorMemberId: effectiveActorMemberId,
        includeHistory30d: showHistory30d,
        ...(focusRootTaskId ? { focusRootTaskId } : {}),
      });
      if (seq !== topoSeqRef.current) return;
      setTopology(payload);
      if (!selectedRootTaskId && payload.rootTaskChoices.length > 0) {
        setSelectedRootTaskId(payload.rootTaskChoices[0]!.rootTaskId);
      }
    } catch (err) {
      if (seq !== topoSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === topoSeqRef.current) {
        setLoadingTopo(false);
      }
    }
  }, [
    activeHostEntry,
    effectiveActorMemberId,
    showHistory30d,
    focusRootTaskId,
    selectedRootTaskId,
  ]);

  const loadTaskFlow = useCallback(
    async (rootId: string | null) => {
      if (!activeHostEntry?.getBotTaskFlow || !rootId) {
        setFlow(null);
        return;
      }
      const seq = ++flowSeqRef.current;
      setLoadingFlow(true);
      setErrorMsg(null);
      try {
        const payload = await activeHostEntry.getBotTaskFlow({
          actorMemberId: effectiveActorMemberId,
          rootTaskId: rootId,
        });
        if (seq !== flowSeqRef.current) return;
        setFlow(payload);
      } catch (err) {
        if (seq !== flowSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === flowSeqRef.current) {
          setLoadingFlow(false);
        }
      }
    },
    [activeHostEntry, effectiveActorMemberId],
  );

  useEffect(() => {
    void loadTopology();
  }, [loadTopology]);

  useEffect(() => {
    if (viewMode === "task_flow" && selectedRootTaskId) {
      void loadTaskFlow(selectedRootTaskId);
    }
  }, [viewMode, selectedRootTaskId, loadTaskFlow]);

  useEffect(() => {
    return subscribeBotTasksChanged(() => {
      void loadTopology();
      if (viewMode === "task_flow" && selectedRootTaskId) {
        void loadTaskFlow(selectedRootTaskId);
      }
    });
  }, [loadTopology, loadTaskFlow, viewMode, selectedRootTaskId]);

  const handleOpenTaskFlow = useCallback((rootTaskId: string) => {
    setSelectedRootTaskId(rootTaskId);
    setViewMode("task_flow");
    setSelection(null);
  }, []);

  const handleLocateInTopology = useCallback(
    (loc: { rootTaskId?: string | null; nodeKey?: string | null }) => {
      setFocusRootTaskId(loc.rootTaskId ?? null);
      setFocusNodeKey(loc.nodeKey ?? null);
      setViewMode("topology");
      setSelection(null);
    },
    [],
  );

  const handleCanvasLayout = useCallback((ev: LayoutChangeEvent) => {
    const nextWidth = Math.round(ev.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setContainerWidth(nextWidth);
    }
  }, []);

  const viewOptions = useMemo(
    () => [
      { value: "topology" as const, label: t("botGraph.tabTopology") },
      { value: "task_flow" as const, label: t("botGraph.tabTaskFlow") },
    ],
    [t],
  );

  const wideDesktop = containerWidth >= 1100;
  const selectedKey = getSelectionKey(selection);

  return (
    <View
      testID="bot-graph-screen"
      onLayout={handleCanvasLayout}
      style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}
    >
      <View style={[styles.topBar, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.titleBlock}>
          <Icon name="GitMerge" size={16} color={theme.colors.accent} />
          <Text style={{ fontSize: 15, fontWeight: "700", color: theme.colors.foreground }}>
            {t("botGraph.screenTitle")}
          </Text>
          {hosts.filter((h) => Boolean(h.hostId)).length > 1 ? (
            <View style={styles.hostPills}>
              {hosts.map((h) => {
                if (!h.hostId) return null;
                const hId = h.hostId;
                const active = hId === resolvedHostId;
                const matchedHost = paseoHosts.find((p) => p.serverId === hId);
                let hostLabel = hId;
                if (matchedHost?.label?.trim()) {
                  hostLabel = matchedHost.label.trim();
                } else if (host.id === hId && host.label?.trim()) {
                  hostLabel = host.label.trim();
                }
                return (
                  <Pressable
                    key={hId}
                    accessibilityRole="button"
                    onPress={() => setSelectedHostId(hId)}
                    style={[
                      styles.hostPill,
                      {
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        fontWeight: active ? "600" : "400",
                        color: theme.colors.foreground,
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

        <View style={styles.controlsRow}>
          <SegmentedTabs<BotGraphViewMode>
            options={viewOptions}
            value={viewMode}
            onChange={(next) => {
              setViewMode(next);
              setSelection(null);
            }}
            theme={theme}
            compactLayout={layout.compact}
          />

          {viewMode === "topology" ? (
            <Pressable
              testID="bot-graph-history-toggle"
              accessibilityRole="button"
              accessibilityState={{ selected: showHistory30d }}
              onPress={() => updateSidebarPreferences({ botGraphShowHistory30d: !showHistory30d })}
              style={[
                styles.toggleChip,
                {
                  backgroundColor: showHistory30d ? theme.colors.surface2 : theme.colors.surface1,
                  borderColor: showHistory30d ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Icon
                name="Clock"
                size={12}
                color={showHistory30d ? theme.colors.accent : theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: showHistory30d ? "600" : "400",
                  color: showHistory30d ? theme.colors.foreground : theme.colors.foregroundMuted,
                }}
              >
                {t("botGraph.historyToggleLabel")}
              </Text>
            </Pressable>
          ) : null}

          <ActionButton
            accessibilityLabel={t("botGraph.refreshAction")}
            label={layout.compact ? undefined : t("botGraph.refreshAction")}
            icon="RefreshCw"
            variant="outline"
            compactSize
            theme={theme}
            compactLayout={layout.compact}
            onPress={() => {
              void loadTopology();
              if (viewMode === "task_flow" && selectedRootTaskId) {
                void loadTaskFlow(selectedRootTaskId);
              }
            }}
          />
        </View>
      </View>

      {errorMsg ? (
        <View
          style={[
            styles.errorBanner,
            { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 },
          ]}
        >
          <Icon name="AlertTriangle" size={13} color={theme.colors.statusDanger} />
          <Text style={{ fontSize: 12, color: theme.colors.statusDanger, flex: 1 }}>
            {errorMsg}
          </Text>
        </View>
      ) : null}

      <View style={styles.mainBody}>
        <View style={styles.canvasPane}>
          {viewMode === "topology" && loadingTopo && !topology ? <Loading /> : null}
          {viewMode === "topology" && topology ? (
            <BotTopologyView
              topology={topology}
              showHistory30d={showHistory30d}
              focusRootTaskId={focusRootTaskId}
              focusNodeKey={focusNodeKey}
              selectedKey={selectedKey}
              containerWidth={wideDesktop && selection ? containerWidth - 396 : containerWidth - 24}
              theme={theme}
              onSelect={(nextSel) => setSelection(nextSel)}
              onClearFocus={() => {
                setFocusRootTaskId(null);
                setFocusNodeKey(null);
              }}
            />
          ) : null}

          {viewMode === "task_flow" ? (
            <BotTaskFlowView
              rootTaskChoices={topology?.rootTaskChoices ?? []}
              selectedRootTaskId={selectedRootTaskId}
              flow={flow}
              loading={loadingFlow}
              layoutMode={layoutMode}
              selectedTaskId={selectedKey}
              containerWidth={wideDesktop && selection ? containerWidth - 396 : containerWidth - 24}
              compactLayout={layout.compact}
              theme={theme}
              onSelectRootTask={(rootId) => {
                setSelectedRootTaskId(rootId);
                setSelection(null);
              }}
              onChangeLayoutMode={setLayoutMode}
              onSelectTask={(task) => setSelection({ kind: "task_node", task })}
              onLocateInTopology={handleLocateInTopology}
              onSelectAgent={(ag) => setSelection({ kind: "agent", agent: ag })}
            />
          ) : null}
        </View>

        <BotGraphDetailDrawer
          selection={selection}
          hostId={resolvedHostId}
          actorMemberId={effectiveActorMemberId}
          topology={topology}
          flow={flow}
          wideDesktop={wideDesktop}
          theme={theme}
          layout={layout}
          navigation={navigation}
          onClose={() => setSelection(null)}
          onOpenTaskFlow={handleOpenTaskFlow}
          onLocateInTopology={handleLocateInTopology}
          onPermissionCompleted={() => {
            void loadTopology();
            if (selectedRootTaskId) {
              void loadTaskFlow(selectedRootTaskId);
            }
          }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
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
  },
  titleBlock: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  hostPills: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  hostPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  toggleChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    marginHorizontal: 14,
    marginTop: 8,
    padding: 9,
  },
  mainBody: {
    flex: 1,
    flexDirection: "row",
  },
  canvasPane: {
    flex: 1,
    padding: 12,
  },
});
