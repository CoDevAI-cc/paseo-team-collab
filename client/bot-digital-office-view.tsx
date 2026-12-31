import React, { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  computeOfficeLayout,
  inferOrgArchetype,
  type BotGraphOrgArchetype,
  type BotGraphTopologyAgentSummary,
  type BotGraphTopologyBotNode,
  type BotGraphTopologyPayload,
  type BotGraphTopologyWorkspaceGroup,
  type OfficeDeskSlot,
  type OfficeGroupBy,
  type OfficeLayoutResult,
  type OfficePresenceInput,
  type OfficeRoomLayout,
} from "../shared/contracts.js";
import {
  IDENTITY_BASE_HEX,
  resolveIdentityForeground,
  type IdentityColorName,
} from "../shared/identity-palette.js";
import { computeContrastRatio, ensureContrastColor, withColorAlpha } from "./appearance.js";
import { BotAvatar } from "./bot-avatars.js";
import { CartoonDigitalOfficeSvg } from "./bot-command-center-office-svg.js";
import {
  buildCommandCenterPalette,
  type CommandCenterPalette,
} from "./bot-command-center-theme.js";
import type { BotGraphSelection } from "./bot-graph-detail-drawer.js";
import {
  buildTopologyNodeToBotResolver,
  computeHistoryCountsByBot,
  filterLiveWorkspaces,
  isSilentIdleBot,
  sanitizeLiveText,
} from "./bot-graph-live-model.js";
import {
  translateCount,
  useTeamCollabTranslation,
  type TeamCollabTranslateFn,
} from "./messages.js";
import { prefersReducedMotionWeb, subscribePrefersReducedMotionWeb } from "./web.js";

export const OFFICE_NARROW_BREAKPOINT = 390;
const BARE_OFFICE_ID_RE = /^(?:wks|bot|srv|thr|ag|mem)[-_][0-9a-zA-Z_-]{3,}$/i;

export interface BotDigitalOfficeViewProps {
  topology: BotGraphTopologyPayload;
  selectedKey: string | null;
  containerWidth: number;
  theme: PluginHostProps["theme"];
  palette?: CommandCenterPalette;
  motionEnabled?: boolean;
  embeddedInLiveView?: boolean;
  initialGroupBy?: OfficeGroupBy;
  onSelect(selection: BotGraphSelection): void;
  onOpenBotSchedules?(bot: BotGraphTopologyBotNode): void;
  onOpenBotBlockedTasks?(bot: BotGraphTopologyBotNode): void;
  onGroupByChange?(next: OfficeGroupBy): void;
}

function isDarkTheme(theme: PluginHostProps["theme"]): boolean {
  const ratio = computeContrastRatio(theme.colors.surface0, "#000000");
  return ratio !== null && ratio < 4.5;
}

function sanitizeOfficeLabel(raw: string | null | undefined, fallback: string): string {
  const base = sanitizeLiveText(raw);
  if (!base) return fallback;
  if (BARE_OFFICE_ID_RE.test(base)) return fallback;
  return base;
}

function resolveRoomDisplayTitle(
  room: OfficeRoomLayout,
  archetype: BotGraphOrgArchetype,
  t: TeamCollabTranslateFn,
): string {
  if (room.frosted || room.roomKind === "private_frosted") {
    return t("botGraph.officeRoomPrivate");
  }
  if (room.roomKind === "pantry") {
    return t("botGraph.officeRoomPantry");
  }
  if (room.roomKind === "duty_lounge") {
    return t("botGraph.officeRoomDutyLounge");
  }
  if (room.groupKey === "workspace:active-agents") {
    return t("botGraph.officeRoomActiveAgents");
  }
  if (room.groupKey === "member:general") {
    return t("botGraph.officeRoomGeneralWorkspace");
  }
  if (room.isHubRoom) {
    const baseLabel = sanitizeOfficeLabel(room.label, "");
    const title =
      archetype === "single" ? t("botGraph.officeRoomOwner") : t("botGraph.officeRoomControlDesk");
    return baseLabel ? `${title} · ${baseLabel}` : title;
  }
  if (archetype === "single" && room.roomKind === "active") {
    return t("botGraph.officeRoomOwner");
  }
  return sanitizeOfficeLabel(room.label, t("botGraph.liveFallbackWorkspace"));
}

