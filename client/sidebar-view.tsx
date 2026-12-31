import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  getPaseoClient,
  type PluginSidebarViewProps,
  type ProjectRef,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  classifyBatchArchiveCandidate,
  verifyWorkspaceArchiveResult,
  type MergedPullRequestPromptCandidate,
} from "../shared/batch-archive.js";
import {
  DEFAULT_SIDEBAR_CUSTOM_FIELDS,
  DEFAULT_SIDEBAR_FIELD_PLACEMENTS,
  SYSTEM_BOT_DEFAULT_NAME,
  SYSTEM_BOT_MEMBER_ID,
  type SavedSidebarView,
  type SidebarCustomFields,
  type SidebarBotCatalogEntry,
  type SidebarDensityMode,
  type SidebarFacetFilters,
  type SidebarFieldPlacement,
  type SidebarFieldPlacementKey,
  type SidebarIndentation,
  type SidebarLabelLimit,
  type SidebarOpenTopWorkspaceOn,
  type SidebarRowHeight,
  type SidebarTextSize,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import {
  EMPTY_SIDEBAR_FACET_FILTERS,
  FIELD_PLACEMENT_TO_CUSTOM_FIELD,
  isEmptyFacetFilters,
  matchesFacetFilters,
  resolveEffectiveFieldPlacements,
  resolveSidebarDensityMetrics,
} from "../shared/faceted-filters.js";
import {
  hashIdentityColor,
  isDarkSurface,
  resolveHostIdentityColor,
  resolveIdentityForeground,
  resolveMergedStatusColor,
  resolveSectionLabelPaletteColor,
} from "../shared/identity-palette.js";
import { capSectionItems, findLatestSectionItem } from "../shared/section-cap.js";
import {
  SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT,
  SIDEBAR_SECTION_ROW_LIMIT_DEFAULT,
} from "../shared/contracts.js";
import { parentOf, subgroupsOf, topLevelGroups, type Group } from "../shared/groups.js";
import {
  buildPinnedSection,
  buildProjectGroupTree,
  collectProjectTreeCollapseIds,
  computeSidebarFilterSummary,
  computeToggleAllSectionsStoredIds,
  deepJsonEqual,
  groupCollapseId,
  groupSidebarItems,
  makeWorkspaceKey,
  projectCollapseId,
  requiresTeammateRunningConfirmation,
  resolveCollapsedSectionSet,
  resolveInitialSidebarQuickFilter,
  resolveMemberTeams,
  resolveQuickFilterOnMemberHydration,
  resolveQuickFilterOnPerspectiveChange,
  resolveSectionTopWorkspace,
  resolveSectionUrgency,
  resolveWorkspaceAncestorCollapseIds,
  resolveWorkspaceInteractionAtMs,
  setSectionIdsCollapsed,
  SIDEBAR_BOT_SYSTEM_KEY,
  UNCATEGORIZED_PROJECT_KEY,
  type SidebarGroupBy,
  type SidebarGroupSection,
  type SidebarProjectBucket,
  type SidebarQuickFilter,
  type SidebarSortBy,
  type SidebarSortDirection,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import { useAppearance } from "./appearance.js";
import { BatchArchiveBar } from "./batch-archive-bar.js";
import { BotDock } from "./bot-dock.js";
import {
  AppearanceEditorModal,
  GroupEditorModal,
  HeadingMark,
  headingNameColor,
  ModalMenuItem,
} from "./group-editor.js";
import { GroupMenuModal } from "./group-menu.js";
import { useGroups } from "./groups.js";
import {
  cacheBotName,
  getTeamCollabHostEntry,
  isNavHistoryEntryDispatchable,
  navigateToNavHistoryEntry,
  openHostHandoffPanel,
  openWorkspaceWithHistory,
  setActiveTeamCollabWorkspace,
  subscribeNamingCommandFeedback,
} from "./host-registry.js";
import { useTeamCollabTranslation } from "./messages.js";
import { TurningChevron } from "./motion.js";
import { MoveGroupModal, MoveProjectModal, type ProjectTarget } from "./move-project.js";
import { ProjectMenuModal, type ProjectMenuTarget } from "./project-menu.js";
import {
  assignCrossHostWorkspace,
  dismissMergedPrPrompt,
  useAggregatedSidebarWorkspaces,
} from "./remote-workspaces.js";
import {
  countActiveFacetSelections,
  SavedViewsQuickBar,
  SidebarFilterSheet,
} from "./sidebar-filter-sheet.js";
import { formatNavHistoryEntryLabel } from "./nav-history-controls.js";
import { makeNavHistoryKey, useNavHistory, type NavHistoryEntry } from "./sidebar-history.js";
import { JumpPill, JumpPills, useJumpToRow, type ScrollableNode } from "./sidebar-jump.js";
import {
  createRowMenuPortalStore,
  refreshSharedClockNowMs,
  SidebarWorkspaceRow,
  useSharedClockNowMs,
  type MeasurableView,
  type RowMenuPortalStore,
} from "./sidebar-row.js";
import {
  estimateSidebarRowHeight,
  SidebarViewportStore,
  VIRTUALIZATION_THRESHOLD_ROWS,
  VirtualizedSectionRows,
} from "./sidebar-virtual.js";
import { ActionButton, formatUsd, monoFontFamily } from "./ui-primitives.js";
import {
  dismissActiveFloatingDetailCard,
  getArchiveShortcutLabel,
  getHistoryShortcutLabels,
  isSoundDndActive,
  reorderPinnedWorkspaces,
  reorderSectionWorkspaces,
  reorderSidebarSections,
  resetSidebarSectionOrder,
  setDefaultMemberId,
  setSoundDndMinutes,
  subscribeSidebarKeyboardShortcuts,
  subscribeWebOverlayDismiss,
  toggleCollapsedGroup,
  toggleSoundMuted,
  updateSidebarPreferences,
  useActiveProjectDrag,
  useActiveWorkspaceDrag,
  useDefaultMemberId,
  useSidebarPreferenceSelector,
  useSoundPreferences,
  useWebOwnerDropTarget,
  useWebProjectDragSource,
  useWebProjectDropTarget,
  useWebSectionDragSource,
  useWebSectionDropTarget,
  type SidebarPreferences,
  type SidebarProjectDragPayload,
  type SidebarWorkspaceDragPayload,
} from "./web.js";

const ARCHIVE_SHORTCUT_WINDOW_MS = 5_000;
const RELATIVE_CLOCK_INTERVAL_MS = 60_000;
const EMPTY_HOST_MEMBERS: readonly TeamMemberProfile[] = [];

type ActiveToolbarDropdown = "perspective" | "filter" | "viewOptions" | "sound" | null;

interface PendingDropConfirmation {
  item: SidebarWorkspaceItem;
  targetMemberId: string | null;
  targetLabel: string;
}

const EXPAND_SCROLL_SETTLE_MS = 60;
const ESTIMATED_HEADER_HEIGHT_PX = 34;
const ESTIMATED_SHOW_MORE_HEIGHT_PX = 30;
const ESTIMATED_EMPTY_HINT_HEIGHT_PX = 40;

const DEFAULT_DROPDOWN_MAX_WIDTH = 288;
const DEFAULT_DROPDOWN_MIN_WIDTH = 212;
const DROPDOWN_CHROME_RESERVE_PX = 24;
const FILTER_SHEET_CHROME_RESERVE_PX = 64;

export interface SidebarOverlayBounds {
  readonly dropdownMaxHeight: number;
  readonly dropdownMaxWidth: number;
  readonly filterSheetMaxScrollHeight: number;
}

/**
 * Compute max dimensions for toolbar dropdowns and the inline filter sheet so
 * they stay inside the measured plugin sidebar bounds and never clip or spill
 * over host sidebar controls on compact or short viewports.
 */
export function computeSidebarOverlayBounds(input: {
  rootHeight: number;
  rootWidth: number;
  topChromeHeight: number;
  isCompactOrTouch: boolean;
}): SidebarOverlayBounds {
  const defaultDropdownMaxHeight = input.isCompactOrTouch ? 420 : 380;
  const defaultFilterMaxHeight = input.isCompactOrTouch ? 380 : 340;

  let dropdownMaxHeight = defaultDropdownMaxHeight;
  let filterSheetMaxScrollHeight = defaultFilterMaxHeight;
  if (input.rootHeight > 0) {
    const availableDropdown = Math.floor(
      input.rootHeight - input.topChromeHeight - DROPDOWN_CHROME_RESERVE_PX,
    );
    dropdownMaxHeight = Math.max(48, Math.min(defaultDropdownMaxHeight, availableDropdown));
    const availableFilter = Math.floor(
      input.rootHeight - input.topChromeHeight - FILTER_SHEET_CHROME_RESERVE_PX,
    );
    filterSheetMaxScrollHeight = Math.max(80, Math.min(defaultFilterMaxHeight, availableFilter));
  }

  const dropdownMaxWidth =
    input.rootWidth > 0
      ? Math.max(160, Math.min(DEFAULT_DROPDOWN_MAX_WIDTH, Math.floor(input.rootWidth - 16)))
      : DEFAULT_DROPDOWN_MAX_WIDTH;

  return {
    dropdownMaxHeight,
    dropdownMaxWidth,
    filterSheetMaxScrollHeight,
  };
}

export function computeToolbarDropdownTop(input: {
  triggerRect: { y: number; height: number } | null;
  rootRect: { y: number; height: number } | null;
  topChromeHeight: number;
  rootHeight: number;
}): number {
  const { triggerRect, rootRect, topChromeHeight, rootHeight } = input;
  let rawTop = (topChromeHeight > 0 ? topChromeHeight : 0) + 4;
  if (triggerRect && rootRect && rootRect.height > 0 && triggerRect.height > 0) {
    rawTop = Math.max(8, Math.round(triggerRect.y - rootRect.y + triggerRect.height + 4));
  }
  const effectiveRootHeight = rootRect && rootRect.height > 0 ? rootRect.height : rootHeight;
  if (effectiveRootHeight > 0) {
    return Math.min(rawTop, Math.max(8, effectiveRootHeight - 64));
  }
  return rawTop;
}

const RowMenuOverlayHost = memo(function RowMenuOverlayHost({
  portal,
}: {
  portal: RowMenuPortalStore;
}) {
  const entry = useSyncExternalStore(portal.subscribe, portal.getSnapshot, portal.getSnapshot);
  return entry ? <>{entry.node}</> : null;
});

const sidebarItemKey = (item: SidebarWorkspaceItem): string => item.key;

function resolveRowRef(
  key: string,
  activeKey: string | null,
  latestKey: string | undefined,
  setActive: (node: unknown) => void,
  setLatest: (node: unknown) => void,
): ((node: unknown) => void) | undefined {
  if (key === activeKey) {
    return setActive;
  }
  if (key === latestKey) {
    return setLatest;
  }
  return undefined;
}

function selectSidebarListPreferences(
  prefs: SidebarPreferences,
): Omit<SidebarPreferences, "soundPrefs" | "useBracketHistoryShortcuts"> {
  const {
    soundPrefs: _soundPrefs,
    useBracketHistoryShortcuts: _useBracketHistoryShortcuts,
    ...rest
  } = prefs;
  return rest;
}

export const TeamCollabSidebar = memo(function TeamCollabSidebar({
  theme,
  layout,
  active,
  navigation,
  dismiss,
  onOpenScreen,
}: PluginSidebarViewProps & {
  onOpenScreen?(target: { screenId: string; params?: Record<string, string> }): void;
}) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();

  useEffect(() => {
    return subscribeNamingCommandFeedback((event) => {
      toast.show(event.message, { variant: event.kind });
    });
  }, [toast]);
  const mono = monoFontFamily(layout.platform);
  const isCompactOrTouch = layout.compact || layout.platform !== "web";
  const isDark = isDarkSurface(theme.colors.surface0);

  const [actingMemberId, setActingMemberId] = useDefaultMemberId();
  const prefs = useSidebarPreferenceSelector(selectSidebarListPreferences, deepJsonEqual);
  const updatePrefs = updateSidebarPreferences;
  let effectiveDensityMode: SidebarDensityMode = prefs.densityMode;
  if (!prefs.densityModeUserSet && isCompactOrTouch) {
    effectiveDensityMode = "compact";
  }
  const effectivePlacements = useMemo(
    () =>
      resolveEffectiveFieldPlacements(
        effectiveDensityMode,
        prefs.fieldPlacements,
        prefs.customFields,
      ),
    [effectiveDensityMode, prefs.customFields, prefs.fieldPlacements],
  );
  const densityMetrics = useMemo(
    () => resolveSidebarDensityMetrics(prefs.textSize, prefs.rowHeight, prefs.indentation),
    [prefs.indentation, prefs.rowHeight, prefs.textSize],
  );
  const viewportStore = useMemo(() => new SidebarViewportStore(), []);
  const rowPositionMapRef = useRef<
    Map<string, { layoutNodeId: string; sectionId: string; rowIndex: number }>
  >(new Map());
  const estimatedRowHeight = useMemo(
    () =>
      estimateSidebarRowHeight({
        rowPaddingVertical: densityMetrics.rowPaddingVertical,
        titleLineHeight: densityMetrics.titleLineHeight,
        titleLines: prefs.titleLines,
      }),
    [densityMetrics.rowPaddingVertical, densityMetrics.titleLineHeight, prefs.titleLines],
  );
  const viewportRowStyleKey = useMemo(
    () =>
      JSON.stringify([
        effectiveDensityMode,
        prefs.rowHeight,
        prefs.textSize,
        prefs.titleLines,
        prefs.indentation,
        prefs.labelLimit,
        prefs.customFields,
        prefs.fieldPlacements,
      ]),
    [
      effectiveDensityMode,
      prefs.customFields,
      prefs.fieldPlacements,
      prefs.groupBy,
      prefs.indentation,
      prefs.labelLimit,
      prefs.rowHeight,
      prefs.textSize,
      prefs.titleLines,
    ],
  );
  useEffect(() => {
    viewportStore.syncDisplayConfig(viewportRowStyleKey, prefs.groupBy);
  }, [prefs.groupBy, viewportRowStyleKey, viewportStore]);

  const {
    items,
    workspaceRefsByKey,
    projectRefsByKey,
    membersByHost,
    memberTodayByHost,
    memberBudgetByHost,
    labelColorsByHost,
    botCatalogByHost,
    savedViews,
    mergedPrPrompts,
    allEnabledMembers,
    primaryHostEntry,
    connectedHostCount,
    localHostIds,
  } = useAggregatedSidebarWorkspaces(30_000, actingMemberId);

  useEffect(() => {
    botCatalogByHost.forEach((hostCatalog, hostId) => {
      hostCatalog.forEach((entry) => {
        cacheBotName(hostId, entry.botId, entry.name);
      });
    });
  }, [botCatalogByHost]);

  const mergedBotCatalog = useMemo(() => {
    const byId = new Map<string, SidebarBotCatalogEntry>();
    for (const hostCatalog of botCatalogByHost.values()) {
      for (const entry of hostCatalog) {
        if (!byId.has(entry.botId)) {
          byId.set(entry.botId, entry);
        }
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => a.name.localeCompare(b.name) || a.botId.localeCompare(b.botId),
    );
  }, [botCatalogByHost]);

  const {
    groups: groupsDoc,
    scopeMemberId,
    hasGlobalGroups,
    hasPersonalGroups,
    copyGlobalToPersonal,
    moveProject,
    reorderProject,
  } = useGroups(actingMemberId);
  const { state: appearanceState, projectAppearance, setProjectAppearance } = useAppearance();

  const [groupEditorState, setGroupEditorState] = useState<{
    open: boolean;
    group: Group | null;
    parentId: string | null;
    assignProjectKey: string | null;
  }>({ open: false, group: null, parentId: null, assignProjectKey: null });
  const [groupMenuId, setGroupMenuId] = useState<string | null>(null);
  const [movingGroup, setMovingGroup] = useState<Group | null>(null);
  const [projectMenuTarget, setProjectMenuTarget] = useState<ProjectMenuTarget | null>(null);
  const [sectionMenuTarget, setSectionMenuTarget] = useState<{
    id: string;
    title: string;
  } | null>(null);
  const [movingProject, setMovingProject] = useState<ProjectTarget | null>(null);
  const [editingProjectAppearance, setEditingProjectAppearance] = useState<ProjectTarget | null>(
    null,
  );
  const [dismissedCopyBannerMembers, setDismissedCopyBannerMembers] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [copyingGlobalGroups, setCopyingGlobalGroups] = useState(false);

  useEffect(() => {
    setGroupEditorState((prev) =>
      prev.open ? { open: false, group: null, parentId: null, assignProjectKey: null } : prev,
    );
    setGroupMenuId(null);
    setMovingGroup(null);
    setMovingProject(null);
  }, [actingMemberId, scopeMemberId]);

  const [quickFilter, setQuickFilter] = useState<SidebarQuickFilter>(() =>
    resolveInitialSidebarQuickFilter(actingMemberId),
  );
  const [facetFilters, setFacetFilters] = useState<SidebarFacetFilters>(
    EMPTY_SIDEBAR_FACET_FILTERS,
  );
  const [activeSavedViewId, setActiveSavedViewId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelectedKeys, setBatchSelectedKeys] = useState<string[]>([]);
  const [openDropdown, setOpenDropdown] = useState<ActiveToolbarDropdown>(null);
  const [activeRowMenuKey, setActiveRowMenuKey] = useState<string | null>(null);
  const [pendingDropConfirm, setPendingDropConfirm] = useState<PendingDropConfirmation | null>(
    null,
  );
  const [touchReorderTarget, setTouchReorderTarget] = useState<{
    sectionId: string;
    key: string;
  } | null>(null);
  const [rootSize, setRootSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [topChromeHeight, setTopChromeHeight] = useState(0);

  const handleRootLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setRootSize((prev) =>
      prev.width === nextWidth && prev.height === nextHeight
        ? prev
        : { width: nextWidth, height: nextHeight },
    );
  }, []);

  const handleTopChromeLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    setTopChromeHeight((prev) => (prev === nextHeight ? prev : nextHeight));
  }, []);

  const overlayBounds = useMemo(
    () =>
      computeSidebarOverlayBounds({
        rootHeight: rootSize.height,
        rootWidth: rootSize.width,
        topChromeHeight,
        isCompactOrTouch,
      }),
    [isCompactOrTouch, rootSize.height, rootSize.width, topChromeHeight],
  );

  const pendingMineAfterPickRef = useRef(false);
  const userExplicitQuickFilterRef = useRef(false);
  const prevActingMemberIdRef = useRef<string | null>(actingMemberId);
  const searchComposingRef = useRef(false);

  const rootNodeRef = useRef<MeasurableView | null>(null);
  const perspectiveTriggerNodeRef = useRef<unknown>(null);
  const filterTriggerNodeRef = useRef<unknown>(null);
  const viewOptionsTriggerNodeRef = useRef<unknown>(null);
  const soundTriggerNodeRef = useRef<unknown>(null);
  const toolbarDropdownNodeRef = useRef<unknown>(null);
  const filterSheetNodeRef = useRef<unknown>(null);
  const openMenuRowNodeRef = useRef<unknown>(null);
  const floatingRowMenuNodeRef = useRef<unknown>(null);
  const [toolbarDropdownTop, setToolbarDropdownTop] = useState<number | null>(null);
  const rowMenuPortal = useMemo(() => createRowMenuPortalStore(), []);

  const setRootNode = useCallback((node: unknown) => {
    rootNodeRef.current = (node as MeasurableView | null) ?? null;
  }, []);

  const setFloatingRowMenuNode = useCallback((node: unknown) => {
    floatingRowMenuNodeRef.current = node;
  }, []);

  const setPerspectiveTriggerNode = useCallback((node: unknown) => {
    perspectiveTriggerNodeRef.current = node;
  }, []);

  const setFilterTriggerNode = useCallback((node: unknown) => {
    filterTriggerNodeRef.current = node;
  }, []);

  const setViewOptionsTriggerNode = useCallback((node: unknown) => {
    viewOptionsTriggerNodeRef.current = node;
  }, []);

  const setSoundTriggerNode = useCallback((node: unknown) => {
    soundTriggerNodeRef.current = node;
  }, []);

  const setFilterSheetNode = useCallback((node: unknown) => {
    filterSheetNodeRef.current = node;
  }, []);

  const closeAllMenus = useCallback(() => {
    setOpenDropdown(null);
    setActiveRowMenuKey(null);
    setSectionMenuTarget(null);
  }, []);

  const toggleToolbarDropdown = useCallback((target: Exclude<ActiveToolbarDropdown, null>) => {
    setActiveRowMenuKey(null);
    setOpenDropdown((prev) => (prev === target ? null : target));
  }, []);

  const handleTogglePerspectiveDropdown = useCallback(() => {
    toggleToolbarDropdown("perspective");
  }, [toggleToolbarDropdown]);

  const handleToggleFilterDropdown = useCallback(() => {
    toggleToolbarDropdown("filter");
  }, [toggleToolbarDropdown]);

  const handleToggleViewOptionsDropdown = useCallback(() => {
    toggleToolbarDropdown("viewOptions");
  }, [toggleToolbarDropdown]);

  const handleToggleSoundDropdown = useCallback(() => {
    toggleToolbarDropdown("sound");
  }, [toggleToolbarDropdown]);

  const setOpenMenuRowNode = useCallback((node: unknown) => {
    openMenuRowNodeRef.current = node;
  }, []);

  const hasDismissibleFloatingMenu =
    openDropdown !== null || (!isCompactOrTouch && activeRowMenuKey !== null);
  const latestMenuStateRef = useRef({ openDropdown, activeRowMenuKey });
  latestMenuStateRef.current = { openDropdown, activeRowMenuKey };

  useEffect(() => {
    if (
      openDropdown !== "perspective" &&
      openDropdown !== "viewOptions" &&
      openDropdown !== "sound"
    ) {
      setToolbarDropdownTop(null);
      return;
    }
    const targetDropdown = openDropdown;
    setToolbarDropdownTop(null);
    let triggerNode: unknown = null;
    if (targetDropdown === "perspective") {
      triggerNode = perspectiveTriggerNodeRef.current;
    } else if (targetDropdown === "viewOptions") {
      triggerNode = viewOptionsTriggerNodeRef.current;
    } else {
      triggerNode = soundTriggerNodeRef.current;
    }
    const triggerMeasurable = triggerNode as MeasurableView | null;
    const rootMeasurable = rootNodeRef.current;
    const measureTrigger = triggerMeasurable?.measureInWindow?.bind(triggerMeasurable);
    const measureRoot = rootMeasurable?.measureInWindow?.bind(rootMeasurable);
    if (!measureTrigger || !measureRoot) {
      setToolbarDropdownTop(null);
      return;
    }
    let cancelled = false;
    try {
      measureTrigger((_tx, ty, _tw, th) => {
        if (cancelled || latestMenuStateRef.current.openDropdown !== targetDropdown) return;
        try {
          measureRoot((_rx, ry, _rw, rh) => {
            if (cancelled || latestMenuStateRef.current.openDropdown !== targetDropdown) return;
            if (rh > 0 && th > 0) {
              setToolbarDropdownTop(
                computeToolbarDropdownTop({
                  triggerRect: { y: ty, height: th },
                  rootRect: { y: ry, height: rh },
                  topChromeHeight,
                  rootHeight: rootSize.height,
                }),
              );
            } else {
              setToolbarDropdownTop(null);
            }
          });
        } catch {
          if (!cancelled && latestMenuStateRef.current.openDropdown === targetDropdown) {
            setToolbarDropdownTop(null);
          }
        }
      });
    } catch {
      setToolbarDropdownTop(null);
    }
    return () => {
      cancelled = true;
    };
  }, [openDropdown, rootSize.height, topChromeHeight]);

  useEffect(() => {
    if (!hasDismissibleFloatingMenu) {
      return;
    }
    return subscribeWebOverlayDismiss({
      getInsideNodes: () => {
        if (latestMenuStateRef.current.openDropdown !== null) {
          return [
            toolbarDropdownNodeRef.current,
            filterSheetNodeRef.current,
            perspectiveTriggerNodeRef.current,
            filterTriggerNodeRef.current,
            viewOptionsTriggerNodeRef.current,
            soundTriggerNodeRef.current,
          ];
        }
        if (latestMenuStateRef.current.activeRowMenuKey !== null) {
          return [floatingRowMenuNodeRef.current, openMenuRowNodeRef.current];
        }
        return [];
      },
      onDismiss: closeAllMenus,
    });
  }, [closeAllMenus, hasDismissibleFloatingMenu]);

  useEffect(() => {
    const prevMemberId = prevActingMemberIdRef.current;
    prevActingMemberIdRef.current = actingMemberId;
    if (!actingMemberId && prevMemberId !== null) {
      userExplicitQuickFilterRef.current = false;
    }
    const nextFilter = resolveQuickFilterOnMemberHydration(
      quickFilter,
      prevMemberId,
      actingMemberId,
      userExplicitQuickFilterRef.current,
    );
    if (nextFilter !== quickFilter) {
      setQuickFilter(nextFilter);
    }
  }, [actingMemberId, quickFilter]);

  const activeWorkspaceKey = active.workspace?.key ?? null;
  const activeWsHostId = active.workspace?.hostId ?? null;
  const activeWsId = active.workspace?.id ?? null;

  useEffect(() => {
    if (activeWsHostId && activeWsId) {
      setActiveTeamCollabWorkspace({ hostId: activeWsHostId, workspaceId: activeWsId });
    } else {
      setActiveTeamCollabWorkspace(null);
    }
    return () => {
      setActiveTeamCollabWorkspace(null);
    };
  }, [activeWsHostId, activeWsId]);

  const itemsByKey = useMemo(() => new Map(items.map((item) => [item.key, item])), [items]);
  const itemsByKeyRef = useRef(itemsByKey);
  itemsByKeyRef.current = itemsByKey;

  const isNavEntryAvailable = useCallback(
    (entry: NavHistoryEntry) =>
      isNavHistoryEntryDispatchable(entry, {
        navigation,
        openScreen: onOpenScreen,
        canNavigateWorkspace: (target) => {
          if (typeof navigation.openWorkspace !== "function") {
            return false;
          }
          if (target.hostId && target.workspaceId) {
            const tupleKey = makeWorkspaceKey(target.hostId, target.workspaceId);
            if (workspaceRefsByKey.has(tupleKey)) {
              return true;
            }
          }
          if (workspaceRefsByKey.has(target.key)) {
            return true;
          }
          if (target.workspaceId && workspaceRefsByKey.has(target.workspaceId)) {
            return true;
          }
          return false;
        },
      }),
    [navigation, onOpenScreen, workspaceRefsByKey],
  );

  const history = useNavHistory({
    isAvailable: isNavEntryAvailable,
  });

  useEffect(() => {
    if (!activeWorkspaceKey || !activeWsHostId || !activeWsId) {
      return;
    }
    const matched = itemsByKeyRef.current.get(activeWorkspaceKey);
    const canonicalKey = makeNavHistoryKey({
      kind: "workspace",
      hostId: activeWsHostId,
      workspaceId: activeWsId,
    });
    const current = history.history.getCurrent();
    if (!current) {
      // Seed initial boot workspace only when stack is empty; subsequent navigation pushes explicitly.
      history.visit({
        kind: "workspace",
        hostId: activeWsHostId,
        workspaceId: activeWsId,
        ...(matched?.title ? { label: matched.title } : {}),
      });
      return;
    }
    if (current.key === canonicalKey && matched?.title) {
      history.history.updateEntryMeta(canonicalKey, { label: matched.title });
    }
  }, [activeWorkspaceKey, activeWsHostId, activeWsId, history]);

  const navigateHistoryEntry = useCallback(
    (entry: NavHistoryEntry | null) => {
      if (!entry) return;
      navigateToNavHistoryEntry(entry, {
        navigation: {
          openWorkspace: (ref) => navigation.openWorkspace(ref as never),
          openAgent: (ref) => {
            const agentHostId = ref.serverId ?? primaryHostEntry?.hostId ?? "";
            navigation.openAgent({
              kind: "agent",
              key: agentHostId ? `${agentHostId}:${ref.agentId}` : ref.agentId,
              hostId: agentHostId,
              id: ref.agentId,
            });
          },
        },
        openScreen: onOpenScreen,
        resolveWorkspaceRef: (target) => {
          if (target.hostId && target.workspaceId) {
            const tupleRef = workspaceRefsByKey.get(
              makeWorkspaceKey(target.hostId, target.workspaceId),
            );
            if (tupleRef) return tupleRef;
          }
          return (
            workspaceRefsByKey.get(target.key) ??
            (target.workspaceId ? workspaceRefsByKey.get(target.workspaceId) : undefined) ??
            null
          );
        },
      });
      if (layout.compact) {
        dismiss();
      }
    },
    [
      dismiss,
      layout.compact,
      navigation,
      onOpenScreen,
      primaryHostEntry?.hostId,
      workspaceRefsByKey,
    ],
  );

  const handleHistoryBack = useCallback(() => {
    const targetEntry = history.back();
    navigateHistoryEntry(targetEntry);
  }, [history, navigateHistoryEntry]);

  const handleHistoryForward = useCallback(() => {
    const targetEntry = history.forward();
    navigateHistoryEntry(targetEntry);
  }, [history, navigateHistoryEntry]);

  // Prune batch selection if any selected workspace was archived externally
  useEffect(() => {
    setBatchSelectedKeys((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter((k) => itemsByKey.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [itemsByKey]);

  const batchSelectedSet = useMemo(() => new Set(batchSelectedKeys), [batchSelectedKeys]);

  const handleToggleBatchSelectKey = useCallback((key: string) => {
    setBatchSelectedKeys((prev) => {
      if (prev.includes(key)) {
        return prev.filter((k) => k !== key);
      }
      return [...prev, key];
    });
  }, []);

  const handleToggleBatchMode = useCallback(() => {
    closeAllMenus();
    setBatchMode((prev) => {
      if (prev) {
        setBatchSelectedKeys([]);
        return false;
      }
      return true;
    });
  }, [closeAllMenus]);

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
        (res) => {
          const check = verifyWorkspaceArchiveResult(res);
          if (check.ok) {
            toast.show(t("sidebarRow.toastArchived"), { variant: "success" });
          } else {
            toast.error(t("sidebarRow.toastArchiveFailed", { error: check.error }));
          }
        },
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

  const actingMemberTeams = useMemo(
    () => resolveMemberTeams(actingMemberId, membersByHost),
    [actingMemberId, membersByHost],
  );

  const { filterCounts, memberTriageCounts, secondaryAlertCount, filteredItems } = useMemo(
    () =>
      computeSidebarFilterSummary({
        items,
        searchQuery,
        quickFilter,
        actingMemberId,
        actingMemberTeams,
        matchesExtraFilter: (item) => matchesFacetFilters(item, facetFilters),
      }),
    [actingMemberId, actingMemberTeams, facetFilters, items, quickFilter, searchQuery],
  );
  const perspectiveActionableCount = actingMemberId
    ? memberTriageCounts.actionableMine
    : memberTriageCounts.actionableAll;

  const hasFacetSelections = !isEmptyFacetFilters(facetFilters);
  const activeFacetCount = useMemo(() => countActiveFacetSelections(facetFilters), [facetFilters]);
  const isSearchOrFilterActive =
    Boolean(searchQuery.trim()) ||
    (quickFilter !== "all" && quickFilter !== "mine") ||
    hasFacetSelections;
  const hasResettableFilter = isSearchOrFilterActive || quickFilter !== "all";
  const activeDrag = useActiveWorkspaceDrag();
  const activeProjectDrag = useActiveProjectDrag();
  const isOwnerDragMode =
    Platform.OS === "web" && prefs.groupBy === "owner" && !batchMode && !prefs.manualOrder;
  const isProjectDragMode =
    Platform.OS === "web" && prefs.groupBy === "project" && !batchMode && !prefs.manualOrder;

  const pinnedSplit = useMemo(
    () =>
      prefs.groupBy === "project"
        ? buildPinnedSection(filteredItems, prefs.sortBy, prefs.pinnedOrder, prefs.sortDirection)
        : null,
    [filteredItems, prefs.groupBy, prefs.pinnedOrder, prefs.sortBy, prefs.sortDirection],
  );

  const projectTree = useMemo(
    () =>
      prefs.groupBy === "project" && pinnedSplit
        ? buildProjectGroupTree({
            items: pinnedSplit.unpinnedItems,
            groupsDoc,
            sortBy: prefs.sortBy,
            sortDirection: prefs.sortDirection,
            hideEmptyGroups: isSearchOrFilterActive,
            manualOrder: prefs.manualOrder,
            workspaceOrder: prefs.workspaceOrder,
          })
        : null,
    [
      groupsDoc,
      isSearchOrFilterActive,
      pinnedSplit,
      prefs.groupBy,
      prefs.manualOrder,
      prefs.sortBy,
      prefs.sortDirection,
      prefs.workspaceOrder,
    ],
  );

  const baseSections = useMemo(() => {
    if (prefs.groupBy === "project" && projectTree) {
      const projectSections = [
        ...projectTree.topGroups.flatMap((top) => [
          ...top.directProjects,
          ...top.subgroups.flatMap((sub) => sub.projects),
        ]),
        ...projectTree.ungroupedProjects,
      ].map(
        (proj): SidebarGroupSection => ({
          id: projectCollapseId(proj.projectKey),
          kind: "project",
          title: proj.title,
          hostId: proj.hostId,
          runningCount: proj.runningCount,
          actionableCount: proj.actionableCount,
          unreadCount: proj.unreadCount,
          items: proj.items,
        }),
      );
      return pinnedSplit?.pinnedSection
        ? [pinnedSplit.pinnedSection, ...projectSections]
        : projectSections;
    }
    return groupSidebarItems({
      items: filteredItems,
      groupBy: prefs.groupBy,
      sortBy: prefs.sortBy,
      sortDirection: prefs.sortDirection,
      actingMemberId,
      actingMemberTeams,
      includeEmptyMineGroup: Boolean(actingMemberId) && isOwnerDragMode && activeDrag !== null,
      manualOrder: prefs.manualOrder,
      pinnedOrder: prefs.pinnedOrder,
      workspaceOrder: prefs.workspaceOrder,
      sectionOrder: prefs.sectionOrder,
      membersByHost,
      memberTodayByHost,
      memberBudgetByHost,
    });
  }, [
    actingMemberId,
    actingMemberTeams,
    activeDrag,
    filteredItems,
    isOwnerDragMode,
    memberBudgetByHost,
    memberTodayByHost,
    membersByHost,
    pinnedSplit,
    prefs.groupBy,
    prefs.manualOrder,
    prefs.pinnedOrder,
    prefs.sectionOrder,
    prefs.sortBy,
    prefs.sortDirection,
    prefs.workspaceOrder,
    projectTree,
  ]);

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

  const hasPinnedSection = useMemo(() => sections.some((sec) => sec.kind === "pinned"), [sections]);

  const collapsibleSectionIds = useMemo(() => {
    if (prefs.groupBy === "none" && !hasPinnedSection) {
      return [];
    }
    if (prefs.groupBy === "project" && projectTree) {
      const treeIds = collectProjectTreeCollapseIds(projectTree);
      return pinnedSplit?.pinnedSection ? [pinnedSplit.pinnedSection.id, ...treeIds] : treeIds;
    }
    return sections.map((sec) => sec.id);
  }, [hasPinnedSection, pinnedSplit, prefs.groupBy, projectTree, sections]);

  const collapsedSet = useMemo(
    () =>
      resolveCollapsedSectionSet(
        collapsibleSectionIds,
        prefs.collapsedGroups,
        prefs.collapsedByDefault,
      ),
    [collapsibleSectionIds, prefs.collapsedByDefault, prefs.collapsedGroups],
  );

  const anySectionExpanded = useMemo(
    () => collapsibleSectionIds.some((id) => !collapsedSet.has(id)),
    [collapsedSet, collapsibleSectionIds],
  );

  const handleToggleAllSections = useCallback(() => {
    if (collapsibleSectionIds.length === 0) {
      return;
    }
    updatePrefs((prev) => ({
      collapsedGroups: computeToggleAllSectionsStoredIds({
        sectionIds: collapsibleSectionIds,
        storedGroupIds: prev.collapsedGroups,
        collapsedByDefault: prev.collapsedByDefault,
        collapseAll: anySectionExpanded,
      }),
    }));
  }, [anySectionExpanded, collapsibleSectionIds, updatePrefs]);

  const resolveSectionTitle = useCallback(
    (sec: SidebarGroupSection): string => {
      switch (sec.kind) {
        case "pinned":
          return t("sidebarView.groupPinned");
        case "mine":
          return t("sidebarView.groupMineTitle", { name: sec.title });
        case "team":
          return sec.teamId ? t("sidebarView.groupTeamTitle", { team: sec.teamId }) : sec.title;
        case "member":
          return t("sidebarView.groupMemberTitle", { name: sec.title });
        case "unclaimed":
          return t("sidebarView.groupUnclaimed");
        case "bot":
          return t("sidebarView.groupBot");
        case "dispatched_bot":
          if (sec.botId === SIDEBAR_BOT_SYSTEM_KEY || sec.id === `bot:${SIDEBAR_BOT_SYSTEM_KEY}`) {
            return t("sidebarView.groupBot");
          }
          return sec.botDeleted
            ? t("sidebarView.groupBotDeletedSuffix", { name: sec.title })
            : sec.title;
        case "manual_no_bot":
          return t("sidebarView.groupBotManual");
        case "external_host":
          return t("sidebarView.groupExternalHost");
        case "host":
          return sec.title;
        case "pr":
          if (sec.prGroup === "open") return t("sidebarView.prGroupOpen");
          if (sec.prGroup === "draft") return t("sidebarView.prGroupDraft");
          if (sec.prGroup === "merged") return t("sidebarView.prGroupMerged");
          if (sec.prGroup === "closed") return t("sidebarView.prGroupClosed");
          return t("sidebarView.prGroupNone");
        case "flat":
          return t("sidebarView.groupFlat");
        case "project":
          return sec.id === "project:Uncategorized"
            ? t("sidebarView.groupUncategorized")
            : sec.title;
        case "status":
          if (sec.id === "status:waiting_permission") {
            return t("sidebarView.statusWaitingPermission");
          }
          if (sec.id === "status:needs_input") return t("sidebarView.statusNeedsInput");
          if (sec.id === "status:error") return t("sidebarView.statusError");
          if (sec.id === "status:unread") return t("sidebarView.statusUnread");
          if (sec.id === "status:running") return t("sidebarView.statusRunning");
          return t("sidebarView.statusIdle");
        case "label":
          return sec.labelKey === "__unlabelled__" ? t("sidebarView.groupUnlabelled") : sec.title;
        default:
          return sec.title;
      }
    },
    [t],
  );

  const handleOpenSettings = useCallback(() => {
    closeAllMenus();
    primaryHostEntry?.openSettingsScreen();
  }, [closeAllMenus, primaryHostEntry]);

  const handleOpenUsageToolbar = useCallback(() => {
    closeAllMenus();
    primaryHostEntry?.openUsageScreen({
      tab: perspectiveActionableCount > 0 ? "triage" : "ledger",
    });
  }, [closeAllMenus, perspectiveActionableCount, primaryHostEntry]);

  const handleToolbarBack = useCallback(() => {
    closeAllMenus();
    handleHistoryBack();
  }, [closeAllMenus, handleHistoryBack]);

  const handleToolbarForward = useCallback(() => {
    closeAllMenus();
    handleHistoryForward();
  }, [closeAllMenus, handleHistoryForward]);

  const handleToolbarToggleAllSections = useCallback(() => {
    closeAllMenus();
    handleToggleAllSections();
  }, [closeAllMenus, handleToggleAllSections]);

  const handleOpenUsageForMember = useCallback(
    (sec: SidebarGroupSection) => {
      closeAllMenus();
      const params: Record<string, string> = {
        tab: "ledger",
        range: "today",
        ...(sec.ownerId ? { memberId: sec.ownerId } : {}),
      };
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
      openWorkspaceWithHistory(navigation, {
        ...ref,
        label: item.title,
      });
      if (layout.compact) {
        dismiss();
      }
    },
    [closeAllMenus, dismiss, layout.compact, navigation, workspaceRefsByKey],
  );

  const handleNewWorkspaceForProject = useCallback(
    (projectRef: ProjectRef) => {
      closeAllMenus();
      if (actingMemberId) {
        setDefaultMemberId(actingMemberId);
      }
      navigation.openProject(projectRef);
      if (layout.compact) {
        dismiss();
      }
    },
    [actingMemberId, closeAllMenus, dismiss, layout.compact, navigation],
  );

  const resolveProjectRefForBucket = useCallback(
    (proj: SidebarProjectBucket): ProjectRef | null => {
      const existing = projectRefsByKey.get(proj.projectKey);
      if (existing) {
        return existing;
      }
      if (!proj.projectId) {
        return null;
      }
      return {
        kind: "project",
        key: proj.projectKey,
        hostId: proj.hostId,
        id: proj.projectId,
      };
    },
    [projectRefsByKey],
  );

  const primaryHostId = primaryHostEntry?.hostId ?? null;
  const resolveProjectRefForSection = useCallback(
    (sec: SidebarGroupSection): ProjectRef | null => {
      if (sec.kind !== "project" || sec.id === "project:Uncategorized") {
        return null;
      }
      let picked: SidebarWorkspaceItem | null = null;
      for (const item of sec.items) {
        if (!item.projectId) {
          continue;
        }
        if (item.key === activeWorkspaceKey) {
          picked = item;
          break;
        }
        const pickedIsPrimary = Boolean(primaryHostId && picked?.hostId === primaryHostId);
        if (
          !picked ||
          (primaryHostId && item.hostId === primaryHostId && !pickedIsPrimary) ||
          (!pickedIsPrimary && localHostIds.has(item.hostId) && !localHostIds.has(picked.hostId))
        ) {
          picked = item;
        }
      }
      if (!picked?.projectId) {
        return null;
      }
      const refKey = makeWorkspaceKey(picked.hostId, picked.projectId);
      return (
        projectRefsByKey.get(refKey) ?? {
          kind: "project",
          key: refKey,
          hostId: picked.hostId,
          id: picked.projectId,
        }
      );
    },
    [activeWorkspaceKey, localHostIds, primaryHostId, projectRefsByKey],
  );

  // Jump-to-row pills: the active workspace and the most recently active ("Latest") one
  const scrollListRef = useRef<ScrollableNode | null>(null);
  const lastScrollYRef = useRef(0);
  const pendingJumpTargetRef = useRef<"active" | "latest" | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());

  const activeSection = useMemo(
    () =>
      activeWorkspaceKey
        ? (sections.find((sec) => sec.items.some((it) => it.key === activeWorkspaceKey)) ?? null)
        : null,
    [activeWorkspaceKey, sections],
  );

  const activeListed = activeSection !== null;
  const activeProjectAncestors = useMemo(
    () =>
      prefs.groupBy === "project" && projectTree
        ? resolveWorkspaceAncestorCollapseIds(projectTree, activeWorkspaceKey)
        : [],
    [activeWorkspaceKey, prefs.groupBy, projectTree],
  );
  const isActiveSectionCollapsed = Boolean(
    activeSection &&
    (prefs.groupBy !== "none" || hasPinnedSection) &&
    !isSearchOrFilterActive &&
    (prefs.groupBy === "project" && activeSection.kind !== "pinned"
      ? activeProjectAncestors.some((id) => collapsedSet.has(id))
      : collapsedSet.has(activeSection.id)),
  );

  const latestSectionItem = useMemo(
    () =>
      findLatestSectionItem(sections, activeWorkspaceKey, {
        timestampOf: (it) =>
          prefs.sortBy === "recent" ? resolveWorkspaceInteractionAtMs(it) : it.lastActivityAtMs,
      }),
    [activeWorkspaceKey, prefs.sortBy, sections],
  );
  const latestSection = useMemo(
    () =>
      latestSectionItem
        ? (sections.find((sec) => sec.id === latestSectionItem.sectionId) ?? null)
        : null,
    [latestSectionItem, sections],
  );
  const latestProjectAncestors = useMemo(
    () =>
      prefs.groupBy === "project" && projectTree && latestSectionItem
        ? resolveWorkspaceAncestorCollapseIds(projectTree, latestSectionItem.key)
        : [],
    [latestSectionItem, prefs.groupBy, projectTree],
  );
  const isLatestSectionCollapsed = Boolean(
    latestSection &&
    (prefs.groupBy !== "none" || hasPinnedSection) &&
    !isSearchOrFilterActive &&
    (prefs.groupBy === "project" && latestSection.kind !== "pinned"
      ? latestProjectAncestors.some((id) => collapsedSet.has(id))
      : collapsedSet.has(latestSection.id)),
  );

  const activeJumpSectionId = activeSection?.id ?? null;
  const activeJumpFallback = useMemo(
    () => ({
      rowHeight: estimatedRowHeight,
      getViewportHeight: () => viewportStore.getViewportHeight(),
      getEstimatedOffsetY: () => {
        if (!activeWorkspaceKey || !activeJumpSectionId) {
          return null;
        }
        const pos = rowPositionMapRef.current.get(
          `${activeJumpSectionId}\u0000${activeWorkspaceKey}`,
        );
        if (!pos) {
          return null;
        }
        return viewportStore.getRowEstimatedContentY(
          pos.layoutNodeId,
          pos.sectionId,
          pos.rowIndex,
          estimatedRowHeight,
        );
      },
    }),
    [activeJumpSectionId, activeWorkspaceKey, estimatedRowHeight, viewportStore],
  );

  const latestJumpKey = latestSectionItem?.key ?? null;
  const latestJumpSectionId = latestSection?.id ?? null;
  const latestJumpFallback = useMemo(
    () => ({
      rowHeight: estimatedRowHeight,
      getViewportHeight: () => viewportStore.getViewportHeight(),
      getEstimatedOffsetY: () => {
        if (!latestJumpKey || !latestJumpSectionId) {
          return null;
        }
        const pos = rowPositionMapRef.current.get(`${latestJumpSectionId}\u0000${latestJumpKey}`);
        if (!pos) {
          return null;
        }
        return viewportStore.getRowEstimatedContentY(
          pos.layoutNodeId,
          pos.sectionId,
          pos.rowIndex,
          estimatedRowHeight,
        );
      },
    }),
    [estimatedRowHeight, latestJumpKey, latestJumpSectionId, viewportStore],
  );

  const activeJump = useJumpToRow(
    scrollListRef,
    activeListed && !isActiveSectionCollapsed,
    activeWorkspaceKey,
    activeJumpFallback,
  );
  const latestJump = useJumpToRow(
    scrollListRef,
    latestSectionItem !== null && latestSection !== null && !isLatestSectionCollapsed,
    latestSectionItem?.key ?? null,
    latestJumpFallback,
  );

  const sectionCapFor = useCallback(
    (section: SidebarGroupSection): number =>
      isSearchOrFilterActive || expandedGroups.has(section.id) ? 0 : prefs.sectionRowLimit,
    [expandedGroups, isSearchOrFilterActive, prefs.sectionRowLimit],
  );

  const handleShowMore = useCallback((sectionId: string) => {
    setExpandedGroups((prev) => {
      if (prev.has(sectionId)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(sectionId);
      return next;
    });
  }, []);

  const activeJumpRef = useRef(activeJump.jump);
  activeJumpRef.current = activeJump.jump;
  const latestJumpRef = useRef(latestJump.jump);
  latestJumpRef.current = latestJump.jump;

  useEffect(() => {
    const target = pendingJumpTargetRef.current;
    if (target === null) {
      return;
    }
    if (target === "active" ? isActiveSectionCollapsed : isLatestSectionCollapsed) {
      return;
    }
    pendingJumpTargetRef.current = null;
    const timer = setTimeout(() => {
      (target === "active" ? activeJumpRef : latestJumpRef).current();
    }, EXPAND_SCROLL_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [isActiveSectionCollapsed, isLatestSectionCollapsed]);

  const handleJumpToActive = useCallback(() => {
    if (!activeSection) return;
    if (isActiveSectionCollapsed) {
      pendingJumpTargetRef.current = "active";
      if (prefs.groupBy === "project" && activeProjectAncestors.length > 0) {
        updatePrefs((prev) => ({
          collapsedGroups: setSectionIdsCollapsed({
            sectionIds: activeProjectAncestors,
            storedGroupIds: prev.collapsedGroups,
            collapsedByDefault: prev.collapsedByDefault,
            shouldCollapse: false,
          }),
        }));
      } else {
        toggleCollapsedGroup(activeSection.id);
      }
      return;
    }
    activeJump.jump();
  }, [
    activeJump,
    activeProjectAncestors,
    activeSection,
    isActiveSectionCollapsed,
    prefs.groupBy,
    updatePrefs,
  ]);

  const handleJumpToLatest = useCallback(() => {
    if (latestSection && isLatestSectionCollapsed) {
      pendingJumpTargetRef.current = "latest";
      if (prefs.groupBy === "project" && latestProjectAncestors.length > 0) {
        updatePrefs((prev) => ({
          collapsedGroups: setSectionIdsCollapsed({
            sectionIds: latestProjectAncestors,
            storedGroupIds: prev.collapsedGroups,
            collapsedByDefault: prev.collapsedByDefault,
            shouldCollapse: false,
          }),
        }));
      } else {
        toggleCollapsedGroup(latestSection.id);
      }
      return;
    }
    latestJump.jump();
  }, [
    isLatestSectionCollapsed,
    latestJump,
    latestProjectAncestors,
    latestSection,
    prefs.groupBy,
    updatePrefs,
  ]);

  const setActiveRowNode = activeJump.setRow;
  const setLatestRowNode = latestJump.setRow;

  const showActivePill =
    activeListed && (isActiveSectionCollapsed || activeJump.offscreen !== null);
  const showLatestPill = !showActivePill && latestJump.offscreen !== null;

  const groupByOptions: readonly { value: SidebarGroupBy; label: string }[] = useMemo(
    () => [
      { value: "owner", label: t("sidebarView.groupOwner") },
      { value: "bot", label: t("sidebarView.groupByBot") },
      { value: "host", label: t("sidebarView.groupHost") },
      { value: "project", label: t("sidebarView.groupProject") },
      { value: "pr", label: t("sidebarView.groupPr") },
      { value: "status", label: t("sidebarView.groupStatus") },
      { value: "label", label: t("sidebarView.groupByLabel") },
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

  const sortDirectionOptions: readonly { value: SidebarSortDirection; label: string }[] = useMemo(
    () =>
      prefs.sortBy === "name"
        ? [
            { value: "asc", label: t("sidebarView.sortDirectionAZ") },
            { value: "desc", label: t("sidebarView.sortDirectionZA") },
          ]
        : [
            { value: "asc", label: t("sidebarView.sortDirectionNewestFirst") },
            { value: "desc", label: t("sidebarView.sortDirectionOldestFirst") },
          ],
    [prefs.sortBy, t],
  );

  const densityOptions: readonly { value: SidebarDensityMode; label: string }[] = useMemo(
    () => [
      { value: "compact", label: t("sidebarView.densityCompact") },
      { value: "standard", label: t("sidebarView.densityStandard") },
      { value: "custom", label: t("sidebarView.densityCustom") },
    ],
    [t],
  );

  const labelLimitOptions: readonly { value: SidebarLabelLimit; label: string }[] = useMemo(
    () => [
      { value: "1", label: "1" },
      { value: "2", label: "2" },
      { value: "3", label: "3" },
      { value: "all", label: t("sidebarView.labelLimitAll") },
    ],
    [t],
  );

  const openTopWorkspaceOptions: readonly { value: SidebarOpenTopWorkspaceOn; label: string }[] =
    useMemo(
      () => [
        { value: "off", label: t("sidebarView.openTopWorkspaceOff") },
        { value: "single", label: t("sidebarView.openTopWorkspaceSingle") },
      ],
      [t],
    );

  const sectionRowLimitOptions: readonly { value: number; label: string }[] = useMemo(() => {
    const presets = [3, 5, SIDEBAR_SECTION_ROW_LIMIT_DEFAULT, 10, 15];
    if (prefs.sectionRowLimit > 0 && !presets.includes(prefs.sectionRowLimit)) {
      presets.push(prefs.sectionRowLimit);
      presets.sort((a, b) => a - b);
    }
    return [
      { value: 0, label: t("sidebarView.sectionRowsAll") },
      ...presets.map((value) => ({ value, label: String(value) })),
    ];
  }, [prefs.sectionRowLimit, t]);

  const sectionAgeLimitOptions: readonly { value: number; label: string }[] = useMemo(() => {
    const presets = [7, 14, 30, 90];
    if (prefs.sectionAgeLimitDays > 0 && !presets.includes(prefs.sectionAgeLimitDays)) {
      presets.push(prefs.sectionAgeLimitDays);
      presets.sort((a, b) => a - b);
    }
    return [
      { value: SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT, label: t("sidebarView.sectionAgeAll") },
      ...presets.map((days) => ({
        value: days,
        label: t("sidebarView.sectionAgeDays", { days }),
      })),
    ];
  }, [prefs.sectionAgeLimitDays, t]);

  const alwaysVisibleSectionKeys = useMemo(() => {
    const keys = new Set<string>(prefs.pinnedKeys);
    if (activeWorkspaceKey) {
      keys.add(activeWorkspaceKey);
    }
    return keys;
  }, [activeWorkspaceKey, prefs.pinnedKeys]);

  const textSizeOptions: readonly { value: SidebarTextSize; label: string }[] = useMemo(
    () => [
      { value: "compact", label: t("sidebarView.densityAxisCompact") },
      { value: "standard", label: t("sidebarView.densityAxisStandard") },
      { value: "large", label: t("sidebarView.densityAxisLarge") },
    ],
    [t],
  );

  const rowHeightOptions: readonly { value: SidebarRowHeight; label: string }[] = useMemo(
    () => [
      { value: "compact", label: t("sidebarView.densityAxisCompact") },
      { value: "standard", label: t("sidebarView.densityAxisStandard") },
      { value: "comfortable", label: t("sidebarView.densityAxisComfortable") },
    ],
    [t],
  );

  const indentationOptions: readonly { value: SidebarIndentation; label: string }[] = useMemo(
    () => [
      { value: "compact", label: t("sidebarView.densityAxisTight") },
      { value: "standard", label: t("sidebarView.densityAxisStandard") },
      { value: "wide", label: t("sidebarView.densityAxisWide") },
    ],
    [t],
  );

  const fieldPlacementOptions: ReadonlyArray<{
    key: SidebarFieldPlacementKey;
    label: string;
  }> = useMemo(
    () => [
      { key: "projectBranch", label: t("settings.customFieldProjectBranch") },
      { key: "host", label: t("sidebarView.fieldHostBadge") },
      { key: "owner", label: t("sidebarView.fieldOwnerBadge") },
      { key: "urgency", label: t("sidebarView.fieldUrgencyBadge") },
      { key: "guardSetup", label: t("settings.customFieldSetupStatus") },
      { key: "labels", label: t("settings.customFieldLabels") },
      { key: "prLinks", label: t("sidebarView.fieldPrLinks") },
      { key: "linkedIssues", label: t("settings.customFieldLinkedIssues") },
      { key: "ports", label: t("settings.customFieldPorts") },
      { key: "modelAndMode", label: t("settings.customFieldModelAndMode") },
      { key: "diffStat", label: t("settings.customFieldDiffStat") },
      { key: "backgroundWork", label: t("settings.customFieldBackgroundWork") },
      { key: "note", label: t("settings.customFieldNote") },
      { key: "resultSummary", label: t("settings.customFieldResultSummary") },
    ],
    [t],
  );

  const placementChoices: readonly { value: SidebarFieldPlacement; label: string }[] = useMemo(
    () => [
      { value: "line2", label: t("sidebarView.placementLine2") },
      { value: "line3", label: t("sidebarView.placementLine3") },
      { value: "hidden", label: t("sidebarView.placementHidden") },
    ],
    [t],
  );

  const customFieldToggleOptions: ReadonlyArray<{
    key: keyof SidebarCustomFields;
    label: string;
  }> = useMemo(
    () => [
      { key: "showProgressAndElapsed", label: t("settings.customFieldProgressElapsed") },
      { key: "showPrConflict", label: t("settings.customFieldPrConflict") },
    ],
    [t],
  );

  const handleSetFieldPlacement = useCallback(
    (fieldKey: SidebarFieldPlacementKey, nextPlacement: SidebarFieldPlacement) => {
      const linkedCustomKey = FIELD_PLACEMENT_TO_CUSTOM_FIELD[fieldKey];
      updatePrefs((prev) => ({
        densityMode: "custom",
        densityModeUserSet: true,
        fieldPlacements: {
          ...prev.fieldPlacements,
          [fieldKey]: nextPlacement,
        },
        ...(linkedCustomKey
          ? {
              customFields: {
                ...prev.customFields,
                [linkedCustomKey]: nextPlacement !== "hidden",
              },
            }
          : {}),
      }));
    },
    [updatePrefs],
  );

  const currentGroupLabel =
    groupByOptions.find((o) => o.value === prefs.groupBy)?.label ?? t("sidebarView.groupOwner");
  const currentSortLabel =
    sortByOptions.find((o) => o.value === prefs.sortBy)?.label ?? t("sidebarView.sortRecent");

  const filterCapsules: readonly {
    id: SidebarQuickFilter;
    icon: string;
    label: string;
    count: number;
    warnWhenNonZero?: boolean;
    mono?: boolean;
  }[] = useMemo(
    () => [
      { id: "all", icon: "Layers", label: t("sidebarView.filterAll"), count: filterCounts.all },
      {
        id: "mine",
        icon: "UserCheck",
        label: t("sidebarView.filterMine"),
        count: filterCounts.mine,
      },
      {
        id: "unclaimed",
        icon: "AlertTriangle",
        label: t("sidebarView.filterUnclaimed"),
        count: filterCounts.unclaimed,
        warnWhenNonZero: true,
      },
      {
        id: "attention",
        icon: "CircleAlert",
        label: t("sidebarView.filterAttention"),
        count: filterCounts.attention,
        warnWhenNonZero: true,
      },
      {
        id: "bot",
        icon: "Bot",
        label: t("sidebarView.filterBot"),
        count: filterCounts.bot,
      },
    ],
    [filterCounts, t],
  );

  const primaryFilters = useMemo(
    () => filterCapsules.filter((cap) => cap.id === "all" || cap.id === "mine"),
    [filterCapsules],
  );

  const activeSecondaryFilter = useMemo(
    () =>
      quickFilter === "all" || quickFilter === "mine"
        ? null
        : (filterCapsules.find((cap) => cap.id === quickFilter) ?? null),
    [filterCapsules, quickFilter],
  );

  const defaultDensityForDevice: SidebarDensityMode = isCompactOrTouch ? "compact" : "standard";
  const hasCustomViewOptions =
    prefs.groupBy !== "owner" ||
    prefs.sortBy !== "recent" ||
    prefs.sortDirection !== "asc" ||
    prefs.manualOrder ||
    Object.keys(prefs.sectionOrder).length > 0 ||
    effectiveDensityMode !== defaultDensityForDevice ||
    prefs.textSize !== "standard" ||
    prefs.rowHeight !== "standard" ||
    prefs.indentation !== "standard" ||
    (Platform.OS === "web" && !prefs.stickyHeaders) ||
    prefs.collapsedByDefault ||
    prefs.openTopWorkspaceOn !== "off" ||
    prefs.sectionAgeLimitDays !== SIDEBAR_SECTION_AGE_LIMIT_DAYS_DEFAULT;

  const handleSelectQuickFilter = useCallback(
    (nextFilter: SidebarQuickFilter) => {
      if (nextFilter === "mine" && !actingMemberId) {
        pendingMineAfterPickRef.current = true;
        setOpenDropdown("perspective");
        toast.show(t("sidebarView.selectPerspectivePrompt"), { variant: "info" });
        return;
      }
      pendingMineAfterPickRef.current = false;
      userExplicitQuickFilterRef.current = true;
      setActiveSavedViewId(null);
      setQuickFilter((prev) => (prev === nextFilter && nextFilter !== "all" ? "all" : nextFilter));
    },
    [actingMemberId, t, toast],
  );

  const handleSelectPerspective = useCallback(
    (memberId: string | null) => {
      setActingMemberId(memberId);
      closeAllMenus();
      const pendingMine = pendingMineAfterPickRef.current;
      pendingMineAfterPickRef.current = false;
      const nextFilter = resolveQuickFilterOnPerspectiveChange(quickFilter, memberId, pendingMine);
      if (nextFilter !== quickFilter) {
        setQuickFilter(nextFilter);
      }
      if (!memberId) {
        userExplicitQuickFilterRef.current = false;
      }
    },
    [closeAllMenus, quickFilter, setActingMemberId],
  );

  const handleApplySavedView = useCallback(
    (view: SavedSidebarView) => {
      userExplicitQuickFilterRef.current = true;
      setActiveSavedViewId(view.id);
      const nextQuery = view.query ?? "";
      setSearchQuery(nextQuery);
      if (nextQuery.trim().length > 0) {
        setSearchOpen(true);
      }
      if (view.quickFilter) {
        if (view.quickFilter === "mine" && !actingMemberId) {
          setQuickFilter("all");
        } else {
          setQuickFilter(view.quickFilter);
        }
      } else {
        setQuickFilter("all");
      }
      setFacetFilters({
        statuses: [...view.facets.statuses],
        hostIds: [...view.facets.hostIds],
        projectKeys: [...view.facets.projectKeys],
        labels: [...view.facets.labels],
        prStates: [...view.facets.prStates],
        botIds: [...(view.facets.botIds ?? [])],
      });
      if (view.groupBy) {
        updatePrefs({ groupBy: view.groupBy });
      }
      setOpenDropdown(null);
    },
    [actingMemberId, updatePrefs],
  );

  const handleClearSavedView = useCallback(() => {
    userExplicitQuickFilterRef.current = true;
    setActiveSavedViewId(null);
    setQuickFilter("all");
    setFacetFilters(EMPTY_SIDEBAR_FACET_FILTERS);
  }, []);

  const handleClearAllFilters = useCallback(() => {
    userExplicitQuickFilterRef.current = true;
    setActiveSavedViewId(null);
    setQuickFilter("all");
    setFacetFilters(EMPTY_SIDEBAR_FACET_FILTERS);
    setSearchQuery("");
    setSearchOpen(false);
  }, []);

  const handleRemoveSingleFacetChip = useCallback(
    (dimension: keyof SidebarFacetFilters, rawValue: string) => {
      setActiveSavedViewId(null);
      setFacetFilters((prev) => ({
        ...prev,
        [dimension]: prev[dimension].filter((val) => val !== rawValue),
      }));
    },
    [],
  );

  const handleShippedArchivePrompt = useCallback(
    (candidate: MergedPullRequestPromptCandidate) => {
      const liveItem = itemsByKey.get(candidate.item.key) ?? candidate.item;
      const classification = classifyBatchArchiveCandidate(liveItem, actingMemberId);
      if (classification.tier === "forbidden") {
        toast.show(t("sidebarRow.batchForbiddenRunningHint"), { variant: "warning" });
        return;
      }
      if (classification.tier === "risky_manual") {
        dismissMergedPrPrompt(candidate.dismissKey);
        setBatchMode(true);
        setBatchSelectedKeys([liveItem.key]);
        return;
      }
      try {
        const client = getPaseoClient(liveItem.hostId);
        void client.workspaces.archive(liveItem.workspaceId).then(
          (res) => {
            const check = verifyWorkspaceArchiveResult(res);
            if (check.ok) {
              dismissMergedPrPrompt(candidate.dismissKey);
              toast.show(t("sidebarRow.toastArchived"), { variant: "success" });
            } else {
              toast.error(t("sidebarRow.toastArchiveFailed", { error: check.error }));
            }
          },
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            toast.error(t("sidebarRow.toastArchiveFailed", { error: msg }));
          },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(t("sidebarRow.toastArchiveFailed", { error: msg }));
      }
    },
    [actingMemberId, itemsByKey, t, toast],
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

  const handleOpenHandoffForItem = useCallback(
    (item: SidebarWorkspaceItem) => {
      closeAllMenus();
      const ref = workspaceRefsByKey.get(item.key);
      if (ref) {
        openWorkspaceWithHistory(navigation, {
          ...ref,
          label: item.title,
        });
      }
      openHostHandoffPanel(item.hostId, item.workspaceId);
      if (layout.compact) {
        dismiss();
      }
    },
    [closeAllMenus, dismiss, layout.compact, navigation, workspaceRefsByKey],
  );

  const activeSectionId = activeSection?.id ?? null;
  const latestSectionId = latestSection?.id ?? null;

  const cappedSectionsById = useMemo(() => {
    const map = new Map<
      string,
      { visible: readonly SidebarWorkspaceItem[]; hiddenCount: number }
    >();
    for (const sec of sections) {
      const cap = sectionCapFor(sec);
      const applyAgeLimit =
        !isSearchOrFilterActive && !expandedGroups.has(sec.id) && prefs.sectionAgeLimitDays > 0;
      const capped = capSectionItems(sec.items, cap, {
        ageLimitDays: applyAgeLimit ? prefs.sectionAgeLimitDays : 0,
        alwaysVisibleKeys: alwaysVisibleSectionKeys,
        keyOf: (it) => it.key,
        activityMsOf: (it) => it.lastActivityAtMs,
      });
      map.set(sec.id, { visible: capped.visible, hiddenCount: capped.hiddenCount });
    }
    return map;
  }, [
    alwaysVisibleSectionKeys,
    expandedGroups,
    isSearchOrFilterActive,
    prefs.sectionAgeLimitDays,
    sectionCapFor,
    sections,
  ]);

  useEffect(() => {
    if (!touchReorderTarget) return;
    if (batchMode) {
      setTouchReorderTarget(null);
      return;
    }
    const sec = sections.find((s) => s.id === touchReorderTarget.sectionId);
    if (!sec || (sec.kind !== "pinned" && !prefs.manualOrder)) {
      setTouchReorderTarget(null);
      return;
    }
    const visible = cappedSectionsById.get(sec.id)?.visible ?? sec.items;
    if (visible.length <= 1 || !visible.some((it) => it.key === touchReorderTarget.key)) {
      setTouchReorderTarget(null);
    }
  }, [batchMode, cappedSectionsById, prefs.manualOrder, sections, touchReorderTarget]);

  const applySectionReorder = useCallback(
    (sectionId: string, fromKey: string, toKey: string, position?: "before" | "after") => {
      const sec = sections.find((s) => s.id === sectionId);
      if (!sec || fromKey === toKey) return;
      const visible = cappedSectionsById.get(sectionId)?.visible ?? sec.items;
      const visibleKeys = visible.map((it) => it.key);
      const allKeys = sec.items.map((it) => it.key);
      if (sec.kind === "pinned") {
        reorderPinnedWorkspaces({
          allPinnedKeys: allKeys,
          visibleKeys,
          fromKey,
          toKey,
          position,
        });
      } else {
        reorderSectionWorkspaces({
          sectionId,
          allSectionKeys: allKeys,
          visibleKeys,
          fromKey,
          toKey,
          position,
        });
      }
    },
    [cappedSectionsById, sections],
  );

  const handleMoveUp = useCallback(
    (sectionId: string, key: string) => {
      const sec = sections.find((s) => s.id === sectionId);
      if (!sec) return;
      const visible = cappedSectionsById.get(sectionId)?.visible ?? sec.items;
      const idx = visible.findIndex((it) => it.key === key);
      if (idx <= 0) return;
      const prevKey = visible[idx - 1]?.key;
      if (prevKey) {
        applySectionReorder(sectionId, key, prevKey, "before");
      }
    },
    [applySectionReorder, cappedSectionsById, sections],
  );

  const handleMoveDown = useCallback(
    (sectionId: string, key: string) => {
      const sec = sections.find((s) => s.id === sectionId);
      if (!sec) return;
      const visible = cappedSectionsById.get(sectionId)?.visible ?? sec.items;
      const idx = visible.findIndex((it) => it.key === key);
      if (idx === -1 || idx >= visible.length - 1) return;
      const nextKey = visible[idx + 1]?.key;
      if (nextKey) {
        applySectionReorder(sectionId, key, nextKey, "after");
      }
    },
    [applySectionReorder, cappedSectionsById, sections],
  );

  const handleToggleTouchReorder = useCallback((sectionId: string, key: string) => {
    setTouchReorderTarget((prev) =>
      prev && prev.sectionId === sectionId && prev.key === key ? null : { sectionId, key },
    );
  }, []);

  const handleTouchReorderMoveTo = useCallback(
    (sectionId: string, targetKey: string) => {
      if (!touchReorderTarget || touchReorderTarget.sectionId !== sectionId) {
        return;
      }
      if (touchReorderTarget.key !== targetKey) {
        applySectionReorder(sectionId, touchReorderTarget.key, targetKey);
      }
      setTouchReorderTarget(null);
    },
    [applySectionReorder, touchReorderTarget],
  );

  const virtualizationEnabled = filteredItems.length > VIRTUALIZATION_THRESHOLD_ROWS;

  const renderSectionRowList = useCallback(
    (
      sectionId: string,
      hideOwnerInRow: boolean,
      totalItemsCount: number,
      visibleItems: readonly SidebarWorkspaceItem[],
      emptyPlaceholder: boolean,
      sectionKind?: SidebarGroupSection["kind"],
      estimatedTopY = 0,
    ) => {
      if (visibleItems.length === 0) {
        if (!emptyPlaceholder || totalItemsCount > 0) {
          return null;
        }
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
      const rowActiveKey = sectionId === activeSectionId ? activeWorkspaceKey : null;
      const rowLatestKey = sectionId === latestSectionId ? latestSectionItem?.key : undefined;
      const sectionReorderEnabled =
        !batchMode && visibleItems.length > 1 && (sectionKind === "pinned" || prefs.manualOrder);
      const allowRowBodyReorderDrag =
        Platform.OS === "web" && prefs.manualOrder && sectionKind !== "pinned";
      const isTouchSectionActive = touchReorderTarget?.sectionId === sectionId;

      let pinnedKey: string | null = null;
      if (activeDrag) {
        pinnedKey = activeDrag.key;
      } else if (touchReorderTarget?.sectionId === sectionId) {
        pinnedKey = touchReorderTarget.key;
      } else if (activeRowMenuKey && activeRowMenuKey.startsWith(`${sectionId}\u0000`)) {
        pinnedKey = activeRowMenuKey.slice(sectionId.length + 1);
      }

      return (
        <VirtualizedSectionRows
          enabled={virtualizationEnabled}
          viewportStore={viewportStore}
          sectionId={sectionId}
          layoutNodeId={`rows:${sectionId}`}
          estimatedTopY={estimatedTopY}
          estimatedRowHeight={estimatedRowHeight}
          items={visibleItems}
          getKey={sidebarItemKey}
          pinnedKey={pinnedKey}
          renderRow={(wsItem, rowIndex, totalCount) => {
            const rowMenuKey = `${sectionId}\u0000${wsItem.key}`;
            const isRowMenuOpen = activeRowMenuKey === rowMenuKey;
            return (
              <SidebarWorkspaceRow
                key={wsItem.key}
                item={wsItem}
                groupBy={prefs.groupBy}
                sortBy={prefs.sortBy}
                sectionId={sectionId}
                active={wsItem.key === activeWorkspaceKey}
                isMenuOpen={isRowMenuOpen}
                actingMemberId={actingMemberId}
                hostMembers={membersByHost.get(wsItem.hostId) ?? EMPTY_HOST_MEMBERS}
                labelColorsForHost={labelColorsByHost.get(wsItem.hostId) ?? null}
                showHostBadge={connectedHostCount > 1}
                hideOwnerInRow={hideOwnerInRow}
                titleLines={prefs.titleLines}
                densityMode={effectiveDensityMode}
                textSize={prefs.textSize}
                rowHeight={prefs.rowHeight}
                indentation={prefs.indentation}
                customFields={prefs.customFields}
                fieldPlacements={prefs.fieldPlacements}
                labelLimit={prefs.labelLimit}
                batchSelectMode={batchMode}
                batchSelected={batchSelectedSet.has(wsItem.key)}
                onToggleBatchSelect={handleToggleBatchSelectKey}
                dragEnabled={isOwnerDragMode && wsItem.teamCollabEnabledOnHost}
                reorderEnabled={sectionReorderEnabled}
                allowRowBodyReorderDrag={allowRowBodyReorderDrag}
                isTouchReordering={isTouchSectionActive && touchReorderTarget?.key === wsItem.key}
                isTouchReorderActiveInSection={isTouchSectionActive}
                canMoveUp={rowIndex > 0}
                canMoveDown={rowIndex < totalCount - 1}
                onMoveUp={handleMoveUp}
                onMoveDown={handleMoveDown}
                onToggleTouchReorder={handleToggleTouchReorder}
                onTouchReorderMoveTo={handleTouchReorderMoveTo}
                onDropReorder={applySectionReorder}
                theme={theme}
                layout={layout}
                activeRowRef={resolveRowRef(
                  wsItem.key,
                  rowActiveKey,
                  rowLatestKey,
                  setActiveRowNode,
                  setLatestRowNode,
                )}
                menuRowRef={isRowMenuOpen ? setOpenMenuRowNode : undefined}
                scrollContainerRef={scrollListRef}
                rootContainerRef={rootNodeRef}
                topChromeHeight={topChromeHeight}
                rowMenuPortal={rowMenuPortal}
                floatingMenuRef={setFloatingRowMenuNode}
                menuKey={rowMenuKey}
                onToggleMenu={handleToggleRowMenu}
                onOpenWorkspace={handleOpenWorkspaceItem}
                onOpenHandoff={handleOpenHandoffForItem}
                onOpenSettings={handleOpenSettings}
              />
            );
          }}
        />
      );
    },
    [
      actingMemberId,
      activeDrag,
      activeRowMenuKey,
      activeSectionId,
      activeWorkspaceKey,
      applySectionReorder,
      batchMode,
      batchSelectedSet,
      connectedHostCount,
      effectiveDensityMode,
      estimatedRowHeight,
      handleMoveDown,
      handleMoveUp,
      handleOpenHandoffForItem,
      handleOpenSettings,
      handleOpenWorkspaceItem,
      handleToggleBatchSelectKey,
      handleToggleRowMenu,
      handleToggleTouchReorder,
      handleTouchReorderMoveTo,
      isOwnerDragMode,
      labelColorsByHost,
      latestSectionId,
      layout,
      latestSectionItem,
      membersByHost,
      prefs.customFields,
      prefs.fieldPlacements,
      prefs.groupBy,
      prefs.indentation,
      prefs.labelLimit,
      prefs.manualOrder,
      prefs.rowHeight,
      prefs.sortBy,
      prefs.textSize,
      prefs.titleLines,
      rowMenuPortal,
      setActiveRowNode,
      setFloatingRowMenuNode,
      setLatestRowNode,
      setOpenMenuRowNode,
      t,
      theme,
      topChromeHeight,
      touchReorderTarget,
      viewportStore,
      virtualizationEnabled,
    ],
  );

  const renderSectionRows = useCallback(
    (
      section: SidebarGroupSection,
      visibleItems: readonly SidebarWorkspaceItem[],
      estimatedTopY = 0,
    ) => {
      const hideOwnerInRow =
        prefs.groupBy === "owner" &&
        (section.kind === "mine" || section.kind === "member" || section.kind === "bot");
      return renderSectionRowList(
        section.id,
        hideOwnerInRow,
        section.items.length,
        visibleItems,
        true,
        section.kind,
        estimatedTopY,
      );
    },
    [prefs.groupBy, renderSectionRowList],
  );

  const handleOpenNewGroupModal = useCallback(
    (parentId: string | null = null, assignProjectKey: string | null = null) => {
      closeAllMenus();
      setGroupEditorState({ open: true, group: null, parentId, assignProjectKey });
    },
    [closeAllMenus],
  );

  const handleOpenEditGroupModal = useCallback(
    (group: Group) => {
      closeAllMenus();
      setGroupMenuId(null);
      setGroupEditorState({ open: true, group, parentId: group.parentId, assignProjectKey: null });
    },
    [closeAllMenus],
  );

  const handleCopyGlobalToPersonal = useCallback(async () => {
    if (!scopeMemberId || copyingGlobalGroups) {
      return;
    }
    setCopyingGlobalGroups(true);
    try {
      const ok = await copyGlobalToPersonal();
      if (ok) {
        toast.show(t("sidebarView.personalGroupsCopiedToast", { id: scopeMemberId }), {
          variant: "success",
        });
      } else {
        toast.error(t("sidebarView.personalGroupsCopyFailedToast"));
      }
    } catch {
      toast.error(t("sidebarView.personalGroupsCopyFailedToast"));
    } finally {
      setCopyingGlobalGroups(false);
    }
  }, [copyGlobalToPersonal, copyingGlobalGroups, scopeMemberId, t, toast]);

  const handleDismissCopyBanner = useCallback((memberKey: string) => {
    setDismissedCopyBannerMembers((prev) => {
      if (prev.has(memberKey)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(memberKey);
      return next;
    });
  }, []);

  const handleSetGroupProjectsCollapsed = useCallback(
    (collapseIds: readonly string[], shouldCollapse: boolean) => {
      if (collapseIds.length === 0) return;
      updatePrefs((prev) => ({
        collapsedGroups: setSectionIdsCollapsed({
          sectionIds: collapseIds,
          storedGroupIds: prev.collapsedGroups,
          collapsedByDefault: prev.collapsedByDefault,
          shouldCollapse,
        }),
      }));
    },
    [updatePrefs],
  );

  const handleMoveProjectStep = useCallback(
    (target: ProjectTarget, direction: -1 | 1) => {
      if (!projectTree) return;
      const locateSiblings = (): {
        groupId: string | null;
        siblingKeys: string[];
        index: number;
      } | null => {
        for (const top of projectTree.topGroups) {
          const directIdx = top.directProjects.findIndex((p) => p.projectKey === target.key);
          if (directIdx >= 0) {
            return {
              groupId: top.group.id,
              siblingKeys: top.directProjects.map((p) => p.projectKey),
              index: directIdx,
            };
          }
          for (const sub of top.subgroups) {
            const subIdx = sub.projects.findIndex((p) => p.projectKey === target.key);
            if (subIdx >= 0) {
              return {
                groupId: sub.group.id,
                siblingKeys: sub.projects.map((p) => p.projectKey),
                index: subIdx,
              };
            }
          }
        }
        const ungroupedIdx = projectTree.ungroupedProjects.findIndex(
          (p) => p.projectKey === target.key,
        );
        if (ungroupedIdx >= 0) {
          return {
            groupId: null,
            siblingKeys: projectTree.ungroupedProjects.map((p) => p.projectKey),
            index: ungroupedIdx,
          };
        }
        return null;
      };
      const located = locateSiblings();
      if (!located) return;
      const nextIndex = located.index + direction;
      if (nextIndex < 0 || nextIndex >= located.siblingKeys.length) return;
      void reorderProject(target.key, located.groupId, located.siblingKeys, nextIndex)
        .then((ok) => {
          if (!ok) {
            toast.error(t("sidebarView.projectOrderSaveFailed"));
          }
        })
        .catch(() => {
          toast.error(t("sidebarView.projectOrderSaveFailed"));
        });
    },
    [projectTree, reorderProject, t, toast],
  );

  const handleOpenProjectBatchArchive = useCallback(
    (target: ProjectTarget) => {
      if (!projectTree) return;
      const allProjects = [
        ...projectTree.topGroups.flatMap((top) => [
          ...top.directProjects,
          ...top.subgroups.flatMap((sub) => sub.projects),
        ]),
        ...projectTree.ungroupedProjects,
      ];
      const bucket = allProjects.find((p) => p.projectKey === target.key);
      const preselected = bucket
        ? bucket.items
            .filter(
              (item) =>
                !item.pinned &&
                item.key !== activeWorkspaceKey &&
                classifyBatchArchiveCandidate(item, actingMemberId).tier === "safe_clean_merged",
            )
            .map((item) => item.key)
        : [];
      setProjectMenuTarget(null);
      closeAllMenus();
      setBatchMode(true);
      setBatchSelectedKeys(preselected);
    },
    [actingMemberId, activeWorkspaceKey, closeAllMenus, projectTree],
  );

  const handleDropProjectOnGroup = useCallback(
    (payload: SidebarProjectDragPayload, targetGroupId: string | null) => {
      if (payload.sourceGroupId === targetGroupId) return;
      void moveProject(payload.projectKey, targetGroupId)
        .then((ok) => {
          if (!ok) {
            toast.error(t("sidebarView.projectOrderSaveFailed"));
          }
        })
        .catch(() => {
          toast.error(t("sidebarView.projectOrderSaveFailed"));
        });
    },
    [moveProject, t, toast],
  );

  const handleDropProjectOnProject = useCallback(
    (
      payload: SidebarProjectDragPayload,
      targetProject: SidebarProjectBucket,
      siblingKeys: readonly string[],
      targetIndex: number,
    ) => {
      if (payload.projectKey === targetProject.projectKey) return;
      void reorderProject(payload.projectKey, targetProject.groupId, siblingKeys, targetIndex)
        .then((ok) => {
          if (!ok) {
            toast.error(t("sidebarView.projectOrderSaveFailed"));
          }
        })
        .catch(() => {
          toast.error(t("sidebarView.projectOrderSaveFailed"));
        });
    },
    [reorderProject, t, toast],
  );

  const reorderableSectionIds = useMemo(
    () =>
      prefs.groupBy === "none" || prefs.groupBy === "project"
        ? []
        : baseSections.filter((sec) => sec.kind !== "pinned").map((sec) => sec.id),
    [baseSections, prefs.groupBy],
  );
  const hasCustomSectionOrder =
    prefs.groupBy !== "none" &&
    prefs.groupBy !== "project" &&
    (prefs.sectionOrder[prefs.groupBy]?.length ?? 0) > 0;
  const isSectionDragMode =
    Platform.OS === "web" &&
    !batchMode &&
    !isSearchOrFilterActive &&
    reorderableSectionIds.length > 1;

  const handleMoveSectionStep = useCallback(
    (sectionId: string, direction: -1 | 1) => {
      const idx = reorderableSectionIds.indexOf(sectionId);
      if (idx === -1) return;
      const targetId = reorderableSectionIds[idx + direction];
      if (!targetId) return;
      reorderSidebarSections({
        groupBy: prefs.groupBy,
        allSectionIds: reorderableSectionIds,
        fromId: sectionId,
        toId: targetId,
        position: direction < 0 ? "before" : "after",
      });
    },
    [prefs.groupBy, reorderableSectionIds],
  );

  const handleDropSectionOnSection = useCallback(
    (targetSectionId: string, fromSectionId: string, position: "before" | "after") => {
      if (fromSectionId === targetSectionId) return;
      reorderSidebarSections({
        groupBy: prefs.groupBy,
        allSectionIds: reorderableSectionIds,
        fromId: fromSectionId,
        toId: targetSectionId,
        position,
      });
    },
    [prefs.groupBy, reorderableSectionIds],
  );

  const renderProjectBucketBlock = useCallback(
    (
      proj: SidebarProjectBucket,
      siblingKeys: readonly string[],
      indexInSiblings: number,
      opts?: {
        indentLevel?: 0 | 1;
        showHeader?: boolean;
        parentLayoutId?: string;
        estimatedTopY?: number;
        onRegisterSection?: (
          sectionId: string,
          layoutNodeId: string,
          topY: number,
          visibleItems: readonly SidebarWorkspaceItem[],
          hasShowMore?: boolean,
        ) => void;
      },
    ) => {
      const indentLevel = opts?.indentLevel ?? 0;
      const showHeader = opts?.showHeader ?? true;
      const collapseId = projectCollapseId(proj.projectKey);
      const isCollapsed = showHeader && !isSearchOrFilterActive && collapsedSet.has(collapseId);
      const projectRef = resolveProjectRefForBucket(proj);
      const appearance = projectAppearance(proj.projectKey);
      const displayTitle =
        proj.projectKey === UNCATEGORIZED_PROJECT_KEY
          ? t("sidebarView.groupUncategorized")
          : proj.title;

      const cap =
        isSearchOrFilterActive || expandedGroups.has(collapseId) ? 0 : prefs.sectionRowLimit;
      const applyAgeLimit =
        !isSearchOrFilterActive && !expandedGroups.has(collapseId) && prefs.sectionAgeLimitDays > 0;
      const capped = capSectionItems(proj.items, cap, {
        ageLimitDays: applyAgeLimit ? prefs.sectionAgeLimitDays : 0,
        alwaysVisibleKeys: alwaysVisibleSectionKeys,
        keyOf: (it) => it.key,
        activityMsOf: (it) => it.lastActivityAtMs,
      });

      const baseTopY = opts?.estimatedTopY ?? 0;
      const rowsTopY = baseTopY + (showHeader ? ESTIMATED_HEADER_HEIGHT_PX : 0);
      const slotLayoutId = `projwrap:${collapseId}`;
      const rowsLayoutId = `rows:${collapseId}`;
      const parentLayoutId = opts?.parentLayoutId ?? null;
      if (!isCollapsed) {
        opts?.onRegisterSection?.(
          collapseId,
          rowsLayoutId,
          rowsTopY,
          capped.visible,
          capped.hiddenCount > 0,
        );
      }

      const topWorkspaceItem =
        prefs.openTopWorkspaceOn === "single" ? (proj.items[0] ?? null) : null;
      const headerNode = showHeader ? (
        <ProjectSectionHeaderBar
          project={proj}
          displayTitle={displayTitle}
          appearance={appearance}
          expanded={!isCollapsed}
          canCollapse={!isSearchOrFilterActive}
          indentLevel={indentLevel}
          showHostBadge={connectedHostCount > 1}
          dragEnabled={isProjectDragMode}
          isCompactOrTouch={isCompactOrTouch}
          isDark={isDark}
          headerFontSize={densityMetrics.sectionHeaderFontSize}
          mono={mono}
          theme={theme}
          onToggle={() => {
            closeAllMenus();
            toggleCollapsedGroup(collapseId);
          }}
          onOpenTopWorkspace={
            topWorkspaceItem ? () => handleOpenWorkspaceItem(topWorkspaceItem) : undefined
          }
          onNewWorkspace={projectRef ? () => handleNewWorkspaceForProject(projectRef) : undefined}
          onOpenMenu={() => {
            closeAllMenus();
            setProjectMenuTarget({
              key: proj.projectKey,
              title: displayTitle,
              ref: projectRef,
              fallbackPath: proj.items[0]?.cwd ?? null,
              workspaceCount: proj.items.length,
              canMoveUp: indexInSiblings > 0,
              canMoveDown: indexInSiblings < siblingKeys.length - 1,
            });
          }}
        />
      ) : null;

      return (
        <ProjectDropSlot
          key={collapseId}
          targetProject={proj}
          siblingKeys={siblingKeys}
          targetIndex={indexInSiblings}
          dropEnabled={isProjectDragMode}
          theme={theme}
          onDropProject={handleDropProjectOnProject}
          onLayout={(event) => {
            viewportStore.setLayoutNode(
              slotLayoutId,
              parentLayoutId,
              event.nativeEvent.layout.y,
              event.nativeEvent.layout.height,
            );
          }}
        >
          {headerNode}
          {!isCollapsed ? (
            <View
              onLayout={(event) => {
                viewportStore.setLayoutNode(
                  rowsLayoutId,
                  slotLayoutId,
                  event.nativeEvent.layout.y,
                  event.nativeEvent.layout.height,
                );
              }}
              style={[
                styles.sectionRowsStack,
                { paddingHorizontal: densityMetrics.sectionRowsPaddingHorizontal },
                indentLevel > 0 ? styles.nestedProjectRowsIndent : undefined,
              ]}
            >
              {renderSectionRowList(
                collapseId,
                false,
                proj.items.length,
                capped.visible,
                false,
                "project",
                rowsTopY,
              )}
              {capped.hiddenCount > 0 ? (
                <ShowMoreRow
                  hiddenCount={capped.hiddenCount}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => handleShowMore(collapseId)}
                />
              ) : null}
            </View>
          ) : null}
        </ProjectDropSlot>
      );
    },
    [
      alwaysVisibleSectionKeys,
      closeAllMenus,
      collapsedSet,
      connectedHostCount,
      densityMetrics.sectionHeaderFontSize,
      densityMetrics.sectionRowsPaddingHorizontal,
      expandedGroups,
      handleDropProjectOnProject,
      handleNewWorkspaceForProject,
      handleOpenWorkspaceItem,
      handleShowMore,
      isCompactOrTouch,
      isDark,
      isProjectDragMode,
      isSearchOrFilterActive,
      mono,
      prefs.openTopWorkspaceOn,
      prefs.sectionAgeLimitDays,
      prefs.sectionRowLimit,
      projectAppearance,
      renderSectionRowList,
      resolveProjectRefForBucket,
      t,
      theme,
      viewportStore,
    ],
  );

  const emptyStateView = useMemo(() => {
    const hasVisibleCustomGroups =
      prefs.groupBy === "project" &&
      !isSearchOrFilterActive &&
      Boolean(projectTree && projectTree.topGroups.length > 0);
    if (filteredItems.length > 0 || activeDrag !== null || hasVisibleCustomGroups) {
      return null;
    }
    const showReset = items.length > 0 && hasResettableFilter;
    return (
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
          {showReset ? t("sidebarView.emptyFilteredTitle") : t("sidebarView.emptyAllTitle")}
        </Text>
        <Text style={[styles.emptyStateHint, { color: theme.colors.foregroundMuted }]}>
          {showReset ? t("sidebarView.emptyFilteredHint") : t("sidebarView.emptyAllHint")}
        </Text>
        {showReset ? (
          <View style={styles.emptyStateActionRow}>
            <ActionButton
              label={t("sidebarView.resetFiltersAction")}
              variant="secondary"
              compactSize
              theme={theme}
              compactLayout={layout.compact}
              onPress={handleClearAllFilters}
            />
          </View>
        ) : null}
      </View>
    );
  }, [
    activeDrag,
    filteredItems.length,
    handleClearAllFilters,
    hasResettableFilter,
    isSearchOrFilterActive,
    items.length,
    layout.compact,
    prefs.groupBy,
    projectTree,
    t,
    theme,
  ]);

  const showPersonalGroupsCopyBanner =
    prefs.groupBy === "project" &&
    !isSearchOrFilterActive &&
    !batchMode &&
    scopeMemberId !== null &&
    !hasPersonalGroups &&
    hasGlobalGroups &&
    !dismissedCopyBannerMembers.has(scopeMemberId);

  const scrollEntries = useMemo(() => {
    const entries: Array<{
      key: string;
      sticky: boolean;
      zIndex: number;
      node: React.ReactNode;
    }> = [];
    const nextRowPositions = new Map<
      string,
      { layoutNodeId: string; sectionId: string; rowIndex: number }
    >();
    let cursorY = 0;

    const registerSection = (
      sectionId: string,
      layoutNodeId: string,
      topY: number,
      visibleItems: readonly SidebarWorkspaceItem[],
      hasShowMore = false,
    ) => {
      viewportStore.setEstimatedSection(
        layoutNodeId,
        topY,
        visibleItems.length,
        estimatedRowHeight,
      );
      for (let rowIdx = 0; rowIdx < visibleItems.length; rowIdx += 1) {
        nextRowPositions.set(`${sectionId}\u0000${visibleItems[rowIdx]!.key}`, {
          layoutNodeId,
          sectionId,
          rowIndex: rowIdx,
        });
      }
      cursorY =
        topY +
        visibleItems.length * estimatedRowHeight +
        (hasShowMore ? ESTIMATED_SHOW_MORE_HEIGHT_PX : 0);
    };

    if (prefs.groupBy === "project" && projectTree) {
      const { topGroups, ungroupedProjects } = projectTree;
      const pinnedSection = pinnedSplit?.pinnedSection ?? null;
      if (
        topGroups.length === 0 &&
        ungroupedProjects.length === 0 &&
        !pinnedSection &&
        emptyStateView
      ) {
        rowPositionMapRef.current = nextRowPositions;
        entries.push({
          key: "empty-state",
          sticky: false,
          zIndex: 1,
          node: emptyStateView,
        });
        return entries;
      }

      if (pinnedSection) {
        const isPinnedCollapsed = !isSearchOrFilterActive && collapsedSet.has(pinnedSection.id);
        entries.push({
          key: `hdr:${pinnedSection.id}`,
          sticky: true,
          zIndex: Platform.OS === "web" ? 30 : 0,
          node: (
            <SectionHeaderBar
              section={pinnedSection}
              displayTitle={resolveSectionTitle(pinnedSection)}
              expanded={!isPinnedCollapsed}
              canCollapse={!isSearchOrFilterActive}
              isSearchOrFilterActive={isSearchOrFilterActive}
              isCompactOrTouch={isCompactOrTouch}
              isDark={isDark}
              labelForegroundColor={null}
              headerFontSize={densityMetrics.sectionHeaderFontSize}
              mono={mono}
              theme={theme}
              onToggle={() => {
                closeAllMenus();
                toggleCollapsedGroup(pinnedSection.id);
              }}
              onOpenUsage={() => handleOpenUsageForMember(pinnedSection)}
            />
          ),
        });
        cursorY += ESTIMATED_HEADER_HEIGHT_PX;
        if (!isPinnedCollapsed) {
          const cappedPinned = cappedSectionsById.get(pinnedSection.id);
          const visiblePinned = cappedPinned?.visible ?? pinnedSection.items;
          const hiddenPinned = cappedPinned?.hiddenCount ?? 0;
          const pinnedTopY = cursorY;
          const pinnedLayoutId = `rows:${pinnedSection.id}`;
          registerSection(pinnedSection.id, pinnedLayoutId, pinnedTopY, visiblePinned);
          if (hiddenPinned > 0) {
            cursorY += ESTIMATED_SHOW_MORE_HEIGHT_PX;
          }
          entries.push({
            key: `body:${pinnedSection.id}`,
            sticky: false,
            zIndex: Platform.OS === "web" ? 28 : 0,
            node: (
              <View
                onLayout={(event) => {
                  viewportStore.setLayoutNode(
                    pinnedLayoutId,
                    `body:${pinnedSection.id}`,
                    event.nativeEvent.layout.y,
                    event.nativeEvent.layout.height,
                  );
                }}
                style={[
                  styles.sectionRowsStack,
                  { paddingHorizontal: densityMetrics.sectionRowsPaddingHorizontal },
                ]}
              >
                {renderSectionRows(pinnedSection, visiblePinned, pinnedTopY)}
                {hiddenPinned > 0 ? (
                  <ShowMoreRow
                    hiddenCount={hiddenPinned}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() => handleShowMore(pinnedSection.id)}
                  />
                ) : null}
              </View>
            ),
          });
        }
      }

      if (showPersonalGroupsCopyBanner && scopeMemberId) {
        entries.push({
          key: `personal-copy-banner:${scopeMemberId}`,
          sticky: false,
          zIndex: Platform.OS === "web" ? 26 : 0,
          node: (
            <View
              style={[
                styles.personalCopyBanner,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={styles.personalCopyBannerTop}>
                <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
                <Text
                  style={[styles.personalCopyBannerText, { color: theme.colors.foregroundMuted }]}
                >
                  {t("sidebarView.personalGroupsEmptyBanner")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("sidebarView.personalGroupsDismissAction")}
                  hitSlop={10}
                  onPress={() => handleDismissCopyBanner(scopeMemberId)}
                  style={({ pressed }) => [
                    styles.personalCopyDismissBtn,
                    pressed && styles.pressedDim,
                  ]}
                >
                  <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
                </Pressable>
              </View>
              <View style={styles.personalCopyBannerActions}>
                <ActionButton
                  label={t("sidebarView.personalGroupsCopyAction")}
                  icon="Copy"
                  variant="secondary"
                  compactSize
                  disabled={copyingGlobalGroups}
                  theme={theme}
                  compactLayout={layout.compact}
                  onPress={() => void handleCopyGlobalToPersonal()}
                />
              </View>
            </View>
          ),
        });
        cursorY += 68;
      }

      // Use .forEach so Hermes allocates a per-iteration closure environment for JSX callbacks in raw eval bundles.
      topGroups.forEach((topNode, idx) => {
        const topCollapseId = groupCollapseId(topNode.group.id);
        const isTopCollapsed = !isSearchOrFilterActive && collapsedSet.has(topCollapseId);
        const topDirectKeys = topNode.directProjects.map((p) => p.projectKey);

        entries.push({
          key: `hdr:${topCollapseId}`,
          sticky: true,
          zIndex: Platform.OS === "web" ? 30 : 0,
          node: (
            <GroupDropSlot
              groupId={topNode.group.id}
              slotKey={`${topCollapseId}:hdr`}
              dropEnabled={isProjectDragMode}
              theme={theme}
              onDropProject={handleDropProjectOnGroup}
            >
              <CustomGroupHeaderBar
                group={topNode.group}
                workspaceCount={topNode.workspaceCount}
                runningCount={topNode.runningCount}
                allItems={topNode.allItems}
                expanded={!isTopCollapsed}
                canCollapse={!isSearchOrFilterActive}
                isSubgroup={false}
                isCompactOrTouch={isCompactOrTouch}
                headerFontSize={densityMetrics.sectionHeaderFontSize}
                mono={mono}
                theme={theme}
                onToggle={() => {
                  closeAllMenus();
                  toggleCollapsedGroup(topCollapseId);
                }}
                onOpenMenu={() => {
                  closeAllMenus();
                  setGroupMenuId(topNode.group.id);
                }}
              />
            </GroupDropSlot>
          ),
        });

        cursorY += ESTIMATED_HEADER_HEIGHT_PX;
        if (!isTopCollapsed) {
          const topBodyEntryId = `body:${topCollapseId}`;
          const topGroupBodyLayoutId = `${topCollapseId}:body`;
          entries.push({
            key: topBodyEntryId,
            sticky: false,
            zIndex: Platform.OS === "web" ? Math.min(25, topGroups.length - idx + 5) : 0,
            node: (
              <View style={styles.sectionRowsStack}>
                <GroupDropSlot
                  groupId={topNode.group.id}
                  slotKey={topGroupBodyLayoutId}
                  dropEnabled={isProjectDragMode}
                  isBody
                  theme={theme}
                  onDropProject={handleDropProjectOnGroup}
                  onLayout={(event) => {
                    viewportStore.setLayoutNode(
                      topGroupBodyLayoutId,
                      topBodyEntryId,
                      event.nativeEvent.layout.y,
                      event.nativeEvent.layout.height,
                    );
                  }}
                >
                  {topNode.directProjects.map((proj, pIdx) => {
                    const beforeCursor = cursorY;
                    const block = renderProjectBucketBlock(proj, topDirectKeys, pIdx, {
                      indentLevel: 0,
                      parentLayoutId: topGroupBodyLayoutId,
                      estimatedTopY: beforeCursor,
                      onRegisterSection: registerSection,
                    });
                    if (cursorY === beforeCursor) {
                      cursorY += ESTIMATED_HEADER_HEIGHT_PX;
                    }
                    return block;
                  })}
                  {topNode.directProjects.length === 0 && topNode.subgroups.length === 0 ? (
                    <View style={styles.emptyDropPlaceholder}>
                      <Text
                        style={[
                          styles.emptyDropPlaceholderText,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {t("sidebarView.projectGroupEmptyHint")}
                      </Text>
                    </View>
                  ) : null}
                </GroupDropSlot>
                {topNode.subgroups.map((subNode) => {
                  const subCollapseId = groupCollapseId(subNode.group.id);
                  const isSubCollapsed = !isSearchOrFilterActive && collapsedSet.has(subCollapseId);
                  const subProjectKeys = subNode.projects.map((p) => p.projectKey);
                  const subWrapLayoutId = `subwrap:${subCollapseId}`;
                  const subBodyLayoutId = `${subCollapseId}:body`;
                  cursorY += ESTIMATED_HEADER_HEIGHT_PX;
                  return (
                    <View
                      key={subCollapseId}
                      onLayout={(event) => {
                        viewportStore.setLayoutNode(
                          subWrapLayoutId,
                          topBodyEntryId,
                          event.nativeEvent.layout.y,
                          event.nativeEvent.layout.height,
                        );
                      }}
                      style={styles.subgroupBlock}
                    >
                      <GroupDropSlot
                        groupId={subNode.group.id}
                        slotKey={`${subCollapseId}:hdr`}
                        dropEnabled={isProjectDragMode}
                        theme={theme}
                        onDropProject={handleDropProjectOnGroup}
                      >
                        <CustomGroupHeaderBar
                          group={subNode.group}
                          workspaceCount={subNode.workspaceCount}
                          runningCount={subNode.runningCount}
                          allItems={subNode.allItems}
                          expanded={!isSubCollapsed}
                          canCollapse={!isSearchOrFilterActive}
                          isSubgroup
                          isCompactOrTouch={isCompactOrTouch}
                          headerFontSize={densityMetrics.sectionHeaderFontSize}
                          mono={mono}
                          theme={theme}
                          onToggle={() => {
                            closeAllMenus();
                            toggleCollapsedGroup(subCollapseId);
                          }}
                          onOpenMenu={() => {
                            closeAllMenus();
                            setGroupMenuId(subNode.group.id);
                          }}
                        />
                      </GroupDropSlot>
                      {!isSubCollapsed ? (
                        <GroupDropSlot
                          groupId={subNode.group.id}
                          slotKey={subBodyLayoutId}
                          dropEnabled={isProjectDragMode}
                          isBody
                          theme={theme}
                          onDropProject={handleDropProjectOnGroup}
                          onLayout={(event) => {
                            viewportStore.setLayoutNode(
                              subBodyLayoutId,
                              subWrapLayoutId,
                              event.nativeEvent.layout.y,
                              event.nativeEvent.layout.height,
                            );
                          }}
                        >
                          {subNode.projects.length > 0 ? (
                            subNode.projects.map((proj, sIdx) => {
                              const beforeCursor = cursorY;
                              const block = renderProjectBucketBlock(proj, subProjectKeys, sIdx, {
                                indentLevel: 1,
                                parentLayoutId: subBodyLayoutId,
                                estimatedTopY: beforeCursor,
                                onRegisterSection: registerSection,
                              });
                              if (cursorY === beforeCursor) {
                                cursorY += ESTIMATED_HEADER_HEIGHT_PX;
                              }
                              return block;
                            })
                          ) : (
                            <View style={styles.emptyDropPlaceholder}>
                              <Text
                                style={[
                                  styles.emptyDropPlaceholderText,
                                  { color: theme.colors.foregroundMuted },
                                ]}
                              >
                                {t("sidebarView.subgroupEmptyHint")}
                              </Text>
                            </View>
                          )}
                        </GroupDropSlot>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ),
          });
        }
      });

      const ungroupedKeys = ungroupedProjects.map((p) => p.projectKey);
      // Use .forEach so Hermes allocates a per-iteration closure environment for JSX callbacks in raw eval bundles.
      ungroupedProjects.forEach((proj, idx) => {
        const projCollapseId = projectCollapseId(proj.projectKey);
        const isProjCollapsed = !isSearchOrFilterActive && collapsedSet.has(projCollapseId);
        const projectRef = resolveProjectRefForBucket(proj);
        const appearance = projectAppearance(proj.projectKey);
        const displayTitle =
          proj.projectKey === UNCATEGORIZED_PROJECT_KEY
            ? t("sidebarView.groupUncategorized")
            : proj.title;

        entries.push({
          key: `hdr:${projCollapseId}`,
          sticky: true,
          zIndex: Platform.OS === "web" ? 30 : 0,
          node: (
            <ProjectDropSlot
              targetProject={proj}
              siblingKeys={ungroupedKeys}
              targetIndex={idx}
              dropEnabled={isProjectDragMode}
              theme={theme}
              onDropProject={handleDropProjectOnProject}
            >
              <ProjectSectionHeaderBar
                project={proj}
                displayTitle={displayTitle}
                appearance={appearance}
                expanded={!isProjCollapsed}
                canCollapse={!isSearchOrFilterActive}
                indentLevel={0}
                showHostBadge={connectedHostCount > 1}
                dragEnabled={isProjectDragMode}
                isCompactOrTouch={isCompactOrTouch}
                isDark={isDark}
                headerFontSize={densityMetrics.sectionHeaderFontSize}
                mono={mono}
                theme={theme}
                onToggle={() => {
                  closeAllMenus();
                  toggleCollapsedGroup(projCollapseId);
                }}
                onOpenTopWorkspace={
                  prefs.openTopWorkspaceOn === "single" && proj.items[0]
                    ? () => handleOpenWorkspaceItem(proj.items[0]!)
                    : undefined
                }
                onNewWorkspace={
                  projectRef ? () => handleNewWorkspaceForProject(projectRef) : undefined
                }
                onOpenMenu={() => {
                  closeAllMenus();
                  setProjectMenuTarget({
                    key: proj.projectKey,
                    title: displayTitle,
                    ref: projectRef,
                    fallbackPath: proj.items[0]?.cwd ?? null,
                    workspaceCount: proj.items.length,
                    canMoveUp: idx > 0,
                    canMoveDown: idx < ungroupedKeys.length - 1,
                  });
                }}
              />
            </ProjectDropSlot>
          ),
        });

        cursorY += ESTIMATED_HEADER_HEIGHT_PX;
        if (!isProjCollapsed) {
          const cap =
            isSearchOrFilterActive || expandedGroups.has(projCollapseId)
              ? 0
              : prefs.sectionRowLimit;
          const applyAgeLimit =
            !isSearchOrFilterActive &&
            !expandedGroups.has(projCollapseId) &&
            prefs.sectionAgeLimitDays > 0;
          const capped = capSectionItems(proj.items, cap, {
            ageLimitDays: applyAgeLimit ? prefs.sectionAgeLimitDays : 0,
            alwaysVisibleKeys: alwaysVisibleSectionKeys,
            keyOf: (it) => it.key,
            activityMsOf: (it) => it.lastActivityAtMs,
          });
          const projBodyEntryId = `body:${projCollapseId}`;
          const projWrapLayoutId = `projwrap:${projCollapseId}`;
          const projRowsLayoutId = `rows:${projCollapseId}`;
          const projTopY = cursorY;
          registerSection(projCollapseId, projRowsLayoutId, projTopY, capped.visible);
          if (capped.hiddenCount > 0) {
            cursorY += ESTIMATED_SHOW_MORE_HEIGHT_PX;
          }
          entries.push({
            key: projBodyEntryId,
            sticky: false,
            zIndex: Platform.OS === "web" ? Math.min(25, ungroupedProjects.length - idx + 1) : 0,
            node: (
              <ProjectDropSlot
                targetProject={proj}
                siblingKeys={ungroupedKeys}
                targetIndex={idx}
                dropEnabled={isProjectDragMode}
                theme={theme}
                onDropProject={handleDropProjectOnProject}
                onLayout={(event) => {
                  viewportStore.setLayoutNode(
                    projWrapLayoutId,
                    projBodyEntryId,
                    event.nativeEvent.layout.y,
                    event.nativeEvent.layout.height,
                  );
                }}
              >
                <View
                  onLayout={(event) => {
                    viewportStore.setLayoutNode(
                      projRowsLayoutId,
                      projWrapLayoutId,
                      event.nativeEvent.layout.y,
                      event.nativeEvent.layout.height,
                    );
                  }}
                  style={[
                    styles.sectionRowsStack,
                    { paddingHorizontal: densityMetrics.sectionRowsPaddingHorizontal },
                  ]}
                >
                  {renderSectionRowList(
                    projCollapseId,
                    false,
                    proj.items.length,
                    capped.visible,
                    false,
                    "project",
                    projTopY,
                  )}
                  {capped.hiddenCount > 0 ? (
                    <ShowMoreRow
                      hiddenCount={capped.hiddenCount}
                      isCompactOrTouch={isCompactOrTouch}
                      theme={theme}
                      onPress={() => handleShowMore(projCollapseId)}
                    />
                  ) : null}
                </View>
              </ProjectDropSlot>
            ),
          });
        }
      });

      if (
        isProjectDragMode &&
        activeProjectDrag &&
        activeProjectDrag.sourceGroupId !== null &&
        ungroupedProjects.length === 0
      ) {
        entries.push({
          key: "drop:ungrouped",
          sticky: false,
          zIndex: 1,
          node: (
            <GroupDropSlot
              groupId={null}
              slotKey="ungrouped:drop"
              dropEnabled={isProjectDragMode}
              isBody
              theme={theme}
              onDropProject={handleDropProjectOnGroup}
            >
              <View style={styles.emptyDropPlaceholder}>
                <Text
                  style={[styles.emptyDropPlaceholderText, { color: theme.colors.foregroundMuted }]}
                >
                  {t("sidebarView.dropUngroupedHint")}
                </Text>
              </View>
            </GroupDropSlot>
          ),
        });
      }

      rowPositionMapRef.current = nextRowPositions;
      return entries;
    }

    if (sections.length === 0 && emptyStateView) {
      rowPositionMapRef.current = nextRowPositions;
      entries.push({
        key: "empty-state",
        sticky: false,
        zIndex: 1,
        node: emptyStateView,
      });
      return entries;
    }

    // Use .forEach so Hermes allocates a per-iteration closure environment for JSX callbacks in raw eval bundles.
    sections.forEach((sec, idx) => {
      const showHeader = prefs.groupBy !== "none" || hasPinnedSection;
      const isCollapsed = showHeader && !isSearchOrFilterActive && collapsedSet.has(sec.id);
      const dropEnabled =
        isOwnerDragMode &&
        (sec.kind === "mine" ||
          sec.kind === "member" ||
          sec.kind === "bot" ||
          sec.kind === "unclaimed");

      if (showHeader) {
        const labelColorHit =
          sec.kind === "label" && sec.labelKey !== "__unlabelled__"
            ? resolveSectionLabelPaletteColor({
                labelName: sec.labelKey ?? sec.title,
                hostIds: sec.items.map((it) => it.hostId),
                labelColorsByHost,
                isDark,
              })
            : null;
        const topWorkspaceItem =
          prefs.openTopWorkspaceOn === "single" ? resolveSectionTopWorkspace(sec) : null;
        const sectionProjectRef = resolveProjectRefForSection(sec);
        const canReorderThisSection =
          !isSearchOrFilterActive &&
          sec.kind !== "pinned" &&
          prefs.groupBy !== "none" &&
          (reorderableSectionIds.length > 1 || hasCustomSectionOrder);
        const sectionDisplayTitle = resolveSectionTitle(sec);

        entries.push({
          key: `hdr:${sec.id}`,
          sticky: true,
          zIndex: Platform.OS === "web" ? 30 : 0,
          node: (
            <OwnerDropTargetSlot
              section={sec}
              dropEnabled={dropEnabled}
              theme={theme}
              onDropWorkspace={handleDropWorkspaceOnSection}
            >
              <SectionDragSlot
                groupBy={prefs.groupBy}
                sectionId={sec.id}
                title={sectionDisplayTitle}
                dragEnabled={isSectionDragMode && sec.kind !== "pinned"}
                theme={theme}
                onDropSection={handleDropSectionOnSection}
              >
                <SectionHeaderBar
                  section={sec}
                  displayTitle={sectionDisplayTitle}
                  expanded={!isCollapsed}
                  canCollapse={!isSearchOrFilterActive}
                  isSearchOrFilterActive={isSearchOrFilterActive}
                  isCompactOrTouch={isCompactOrTouch}
                  isDark={isDark}
                  labelForegroundColor={labelColorHit?.foreground ?? null}
                  headerFontSize={densityMetrics.sectionHeaderFontSize}
                  mono={mono}
                  theme={theme}
                  onToggle={() => {
                    closeAllMenus();
                    toggleCollapsedGroup(sec.id);
                  }}
                  onOpenUsage={() => handleOpenUsageForMember(sec)}
                  onOpenTopWorkspace={
                    topWorkspaceItem ? () => handleOpenWorkspaceItem(topWorkspaceItem) : undefined
                  }
                  onNewWorkspace={
                    sectionProjectRef
                      ? () => handleNewWorkspaceForProject(sectionProjectRef)
                      : undefined
                  }
                  onOpenMenu={
                    canReorderThisSection
                      ? () => {
                          closeAllMenus();
                          setSectionMenuTarget({ id: sec.id, title: sectionDisplayTitle });
                        }
                      : undefined
                  }
                />
              </SectionDragSlot>
            </OwnerDropTargetSlot>
          ),
        });
        cursorY += ESTIMATED_HEADER_HEIGHT_PX;
      }

      if (!isCollapsed) {
        const capped = cappedSectionsById.get(sec.id);
        const visibleItems = capped?.visible ?? sec.items;
        const hiddenCount = capped?.hiddenCount ?? 0;
        const secBodyEntryId = `body:${sec.id}`;
        const ownerWrapLayoutId = `ownerwrap:${sec.id}`;
        const secRowsLayoutId = `rows:${sec.id}`;
        const secTopY = cursorY;
        if (visibleItems.length > 0) {
          registerSection(sec.id, secRowsLayoutId, secTopY, visibleItems);
        } else if (sec.items.length === 0) {
          cursorY += ESTIMATED_EMPTY_HINT_HEIGHT_PX;
        }
        if (hiddenCount > 0) {
          cursorY += ESTIMATED_SHOW_MORE_HEIGHT_PX;
        }
        entries.push({
          key: secBodyEntryId,
          sticky: false,
          zIndex: Platform.OS === "web" ? Math.min(25, sections.length - idx + 1) : 0,
          node: (
            <OwnerDropTargetSlot
              section={sec}
              dropEnabled={dropEnabled}
              isBody
              theme={theme}
              onDropWorkspace={handleDropWorkspaceOnSection}
              onLayout={(event) => {
                viewportStore.setLayoutNode(
                  ownerWrapLayoutId,
                  secBodyEntryId,
                  event.nativeEvent.layout.y,
                  event.nativeEvent.layout.height,
                );
              }}
            >
              <View
                onLayout={(event) => {
                  viewportStore.setLayoutNode(
                    secRowsLayoutId,
                    ownerWrapLayoutId,
                    event.nativeEvent.layout.y,
                    event.nativeEvent.layout.height,
                  );
                }}
                style={[
                  styles.sectionRowsStack,
                  { paddingHorizontal: densityMetrics.sectionRowsPaddingHorizontal },
                ]}
              >
                {renderSectionRows(sec, visibleItems, secTopY)}
                {hiddenCount > 0 ? (
                  <ShowMoreRow
                    hiddenCount={hiddenCount}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() => handleShowMore(sec.id)}
                  />
                ) : null}
              </View>
            </OwnerDropTargetSlot>
          ),
        });
      }
    });

    rowPositionMapRef.current = nextRowPositions;
    return entries;
  }, [
    activeProjectDrag,
    alwaysVisibleSectionKeys,
    cappedSectionsById,
    closeAllMenus,
    collapsedSet,
    connectedHostCount,
    copyingGlobalGroups,
    densityMetrics.sectionHeaderFontSize,
    densityMetrics.sectionRowsPaddingHorizontal,
    emptyStateView,
    estimatedRowHeight,
    expandedGroups,
    handleCopyGlobalToPersonal,
    handleDismissCopyBanner,
    handleDropProjectOnGroup,
    handleDropProjectOnProject,
    handleDropSectionOnSection,
    handleDropWorkspaceOnSection,
    handleNewWorkspaceForProject,
    handleOpenUsageForMember,
    handleOpenWorkspaceItem,
    handleShowMore,
    hasCustomSectionOrder,
    hasPinnedSection,
    isCompactOrTouch,
    isDark,
    isOwnerDragMode,
    isProjectDragMode,
    isSectionDragMode,
    isSearchOrFilterActive,
    labelColorsByHost,
    layout.compact,
    mono,
    pinnedSplit,
    prefs.groupBy,
    prefs.openTopWorkspaceOn,
    prefs.sectionAgeLimitDays,
    prefs.sectionRowLimit,
    projectAppearance,
    projectTree,
    renderProjectBucketBlock,
    renderSectionRowList,
    renderSectionRows,
    reorderableSectionIds.length,
    resolveProjectRefForBucket,
    resolveProjectRefForSection,
    resolveSectionTitle,
    scopeMemberId,
    sectionCapFor,
    sections,
    showPersonalGroupsCopyBanner,
    t,
    theme,
    viewportStore,
  ]);

  const scrollHeaderIndices = useMemo(
    () => scrollEntries.flatMap((entry, index) => (entry.sticky ? [index] : [])),
    [scrollEntries],
  );

  const topMergedPrompt = mergedPrPrompts[0] ?? null;
  const filterIndicatorCount = activeFacetCount;
  const filterHasWarnDot = activeFacetCount === 0 && secondaryAlertCount > 0;

  const menuGroup = useMemo(
    () => (groupMenuId ? (groupsDoc.groups.find((g) => g.id === groupMenuId) ?? null) : null),
    [groupMenuId, groupsDoc.groups],
  );
  const menuGroupParent = useMemo(
    () => (menuGroup ? parentOf(groupsDoc, menuGroup) : null),
    [groupsDoc, menuGroup],
  );
  const menuGroupMeta = useMemo(() => {
    if (!menuGroup) {
      return {
        subgroupCount: 0,
        projectCollapseIds: [] as string[],
        canMoveUp: false,
        canMoveDown: false,
      };
    }
    const siblings = menuGroupParent
      ? subgroupsOf(groupsDoc, menuGroupParent.id)
      : topLevelGroups(groupsDoc);
    const idx = siblings.findIndex((g) => g.id === menuGroup.id);
    const subgroupCount = menuGroupParent ? 0 : subgroupsOf(groupsDoc, menuGroup.id).length;
    const projectCollapseIds: string[] = [];
    if (projectTree && !menuGroupParent) {
      const topNode = projectTree.topGroups.find((top) => top.group.id === menuGroup.id);
      if (topNode) {
        for (const p of topNode.directProjects) {
          projectCollapseIds.push(projectCollapseId(p.projectKey));
        }
        for (const sub of topNode.subgroups) {
          for (const p of sub.projects) {
            projectCollapseIds.push(projectCollapseId(p.projectKey));
          }
        }
      }
    }
    return {
      subgroupCount,
      projectCollapseIds,
      canMoveUp: idx > 0,
      canMoveDown: idx >= 0 && idx < siblings.length - 1,
    };
  }, [groupsDoc, menuGroup, menuGroupParent, projectTree]);

  const resolvedDropdownTop =
    toolbarDropdownTop !== null
      ? toolbarDropdownTop
      : computeToolbarDropdownTop({
          triggerRect: null,
          rootRect: null,
          topChromeHeight,
          rootHeight: rootSize.height,
        });

  let toolbarDropdownOverlayNode: React.ReactNode = null;
  if (
    openDropdown === "perspective" ||
    openDropdown === "viewOptions" ||
    openDropdown === "sound"
  ) {
    toolbarDropdownOverlayNode = (
      <View
        ref={(node) => {
          toolbarDropdownNodeRef.current = node;
        }}
        accessibilityRole="menu"
        style={[
          styles.toolbarDropdownMenu,
          openDropdown === "viewOptions" || openDropdown === "sound"
            ? styles.toolbarDropdownRight
            : styles.toolbarDropdownLeft,
          {
            top: resolvedDropdownTop,
            minWidth: Math.min(DEFAULT_DROPDOWN_MIN_WIDTH, overlayBounds.dropdownMaxWidth),
            maxWidth: overlayBounds.dropdownMaxWidth,
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          style={{ maxHeight: overlayBounds.dropdownMaxHeight }}
          contentContainerStyle={styles.toolbarDropdownScrollContent}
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

          {openDropdown === "viewOptions" ? (
            <>
              <Text
                numberOfLines={1}
                style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.groupLabel")}
              </Text>
              {groupByOptions.map((opt) => (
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
              ))}

              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              <Text
                numberOfLines={1}
                style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.sortLabel")}
              </Text>
              {sortByOptions.map((opt) => (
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
              ))}
              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              {sortDirectionOptions.map((opt) => (
                <DropdownChoiceItem
                  key={opt.value}
                  icon={prefs.sortDirection === opt.value ? "Check" : undefined}
                  label={opt.label}
                  selected={prefs.sortDirection === opt.value}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => {
                    updatePrefs({ sortDirection: opt.value });
                    closeAllMenus();
                  }}
                />
              ))}
              <DropdownChoiceItem
                icon={prefs.manualOrder ? "Check" : "GripVertical"}
                label={t("sidebarView.manualOrderToggle")}
                selected={prefs.manualOrder}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => updatePrefs((prev) => ({ manualOrder: !prev.manualOrder }))}
              />
              {prefs.manualOrder && Object.keys(prefs.workspaceOrder).length > 0 ? (
                <DropdownChoiceItem
                  icon="RotateCcw"
                  label={t("sidebarView.resetManualOrder")}
                  selected={false}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => updatePrefs({ workspaceOrder: {} })}
                />
              ) : null}
              {hasCustomSectionOrder ? (
                <DropdownChoiceItem
                  icon="RotateCcw"
                  label={t("sidebarView.resetSectionOrder")}
                  selected={false}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => {
                    resetSidebarSectionOrder(prefs.groupBy);
                    closeAllMenus();
                  }}
                />
              ) : null}

              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              <Text
                numberOfLines={1}
                style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.densityLabel")}
              </Text>
              {densityOptions.map((opt) => (
                <DropdownChoiceItem
                  key={opt.value}
                  icon={effectiveDensityMode === opt.value ? "Check" : undefined}
                  label={opt.label}
                  selected={effectiveDensityMode === opt.value}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => updatePrefs({ densityMode: opt.value, densityModeUserSet: true })}
                />
              ))}

              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              <Text
                numberOfLines={1}
                style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.densityMetricsHeading")}
              </Text>
              <CompactSegmentedRow
                label={t("sidebarView.textSizeLabel")}
                options={textSizeOptions}
                value={prefs.textSize}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onChange={(val) => updatePrefs({ textSize: val })}
              />
              <CompactSegmentedRow
                label={t("sidebarView.rowHeightLabel")}
                options={rowHeightOptions}
                value={prefs.rowHeight}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onChange={(val) => updatePrefs({ rowHeight: val })}
              />
              <CompactSegmentedRow
                label={t("sidebarView.indentationLabel")}
                options={indentationOptions}
                value={prefs.indentation}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onChange={(val) => updatePrefs({ indentation: val })}
              />

              {effectiveDensityMode !== "compact" ? (
                <>
                  <View
                    style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]}
                  />
                  <Text
                    numberOfLines={1}
                    style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("sidebarView.labelLimitHeading")}
                  </Text>
                  {labelLimitOptions.map((opt) => (
                    <DropdownChoiceItem
                      key={opt.value}
                      icon={prefs.labelLimit === opt.value ? "Check" : undefined}
                      label={opt.label}
                      selected={prefs.labelLimit === opt.value}
                      isCompactOrTouch={isCompactOrTouch}
                      theme={theme}
                      onPress={() => updatePrefs({ labelLimit: opt.value })}
                    />
                  ))}
                </>
              ) : null}

              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              <Text
                numberOfLines={1}
                style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.fieldPlacementHeading")}
              </Text>
              {fieldPlacementOptions.map((field) => (
                <FieldPlacementPickerRow
                  key={field.key}
                  label={field.label}
                  value={effectivePlacements[field.key]}
                  choices={placementChoices}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onChange={(nextVal) => handleSetFieldPlacement(field.key, nextVal)}
                />
              ))}
              {effectiveDensityMode === "custom" ? (
                <>
                  <View
                    style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]}
                  />
                  <Text
                    numberOfLines={1}
                    style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("sidebarView.customFieldsHeading")}
                  </Text>
                  {customFieldToggleOptions.map((field) => {
                    const enabled = prefs.customFields[field.key];
                    return (
                      <DropdownChoiceItem
                        key={field.key}
                        icon={enabled ? "Check" : undefined}
                        label={field.label}
                        selected={enabled}
                        isCompactOrTouch={isCompactOrTouch}
                        theme={theme}
                        onPress={() =>
                          updatePrefs((prev) => ({
                            customFields: {
                              ...prev.customFields,
                              [field.key]: !prev.customFields[field.key],
                            },
                          }))
                        }
                      />
                    );
                  })}
                  <DropdownChoiceItem
                    icon="RotateCcw"
                    label={t("sidebarView.resetFieldPlacement")}
                    selected={false}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() =>
                      updatePrefs((prev) => {
                        const nextCustomFields = { ...prev.customFields };
                        for (const customKey of Object.values(FIELD_PLACEMENT_TO_CUSTOM_FIELD)) {
                          if (customKey) {
                            nextCustomFields[customKey] = DEFAULT_SIDEBAR_CUSTOM_FIELDS[customKey];
                          }
                        }
                        return {
                          fieldPlacements: { ...DEFAULT_SIDEBAR_FIELD_PLACEMENTS },
                          customFields: nextCustomFields,
                        };
                      })
                    }
                  />
                </>
              ) : null}

              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              {Platform.OS === "web" ? (
                <DropdownChoiceItem
                  icon={prefs.stickyHeaders ? "Check" : undefined}
                  label={t("sidebarView.stickyHeadersToggle")}
                  selected={prefs.stickyHeaders}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => updatePrefs((prev) => ({ stickyHeaders: !prev.stickyHeaders }))}
                />
              ) : null}
              <DropdownChoiceItem
                icon={prefs.collapsedByDefault ? "Check" : undefined}
                label={t("sidebarView.collapsedByDefaultToggle")}
                selected={prefs.collapsedByDefault}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() =>
                  updatePrefs((prev) => ({
                    collapsedByDefault: !prev.collapsedByDefault,
                    collapsedGroups: [],
                  }))
                }
              />

              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              <Text
                numberOfLines={1}
                style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.openTopWorkspaceHeading")}
              </Text>
              {openTopWorkspaceOptions.map((opt) => (
                <DropdownChoiceItem
                  key={opt.value}
                  icon={prefs.openTopWorkspaceOn === opt.value ? "Check" : undefined}
                  label={opt.label}
                  selected={prefs.openTopWorkspaceOn === opt.value}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => updatePrefs({ openTopWorkspaceOn: opt.value })}
                />
              ))}

              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              <Text
                numberOfLines={1}
                style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.sectionRowsHeading")}
              </Text>
              {sectionRowLimitOptions.map((opt) => (
                <DropdownChoiceItem
                  key={opt.value}
                  icon={prefs.sectionRowLimit === opt.value ? "Check" : undefined}
                  label={opt.label}
                  selected={prefs.sectionRowLimit === opt.value}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => {
                    setExpandedGroups(new Set());
                    updatePrefs({ sectionRowLimit: opt.value });
                  }}
                />
              ))}

              <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
              <Text
                numberOfLines={1}
                style={[styles.dropdownSectionLabel, { color: theme.colors.foregroundMuted }]}
              >
                {t("sidebarView.sectionAgeHeading")}
              </Text>
              {sectionAgeLimitOptions.map((opt) => (
                <DropdownChoiceItem
                  key={opt.value}
                  icon={prefs.sectionAgeLimitDays === opt.value ? "Check" : undefined}
                  label={opt.label}
                  selected={prefs.sectionAgeLimitDays === opt.value}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => {
                    setExpandedGroups(new Set());
                    updatePrefs({ sectionAgeLimitDays: opt.value });
                  }}
                />
              ))}
            </>
          ) : null}

          {openDropdown === "sound" ? (
            <SidebarSoundDropdownContent
              hasPrimaryHost={Boolean(primaryHostEntry)}
              isCompactOrTouch={isCompactOrTouch}
              mono={mono}
              theme={theme}
              onCloseMenus={closeAllMenus}
              onOpenSettings={handleOpenSettings}
            />
          ) : null}
        </ScrollView>
      </View>
    );
  }

  return (
    <View ref={setRootNode} onLayout={handleRootLayout} style={styles.root}>
      {/* Compact Top Toolbar Chrome */}
      <View
        onLayout={handleTopChromeLayout}
        style={[
          styles.topChrome,
          {
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        {/* Row 1: Operator Perspective Selector + Usage / History / Settings Nav */}
        <View style={styles.identityNavRow}>
          <PerspectiveTriggerButton
            buttonRef={setPerspectiveTriggerNode}
            expanded={openDropdown === "perspective"}
            actingMemberId={actingMemberId}
            isCompactOrTouch={isCompactOrTouch}
            mono={mono}
            theme={theme}
            pickerLabel={t("sidebarView.perspectivePickerLabel")}
            allLabel={t("sidebarView.perspectiveAll")}
            onPress={handleTogglePerspectiveDropdown}
          />

          <View style={styles.navActionsGroup}>
            <ToolbarIconButton
              icon="BarChart3"
              label={
                perspectiveActionableCount > 0
                  ? t("sidebarView.navUsageWithCount", { count: perspectiveActionableCount })
                  : t("sidebarView.navUsage")
              }
              badgeDot={perspectiveActionableCount > 0}
              disabled={!primaryHostEntry}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleOpenUsageToolbar}
            />
            <SidebarHistoryNavControls
              canGoBack={history.canGoBack}
              canGoForward={history.canGoForward}
              backEntry={history.peekBack}
              forwardEntry={history.peekForward}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onToolbarBack={handleToolbarBack}
              onToolbarForward={handleToolbarForward}
              onShortcutBack={handleHistoryBack}
              onShortcutForward={handleHistoryForward}
              onArchiveShortcut={handleArchiveShortcutTrigger}
            />
            <SidebarSoundTrigger
              buttonRef={setSoundTriggerNode}
              open={openDropdown === "sound"}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleToggleSoundDropdown}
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

        {/* Row 2: Single-Line Quick Filter Bar + Search / Batch / View Options / Collapse Controls */}
        <View style={styles.filterToolbarRow}>
          <View style={styles.filterPrimaryGroup}>
            {activeSecondaryFilter ? (
              <ActiveSecondaryFilterPill
                buttonRef={setFilterTriggerNode}
                filter={activeSecondaryFilter}
                expanded={openDropdown === "filter"}
                moreFiltersLabel={t("sidebarView.moreFilters")}
                clearFilterLabel={t("sidebarView.clearFilter")}
                isCompactOrTouch={isCompactOrTouch}
                mono={mono}
                theme={theme}
                onOpenMenu={handleToggleFilterDropdown}
                onClear={() => handleSelectQuickFilter("all")}
              />
            ) : (
              <>
                <View
                  style={[
                    styles.filterSegmentTrack,
                    {
                      height: isCompactOrTouch ? 32 : 26,
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  {primaryFilters.map((cap) => (
                    <FilterSegmentButton
                      key={cap.id}
                      id={cap.id}
                      label={cap.label}
                      count={cap.count}
                      selected={quickFilter === cap.id}
                      isCompactOrTouch={isCompactOrTouch}
                      mono={mono}
                      theme={theme}
                      onSelect={handleSelectQuickFilter}
                    />
                  ))}
                </View>

                <FilterMenuTrigger
                  buttonRef={setFilterTriggerNode}
                  active={openDropdown === "filter" || hasFacetSelections}
                  expanded={openDropdown === "filter"}
                  alertCount={filterIndicatorCount}
                  warnTone={filterHasWarnDot}
                  label={
                    secondaryAlertCount > 0
                      ? t("sidebarView.moreFiltersWithAlerts", { count: secondaryAlertCount })
                      : t("sidebarView.moreFilters")
                  }
                  isCompactOrTouch={isCompactOrTouch}
                  mono={mono}
                  theme={theme}
                  onPress={handleToggleFilterDropdown}
                />
              </>
            )}
          </View>

          <View style={styles.utilityActionsGroup}>
            {prefs.groupBy === "project" && !batchMode ? (
              <ToolbarIconButton
                icon="FolderPlus"
                label={
                  scopeMemberId
                    ? t("sidebarView.newPersonalGroupToolbar", { id: scopeMemberId })
                    : t("sidebarView.newGroupToolbar")
                }
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => handleOpenNewGroupModal(null, null)}
              />
            ) : null}
            <ToolbarIconButton
              icon="Search"
              label={t("sidebarView.searchToggle")}
              active={searchOpen || Boolean(searchQuery)}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleToggleSearch}
            />
            <ToolbarIconButton
              icon="ListChecks"
              label={t("sidebarView.batchModeToggle")}
              active={batchMode}
              badgeDot={batchMode && batchSelectedKeys.length > 0}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleToggleBatchMode}
            />
            <ToolbarIconButton
              buttonRef={setViewOptionsTriggerNode}
              icon="Settings2"
              label={t("sidebarView.viewOptionsSummary", {
                group: currentGroupLabel,
                sort: currentSortLabel,
              })}
              active={openDropdown === "viewOptions"}
              expanded={openDropdown === "viewOptions"}
              badgeDot={hasCustomViewOptions}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleToggleViewOptionsDropdown}
            />
            <ToolbarIconButton
              icon={anySectionExpanded ? "FoldVertical" : "UnfoldVertical"}
              label={anySectionExpanded ? t("sidebarView.collapseAll") : t("sidebarView.expandAll")}
              disabled={
                (prefs.groupBy === "none" && !hasPinnedSection) ||
                collapsibleSectionIds.length === 0 ||
                isSearchOrFilterActive
              }
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleToolbarToggleAllSections}
            />
          </View>
        </View>

        {/* Saved Views & Active Facet Chips Strip (delegated to sidebar-filter-sheet) */}
        <SavedViewsQuickBar
          savedViews={savedViews}
          activeSavedViewId={activeSavedViewId}
          facetFilters={facetFilters}
          botCatalog={mergedBotCatalog}
          items={items}
          isCompactOrTouch={isCompactOrTouch}
          mono={mono}
          theme={theme}
          onSelectSavedView={handleApplySavedView}
          onClearSavedView={handleClearSavedView}
          onRemoveFacetChip={handleRemoveSingleFacetChip}
        />

        {/* Collapsible Instant Search Input */}
        {searchOpen || Boolean(searchQuery) ? (
          <View
            style={[
              styles.searchBox,
              {
                minHeight: isCompactOrTouch ? 34 : 28,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
            <TextInput
              value={searchQuery}
              onChangeText={(next) => {
                setActiveSavedViewId(null);
                setSearchQuery(next);
              }}
              placeholder={t("sidebarView.searchPlaceholderExtended")}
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
                onPress={() => {
                  setActiveSavedViewId(null);
                  setSearchQuery("");
                }}
                style={({ pressed }) => [styles.searchClearBtn, pressed && styles.pressedDim]}
              >
                <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Authoritative Merged PR Shipped Banner (strictly OUTSIDE ScrollView) */}
      {topMergedPrompt && !batchMode ? (
        <ShippedMergeBanner
          candidate={topMergedPrompt}
          extraCount={mergedPrPrompts.length - 1}
          isDark={isDark}
          compactLayout={layout.compact}
          mono={mono}
          theme={theme}
          onOpen={() => {
            const liveItem = itemsByKey.get(topMergedPrompt.item.key) ?? topMergedPrompt.item;
            dismissMergedPrPrompt(topMergedPrompt.dismissKey);
            handleOpenWorkspaceItem(liveItem);
          }}
          onArchive={() => handleShippedArchivePrompt(topMergedPrompt)}
          onDismiss={() => dismissMergedPrPrompt(topMergedPrompt.dismissKey)}
        />
      ) : null}

      {/* Guarded Batch Archive Bar (strictly OUTSIDE ScrollView) */}
      {batchMode ? (
        <BatchArchiveBar
          items={filteredItems}
          itemsByKey={itemsByKey}
          selectedKeys={batchSelectedSet}
          actingMemberId={actingMemberId}
          activeWorkspaceKey={activeWorkspaceKey}
          compactLayout={layout.compact}
          mono={mono}
          theme={theme}
          onChangeSelectedKeys={setBatchSelectedKeys}
          onExitBatchMode={() => {
            setBatchMode(false);
            setBatchSelectedKeys([]);
          }}
        />
      ) : null}

      {/* Drag & Drop Teammate Running Confirmation Banner (strictly OUTSIDE ScrollView) */}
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

      <BotDock theme={theme} actorMemberId={actingMemberId} isCompactOrTouch={isCompactOrTouch} />

      {/* Main Grouped Workspace Scroll List (strictly 1-to-1 flat View children) */}
      <ScrollView
        ref={(node) => {
          scrollListRef.current = node as unknown as ScrollableNode | null;
        }}
        scrollEventThrottle={32}
        onScroll={(event: NativeSyntheticEvent<NativeScrollEvent>) => {
          const nextY = event.nativeEvent.contentOffset.y;
          const deltaY = Math.abs(nextY - lastScrollYRef.current);
          lastScrollYRef.current = nextY;
          if (deltaY > 1) {
            if (hasDismissibleFloatingMenu) {
              closeAllMenus();
            }
            dismissActiveFloatingDetailCard();
          }
          viewportStore.setScrollY(nextY);
          activeJump.onScroll(nextY);
          latestJump.onScroll(nextY);
        }}
        onLayout={(event: LayoutChangeEvent) => {
          viewportStore.setViewportHeight(event.nativeEvent.layout.height);
          activeJump.remeasure();
          latestJump.remeasure();
        }}
        onContentSizeChange={(_w, contentHeight) => {
          viewportStore.clampScrollY(contentHeight);
          activeJump.remeasure();
          latestJump.remeasure();
        }}
        keyboardShouldPersistTaps="handled"
        stickyHeaderIndices={
          Platform.OS === "web" && prefs.stickyHeaders && scrollHeaderIndices.length > 0
            ? scrollHeaderIndices
            : undefined
        }
        style={styles.listScroll}
        contentContainerStyle={styles.listScrollContent}
      >
        {scrollEntries.map((entry) => (
          <View
            key={entry.key}
            onLayout={(event) => {
              viewportStore.setLayoutNode(
                entry.key,
                null,
                event.nativeEvent.layout.y,
                event.nativeEvent.layout.height,
              );
            }}
            style={
              entry.sticky
                ? [
                    styles.stickyHeaderSlot,
                    {
                      zIndex: entry.zIndex,
                      backgroundColor: theme.colors.surface0,
                      borderBottomColor:
                        Platform.OS === "web" && prefs.stickyHeaders
                          ? theme.colors.border
                          : "transparent",
                    },
                  ]
                : [styles.sectionBodySlot, { zIndex: entry.zIndex }]
            }
          >
            {entry.node}
          </View>
        ))}
      </ScrollView>

      {/* Floating jump pills: back to the active or latest workspace when it is out of view */}
      {!hasDismissibleFloatingMenu && (showActivePill || showLatestPill) ? (
        <JumpPills>
          {showActivePill ? (
            <JumpPill
              key="active"
              label={t("sidebarView.jumpActive")}
              accessibilityLabel={t("sidebarView.locateActive")}
              direction={activeJump.offscreen}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleJumpToActive}
            />
          ) : null}
          {showLatestPill ? (
            <JumpPill
              key="latest"
              label={t("sidebarView.jumpLatest")}
              accessibilityLabel={t("sidebarView.locateLatest")}
              direction={latestJump.offscreen}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleJumpToLatest}
            />
          ) : null}
        </JumpPills>
      ) : null}

      {/* Shared Native Overlay Dismiss Backdrop (web uses subscribeWebOverlayDismiss) */}
      {Platform.OS !== "web" && hasDismissibleFloatingMenu ? (
        <Pressable
          testID="sidebar-overlay-backdrop"
          accessible={false}
          onPress={closeAllMenus}
          style={styles.overlayDismissBackdrop}
        />
      ) : null}

      {/* Root Structural Overlay Layer (last non-Modal child for native & web hit-testing) */}
      {hasDismissibleFloatingMenu ? (
        <View
          testID="sidebar-overlay-layer"
          pointerEvents="box-none"
          style={[styles.overlayLayer, Platform.OS === "web" ? styles.overlayLayerWeb : undefined]}
        >
          {toolbarDropdownOverlayNode}
          {openDropdown === "filter" ? (
            <View
              pointerEvents="box-none"
              style={[styles.overlayFilterSlot, { top: topChromeHeight }]}
            >
              <SidebarFilterSheet
                items={items}
                searchQuery={searchQuery}
                actingMemberId={actingMemberId}
                quickFilter={quickFilter}
                quickFilterCounts={filterCounts}
                facetFilters={facetFilters}
                groupBy={prefs.groupBy}
                savedViews={savedViews}
                activeSavedViewId={activeSavedViewId}
                labelColorsByHost={labelColorsByHost}
                botCatalog={mergedBotCatalog}
                compactLayout={layout.compact}
                isCompactOrTouch={isCompactOrTouch}
                maxScrollHeight={overlayBounds.filterSheetMaxScrollHeight}
                mono={mono}
                theme={theme}
                sheetRef={setFilterSheetNode}
                onSelectQuickFilter={handleSelectQuickFilter}
                onChangeFacetFilters={setFacetFilters}
                onApplySavedView={handleApplySavedView}
                onSelectSavedViewId={setActiveSavedViewId}
                onClearAll={handleClearAllFilters}
                onClose={closeAllMenus}
              />
            </View>
          ) : null}
          {!isCompactOrTouch && activeRowMenuKey !== null ? (
            <RowMenuOverlayHost portal={rowMenuPortal} />
          ) : null}
        </View>
      ) : null}

      <GroupEditorModal
        open={groupEditorState.open}
        group={groupEditorState.group}
        parentId={groupEditorState.parentId}
        assignProjectKey={groupEditorState.assignProjectKey}
        memberId={actingMemberId}
        compactLayout={layout.compact}
        onClose={() =>
          setGroupEditorState({ open: false, group: null, parentId: null, assignProjectKey: null })
        }
        theme={theme}
      />

      <GroupMenuModal
        group={menuGroup}
        parent={menuGroupParent}
        subgroupCount={menuGroupMeta.subgroupCount}
        projectCollapseIds={menuGroupMeta.projectCollapseIds}
        collapsedGroups={collapsedSet}
        canMoveUp={menuGroupMeta.canMoveUp}
        canMoveDown={menuGroupMeta.canMoveDown}
        memberId={actingMemberId}
        compactLayout={layout.compact}
        onSetCollapsed={handleSetGroupProjectsCollapsed}
        onEdit={handleOpenEditGroupModal}
        onNewSubgroup={(parentGroup) => {
          setGroupMenuId(null);
          handleOpenNewGroupModal(parentGroup.id, null);
        }}
        onMove={(grp) => {
          setGroupMenuId(null);
          setMovingGroup(grp);
        }}
        onClose={() => setGroupMenuId(null)}
        theme={theme}
      />

      <MoveGroupModal
        group={movingGroup}
        memberId={actingMemberId}
        onBack={(grp) => {
          setMovingGroup(null);
          setGroupMenuId(grp.id);
        }}
        onClose={() => setMovingGroup(null)}
        theme={theme}
      />

      <ProjectMenuModal
        project={projectMenuTarget}
        onNewWorkspace={handleNewWorkspaceForProject}
        onEdit={(proj) => {
          setProjectMenuTarget(null);
          setEditingProjectAppearance(proj);
        }}
        onMove={(proj) => {
          setProjectMenuTarget(null);
          setMovingProject(proj);
        }}
        onMoveStep={handleMoveProjectStep}
        onBatchArchive={handleOpenProjectBatchArchive}
        onClose={() => setProjectMenuTarget(null)}
        theme={theme}
      />

      <SectionMenuModal
        target={sectionMenuTarget}
        reorderableIds={reorderableSectionIds}
        hasCustomOrder={hasCustomSectionOrder}
        onMoveStep={handleMoveSectionStep}
        onResetOrder={() => resetSidebarSectionOrder(prefs.groupBy)}
        onClose={() => setSectionMenuTarget(null)}
        theme={theme}
      />

      <MoveProjectModal
        project={movingProject}
        memberId={actingMemberId}
        onBack={(proj) => {
          setMovingProject(null);
          if (projectTree) {
            const allBuckets = [
              ...projectTree.topGroups.flatMap((top) => [
                ...top.directProjects,
                ...top.subgroups.flatMap((sub) => sub.projects),
              ]),
              ...projectTree.ungroupedProjects,
            ];
            const found = allBuckets.find((b) => b.projectKey === proj.key);
            const siblings = (() => {
              if (!found) return [];
              if (!found.groupId) return projectTree.ungroupedProjects;
              for (const top of projectTree.topGroups) {
                if (top.group.id === found.groupId) return top.directProjects;
                for (const sub of top.subgroups) {
                  if (sub.group.id === found.groupId) return sub.projects;
                }
              }
              return [];
            })();
            const idx = siblings.findIndex((b) => b.projectKey === proj.key);
            setProjectMenuTarget({
              key: proj.key,
              title: proj.title,
              ref: found
                ? resolveProjectRefForBucket(found)
                : (projectRefsByKey.get(proj.key) ?? null),
              fallbackPath: found?.items[0]?.cwd ?? null,
              workspaceCount: found?.items.length ?? 0,
              canMoveUp: idx > 0,
              canMoveDown: idx >= 0 && idx < siblings.length - 1,
            });
          }
        }}
        onClose={() => setMovingProject(null)}
        onNewGroup={(proj) => {
          setMovingProject(null);
          handleOpenNewGroupModal(null, proj.key);
        }}
        theme={theme}
      />

      <AppearanceEditorModal
        open={editingProjectAppearance !== null}
        title={
          editingProjectAppearance
            ? t("groupEditor.editProjectTitle", { name: editingProjectAppearance.title })
            : t("projectMenu.fallbackTitle")
        }
        value={
          editingProjectAppearance
            ? projectAppearance(editingProjectAppearance.key)
            : { color: null, icon: null }
        }
        ready={appearanceState.status === "ready"}
        saveError={appearanceState.saveError}
        compactLayout={layout.compact}
        onSave={(next) =>
          editingProjectAppearance
            ? setProjectAppearance(editingProjectAppearance.key, next)
            : Promise.resolve(false)
        }
        onClose={() => setEditingProjectAppearance(null)}
        theme={theme}
      />
    </View>
  );
});

const ShippedMergeBanner = memo(function ShippedMergeBanner({
  candidate,
  extraCount,
  isDark,
  compactLayout,
  mono,
  theme,
  onOpen,
  onArchive,
  onDismiss,
}: {
  candidate: MergedPullRequestPromptCandidate;
  extraCount: number;
  isDark: boolean;
  compactLayout: boolean;
  mono: string;
  theme: PluginTheme;
  onOpen(): void;
  onArchive(): void;
  onDismiss(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const mergedColor = resolveMergedStatusColor(isDark);
  const cr = candidate.changeRequest;
  const sigil = cr.forgeKind === "gitlab" ? "!" : "#";
  let prDisplayId = cr.forgeKind === "gitlab" ? "MR" : "PR";
  if (cr.number !== null) {
    prDisplayId = `${sigil}${cr.number}`;
  }

  return (
    <View
      style={[
        styles.shippedBanner,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: mergedColor,
        },
      ]}
    >
      <View style={styles.shippedBannerTop}>
        <Icon name="GitMerge" size={13} color={mergedColor} />
        <Text
          numberOfLines={1}
          style={[styles.shippedBannerText, { color: theme.colors.foreground }]}
        >
          {t("sidebarView.shippedBannerTitle", {
            pr: prDisplayId,
            title: candidate.item.title,
          })}
        </Text>
        {extraCount > 0 ? (
          <Text
            numberOfLines={1}
            style={[styles.shippedMoreBadge, { color: mergedColor, fontFamily: mono }]}
          >
            {t("sidebarView.shippedBannerMore", { count: extraCount })}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("sidebarView.shippedDismissAction")}
          hitSlop={6}
          onPress={onDismiss}
          style={({ pressed }) => [styles.shippedDismissBtn, pressed && styles.pressedDim]}
        >
          <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>

      <View style={styles.shippedBannerActions}>
        <ActionButton
          label={t("sidebarView.shippedOpenAction")}
          variant="ghost"
          compactSize
          theme={theme}
          compactLayout={compactLayout}
          onPress={onOpen}
        />
        <ActionButton
          label={t("sidebarView.shippedArchiveAction")}
          variant="secondary"
          compactSize
          theme={theme}
          compactLayout={compactLayout}
          onPress={onArchive}
        />
      </View>
    </View>
  );
});

const OwnerDropTargetSlot = memo(function OwnerDropTargetSlot({
  section,
  dropEnabled,
  isBody = false,
  theme,
  onDropWorkspace,
  onLayout,
  children,
}: {
  section: SidebarGroupSection;
  dropEnabled: boolean;
  isBody?: boolean;
  theme: PluginTheme;
  onDropWorkspace(payload: SidebarWorkspaceDragPayload, section: SidebarGroupSection): void;
  onLayout?(event: LayoutChangeEvent): void;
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
    groupId: isBody ? `${section.id}:body` : `${section.id}:hdr`,
    canAccept: canAcceptDrop,
    onDrop: handleDrop,
  });

  return (
    <View
      ref={dropRef}
      onLayout={onLayout}
      style={[
        isBody ? styles.dropBodyInner : styles.dropHeaderInner,
        {
          borderColor: isDropHovered ? theme.colors.accent : "transparent",
          backgroundColor: isDropHovered ? theme.colors.surface1 : "transparent",
        },
      ]}
    >
      {children}
    </View>
  );
});

const SectionHeaderBar = memo(function SectionHeaderBar({
  section,
  displayTitle,
  expanded,
  canCollapse,
  isSearchOrFilterActive,
  isCompactOrTouch,
  isDark,
  labelForegroundColor = null,
  headerFontSize,
  mono,
  theme,
  onToggle,
  onOpenUsage,
  onOpenTopWorkspace,
  onNewWorkspace,
  onOpenMenu,
}: {
  section: SidebarGroupSection;
  displayTitle: string;
  expanded: boolean;
  canCollapse: boolean;
  isSearchOrFilterActive: boolean;
  isCompactOrTouch: boolean;
  isDark: boolean;
  labelForegroundColor?: string | null;
  headerFontSize: number;
  mono: string;
  theme: PluginTheme;
  onToggle(): void;
  onOpenUsage(): void;
  onOpenTopWorkspace?: () => void;
  onNewWorkspace?: () => void;
  onOpenMenu?: () => void;
}) {
  const { t } = useTeamCollabTranslation();
  const [costHovered, setCostHovered] = useState(false);
  const [chevronHovered, setChevronHovered] = useState(false);
  const [titleHovered, setTitleHovered] = useState(false);
  const [newWsHovered, setNewWsHovered] = useState(false);

  const isMemberOrBot =
    section.kind === "mine" || section.kind === "member" || section.kind === "bot";
  const budgetLevel = section.budgetStatus?.level ?? "ok";
  const effectiveTodayCost = section.todayCostUsd ?? section.budgetStatus?.spentUsd ?? 0;
  const effectiveTodayTurns = section.todayTurns ?? 0;
  const hasTodayCostOrBudget = effectiveTodayCost > 0 || budgetLevel !== "ok";
  const showTodayCost = isMemberOrBot && (hasTodayCostOrBudget || effectiveTodayTurns > 0);

  let costBorderColor = theme.colors.border;
  let costTextColor = costHovered ? theme.colors.foreground : theme.colors.foregroundMuted;
  if (budgetLevel === "limit_100") {
    costBorderColor = theme.colors.statusDanger;
    costTextColor = theme.colors.statusDanger;
  } else if (budgetLevel === "warn_80") {
    costBorderColor = theme.colors.statusWarning;
    costTextColor = theme.colors.statusWarning;
  }

  let costLabel = "";
  if (section.budgetStatus && budgetLevel !== "ok") {
    const pct = Math.round(section.budgetStatus.ratio * 100);
    costLabel = t("sidebarView.headerTodayCostWithBudget", {
      cost: formatUsd(effectiveTodayCost),
      pct,
    });
  } else if (effectiveTodayCost > 0) {
    costLabel = t("sidebarView.headerTodayCost", {
      cost: formatUsd(effectiveTodayCost),
    });
  } else if (effectiveTodayTurns === 1) {
    costLabel = t("sidebarView.headerTodayTurnOne");
  } else if (effectiveTodayTurns > 1) {
    costLabel = t("sidebarView.headerTodayTurns", {
      count: effectiveTodayTurns,
    });
  }

  let leadingIcon: string | null = null;
  let leadingColor = theme.colors.foregroundMuted;
  if (section.kind === "pinned") {
    leadingIcon = "Pin";
    leadingColor = theme.colors.accent;
  } else if (section.kind === "mine") {
    leadingIcon = "UserCheck";
    leadingColor = theme.colors.accent;
  } else if (section.kind === "team") {
    leadingIcon = "Users";
    leadingColor = resolveIdentityForeground(
      hashIdentityColor(`team:${section.teamId ?? section.title}`),
      isDark,
    );
  } else if (section.kind === "unclaimed") {
    leadingIcon = "AlertTriangle";
    leadingColor = theme.colors.statusWarning;
  } else if (section.kind === "bot") {
    leadingIcon = "Bot";
    leadingColor = theme.colors.accent;
  } else if (section.kind === "dispatched_bot") {
    leadingIcon = "Bot";
    if (section.botDeleted) {
      leadingColor = theme.colors.foregroundMuted;
    } else if (section.botId === SIDEBAR_BOT_SYSTEM_KEY) {
      leadingColor = theme.colors.accent;
    } else if (section.botColor) {
      leadingColor = resolveIdentityForeground(section.botColor, isDark);
    } else {
      leadingColor = theme.colors.accent;
    }
  } else if (section.kind === "manual_no_bot") {
    leadingIcon = "User";
    leadingColor = theme.colors.foregroundMuted;
  } else if (section.kind === "external_host") {
    leadingIcon = "Server";
  } else if (section.kind === "host") {
    leadingIcon = "Server";
    leadingColor = resolveHostIdentityColor(section.hostId ?? section.title, isDark);
  } else if (section.kind === "pr") {
    leadingIcon = "GitPullRequest";
    if (section.prGroup === "open") {
      leadingColor = theme.colors.statusSuccess;
    } else if (section.prGroup === "merged") {
      leadingColor = resolveMergedStatusColor(isDark);
    } else if (section.prGroup === "closed") {
      leadingColor = theme.colors.statusDanger;
    }
  } else if (section.kind === "label") {
    leadingIcon = "Tag";
    leadingColor =
      section.labelKey === "__unlabelled__"
        ? theme.colors.foregroundMuted
        : (labelForegroundColor ??
          resolveIdentityForeground(
            hashIdentityColor(`label:${section.labelKey ?? section.title}`),
            isDark,
          ));
  } else if (section.kind === "status") {
    if (section.id === "status:waiting_permission") {
      leadingIcon = "ShieldAlert";
      leadingColor = theme.colors.statusWarning;
    } else if (section.id === "status:needs_input") {
      leadingIcon = "MessageSquare";
      leadingColor = theme.colors.statusWarning;
    } else if (section.id === "status:error") {
      leadingIcon = "CircleAlert";
      leadingColor = theme.colors.statusDanger;
    } else if (section.id === "status:unread") {
      leadingIcon = "Check";
      leadingColor = resolveIdentityForeground("sky", isDark);
    } else if (section.id === "status:running") {
      leadingIcon = "Activity";
      leadingColor = theme.colors.accent;
    } else {
      leadingIcon = "Clock";
      leadingColor = theme.colors.foregroundMuted;
    }
  }

  const collapsedUrgencyDot =
    section.kind !== "status" ? resolveUrgencyDotSpec(section.items, expanded, theme, t) : null;
  const collapsedUrgencyColor = collapsedUrgencyDot?.color ?? null;
  const collapsedUrgencyLabel = collapsedUrgencyDot?.label ?? null;

  let titleColor = theme.colors.foregroundMuted;
  if (section.kind === "team") {
    titleColor = resolveIdentityForeground(
      hashIdentityColor(`team:${section.teamId ?? section.title}`),
      isDark,
    );
  } else if (section.kind === "unclaimed") {
    titleColor = theme.colors.statusWarning;
  } else if (section.kind === "host") {
    titleColor = resolveHostIdentityColor(section.hostId ?? section.title, isDark);
  } else if (section.kind === "label" && labelForegroundColor) {
    titleColor = labelForegroundColor;
  }

  const headerTitleAndStats = (
    <>
      {leadingIcon ? <Icon name={leadingIcon} size={12} color={leadingColor} /> : null}
      <Text
        numberOfLines={1}
        style={[
          styles.sectionHeaderTitle,
          {
            color: onOpenTopWorkspace && titleHovered ? theme.colors.foreground : titleColor,
            fontSize: headerFontSize,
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
      {collapsedUrgencyColor ? (
        <View
          accessibilityLabel={collapsedUrgencyLabel ?? undefined}
          style={[styles.sectionUrgencyDot, { backgroundColor: collapsedUrgencyColor }]}
        />
      ) : null}
    </>
  );

  const headerHitSlop = isCompactOrTouch ? { top: 2, bottom: 2, left: 4, right: 4 } : 4;

  return (
    <View style={styles.sectionHeaderOuter}>
      {onOpenTopWorkspace ? (
        <>
          {/* Sibling #1a: Chevron Collapse / Expand Toggle */}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={t("sidebarView.headerToggleCollapse", { name: displayTitle })}
            disabled={!canCollapse}
            hitSlop={headerHitSlop}
            onHoverIn={() => setChevronHovered(true)}
            onHoverOut={() => setChevronHovered(false)}
            onPress={onToggle}
            style={({ pressed }) => [
              styles.sectionChevronBtn,
              {
                minWidth: isCompactOrTouch ? 28 : 20,
                minHeight: isCompactOrTouch ? 32 : 26,
                backgroundColor:
                  chevronHovered && canCollapse ? theme.colors.surface2 : "transparent",
              },
              pressed && canCollapse && styles.pressedDim,
            ]}
          >
            <TurningChevron
              open={expanded}
              size={13}
              color={
                chevronHovered && canCollapse
                  ? theme.colors.foreground
                  : theme.colors.foregroundMuted
              }
              animate={!isSearchOrFilterActive}
            />
          </Pressable>

          {/* Sibling #1b: Click Project Header -> Open Top Workspace */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("sidebarView.headerOpenTopWorkspace", { project: displayTitle })}
            onHoverIn={() => setTitleHovered(true)}
            onHoverOut={() => setTitleHovered(false)}
            onPress={onOpenTopWorkspace}
            style={({ pressed }) => [
              styles.sectionHeaderMainBtn,
              { minHeight: isCompactOrTouch ? 32 : 26 },
              pressed && styles.pressedDim,
            ]}
          >
            {headerTitleAndStats}
          </Pressable>
        </>
      ) : (
        /* Sibling #1: Collapse / Expand Toggle */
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
          <TurningChevron
            open={expanded}
            size={13}
            color={theme.colors.foregroundMuted}
            animate={!isSearchOrFilterActive}
          />
          {headerTitleAndStats}
        </Pressable>
      )}

      {/* Lightweight Running Summary */}
      {section.runningCount > 0 && section.id !== "status:running" ? (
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
          hitSlop={headerHitSlop}
          onHoverIn={() => setCostHovered(true)}
          onHoverOut={() => setCostHovered(false)}
          onPress={onOpenUsage}
          style={({ pressed }) => [
            styles.sectionCostBtn,
            {
              backgroundColor: costHovered ? theme.colors.surface2 : theme.colors.surface1,
              borderColor: costBorderColor,
            },
            pressed && styles.pressedDim,
          ]}
        >
          <Text
            numberOfLines={1}
            style={[
              styles.sectionCostText,
              {
                color: costTextColor,
                fontFamily: mono,
              },
            ]}
          >
            {costLabel}
          </Text>
        </Pressable>
      ) : null}

      {/* Sibling #3: Project Quick New Workspace (+) Action */}
      {onNewWorkspace ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("sidebarView.headerNewWorkspace", { project: displayTitle })}
          hitSlop={headerHitSlop}
          onHoverIn={() => setNewWsHovered(true)}
          onHoverOut={() => setNewWsHovered(false)}
          onPress={onNewWorkspace}
          style={({ pressed }) => [
            styles.sectionNewWorkspaceBtn,
            {
              width: isCompactOrTouch ? 28 : 22,
              height: isCompactOrTouch ? 28 : 22,
              backgroundColor: newWsHovered ? theme.colors.surface2 : "transparent",
            },
            pressed && styles.pressedDim,
          ]}
        >
          <Icon
            name="Plus"
            size={13}
            color={newWsHovered ? theme.colors.foreground : theme.colors.foregroundMuted}
          />
        </Pressable>
      ) : null}

      {/* Sibling #4: Section Reorder / Actions Menu */}
      {onOpenMenu ? (
        <HeaderActionIconButton
          icon="Ellipsis"
          label={t("sidebarView.sectionMenuButton", { name: displayTitle })}
          isCompactOrTouch={isCompactOrTouch}
          theme={theme}
          onPress={onOpenMenu}
        />
      ) : null}
    </View>
  );
});

const FilterSegmentButton = memo(function FilterSegmentButton({
  id,
  label,
  count,
  selected,
  isCompactOrTouch,
  mono,
  theme,
  onSelect,
}: {
  id: SidebarQuickFilter;
  label: string;
  count: number;
  selected: boolean;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onSelect(nextFilter: SidebarQuickFilter): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={`${label} ${count}`}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={() => onSelect(id)}
      style={({ pressed }) => [
        styles.filterSegmentItem,
        {
          height: isCompactOrTouch ? 26 : 20,
          backgroundColor: selected || hovered ? theme.colors.surface2 : "transparent",
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          styles.filterSegmentLabel,
          {
            color: selected || hovered ? theme.colors.foreground : theme.colors.foregroundMuted,
            fontWeight: selected ? "500" : "400",
          },
        ]}
      >
        {label}
      </Text>
      <Text
        numberOfLines={1}
        style={[
          styles.filterSegmentCount,
          {
            color: selected ? theme.colors.accent : theme.colors.foregroundMuted,
            fontFamily: mono,
          },
        ]}
      >
        {count}
      </Text>
    </Pressable>
  );
});

const FilterMenuTrigger = memo(function FilterMenuTrigger({
  buttonRef,
  active,
  expanded,
  alertCount,
  warnTone,
  label,
  isCompactOrTouch,
  mono,
  theme,
  onPress,
}: {
  buttonRef?: (node: unknown) => void;
  active: boolean;
  expanded: boolean;
  alertCount: number;
  warnTone: boolean;
  label: string;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const size = isCompactOrTouch ? 32 : 26;
  const hasCount = alertCount > 0;

  const accentColor = theme.colors.accent;

  let iconColor = theme.colors.foregroundMuted;
  if (hasCount) {
    iconColor = accentColor;
  } else if (hovered || active) {
    iconColor = theme.colors.foreground;
  }

  let badgeNode: React.ReactNode = null;
  if (hasCount) {
    badgeNode = (
      <Text
        numberOfLines={1}
        style={[styles.filterSegmentCount, { color: accentColor, fontFamily: mono }]}
      >
        {alertCount}
      </Text>
    );
  } else if (warnTone) {
    badgeNode = (
      <View style={[styles.toolbarBadgeDot, { backgroundColor: theme.colors.statusWarning }]} />
    );
  }

  return (
    <Pressable
      ref={buttonRef}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityLabel={label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.filterMenuTrigger,
        {
          minWidth: size,
          height: size,
          paddingHorizontal: hasCount ? 6 : 0,
          backgroundColor: hovered || active ? theme.colors.surface2 : "transparent",
          borderColor: hasCount ? accentColor : "transparent",
          borderWidth: hasCount ? 1 : 0,
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon name="ListFilter" size={14} color={iconColor} />
      {badgeNode}
    </Pressable>
  );
});

const ToolbarIconButton = memo(function ToolbarIconButton({
  buttonRef,
  icon,
  label,
  active = false,
  expanded,
  badgeDot = false,
  disabled = false,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  buttonRef?: (node: unknown) => void;
  icon: string;
  label: string;
  active?: boolean;
  expanded?: boolean;
  badgeDot?: boolean;
  disabled?: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const size = isCompactOrTouch ? 32 : 26;

  return (
    <Pressable
      ref={buttonRef}
      accessibilityRole="button"
      accessibilityState={expanded !== undefined ? { expanded } : undefined}
      accessibilityLabel={label}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      {...(Platform.OS === "web" ? ({ title: label } as Record<string, string>) : {})}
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
        size={14}
        color={
          (hovered || active) && !disabled ? theme.colors.foreground : theme.colors.foregroundMuted
        }
      />
      {badgeDot && !disabled ? (
        <View style={[styles.toolbarBadgeDot, { backgroundColor: theme.colors.accent }]} />
      ) : null}
    </Pressable>
  );
});

const DropdownChoiceItem = memo(function DropdownChoiceItem({
  icon,
  iconColor,
  label,
  labelColor,
  monoLabel = false,
  trailingText,
  trailingColor,
  mono,
  selected,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  icon?: string;
  iconColor?: string;
  label: string;
  labelColor?: string;
  monoLabel?: boolean;
  trailingText?: string;
  trailingColor?: string;
  mono?: string;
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
      accessibilityLabel={trailingText !== undefined ? `${label} ${trailingText}` : label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.dropdownItem,
        {
          minHeight: isCompactOrTouch ? 34 : 28,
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
            color={iconColor ?? (selected ? theme.colors.accent : theme.colors.foregroundMuted)}
          />
        ) : null}
      </View>
      <Text
        numberOfLines={1}
        style={[
          styles.dropdownItemLabel,
          {
            color: labelColor ?? theme.colors.foreground,
            fontWeight: selected ? "500" : "400",
            fontFamily: monoLabel && mono ? mono : undefined,
          },
        ]}
      >
        {label}
      </Text>
      {trailingText !== undefined ? (
        <Text
          numberOfLines={1}
          style={[
            styles.dropdownTrailingCount,
            {
              color: trailingColor ?? theme.colors.foregroundMuted,
              fontFamily: mono,
            },
          ]}
        >
          {trailingText}
        </Text>
      ) : null}
    </Pressable>
  );
});

const PerspectiveTriggerButton = memo(function PerspectiveTriggerButton({
  buttonRef,
  expanded,
  actingMemberId,
  isCompactOrTouch,
  mono,
  theme,
  pickerLabel,
  allLabel,
  onPress,
}: {
  buttonRef: (node: unknown) => void;
  expanded: boolean;
  actingMemberId: string | null;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  pickerLabel: string;
  allLabel: string;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      ref={buttonRef}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityLabel={pickerLabel}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.perspectiveTrigger,
        {
          minHeight: isCompactOrTouch ? 32 : 26,
          backgroundColor: expanded || hovered ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: expanded ? theme.colors.accent : theme.colors.border,
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon
        name={actingMemberId ? "UserCheck" : "Users"}
        size={13}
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
        {actingMemberId ? `@${actingMemberId}` : allLabel}
      </Text>
      <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
});

const ActiveSecondaryFilterPill = memo(function ActiveSecondaryFilterPill({
  buttonRef,
  filter,
  expanded,
  moreFiltersLabel,
  clearFilterLabel,
  isCompactOrTouch,
  mono,
  theme,
  onOpenMenu,
  onClear,
}: {
  buttonRef: (node: unknown) => void;
  filter: {
    id: SidebarQuickFilter;
    icon: string;
    label: string;
    count: number;
    mono?: boolean;
  };
  expanded: boolean;
  moreFiltersLabel: string;
  clearFilterLabel: string;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onOpenMenu(): void;
  onClear(): void;
}) {
  const [filterHovered, setFilterHovered] = useState(false);
  const [clearHovered, setClearHovered] = useState(false);
  const accentColor = filter.id === "unclaimed" ? theme.colors.statusWarning : theme.colors.accent;

  return (
    <View
      style={[
        styles.activeSecondaryFilterGroup,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: accentColor,
        },
      ]}
    >
      <Pressable
        ref={buttonRef}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${filter.label} ${filter.count} · ${moreFiltersLabel}`}
        onHoverIn={() => setFilterHovered(true)}
        onHoverOut={() => setFilterHovered(false)}
        onPress={() => {
          setFilterHovered(false);
          onOpenMenu();
        }}
        style={({ pressed }) => [
          styles.activeSecondaryFilterMain,
          {
            height: isCompactOrTouch ? 30 : 24,
            backgroundColor: filterHovered ? theme.colors.surface1 : "transparent",
          },
          pressed && styles.pressedDim,
        ]}
      >
        <Icon name={filter.icon} size={12} color={accentColor} />
        <Text
          numberOfLines={1}
          style={[
            styles.filterSegmentLabel,
            {
              color: theme.colors.foreground,
              fontWeight: "500",
              fontFamily: filter.mono ? mono : undefined,
            },
          ]}
        >
          {filter.label}
        </Text>
        <Text
          numberOfLines={1}
          style={[
            styles.filterSegmentCount,
            {
              color: accentColor,
              fontFamily: mono,
            },
          ]}
        >
          {filter.count}
        </Text>
        <Icon name="ChevronDown" size={11} color={theme.colors.foregroundMuted} />
      </Pressable>

      <View style={[styles.activeSecondaryDivider, { backgroundColor: theme.colors.border }]} />

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={clearFilterLabel}
        onHoverIn={() => setClearHovered(true)}
        onHoverOut={() => setClearHovered(false)}
        onPress={() => {
          setClearHovered(false);
          onClear();
        }}
        style={({ pressed }) => [
          styles.activeSecondaryClearBtn,
          {
            height: isCompactOrTouch ? 30 : 24,
            minWidth: isCompactOrTouch ? 28 : 22,
            backgroundColor: clearHovered ? theme.colors.surface1 : "transparent",
          },
          pressed && styles.pressedDim,
        ]}
      >
        <Icon
          name="X"
          size={12}
          color={clearHovered ? theme.colors.foreground : theme.colors.foregroundMuted}
        />
      </Pressable>
    </View>
  );
});

const SidebarHistoryNavControls = memo(function SidebarHistoryNavControls({
  canGoBack,
  canGoForward,
  backEntry,
  forwardEntry,
  isCompactOrTouch,
  theme,
  onToolbarBack,
  onToolbarForward,
  onShortcutBack,
  onShortcutForward,
  onArchiveShortcut,
}: {
  canGoBack: boolean;
  canGoForward: boolean;
  backEntry: NavHistoryEntry | null;
  forwardEntry: NavHistoryEntry | null;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onToolbarBack(): void;
  onToolbarForward(): void;
  onShortcutBack(): void;
  onShortcutForward(): void;
  onArchiveShortcut(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const useBracketHistoryShortcuts = useSidebarPreferenceSelector(
    (p) => p.useBracketHistoryShortcuts,
  );
  const shortcutLabels = useMemo(
    () => getHistoryShortcutLabels(useBracketHistoryShortcuts),
    [useBracketHistoryShortcuts],
  );
  const backTargetLabel = useMemo(() => formatNavHistoryEntryLabel(backEntry, t), [backEntry, t]);
  const forwardTargetLabel = useMemo(
    () => formatNavHistoryEntryLabel(forwardEntry, t),
    [forwardEntry, t],
  );

  const latestKeyboardHandlersRef = useRef({
    back: onShortcutBack,
    forward: onShortcutForward,
    archive: onArchiveShortcut,
  });
  latestKeyboardHandlersRef.current = {
    back: onShortcutBack,
    forward: onShortcutForward,
    archive: onArchiveShortcut,
  };

  useEffect(() => {
    return subscribeSidebarKeyboardShortcuts({
      useBracketShortcuts: useBracketHistoryShortcuts,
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
  }, [useBracketHistoryShortcuts]);

  let backLabel: string;
  if (backTargetLabel && shortcutLabels) {
    backLabel = t("sidebarView.navBackTo", {
      target: backTargetLabel,
      shortcut: shortcutLabels.back,
    });
  } else if (backTargetLabel) {
    backLabel = t("sidebarView.navBackToPlain", { target: backTargetLabel });
  } else if (shortcutLabels) {
    backLabel = t("sidebarView.navBack", { shortcut: shortcutLabels.back });
  } else {
    backLabel = t("sidebarView.navBackPlain");
  }

  let forwardLabel: string;
  if (forwardTargetLabel && shortcutLabels) {
    forwardLabel = t("sidebarView.navForwardTo", {
      target: forwardTargetLabel,
      shortcut: shortcutLabels.forward,
    });
  } else if (forwardTargetLabel) {
    forwardLabel = t("sidebarView.navForwardToPlain", { target: forwardTargetLabel });
  } else if (shortcutLabels) {
    forwardLabel = t("sidebarView.navForward", { shortcut: shortcutLabels.forward });
  } else {
    forwardLabel = t("sidebarView.navForwardPlain");
  }

  return (
    <>
      <ToolbarIconButton
        icon="ArrowLeft"
        label={backLabel}
        disabled={!canGoBack}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={onToolbarBack}
      />
      <ToolbarIconButton
        icon="ArrowRight"
        label={forwardLabel}
        disabled={!canGoForward}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={onToolbarForward}
      />
    </>
  );
});

const SidebarSoundTrigger = memo(function SidebarSoundTrigger({
  buttonRef,
  open,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  buttonRef: (node: unknown) => void;
  open: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const [soundPrefs] = useSoundPreferences();
  const nowMs = useSharedClockNowMs(RELATIVE_CLOCK_INTERVAL_MS);
  const soundDndActive = isSoundDndActive(soundPrefs, nowMs);

  let soundToolbarIcon: "Volume2" | "VolumeX" | "BellOff" = "Volume2";
  if (!soundPrefs.enabled || soundPrefs.muted) {
    soundToolbarIcon = "VolumeX";
  } else if (soundDndActive) {
    soundToolbarIcon = "BellOff";
  }

  return (
    <ToolbarIconButton
      buttonRef={buttonRef}
      icon={soundToolbarIcon}
      label={t("sidebarView.navSound")}
      active={open || soundPrefs.muted || soundDndActive}
      expanded={open}
      badgeDot={!soundPrefs.enabled || soundPrefs.muted || soundDndActive}
      isCompactOrTouch={isCompactOrTouch}
      theme={theme}
      onPress={onPress}
    />
  );
});

const SidebarSoundDropdownContent = memo(function SidebarSoundDropdownContent({
  hasPrimaryHost,
  isCompactOrTouch,
  mono,
  theme,
  onCloseMenus,
  onOpenSettings,
}: {
  hasPrimaryHost: boolean;
  isCompactOrTouch: boolean;
  mono: string;
  theme: PluginTheme;
  onCloseMenus(): void;
  onOpenSettings(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const [soundPrefs] = useSoundPreferences();
  const nowMs = useSharedClockNowMs(RELATIVE_CLOCK_INTERVAL_MS);
  const soundDndActive = isSoundDndActive(soundPrefs, nowMs);
  const soundDndRemainingMin = useMemo(() => {
    if (!soundDndActive || typeof soundPrefs.dndUntil !== "number") {
      return 0;
    }
    return Math.max(1, Math.ceil((soundPrefs.dndUntil - nowMs) / 60_000));
  }, [nowMs, soundDndActive, soundPrefs.dndUntil]);

  let soundStatusSummary = t("sidebarView.soundStatusActive", {
    volume: Math.round(soundPrefs.volume * 100),
  });
  if (!soundPrefs.enabled) {
    soundStatusSummary = t("sidebarView.soundStatusDisabled");
  } else if (soundPrefs.muted) {
    soundStatusSummary = t("sidebarView.soundStatusMuted");
  } else if (soundDndActive) {
    soundStatusSummary = t("sidebarView.soundStatusDnd", { minutes: soundDndRemainingMin });
  }

  return (
    <>
      <Text
        numberOfLines={1}
        style={[styles.dropdownSectionLabel, { color: theme.colors.foreground }]}
      >
        {t("sidebarView.soundMenuTitle")}
      </Text>
      <Text
        numberOfLines={1}
        style={[
          styles.dropdownSectionLabel,
          { color: theme.colors.foregroundMuted, fontFamily: mono },
        ]}
      >
        {soundStatusSummary}
      </Text>
      <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
      <DropdownChoiceItem
        icon={soundPrefs.muted ? "Volume2" : "VolumeX"}
        label={
          soundPrefs.muted ? t("sidebarView.soundToggleUnmute") : t("sidebarView.soundToggleMute")
        }
        selected={soundPrefs.muted}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={() => {
          toggleSoundMuted();
          onCloseMenus();
        }}
      />
      <DropdownChoiceItem
        icon="BellOff"
        label={t("sidebarView.soundDnd30m")}
        selected={false}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={() => {
          setSoundDndMinutes(30);
          refreshSharedClockNowMs(RELATIVE_CLOCK_INTERVAL_MS);
          onCloseMenus();
        }}
      />
      <DropdownChoiceItem
        icon="BellOff"
        label={t("sidebarView.soundDnd1h")}
        selected={false}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={() => {
          setSoundDndMinutes(60);
          refreshSharedClockNowMs(RELATIVE_CLOCK_INTERVAL_MS);
          onCloseMenus();
        }}
      />
      {soundDndActive ? (
        <DropdownChoiceItem
          icon="Volume2"
          label={t("sidebarView.soundClearDnd")}
          selected={false}
          isCompactOrTouch={isCompactOrTouch}
          theme={theme}
          onPress={() => {
            setSoundDndMinutes(null);
            refreshSharedClockNowMs(RELATIVE_CLOCK_INTERVAL_MS);
            onCloseMenus();
          }}
        />
      ) : null}
      {hasPrimaryHost ? (
        <>
          <View style={[styles.dropdownDivider, { backgroundColor: theme.colors.border }]} />
          <DropdownChoiceItem
            icon="Settings"
            label={t("sidebarView.soundOpenSettings")}
            selected={false}
            isCompactOrTouch={isCompactOrTouch}
            theme={theme}
            onPress={onOpenSettings}
          />
        </>
      ) : null}
    </>
  );
});

const CompactSegmentedRow = memo(function CompactSegmentedRow<T extends string>({
  label,
  options,
  value,
  isCompactOrTouch,
  theme,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onChange(next: T): void;
}) {
  return (
    <View style={styles.compactAxisBlock}>
      <Text numberOfLines={1} style={[styles.compactAxisLabel, { color: theme.colors.foreground }]}>
        {label}
      </Text>
      <View
        style={[
          styles.compactSegmentedTrack,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
          },
        ]}
      >
        {options.map((opt) => {
          const selected = opt.value === value;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={`${label}: ${opt.label}`}
              onPress={() => onChange(opt.value)}
              style={({ pressed }) => [
                styles.compactSegmentedBtn,
                {
                  minHeight: isCompactOrTouch ? 26 : 22,
                  backgroundColor: selected ? theme.colors.surface2 : "transparent",
                },
                pressed && styles.pressedDim,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.compactSegmentedText,
                  {
                    color: selected ? theme.colors.accent : theme.colors.foregroundMuted,
                    fontWeight: selected ? "500" : "400",
                  },
                ]}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}) as <T extends string>(props: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onChange(next: T): void;
}) => React.ReactElement;

const FieldPlacementPickerRow = memo(function FieldPlacementPickerRow({
  label,
  value,
  choices,
  isCompactOrTouch,
  theme,
  onChange,
}: {
  label: string;
  value: SidebarFieldPlacement;
  choices: readonly { value: SidebarFieldPlacement; label: string }[];
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onChange(next: SidebarFieldPlacement): void;
}) {
  return (
    <View style={[styles.placementRow, { minHeight: isCompactOrTouch ? 30 : 26 }]}>
      <Text numberOfLines={1} style={[styles.placementLabel, { color: theme.colors.foreground }]}>
        {label}
      </Text>
      <View
        style={[
          styles.placementTrack,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
          },
        ]}
      >
        {choices.map((ch) => {
          const selected = ch.value === value;
          return (
            <Pressable
              key={ch.value}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={`${label}: ${ch.label}`}
              onPress={() => onChange(ch.value)}
              style={({ pressed }) => [
                styles.placementPill,
                {
                  minHeight: isCompactOrTouch ? 22 : 18,
                  backgroundColor: selected ? theme.colors.surface2 : "transparent",
                },
                pressed && styles.pressedDim,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.placementPillText,
                  {
                    color: selected ? theme.colors.accent : theme.colors.foregroundMuted,
                    fontWeight: selected ? "500" : "400",
                  },
                ]}
              >
                {ch.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});

const ShowMoreRow = memo(function ShowMoreRow({
  hiddenCount,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  hiddenCount: number;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const label = t("sidebarView.showMoreRows", { count: hiddenCount });
  const [hovered, setHovered] = useState(false);
  const contentColor = hovered ? theme.colors.foreground : theme.colors.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.showMoreRow,
        { minHeight: isCompactOrTouch ? 32 : 26 },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon name="ChevronDown" size={12} color={contentColor} />
      <Text style={[styles.showMoreText, { color: contentColor }]}>{label}</Text>
    </Pressable>
  );
});

const GroupDropSlot = memo(function GroupDropSlot({
  groupId,
  slotKey,
  dropEnabled,
  isBody = false,
  theme,
  onDropProject,
  onLayout,
  children,
}: {
  groupId: string | null;
  slotKey: string;
  dropEnabled: boolean;
  isBody?: boolean;
  theme: PluginTheme;
  onDropProject(payload: SidebarProjectDragPayload, targetGroupId: string | null): void;
  onLayout?(event: LayoutChangeEvent): void;
  children: React.ReactNode;
}) {
  const canAccept = useCallback(
    (payload: SidebarProjectDragPayload): boolean => {
      if (!dropEnabled) return false;
      return payload.sourceGroupId !== groupId;
    },
    [dropEnabled, groupId],
  );

  const handleDrop = useCallback(
    (payload: SidebarProjectDragPayload) => {
      onDropProject(payload, groupId);
    },
    [groupId, onDropProject],
  );

  const { dropRef, isDropHovered } = useWebProjectDropTarget({
    enabled: dropEnabled,
    targetId: slotKey,
    canAccept,
    onDrop: handleDrop,
  });

  return (
    <View
      ref={dropRef}
      onLayout={onLayout}
      style={[
        isBody ? styles.dropBodyInner : styles.dropHeaderInner,
        {
          borderColor: isDropHovered ? theme.colors.accent : "transparent",
          backgroundColor: isDropHovered ? theme.colors.surface1 : "transparent",
        },
      ]}
    >
      {children}
    </View>
  );
});

const ProjectDropSlot = memo(function ProjectDropSlot({
  targetProject,
  siblingKeys,
  targetIndex,
  dropEnabled,
  theme,
  onDropProject,
  onLayout,
  children,
}: {
  targetProject: SidebarProjectBucket;
  siblingKeys: readonly string[];
  targetIndex: number;
  dropEnabled: boolean;
  theme: PluginTheme;
  onDropProject(
    payload: SidebarProjectDragPayload,
    targetProject: SidebarProjectBucket,
    siblingKeys: readonly string[],
    targetIndex: number,
  ): void;
  onLayout?(event: LayoutChangeEvent): void;
  children: React.ReactNode;
}) {
  const canAccept = useCallback(
    (payload: SidebarProjectDragPayload): boolean => {
      if (!dropEnabled) return false;
      return payload.projectKey !== targetProject.projectKey;
    },
    [dropEnabled, targetProject.projectKey],
  );

  const handleDrop = useCallback(
    (payload: SidebarProjectDragPayload) => {
      onDropProject(payload, targetProject, siblingKeys, targetIndex);
    },
    [onDropProject, siblingKeys, targetIndex, targetProject],
  );

  const { dropRef, isDropHovered } = useWebProjectDropTarget({
    enabled: dropEnabled,
    targetId: `proj:${targetProject.projectKey}`,
    canAccept,
    onDrop: handleDrop,
  });

  return (
    <View
      ref={dropRef}
      onLayout={onLayout}
      style={[
        styles.dropHeaderInner,
        {
          borderColor: isDropHovered ? theme.colors.accent : "transparent",
          backgroundColor: isDropHovered ? theme.colors.surface1 : "transparent",
        },
      ]}
    >
      {children}
    </View>
  );
});

const SectionDragSlot = memo(function SectionDragSlot({
  groupBy,
  sectionId,
  title,
  dragEnabled,
  theme,
  onDropSection,
  children,
}: {
  groupBy: string;
  sectionId: string;
  title: string;
  dragEnabled: boolean;
  theme: PluginTheme;
  onDropSection(targetSectionId: string, fromSectionId: string, position: "before" | "after"): void;
  children: React.ReactNode;
}) {
  const dragRef = useWebSectionDragSource({
    enabled: dragEnabled,
    payload: { groupBy, sectionId, title },
  });

  const handleDrop = useCallback(
    (fromSectionId: string, position: "before" | "after") => {
      onDropSection(sectionId, fromSectionId, position);
    },
    [onDropSection, sectionId],
  );

  const { dropRef, dropIndicatorPosition } = useWebSectionDropTarget({
    enabled: dragEnabled,
    groupBy,
    targetSectionId: sectionId,
    onDrop: handleDrop,
  });

  const mergedRef = useCallback(
    (node: unknown) => {
      dragRef(node);
      dropRef(node);
    },
    [dragRef, dropRef],
  );

  return (
    <View ref={mergedRef} style={styles.sectionDropSlot}>
      {dropIndicatorPosition === "before" ? (
        <View
          pointerEvents="none"
          style={[styles.sectionDropLineTop, { backgroundColor: theme.colors.accent }]}
        />
      ) : null}
      {children}
      {dropIndicatorPosition === "after" ? (
        <View
          pointerEvents="none"
          style={[styles.sectionDropLineBottom, { backgroundColor: theme.colors.accent }]}
        />
      ) : null}
    </View>
  );
});

const SectionMenuModal = memo(function SectionMenuModal({
  target,
  reorderableIds,
  hasCustomOrder,
  onMoveStep,
  onResetOrder,
  onClose,
  theme,
}: {
  target: { id: string; title: string } | null;
  reorderableIds: readonly string[];
  hasCustomOrder: boolean;
  onMoveStep(sectionId: string, direction: -1 | 1): void;
  onResetOrder(): void;
  onClose(): void;
  theme: PluginTheme;
}) {
  const { t } = useTeamCollabTranslation();
  const idx = target ? reorderableIds.indexOf(target.id) : -1;
  const canMoveUp = idx > 0;
  const canMoveDown = idx >= 0 && idx < reorderableIds.length - 1;

  useEffect(() => {
    if (target !== null && !canMoveUp && !canMoveDown && !hasCustomOrder) {
      onClose();
    }
  }, [canMoveDown, canMoveUp, hasCustomOrder, onClose, target]);

  return (
    <Modal
      title={target?.title ?? ""}
      open={target !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={styles.sectionMenuContent}>
        {target ? (
          <>
            {canMoveUp ? (
              <ModalMenuItem
                label={t("sidebarView.sectionMenuMoveUp")}
                icon="ArrowUp"
                onPress={() => {
                  onMoveStep(target.id, -1);
                  onClose();
                }}
                theme={theme}
              />
            ) : null}
            {canMoveDown ? (
              <ModalMenuItem
                label={t("sidebarView.sectionMenuMoveDown")}
                icon="ArrowDown"
                onPress={() => {
                  onMoveStep(target.id, 1);
                  onClose();
                }}
                theme={theme}
              />
            ) : null}
            {hasCustomOrder ? (
              <>
                {canMoveUp || canMoveDown ? (
                  <View
                    style={[styles.sectionMenuDivider, { backgroundColor: theme.colors.border }]}
                  />
                ) : null}
                <ModalMenuItem
                  label={t("sidebarView.sectionMenuResetOrder")}
                  icon="RotateCcw"
                  onPress={() => {
                    onResetOrder();
                    onClose();
                  }}
                  theme={theme}
                />
              </>
            ) : null}
          </>
        ) : null}
      </Modal.Content>
    </Modal>
  );
});

function resolveUrgencyDotSpec(
  items: readonly SidebarWorkspaceItem[],
  expanded: boolean,
  theme: PluginTheme,
  t: (
    key:
      | "sidebarView.urgencyWaitingPermission"
      | "sidebarView.urgencyNeedsInput"
      | "sidebarView.urgencyError"
      | "sidebarView.urgencyUnread"
      | "sidebarView.urgencyRunning",
  ) => string,
): { color: string; label: string } | null {
  if (expanded) return null;
  const urgency = resolveSectionUrgency(items);
  if (urgency === "waiting_permission") {
    return {
      color: theme.colors.statusWarning,
      label: t("sidebarView.urgencyWaitingPermission"),
    };
  }
  if (urgency === "needs_input") {
    return { color: theme.colors.statusWarning, label: t("sidebarView.urgencyNeedsInput") };
  }
  if (urgency === "error") {
    return { color: theme.colors.statusDanger, label: t("sidebarView.urgencyError") };
  }
  if (urgency === "unread") {
    return {
      color: resolveIdentityForeground("sky", isDarkSurface(theme.colors.surface0)),
      label: t("sidebarView.urgencyUnread"),
    };
  }
  if (urgency === "running") {
    return { color: theme.colors.accent, label: t("sidebarView.urgencyRunning") };
  }
  return null;
}

const HeaderActionIconButton = memo(function HeaderActionIconButton({
  icon,
  label,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  icon: string;
  label: string;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const size = isCompactOrTouch ? 28 : 22;
  const hitSlop = isCompactOrTouch ? { top: 2, bottom: 2, left: 4, right: 4 } : 4;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={hitSlop}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.headerActionBtn,
        {
          width: size,
          height: size,
          backgroundColor: hovered || pressed ? theme.colors.surface2 : "transparent",
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon
        name={icon}
        size={13}
        color={hovered ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
    </Pressable>
  );
});

const CustomGroupHeaderBar = memo(function CustomGroupHeaderBar({
  group,
  workspaceCount,
  runningCount,
  allItems,
  expanded,
  canCollapse,
  isSubgroup,
  isCompactOrTouch,
  headerFontSize,
  mono,
  theme,
  onToggle,
  onOpenMenu,
}: {
  group: Group;
  workspaceCount: number;
  runningCount: number;
  allItems: readonly SidebarWorkspaceItem[];
  expanded: boolean;
  canCollapse: boolean;
  isSubgroup: boolean;
  isCompactOrTouch: boolean;
  headerFontSize: number;
  mono: string;
  theme: PluginTheme;
  onToggle(): void;
  onOpenMenu(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const urgencyDot = resolveUrgencyDotSpec(allItems, expanded, theme, t);
  const titleColor = headingNameColor(
    { color: group.color, icon: group.icon },
    theme,
    theme.colors.foreground,
  );

  return (
    <View style={[styles.sectionHeaderOuter, isSubgroup && styles.subgroupHeaderIndent]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={group.name}
        disabled={!canCollapse}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.sectionHeaderMainBtn,
          { minHeight: isCompactOrTouch ? 32 : 26 },
          pressed && canCollapse && styles.pressedDim,
        ]}
      >
        <TurningChevron
          open={expanded}
          size={13}
          color={theme.colors.foregroundMuted}
          animate={canCollapse}
        />
        <HeadingMark
          appearance={{ color: group.color, icon: group.icon }}
          theme={theme}
          fontSize={12}
          fallbackIcon={expanded ? "FolderOpen" : "Folder"}
        />
        <Text
          numberOfLines={1}
          style={[styles.sectionHeaderTitle, { color: titleColor, fontSize: headerFontSize }]}
        >
          {group.name}
        </Text>
        <Text
          numberOfLines={1}
          style={[
            styles.sectionHeaderCount,
            { color: theme.colors.foregroundMuted, fontFamily: mono },
          ]}
        >
          {workspaceCount}
        </Text>
        {urgencyDot ? (
          <View
            accessibilityLabel={urgencyDot.label}
            style={[styles.sectionUrgencyDot, { backgroundColor: urgencyDot.color }]}
          />
        ) : null}
      </Pressable>

      {runningCount > 0 ? (
        <Text
          numberOfLines={1}
          style={[styles.sectionRunningStat, { color: theme.colors.accent, fontFamily: mono }]}
        >
          {t("sidebarView.headerRunningCount", { count: runningCount })}
        </Text>
      ) : null}

      <HeaderActionIconButton
        icon="Ellipsis"
        label={t("sidebarView.projectGroupActions", { name: group.name })}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={onOpenMenu}
      />
    </View>
  );
});

const ProjectSectionHeaderBar = memo(function ProjectSectionHeaderBar({
  project,
  displayTitle,
  appearance,
  expanded,
  canCollapse,
  indentLevel,
  showHostBadge,
  dragEnabled,
  isCompactOrTouch,
  isDark,
  headerFontSize,
  mono,
  theme,
  onToggle,
  onOpenTopWorkspace,
  onNewWorkspace,
  onOpenMenu,
}: {
  project: SidebarProjectBucket;
  displayTitle: string;
  appearance: { color: Group["color"]; icon: Group["icon"] };
  expanded: boolean;
  canCollapse: boolean;
  indentLevel: 0 | 1;
  showHostBadge: boolean;
  dragEnabled: boolean;
  isCompactOrTouch: boolean;
  isDark: boolean;
  headerFontSize: number;
  mono: string;
  theme: PluginTheme;
  onToggle(): void;
  onOpenTopWorkspace?: () => void;
  onNewWorkspace?: () => void;
  onOpenMenu(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const [chevronHovered, setChevronHovered] = useState(false);
  const [titleHovered, setTitleHovered] = useState(false);
  const urgencyDot = resolveUrgencyDotSpec(project.items, expanded, theme, t);
  const titleColor = headingNameColor(appearance, theme, theme.colors.foregroundMuted);
  const hostColor = resolveHostIdentityColor(project.hostId, isDark);

  const dragRef = useWebProjectDragSource({
    enabled: dragEnabled,
    payload: {
      projectKey: project.projectKey,
      sourceGroupId: project.groupId,
      title: displayTitle,
    },
  });

  const headerTitleAndStats = (
    <>
      <HeadingMark appearance={appearance} theme={theme} fontSize={12} />
      <Text
        numberOfLines={1}
        style={[
          styles.sectionHeaderTitle,
          {
            color: onOpenTopWorkspace && titleHovered ? theme.colors.foreground : titleColor,
            fontSize: headerFontSize,
          },
        ]}
      >
        {displayTitle}
      </Text>
      {showHostBadge ? (
        <View style={styles.projectHostTag}>
          <Icon name="Server" size={10} color={hostColor} />
          <Text
            numberOfLines={1}
            style={[styles.projectHostTagText, { color: hostColor, fontFamily: mono }]}
          >
            {project.hostName ?? project.hostId}
          </Text>
        </View>
      ) : null}
      <Text
        numberOfLines={1}
        style={[
          styles.sectionHeaderCount,
          { color: theme.colors.foregroundMuted, fontFamily: mono },
        ]}
      >
        {project.items.length}
      </Text>
      {urgencyDot ? (
        <View
          accessibilityLabel={urgencyDot.label}
          style={[styles.sectionUrgencyDot, { backgroundColor: urgencyDot.color }]}
        />
      ) : null}
    </>
  );

  return (
    <View
      ref={dragRef}
      style={[styles.sectionHeaderOuter, indentLevel > 0 ? styles.subgroupHeaderIndent : undefined]}
    >
      {onOpenTopWorkspace ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            accessibilityLabel={t("sidebarView.headerToggleCollapse", { name: displayTitle })}
            disabled={!canCollapse}
            hitSlop={4}
            onHoverIn={() => setChevronHovered(true)}
            onHoverOut={() => setChevronHovered(false)}
            onPress={onToggle}
            style={({ pressed }) => [
              styles.sectionChevronBtn,
              {
                minWidth: isCompactOrTouch ? 28 : 20,
                minHeight: isCompactOrTouch ? 32 : 26,
                backgroundColor:
                  chevronHovered && canCollapse ? theme.colors.surface2 : "transparent",
              },
              pressed && canCollapse && styles.pressedDim,
            ]}
          >
            <TurningChevron
              open={expanded}
              size={13}
              color={
                chevronHovered && canCollapse
                  ? theme.colors.foreground
                  : theme.colors.foregroundMuted
              }
              animate={canCollapse}
            />
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("sidebarView.headerOpenTopWorkspace", { project: displayTitle })}
            onHoverIn={() => setTitleHovered(true)}
            onHoverOut={() => setTitleHovered(false)}
            onPress={onOpenTopWorkspace}
            style={({ pressed }) => [
              styles.sectionHeaderMainBtn,
              { minHeight: isCompactOrTouch ? 32 : 26 },
              pressed && styles.pressedDim,
            ]}
          >
            {headerTitleAndStats}
          </Pressable>
        </>
      ) : (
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
          <TurningChevron
            open={expanded}
            size={13}
            color={theme.colors.foregroundMuted}
            animate={canCollapse}
          />
          {headerTitleAndStats}
        </Pressable>
      )}

      {project.runningCount > 0 ? (
        <Text
          numberOfLines={1}
          style={[styles.sectionRunningStat, { color: theme.colors.accent, fontFamily: mono }]}
        >
          {t("sidebarView.headerRunningCount", { count: project.runningCount })}
        </Text>
      ) : null}

      {onNewWorkspace ? (
        <HeaderActionIconButton
          icon="Plus"
          label={t("sidebarView.newWorkspaceInProject", { name: displayTitle })}
          isCompactOrTouch={isCompactOrTouch}
          theme={theme}
          onPress={onNewWorkspace}
        />
      ) : null}

      <HeaderActionIconButton
        icon="Ellipsis"
        label={t("sidebarView.projectActions", { name: displayTitle })}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={onOpenMenu}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    position: "relative",
    overflow: "hidden",
    zIndex: 0,
  },
  overlayDismissBackdrop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  overlayLayer: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  overlayLayerWeb: {
    zIndex: 50,
  },
  overlayFilterSlot: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 8,
  },
  topChrome: {
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: 6,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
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
    gap: 4,
    paddingHorizontal: 8,
    borderRadius: 6,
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
    flexShrink: 0,
  },
  toolbarIconBtn: {
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  toolbarBadgeDot: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 5,
    height: 5,
    borderRadius: 999,
  },
  filterToolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 4,
  },
  filterPrimaryGroup: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    overflow: "hidden",
  },
  filterSegmentTrack: {
    flexDirection: "row",
    alignItems: "center",
    padding: 2,
    borderRadius: 6,
    borderWidth: 1,
    gap: 2,
    flexShrink: 1,
    minWidth: 0,
    overflow: "hidden",
  },
  filterSegmentItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    borderRadius: 4,
    flexShrink: 1,
    minWidth: 0,
  },
  filterSegmentLabel: {
    fontSize: 11,
    flexShrink: 1,
  },
  filterSegmentCount: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  filterMenuTrigger: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    borderRadius: 6,
    flexShrink: 0,
  },
  activeSecondaryFilterGroup: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
    borderRadius: 6,
    borderWidth: 1,
    overflow: "hidden",
  },
  activeSecondaryFilterMain: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingLeft: 6,
    paddingRight: 4,
    flexShrink: 1,
    minWidth: 0,
  },
  activeSecondaryDivider: {
    width: StyleSheet.hairlineWidth,
    height: 12,
  },
  activeSecondaryClearBtn: {
    alignItems: "center",
    justifyContent: "center",
  },
  utilityActionsGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    borderRadius: 6,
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
  toolbarDropdownMenu: {
    position: "absolute",
    minWidth: DEFAULT_DROPDOWN_MIN_WIDTH,
    maxWidth: DEFAULT_DROPDOWN_MAX_WIDTH,
    padding: 4,
    borderRadius: 8,
    borderWidth: 1,
    elevation: 8,
  },
  toolbarDropdownScrollContent: {
    gap: 2,
  },
  compactAxisBlock: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    gap: 4,
  },
  compactAxisLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  compactSegmentedTrack: {
    flexDirection: "row",
    alignItems: "center",
    padding: 2,
    borderRadius: 6,
    borderWidth: 1,
    gap: 2,
  },
  compactSegmentedBtn: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
    borderRadius: 4,
  },
  compactSegmentedText: {
    fontSize: 11,
  },
  placementRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  placementLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: 11,
    fontWeight: "400",
  },
  placementTrack: {
    flexDirection: "row",
    alignItems: "center",
    padding: 2,
    borderRadius: 6,
    borderWidth: 1,
    gap: 2,
    flexShrink: 0,
  },
  placementPill: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 6,
    borderRadius: 4,
  },
  placementPillText: {
    fontSize: 10,
  },
  toolbarDropdownLeft: {
    left: 8,
  },
  toolbarDropdownRight: {
    right: 8,
  },
  dropdownSectionLabel: {
    fontSize: 11,
    fontWeight: "500",
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 2,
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
  dropdownTrailingCount: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
    marginLeft: 8,
  },
  dropdownDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4,
  },
  shippedBanner: {
    marginHorizontal: 8,
    marginTop: 4,
    padding: 8,
    borderRadius: 8,
    borderWidth: 1,
    gap: 6,
  },
  shippedBannerTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  shippedBannerText: {
    flex: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  shippedMoreBadge: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  shippedDismissBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  shippedBannerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 6,
  },
  personalCopyBanner: {
    marginHorizontal: 4,
    marginTop: 4,
    marginBottom: 8,
    padding: 8,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  personalCopyBannerTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  personalCopyBannerText: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    lineHeight: 16,
  },
  personalCopyDismissBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  personalCopyBannerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
  dropConfirmBanner: {
    marginHorizontal: 8,
    marginTop: 8,
    padding: 8,
    borderRadius: 8,
    borderWidth: 1,
    gap: 8,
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
    minHeight: 0,
  },
  listScrollContent: {
    position: "relative",
    paddingHorizontal: 6,
    paddingTop: 4,
    paddingBottom: 56,
  },
  stickyHeaderSlot: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  sectionBodySlot: {
    marginBottom: 8,
  },
  dropHeaderInner: {
    borderRadius: 6,
    borderWidth: 1,
  },
  dropBodyInner: {
    borderRadius: 8,
    borderWidth: 1,
  },
  sectionHeaderOuter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 4,
    overflow: "hidden",
  },
  sectionChevronBtn: {
    borderRadius: 4,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  sectionHeaderMainBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  sectionNewWorkspaceBtn: {
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  sectionDropSlot: {
    position: "relative",
  },
  sectionDropLineTop: {
    position: "absolute",
    top: 0,
    left: 6,
    right: 6,
    height: 2,
    borderRadius: 1,
    zIndex: 40,
  },
  sectionDropLineBottom: {
    position: "absolute",
    bottom: 0,
    left: 6,
    right: 6,
    height: 2,
    borderRadius: 1,
    zIndex: 40,
  },
  sectionMenuContent: {
    paddingHorizontal: 12,
    paddingVertical: 12,
    gap: 2,
  },
  sectionMenuDivider: {
    height: 1,
    marginVertical: 6,
  },
  sectionHeaderTitle: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
    minWidth: 0,
  },
  sectionHeaderCount: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  sectionUrgencyDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  sectionRunningStat: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  sectionCostBtn: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  sectionCostText: {
    fontSize: 11,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  sectionRowsStack: {
    paddingHorizontal: 2,
  },
  subgroupBlock: {
    marginTop: 2,
  },
  subgroupHeaderIndent: {
    paddingLeft: 14,
  },
  nestedProjectRowsIndent: {
    paddingLeft: 8,
  },
  headerActionBtn: {
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  projectHostTag: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 1,
  },
  projectHostTagText: {
    fontSize: 10,
    flexShrink: 1,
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
  showMoreRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    marginHorizontal: 6,
    marginTop: 2,
    borderRadius: 6,
  },
  showMoreText: {
    fontSize: 11,
  },
  disabledDim: {
    opacity: 0.5,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
