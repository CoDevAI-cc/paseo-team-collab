import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  getPaseoClient,
  useTranslation,
  type PluginSidebarViewProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  computeQuickFilterCounts,
  groupSidebarItems,
  matchesQuickFilter,
  matchesSidebarSearch,
  requiresTeammateRunningConfirmation,
  type SidebarGroupBy,
  type SidebarGroupSection,
  type SidebarQuickFilter,
  type SidebarSortBy,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import { getTeamCollabHostEntry } from "./host-registry.js";
import { messages } from "./messages.js";
import { assignCrossHostWorkspace, useAggregatedSidebarWorkspaces } from "./remote-workspaces.js";
import { useWorkspaceHistory } from "./sidebar-history.js";
import { SidebarWorkspaceRow } from "./sidebar-row.js";
import { ActionButton, formatUsd, monoFontFamily } from "./ui-primitives.js";
import {
  dismissActiveFloatingDetailCard,
  getArchiveShortcutLabel,
  getHistoryShortcutLabels,
  prefersReducedMotionWeb,
  subscribeSidebarKeyboardShortcuts,
  subscribeWebOverlayDismiss,
  toggleCollapsedGroup,
  useActiveWorkspaceDrag,
  useDefaultMemberId,
  useSidebarPreferences,
  useWebOwnerDropTarget,
  type SidebarWorkspaceDragPayload,
} from "./web.js";

const ARCHIVE_SHORTCUT_WINDOW_MS = 5_000;
const RELATIVE_CLOCK_INTERVAL_MS = 60_000;
const EMPTY_HOST_MEMBERS: readonly TeamMemberProfile[] = [];

type ActiveToolbarDropdown = "perspective" | "groupBy" | "sortBy" | null;

interface PendingDropConfirmation {
  item: SidebarWorkspaceItem;
  targetMemberId: string | null;
  targetLabel: string;
}

interface MeasurableNode {
  measureInWindow?: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
}

interface ScrollableNode extends MeasurableNode {
  scrollTo?: (options: { y: number; animated?: boolean }) => void;
}