function resolveRoomSubtitle(room: OfficeRoomLayout, t: TeamCollabTranslateFn): string {
  if (room.frosted || room.roomKind === "private_frosted") {
    return t("botGraph.officeRoomPrivateSubtitle");
  }
  if (room.roomKind === "pantry") {
    return translateCount(
      t,
      room.botCount,
      "botGraph.officeRoomMembersCountOne",
      "botGraph.officeRoomMembersCount",
    );
  }
  if (room.roomKind === "duty_lounge") {
    return translateCount(
      t,
      room.botOverflowCount,
      "botGraph.officeRoomDutyLoungeFoldedOne",
      "botGraph.officeRoomDutyLoungeFolded",
    );
  }
  const parts: string[] = [];
  if (room.botCount > 0) {
    parts.push(
      translateCount(
        t,
        room.botCount,
        "botGraph.officeRoomMembersCountOne",
        "botGraph.officeRoomMembersCount",
      ),
    );
  }
  if (room.subagentCount > 0) {
    if (room.subagentOverflowCount > 0) {
      parts.push(
        t("botGraph.officeRoomSubagentsFolded", {
          count: room.subagentCount,
          overflow: room.subagentOverflowCount,
        }),
      );
    } else {
      parts.push(
        translateCount(
          t,
          room.subagentCount,
          "botGraph.officeRoomSubagentsCountOne",
          "botGraph.officeRoomSubagentsCount",
        ),
      );
    }
  }
  return parts.join(" · ");
}

function resolveStrictPresenceFields(presence: OfficePresenceInput | null): {
  memberDisplayName: string;
  activeCount: number;
  blockedCount: number;
  hasPendingReply: boolean;
} {
  if (!presence) {
    return {
      memberDisplayName: "",
      activeCount: 0,
      blockedCount: 0,
      hasPendingReply: false,
    };
  }
  // Strictly extract ONLY the 4 displayed privacy fields (roomKey stays internal for layout keying).
  return {
    memberDisplayName: sanitizeOfficeLabel(presence.memberDisplayName, ""),
    activeCount:
      typeof presence.activeCount === "number" && Number.isFinite(presence.activeCount)
        ? Math.max(0, Math.floor(presence.activeCount))
        : 0,
    blockedCount:
      typeof presence.blockedCount === "number" && Number.isFinite(presence.blockedCount)
        ? Math.max(0, Math.floor(presence.blockedCount))
        : 0,
    hasPendingReply: Boolean(presence.hasPendingReply),
  };
}

function resolveStatusLabel(status: string | null | undefined, t: TeamCollabTranslateFn): string {
  const normalized = (status ?? "idle").trim().toLowerCase();
  if (normalized === "waiting_permission") {
    return t("botGraph.officeStatusWaitingPermission");
  }
  if (normalized === "blocked" || normalized === "error") {
    return t("botGraph.officeStatusBlocked");
  }
  if (normalized === "needs_input") return t("botGraph.officeStatusPending");
  if (normalized === "delegation_waiting") {
    return t("botGraph.officeStatusDelegationWaiting");
  }
  if (normalized === "unread") return t("botGraph.officeStatusUnread");
  if (normalized === "running") return t("botGraph.officeStatusRunning");
  if (normalized === "paused") return t("botGraph.officeStatusPaused");
  return t("botGraph.officeStatusIdle");
}

function resolveDeskStatusTone(
  status: string | null | undefined,
): "waiting_permission" | "blocked" | "pending" | "running" | "idle" {
  const normalized = (status ?? "idle").trim().toLowerCase();
  if (normalized === "waiting_permission") {
    return "waiting_permission";
  }
  if (normalized === "blocked" || normalized === "error" || normalized === "failed") {
    return "blocked";
  }
  if (normalized === "needs_input") return "pending";
  if (normalized === "running") return "running";
  return "idle";
}

function getArchetypeLabel(archetype: BotGraphOrgArchetype, t: TeamCollabTranslateFn): string {
  if (archetype === "single") return t("botGraph.archetypeSingle");
  if (archetype === "flat") return t("botGraph.archetypeFlat");
  if (archetype === "hybrid") return t("botGraph.archetypeHybrid");
  return t("botGraph.archetypeHubSpoke");
}

function getGroupByLabel(dim: OfficeGroupBy, t: TeamCollabTranslateFn): string {
  if (dim === "member") return t("botGraph.officeGroupByMember");
  if (dim === "host") return t("botGraph.officeGroupByHost");
  return t("botGraph.officeGroupByTeam");
}

function resolveAccentHex(
  color: IdentityColorName | null,
  isDark: boolean,
  fallback: string,
): string {
  if (!color) return fallback;
  return resolveIdentityForeground(color, isDark) || IDENTITY_BASE_HEX[color] || fallback;
}

function formatShortBranchSuffix(rawBranch: string | null | undefined): string | null {
  const clean = sanitizeLiveText(rawBranch);
  if (!clean) return null;
  if (clean.length <= 20) return clean;
  const parts = clean.split("/").filter(Boolean);
  const tail = parts[parts.length - 1] ?? clean;
  return tail.length <= 20 ? tail : tail.slice(0, 19) + "…";
}

