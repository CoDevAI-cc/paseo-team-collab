import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  openExternalUrl,
  type PluginHostProps,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatTaskDurationCompact,
  resolveThreadWaitingDurationMs,
  SYSTEM_BOT_DEFAULT_EMAIL,
  type BotGraphPendingPermissionEntry,
  type BotGraphTaskFlowNode,
  type BotGraphTaskFlowPayload,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyEdge,
  type BotGraphTopologyMemberNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyTriggerNode,
  type BotGraphTopologyWorkspaceGroup,
  type TriagePermissionSummary,
  type WorkspaceOwnerMetadata,
} from "../shared/contracts.js";
import { BotAvatar } from "./bot-avatars.js";
import {
  buildMemberLifecycleSegments,
  getGraphThreadKindLabelKey,
  getGraphThreadLifecycleLabelKey,
} from "./bot-topology-view.js";
import {
  getAgentRuntimeStatusLabelKey,
  getAnyBotOrTaskStatusLabelKey,
  getBotRuntimeStatusLabelKey,
  getBotTaskStatusLabelKey,
  getBotTaskStatusTone,
  getGraphEdgeItemKindLabelKey,
} from "./bot-task-timeline-card.js";
import { openHostBotWorkbench } from "./host-registry.js";
import { InPlacePermissionPanel } from "./in-place-actions.js";
import { translateCount, useTeamCollabTranslation } from "./messages.js";

export type BotGraphSelection =
  | { kind: "member"; member: BotGraphTopologyMemberNode }
  | { kind: "trigger"; trigger: BotGraphTopologyTriggerNode }
  | { kind: "bot"; bot: BotGraphTopologyBotNode }
  | { kind: "workspace"; workspace: BotGraphTopologyWorkspaceGroup }
  | { kind: "agent"; agent: BotGraphTopologyAgentSummary }
  | { kind: "archived_agents"; workspace: BotGraphTopologyWorkspaceGroup }
  | { kind: "edge"; edge: BotGraphTopologyEdge }
  | { kind: "task_node"; task: BotGraphTaskFlowNode };

export interface BotGraphDetailDrawerProps {
  selection: BotGraphSelection | null;
  hostId: string;
  actorMemberId: string | null;
  topology: BotGraphTopologyPayload | null;
  flow: BotGraphTaskFlowPayload | null;
  wideDesktop: boolean;
  theme: PluginHostProps["theme"];
  layout: PluginHostProps["layout"];
  navigation?: PluginScreenProps["navigation"];
  onClose(): void;
  onOpenTaskFlow(rootTaskId: string, taskId?: string | null): void;
  onLocateInTopology(params: { rootTaskId?: string | null; nodeKey?: string | null }): void;
  onPermissionCompleted(): void;
}

function isHttpUrl(ref: string): boolean {
  return /^https?:\/\//i.test(ref.trim());
}

