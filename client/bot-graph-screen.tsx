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
  openHostBotWorkbench,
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
  const paramTaskId =
    typeof params.taskId === "string" && params.taskId.trim() ? params.taskId.trim() : null;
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
  const [pendingHighlightTaskId, setPendingHighlightTaskId] = useState<string | null>(paramTaskId);
  const [selection, setSelection] = useState<BotGraphSelection | null>(null);

  const [topology, setTopology] = useState<BotGraphTopologyPayload | null>(null);
  const [flow, setFlow] = useState<BotGraphTaskFlowPayload | null>(null);
  const [loadingTopo, setLoadingTopo] = useState(false);
  const [loadingFlow, setLoadingFlow] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(layout.compact ? 360 : 1200);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
    if (paramTaskId) {
      setPendingHighlightTaskId(paramTaskId);
    }
    if (paramFocusBotId) {
      setFocusNodeKey(`bot:${paramFocusBotId}`);
    }
  }, [params.tab, paramRootTaskId, paramTaskId, paramFocusBotId]);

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

  const prevHostIdRef = useRef<string>(resolvedHostId);
  useEffect(() => {
    if (prevHostIdRef.current === resolvedHostId) {
      return;
    }
    prevHostIdRef.current = resolvedHostId;
    const matchesParamHost = Boolean(paramHostId && paramHostId === resolvedHostId);
    setSelection(null);
    setFlow(null);
    setTopology(null);
    setErrorMsg(null);
    setSelectedRootTaskId(matchesParamHost ? paramRootTaskId : null);
    setFocusRootTaskId(matchesParamHost ? paramRootTaskId : null);
    setFocusNodeKey(matchesParamHost && paramFocusBotId ? `bot:${paramFocusBotId}` : null);
    setPendingHighlightTaskId(matchesParamHost ? paramTaskId : null);
  }, [resolvedHostId, paramHostId, paramRootTaskId, paramFocusBotId, paramTaskId]);

  const topoSeqRef = useRef(0);
  const flowSeqRef = useRef(0);
  const selectedRootTaskIdRef = useRef<string | null>(selectedRootTaskId);
  selectedRootTaskIdRef.current = selectedRootTaskId;

  const loadTopology = useCallback(async () => {
    const seq = ++topoSeqRef.current;
    if (!activeHostEntry?.getBotTopology) {
      setTopology(null);
      setLoadingTopo(false);
      return;
    }
    setLoadingTopo(true);
    setErrorMsg(null);
    try {
      const payload = await activeHostEntry.getBotTopology({
        actorMemberId: effectiveActorMemberId,
        includeHistory30d: showHistory30d,
        ...(focusRootTaskId ? { focusRootTaskId } : {}),
      });
      if (!mountedRef.current || seq !== topoSeqRef.current) return;
      setTopology(payload);
      if (!selectedRootTaskIdRef.current && payload.rootTaskChoices.length > 0) {
        setSelectedRootTaskId(payload.rootTaskChoices[0]!.rootTaskId);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== topoSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === topoSeqRef.current) {
        setLoadingTopo(false);
      }
    }
  }, [activeHostEntry, effectiveActorMemberId, showHistory30d, focusRootTaskId]);

  const loadTaskFlow = useCallback(
    async (rootId: string | null) => {
      const seq = ++flowSeqRef.current;
      if (!activeHostEntry?.getBotTaskFlow || !rootId) {
        setFlow(null);
        setLoadingFlow(false);
        return;
      }
      setLoadingFlow(true);
      setErrorMsg(null);
      try {
        const payload = await activeHostEntry.getBotTaskFlow({
          actorMemberId: effectiveActorMemberId,
          rootTaskId: rootId,
        });
        if (!mountedRef.current || seq !== flowSeqRef.current) return;
        setFlow(payload);
      } catch (err) {
        if (!mountedRef.current || seq !== flowSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current && seq === flowSeqRef.current) {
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
    if (viewMode === "task_flow") {
      void loadTaskFlow(selectedRootTaskId);
    }
  }, [viewMode, selectedRootTaskId, loadTaskFlow]);

  useEffect(() => {
    if (viewMode !== "task_flow" || !pendingHighlightTaskId || !flow) {
      return;
    }
    const matched = flow.tasks.find((task) => task.taskId === pendingHighlightTaskId);
    if (matched) {
      setSelection({ kind: "task_node", task: matched });
      setPendingHighlightTaskId(null);
    }
  }, [viewMode, pendingHighlightTaskId, flow]);

  useEffect(() => {
    return subscribeBotTasksChanged(() => {
      void loadTopology();
      if (viewMode === "task_flow" && selectedRootTaskId) {
        void loadTaskFlow(selectedRootTaskId);
      }
    });
  }, [loadTopology, loadTaskFlow, viewMode, selectedRootTaskId]);

  const handleOpenTaskFlow = useCallback((rootTaskId: string, taskId?: string | null) => {
    const cleanTaskId = taskId?.trim() || null;
    setSelectedRootTaskId(rootTaskId);
    setPendingHighlightTaskId(cleanTaskId);
    setViewMode("task_flow");
    setSelection(null);
  }, []);

  const handleLocateInTopology = useCallback(
    (loc: { rootTaskId?: string | null; nodeKey?: string | null }) => {
      setFocusRootTaskId(loc.rootTaskId ?? null);
      setFocusNodeKey(loc.nodeKey ?? null);
      setPendingHighlightTaskId(null);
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

  const resolvedSelection = useMemo<BotGraphSelection | null>(() => {
    if (!selection) return null;
    if (selection.kind === "task_node") {
      if (!flow) return null;
      const fresh = flow.tasks.find((item) => item.taskId === selection.task.taskId);
      return fresh ? { kind: "task_node", task: fresh } : null;
    }
    if (selection.kind === "agent") {
      if (viewMode === "task_flow" && flow) {
        for (const tNode of flow.tasks) {
          const foundInFlow = tNode.mountedAgents.find(
            (a) => a.agentId === selection.agent.agentId,
          );
          if (foundInFlow) {
            return { kind: "agent", agent: foundInFlow };
          }
        }
      }
      if (topology) {
        for (const wg of topology.workspaceGroups) {
          const found =
            wg.activeAgents.find((a) => a.agentId === selection.agent.agentId) ??
            wg.archivedAgents.find((a) => a.agentId === selection.agent.agentId);
          if (found) {
            return { kind: "agent", agent: found };
          }
        }
      }
      if (flow) {
        for (const tNode of flow.tasks) {
          const foundInFlow = tNode.mountedAgents.find(
            (a) => a.agentId === selection.agent.agentId,
          );
          if (foundInFlow) {
            return { kind: "agent", agent: foundInFlow };
          }
        }
      }
      return null;
    }
    if (!topology) return selection;
    if (selection.kind === "member") {
      const fresh = topology.members.find((m) => m.nodeKey === selection.member.nodeKey);
      return fresh ? { kind: "member", member: fresh } : null;
    }
    if (selection.kind === "trigger") {
      const fresh = topology.triggers.find((tr) => tr.nodeKey === selection.trigger.nodeKey);
      return fresh ? { kind: "trigger", trigger: fresh } : null;
    }
    if (selection.kind === "bot") {
      const fresh = topology.bots.find((b) => b.nodeKey === selection.bot.nodeKey);
      return fresh ? { kind: "bot", bot: fresh } : null;
    }
    if (selection.kind === "workspace" || selection.kind === "archived_agents") {
      const fresh = topology.workspaceGroups.find(
        (wg) => wg.nodeKey === selection.workspace.nodeKey,
      );
      return fresh ? { kind: selection.kind, workspace: fresh } : null;
    }
    const fresh = topology.edges.find((e) => e.edgeKey === selection.edge.edgeKey);
    return fresh ? { kind: "edge", edge: fresh } : null;
  }, [selection, topology, flow, viewMode]);

  const wideDesktop = containerWidth >= 1100;
  const selectedKey = getSelectionKey(resolvedSelection);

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
                    testID={`bot-graph-host-pill-${hId}`}
                    accessibilityRole="button"
                    onPress={() => {
                      if (hId !== resolvedHostId) {
                        setSelection(null);
                        setFlow(null);
                        setSelectedRootTaskId(null);
                        setFocusRootTaskId(null);
                        setFocusNodeKey(null);
                        setPendingHighlightTaskId(null);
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
              setPendingHighlightTaskId(null);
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
              containerWidth={
                wideDesktop && resolvedSelection ? containerWidth - 396 : containerWidth - 24
              }
              theme={theme}
              onSelect={(nextSel) => setSelection(nextSel)}
              onOpenThread={(botId, threadId) =>
                openHostBotWorkbench({
                  hostId: resolvedHostId,
                  botId,
                  threadId,
                  ...(effectiveActorMemberId ? { actorMemberId: effectiveActorMemberId } : {}),
                })
              }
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
              selectedTaskId={selectedKey ?? pendingHighlightTaskId}
              containerWidth={
                wideDesktop && resolvedSelection ? containerWidth - 396 : containerWidth - 24
              }
              compactLayout={layout.compact}
              theme={theme}
              onSelectRootTask={(rootId) => {
                setSelectedRootTaskId(rootId);
                setSelection(null);
                setPendingHighlightTaskId(null);
              }}
              onChangeLayoutMode={setLayoutMode}
              onSelectTask={(task) => setSelection({ kind: "task_node", task })}
              onLocateInTopology={handleLocateInTopology}
              onSelectAgent={(ag) => setSelection({ kind: "agent", agent: ag })}
            />
          ) : null}
        </View>

        <BotGraphDetailDrawer
          selection={resolvedSelection}
          hostId={resolvedHostId}
          actorMemberId={effectiveActorMemberId}
          topology={topology}
          flow={flow}
          wideDesktop={wideDesktop}
          theme={theme}
          layout={layout}
          navigation={navigation}
          onClose={() => {
            setSelection(null);
            setPendingHighlightTaskId(null);
          }}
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