function OfficeFallbackList({
  layout,
  resolvedArchetype,
  botById,
  agentById,
  workspaceById,
  selectedKey,
  compactPadding = false,
  theme,
  t,
  onSelectBot,
  onSelectAgent,
  onSelectOverflow,
}: {
  layout: OfficeLayoutResult;
  resolvedArchetype: BotGraphOrgArchetype;
  botById: ReadonlyMap<string, BotGraphTopologyBotNode>;
  agentById: ReadonlyMap<string, BotGraphTopologyAgentSummary>;
  workspaceById: ReadonlyMap<string, BotGraphTopologyWorkspaceGroup>;
  selectedKey: string | null;
  compactPadding?: boolean;
  theme: PluginHostProps["theme"];
  t: TeamCollabTranslateFn;
  onSelectBot(bot: BotGraphTopologyBotNode): void;
  onSelectAgent(agent: BotGraphTopologyAgentSummary): void;
  onSelectOverflow(slot: OfficeDeskSlot): void;
}): React.ReactElement {
  const isDark = isDarkTheme(theme);

  return React.createElement(
    View,
    { testID: "office-fallback-list", style: styles.fallbackList },
    ...layout.rooms.map((room) => {
      const isFrosted = room.frosted || room.roomKind === "private_frosted";
      const title = resolveRoomDisplayTitle(room, resolvedArchetype, t);
      const subtitle = resolveRoomSubtitle(room, t);
      const accentHex = isFrosted
        ? theme.colors.foregroundMuted
        : resolveAccentHex(room.accentColor, isDark, theme.colors.accent);

      if (isFrosted) {
        const safe = resolveStrictPresenceFields(room.presence);
        const pills: React.ReactElement[] = [];
        if (safe.activeCount > 0) {
          pills.push(
            <View
              key="active"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeRoomPrivateActive", { count: safe.activeCount })}
              </Text>
            </View>,
          );
        }
        if (safe.blockedCount > 0) {
          const dangerBg = withColorAlpha(theme.colors.statusDanger, isDark ? 0.2 : 0.12);
          const dangerFg = ensureContrastColor(
            theme.colors.statusDanger,
            theme.colors.surface1,
            4.5,
          );
          pills.push(
            <View
              key="blocked"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: dangerBg,
                  borderColor: withColorAlpha(dangerFg, 0.45),
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: dangerFg }]}>
                {t("botGraph.officeRoomPrivateBlocked", { count: safe.blockedCount })}
              </Text>
            </View>,
          );
        }
        if (safe.hasPendingReply) {
          const warnBg = withColorAlpha(theme.colors.statusWarning, isDark ? 0.2 : 0.14);
          const warnFg = ensureContrastColor(
            theme.colors.statusWarning,
            theme.colors.surface1,
            4.5,
          );
          pills.push(
            <View
              key="reply"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: warnBg,
                  borderColor: withColorAlpha(warnFg, 0.45),
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: warnFg }]}>
                {t("botGraph.officeRoomPrivatePendingReply")}
              </Text>
            </View>,
          );
        }
        if (pills.length === 0) {
          pills.push(
            <View
              key="idle"
              style={[
                styles.fallbackMetaPill,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.fallbackMetaText, { color: theme.colors.foregroundMuted }]}>
                {t("botGraph.officeRoomPrivateIdle")}
              </Text>
            </View>,
          );
        }

        return (
          <View
            key={room.roomId}
            testID={`office-private-card-${room.roomKey}`}
            accessibilityState={{ disabled: true }}
            aria-disabled={true}
            style={[
              styles.roomCard,
              compactPadding && styles.roomCardCompact,
              styles.roomCardFrosted,
              {
                backgroundColor: withColorAlpha(theme.colors.surface2, isDark ? 0.8 : 0.72),
                borderColor: isDark ? "#94a3b8" : theme.colors.border,
              },
            ]}
          >
            <View style={styles.roomCardHeader}>
              <View style={styles.roomCardTitleRow}>
                <Icon name="Lock" size={13} color={theme.colors.foregroundMuted} />
                <Text
                  numberOfLines={1}
                  style={[styles.roomCardTitle, { color: theme.colors.foreground }]}
                >
                  {safe.memberDisplayName ? `${title} · ${safe.memberDisplayName}` : title}
                </Text>
              </View>
            </View>
            <Text style={[styles.roomCardSubtitle, { color: theme.colors.foregroundMuted }]}>
              {subtitle}
            </Text>
            <View style={styles.fallbackPillRow}>{pills}</View>
          </View>
        );
      }

      return (
        <View
          key={room.roomId}
          testID={`office-room-card-${room.roomId}`}
          style={[
            styles.roomCard,
            compactPadding && styles.roomCardCompact,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              borderLeftColor: accentHex,
              borderLeftWidth: 3,
            },
          ]}
        >
          <View style={styles.roomCardHeader}>
            <Text
              numberOfLines={1}
              style={[styles.roomCardTitle, { color: theme.colors.foreground }]}
            >
              {title}
            </Text>
            {subtitle ? (
              <Text
                numberOfLines={1}
                style={[styles.roomCardSubtitle, { color: theme.colors.foregroundMuted }]}
              >
                {subtitle}
              </Text>
            ) : null}
          </View>
          <View style={styles.fallbackSlotsWrap}>
            {(() => {
              const baseLabelCounts = new Map<string, number>();
              const baseLabels = room.desks.map((slot) => {
                const isOverflow =
                  slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
                if (isOverflow) {
                  if (slot.kind === "subagent_overflow") {
                    return t("botGraph.officeRoomOverflowDesk", { count: slot.overflowCount });
                  }
                  if (room.roomKind === "pantry") {
                    return t("botGraph.officeRoomPantryOverflow", { count: slot.overflowCount });
                  }
                  return t("botGraph.officeRoomDutyLoungeCount", { count: slot.overflowCount });
                }
                const fallbackName =
                  slot.kind === "subagent"
                    ? t("botGraph.liveFallbackWorkspace")
                    : t("botGraph.liveFallbackBot");
                const lbl = sanitizeOfficeLabel(slot.label, fallbackName);
                baseLabelCounts.set(lbl, (baseLabelCounts.get(lbl) ?? 0) + 1);
                return lbl;
              });

              const candidateLabels = room.desks.map((slot, idx) => {
                const base = baseLabels[idx]!;
                const isOverflow =
                  slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
                if (isOverflow || (baseLabelCounts.get(base) ?? 0) <= 1) {
                  return base;
                }
                const agent = slot.agentId ? agentById.get(slot.agentId) : undefined;
                const ws = agent?.workspaceId ? workspaceById.get(agent.workspaceId) : undefined;
                const branchSuffix = formatShortBranchSuffix(ws?.branch);
                if (branchSuffix) {
                  return `${base} · ${branchSuffix}`;
                }
                const wsShort = sanitizeLiveText(ws?.workspaceId ?? agent?.workspaceId);
                if (wsShort) {
                  return `${base} · ${wsShort.slice(-8)}`;
                }
                const idShort = sanitizeLiveText(slot.agentId ?? slot.botId);
                return idShort ? `${base} · ${idShort.slice(-6)}` : base;
              });

              const candidateCounts = new Map<string, number>();
              candidateLabels.forEach((lbl, idx) => {
                const slot = room.desks[idx]!;
                const isOverflow =
                  slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
                if (!isOverflow) {
                  candidateCounts.set(lbl, (candidateCounts.get(lbl) ?? 0) + 1);
                }
              });
              const seenDupIndex = new Map<string, number>();

              return room.desks.map((slot, idx) => {
                const bot = slot.botId ? botById.get(slot.botId) : undefined;
                const agent = slot.agentId ? agentById.get(slot.agentId) : undefined;
                const isSelected = Boolean(
                  selectedKey &&
                  ((slot.botId && selectedKey === `bot:${slot.botId}`) ||
                    (slot.agentId && selectedKey === `agent:${slot.agentId}`)),
                );
                const tone = resolveDeskStatusTone(slot.status);
                const slotAccent = resolveAccentHex(slot.avatarColor, isDark, accentHex);
                const isOverflow =
                  slot.kind === "subagent_overflow" || slot.kind === "duty_lounge_overflow";
                let slotLabel = candidateLabels[idx]!;
                if (!isOverflow && (candidateCounts.get(slotLabel) ?? 0) > 1) {
                  const nextNum = (seenDupIndex.get(slotLabel) ?? 0) + 1;
                  seenDupIndex.set(slotLabel, nextNum);
                  slotLabel = `${slotLabel} #${nextNum}`;
                }
                let dotColor = theme.colors.foregroundMuted;
                if (tone === "blocked") dotColor = theme.colors.statusDanger;
                else if (tone === "waiting_permission" || tone === "pending") {
                  dotColor = theme.colors.statusWarning;
                } else if (tone === "running") dotColor = theme.colors.statusSuccess;

                return (
                  <Pressable
                    key={slot.slotId}
                    testID={`office-fallback-slot-${slot.botId ?? slot.agentId ?? slot.slotId}`}
                    accessibilityRole="button"
                    onPress={() => {
                      if (slot.kind === "bot" && bot) {
                        onSelectBot(bot);
                      } else if (slot.kind === "subagent" && agent) {
                        onSelectAgent(agent);
                      } else if (slot.kind === "subagent" && bot) {
                        onSelectBot(bot);
                      } else {
                        onSelectOverflow(slot);
                      }
                    }}
                    style={[
                      styles.fallbackSlotRow,
                      compactPadding && styles.fallbackSlotRowCompact,
                      {
                        backgroundColor: isSelected ? theme.colors.surface2 : theme.colors.surface0,
                        borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <View style={styles.fallbackSlotLeft}>
                      {bot ? (
                        <BotAvatar
                          avatar={bot.avatar}
                          avatarDataUri={bot.avatarDataUri}
                          size={22}
                          status={bot.status}
                          showBadges={false}
                          theme={theme}
                        />
                      ) : (
                        <View style={[styles.avatarSwatch, { backgroundColor: slotAccent }]} />
                      )}
                      <View style={styles.fallbackSlotTextWrap}>
                        <Text
                          numberOfLines={1}
                          style={[styles.fallbackSlotLabel, { color: theme.colors.foreground }]}
                        >
                          {slotLabel}
                        </Text>
                        {slot.roleLabel ? (
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.fallbackSlotRole,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {slot.roleLabel}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    <View style={styles.fallbackSlotRight}>
                      {!isOverflow ? (
                        <>
                          <View style={[styles.legendDot, { backgroundColor: dotColor }]} />
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.fallbackMetaText,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {resolveStatusLabel(slot.status, t)}
                          </Text>
                        </>
                      ) : (
                        <Icon name="ChevronRight" size={13} color={theme.colors.foregroundMuted} />
                      )}
                    </View>
                  </Pressable>
                );
              });
            })()}
          </View>
        </View>
      );
    }),
  );
}