export function BotGraphDetailDrawer({
  selection,
  hostId,
  actorMemberId,
  topology,
  flow,
  wideDesktop,
  theme,
  layout,
  navigation,
  onClose,
  onOpenTaskFlow,
  onLocateInTopology,
  onPermissionCompleted,
}: BotGraphDetailDrawerProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();

  if (!selection) {
    return null;
  }

  const formatStatusText = (rawStatus: string): string => {
    const key = getAnyBotOrTaskStatusLabelKey(rawStatus);
    return key ? t(key) : rawStatus.replace(/_/g, " ");
  };

  let headerTitle = t("botGraph.drawerTitle");
  if (selection.kind === "bot") {
    headerTitle = selection.bot.name;
  } else if (selection.kind === "member") {
    headerTitle = selection.member.name;
  } else if (selection.kind === "trigger") {
    headerTitle = selection.trigger.label;
  } else if (selection.kind === "workspace") {
    headerTitle = selection.workspace.name;
  } else if (selection.kind === "agent") {
    headerTitle = selection.agent.title;
  } else if (selection.kind === "archived_agents") {
    headerTitle = `${selection.workspace.name} (+${selection.workspace.archivedCount})`;
  } else if (selection.kind === "edge") {
    headerTitle =
      selection.edge.kind === "bot_bot_history_30d"
        ? t("botGraph.edgeHistoryTitle")
        : t("botGraph.edgeActiveTitle");
  } else if (selection.kind === "task_node") {
    headerTitle = selection.task.title;
  }

  const renderPermissionEntries = (
    entries: readonly BotGraphPendingPermissionEntry[],
    workspaceId: string | null,
    owner: WorkspaceOwnerMetadata | null,
  ) => {
    if (entries.length === 0) return null;
    return (
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionTitle, { color: theme.colors.statusWarning }]}>
          {t("botGraph.pendingPermissionsSection", { count: entries.length })}
        </Text>
        {entries.map((entry) => (
          <View
            key={`${entry.agentId}:${entry.permission.requestId}`}
            style={[
              styles.permCard,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.statusWarning },
            ]}
          >
            <InPlacePermissionPanel
              hostId={hostId}
              agentId={entry.agentId}
              workspaceId={workspaceId}
              permission={entry.permission}
              owner={owner}
              actingMemberId={actorMemberId}
              navigation={navigation}
              theme={theme}
              layout={layout}
              onCompleted={onPermissionCompleted}
            />
          </View>
        ))}
      </View>
    );
  };

  const renderPermissionList = (
    agentId: string,
    workspaceId: string | null,
    owner: WorkspaceOwnerMetadata | null,
    permissions: readonly TriagePermissionSummary[],
  ) =>
    renderPermissionEntries(
      permissions.map((permission) => ({ agentId, permission })),
      workspaceId,
      owner,
    );

  const renderBody = () => {
    if (selection.kind === "member") {
      const m = selection.member;
      const lifecycleSegments = buildMemberLifecycleSegments(m, t);
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            {lifecycleSegments.map((seg) => {
              let borderColor = theme.colors.border;
              let textColor = theme.colors.foreground;
              if (seg.tone === "accent") {
                borderColor = theme.colors.accent;
                textColor = theme.colors.accent;
              } else if (seg.tone === "warning") {
                borderColor = theme.colors.statusWarning;
                textColor = theme.colors.statusWarning;
              } else if (seg.tone === "danger") {
                borderColor = theme.colors.statusDanger;
                textColor = theme.colors.statusDanger;
              } else if (seg.tone === "muted") {
                textColor = theme.colors.foregroundMuted;
              }
              return (
                <View
                  key={seg.key}
                  style={[styles.pill, { borderColor, backgroundColor: theme.colors.surface0 }]}
                >
                  <Text style={{ fontSize: 11, color: textColor }}>{seg.label}</Text>
                </View>
              );
            })}
          </View>
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>@{m.memberId}</Text>
        </View>
      );
    }

    if (selection.kind === "trigger") {
      const tr = selection.trigger;
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {tr.kind === "schedule"
                  ? t("botGraph.triggerScheduleKind")
                  : t("botGraph.triggerEventKind")}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  tr.recentRunCount,
                  "botGraph.recentRunsCountOne",
                  "botGraph.recentRunsCount",
                )}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  tr.activeTaskCount,
                  "botGraph.activeTasksCountOne",
                  "botGraph.activeTasksCount",
                )}
              </Text>
            </View>
          </View>
        </View>
      );
    }

    if (selection.kind === "bot") {
      const b = selection.bot;
      const relatedRoots = (topology?.rootTaskChoices ?? []).filter(
        (r) => r.ownerBotId === b.botId,
      );
      const botOwner: WorkspaceOwnerMetadata = {
        id: `bot:${b.botId}`,
        kind: "bot",
        name: b.name,
        email: SYSTEM_BOT_DEFAULT_EMAIL,
        assignedAt: topology?.generatedAt ?? "",
      };
      return (
        <View style={styles.bodyStack}>
          <View style={styles.botHeaderRow}>
            <BotAvatar
              avatar={b.avatar}
              avatarDataUri={b.avatarDataUri}
              size={34}
              status={b.status}
              scope={b.scope}
              showBadges={false}
              theme={theme}
            />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 13, fontWeight: "600", color: theme.colors.foreground }}>
                {b.name}
              </Text>
              <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                {b.scope === "team" ? t("botGraph.scopeTeam") : t("botGraph.scopePersonal")} ·{" "}
                {t(getBotRuntimeStatusLabelKey(b.status))}
              </Text>
            </View>
          </View>

          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  b.activeTaskCount,
                  "botGraph.activeTasksCountOne",
                  "botGraph.activeTasksCount",
                )}
              </Text>
            </View>
            {b.hidden ? (
              <View
                testID={`bot-graph-drawer-hidden-${b.botId}`}
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("bots.hiddenBadge")}
                </Text>
              </View>
            ) : null}
            {b.driftAlertTaskCount > 0 ? (
              <View
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusDanger }}>
                  {translateCount(
                    t,
                    b.driftAlertTaskCount,
                    "botGraph.driftAlertCountOne",
                    "botGraph.driftAlertCount",
                  )}
                </Text>
              </View>
            ) : null}
            {(b.pendingConfirmTaskCount ?? 0) > 0 ? (
              <View
                testID={`bot-graph-drawer-pending-confirm-${b.botId}`}
                style={[
                  styles.pill,
                  {
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {translateCount(
                    t,
                    b.pendingConfirmTaskCount ?? 0,
                    "botGraph.pendingConfirmCountOne",
                    "botGraph.pendingConfirmCount",
                  )}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.actionRow}>
            <Pressable
              testID="bot-graph-drawer-open-thread-btn"
              accessibilityRole="button"
              onPress={() =>
                openHostBotWorkbench({
                  hostId,
                  botId: b.botId,
                  ...(b.primaryThreadId ? { threadId: b.primaryThreadId } : {}),
                  ...(actorMemberId ? { actorMemberId } : {}),
                })
              }
              style={[
                styles.btn,
                { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
              ]}
            >
              <Icon name="ExternalLink" size={12} color="#ffffff" />
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
                {t("botGraph.openThreadAction")}
              </Text>
            </Pressable>
            <Pressable
              testID="bot-graph-drawer-open-tasks-btn"
              accessibilityRole="button"
              onPress={() =>
                openHostBotWorkbench({
                  hostId,
                  botId: b.botId,
                  inspectorTab: "tasks",
                  ...(actorMemberId ? { actorMemberId } : {}),
                })
              }
              style={[
                styles.btn,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="ListChecks" size={12} color={theme.colors.foreground} />
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t("botGraph.openTasksAction")}
              </Text>
            </Pressable>
            {b.primaryAgentId && navigation?.openAgent ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  navigation.openAgent?.({ agentId: b.primaryAgentId!, serverId: hostId })
                }
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Terminal" size={12} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("botGraph.openAgentAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {(() => {
            let botPermissionEntries = b.pendingPermissionEntries;
            if (
              botPermissionEntries.length === 0 &&
              b.pendingPermissions.length > 0 &&
              b.primaryAgentId
            ) {
              const fallbackAgentId = b.primaryAgentId;
              botPermissionEntries = b.pendingPermissions.map((permission) => ({
                agentId: fallbackAgentId,
                permission,
              }));
            }
            return renderPermissionEntries(botPermissionEntries, null, botOwner);
          })()}

          {(() => {
            const allBotThreads = [...(b.threadSummaries ?? []), ...(b.extraThreads ?? [])];
            const threadSectionCount = Math.max(b.activeThreadCount ?? 0, allBotThreads.length);
            const truncatedCount = Math.max(0, threadSectionCount - allBotThreads.length);
            return (
              <View testID="bot-graph-drawer-bot-threads" style={styles.sectionBlock}>
                <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                  {t("botGraph.botThreadsSection", { count: threadSectionCount })}
                </Text>
                {allBotThreads.length === 0 ? (
                  <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                    {t("botGraph.botThreadsEmptyHint")}
                  </Text>
                ) : (
                  allBotThreads.map((thr) => {
                    const waitMs = resolveThreadWaitingDurationMs(thr, topology?.generatedAt);
                    let statusHint: string | null = null;
                    let statusColor = theme.colors.foregroundMuted;
                    if (thr.runtimeStatus === "waiting_permission") {
                      statusHint = t("botGraph.runtimeStatusWaitingPermission");
                      statusColor = theme.colors.statusDanger;
                    } else if (thr.needsReply || thr.runtimeStatus === "needs_input") {
                      statusHint = t("botGraph.runtimeStatusNeedsInput");
                      statusColor = theme.colors.statusWarning;
                    }
                    const lifecycleColor =
                      thr.lifecycleState === "ready_to_archive"
                        ? theme.colors.statusWarning
                        : theme.colors.accent;
                    return (
                      <View
                        key={thr.threadId}
                        style={[
                          styles.itemCard,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: thr.needsReply
                              ? theme.colors.statusWarning
                              : theme.colors.border,
                          },
                        ]}
                      >
                        <View style={styles.rowBetween}>
                          <View
                            style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1 }}
                          >
                            <Icon name="MessageSquare" size={11} color={lifecycleColor} />
                            <Text
                              numberOfLines={1}
                              style={{
                                fontSize: 12,
                                fontWeight: "500",
                                color: theme.colors.foreground,
                                flex: 1,
                              }}
                            >
                              {thr.title}
                            </Text>
                          </View>
                          {thr.isPrimary ? (
                            <View
                              style={[
                                styles.pill,
                                {
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface1,
                                },
                              ]}
                            >
                              <Text style={{ fontSize: 10, color: theme.colors.foregroundMuted }}>
                                {t("botGraph.botThreadPrimaryBadge")}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <View style={styles.rowBetween}>
                          <View style={{ flex: 1, gap: 2 }}>
                            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                              {t(getGraphThreadKindLabelKey(thr.kind))} ·{" "}
                              <Text style={{ fontSize: 11, color: lifecycleColor }}>
                                {t(getGraphThreadLifecycleLabelKey(thr.lifecycleState))}
                              </Text>
                              {statusHint ? (
                                <Text style={{ fontSize: 11, color: statusColor }}>
                                  {" "}
                                  · {statusHint}
                                </Text>
                              ) : null}
                            </Text>
                            {waitMs !== null ? (
                              <Text style={{ fontSize: 10, color: statusColor }}>
                                {t("botGraph.botThreadWaitingFor", {
                                  duration: formatTaskDurationCompact(waitMs),
                                })}
                              </Text>
                            ) : null}
                          </View>
                          <Pressable
                            testID={`bot-graph-drawer-open-bot-thread-${thr.threadId}`}
                            accessibilityRole="button"
                            hitSlop={4}
                            onPress={() =>
                              openHostBotWorkbench({
                                hostId,
                                botId: b.botId,
                                threadId: thr.threadId,
                                ...(actorMemberId ? { actorMemberId } : {}),
                              })
                            }
                            style={[
                              styles.smallBtn,
                              {
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface1,
                              },
                            ]}
                          >
                            <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                            <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                              {t("botGraph.openThreadAction")}
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                    );
                  })
                )}
                {truncatedCount > 0 ? (
                  <Text
                    testID="bot-graph-drawer-bot-threads-truncated"
                    style={{ fontSize: 11, color: theme.colors.foregroundMuted }}
                  >
                    {t("botGraph.botThreadsTruncatedHint", {
                      shown: allBotThreads.length,
                      total: threadSectionCount,
                    })}
                  </Text>
                ) : null}
              </View>
            );
          })()}

          {relatedRoots.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.relatedRootTasksSection")}
              </Text>
              {relatedRoots.slice(0, 6).map((rc) => (
                <View
                  key={rc.rootTaskId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>
                    {rc.title}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text
                      style={{
                        fontSize: 11,
                        color: getBotTaskStatusTone(rc.status, theme),
                      }}
                    >
                      {t(getBotTaskStatusLabelKey(rc.status))} · {rc.totalTasks}
                    </Text>
                    <Pressable
                      testID={`bot-graph-drawer-flow-btn-${rc.rootTaskId}`}
                      accessibilityRole="button"
                      onPress={() => onOpenTaskFlow(rc.rootTaskId, rc.rootTaskId)}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                      <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}>
                        {t("botGraph.viewTaskFlowAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (selection.kind === "agent") {
      const ag = selection.agent;
      const ownerBot = topology?.bots.find((b) => b.botId === ag.ownerBotId) ?? null;
      const ownerMeta: WorkspaceOwnerMetadata | null = ownerBot
        ? {
            id: `bot:${ownerBot.botId}`,
            kind: "bot",
            name: ownerBot.name,
            email: SYSTEM_BOT_DEFAULT_EMAIL,
            assignedAt: topology?.generatedAt ?? "",
          }
        : null;
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
              </Text>
            </View>
            {ag.isArchived ? (
              <View
                style={[
                  styles.pill,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
                ]}
              >
                <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                  {t("botGraph.archivedBadgeLabel")}
                </Text>
              </View>
            ) : null}
          </View>

          <View style={styles.actionRow}>
            {navigation?.openAgent ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => navigation.openAgent?.({ agentId: ag.agentId, serverId: hostId })}
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                ]}
              >
                <Icon name="Terminal" size={12} color="#ffffff" />
                <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
                  {t("botGraph.openAgentAction")}
                </Text>
              </Pressable>
            ) : null}
            {ag.workspaceId && navigation?.openWorkspace ? (
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  navigation.openWorkspace?.({ workspaceId: ag.workspaceId!, serverId: hostId })
                }
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="Server" size={12} color={theme.colors.foreground} />
                <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                  {t("botGraph.openWorkspaceAction")}
                </Text>
              </Pressable>
            ) : null}
            {ag.relatedTaskIds[0] ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onOpenTaskFlow(ag.relatedTaskIds[0]!, ag.relatedTaskIds[0]!)}
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                ]}
              >
                <Icon name="GitBranch" size={12} color={theme.colors.accent} />
                <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                  {t("botGraph.viewTaskFlowAction")}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {renderPermissionList(ag.agentId, ag.workspaceId, ownerMeta, ag.pendingPermissions)}
        </View>
      );
    }

    if (selection.kind === "workspace" || selection.kind === "archived_agents") {
      const wg = selection.workspace;
      const showingArchivedFirst = selection.kind === "archived_agents";
      return (
        <View style={styles.bodyStack}>
          {wg.branch ? (
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{wg.branch}</Text>
          ) : null}
          {wg.workspaceId && navigation?.openWorkspace ? (
            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                onPress={() =>
                  navigation.openWorkspace?.({ workspaceId: wg.workspaceId!, serverId: hostId })
                }
                style={[
                  styles.btn,
                  { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
                ]}
              >
                <Icon name="ExternalLink" size={12} color="#ffffff" />
                <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
                  {t("botGraph.openWorkspaceAction")}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {!showingArchivedFirst && wg.activeAgents.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
                {t("botGraph.activeAgentsSection", { count: wg.activeAgents.length })}
              </Text>
              {wg.activeAgents.map((ag) => (
                <View
                  key={ag.agentId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                    {ag.title}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
                    </Text>
                    {navigation?.openAgent ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          navigation.openAgent?.({ agentId: ag.agentId, serverId: hostId })
                        }
                        style={[
                          styles.smallBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                          {t("botGraph.openAgentAction")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {wg.archivedAgents.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.archivedAgentsSection", { count: wg.archivedCount })}
              </Text>
              {wg.archivedAgents.map((ag) => (
                <View
                  key={ag.agentId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, color: theme.colors.foreground }}>{ag.title}</Text>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))}
                    </Text>
                    {navigation?.openAgent ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          navigation.openAgent?.({ agentId: ag.agentId, serverId: hostId })
                        }
                        style={[
                          styles.smallBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                          {t("botGraph.openAgentAction")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (selection.kind === "edge") {
      const edge = selection.edge;
      const isHist = edge.kind === "bot_bot_history_30d";
      return (
        <View style={styles.bodyStack}>
          <View style={styles.metaChips}>
            <View
              style={[
                styles.pill,
                {
                  borderColor: isHist ? theme.colors.border : theme.colors.accent,
                  backgroundColor: theme.colors.surface0,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: "600",
                  color: isHist ? theme.colors.foregroundMuted : theme.colors.accent,
                }}
              >
                {isHist ? t("botGraph.history30dBadge") : t("botGraph.activeEdgeBadge")}
              </Text>
            </View>
            <View
              style={[
                styles.pill,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
              ]}
            >
              <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                {translateCount(
                  t,
                  edge.count,
                  "botGraph.edgeItemsCountOne",
                  "botGraph.edgeItemsCount",
                )}
              </Text>
            </View>
          </View>

          {edge.items.length === 0 ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
              {t("botGraph.edgeStructuralNote")}
            </Text>
          ) : (
            <View style={styles.sectionBlock}>
              {edge.items.map((item) => (
                <View
                  key={`${item.kind}:${item.id}`}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                    {item.title}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t(getGraphEdgeItemKindLabelKey(item.kind))} · {formatStatusText(item.status)}
                    </Text>
                    {item.rootTaskId ? (
                      <Pressable
                        testID={`bot-graph-edge-item-flow-${item.rootTaskId}`}
                        accessibilityRole="button"
                        onPress={() =>
                          onOpenTaskFlow(item.rootTaskId!, item.kind === "task" ? item.id : null)
                        }
                        style={[
                          styles.smallBtn,
                          {
                            borderColor: theme.colors.accent,
                            backgroundColor: theme.colors.surface1,
                          },
                        ]}
                      >
                        <Icon name="GitBranch" size={11} color={theme.colors.accent} />
                        <Text
                          style={{ fontSize: 11, fontWeight: "600", color: theme.colors.accent }}
                        >
                          {t("botGraph.viewTaskFlowAction")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          )}
        </View>
      );
    }

    // selection.kind === "task_node"
    const task = selection.task;
    const ownerBot = topology?.bots.find((b) => b.botId === task.ownerBotId) ?? null;
    const taskOwner: WorkspaceOwnerMetadata | null = ownerBot
      ? {
          id: `bot:${ownerBot.botId}`,
          kind: "bot",
          name: ownerBot.name,
          email: SYSTEM_BOT_DEFAULT_EMAIL,
          assignedAt: flow?.generatedAt ?? topology?.generatedAt ?? "",
        }
      : {
          id: `bot:${task.ownerBotId}`,
          kind: "bot",
          name: task.ownerBotName,
          email: SYSTEM_BOT_DEFAULT_EMAIL,
          assignedAt: flow?.generatedAt ?? topology?.generatedAt ?? "",
        };
    const statusColor = getBotTaskStatusTone(task.status, theme);

    return (
      <View style={styles.bodyStack}>
        <View style={styles.metaChips}>
          <View
            style={[
              styles.pill,
              { borderColor: statusColor, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={{ fontSize: 11, fontWeight: "600", color: statusColor }}>
              {t(getBotTaskStatusLabelKey(task.status))}
            </Text>
          </View>
          <View
            style={[
              styles.pill,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
              {task.ownerBotName}
            </Text>
          </View>
          <View
            style={[
              styles.pill,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="Clock" size={10} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {formatTaskDurationCompact(task.durationMs)}
            </Text>
          </View>
        </View>

        {task.summary ? (
          <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{task.summary}</Text>
        ) : null}

        {task.blockedReason ? (
          <View
            style={[
              styles.alertBox,
              { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
            <Text style={{ fontSize: 11, color: theme.colors.statusDanger, flex: 1 }}>
              {task.blockedReason}
            </Text>
          </View>
        ) : null}

        {task.driftState === "needs_review" ? (
          <View
            style={[
              styles.alertBox,
              { borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="AlertTriangle" size={12} color={theme.colors.statusDanger} />
            <Text
              style={{ fontSize: 11, fontWeight: "600", color: theme.colors.statusDanger, flex: 1 }}
            >
              {task.driftReason === "execution_failed_or_closed"
                ? t("bots.tasksDriftFailedTitle")
                : t("bots.tasksDriftTitle")}
            </Text>
          </View>
        ) : null}

        {task.driftState === "pending_confirm" ? (
          <View
            testID={`bot-graph-drawer-pending-confirm-${task.taskId}`}
            style={[
              styles.alertBox,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 },
            ]}
          >
            <Icon name="Clock" size={12} color={theme.colors.foregroundMuted} />
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}>
              {t("bots.tasksPendingConfirmTitle")}
            </Text>
          </View>
        ) : null}

        {task.unmetDependencies.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.statusWarning }]}>
              {t("botGraph.unmetDepsSection", { count: task.unmetDependencies.length })}
            </Text>
            {task.unmetDependencies.map((dep) => (
              <Text key={dep.taskId} style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                · {dep.title} ({t(getBotTaskStatusLabelKey(dep.status))})
              </Text>
            ))}
          </View>
        ) : null}

        <View style={styles.actionRow}>
          <Pressable
            testID="bot-graph-drawer-locate-topology-btn"
            accessibilityRole="button"
            onPress={() =>
              onLocateInTopology({
                rootTaskId: flow?.rootTaskId ?? task.rootTaskId,
                nodeKey: `bot:${task.ownerBotId}`,
              })
            }
            style={[
              styles.btn,
              { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
            ]}
          >
            <Icon name="GitMerge" size={12} color="#ffffff" />
            <Text style={{ fontSize: 11, fontWeight: "600", color: "#ffffff" }}>
              {t("botGraph.locateInTopologyAction")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() =>
              openHostBotWorkbench({
                hostId,
                botId: task.ownerBotId,
                inspectorTab: "tasks",
                focusTaskId: task.taskId,
                ...(actorMemberId ? { actorMemberId } : {}),
              })
            }
            style={[
              styles.btn,
              { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
            ]}
          >
            <Icon name="ListChecks" size={12} color={theme.colors.foreground} />
            <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
              {t("botGraph.openTasksAction")}
            </Text>
          </Pressable>
        </View>

        {(task.linkedThreads?.length ?? 0) > 0 ? (
          <View testID="bot-graph-drawer-linked-threads" style={styles.sectionBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("botGraph.linkedThreadsSection", { count: task.linkedThreads!.length })}
            </Text>
            {task.linkedThreads!.map((thr) => {
              let kindKey:
                | "bots.threadKindHuman"
                | "bots.threadKindDelegation"
                | "bots.threadKindSchedule" = "bots.threadKindHuman";
              if (thr.kind === "delegation") {
                kindKey = "bots.threadKindDelegation";
              } else if (thr.kind === "schedule") {
                kindKey = "bots.threadKindSchedule";
              }
              let lifecycleKey:
                | "bots.threadLifecycleActive"
                | "bots.threadLifecycleReady"
                | "bots.threadLifecycleArchived"
                | "bots.threadLifecycleUserArchived" = "bots.threadLifecycleActive";
              let lifecycleColor = theme.colors.accent;
              if (thr.lifecycleState === "ready_to_archive") {
                lifecycleKey = "bots.threadLifecycleReady";
                lifecycleColor = theme.colors.statusWarning;
              } else if (thr.lifecycleState === "archived") {
                lifecycleKey =
                  thr.archivedReason === "user"
                    ? "bots.threadLifecycleUserArchived"
                    : "bots.threadLifecycleArchived";
                lifecycleColor = theme.colors.foregroundMuted;
              }
              return (
                <View
                  key={thr.threadId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1 }}>
                      <Icon name="MessageSquare" size={11} color={lifecycleColor} />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 12,
                          fontWeight: "500",
                          color: theme.colors.foreground,
                          flex: 1,
                        }}
                      >
                        {thr.title}
                      </Text>
                    </View>
                  </View>
                  <View style={styles.rowBetween}>
                    <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
                      {t(kindKey)} ·{" "}
                      <Text style={{ fontSize: 11, color: lifecycleColor }}>{t(lifecycleKey)}</Text>
                    </Text>
                    <Pressable
                      testID={`bot-graph-drawer-open-thread-${thr.threadId}`}
                      accessibilityRole="button"
                      hitSlop={4}
                      onPress={() =>
                        openHostBotWorkbench({
                          hostId,
                          botId: thr.botId,
                          threadId: thr.threadId,
                          ...(actorMemberId ? { actorMemberId } : {}),
                        })
                      }
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon name="ExternalLink" size={11} color={theme.colors.accent} />
                      <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                        {t("botGraph.openThreadAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {task.mountedAgents.map((ag) => (
          <View key={ag.agentId} style={styles.sectionBlock}>
            <View
              style={[
                styles.itemCard,
                { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                {ag.title} ({t(getAgentRuntimeStatusLabelKey(ag.runtimeStatus))})
              </Text>
              {navigation?.openAgent ? (
                <View style={styles.actionRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      navigation.openAgent?.({ agentId: ag.agentId, serverId: hostId })
                    }
                    style={[
                      styles.smallBtn,
                      { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 },
                    ]}
                  >
                    <Icon name="Terminal" size={11} color={theme.colors.foreground} />
                    <Text style={{ fontSize: 11, color: theme.colors.foreground }}>
                      {t("botGraph.openAgentAction")}
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
            {renderPermissionList(ag.agentId, ag.workspaceId, taskOwner, ag.pendingPermissions)}
          </View>
        ))}

        {task.deliverables.length > 0 ? (
          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionTitle, { color: theme.colors.foreground }]}>
              {t("botGraph.deliverablesSection", { count: task.deliverables.length })}
            </Text>
            {task.deliverables.map((del) => {
              const url = isHttpUrl(del.ref);
              return (
                <View
                  key={del.deliverableId}
                  style={[
                    styles.itemCard,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ fontSize: 12, fontWeight: "500", color: theme.colors.foreground }}>
                    {del.label}
                  </Text>
                  <View style={styles.rowBetween}>
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: 11, color: theme.colors.foregroundMuted, flex: 1 }}
                    >
                      {del.ref}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        if (url) {
                          void openExternalUrl(del.ref.trim());
                        } else {
                          copyText(del.ref);
                          toast.show(t("botGraph.copiedRefToast"), { variant: "success" });
                        }
                      }}
                      style={[
                        styles.smallBtn,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      <Icon
                        name={url ? "ExternalLink" : "Copy"}
                        size={11}
                        color={theme.colors.accent}
                      />
                      <Text style={{ fontSize: 11, color: theme.colors.accent }}>
                        {url ? t("botGraph.openLinkAction") : t("botGraph.copyRefAction")}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}
      </View>
    );
  };

  if (!wideDesktop) {
    return (
      <Modal
        open={Boolean(selection)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
        title={headerTitle}
        icon={<Icon name="Layers" size={16} color={theme.colors.accent} />}
      >
        <Modal.Content>
          <ScrollView style={{ maxHeight: 480 }}>{renderBody()}</ScrollView>
        </Modal.Content>
      </Modal>
    );
  }

  return (
    <View
      testID="bot-graph-detail-drawer"
      style={[
        styles.dockedDrawer,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={[styles.drawerHeader, { borderBottomColor: theme.colors.border }]}>
        <Text
          numberOfLines={1}
          style={{ fontSize: 14, fontWeight: "700", color: theme.colors.foreground, flex: 1 }}
        >
          {headerTitle}
        </Text>
        <Pressable
          testID="bot-graph-drawer-close-btn"
          accessibilityRole="button"
          accessibilityLabel={t("botGraph.closeDrawerA11y")}
          onPress={onClose}
          hitSlop={6}
          style={styles.closeBtn}
        >
          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      <ScrollView style={styles.drawerScroll} contentContainerStyle={styles.drawerScrollContent}>
        {renderBody()}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  dockedDrawer: {
    width: 380,
    borderLeftWidth: 1,
    flexShrink: 0,
  },
  drawerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  closeBtn: {
    padding: 4,
    borderRadius: 6,
  },
  drawerScroll: {
    flex: 1,
  },
  drawerScrollContent: {
    padding: 14,
  },
  bodyStack: {
    gap: 12,
  },
  botHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  metaChips: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  btn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  smallBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  sectionBlock: {
    gap: 6,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  itemCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 9,
    gap: 6,
  },
  permCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
  },
  alertBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 7,
    padding: 8,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
});