function measureVerticalSpan(node: unknown): Promise<{ y: number; height: number } | null> {
  const fn = (node as MeasurableNode | null)?.measureInWindow?.bind(node);
  if (!fn) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 300);
    try {
      fn((_x, y, _w, height) => {
        clearTimeout(timer);
        resolve({ y, height });
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

export const TeamCollabSidebar = memo(function TeamCollabSidebar({
  theme,
  layout,
  active,
  navigation,
  dismiss,
}: PluginSidebarViewProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);
  const isCompactOrTouch = layout.compact || layout.platform !== "web";

  const {
    items,
    workspaceRefsByKey,
    membersByHost,
    memberTodayByHost,
    allEnabledMembers,
    primaryHostEntry,
    connectedHostCount,
    localHostIds,
  } = useAggregatedSidebarWorkspaces(30_000);

  const [actingMemberId, setActingMemberId] = useDefaultMemberId();
  const [prefs, updatePrefs] = useSidebarPreferences();

  const [quickFilter, setQuickFilter] = useState<SidebarQuickFilter>("all");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [openDropdown, setOpenDropdown] = useState<ActiveToolbarDropdown>(null);
  const [activeRowMenuKey, setActiveRowMenuKey] = useState<string | null>(null);
  const [pendingDropConfirm, setPendingDropConfirm] = useState<PendingDropConfirmation | null>(
    null,
  );

  const pendingMineAfterPickRef = useRef(false);
  const searchComposingRef = useRef(false);

  const perspectiveTriggerNodeRef = useRef<unknown>(null);
  const groupByTriggerNodeRef = useRef<unknown>(null);
  const sortByTriggerNodeRef = useRef<unknown>(null);
  const toolbarDropdownNodeRef = useRef<unknown>(null);
  const openMenuRowNodeRef = useRef<unknown>(null);

  const closeAllMenus = useCallback(() => {
    setOpenDropdown(null);
    setActiveRowMenuKey(null);
  }, []);

  const toggleToolbarDropdown = useCallback((target: Exclude<ActiveToolbarDropdown, null>) => {
    setActiveRowMenuKey(null);
    setOpenDropdown((prev) => (prev === target ? null : target));
  }, []);

  const setOpenMenuRowNode = useCallback((node: unknown) => {
    openMenuRowNodeRef.current = node;
  }, []);

  const hasAnyMenuOpen = openDropdown !== null || activeRowMenuKey !== null;
  const latestMenuStateRef = useRef({ openDropdown, activeRowMenuKey });
  latestMenuStateRef.current = { openDropdown, activeRowMenuKey };

  useEffect(() => {
    if (!hasAnyMenuOpen) {
      return;
    }
    return subscribeWebOverlayDismiss({
      getInsideNodes: () => {
        if (latestMenuStateRef.current.openDropdown !== null) {
          return [
            toolbarDropdownNodeRef.current,
            perspectiveTriggerNodeRef.current,
            groupByTriggerNodeRef.current,
            sortByTriggerNodeRef.current,
          ];
        }
        if (latestMenuStateRef.current.activeRowMenuKey !== null) {
          return [openMenuRowNodeRef.current];
        }
        return [];
      },
      onDismiss: closeAllMenus,
    });
  }, [closeAllMenus, hasAnyMenuOpen]);

  // Relative clock tick so "2m", "3h" timestamps stay fresh
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, RELATIVE_CLOCK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!actingMemberId && quickFilter === "mine") {
      setQuickFilter("all");
    }
  }, [actingMemberId, quickFilter]);

  const activeWorkspaceKey = active.workspace?.key ?? null;

  const isWorkspaceAvailable = useCallback(
    (key: string) => workspaceRefsByKey.has(key),
    [workspaceRefsByKey],
  );

  const history = useWorkspaceHistory({
    activeWorkspaceKey,
    isAvailable: isWorkspaceAvailable,
    maxEntries: 50,
  });

  const navigateWorkspaceByKey = useCallback(
    (key: string | null) => {
      if (!key) return;
      const ref = workspaceRefsByKey.get(key);
      if (!ref) return;
      navigation.openWorkspace(ref);
      if (layout.compact) {
        dismiss();
      }
    },
    [dismiss, layout.compact, navigation, workspaceRefsByKey],
  );

  const handleHistoryBack = useCallback(() => {
    const targetKey = history.back();
    navigateWorkspaceByKey(targetKey);
  }, [history, navigateWorkspaceByKey]);

  const handleHistoryForward = useCallback(() => {
    const targetKey = history.forward();
    navigateWorkspaceByKey(targetKey);
  }, [history, navigateWorkspaceByKey]);

  const itemsByKey = useMemo(() => new Map(items.map((item) => [item.key, item])), [items]);

  // Double-press Cmd+Shift+Backspace / Ctrl+Shift+Backspace archive state
  const armedArchiveRef = useRef<{ key: string; at: number } | null>(null);

  const handleArchiveShortcutTrigger = useCallback(() => {
    const currentWs = active.workspace;
    if (!currentWs) {
      toast.show(t("sidebarView.archiveNoActiveToast"), { variant: "info" });
      return;
    }
    const now = Date.now();
    const armed = armedArchiveRef.current;
    const shortcutLabel = getArchiveShortcutLabel();

    if (!armed || armed.key !== currentWs.key || now - armed.at > ARCHIVE_SHORTCUT_WINDOW_MS) {
      armedArchiveRef.current = { key: currentWs.key, at: now };
      const activeItem = itemsByKey.get(currentWs.key);
      if (
        activeItem &&
        requiresTeammateRunningConfirmation({
          item: activeItem,
          actingMemberId,
          action: "archive",
        }) &&
        activeItem.owner
      ) {
        toast.show(
          t("sidebarView.archiveArmedTeammateToast", {
            owner: activeItem.owner.id,
            shortcut: shortcutLabel,
          }),
          { variant: "warning", durationMs: ARCHIVE_SHORTCUT_WINDOW_MS },
        );
      } else {
        toast.show(
          t("sidebarView.archiveArmedToast", {
            shortcut: shortcutLabel,
            title: activeItem?.title ?? currentWs.id,
          }),
          { durationMs: ARCHIVE_SHORTCUT_WINDOW_MS },
        );
      }
      return;
    }

    armedArchiveRef.current = null;
    try {
      const client = getPaseoClient(currentWs.hostId);
      void client.workspaces.archive(currentWs.id).then(
        () => toast.show(t("sidebarRow.toastArchived"), { variant: "success" }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          toast.error(t("sidebarRow.toastArchiveFailed", { error: msg }));
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(t("sidebarRow.toastArchiveFailed", { error: msg }));
    }
  }, [actingMemberId, active.workspace, itemsByKey, t, toast]);

  const latestKeyboardHandlersRef = useRef({
    back: handleHistoryBack,
    forward: handleHistoryForward,
    archive: handleArchiveShortcutTrigger,
  });
  latestKeyboardHandlersRef.current = {
    back: handleHistoryBack,
    forward: handleHistoryForward,
    archive: handleArchiveShortcutTrigger,
  };

  useEffect(() => {
    return subscribeSidebarKeyboardShortcuts({
      useBracketShortcuts: prefs.useBracketHistoryShortcuts,
      onNavigateHistory: (dir) => {
        if (dir < 0) {
          latestKeyboardHandlersRef.current.back();
        } else {
          latestKeyboardHandlersRef.current.forward();
        }
      },
      onTriggerArchive: () => {
        latestKeyboardHandlersRef.current.archive();
      },
    });
  }, [prefs.useBracketHistoryShortcuts]);

  const filterCounts = useMemo(
    () => computeQuickFilterCounts(items, searchQuery, actingMemberId),
    [actingMemberId, items, searchQuery],
  );

  const filteredItems = useMemo(
    () =>
      items.filter(
        (item) =>
          matchesSidebarSearch(item, searchQuery) &&
          matchesQuickFilter(item, quickFilter, actingMemberId),
      ),
    [actingMemberId, items, quickFilter, searchQuery],
  );

  const isSearchOrFilterActive = Boolean(searchQuery.trim()) || quickFilter !== "all";
  const activeDrag = useActiveWorkspaceDrag();
  const isOwnerDragMode = Platform.OS === "web" && prefs.groupBy === "owner";

  const baseSections = useMemo(
    () =>
      groupSidebarItems({
        items: filteredItems,
        groupBy: prefs.groupBy,
        sortBy: prefs.sortBy,
        actingMemberId,
        includeEmptyMineGroup: Boolean(actingMemberId) && isOwnerDragMode && activeDrag !== null,
        membersByHost,
        memberTodayByHost,
      }),
    [
      actingMemberId,
      activeDrag,
      filteredItems,
      isOwnerDragMode,
      memberTodayByHost,
      membersByHost,
      prefs.groupBy,
      prefs.sortBy,
    ],
  );

  // While dragging a workspace in owner mode, surface empty roster member / unclaimed / bot targets on that workspace's host
  const sections: readonly SidebarGroupSection[] = useMemo(() => {
    if (!isOwnerDragMode || !activeDrag) {
      return baseSections;
    }
    const draggedHostMembers = (membersByHost.get(activeDrag.hostId) ?? EMPTY_HOST_MEMBERS).filter(
      (m) => m.enabled !== false,
    );
    const representedOwnerIds = new Set<string>();
    let hasUnclaimedSection = false;
    let hasBotSection = false;
    for (const sec of baseSections) {
      if (sec.ownerId) {
        representedOwnerIds.add(sec.ownerId);
      }
      if (sec.kind === "unclaimed") {
        hasUnclaimedSection = true;
      }
      if (sec.kind === "bot") {
        hasBotSection = true;
      }
    }

    const extra: SidebarGroupSection[] = [];
    if (!hasUnclaimedSection && activeDrag.ownerId !== null) {
      extra.push({
        id: "owner:unclaimed",
        kind: "unclaimed",
        title: "Unclaimed",
        ownerId: null,
        memberProfile: null,
        runningCount: 0,
        items: [],
      });
    }
    for (const m of draggedHostMembers) {
      if (representedOwnerIds.has(m.id)) {
        continue;
      }
      extra.push({
        id: m.id === actingMemberId ? `owner:mine:${m.id}` : `owner:member:${m.id}`,
        kind: m.id === actingMemberId ? "mine" : "member",
        title: m.name,
        ownerId: m.id,
        memberProfile: m,
        runningCount: 0,
        items: [],
      });
    }
    if (!hasBotSection && activeDrag.ownerId !== SYSTEM_BOT_MEMBER_ID) {
      extra.push({
        id: "owner:bot",
        kind: "bot",
        title: SYSTEM_BOT_DEFAULT_NAME,
        ownerId: SYSTEM_BOT_MEMBER_ID,
        memberProfile: null,
        runningCount: 0,
        items: [],
      });
    }

    return extra.length > 0 ? [...baseSections, ...extra] : baseSections;
  }, [actingMemberId, activeDrag, baseSections, isOwnerDragMode, membersByHost]);

  const collapsedSet = useMemo(() => new Set(prefs.collapsedGroups), [prefs.collapsedGroups]);

  const collapsibleSectionIds = useMemo(
    () => (prefs.groupBy === "none" ? [] : sections.map((sec) => sec.id)),
    [prefs.groupBy, sections],
  );

  const anySectionExpanded = useMemo(
    () => collapsibleSectionIds.some((id) => !collapsedSet.has(id)),
    [collapsedSet, collapsibleSectionIds],
  );

  const handleToggleAllSections = useCallback(() => {
    if (collapsibleSectionIds.length === 0) {
      return;
    }
    if (anySectionExpanded) {
      updatePrefs((prev) => ({
        collapsedGroups: Array.from(new Set([...prev.collapsedGroups, ...collapsibleSectionIds])),
      }));
    } else {
      const targetSet = new Set(collapsibleSectionIds);
      updatePrefs((prev) => ({
        collapsedGroups: prev.collapsedGroups.filter((id) => !targetSet.has(id)),
      }));
    }
  }, [anySectionExpanded, collapsibleSectionIds, updatePrefs]);

  const resolveSectionTitle = useCallback(
    (sec: SidebarGroupSection): string => {
      switch (sec.kind) {
        case "mine":
          return t("sidebarView.groupMineTitle", { name: sec.title });
        case "member":
          return t("sidebarView.groupMemberTitle", { name: sec.title });
        case "unclaimed":
          return t("sidebarView.groupUnclaimed");
        case "bot":
          return t("sidebarView.groupBot");
        case "external_host":
          return t("sidebarView.groupExternalHost");
        case "flat":
          return t("sidebarView.groupFlat");
        case "project":
          return sec.id === "project:Uncategorized"
            ? t("sidebarView.groupUncategorized")
            : sec.title;
        case "status":
          if (sec.id === "status:running") return t("sidebarView.statusRunning");
          if (sec.id === "status:needs_input") return t("sidebarView.statusNeedsInput");
          if (sec.id === "status:error") return t("sidebarView.statusError");
          return t("sidebarView.statusIdle");
      }
    },
    [t],
  );

  const handleOpenSettings = useCallback(() => {
    closeAllMenus();
    primaryHostEntry?.openSettingsScreen();
  }, [closeAllMenus, primaryHostEntry]);

  const handleOpenUsageForMember = useCallback(
    (sec: SidebarGroupSection) => {
      closeAllMenus();
      const params = sec.ownerId ? { memberId: sec.ownerId } : undefined;
      for (const item of sec.items) {
        const hostEntry = getTeamCollabHostEntry(item.hostId);
        if (hostEntry) {
          hostEntry.openUsageScreen(params);
          return;
        }
      }
      primaryHostEntry?.openUsageScreen(params);
    },
    [closeAllMenus, primaryHostEntry],
  );

  const handleDropWorkspaceOnSection = useCallback(
    (dragPayload: SidebarWorkspaceDragPayload, targetSection: SidebarGroupSection) => {
      const draggedItem = itemsByKey.get(dragPayload.key);
      if (!draggedItem) {
        return;
      }
      if (!draggedItem.teamCollabEnabledOnHost || !getTeamCollabHostEntry(draggedItem.hostId)) {
        toast.error(t("sidebarView.dropHostUnsupported"));
        return;
      }

      const targetMemberId =
        targetSection.kind === "unclaimed" ? null : (targetSection.ownerId ?? null);
      const currentOwnerId = draggedItem.owner?.id ?? null;
      if (currentOwnerId === targetMemberId) {
        return;
      }

      if (targetMemberId !== null && targetMemberId !== SYSTEM_BOT_MEMBER_ID) {
        const hostRoster = membersByHost.get(draggedItem.hostId) ?? EMPTY_HOST_MEMBERS;
        const validOnHost = hostRoster.some((m) => m.enabled !== false && m.id === targetMemberId);
        if (!validOnHost) {
          toast.error(
            t("sidebarView.dropMemberNotOnHost", {
              id: targetMemberId,
              host: draggedItem.hostName ?? draggedItem.hostId,
            }),
          );
          return;
        }
      }

      const action = targetMemberId === null ? "release" : "transfer";
      const targetLabel =
        targetMemberId === null ? t("sidebarView.groupUnclaimed") : `@${targetMemberId}`;

      if (
        requiresTeammateRunningConfirmation({
          item: draggedItem,
          actingMemberId,
          action,
        })
      ) {
        setPendingDropConfirm({
          item: draggedItem,
          targetMemberId,
          targetLabel,
        });
        return;
      }

      void assignCrossHostWorkspace(
        draggedItem.hostId,
        draggedItem.workspaceId,
        targetMemberId,
      ).then(
        (res) => {
          if (res.owner) {
            toast.show(t("sidebarRow.toastAssigned", { id: res.owner.id }), {
              variant: "success",
            });
          } else {
            toast.show(t("sidebarRow.toastReleased"), { variant: "info" });
          }
        },
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          toast.error(t("sidebarRow.toastAssignFailed", { error: msg }));
        },
      );
    },
    [actingMemberId, itemsByKey, membersByHost, t, toast],
  );

  const handleConfirmPendingDrop = useCallback(() => {
    if (!pendingDropConfirm) return;
    const { item, targetMemberId } = pendingDropConfirm;
    setPendingDropConfirm(null);
    void assignCrossHostWorkspace(item.hostId, item.workspaceId, targetMemberId).then(
      (res) => {
        if (res.owner) {
          toast.show(t("sidebarRow.toastAssigned", { id: res.owner.id }), {
            variant: "success",
          });
        } else {
          toast.show(t("sidebarRow.toastReleased"), { variant: "info" });
        }
      },
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(t("sidebarRow.toastAssignFailed", { error: msg }));
      },
    );
  }, [pendingDropConfirm, t, toast]);

  const handleToggleRowMenu = useCallback((key: string, isOpen: boolean) => {
    if (isOpen) {
      setOpenDropdown(null);
      setActiveRowMenuKey(key);
    } else {
      setActiveRowMenuKey((prev) => (prev === key ? null : prev));
    }
  }, []);

  const handleOpenWorkspaceItem = useCallback(
    (item: SidebarWorkspaceItem) => {
      closeAllMenus();
      const ref = workspaceRefsByKey.get(item.key) ?? {
        kind: "workspace" as const,
        key: item.key,
        hostId: item.hostId,
        id: item.workspaceId,
      };
      navigation.openWorkspace(ref);
      if (layout.compact) {
        dismiss();
      }
    },
    [closeAllMenus, dismiss, layout.compact, navigation, workspaceRefsByKey],
  );

  // Locate Active Workspace state & scroll measurement
  const scrollListRef = useRef<ScrollableNode | null>(null);
  const activeRowNodeRef = useRef<unknown>(null);
  const scrollOffsetYRef = useRef(0);
  const checkScheduledRef = useRef(false);
  const pendingScrollAfterExpandRef = useRef(false);
  const [isActiveOffscreen, setIsActiveOffscreen] = useState(false);

  const activeSection = useMemo(
    () =>
      activeWorkspaceKey
        ? (sections.find((sec) => sec.items.some((it) => it.key === activeWorkspaceKey)) ?? null)
        : null,
    [activeWorkspaceKey, sections],
  );

  const activeListed = activeSection !== null;
  const isActiveSectionCollapsed = Boolean(
    activeSection &&
    prefs.groupBy !== "none" &&
    !isSearchOrFilterActive &&
    collapsedSet.has(activeSection.id),
  );

  const checkActiveVisibility = useCallback(() => {
    if (checkScheduledRef.current) {
      return;
    }
    checkScheduledRef.current = true;
    const run = () => {
      checkScheduledRef.current = false;
      if (!activeListed || isActiveSectionCollapsed) {
        setIsActiveOffscreen(false);
        return;
      }
      void Promise.all([
        measureVerticalSpan(activeRowNodeRef.current),
        measureVerticalSpan(scrollListRef.current),
      ]).then(([rowSpan, listSpan]) => {
        if (!rowSpan || !listSpan || listSpan.height <= 0 || rowSpan.height <= 0) {
          setIsActiveOffscreen(false);
          return;
        }
        const outOfBounds =
          rowSpan.y + rowSpan.height <= listSpan.y || rowSpan.y >= listSpan.y + listSpan.height;
        setIsActiveOffscreen(outOfBounds);
      });
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(run);
    } else {
      setTimeout(run, 16);
    }
  }, [activeListed, isActiveSectionCollapsed]);

  const scrollActiveIntoCenter = useCallback(async () => {
    const [rowSpan, listSpan] = await Promise.all([
      measureVerticalSpan(activeRowNodeRef.current),
      measureVerticalSpan(scrollListRef.current),
    ]);
    if (!rowSpan || !listSpan || listSpan.height <= 0) {
      return;
    }
    const targetY = Math.max(
      0,
      Math.round(
        scrollOffsetYRef.current +
          (rowSpan.y - listSpan.y) -
          Math.max(0, (listSpan.height - rowSpan.height) / 2),
      ),
    );
    scrollListRef.current?.scrollTo?.({
      y: targetY,
      animated: !prefersReducedMotionWeb(),
    });
  }, []);

  useEffect(() => {
    checkActiveVisibility();
  }, [activeWorkspaceKey, checkActiveVisibility, sections.length]);

  useEffect(() => {
    if (!pendingScrollAfterExpandRef.current || isActiveSectionCollapsed) {
      return;
    }
    pendingScrollAfterExpandRef.current = false;
    const timer = setTimeout(() => {
      void scrollActiveIntoCenter().then(checkActiveVisibility);
    }, 60);
    return () => clearTimeout(timer);
  }, [checkActiveVisibility, isActiveSectionCollapsed, scrollActiveIntoCenter]);

  const handleJumpToActive = useCallback(() => {
    if (!activeSection) return;
    if (isActiveSectionCollapsed) {
      pendingScrollAfterExpandRef.current = true;
      toggleCollapsedGroup(activeSection.id);
      return;
    }
    void scrollActiveIntoCenter().then(checkActiveVisibility);
  }, [activeSection, checkActiveVisibility, isActiveSectionCollapsed, scrollActiveIntoCenter]);

  const setActiveRowNode = useCallback(
    (node: unknown) => {
      activeRowNodeRef.current = node;
      if (node) {
        checkActiveVisibility();
      }
    },
    [checkActiveVisibility],
  );

  const showLocateActiveBtn = activeListed && (isActiveSectionCollapsed || isActiveOffscreen);

  const shortcutLabels = useMemo(
    () => getHistoryShortcutLabels(prefs.useBracketHistoryShortcuts),
    [prefs.useBracketHistoryShortcuts],
  );

  const groupByOptions: readonly { value: SidebarGroupBy; label: string }[] = useMemo(
    () => [
      { value: "owner", label: t("sidebarView.groupOwner") },
      { value: "project", label: t("sidebarView.groupProject") },
      { value: "status", label: t("sidebarView.groupStatus") },
      { value: "none", label: t("sidebarView.groupNone") },
    ],
    [t],
  );

  const sortByOptions: readonly { value: SidebarSortBy; label: string }[] = useMemo(
    () => [
      { value: "recent", label: t("sidebarView.sortRecent") },
      { value: "name", label: t("sidebarView.sortName") },
      { value: "newest", label: t("sidebarView.sortNewest") },
    ],
    [t],
  );

  const currentGroupLabel =
    groupByOptions.find((o) => o.value === prefs.groupBy)?.label ?? t("sidebarView.groupOwner");
  const currentSortLabel =
    sortByOptions.find((o) => o.value === prefs.sortBy)?.label ?? t("sidebarView.sortRecent");

  const filterCapsules: readonly {
    id: SidebarQuickFilter;
    label: string;
    count: number;
    warnWhenNonZero?: boolean;
    mono?: boolean;
  }[] = useMemo(
    () => [
      { id: "all", label: t("sidebarView.filterAll"), count: filterCounts.all },
      { id: "mine", label: t("sidebarView.filterMine"), count: filterCounts.mine },
      {
        id: "unclaimed",
        label: t("sidebarView.filterUnclaimed"),
        count: filterCounts.unclaimed,
        warnWhenNonZero: true,
      },
      {
        id: "attention",
        label: t("sidebarView.filterAttention"),
        count: filterCounts.attention,
      },
      {
        id: "bot",
        label: t("sidebarView.filterBot"),
        count: filterCounts.bot,
        mono: true,
      },
    ],
    [filterCounts, t],
  );

  const handleSelectQuickFilter = useCallback(
    (nextFilter: SidebarQuickFilter) => {
      closeAllMenus();
      if (nextFilter === "mine" && !actingMemberId) {
        pendingMineAfterPickRef.current = true;
        setOpenDropdown("perspective");
        toast.show(t("sidebarView.selectPerspectivePrompt"), { variant: "info" });
        return;
      }
      pendingMineAfterPickRef.current = false;
      setQuickFilter((prev) => (prev === nextFilter && nextFilter !== "all" ? "all" : nextFilter));
    },
    [actingMemberId, closeAllMenus, t, toast],
  );

  const handleSelectPerspective = useCallback(
    (memberId: string | null) => {
      setActingMemberId(memberId);
      closeAllMenus();
      if (memberId && pendingMineAfterPickRef.current) {
        pendingMineAfterPickRef.current = false;
        setQuickFilter("mine");
      }
    },
    [closeAllMenus, setActingMemberId],
  );

  const handleToggleSearch = useCallback(() => {
    closeAllMenus();
    if (searchOpen || searchQuery.length > 0) {
      setSearchOpen(false);
      if (searchQuery.length > 0) {
        setSearchQuery("");
      }
    } else {
      setSearchOpen(true);
    }
  }, [closeAllMenus, searchOpen, searchQuery.length]);

  const handleSearchKeyPress = useCallback(
    (e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      const nativeEvt = e.nativeEvent as TextInputKeyPressEventData & {
        isComposing?: boolean;
      };
      if (nativeEvt.isComposing || searchComposingRef.current) {
        return;
      }
      if (nativeEvt.key === "Escape") {
        if (searchQuery) {
          setSearchQuery("");
        } else {
          setSearchOpen(false);
        }
      }
    },
    [searchQuery],
  );

  const renderSectionRows = useCallback(
    (section: SidebarGroupSection) => {
      if (section.items.length === 0) {
        return (
          <View style={styles.emptyDropPlaceholder}>
            <Text
              style={[styles.emptyDropPlaceholderText, { color: theme.colors.foregroundMuted }]}
            >
              {t("sidebarView.dropTargetHint")}
            </Text>
          </View>
        );
      }
      return section.items.map((wsItem) => {
        const isLocalHost = localHostIds.has(wsItem.hostId) || connectedHostCount <= 1;
        const isRowMenuOpen = activeRowMenuKey === wsItem.key;
        return (
          <SidebarWorkspaceRow
            key={wsItem.key}
            item={wsItem}
            active={wsItem.key === activeWorkspaceKey}
            isMenuOpen={isRowMenuOpen}
            actingMemberId={actingMemberId}
            hostMembers={membersByHost.get(wsItem.hostId) ?? EMPTY_HOST_MEMBERS}
            showHostBadge={connectedHostCount > 1 && !isLocalHost}
            titleLines={prefs.titleLines}
            dragEnabled={isOwnerDragMode && wsItem.teamCollabEnabledOnHost}
            nowMs={nowMs}
            theme={theme}
            layout={layout}
            activeRowRef={wsItem.key === activeWorkspaceKey ? setActiveRowNode : undefined}
            menuRowRef={isRowMenuOpen ? setOpenMenuRowNode : undefined}
            onToggleMenu={handleToggleRowMenu}
            onOpenWorkspace={handleOpenWorkspaceItem}
            onOpenSettings={handleOpenSettings}
          />
        );
      });
    },
    [
      actingMemberId,
      activeRowMenuKey,
      activeWorkspaceKey,
      connectedHostCount,
      handleOpenSettings,
      handleOpenWorkspaceItem,
      handleToggleRowMenu,
      isOwnerDragMode,
      layout,
      localHostIds,
      membersByHost,
      nowMs,
      prefs.titleLines,
      setActiveRowNode,
      setOpenMenuRowNode,
      t,
      theme,
    ],
  );

  const useNativeStickyScroll = prefs.stickyHeaders && Platform.OS !== "web";

  const nativeFlatEntries = useMemo(() => {
    if (!useNativeStickyScroll) {
      return [];
    }
    const entries: Array<{ key: string; sticky: boolean; node: React.ReactNode }> = [];
    for (const sec of sections) {
      const showHeader = prefs.groupBy !== "none";
      const isCollapsed = showHeader && !isSearchOrFilterActive && collapsedSet.has(sec.id);
      const hasOpenRowMenu =
        activeRowMenuKey !== null && sec.items.some((it) => it.key === activeRowMenuKey);
      if (showHeader) {
        entries.push({
          key: `hdr:${sec.id}`,
          sticky: true,
          node: (
            <View style={{ backgroundColor: theme.colors.surface0 }}>
              <SectionHeaderBar
                section={sec}
                displayTitle={resolveSectionTitle(sec)}
                expanded={!isCollapsed}
                canCollapse={!isSearchOrFilterActive}
                stickyWeb={false}
                isCompactOrTouch={isCompactOrTouch}
                mono={mono}
                theme={theme}
                onToggle={() => {
                  closeAllMenus();
                  toggleCollapsedGroup(sec.id);
                }}
                onOpenUsage={() => handleOpenUsageForMember(sec)}
              />
            </View>
          ),
        });
      }
      if (!isCollapsed) {
        entries.push({
          key: `body:${sec.id}`,
          sticky: false,
          node: (
            <View style={[styles.sectionRowsStack, { zIndex: hasOpenRowMenu ? 200 : 1 }]}>
              {renderSectionRows(sec)}
            </View>
          ),
        });
      }
    }
    return entries;
  }, [
    activeRowMenuKey,
    closeAllMenus,
    collapsedSet,
    handleOpenUsageForMember,
    isCompactOrTouch,
    isSearchOrFilterActive,
    mono,
    prefs.groupBy,
    renderSectionRows,
    resolveSectionTitle,
    sections,
    theme,
    useNativeStickyScroll,
  ]);

  const nativeStickyIndices = useMemo(
    () => nativeFlatEntries.flatMap((entry, idx) => (entry.sticky ? [idx] : [])),
    [nativeFlatEntries],
  );

  const emptyStateView =
    filteredItems.length === 0 && activeDrag === null ? (
      <View
        style={[
          styles.emptyStateCard,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Text style={[styles.emptyStateTitle, { color: theme.colors.foreground }]}>
          {items.length > 0 && isSearchOrFilterActive
            ? t("sidebarView.emptyFilteredTitle")
            : t("sidebarView.emptyAllTitle")}
        </Text>
        <Text style={[styles.emptyStateHint, { color: theme.colors.foregroundMuted }]}>
          {items.length > 0 && isSearchOrFilterActive
            ? t("sidebarView.emptyFilteredHint")
            : t("sidebarView.emptyAllHint")}
        </Text>
        {items.length > 0 && isSearchOrFilterActive ? (
          <View style={styles.emptyStateActionRow}>
            <ActionButton
              label={t("sidebarView.resetFiltersAction")}
              variant="secondary"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => {
                setQuickFilter("all");
                setSearchQuery("");
                setSearchOpen(false);
              }}
            />
          </View>
        ) : null}
      </View>
    ) : null;

  return (
    <View style={styles.root}>
      {Platform.OS !== "web" && openDropdown !== null ? (
        <Pressable
          accessible={false}
          onPress={closeAllMenus}
          style={styles.nativeToolbarDismissBackdrop}
        />
      ) : null}

      {/* Top Toolbar Chrome */}
      <View
        style={[
          styles.topChrome,
          {
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        {/* Row 1: Operator Perspective Selector + Usage / History / Settings Nav */}
        <View style={styles.identityNavRow}>
          <Pressable
            ref={(node) => {
              perspectiveTriggerNodeRef.current = node;
            }}
            accessibilityRole="button"
            accessibilityLabel={t("sidebarView.perspectivePickerLabel")}
            onPress={() => toggleToolbarDropdown("perspective")}
            style={({ pressed }) => [
              styles.perspectiveTrigger,
              {
                minHeight: isCompactOrTouch ? 36 : 28,
                backgroundColor:
                  openDropdown === "perspective" ? theme.colors.surface2 : theme.colors.surface1,
                borderColor: actingMemberId ? theme.colors.accent : theme.colors.border,
              },
              pressed && styles.pressedDim,
            ]}
          >
            <Icon
              name={actingMemberId ? "UserCheck" : "Users"}
              size={14}
              color={actingMemberId ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={[
                styles.perspectiveLabel,
                {
                  color: theme.colors.foreground,
                  fontFamily: actingMemberId ? mono : undefined,
                },
              ]}
            >
              {actingMemberId ? `@${actingMemberId}` : t("sidebarView.perspectiveAll")}
            </Text>
            <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>

          <View style={styles.navActionsGroup}>
            <ToolbarIconButton
              icon="BarChart3"
              label={t("sidebarView.navUsage")}
              disabled={!primaryHostEntry}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => {
                closeAllMenus();
                primaryHostEntry?.openUsageScreen();
              }}
            />
            <ToolbarIconButton
              icon="ArrowLeft"
              label={
                shortcutLabels
                  ? t("sidebarView.navBack", { shortcut: shortcutLabels.back })
                  : t("sidebarView.navBackPlain")
              }
              disabled={!history.canGoBack}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => {
                closeAllMenus();
                handleHistoryBack();
              }}
            />
            <ToolbarIconButton
              icon="ArrowRight"
              label={
                shortcutLabels
                  ? t("sidebarView.navForward", {
                      shortcut: shortcutLabels.forward,
                    })
                  : t("sidebarView.navForwardPlain")
              }
              disabled={!history.canGoForward}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => {
                closeAllMenus();
                handleHistoryForward();
              }}
            />
            <ToolbarIconButton
              icon="Settings"
              label={t("sidebarView.navSettings")}
              disabled={!primaryHostEntry}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleOpenSettings}
            />
          </View>
        </View>

        {/* Row 2: Quick Filter Capsules (Wrap Layout — Zero Drawer Swipe Conflict) + Search Toggle */}
        <View style={styles.filterStripRow}>
          <View style={styles.filterCapsulesWrap}>
            {filterCapsules.map((cap) => {
              const selected = quickFilter === cap.id;
              const highlightWarn = Boolean(cap.warnWhenNonZero) && cap.count > 0 && !selected;

              let capsuleBorderColor = theme.colors.border;
              let capsuleLabelColor = theme.colors.foregroundMuted;
              let capsuleCountColor = theme.colors.foregroundMuted;
              if (selected) {
                capsuleBorderColor = theme.colors.accent;
                capsuleLabelColor = theme.colors.foreground;
                capsuleCountColor = theme.colors.accent;
              } else if (highlightWarn) {
                capsuleBorderColor = theme.colors.statusWarning;
                capsuleLabelColor = theme.colors.statusWarning;
                capsuleCountColor = theme.colors.statusWarning;
              }

              return (
                <Pressable
                  key={cap.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${cap.label} ${cap.count}`}
                  onPress={() => handleSelectQuickFilter(cap.id)}
                  style={({ pressed }) => [
                    styles.filterCapsule,
                    {
                      minHeight: isCompactOrTouch ? 32 : 24,
                      backgroundColor: selected ? theme.colors.surface2 : "transparent",
                      borderColor: capsuleBorderColor,
                    },
                    pressed && styles.pressedDim,
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.filterCapsuleLabel,
                      {
                        color: capsuleLabelColor,
                        fontWeight: selected ? "500" : "400",
                        fontFamily: cap.mono ? mono : undefined,
                      },
                    ]}
                  >
                    {cap.label}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.filterCapsuleCount,
                      {
                        color: capsuleCountColor,
                        fontFamily: mono,
                      },
                    ]}
                  >
                    {cap.count}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <ToolbarIconButton
            icon="Search"
            label={t("sidebarView.searchToggle")}
            active={searchOpen || Boolean(searchQuery)}
            isCompactOrTouch={isCompactOrTouch}
            theme={theme}
            onPress={handleToggleSearch}
          />
        </View>

        {/* Collapsible Instant Search Input */}
        {searchOpen || Boolean(searchQuery) ? (
          <View
            style={[
              styles.searchBox,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
            <TextInput
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder={t("sidebarView.searchPlaceholder")}
              placeholderTextColor={theme.colors.foregroundMuted}
              autoFocus={searchOpen}
              onKeyPress={handleSearchKeyPress}
              {...(Platform.OS === "web"
                ? ({
                    onCompositionStart: () => {
                      searchComposingRef.current = true;
                    },
                    onCompositionEnd: () => {
                      searchComposingRef.current = false;
                    },
                  } as object)
                : {})}
              style={[styles.searchInput, { color: theme.colors.foreground }]}
            />
            {searchQuery.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("sidebarView.searchClear")}
                hitSlop={6}
                onPress={() => setSearchQuery("")}
                style={({ pressed }) => [styles.searchClearBtn, pressed && styles.pressedDim]}
              >
                <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Row 3: Group By + Sort By + Collapse/Expand All */}
        <View style={styles.controlsRow}>
          <View style={styles.controlsLeft}>
            <Pressable
              ref={(node) => {
                groupByTriggerNodeRef.current = node;
              }}
              accessibilityRole="button"
              accessibilityLabel={`${t("sidebarView.groupLabel")}: ${currentGroupLabel}`}
              onPress={() => toggleToolbarDropdown("groupBy")}
              style={({ pressed }) => [
                styles.compactSelectTrigger,
                {
                  minHeight: isCompactOrTouch ? 32 : 24,
                  backgroundColor:
                    openDropdown === "groupBy" ? theme.colors.surface2 : "transparent",
                },
                pressed && styles.pressedDim,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[styles.compactSelectPrefix, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.groupLabel")}
              </Text>
              <Text
                numberOfLines={1}
                style={[styles.compactSelectValue, { color: theme.colors.foreground }]}
              >
                {currentGroupLabel}
              </Text>
              <Icon name="ChevronDown" size={11} color={theme.colors.foregroundMuted} />
            </Pressable>

            <Pressable
              ref={(node) => {
                sortByTriggerNodeRef.current = node;
              }}
              accessibilityRole="button"
              accessibilityLabel={`${t("sidebarView.sortLabel")}: ${currentSortLabel}`}
              onPress={() => toggleToolbarDropdown("sortBy")}
              style={({ pressed }) => [
                styles.compactSelectTrigger,
                {
                  minHeight: isCompactOrTouch ? 32 : 24,
                  backgroundColor:
                    openDropdown === "sortBy" ? theme.colors.surface2 : "transparent",
                },
                pressed && styles.pressedDim,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[styles.compactSelectPrefix, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.sortLabel")}
              </Text>
              <Text
                numberOfLines={1}
                style={[styles.compactSelectValue, { color: theme.colors.foreground }]}
              >
                {currentSortLabel}
              </Text>
              <Icon name="ChevronDown" size={11} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>

          <ToolbarIconButton
            icon={anySectionExpanded ? "ChevronsDownUp" : "ChevronsUpDown"}
            label={anySectionExpanded ? t("sidebarView.collapseAll") : t("sidebarView.expandAll")}
            disabled={
              prefs.groupBy === "none" ||
              collapsibleSectionIds.length === 0 ||
              isSearchOrFilterActive
            }
            isCompactOrTouch={isCompactOrTouch}
            theme={theme}
            onPress={() => {
              closeAllMenus();
              handleToggleAllSections();
            }}
          />
        </View>

        {/* Floating Dropdown Popovers for Perspective / GroupBy / SortBy */}
        {openDropdown !== null ? (
          <View
            ref={(node) => {
              toolbarDropdownNodeRef.current = node;
            }}
            accessibilityRole="menu"
            style={[
              styles.toolbarDropdownMenu,
              openDropdown === "sortBy" ? styles.toolbarDropdownMiddle : styles.toolbarDropdownLeft,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            {openDropdown === "perspective" ? (
              <>
                <DropdownChoiceItem
                  icon={actingMemberId === null ? "Check" : "Users"}
                  label={t("sidebarView.perspectiveAll")}
                  selected={actingMemberId === null}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => handleSelectPerspective(null)}
                />
                {allEnabledMembers.map((member: TeamMemberProfile) => {
                  const selected = actingMemberId === member.id;
                  return (
                    <DropdownChoiceItem
                      key={member.id}
                      icon={selected ? "Check" : "User"}
                      label={`${member.name} · @${member.id}`}
                      selected={selected}
                      isCompactOrTouch={isCompactOrTouch}
                      theme={theme}
                      onPress={() => handleSelectPerspective(member.id)}
                    />
                  );
                })}
                {primaryHostEntry ? (
                  <>
                    <View
                      style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]}
                    />
                    <DropdownChoiceItem
                      icon="KeyRound"
                      label={t("sidebarView.perspectiveConfigureMembers")}
                      selected={false}
                      isCompactOrTouch={isCompactOrTouch}
                      theme={theme}
                      onPress={handleOpenSettings}
                    />
                  </>
                ) : null}
              </>
            ) : null}

            {openDropdown === "groupBy"
              ? groupByOptions.map((opt) => (
                  <DropdownChoiceItem
                    key={opt.value}
                    icon={prefs.groupBy === opt.value ? "Check" : undefined}
                    label={opt.label}
                    selected={prefs.groupBy === opt.value}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() => {
                      updatePrefs({ groupBy: opt.value });
                      closeAllMenus();
                    }}
                  />
                ))
              : null}

            {openDropdown === "sortBy"
              ? sortByOptions.map((opt) => (
                  <DropdownChoiceItem
                    key={opt.value}
                    icon={prefs.sortBy === opt.value ? "Check" : undefined}
                    label={opt.label}
                    selected={prefs.sortBy === opt.value}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() => {
                      updatePrefs({ sortBy: opt.value });
                      closeAllMenus();
                    }}
                  />
                ))
              : null}
          </View>
        ) : null}
      </View>

      {/* Drag & Drop Teammate Running Confirmation Banner */}
      {pendingDropConfirm ? (
        <View
          style={[
            styles.dropConfirmBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.statusWarning,
            },
          ]}
        >
          <View style={styles.dropConfirmTop}>
            <Icon name="AlertTriangle" size={14} color={theme.colors.statusWarning} />
            <Text style={[styles.dropConfirmText, { color: theme.colors.foreground }]}>
              {pendingDropConfirm.targetMemberId === null
                ? t("sidebarView.dropTeammateReleasePrompt", {
                    owner: pendingDropConfirm.item.owner?.id ?? "",
                    title: pendingDropConfirm.item.title,
                  })
                : t("sidebarView.dropTeammateTransferPrompt", {
                    owner: pendingDropConfirm.item.owner?.id ?? "",
                    title: pendingDropConfirm.item.title,
                    target: pendingDropConfirm.targetLabel,
                  })}
            </Text>
          </View>
          <View style={styles.dropConfirmActions}>
            <ActionButton
              label={t("sidebarRow.cancelAction")}
              variant="ghost"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={() => setPendingDropConfirm(null)}
            />
            <ActionButton
              label={t("sidebarRow.confirmAction")}
              variant="secondary"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={handleConfirmPendingDrop}
            />
          </View>
        </View>
      ) : null}

      {/* Main Grouped Workspace Scroll List */}
      <ScrollView
        ref={(node) => {
          scrollListRef.current = node as unknown as ScrollableNode | null;
        }}
        scrollEventThrottle={32}
        onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
          const nextY = event.nativeEvent.contentOffset.y;
          const deltaY = Math.abs(nextY - scrollOffsetYRef.current);
          scrollOffsetYRef.current = nextY;
          if (deltaY > 1) {
            if (hasAnyMenuOpen) {
              closeAllMenus();
            }
            dismissActiveFloatingDetailCard();
          }
          checkActiveVisibility();
        }}
        onLayout={checkActiveVisibility}
        onContentSizeChange={checkActiveVisibility}
        keyboardShouldPersistTaps="handled"
        stickyHeaderIndices={useNativeStickyScroll ? nativeStickyIndices : undefined}
        style={styles.listScroll}
        contentContainerStyle={styles.listScrollContent}
      >
        {Platform.OS !== "web" && activeRowMenuKey !== null ? (
          <Pressable
            accessible={false}
            onPress={closeAllMenus}
            style={styles.nativeRowMenuDismissBackdrop}
          />
        ) : null}

        {useNativeStickyScroll
          ? nativeFlatEntries.map((entry) => (
              <React.Fragment key={entry.key}>{entry.node}</React.Fragment>
            ))
          : sections.map((sec, idx) => {
              const showHeader = prefs.groupBy !== "none";
              const isCollapsed = showHeader && !isSearchOrFilterActive && collapsedSet.has(sec.id);
              const hasOpenRowMenu =
                activeRowMenuKey !== null && sec.items.some((it) => it.key === activeRowMenuKey);
              return (
                <WebDropSectionBlock
                  key={sec.id}
                  section={sec}
                  displayTitle={resolveSectionTitle(sec)}
                  showHeader={showHeader}
                  expanded={!isCollapsed}
                  canCollapse={!isSearchOrFilterActive}
                  stickyWeb={prefs.stickyHeaders && Platform.OS === "web"}
                  dropEnabled={
                    isOwnerDragMode &&
                    (sec.kind === "mine" ||
                      sec.kind === "member" ||
                      sec.kind === "bot" ||
                      sec.kind === "unclaimed")
                  }
                  elevatedZIndex={hasOpenRowMenu ? 200 : Math.min(40, sections.length - idx + 1)}
                  isCompactOrTouch={isCompactOrTouch}
                  mono={mono}
                  theme={theme}
                  onToggle={() => {
                    closeAllMenus();
                    toggleCollapsedGroup(sec.id);
                  }}
                  onOpenUsage={() => handleOpenUsageForMember(sec)}
                  onDropWorkspace={handleDropWorkspaceOnSection}
                >
                  {!isCollapsed ? (
                    <View style={styles.sectionRowsStack}>{renderSectionRows(sec)}</View>
                  ) : null}
                </WebDropSectionBlock>
              );
            })}

        {emptyStateView}
      </ScrollView>

      {/* Floating Locate Active Workspace Button */}
      {showLocateActiveBtn ? (
        <View pointerEvents="box-none" style={styles.locateBtnContainer}>
          <LocateActiveButton
            label={t("sidebarView.locateActive")}
            isCompactOrTouch={isCompactOrTouch}
            theme={theme}
            onPress={handleJumpToActive}
          />
        </View>
      ) : null}
    </View>
  );
});

const WebDropSectionBlock = memo(function WebDropSectionBlock({
  section,
  displayTitle,
  showHeader,
  expanded,
  canCollapse,
  stickyWeb,
  dropEnabled,
  elevatedZIndex,
  isCompactOrTouch,
  mono,
  theme,
  onToggle,
  onOpenUsage,
  onDropWorkspace,
  children,
}: {
  section: SidebarGroupSection;
  displayTitle: string;
  showHeader: boolean;
  expanded: boolean;
  canCollapse: boolean;
  stickyWeb: boolean;
  dropEnabled: boolean;
  elevatedZIndex: number;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onToggle(): void;
  onOpenUsage(): void;
  onDropWorkspace(payload: SidebarWorkspaceDragPayload, section: SidebarGroupSection): void;
  children: React.ReactNode;
}) {
  const canAcceptDrop = useCallback(
    (payload: SidebarWorkspaceDragPayload): boolean => {
      if (!dropEnabled) return false;
      const targetId = section.kind === "unclaimed" ? null : (section.ownerId ?? null);
      return payload.ownerId !== targetId;
    },
    [dropEnabled, section.kind, section.ownerId],
  );

  const handleDrop = useCallback(
    (payload: SidebarWorkspaceDragPayload) => {
      onDropWorkspace(payload, section);
    },
    [onDropWorkspace, section],
  );

  const { dropRef, isDropHovered } = useWebOwnerDropTarget({
    enabled: dropEnabled,
    groupId: section.id,
    canAccept: canAcceptDrop,
    onDrop: handleDrop,
  });

  return (
    <View
      ref={dropRef}
      style={[
        styles.sectionWrapper,
        {
          zIndex: elevatedZIndex,
          borderColor: isDropHovered ? theme.colors.accent : "transparent",
          backgroundColor: isDropHovered ? theme.colors.surface1 : "transparent",
        },
      ]}
    >
      {showHeader ? (
        <SectionHeaderBar
          section={section}
          displayTitle={displayTitle}
          expanded={expanded}
          canCollapse={canCollapse}
          stickyWeb={stickyWeb}
          isCompactOrTouch={isCompactOrTouch}
          mono={mono}
          theme={theme}
          onToggle={onToggle}
          onOpenUsage={onOpenUsage}
        />
      ) : null}
      {children}
    </View>
  );
});

const SectionHeaderBar = memo(function SectionHeaderBar({
  section,
  displayTitle,
  expanded,
  canCollapse,
  stickyWeb,
  isCompactOrTouch,
  mono,
  theme,
  onToggle,
  onOpenUsage,
}: {
  section: SidebarGroupSection;
  displayTitle: string;
  expanded: boolean;
  canCollapse: boolean;
  stickyWeb: boolean;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onToggle(): void;
  onOpenUsage(): void;
}) {
  const { t } = useTranslation(messages);
  const [costHovered, setCostHovered] = useState(false);

  const isMemberOrBot =
    section.kind === "mine" || section.kind === "member" || section.kind === "bot";
  const showTodayCost = isMemberOrBot && section.todayCostUsd !== undefined;

  let leadingIcon: string | null = null;
  let leadingColor = theme.colors.foregroundMuted;
  if (section.kind === "mine") {
    leadingIcon = "UserCheck";
    leadingColor = theme.colors.accent;
  } else if (section.kind === "unclaimed") {
    leadingIcon = "AlertTriangle";
    leadingColor = theme.colors.statusWarning;
  } else if (section.kind === "bot") {
    leadingIcon = "Bot";
    leadingColor = theme.colors.accent;
  } else if (section.kind === "external_host") {
    leadingIcon = "Server";
  }

  return (
    <View
      style={[
        styles.sectionHeaderOuter,
        stickyWeb
          ? ({
              position: "sticky",
              top: 0,
              zIndex: 8,
              backgroundColor: theme.colors.surface0,
            } as object)
          : null,
      ]}
    >
      {/* Sibling #1: Collapse / Expand Toggle */}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={displayTitle}
        disabled={!canCollapse}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.sectionHeaderMainBtn,
          { minHeight: isCompactOrTouch ? 32 : 26 },
          pressed && canCollapse && styles.pressedDim,
        ]}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={13}
          color={theme.colors.foregroundMuted}
        />
        {leadingIcon ? <Icon name={leadingIcon} size={12} color={leadingColor} /> : null}
        <Text
          numberOfLines={1}
          style={[
            styles.sectionHeaderTitle,
            {
              color:
                section.kind === "unclaimed"
                  ? theme.colors.statusWarning
                  : theme.colors.foregroundMuted,
            },
          ]}
        >
          {displayTitle}
        </Text>
        <Text
          numberOfLines={1}
          style={[
            styles.sectionHeaderCount,
            { color: theme.colors.foregroundMuted, fontFamily: mono },
          ]}
        >
          {section.items.length}
        </Text>
      </Pressable>

      {/* Lightweight Running Summary */}
      {section.runningCount > 0 ? (
        <Text
          numberOfLines={1}
          style={[styles.sectionRunningStat, { color: theme.colors.accent, fontFamily: mono }]}
        >
          {t("sidebarView.headerRunningCount", { count: section.runningCount })}
        </Text>
      ) : null}

      {/* Sibling #2: Clickable Member Today Cost -> Opens Team Usage filtered to Member */}
      {showTodayCost ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("sidebarView.headerOpenMemberUsage", {
            name: displayTitle,
          })}
          hitSlop={4}
          onHoverIn={() => setCostHovered(true)}
          onHoverOut={() => setCostHovered(false)}
          onPress={onOpenUsage}
          style={({ pressed }) => [
            styles.sectionCostBtn,
            {
              backgroundColor: costHovered ? theme.colors.surface2 : theme.colors.surface1,
              borderColor: theme.colors.border,
            },
            pressed && styles.pressedDim,
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              styles.sectionCostText,
              {
                color: costHovered ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontFamily: mono,
              },
            ]}
          >
            {t("sidebarView.headerTodayCost", {
              cost: formatUsd(section.todayCostUsd ?? 0),
            })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const ToolbarIconButton = memo(function ToolbarIconButton({
  icon,
  label,
  active = false,
  disabled = false,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  icon: string;
  label: string;
  active?: boolean;
  disabled?: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const size = isCompactOrTouch ? 36 : 28;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.toolbarIconBtn,
        {
          width: size,
          height: size,
          backgroundColor: (hovered || active) && !disabled ? theme.colors.surface2 : "transparent",
        },
        disabled && styles.disabledDim,
        pressed && !disabled && styles.pressedDim,
      ]}
    >
      <Icon
        name={icon}
        size={15}
        color={
          (hovered || active) && !disabled ? theme.colors.foreground : theme.colors.foregroundMuted
        }
      />
    </Pressable>
  );
});

const DropdownChoiceItem = memo(function DropdownChoiceItem({
  icon,
  label,
  selected,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  icon?: string;
  label: string;
  selected: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityState={{ selected }}
      accessibilityLabel={label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.dropdownItem,
        {
          minHeight: isCompactOrTouch ? 36 : 30,
          backgroundColor: hovered || selected ? theme.colors.surface2 : "transparent",
        },
        pressed && styles.pressedDim,
      ]}
    >
      <View style={styles.dropdownIconSlot}>
        {icon ? (
          <Icon
            name={icon}
            size={13}
            color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
          />
        ) : null}
      </View>
      <Text
        numberOfLines={1}
        style={[
          styles.dropdownItemLabel,
          {
            color: theme.colors.foreground,
            fontWeight: selected ? "500" : "400",
          },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

const LocateActiveButton = memo(function LocateActiveButton({
  label,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  label: string;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const size = isCompactOrTouch ? 40 : 32;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.locateBtn,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: hovered ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: theme.colors.border,
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon
        name="LocateFixed"
        size={15}
        color={hovered ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
    </Pressable>
  );
});

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    position: "relative",
  },
  nativeToolbarDismissBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 45,
  },
  nativeRowMenuDismissBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 50,
  },
  topChrome: {
    paddingHorizontal: 8,
    paddingTop: 8,
    paddingBottom: 6,
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    zIndex: 50,
    position: "relative",
  },
  identityNavRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  perspectiveTrigger: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1,
  },
  perspectiveLabel: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  navActionsGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  toolbarIconBtn: {
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  filterStripRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 4,
  },
  filterCapsulesWrap: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  filterCapsule: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    borderRadius: 999,
    borderWidth: 1,
  },
  filterCapsuleLabel: {
    fontSize: 11,
  },
  filterCapsuleCount: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    minHeight: 32,
    borderRadius: 8,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 12,
    paddingVertical: 4,
  },
  searchClearBtn: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  controlsRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
  },
  controlsLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
  },
  compactSelectTrigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    borderRadius: 6,
  },
  compactSelectPrefix: {
    fontSize: 11,
    fontWeight: "400",
  },
  compactSelectValue: {
    fontSize: 11,
    fontWeight: "500",
  },
  toolbarDropdownMenu: {
    position: "absolute",
    top: "100%",
    marginTop: 4,
    minWidth: 188,
    maxWidth: 268,
    padding: 4,
    borderRadius: 8,
    borderWidth: 1,
    gap: 2,
    zIndex: 80,
    elevation: 8,
  },
  toolbarDropdownLeft: {
    left: 8,
  },
  toolbarDropdownMiddle: {
    left: 88,
  },
  dropdownItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
  },
  dropdownIconSlot: {
    width: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  dropdownItemLabel: {
    flex: 1,
    fontSize: 12,
  },
  dropdownDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 2,
  },
  dropConfirmBanner: {
    marginHorizontal: 8,
    marginTop: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    gap: 8,
    zIndex: 40,
  },
  dropConfirmTop: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  dropConfirmText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  dropConfirmActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
  listScroll: {
    flex: 1,
  },
  listScrollContent: {
    position: "relative",
    paddingHorizontal: 6,
    paddingTop: 4,
    paddingBottom: 56,
  },
  sectionWrapper: {
    marginBottom: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  sectionHeaderOuter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  sectionHeaderMainBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  sectionHeaderTitle: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  sectionHeaderCount: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  sectionRunningStat: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  sectionCostBtn: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sectionCostText: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  sectionRowsStack: {
    paddingHorizontal: 2,
  },
  emptyDropPlaceholder: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    alignItems: "center",
  },
  emptyDropPlaceholderText: {
    fontSize: 11,
    fontWeight: "400",
  },
  emptyStateCard: {
    marginHorizontal: 4,
    marginTop: 12,
    padding: 16,
    borderRadius: 10,
    borderWidth: 1,
    gap: 6,
  },
  emptyStateTitle: {
    fontSize: 13,
    fontWeight: "500",
  },
  emptyStateHint: {
    fontSize: 12,
    lineHeight: 18,
    fontWeight: "400",
  },
  emptyStateActionRow: {
    flexDirection: "row",
    paddingTop: 4,
  },
  locateBtnContainer: {
    position: "absolute",
    right: 12,
    bottom: 12,
    zIndex: 30,
  },
  locateBtn: {
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    elevation: 4,
  },
  disabledDim: {
    opacity: 0.5,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
