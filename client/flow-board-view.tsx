import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginHostNavigationActions, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatTeamWorkspaceLabel,
  normalizeTeamSlug,
  type HandoffTargetKind,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  buildFlowBoardColumns,
  buildWorkspaceAgentRoleTrack,
  deriveWorkspaceFlowStage,
  type FlowBoardAgentInput,
  type FlowBoardCard,
  type FlowBoardColumn,
  type FlowBoardColumnMode,
  type FlowBoardStageId,
  type WorkspaceAgentRoleTrack,
} from "../shared/flow-board-model.js";
import {
  hashIdentityColor,
  isDarkSurface,
  resolveHostIdentityColor,
  resolveIdentityForeground,
  resolveMergedStatusColor,
} from "../shared/identity-palette.js";
import {
  isWorkspaceRunning,
  makeWorkspaceKey,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import type { FederatedTriageItem } from "./federated-observability.js";
import {
  callHostHandoffClaim,
  callHostHandoffCreate,
  openAgentWithHistory,
  openHostHandoffPanel,
  openWorkspaceWithHistory,
  refreshHostSnapshot,
} from "./host-registry.js";
import { formatHandoffConflictMessage, useTeamCollabTranslation } from "./messages.js";
import {
  assignCrossHostWorkspace,
  setOptimisticCrossHostOwner,
  useAggregatedSidebarWorkspaces,
} from "./remote-workspaces.js";
import {
  ActionButton,
  monoFontFamily,
  SegmentedTabs,
  StatusTag,
  type SegmentedOption,
  type StatusTone,
} from "./ui-primitives.js";

export interface FlowBoardCardViewItem extends FlowBoardCard {
  readonly primaryAgentId?: string | null;
  readonly previousOwnerId?: string | null;
  readonly previousOwnerName?: string | null;
}

export interface FlowBoardReturnTarget {
  readonly targetKind: HandoffTargetKind;
  readonly targetMemberId: string | null;
  readonly targetTeamId: string | null;
  readonly displayLabel: string;
}

export function resolveCardReturnTarget(card: FlowBoardCardViewItem): FlowBoardReturnTarget | null {
  const fromOwnerId = card.pendingTeam?.fromOwnerId ?? card.previousOwnerId ?? null;
  const fromOwnerName = card.pendingTeam?.fromOwnerName ?? card.previousOwnerName ?? null;
  if (fromOwnerId && fromOwnerId !== card.owner?.id) {
    return {
      targetKind: "member",
      targetMemberId: fromOwnerId,
      targetTeamId: null,
      displayLabel: fromOwnerName ? `${fromOwnerName} (@${fromOwnerId})` : `@${fromOwnerId}`,
    };
  }
  const fromTeamSlug = normalizeTeamSlug(card.pendingTeam?.fromTeamId ?? card.fromTeamId);
  if (fromTeamSlug && fromTeamSlug !== normalizeTeamSlug(card.pendingTeam?.teamId)) {
    return {
      targetKind: "team",
      targetMemberId: null,
      targetTeamId: fromTeamSlug,
      displayLabel: formatTeamWorkspaceLabel(fromTeamSlug),
    };
  }
  return null;
}

export function canFlowBoardCardQuickReturn(
  card: FlowBoardCardViewItem,
  returnTarget: FlowBoardReturnTarget | null,
): boolean {
  if (card.migratedTo || !returnTarget) {
    return false;
  }
  const stage: FlowBoardStageId = card.stage ?? "active";
  if (card.prState === "merged" || stage === "pool" || stage === "pr_ready") {
    return false;
  }
  return (
    stage === "in_review" ||
    stage === "changes_requested" ||
    (card.openActionRequiredCount ?? 0) > 0
  );
}

export function buildFlowBoardCardsFromSidebarData(params: {
  items: readonly SidebarWorkspaceItem[];
  rawAgentsByWorkspaceKey: ReadonlyMap<string, readonly FlowBoardAgentInput[]>;
  triageItems?: readonly FederatedTriageItem[] | null;
  selectedHostId?: string | null;
}): FlowBoardCardViewItem[] {
  const { items, rawAgentsByWorkspaceKey, triageItems, selectedHostId } = params;
  const normalizedHostFilter =
    selectedHostId && selectedHostId !== "__all__" ? selectedHostId.trim() : null;

  const triageAgentsByWsKey = new Map<string, FederatedTriageItem[]>();
  for (const ti of triageItems ?? []) {
    if (!ti.workspaceId || ti.agentId.startsWith("handoff:")) continue;
    const key = makeWorkspaceKey(ti.hostId, ti.workspaceId);
    const list = triageAgentsByWsKey.get(key) ?? [];
    list.push(ti);
    triageAgentsByWsKey.set(key, list);
  }

  const cards: FlowBoardCardViewItem[] = [];

  for (const item of items) {
    if (normalizedHostFilter && item.hostId !== normalizedHostFilter) {
      continue;
    }

    const rawAgents = rawAgentsByWorkspaceKey.get(item.key) ?? [];
    const triageAgents = triageAgentsByWsKey.get(item.key) ?? [];

    // Merge raw workspace agent snapshots with triage snapshot enrichments (activeChildCount, harness metadata)
    const mergedAgentMap = new Map<string, FlowBoardAgentInput>();
    for (const ag of rawAgents) {
      mergedAgentMap.set(ag.agentId, { ...ag });
    }
    for (const ti of triageAgents) {
      const existing = mergedAgentMap.get(ti.agentId);
      if (existing) {
        mergedAgentMap.set(ti.agentId, {
          ...existing,
          status: ti.status ?? existing.status,
          parentAgentId: ti.parentAgentId ?? existing.parentAgentId,
          activeChildCount: Math.max(existing.activeChildCount ?? 0, ti.activeChildCount ?? 0),
          lastActivityAt: ti.lastActivityAt ?? existing.lastActivityAt,
          agentHarnessRole: ti.agentHarnessRole ?? existing.agentHarnessRole,
          agentHarnessPhase: ti.agentHarnessPhase ?? existing.agentHarnessPhase,
          agentHarnessTier: ti.agentHarnessTier ?? existing.agentHarnessTier,
        });
      } else {
        mergedAgentMap.set(ti.agentId, {
          agentId: ti.agentId,
          status: ti.status,
          parentAgentId: ti.parentAgentId,
          activeChildCount: ti.activeChildCount,
          lastActivityAt: ti.lastActivityAt,
          agentHarnessRole: ti.agentHarnessRole ?? null,
          agentHarnessPhase: ti.agentHarnessPhase ?? null,
          agentHarnessTier: ti.agentHarnessTier ?? null,
        });
      }
    }

    const mergedAgents = Array.from(mergedAgentMap.values());
    const roleTrack = buildWorkspaceAgentRoleTrack(mergedAgents);

    // Pick best primary agent for "Jump to Agent" (prefer live/idle main sessions over closed historical ones)
    const mainCandidates = mergedAgents.filter((ag) => !ag.parentAgentId);
    const liveMainCandidates = mainCandidates.filter((ag) => ag.status !== "closed");
    const activeMain =
      liveMainCandidates.find((ag) => ag.status === "running" || ag.status === "initializing") ??
      liveMainCandidates[0] ??
      mainCandidates[0] ??
      mergedAgents[0] ??
      null;

    const brief = item.triage?.handoff ?? null;
    const isRunning = isWorkspaceRunning(item) || roleTrack.runningAgentCount > 0;
    const cr = item.changeRequest?.isAuthoritative ? item.changeRequest : null;
    const prState =
      cr &&
      (cr.state === "open" ||
        cr.state === "draft" ||
        cr.state === "merged" ||
        cr.state === "closed")
        ? cr.state
        : null;

    const cardBase: FlowBoardCardViewItem = {
      key: item.key,
      hostId: item.hostId,
      workspaceId: item.workspaceId,
      title: item.title,
      hostName: item.hostName ?? item.hostId,
      projectName: item.projectName ?? null,
      branch: item.branch ?? null,
      owner: item.owner,
      pendingTeam: item.pendingTeam ?? null,
      handoffId: item.pendingTeam?.handoffId ?? brief?.handoffId ?? null,
      handoffStatus: item.handoffStatus ?? brief?.status ?? item.pendingTeam?.status ?? null,
      handoffAssignedAt: item.pendingTeam?.assignedAt ?? brief?.assignedAt ?? null,
      handoffNote: brief?.note ?? null,
      fromTeamId: item.pendingTeam?.fromTeamId ?? brief?.fromTeamId ?? null,
      toTeamId: item.pendingTeam?.teamId ?? brief?.toTeamId ?? null,
      hopCount: brief?.hopCount ?? 0,
      lastTurnAt: brief?.lastTurnAt ?? item.usage?.lastTurnAt ?? null,
      openAnnotationCount: Math.max(0, item.openAnnotationCount ?? brief?.openAnnotationCount ?? 0),
      openActionRequiredCount: Math.max(
        0,
        item.openActionRequiredCount ?? brief?.openActionRequiredCount ?? 0,
      ),
      isRunning,
      prState,
      prCiFailing: cr?.checksStatus === "failure",
      prHasConflicts: Boolean(cr?.hasConflict),
      prUrl: cr?.url ?? brief?.prUrl ?? null,
      lastActivityAtMs: item.lastActivityAtMs,
      roleTrack,
      primaryAgentId: activeMain?.agentId ?? null,
      previousOwnerId: item.pendingTeam?.fromOwnerId ?? brief?.previousOwnerId ?? null,
      previousOwnerName: item.pendingTeam?.fromOwnerName ?? brief?.previousOwnerName ?? null,
      lineageId: item.lineageId ?? brief?.lineageId ?? null,
      migratedTo: item.migratedTo ?? brief?.migratedTo ?? null,
    };

    cards.push({
      ...cardBase,
      stage: deriveWorkspaceFlowStage(cardBase),
    });
  }

  return cards;
}

type BoardScopeId = "all" | "mine";

export interface FlowBoardViewProps {
  actingMemberId: string | null;
  actingMemberTeams?: readonly string[];
  selectedHostId?: string | null;
  showHostBadge: boolean;
  navigation?: PluginHostNavigationActions;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  onOpenHandoff?: (hostId: string, workspaceId: string) => void;
  onRefresh?: () => void;
  cardsOverride?: readonly FlowBoardCardViewItem[];
  rosterMembersOverride?: readonly TeamMemberProfile[];
  onClaimCard?: (card: FlowBoardCardViewItem) => Promise<void>;
  onReturnCard?: (card: FlowBoardCardViewItem, note: string | null) => Promise<void>;
}

export const FlowBoardView = memo(function FlowBoardView(props: FlowBoardViewProps) {
  if (props.cardsOverride !== undefined) {
    return (
      <FlowBoardContent
        {...props}
        cards={props.cardsOverride}
        rosterMembers={props.rosterMembersOverride ?? []}
      />
    );
  }
  return <LiveFlowBoardContainer {...props} />;
});

function LiveFlowBoardContainer(props: FlowBoardViewProps) {
  const aggregated = useAggregatedSidebarWorkspaces(30_000, props.actingMemberId);

  const cards = useMemo(
    () =>
      buildFlowBoardCardsFromSidebarData({
        items: aggregated.items,
        rawAgentsByWorkspaceKey: aggregated.rawAgentsByWorkspaceKey,
        triageItems: aggregated.federatedTriage?.items ?? null,
        selectedHostId: props.selectedHostId,
      }),
    [
      aggregated.federatedTriage?.items,
      aggregated.items,
      aggregated.rawAgentsByWorkspaceKey,
      props.selectedHostId,
    ],
  );

  const rosterMembers = useMemo(
    () => props.rosterMembersOverride ?? aggregated.allEnabledMembers,
    [aggregated.allEnabledMembers, props.rosterMembersOverride],
  );

  return <FlowBoardContent {...props} cards={cards} rosterMembers={rosterMembers} />;
}

interface FlowBoardContentProps extends FlowBoardViewProps {
  cards: readonly FlowBoardCardViewItem[];
  rosterMembers: readonly TeamMemberProfile[];
}

const FlowBoardContent = memo(function FlowBoardContent({
  cards,
  rosterMembers,
  actingMemberId,
  actingMemberTeams,
  showHostBadge,
  navigation,
  theme,
  layout,
  onOpenHandoff,
  onRefresh,
  onClaimCard,
  onReturnCard,
}: FlowBoardContentProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);
  const isDark = isDarkSurface(theme.colors.surface0);

  const [mode, setMode] = useState<FlowBoardColumnMode>("stage");
  const [scope, setScope] = useState<BoardScopeId>("all");
  const [compactColumnId, setCompactColumnId] = useState<string>("");
  const [busyCardKey, setBusyCardKey] = useState<string | null>(null);
  const [returnDraftCardKey, setReturnDraftCardKey] = useState<string | null>(null);
  const [returnNoteDraft, setReturnNoteDraft] = useState<string>("");
  const returnImeRef = useRef(false);

  useEffect(() => {
    if (!actingMemberId && scope === "mine") {
      setScope("all");
    }
  }, [actingMemberId, scope]);

  const actingTeamSet = useMemo(() => {
    const set = new Set<string>();
    for (const raw of actingMemberTeams ?? []) {
      const slug = normalizeTeamSlug(raw);
      if (slug) set.add(slug);
    }
    return set;
  }, [actingMemberTeams]);

  const filteredCards = useMemo(() => {
    if (scope !== "mine" || !actingMemberId) {
      return cards;
    }
    return cards.filter((card) => {
      if (card.owner?.id === actingMemberId) {
        return true;
      }
      const pendingSlug = normalizeTeamSlug(card.pendingTeam?.teamId);
      return Boolean(pendingSlug && actingTeamSet.has(pendingSlug));
    });
  }, [actingMemberId, actingTeamSet, cards, scope]);

  const columns: FlowBoardColumn[] = useMemo(
    () => buildFlowBoardColumns(filteredCards, mode, rosterMembers),
    [filteredCards, mode, rosterMembers],
  );

  useEffect(() => {
    if (columns.length === 0) {
      setCompactColumnId("");
      return;
    }
    if (!columns.some((col) => col.id === compactColumnId)) {
      const firstNonEmpty = columns.find((col) => col.count > 0) ?? columns[0];
      setCompactColumnId(firstNonEmpty.id);
    }
  }, [columns, compactColumnId]);

  const resolveColumnTitle = useCallback(
    (col: FlowBoardColumn): string => {
      if (col.mode === "stage") {
        switch (col.stageId) {
          case "pool":
            return t("flowBoard.stagePool");
          case "active":
            return t("flowBoard.stageActive");
          case "in_review":
            return t("flowBoard.stageInReview");
          case "changes_requested":
            return t("flowBoard.stageChangesRequested");
          case "pr_ready":
            return t("flowBoard.stagePrReady");
          default:
            return col.title;
        }
      }
      if (col.id === "team:unclaimed") {
        return t("flowBoard.teamUnclaimed");
      }
      if (col.id === "team:other") {
        return t("flowBoard.teamOther");
      }
      return col.teamId ? formatTeamWorkspaceLabel(col.teamId) : col.title;
    },
    [t],
  );

  const handleOpenHandoff = useCallback(
    (card: FlowBoardCardViewItem) => {
      if (onOpenHandoff) {
        onOpenHandoff(card.hostId, card.workspaceId);
        return;
      }
      if (navigation?.openWorkspace) {
        openWorkspaceWithHistory(navigation, {
          workspaceId: card.workspaceId,
          serverId: card.hostId,
          label: card.title,
        });
      }
      openHostHandoffPanel(card.hostId, card.workspaceId);
    },
    [navigation, onOpenHandoff],
  );

  const handleClaim = useCallback(
    async (card: FlowBoardCardViewItem) => {
      if (busyCardKey !== null) return;
      if (onClaimCard) {
        setBusyCardKey(card.key);
        try {
          await onClaimCard(card);
        } finally {
          setBusyCardKey(null);
        }
        return;
      }
      if (!actingMemberId) {
        toast.show(t("flowBoard.noIdentityHint"), { variant: "warning" });
        return;
      }
      setBusyCardKey(card.key);
      try {
        const res = await callHostHandoffClaim(card.hostId, {
          workspaceId: card.workspaceId,
          memberId: actingMemberId,
          expectedHandoffId: card.pendingTeam ? card.pendingTeam.handoffId : null,
        });
        if (!res.supported) {
          const fallback = await assignCrossHostWorkspace(
            card.hostId,
            card.workspaceId,
            actingMemberId,
          );
          toast.show(t("flowBoard.toastClaimed", { id: fallback.owner?.id ?? actingMemberId }), {
            variant: "success",
          });
          onRefresh?.();
          return;
        }
        if (res.data.conflict) {
          toast.show(formatHandoffConflictMessage(res.data.conflict, t), {
            variant: "warning",
          });
          onRefresh?.();
          return;
        }
        setOptimisticCrossHostOwner(
          card.hostId,
          card.workspaceId,
          res.data.owner,
          res.data.isWorktree,
          res.data.pendingTeam,
        );
        void refreshHostSnapshot(card.hostId, [card.workspaceId]).catch(() => {});
        toast.show(t("flowBoard.toastClaimed", { id: res.data.owner?.id ?? actingMemberId }), {
          variant: "success",
        });
        onRefresh?.();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("flowBoard.toastActionFailed", { error: msg }));
      } finally {
        setBusyCardKey(null);
      }
    },
    [actingMemberId, busyCardKey, onClaimCard, onRefresh, t, toast],
  );

  const handleConfirmQuickReturn = useCallback(
    async (card: FlowBoardCardViewItem, target: FlowBoardReturnTarget) => {
      if (busyCardKey !== null) return;
      const trimmedNote = returnNoteDraft.trim() || null;
      if (onReturnCard) {
        setBusyCardKey(card.key);
        try {
          await onReturnCard(card, trimmedNote);
          setReturnDraftCardKey(null);
          setReturnNoteDraft("");
        } finally {
          setBusyCardKey(null);
        }
        return;
      }

      setBusyCardKey(card.key);
      try {
        const res = await callHostHandoffCreate(card.hostId, {
          workspaceId: card.workspaceId,
          targetKind: target.targetKind,
          targetMemberId: target.targetMemberId,
          targetTeamId: target.targetTeamId,
          actionKind: "return_changes",
          note: trimmedNote,
          actorMemberId: actingMemberId,
          actorTeamId: actingMemberTeams?.[0] ?? null,
          expectedHandoffId: card.pendingTeam?.handoffId ?? card.handoffId ?? null,
          interruptRunning: false,
        });
        if (!res.supported) {
          toast.show(t("flowBoard.toastLegacyUnsupported"), { variant: "warning" });
          return;
        }
        if (!res.data.ok && res.data.blockedByRunningAgents.length > 0) {
          setReturnDraftCardKey(null);
          handleOpenHandoff(card);
          return;
        }
        if (res.data.conflict || !res.data.ok) {
          toast.show(formatHandoffConflictMessage(res.data.conflict, t), {
            variant: "warning",
          });
          onRefresh?.();
          return;
        }
        setOptimisticCrossHostOwner(
          card.hostId,
          card.workspaceId,
          res.data.owner,
          res.data.isWorktree,
          res.data.pendingTeam,
        );
        void refreshHostSnapshot(card.hostId, [card.workspaceId]).catch(() => {});
        setReturnDraftCardKey(null);
        setReturnNoteDraft("");
        toast.show(t("flowBoard.toastReturned", { target: target.displayLabel }), {
          variant: "success",
        });
        onRefresh?.();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("flowBoard.toastActionFailed", { error: msg }));
      } finally {
        setBusyCardKey(null);
      }
    },
    [
      actingMemberId,
      actingMemberTeams,
      busyCardKey,
      handleOpenHandoff,
      onRefresh,
      onReturnCard,
      returnNoteDraft,
      t,
      toast,
    ],
  );

  const modeOptions: readonly SegmentedOption<FlowBoardColumnMode>[] = useMemo(
    () => [
      { value: "stage", label: t("flowBoard.modeStage") },
      { value: "team", label: t("flowBoard.modeTeam") },
    ],
    [t],
  );

  const scopeOptions: readonly SegmentedOption<BoardScopeId>[] = useMemo(
    () => [
      { value: "all", label: t("flowBoard.scopeAll") },
      { value: "mine", label: t("flowBoard.scopeMine") },
    ],
    [t],
  );

  const activeCompactColumn = useMemo(
    () => columns.find((col) => col.id === compactColumnId) ?? columns[0] ?? null,
    [columns, compactColumnId],
  );

  const emptyColCount = useMemo(
    () => columns.filter((col) => col.cards.length === 0).length,
    [columns],
  );
  const shouldStretchColumns =
    columns.length <= 4 || (mode === "stage" && columns.length === 5 && emptyColCount >= 1);

  const renderCard = (rawCard: FlowBoardCard) => {
    const card = rawCard as FlowBoardCardViewItem;
    const isBusy = busyCardKey === card.key;
    const isReturnOpen = returnDraftCardKey === card.key;
    const isMigrated = Boolean(card.migratedTo);
    const returnTarget = resolveCardReturnTarget(card);
    const canClaim = !isMigrated && (card.owner === null || card.pendingTeam !== null);
    const canShowQuickReturn = canFlowBoardCardQuickReturn(card, returnTarget);
    const migratedTarget = card.migratedTo ?? null;

    return (
      <FlowBoardCardTile
        key={card.key}
        card={card}
        showHostBadge={showHostBadge}
        canClaim={canClaim}
        canReturn={canShowQuickReturn}
        returnTarget={returnTarget}
        isBusy={isBusy}
        isReturnOpen={isReturnOpen}
        returnNoteDraft={isReturnOpen ? returnNoteDraft : ""}
        onChangeReturnNote={setReturnNoteDraft}
        returnImeRef={returnImeRef}
        mono={mono}
        isDark={isDark}
        theme={theme}
        layout={layout}
        onClaim={() => void handleClaim(card)}
        onOpenHandoff={() => handleOpenHandoff(card)}
        onOpenMigratedTarget={
          migratedTarget && navigation?.openWorkspace
            ? () =>
                openWorkspaceWithHistory(navigation, {
                  workspaceId: migratedTarget.targetWorkspaceId,
                  serverId: migratedTarget.targetHostId,
                  focusHost: true,
                })
            : undefined
        }
        onToggleQuickReturn={() => {
          if (isReturnOpen) {
            setReturnDraftCardKey(null);
            setReturnNoteDraft("");
          } else {
            setReturnDraftCardKey(card.key);
            setReturnNoteDraft("");
          }
        }}
        onConfirmQuickReturn={() => {
          if (returnTarget) {
            void handleConfirmQuickReturn(card, returnTarget);
          }
        }}
        onOpenAgent={
          card.primaryAgentId && navigation?.openAgent
            ? () =>
                openAgentWithHistory(navigation, {
                  agentId: card.primaryAgentId!,
                  serverId: card.hostId,
                  label: card.title,
                })
            : undefined
        }
        onOpenWorkspace={
          navigation?.openWorkspace
            ? () =>
                openWorkspaceWithHistory(navigation, {
                  workspaceId: card.workspaceId,
                  serverId: card.hostId,
                  label: card.title,
                })
            : undefined
        }
      />
    );
  };

  return (
    <View style={styles.root}>
      {/* Board Controls Row */}
      <View style={styles.toolbarRow}>
        <SegmentedTabs<FlowBoardColumnMode>
          options={modeOptions}
          value={mode}
          onChange={setMode}
          theme={theme}
          compactLayout={layout.compact}
        />

        {actingMemberId ? (
          <SegmentedTabs<BoardScopeId>
            options={scopeOptions}
            value={scope}
            onChange={setScope}
            theme={theme}
            compactLayout={layout.compact}
          />
        ) : null}
      </View>

      {cards.length === 0 ? (
        <View
          style={[
            styles.emptyBoardCard,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
          ]}
        >
          <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("flowBoard.emptyBoard")}
          </Text>
        </View>
      ) : null}

      {cards.length > 0 && layout.compact ? (
        /* Compact Mobile Layout: Horizontal Column Segment Pills with Counts + Single-Column Card Stream */
        <View style={styles.compactContainer}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.compactPillsRow}
          >
            {columns.map((col) => {
              const selected = activeCompactColumn?.id === col.id;
              const colTitle = resolveColumnTitle(col);
              const teamAccentColor =
                col.mode === "team" && col.teamId
                  ? resolveIdentityForeground(hashIdentityColor(`team:${col.teamId}`), isDark)
                  : null;
              return (
                <Pressable
                  key={col.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${colTitle} ${col.count}`}
                  accessibilityState={{ selected }}
                  onPress={() => setCompactColumnId(col.id)}
                  style={({ pressed }) => [
                    styles.compactColPill,
                    {
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                    pressed && styles.pressedDim,
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.compactColPillLabel,
                      {
                        color: selected
                          ? (teamAccentColor ?? theme.colors.foreground)
                          : theme.colors.foregroundMuted,
                        fontWeight: selected ? "500" : "400",
                        fontFamily: col.mode === "team" && col.teamId ? mono : undefined,
                      },
                    ]}
                  >
                    {colTitle}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.compactColPillCount,
                      {
                        color: selected ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontFamily: mono,
                      },
                    ]}
                  >
                    {col.count}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {activeCompactColumn && activeCompactColumn.cards.length === 0 ? (
            <View
              style={[
                styles.emptyColBox,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.emptyText, { color: theme.colors.foregroundMuted }]}>
                {t("flowBoard.emptyColumn")}
              </Text>
            </View>
          ) : null}

          {activeCompactColumn && activeCompactColumn.cards.length > 0 ? (
            <View style={styles.cardsStack}>{activeCompactColumn.cards.map(renderCard)}</View>
          ) : null}
        </View>
      ) : null}

      {cards.length > 0 && !layout.compact ? (
        /* Desktop Wide Layout: Responsive Multi-Column Board with Independent Vertical Scroll */
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          style={styles.desktopBoardScroll}
          contentContainerStyle={[
            styles.desktopBoardTrack,
            shouldStretchColumns && styles.desktopBoardTrackFit,
          ]}
        >
          {columns.map((col) => {
            const colTitle = resolveColumnTitle(col);
            const teamAccentColor =
              col.mode === "team" && col.teamId
                ? resolveIdentityForeground(hashIdentityColor(`team:${col.teamId}`), isDark)
                : null;
            const isEmptyColumn = col.cards.length === 0;
            return (
              <View
                key={col.id}
                testID={`flow-board-col-${col.id}`}
                style={[
                  styles.desktopColumnBase,
                  isEmptyColumn ? styles.desktopColumnEmpty : styles.desktopColumnNonEmpty,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={[styles.columnHeader, { borderBottomColor: theme.colors.border }]}>
                  <View style={styles.columnTitleGroup}>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.columnTitle,
                        {
                          color: teamAccentColor ?? theme.colors.foreground,
                          fontFamily: col.mode === "team" && col.teamId ? mono : undefined,
                        },
                      ]}
                    >
                      {colTitle}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.columnCount,
                        { color: theme.colors.foregroundMuted, fontFamily: mono },
                      ]}
                    >
                      {col.count}
                    </Text>
                  </View>

                  <View style={styles.columnMetaRight}>
                    {col.openActionRequiredCount > 0 ? (
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.columnMetaStat,
                          { color: theme.colors.statusDanger, fontFamily: mono },
                        ]}
                      >
                        {t("sidebarRow.handoffActionRequiredBadge", {
                          count: col.openActionRequiredCount,
                        })}
                      </Text>
                    ) : null}
                    {col.runningCount > 0 ? (
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.columnMetaStat,
                          { color: theme.colors.accent, fontFamily: mono },
                        ]}
                      >
                        {t("sidebarView.headerRunningCount", { count: col.runningCount })}
                      </Text>
                    ) : null}
                  </View>
                </View>

                <ScrollView
                  style={styles.columnScroll}
                  contentContainerStyle={styles.columnScrollContent}
                >
                  {col.cards.length === 0 ? (
                    <Text
                      style={[styles.emptyColInlineText, { color: theme.colors.foregroundMuted }]}
                    >
                      {t("flowBoard.emptyColumn")}
                    </Text>
                  ) : (
                    col.cards.map(renderCard)
                  )}
                </ScrollView>
              </View>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
});

const AgentRoleTrackStrip = memo(function AgentRoleTrackStrip({
  track,
  mono,
  theme,
}: {
  track: WorkspaceAgentRoleTrack;
  mono: string;
  theme: PluginTheme;
}) {
  const { t } = useTeamCollabTranslation();

  if (!track.hasHarnessMetadata) {
    let fallbackColor = theme.colors.foregroundMuted;
    let fallbackLabel = t("flowBoard.agentFallbackIdle", { count: track.totalAgentCount });
    if (track.fallbackStatus === "running") {
      fallbackColor = theme.colors.accent;
      fallbackLabel = t("flowBoard.agentFallbackRunning", { count: track.runningAgentCount });
    } else if (track.fallbackStatus === "error") {
      fallbackColor = theme.colors.statusDanger;
      fallbackLabel = t("flowBoard.agentFallbackError", { count: track.errorAgentCount });
    }

    return (
      <View
        style={[
          styles.trackBox,
          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
        ]}
      >
        <View style={styles.trackFallbackRow}>
          <View style={[styles.trackDot, { backgroundColor: fallbackColor }]} />
          <Text
            numberOfLines={1}
            style={[styles.trackFallbackText, { color: fallbackColor, fontFamily: mono }]}
          >
            {fallbackLabel}
          </Text>
          {track.activeSubagentCount > 0 ? (
            <Text
              numberOfLines={1}
              style={[styles.trackSubBadge, { color: theme.colors.accent, fontFamily: mono }]}
            >
              {t("flowBoard.agentTrackSubagents", { count: track.activeSubagentCount })}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View
      style={[
        styles.trackBox,
        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
      ]}
    >
      <Text style={[styles.trackHeaderLabel, { color: theme.colors.foregroundMuted }]}>
        {t("flowBoard.agentTrackLabel")}
      </Text>
      <View style={styles.trackNodesRow}>
        {track.overflowCount > 0 ? (
          <View style={styles.trackNodeGroup}>
            <Text
              style={[
                styles.trackOverflowText,
                { color: theme.colors.foregroundMuted, fontFamily: mono },
              ]}
            >
              {t("flowBoard.agentTrackOverflow", { count: track.overflowCount })}
            </Text>
            <Text style={[styles.trackArrow, { color: theme.colors.foregroundMuted }]}>→</Text>
          </View>
        ) : null}

        {track.nodes.map((node, idx) => {
          let dotColor = theme.colors.foregroundMuted;
          if (node.status === "running") {
            dotColor = theme.colors.accent;
          } else if (node.status === "error") {
            dotColor = theme.colors.statusDanger;
          } else if (node.status === "done") {
            dotColor = theme.colors.statusSuccess;
          }
          let pillBorderColor = theme.colors.border;
          if (node.status === "running") {
            pillBorderColor = theme.colors.accent;
          } else if (node.status === "error") {
            pillBorderColor = theme.colors.statusDanger;
          }
          return (
            <View key={`${node.role}:${idx}`} style={styles.trackNodeGroup}>
              <View
                style={[
                  styles.trackNodePill,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: pillBorderColor,
                  },
                ]}
              >
                <View style={[styles.trackDot, { backgroundColor: dotColor }]} />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.trackNodeRole,
                    { color: theme.colors.foreground, fontFamily: mono },
                  ]}
                >
                  {node.role}
                </Text>
                {node.activeSubagentCount > 0 ? (
                  <Text
                    numberOfLines={1}
                    style={[styles.trackSubBadge, { color: theme.colors.accent, fontFamily: mono }]}
                  >
                    {t("flowBoard.agentTrackSubagents", { count: node.activeSubagentCount })}
                  </Text>
                ) : null}
              </View>
              {idx < track.nodes.length - 1 ? (
                <Text style={[styles.trackArrow, { color: theme.colors.foregroundMuted }]}>→</Text>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
});

const FlowBoardCardTile = memo(function FlowBoardCardTile({
  card,
  showHostBadge,
  canClaim,
  canReturn,
  returnTarget,
  isBusy,
  isReturnOpen,
  returnNoteDraft,
  onChangeReturnNote,
  returnImeRef,
  mono,
  isDark,
  theme,
  layout,
  onClaim,
  onOpenHandoff,
  onOpenMigratedTarget,
  onToggleQuickReturn,
  onConfirmQuickReturn,
  onOpenAgent,
  onOpenWorkspace,
}: {
  card: FlowBoardCardViewItem;
  showHostBadge: boolean;
  canClaim: boolean;
  canReturn: boolean;
  returnTarget: FlowBoardReturnTarget | null;
  isBusy: boolean;
  isReturnOpen: boolean;
  returnNoteDraft: string;
  onChangeReturnNote(next: string): void;
  returnImeRef: React.MutableRefObject<boolean>;
  mono: string;
  isDark: boolean;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  onClaim(): void;
  onOpenHandoff(): void;
  onOpenMigratedTarget?: () => void;
  onToggleQuickReturn(): void;
  onConfirmQuickReturn(): void;
  onOpenAgent?: () => void;
  onOpenWorkspace?: () => void;
}) {
  const { t } = useTeamCollabTranslation();
  const [overflowOpen, setOverflowOpen] = useState(false);

  const stage: FlowBoardStageId = card.stage ?? "active";
  let railColor = theme.colors.border;
  if (stage === "changes_requested") {
    railColor = theme.colors.statusDanger;
  } else if (stage === "pool" || stage === "in_review") {
    railColor = theme.colors.statusWarning;
  } else if (stage === "pr_ready") {
    railColor =
      card.prState === "merged" ? resolveMergedStatusColor(isDark) : theme.colors.statusSuccess;
  } else if (card.isRunning) {
    railColor = theme.colors.accent;
  }

  const hostColor = resolveHostIdentityColor(card.hostId, isDark);
  const pendingTeamColor = card.pendingTeam
    ? resolveIdentityForeground(hashIdentityColor(`team:${card.pendingTeam.teamId}`), isDark)
    : null;
  const openActionReq = Math.max(0, card.openActionRequiredCount ?? 0);
  const openAnn = Math.max(0, card.openAnnotationCount ?? 0);

  let prTone: StatusTone = "neutral";
  if (card.prState === "merged") {
    prTone = "merged";
  } else if (card.prState === "open") {
    prTone = card.prCiFailing || card.prHasConflicts ? "danger" : "success";
  }

  const showMigratedPrimary = Boolean(card.migratedTo && onOpenMigratedTarget);
  const hasDedicatedPrimary = showMigratedPrimary || canClaim;
  const showInlineReturn = canReturn && !hasDedicatedPrimary;

  interface OverflowActionItem {
    key: string;
    label: string;
    icon: string;
    disabled?: boolean;
    onPress(): void;
  }

  const overflowItems: OverflowActionItem[] = [];
  if (canReturn && hasDedicatedPrimary) {
    overflowItems.push({
      key: "return",
      label: t("flowBoard.actionReturn"),
      icon: "CornerUpLeft",
      disabled: isBusy,
      onPress: onToggleQuickReturn,
    });
  }
  if (onOpenAgent) {
    overflowItems.push({
      key: "open_agent",
      label: t("flowBoard.actionOpenAgent"),
      icon: "ExternalLink",
      onPress: onOpenAgent,
    });
  }
  if (onOpenWorkspace) {
    overflowItems.push({
      key: "open_workspace",
      label: t("flowBoard.actionOpenWorkspace"),
      icon: "GitBranch",
      onPress: onOpenWorkspace,
    });
  }

  return (
    <View
      testID={`flow-card-${card.workspaceId}`}
      style={[
        styles.cardShell,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.cardBody}>
        {/* Title & Branch */}
        <View style={styles.cardTitleBlock}>
          <View style={styles.cardTitleRow}>
            <View
              testID={`flow-card-status-dot-${card.workspaceId}`}
              style={[styles.cardStatusDot, { backgroundColor: railColor }]}
            />
            <Text numberOfLines={2} style={[styles.cardTitle, { color: theme.colors.foreground }]}>
              {card.title}
            </Text>
          </View>
          {showHostBadge || card.branch ? (
            <View style={styles.cardSubMetaRow}>
              {showHostBadge && card.hostName ? (
                <Text
                  numberOfLines={1}
                  style={[styles.cardHostLabel, { color: hostColor, fontFamily: mono }]}
                >
                  {card.hostName}
                </Text>
              ) : null}
              {card.branch ? (
                <Text
                  numberOfLines={1}
                  style={[
                    styles.cardBranchLabel,
                    { color: theme.colors.foregroundMuted, fontFamily: mono },
                  ]}
                >
                  {card.branch}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Owner / Pending Team & Annotation / PR Badges */}
        <View style={styles.cardTagsRow}>
          {card.migratedTo ? (
            <StatusTag
              icon="ArrowUpRight"
              label={t("flowBoard.migratedToBadge", { host: card.migratedTo.targetHostLabel })}
              tone="warning"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {card.pendingTeam && pendingTeamColor ? (
            <View
              style={[
                styles.teamPill,
                { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
              ]}
            >
              <Icon name="Users" size={11} color={pendingTeamColor} />
              <Text
                numberOfLines={1}
                style={[styles.teamPillText, { color: pendingTeamColor, fontFamily: mono }]}
              >
                {formatTeamWorkspaceLabel(card.pendingTeam.teamId)}
              </Text>
            </View>
          ) : null}
          {!(card.pendingTeam && pendingTeamColor) && card.owner ? (
            <StatusTag
              icon={card.owner.kind === "bot" ? "Bot" : "User"}
              label={`@${card.owner.id}`}
              mono
              tone="neutral"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {!(card.pendingTeam && pendingTeamColor) && !card.owner && !card.migratedTo ? (
            <StatusTag
              icon="AlertTriangle"
              label={t("sidebarRow.unclaimedBadge")}
              tone="warning"
              platform={layout.platform}
              theme={theme}
            />
          ) : null}

          {openActionReq > 0 ? (
            <StatusTag
              icon="CircleAlert"
              label={t("sidebarRow.handoffActionRequiredBadge", { count: openActionReq })}
              tone="danger"
              mono
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
          {openActionReq === 0 && openAnn > 0 ? (
            <StatusTag
              icon="MessageSquare"
              label={t("sidebarRow.handoffAnnotationsBadge", { count: openAnn })}
              tone="warning"
              mono
              platform={layout.platform}
              theme={theme}
            />
          ) : null}

          {card.prState ? (
            <StatusTag
              icon={card.prState === "merged" ? "GitMerge" : "GitPullRequest"}
              label={card.prState}
              tone={prTone}
              platform={layout.platform}
              theme={theme}
            />
          ) : null}
        </View>

        {/* Handoff Note Snippet */}
        {card.handoffNote ? (
          <Text
            numberOfLines={2}
            style={[styles.cardNoteSnippet, { color: theme.colors.foregroundMuted }]}
          >
            {card.handoffNote}
          </Text>
        ) : null}

        {/* Embedded Agent Role Track (or Basic Fallback) */}
        {card.roleTrack ? (
          <AgentRoleTrackStrip track={card.roleTrack} mono={mono} theme={theme} />
        ) : null}

        {/* Optional Inline Quick Return Confirmation */}
        {isReturnOpen && returnTarget ? (
          <View
            style={[
              styles.quickReturnBox,
              { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning },
            ]}
          >
            <Text style={[styles.quickReturnLabel, { color: theme.colors.foreground }]}>
              {t("flowBoard.quickReturnPrompt", { target: returnTarget.displayLabel })}
            </Text>
            <TextInput
              value={returnNoteDraft}
              onChangeText={onChangeReturnNote}
              placeholder={t("flowBoard.quickReturnPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              editable={!isBusy}
              onKeyPress={(e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
                const evt = e.nativeEvent as TextInputKeyPressEventData & {
                  isComposing?: boolean;
                };
                if (evt.isComposing || returnImeRef.current) return;
                if (evt.key === "Enter") {
                  onConfirmQuickReturn();
                } else if (evt.key === "Escape") {
                  onToggleQuickReturn();
                }
              }}
              {...(Platform.OS === "web"
                ? ({
                    onCompositionStart: () => {
                      returnImeRef.current = true;
                    },
                    onCompositionEnd: () => {
                      returnImeRef.current = false;
                    },
                  } as object)
                : {})}
              style={[
                styles.quickReturnInput,
                {
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <View style={styles.cardActionRow}>
              <ActionButton
                label={t("flowBoard.quickReturnCancel")}
                variant="ghost"
                compactSize
                disabled={isBusy}
                theme={theme}
                compactLayout={layout.compact}
                onPress={onToggleQuickReturn}
              />
              <ActionButton
                label={t("flowBoard.quickReturnConfirm")}
                icon="CornerUpLeft"
                variant="danger"
                compactSize
                disabled={isBusy}
                theme={theme}
                compactLayout={layout.compact}
                onPress={onConfirmQuickReturn}
              />
            </View>
          </View>
        ) : null}

        {/* In-Place Actions Row: 1 Primary + 1 Secondary + Overflow Menu */}
        <View style={[styles.cardActionRow, { borderTopColor: theme.colors.border }]}>
          <View style={styles.cardPrimaryActions}>
            {showMigratedPrimary && card.migratedTo && onOpenMigratedTarget ? (
              <ActionButton
                label={t("flowBoard.actionOpenTargetWorkspace", {
                  host: card.migratedTo.targetHostLabel,
                })}
                icon="ExternalLink"
                variant="primary"
                compactSize
                theme={theme}
                compactLayout={layout.compact}
                onPress={onOpenMigratedTarget}
              />
            ) : null}
            {!showMigratedPrimary && canClaim ? (
              <ActionButton
                label={isBusy ? t("flowBoard.actionClaiming") : t("flowBoard.actionClaim")}
                icon="UserCheck"
                variant="primary"
                compactSize
                disabled={isBusy}
                theme={theme}
                compactLayout={layout.compact}
                onPress={onClaim}
              />
            ) : null}
            <ActionButton
              label={t("flowBoard.actionHandoff")}
              icon="ArrowRightLeft"
              variant="outline"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={onOpenHandoff}
            />
            {showInlineReturn ? (
              <ActionButton
                label={t("flowBoard.actionReturn")}
                icon="CornerUpLeft"
                variant="ghost"
                compactSize
                disabled={isBusy}
                theme={theme}
                compactLayout={layout.compact}
                onPress={onToggleQuickReturn}
              />
            ) : null}
          </View>

          {overflowItems.length > 0 ? (
            <Pressable
              testID={`flow-card-overflow-${card.workspaceId}`}
              accessibilityRole="button"
              accessibilityLabel={t("flowBoard.moreActionsA11y")}
              onPress={() => setOverflowOpen(true)}
              style={({ pressed }) => [
                styles.overflowIconBtn,
                {
                  minWidth: layout.compact ? 34 : 28,
                  minHeight: layout.compact ? 34 : 28,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                },
                pressed && styles.pressedDim,
              ]}
            >
              <Icon name="MoreHorizontal" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <Modal
        open={overflowOpen}
        onOpenChange={setOverflowOpen}
        title={card.title || t("flowBoard.moreActionsTitle")}
      >
        <Modal.Content contentContainerStyle={styles.overflowModalList}>
          {overflowItems.map((item) => (
            <Pressable
              key={item.key}
              testID={`flow-card-overflow-item-${card.workspaceId}-${item.key}`}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              disabled={item.disabled}
              onPress={() => {
                setOverflowOpen(false);
                item.onPress();
              }}
              style={({ pressed }) => [
                styles.overflowMenuRow,
                {
                  borderColor: theme.colors.border,
                  opacity: item.disabled ? 0.5 : 1,
                },
                pressed && styles.pressedDim,
              ]}
            >
              <Icon name={item.icon} size={14} color={theme.colors.foregroundMuted} />
              <Text style={[styles.overflowMenuLabel, { color: theme.colors.foreground }]}>
                {item.label}
              </Text>
            </Pressable>
          ))}
        </Modal.Content>
      </Modal>
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    gap: 12,
  },
  toolbarRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  emptyBoardCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyColBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 20,
    alignItems: "center",
  },
  emptyText: {
    fontSize: 12,
    lineHeight: 18,
  },
  compactContainer: {
    gap: 12,
  },
  compactPillsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 2,
  },
  compactColPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
  },
  compactColPillLabel: {
    fontSize: 12,
  },
  compactColPillCount: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  cardsStack: {
    gap: 12,
  },
  desktopBoardScroll: {
    width: "100%",
  },
  desktopBoardTrack: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingBottom: 8,
    flexGrow: 1,
  },
  desktopBoardTrackFit: {
    width: "100%",
  },
  desktopColumnBase: {
    maxHeight: 680,
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
  },
  desktopColumnNonEmpty: {
    flex: 1,
    minWidth: 260,
    maxWidth: 340,
  },
  desktopColumnEmpty: {
    flex: 0.65,
    minWidth: 156,
    maxWidth: 220,
  },
  columnHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  columnTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
    minWidth: 0,
  },
  columnTitle: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  columnCount: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  columnMetaRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  columnMetaStat: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  columnScroll: {
    flexGrow: 0,
  },
  columnScrollContent: {
    padding: 12,
    gap: 12,
  },
  emptyColInlineText: {
    fontSize: 12,
    paddingVertical: 12,
    textAlign: "center",
  },
  cardShell: {
    borderRadius: 10,
    borderWidth: 1,
    overflow: "hidden",
  },
  cardBody: {
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 8,
    gap: 8,
  },
  cardTitleBlock: {
    gap: 4,
  },
  cardTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  cardStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  cardTitle: {
    fontSize: 13,
    fontWeight: "500",
    lineHeight: 18,
    flex: 1,
    minWidth: 0,
  },
  cardSubMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  cardHostLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  cardBranchLabel: {
    fontSize: 11,
    flexShrink: 1,
  },
  cardTagsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  teamPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  teamPillText: {
    fontSize: 11,
    fontWeight: "500",
  },
  cardNoteSnippet: {
    fontSize: 12,
    lineHeight: 18,
  },
  trackBox: {
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 8,
    gap: 6,
  },
  trackHeaderLabel: {
    fontSize: 10,
    fontWeight: "500",
  },
  trackNodesRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  trackNodeGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  trackNodePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  trackDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  trackNodeRole: {
    fontSize: 11,
  },
  trackSubBadge: {
    fontSize: 10,
    fontVariant: ["tabular-nums"],
  },
  trackOverflowText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  trackArrow: {
    fontSize: 11,
  },
  trackFallbackRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  trackFallbackText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  quickReturnBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 8,
    gap: 8,
  },
  quickReturnLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  quickReturnInput: {
    minHeight: 32,
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 12,
  },
  cardActionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  cardPrimaryActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  overflowIconBtn: {
    borderWidth: 1,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  overflowModalList: {
    gap: 6,
  },
  overflowMenuRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  overflowMenuLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  pressedDim: {
    opacity: 0.78,
  },
});