export function BotDigitalOfficeView({
  topology,
  selectedKey,
  containerWidth,
  theme,
  palette,
  motionEnabled: controlledMotionEnabled,
  embeddedInLiveView = false,
  initialGroupBy = "team",
  onSelect,
  onOpenBotSchedules,
  onOpenBotBlockedTasks,
  onGroupByChange,
}: BotDigitalOfficeViewProps): React.ReactElement {
  const { t } = useTeamCollabTranslation();
  const [groupBy, setGroupBy] = useState<OfficeGroupBy>(initialGroupBy);
  const [systemReducedMotion, setSystemReducedMotion] = useState<boolean>(() =>
    prefersReducedMotionWeb(),
  );

  useEffect(() => {
    setSystemReducedMotion(prefersReducedMotionWeb());
    return subscribePrefersReducedMotionWeb((reduced) => {
      setSystemReducedMotion(reduced);
    });
  }, []);

  const activePalette = useMemo(
    () => palette ?? buildCommandCenterPalette(isDarkTheme(theme)),
    [palette, theme],
  );
  const effectiveMotionEnabled =
    controlledMotionEnabled !== undefined ? controlledMotionEnabled : !systemReducedMotion;

  const botById = useMemo(() => {
    const map = new Map<string, BotGraphTopologyBotNode>();
    topology.bots.forEach((b) => {
      map.set(b.botId, b);
    });
    return map;
  }, [topology.bots]);

  const agentById = useMemo(() => {
    const map = new Map<string, BotGraphTopologyAgentSummary>();
    topology.workspaceGroups.forEach((wg) => {
      wg.activeAgents.forEach((ag) => {
        map.set(ag.agentId, ag);
      });
    });
    return map;
  }, [topology.workspaceGroups]);

  const workspaceById = useMemo(() => {
    const map = new Map<string, BotGraphTopologyWorkspaceGroup>();
    topology.workspaceGroups.forEach((wg) => {
      if (wg.workspaceId) {
        map.set(wg.workspaceId, wg);
      }
    });
    return map;
  }, [topology.workspaceGroups]);

  const memberLabels = useMemo(() => {
    const record: Record<string, string> = {};
    topology.members.forEach((m) => {
      const clean = sanitizeOfficeLabel(m.name, "");
      if (clean) record[m.memberId] = clean;
    });
    return record;
  }, [topology.members]);

  const historyCountsByBot = useMemo(() => computeHistoryCountsByBot(topology), [topology]);

  const officeLayout = useMemo(() => {
    const subagents = topology.workspaceGroups.flatMap((wg) =>
      wg.activeAgents
        .filter((ag) => !ag.isArchived)
        .map((ag) => ({
          agentId: ag.agentId,
          title: sanitizeOfficeLabel(ag.title, t("botGraph.liveFallbackWorkspace")),
          ownerBotId: ag.ownerBotId,
          workspaceId: ag.workspaceId,
          runtimeStatus: ag.runtimeStatus,
          isArchived: ag.isArchived,
          hasPendingPermission: ag.pendingPermissions.length > 0,
        })),
    );

    const botInputs = topology.bots.map((bot) => ({
      nodeKey: bot.nodeKey,
      botId: bot.botId,
      name: sanitizeOfficeLabel(bot.name, t("botGraph.liveFallbackBot")),
      shortName: bot.shortName,
      roleLabel: bot.roleLabel ?? null,
      officeRoom: bot.officeRoom ?? null,
      roomKey: bot.roomKey ?? null,
      hostName: bot.hostName ?? topology.hostName ?? null,
      scope: bot.scope,
      hidden: bot.hidden,
      ownerMemberId: bot.ownerMemberId ?? null,
      isPrimaryPersonalBot: bot.isPrimaryPersonalBot === true,
      teamSlug: bot.teamSlug ?? null,
      status: bot.status,
      avatar: { color: bot.avatar?.color ?? null },
      activeTaskCount: bot.activeTaskCount,
      waitingPermissionCount: bot.waitingPermissionCount,
      needsReplyThreadCount: bot.needsReplyThreadCount,
    }));

    const resolveNodeToBotKey = buildTopologyNodeToBotResolver(topology);
    return computeOfficeLayout({
      bots: botInputs,
      edges: topology.edges,
      threads: topology.threads,
      tasks: topology.tasks,
      resolveNodeToBotKey,
      subagents,
      roomPresence: topology.roomPresence,
      groupBy,
      hostName: topology.hostName ?? null,
      memberLabels,
    });
  }, [topology, groupBy, memberLabels, t]);

  // Align archetype with Flow/Eco Graph by filtering silent idle bots
  // and folding `thread:` / `task:` collaboration endpoints before `inferOrgArchetype`
  const resolvedArchetype = useMemo<BotGraphOrgArchetype>(() => {
    const liveWorkspaces = filterLiveWorkspaces(topology.workspaceGroups).visible;
    const activeVisibleBots = topology.bots.filter(
      (b) => b.hidden !== true && !isSilentIdleBot(b, liveWorkspaces),
    );
    if (activeVisibleBots.length === 0) {
      return officeLayout.archetype;
    }
    const resolveNodeToBotKey = buildTopologyNodeToBotResolver(topology);
    return inferOrgArchetype({
      bots: activeVisibleBots,
      edges: topology.edges,
      threads: topology.threads,
      tasks: topology.tasks,
      resolveNodeToBotKey,
    }).archetype;
  }, [topology, officeLayout.archetype]);

  useEffect(() => {
    if (officeLayout.groupBy.effective !== groupBy) {
      setGroupBy(officeLayout.groupBy.effective);
    }
  }, [officeLayout.groupBy.effective, groupBy]);

  const handleSelectOverflow = (slot: OfficeDeskSlot) => {
    if (slot.foldedIds.length === 0) return;
    const firstId = slot.foldedIds[0]!;
    const bot = botById.get(firstId);
    if (bot) {
      onSelect({ kind: "bot", bot });
      return;
    }
    const agent = agentById.get(firstId);
    if (agent) {
      onSelect({ kind: "agent", agent });
      return;
    }
    if (slot.botId) {
      const ownerBot = botById.get(slot.botId);
      if (ownerBot) onSelect({ kind: "bot", bot: ownerBot });
    }
  };

  const useFallbackList = Platform.OS !== "web" || containerWidth <= OFFICE_NARROW_BREAKPOINT;
  const isCompactPadding = containerWidth < 640;
  const availableDims = officeLayout.groupBy.available;
  const isEmpty = officeLayout.rooms.length === 0;

  return (
    <View testID="bot-digital-office-view" style={styles.root}>
      {!embeddedInLiveView ? (
        <View
          testID="office-toolbar"
          style={[
            styles.toolbar,
            {
              backgroundColor: activePalette.surface1,
              borderColor: activePalette.border,
            },
          ]}
        >
          <View style={styles.toolbarLeft}>
            {availableDims.length > 0 && useFallbackList ? (
              <View
                testID="office-groupby-toggle"
                style={[
                  styles.groupByWrap,
                  {
                    backgroundColor: activePalette.surface2,
                    borderColor: activePalette.border,
                  },
                ]}
              >
                {availableDims.map((dim) => {
                  const active = officeLayout.groupBy.effective === dim;
                  return (
                    <Pressable
                      key={dim}
                      testID={`office-groupby-${dim}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => {
                        setGroupBy(dim);
                        onGroupByChange?.(dim);
                      }}
                      style={[
                        styles.groupByBtn,
                        active && { backgroundColor: activePalette.surface1 },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.groupByText,
                          {
                            color: active ? activePalette.text : activePalette.textMuted,
                            fontWeight: active ? "600" : "400",
                          },
                        ]}
                      >
                        {getGroupByLabel(dim, t)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            <View
              testID="office-archetype-pill"
              style={[
                styles.metaPill,
                {
                  backgroundColor: activePalette.surface2,
                  borderColor: activePalette.border,
                },
              ]}
            >
              <Text style={[styles.metaPillText, { color: activePalette.text }]}>
                {getArchetypeLabel(resolvedArchetype, t)}
              </Text>
            </View>
          </View>

          <View style={styles.toolbarRight}>
            <Text style={[styles.summaryStat, { color: activePalette.textMuted }]}>
              {translateCount(
                t,
                officeLayout.totals.rooms,
                "botGraph.officeSummaryRoomsOne",
                "botGraph.officeSummaryRooms",
              )}
            </Text>
            <Text style={[styles.summaryStat, { color: activePalette.textMuted }]}>
              {t("botGraph.officeSummaryActive", { count: officeLayout.totals.activeBots })}
            </Text>
            {officeLayout.totals.subagents > 0 ? (
              <Text style={[styles.summaryStat, { color: activePalette.textMuted }]}>
                {translateCount(
                  t,
                  officeLayout.totals.subagents,
                  "botGraph.officeSummarySubagentsCountOne",
                  "botGraph.officeSummarySubagents",
                )}
              </Text>
            ) : null}
            {officeLayout.totals.privateRooms > 0 ? (
              <Text style={[styles.summaryStat, { color: activePalette.textMuted }]}>
                {t("botGraph.officeSummaryPrivate", { count: officeLayout.totals.privateRooms })}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {isEmpty ? (
        <View
          testID="office-empty-state"
          style={[
            styles.emptyCard,
            {
              backgroundColor: activePalette.surface1,
              borderColor: activePalette.border,
            },
          ]}
        >
          <Icon name="Layers" size={20} color={activePalette.textMuted} />
          <Text style={[styles.emptyTitle, { color: activePalette.text }]}>
            {t("botGraph.officeEmptyTitle")}
          </Text>
          <Text style={[styles.emptyBody, { color: activePalette.textMuted }]}>
            {t("botGraph.officeEmptyBody")}
          </Text>
        </View>
      ) : null}
      {!isEmpty && useFallbackList && embeddedInLiveView ? (
        <View
          testID="office-fallback-inline"
          style={[
            styles.fallbackScrollContent,
            isCompactPadding && styles.fallbackScrollContentCompact,
          ]}
        >
          <Text
            testID="office-fallback-hint"
            style={[styles.fallbackHintBar, { color: activePalette.textMuted }]}
          >
            {t("botGraph.officeFallbackHint")}
          </Text>
          <OfficeFallbackList
            layout={officeLayout}
            resolvedArchetype={resolvedArchetype}
            botById={botById}
            agentById={agentById}
            workspaceById={workspaceById}
            selectedKey={selectedKey}
            compactPadding={isCompactPadding}
            theme={theme}
            t={t}
            onSelectBot={(bot) => onSelect({ kind: "bot", bot })}
            onSelectAgent={(agent) => onSelect({ kind: "agent", agent })}
            onSelectOverflow={handleSelectOverflow}
          />
        </View>
      ) : null}
      {!isEmpty && useFallbackList && !embeddedInLiveView ? (
        <ScrollView
          style={styles.fallbackScroll}
          contentContainerStyle={[
            styles.fallbackScrollContent,
            isCompactPadding && styles.fallbackScrollContentCompact,
          ]}
        >
          <Text
            testID="office-fallback-hint"
            style={[styles.fallbackHintBar, { color: activePalette.textMuted }]}
          >
            {t("botGraph.officeFallbackHint")}
          </Text>
          <OfficeFallbackList
            layout={officeLayout}
            resolvedArchetype={resolvedArchetype}
            botById={botById}
            agentById={agentById}
            workspaceById={workspaceById}
            selectedKey={selectedKey}
            compactPadding={isCompactPadding}
            theme={theme}
            t={t}
            onSelectBot={(bot) => onSelect({ kind: "bot", bot })}
            onSelectAgent={(agent) => onSelect({ kind: "agent", agent })}
            onSelectOverflow={handleSelectOverflow}
          />
        </ScrollView>
      ) : null}
      {!isEmpty && !useFallbackList ? (
        <View
          testID="office-iso-stage"
          style={[
            styles.isoStage,
            {
              backgroundColor: activePalette.bg,
              borderColor: activePalette.border,
            },
          ]}
        >
          <View style={styles.legendRow}>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: activePalette.ok }]} />
              <Text style={[styles.legendText, { color: activePalette.textSecondary }]}>
                {t("botGraph.officeDioramaLegendSettled")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: activePalette.run }]} />
              <Text style={[styles.legendText, { color: activePalette.textSecondary }]}>
                {t("botGraph.officeDioramaLegendRunning")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: activePalette.warn }]} />
              <Text style={[styles.legendText, { color: activePalette.textSecondary }]}>
                {t("botGraph.officeDioramaLegendReview")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View
                style={[
                  styles.legendDot,
                  {
                    backgroundColor: activePalette.surface1,
                    borderWidth: 1.5,
                    borderColor: activePalette.warn,
                  },
                ]}
              />
              <Text style={[styles.legendText, { color: activePalette.textSecondary }]}>
                {t("botGraph.officeDioramaLegendReply")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: activePalette.bad }]} />
              <Text style={[styles.legendText, { color: activePalette.textSecondary }]}>
                {t("botGraph.officeDioramaLegendBlocked")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <View style={[styles.legendDot, { backgroundColor: activePalette.textMuted }]} />
              <Text style={[styles.legendText, { color: activePalette.textSecondary }]}>
                {t("botGraph.officeDioramaLegendIdle")}
              </Text>
            </View>
            <View style={styles.legendItem}>
              <Icon name="Lock" size={11} color={activePalette.textMuted} />
              <Text style={[styles.legendText, { color: activePalette.textSecondary }]}>
                {t("botGraph.officeDioramaLegendPrivate")}
              </Text>
            </View>
          </View>

          <ScrollView style={styles.fallbackScroll} contentContainerStyle={{ paddingBottom: 8 }}>
            <CartoonDigitalOfficeSvg
              layout={officeLayout}
              resolvedArchetype={resolvedArchetype}
              topology={topology}
              botById={botById}
              historyCountsByBot={historyCountsByBot}
              selectedKey={selectedKey}
              palette={activePalette}
              theme={theme}
              motionEnabled={effectiveMotionEnabled}
              t={t}
              onSelectBot={(bot) => onSelect({ kind: "bot", bot })}
              onSelectAgent={(agent) => onSelect({ kind: "agent", agent })}
              onSelectWorkspace={(workspace) => onSelect({ kind: "workspace", workspace })}
              onSelectOverflow={handleSelectOverflow}
              onOpenBotSchedules={onOpenBotSchedules}
              onOpenBotBlockedTasks={onOpenBotBlockedTasks}
            />
          </ScrollView>

          <Text
            testID="office-canvas-hint"
            style={[styles.hintText, { color: activePalette.textMuted }]}
          >
            {t("botGraph.officeCanvasHint")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    gap: 10,
    minWidth: 0,
    minHeight: 0,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  toolbarLeft: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  toolbarRight: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 10,
  },
  groupByWrap: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 8,
    padding: 2,
    gap: 2,
  },
  groupByBtn: {
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  groupByText: {
    fontSize: 11,
  },
  metaPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  metaPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  summaryStat: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  isoStage: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 8,
    minHeight: 320,
    overflow: "hidden",
  },
  legendRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 12,
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  legendDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  legendText: {
    fontSize: 11,
  },
  hintText: {
    fontSize: 11,
    paddingTop: 2,
  },
  fallbackHintBar: {
    fontSize: 11,
    paddingHorizontal: 2,
  },
  emptyCard: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 24,
    paddingVertical: 40,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    minHeight: 240,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  emptyBody: {
    fontSize: 12,
    textAlign: "center",
    maxWidth: 320,
  },
  fallbackScroll: {
    flex: 1,
  },
  fallbackScrollContent: {
    gap: 8,
    paddingBottom: 12,
  },
  fallbackScrollContentCompact: {
    paddingBottom: 24,
  },
  fallbackList: {
    gap: 10,
  },
  roomCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  roomCardCompact: {
    paddingHorizontal: 6,
    paddingVertical: 8,
  },
  roomCardFrosted: {
    borderStyle: "dashed",
  },
  roomCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  roomCardTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  roomCardTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
  },
  roomCardSubtitle: {
    fontSize: 11,
  },
  fallbackPillRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  fallbackMetaPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  fallbackMetaText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  fallbackSlotsWrap: {
    gap: 6,
  },
  fallbackSlotRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  fallbackSlotRowCompact: {
    paddingHorizontal: 6,
    minHeight: 40,
  },
  fallbackSlotLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  avatarSwatch: {
    width: 10,
    height: 10,
    borderRadius: 5,
    flexShrink: 0,
  },
  fallbackSlotTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  fallbackSlotLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  fallbackSlotRole: {
    fontSize: 11,
  },
  fallbackSlotRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
  },
});
