import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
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
import { getPaseoClient, openExternalUrl, type PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { pickReadableForeground } from "./appearance.js";
import { verifyWorkspaceArchiveResult } from "../shared/batch-archive.js";
import {
  formatTeamWorkspaceLabel,
  MAX_WORKSPACE_NOTE_CODE_POINTS,
  serializeWorkspaceSoundOverrideMetadata,
  SOUND_PACK_IDS,
  SYSTEM_BOT_MEMBER_ID,
  WORKSPACE_ICON_NAMES,
  type IdentityColorName,
  type SidebarCustomFields,
  type SidebarDensityMode,
  type SidebarFieldPlacements,
  type SidebarIndentation,
  type SidebarLabelLimit,
  type SidebarRowHeight,
  type SidebarTextSize,
  type SoundPackId,
  type TeamMemberProfile,
  type WorkspaceSoundOverride,
} from "../shared/contracts.js";
import {
  filterDisplayWorkspaceLabels,
  resolveEffectiveFieldPlacements,
  resolveEffectiveRowFields,
  resolveSidebarDensityMetrics,
} from "../shared/faceted-filters.js";
import {
  hashIdentityColor,
  IDENTITY_COLOR_NAMES,
  isDarkSurface,
  resolveHostIdentityColor,
  resolveIdentityBaseColor,
  resolveIdentityForeground,
  resolveIdentityTint,
  resolveMemberIdentityColor,
  resolveMergedStatusColor,
  resolveWorkspaceLabelColors,
} from "../shared/identity-palette.js";
import {
  isActionableCommitBlock,
  requiresTeammateRunningConfirmation,
  resolveWorkspaceHandoffSignal,
  resolveWorkspaceInteractionAtMs,
  resolveWorkspaceRunningState,
  resolveWorkspaceStatusBucket,
  type SidebarGroupBy,
  type SidebarSortBy,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";
import {
  buildWorkspaceDetailModel,
  MAX_INLINE_ISSUE_CHIPS,
} from "../shared/workspace-detail-model.js";
import { formatHandoffBriefText } from "./handoff-card.js";
import {
  callHostHandoffClaim,
  getTeamCollabHostEntry,
  refreshHostSnapshot,
} from "./host-registry.js";
import { formatHandoffConflictMessage, useTeamCollabTranslation } from "./messages.js";
import {
  assignCrossHostWorkspace,
  saveCrossHostWorkspaceAppearance,
  saveCrossHostWorkspaceNote,
  saveCrossHostWorkspaceSoundOverride,
  setOptimisticCrossHostOwner,
  useWorkspaceSoundOverride,
} from "./remote-workspaces.js";
import {
  computeCacheWarmthDisplay,
  computeRunElapsedParts,
  formatCompactNumber,
  formatDurationMs,
  formatUsd,
  InteractiveLinkChip,
  monoFontFamily,
  StatusSpinner,
  WorkspaceLabelPill,
} from "./ui-primitives.js";
import {
  canShowFloatingDetailCard,
  getDefaultMemberId,
  showFloatingDetailCard,
  togglePinnedWorkspace,
  useActiveReorderDrag,
  useActiveWorkspaceDrag,
  useWebReorderDragHandle,
  useWebReorderDropTarget,
  useWebWorkspaceDragSource,
  type FloatingDetailCardHandle,
  type FloatingDetailCardUpdateSpec,
  type FloatingDetailLabelStyleSpec,
  type FloatingDetailRowSpec,
} from "./web.js";

const ARCHIVE_CONFIRM_TIMEOUT_MS = 5_000;
export const MAX_SIDEBAR_ROW_VISIBLE_LABELS = 2;

const COLOR_LABEL_KEYS = Object.freeze({
  violet: "sidebarRow.colorViolet",
  sky: "sidebarRow.colorSky",
  emerald: "sidebarRow.colorEmerald",
  orange: "sidebarRow.colorOrange",
  pink: "sidebarRow.colorPink",
  indigo: "sidebarRow.colorIndigo",
  teal: "sidebarRow.colorTeal",
  red: "sidebarRow.colorRed",
  amber: "sidebarRow.colorAmber",
  blue: "sidebarRow.colorBlue",
} as const);

const ICON_LABEL_KEYS = Object.freeze({
  Rocket: "sidebarRow.iconRocket",
  Bug: "sidebarRow.iconBug",
  Flame: "sidebarRow.iconFlame",
  Wrench: "sidebarRow.iconWrench",
  Sparkles: "sidebarRow.iconSparkles",
  Code2: "sidebarRow.iconCode2",
  Terminal: "sidebarRow.iconTerminal",
  Database: "sidebarRow.iconDatabase",
  Globe: "sidebarRow.iconGlobe",
  Server: "sidebarRow.iconServer",
  Shield: "sidebarRow.iconShield",
  FlaskConical: "sidebarRow.iconFlaskConical",
  Layers: "sidebarRow.iconLayers",
  Package: "sidebarRow.iconPackage",
  BookOpen: "sidebarRow.iconBookOpen",
  Star: "sidebarRow.iconStar",
} as const);

export function computeFloatingMenuPlacement(
  rowY: number,
  boundsTop: number,
  boundsBottom: number,
): { readonly openUpward: boolean; readonly maxHeight: number } {
  // Reserve 10px for floatingMenu outer padding (4*2) + border (1*2)
  const spaceBelow = boundsBottom - (rowY + 32) - 18;
  const spaceAbove = rowY - boundsTop - 18;
  if (spaceBelow < 280 && spaceAbove > spaceBelow) {
    return {
      openUpward: true,
      maxHeight: Math.max(80, Math.min(360, spaceAbove)),
    };
  }
  return {
    openUpward: false,
    maxHeight: Math.max(80, Math.min(360, spaceBelow)),
  };
}

type MenuSubmode = "main" | "assign" | "customize" | "sound";

type PendingTeammateAction =
  | { readonly kind: "assign"; readonly targetMemberId: string | null }
  | { readonly kind: "archive" };

export interface MeasurableView {
  measureInWindow?: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
}

export interface RowOverlayPlacement {
  readonly top: number | null;
  readonly bottom: number | null;
  readonly right: number;
  readonly maxHeight: number;
}

export interface RowMenuOverlayEntry {
  readonly menuKey: string;
  readonly node: React.ReactNode;
}

export interface RowMenuPortalStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): RowMenuOverlayEntry | null;
  publish(entry: RowMenuOverlayEntry): void;
  clear(menuKey: string): void;
}

export function createRowMenuPortalStore(): RowMenuPortalStore {
  let current: RowMenuOverlayEntry | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return current;
    },
    publish(entry: RowMenuOverlayEntry) {
      current = entry;
      emit();
    },
    clear(menuKey: string) {
      if (current?.menuKey === menuKey) {
        current = null;
        emit();
      }
    },
  };
}

export function computeRowOverlayPlacement(input: {
  rowRect: { x: number; y: number; width: number; height: number };
  rootRect: { x: number; y: number; width: number; height: number };
  topChromeHeight: number;
}): RowOverlayPlacement {
  const { rowRect, rootRect, topChromeHeight } = input;
  const rowTopInRoot = Math.round(rowRect.y - rootRect.y);
  const boundsTop = Math.max(0, topChromeHeight);
  const placement = computeFloatingMenuPlacement(rowTopInRoot, boundsTop, rootRect.height);
  const rightOffset =
    rootRect.width > 0 && rowRect.width > 0
      ? Math.max(8, Math.round(rootRect.x + rootRect.width - (rowRect.x + rowRect.width) + 8))
      : 14;
  return {
    top: placement.openUpward ? null : Math.max(8, rowTopInRoot + 32),
    bottom: placement.openUpward ? Math.max(8, rootRect.height - rowTopInRoot + 4) : null,
    right: rightOffset,
    maxHeight: placement.maxHeight,
  };
}

export interface SidebarWorkspaceRowProps {
  item: SidebarWorkspaceItem;
  groupBy?: SidebarGroupBy;
  sortBy?: SidebarSortBy;
  sectionId?: string;
  active: boolean;
  isMenuOpen: boolean;
  actingMemberId: string | null;
  hostMembers: readonly TeamMemberProfile[];
  labelColorsForHost?: ReadonlyMap<string, IdentityColorName> | null;
  showHostBadge: boolean;
  hideOwnerInRow?: boolean;
  titleLines: 1 | 2 | 3;
  densityMode?: SidebarDensityMode;
  textSize?: SidebarTextSize;
  rowHeight?: SidebarRowHeight;
  indentation?: SidebarIndentation;
  customFields?: SidebarCustomFields;
  fieldPlacements?: SidebarFieldPlacements;
  labelLimit?: SidebarLabelLimit;
  batchSelectMode?: boolean;
  batchSelected?: boolean;
  onToggleBatchSelect?(key: string): void;
  dragEnabled: boolean;
  reorderEnabled?: boolean;
  allowRowBodyReorderDrag?: boolean;
  isTouchReordering?: boolean;
  isTouchReorderActiveInSection?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?(sectionId: string, key: string): void;
  onMoveDown?(sectionId: string, key: string): void;
  onToggleTouchReorder?(sectionId: string, key: string): void;
  onTouchReorderMoveTo?(sectionId: string, targetKey: string): void;
  onDropReorder?(
    sectionId: string,
    fromKey: string,
    toKey: string,
    position: "before" | "after",
  ): void;
  nowMs?: number;
  theme: PluginTheme;
  layout: PluginHostProps["layout"];
  activeRowRef?: (node: unknown) => void;
  menuRowRef?: (node: unknown) => void;
  scrollContainerRef?: RefObject<MeasurableView | null>;
  rootContainerRef?: RefObject<MeasurableView | null>;
  topChromeHeight?: number;
  rowMenuPortal?: RowMenuPortalStore;
  floatingMenuRef?: (node: unknown) => void;
  menuKey?: string;
  onToggleMenu(key: string, open: boolean): void;
  onOpenWorkspace(item: SidebarWorkspaceItem): void;
  onOpenHandoff?(item: SidebarWorkspaceItem): void;
  onOpenSettings(): void;
}

type RelativeTimeParts =
  | { readonly unit: "now" }
  | { readonly unit: "minutes" | "hours" | "days"; readonly count: number };

function computeRelativeTimeParts(activityAtMs: number, nowMs: number): RelativeTimeParts | null {
  if (!Number.isFinite(activityAtMs) || activityAtMs <= 0) {
    return null;
  }
  const diffSec = Math.max(0, Math.floor((nowMs - activityAtMs) / 1000));
  if (diffSec < 60) {
    return { unit: "now" };
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return { unit: "minutes", count: mins };
  }
  const hours = Math.floor(mins / 60);
  if (hours < 24) {
    return { unit: "hours", count: hours };
  }
  const days = Math.floor(hours / 24);
  return { unit: "days", count: days };
}

interface SharedClockBucket {
  nowMs: number;
  timer: ReturnType<typeof setInterval> | null;
  listeners: Set<() => void>;
}

const sharedClockBuckets = new Map<number, SharedClockBucket>();
const noopClockSubscribe = () => () => {};

function getSharedClockBucket(intervalMs: number): SharedClockBucket {
  let bucket = sharedClockBuckets.get(intervalMs);
  if (!bucket) {
    bucket = {
      nowMs: Date.now(),
      timer: null,
      listeners: new Set(),
    };
    sharedClockBuckets.set(intervalMs, bucket);
  }
  return bucket;
}

export function refreshSharedClockNowMs(intervalMs: number): void {
  const bucket = sharedClockBuckets.get(intervalMs);
  if (!bucket) {
    return;
  }
  bucket.nowMs = Date.now();
  for (const cb of bucket.listeners) {
    cb();
  }
}

export function useSharedClockNowMs(intervalMs: number, disabled = false): number {
  const fallbackNowRef = useRef<number | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (disabled || intervalMs <= 0) {
        return noopClockSubscribe();
      }
      const bucket = getSharedClockBucket(intervalMs);
      bucket.listeners.add(listener);
      if (bucket.timer === null) {
        bucket.nowMs = Date.now();
        bucket.timer = setInterval(() => {
          bucket.nowMs = Date.now();
          for (const cb of bucket.listeners) {
            cb();
          }
        }, intervalMs);
      }
      return () => {
        bucket.listeners.delete(listener);
        if (bucket.listeners.size === 0) {
          if (bucket.timer !== null) {
            clearInterval(bucket.timer);
            bucket.timer = null;
          }
          sharedClockBuckets.delete(intervalMs);
        }
      };
    },
    [disabled, intervalMs],
  );

  const getSnapshot = useCallback(() => {
    if (disabled || intervalMs <= 0) {
      return 0;
    }
    const existing = sharedClockBuckets.get(intervalMs);
    if (existing) {
      fallbackNowRef.current = existing.nowMs;
      return existing.nowMs;
    }
    if (fallbackNowRef.current === null) {
      fallbackNowRef.current = Date.now();
    }
    return fallbackNowRef.current;
  }, [disabled, intervalMs]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export const SidebarWorkspaceRow = memo(function SidebarWorkspaceRow({
  item,
  groupBy,
  sortBy = "recent",
  sectionId = "",
  active,
  isMenuOpen,
  actingMemberId,
  hostMembers,
  labelColorsForHost = null,
  showHostBadge,
  hideOwnerInRow = false,
  titleLines,
  densityMode = "standard",
  textSize = "standard",
  rowHeight = "standard",
  indentation = "standard",
  customFields,
  fieldPlacements,
  labelLimit = "2",
  batchSelectMode = false,
  batchSelected = false,
  onToggleBatchSelect,
  dragEnabled,
  reorderEnabled = false,
  allowRowBodyReorderDrag = false,
  isTouchReordering = false,
  isTouchReorderActiveInSection = false,
  canMoveUp = false,
  canMoveDown = false,
  onMoveUp,
  onMoveDown,
  onToggleTouchReorder,
  onTouchReorderMoveTo,
  onDropReorder,
  nowMs: nowMsProp,
  theme,
  layout,
  activeRowRef,
  menuRowRef,
  scrollContainerRef,
  rootContainerRef,
  topChromeHeight = 0,
  rowMenuPortal,
  floatingMenuRef,
  menuKey,
  onToggleMenu,
  onOpenWorkspace,
  onOpenHandoff,
  onOpenSettings,
}: SidebarWorkspaceRowProps) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const mono = monoFontFamily(layout.platform);

  const isCompactOrTouch = layout.compact || layout.platform !== "web";
  const activeDrag = useActiveWorkspaceDrag();
  const activeReorderDrag = useActiveReorderDrag();
  const isAnyDragging = activeDrag !== null || activeReorderDrag !== null;

  const isDark = useMemo(() => isDarkSurface(theme.colors.surface0), [theme.colors.surface0]);
  const hostIdentityColor = useMemo(
    () => resolveHostIdentityColor(item.hostId, isDark),
    [isDark, item.hostId],
  );
  const mergedStatusColor = useMemo(() => resolveMergedStatusColor(isDark), [isDark]);

  const effectiveFields = useMemo(
    () => resolveEffectiveRowFields(densityMode, customFields, labelLimit),
    [customFields, densityMode, labelLimit],
  );
  const placements = useMemo(
    () => resolveEffectiveFieldPlacements(densityMode, fieldPlacements, customFields),
    [customFields, densityMode, fieldPlacements],
  );
  const density = useMemo(
    () => resolveSidebarDensityMetrics(textSize, rowHeight, indentation),
    [indentation, rowHeight, textSize],
  );

  const [isRowHovered, setIsRowHovered] = useState(false);
  const [menuSubmode, setMenuSubmode] = useState<MenuSubmode>("main");
  const [menuOpenedFromMain, setMenuOpenedFromMain] = useState(false);
  const [soundBackSubmode, setSoundBackSubmode] = useState<"main" | "customize">("main");
  const [menuOpenUpward, setMenuOpenUpward] = useState(false);
  const [floatingMenuMaxHeight, setFloatingMenuMaxHeight] = useState(360);
  const [overlayPlacement, setOverlayPlacement] = useState<RowOverlayPlacement | null>(null);

  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(item.title);
  const [savingRename, setSavingRename] = useState(false);
  const isImeComposingRef = useRef(false);

  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState(item.note ?? "");
  const [savingNote, setSavingNote] = useState(false);
  const noteImeComposingRef = useRef(false);

  const [editingAppearance, setEditingAppearance] = useState(false);

  const [assigningBusy, setAssigningBusy] = useState(false);
  const [pendingTeammateAction, setPendingTeammateAction] = useState<PendingTeammateAction | null>(
    null,
  );
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);
  const [archivingBusy, setArchivingBusy] = useState(false);

  const [detailOpen, setDetailOpen] = useState(false);

  const rowNodeRef = useRef<View | null>(null);
  const infoButtonNodeRef = useRef<unknown>(null);
  const floatingCardHandleRef = useRef<FloatingDetailCardHandle | null>(null);

  const effectiveMenuKey = menuKey ?? item.key;
  const menuOpen = isMenuOpen;
  const latestMenuOpenRef = useRef(menuOpen);
  const prevMenuOpenRef = useRef(menuOpen);
  const mountedRef = useRef(true);
  const measureSeqRef = useRef(0);
  const syncMeasureInFlightRef = useRef(false);
  latestMenuOpenRef.current = menuOpen;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      syncMeasureInFlightRef.current = false;
      measureSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) {
      syncMeasureInFlightRef.current = false;
      measureSeqRef.current += 1;
    }
  }, [menuOpen]);

  const closeRowMenu = useCallback(() => {
    syncMeasureInFlightRef.current = false;
    measureSeqRef.current += 1;
    onToggleMenu(effectiveMenuKey, false);
  }, [effectiveMenuKey, onToggleMenu]);

  const dragRef = useWebWorkspaceDragSource({
    enabled:
      dragEnabled &&
      !allowRowBodyReorderDrag &&
      !batchSelectMode &&
      !renaming &&
      !editingNote &&
      !editingAppearance &&
      !menuOpen,
    payload: {
      key: item.key,
      hostId: item.hostId,
      workspaceId: item.workspaceId,
      ownerId: item.owner?.id ?? null,
    },
    label: item.title,
  });

  const canDragReorder =
    reorderEnabled &&
    Boolean(sectionId) &&
    !batchSelectMode &&
    !renaming &&
    !editingNote &&
    !editingAppearance &&
    !menuOpen;

  const reorderHandleDragRef = useWebReorderDragHandle({
    enabled: canDragReorder,
    payload: { sectionId, key: item.key },
    label: item.title,
  });

  const reorderBodyDragRef = useWebReorderDragHandle({
    enabled: canDragReorder && allowRowBodyReorderDrag,
    payload: { sectionId, key: item.key },
    label: item.title,
  });

  const handleDropOnSelf = useCallback(
    (fromKey: string, position: "before" | "after") => {
      onDropReorder?.(sectionId, fromKey, item.key, position);
    },
    [item.key, onDropReorder, sectionId],
  );

  const { dropRef: reorderDropRef, dropIndicatorPosition } = useWebReorderDropTarget({
    enabled: canDragReorder,
    sectionId,
    targetKey: item.key,
    onDrop: handleDropOnSelf,
  });

  const setCombinedRowRef = useCallback(
    (node: View | null) => {
      rowNodeRef.current = node;
      dragRef(node);
      reorderBodyDragRef(node);
      reorderDropRef(node);
      activeRowRef?.(node);
      menuRowRef?.(node);
    },
    [activeRowRef, dragRef, menuRowRef, reorderBodyDragRef, reorderDropRef],
  );

  useEffect(() => {
    const currentKey = effectiveMenuKey;
    return () => {
      if (latestMenuOpenRef.current) {
        onToggleMenu(currentKey, false);
      }
    };
  }, [effectiveMenuKey, onToggleMenu]);

  useEffect(() => {
    if (!archiveConfirmOpen) {
      return;
    }
    const timer = setTimeout(() => {
      setArchiveConfirmOpen(false);
    }, ARCHIVE_CONFIRM_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [archiveConfirmOpen]);

  useEffect(() => {
    const menuJustOpened = menuOpen && !prevMenuOpenRef.current;
    prevMenuOpenRef.current = menuOpen;
    if (
      menuJustOpened ||
      renaming ||
      editingNote ||
      editingAppearance ||
      batchSelectMode ||
      isAnyDragging ||
      pendingTeammateAction !== null ||
      archiveConfirmOpen
    ) {
      setDetailOpen(false);
    }
  }, [
    archiveConfirmOpen,
    batchSelectMode,
    editingAppearance,
    editingNote,
    isAnyDragging,
    menuOpen,
    pendingTeammateAction,
    renaming,
  ]);

  const handlePointerEnter = useCallback(() => {
    setIsRowHovered(true);
  }, []);

  const handlePointerLeave = useCallback(() => {
    setIsRowHovered(false);
  }, []);

  const handleOpenExternalSafe = useCallback(
    (url: string) => {
      void openExternalUrl(url).catch(() => {
        toast.error(t("handoff.toastOpenLinkFailed"));
      });
    },
    [t, toast],
  );

  const enabledHostMembers = useMemo(
    () => hostMembers.filter((m) => m.enabled !== false),
    [hostMembers],
  );

  const canDirectClaimAsActing = useMemo(() => {
    if (!actingMemberId) {
      return false;
    }
    if (actingMemberId === SYSTEM_BOT_MEMBER_ID) {
      return true;
    }
    return enabledHostMembers.some((m) => m.id === actingMemberId);
  }, [actingMemberId, enabledHostMembers]);

  const openMenuWithPlacement = useCallback(
    (mode: MenuSubmode, fromMain: boolean) => {
      const seq = ++measureSeqRef.current;
      if (!isCompactOrTouch) {
        const measurable = rowNodeRef.current as MeasurableView | null;
        const rootMeasurable = rootContainerRef?.current ?? null;
        const listMeasurable = scrollContainerRef?.current ?? null;
        const winHeight =
          Platform.OS === "web"
            ? ((globalThis as { window?: { innerHeight?: number } }).window?.innerHeight ?? 800)
            : 800;
        const fallbackMax = Math.max(180, Math.min(360, winHeight - 104));

        // Reset stale placement before initiating a new async measurement
        setOverlayPlacement(null);
        setMenuOpenUpward(false);
        setFloatingMenuMaxHeight(fallbackMax);

        const isMeasurementActive = (): boolean =>
          seq === measureSeqRef.current &&
          mountedRef.current &&
          (latestMenuOpenRef.current || syncMeasureInFlightRef.current);

        const applyPlacement = (rowY: number, boundsTop: number, boundsBottom: number) => {
          const placement = computeFloatingMenuPlacement(rowY, boundsTop, boundsBottom);
          setMenuOpenUpward(placement.openUpward);
          setFloatingMenuMaxHeight(placement.maxHeight);
        };

        const applyFallbackOverlay = (maxHeight: number) => {
          setOverlayPlacement({
            top: Math.max(8, topChromeHeight + 32),
            bottom: null,
            right: 14,
            maxHeight,
          });
        };

        const measureRow = measurable?.measureInWindow?.bind(measurable);
        const measureRoot = rootMeasurable?.measureInWindow?.bind(rootMeasurable);
        const measureList = listMeasurable?.measureInWindow?.bind(listMeasurable);

        if (measureRow) {
          syncMeasureInFlightRef.current = true;
          try {
            measureRow((rx, ry, rw, rh) => {
              if (!isMeasurementActive()) {
                return;
              }
              if (measureRoot) {
                try {
                  measureRoot((rootX, rootY, rootW, rootH) => {
                    if (!isMeasurementActive()) {
                      return;
                    }
                    if (rootH > 0) {
                      const next = computeRowOverlayPlacement({
                        rowRect: { x: rx, y: ry, width: rw, height: rh },
                        rootRect: { x: rootX, y: rootY, width: rootW, height: rootH },
                        topChromeHeight,
                      });
                      setOverlayPlacement(next);
                      setMenuOpenUpward(next.bottom !== null);
                      setFloatingMenuMaxHeight(next.maxHeight);
                    } else {
                      applyPlacement(ry, 16, winHeight - 88);
                      applyFallbackOverlay(fallbackMax);
                    }
                  });
                } catch {
                  if (!isMeasurementActive()) {
                    return;
                  }
                  applyPlacement(ry, 16, winHeight - 88);
                  applyFallbackOverlay(fallbackMax);
                }
              } else if (measureList) {
                try {
                  measureList((_lx, ly, _lw, lh) => {
                    if (!isMeasurementActive()) {
                      return;
                    }
                    if (lh > 0) {
                      applyPlacement(ry, ly, ly + lh);
                    } else {
                      applyPlacement(ry, 16, winHeight - 88);
                    }
                    applyFallbackOverlay(fallbackMax);
                  });
                } catch {
                  if (!isMeasurementActive()) {
                    return;
                  }
                  applyPlacement(ry, 16, winHeight - 88);
                  applyFallbackOverlay(fallbackMax);
                }
              } else {
                applyPlacement(ry, 16, winHeight - 88);
                applyFallbackOverlay(fallbackMax);
              }
            });
          } catch {
            if (isMeasurementActive()) {
              setMenuOpenUpward(false);
              setFloatingMenuMaxHeight(fallbackMax);
              applyFallbackOverlay(fallbackMax);
            }
          } finally {
            syncMeasureInFlightRef.current = false;
          }
        } else {
          applyFallbackOverlay(fallbackMax);
        }
      }
      setMenuOpenedFromMain(fromMain);
      setSoundBackSubmode("main");
      setMenuSubmode(mode);
      onToggleMenu(effectiveMenuKey, true);
    },
    [
      effectiveMenuKey,
      isCompactOrTouch,
      onToggleMenu,
      rootContainerRef,
      scrollContainerRef,
      topChromeHeight,
    ],
  );

  const executeAssign = useCallback(
    async (targetMemberId: string | null) => {
      if (assigningBusy) {
        return;
      }
      setAssigningBusy(true);
      setPendingTeammateAction(null);
      closeRowMenu();
      try {
        const res = await assignCrossHostWorkspace(item.hostId, item.workspaceId, targetMemberId);
        if (res.owner) {
          toast.show(t("sidebarRow.toastAssigned", { id: res.owner.id }), {
            variant: "success",
          });
        } else {
          toast.show(t("sidebarRow.toastReleased"), { variant: "info" });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("sidebarRow.toastAssignFailed", { error: msg }));
      } finally {
        setAssigningBusy(false);
      }
    },
    [assigningBusy, closeRowMenu, item.hostId, item.workspaceId, t, toast],
  );

  const requestAssign = useCallback(
    (targetMemberId: string | null) => {
      closeRowMenu();
      setArchiveConfirmOpen(false);
      const currentOwnerId = item.owner?.id ?? null;
      if (currentOwnerId === targetMemberId) {
        return;
      }
      const action = targetMemberId === null ? "release" : "transfer";
      if (
        requiresTeammateRunningConfirmation({
          item,
          actingMemberId,
          action,
        })
      ) {
        setPendingTeammateAction({ kind: "assign", targetMemberId });
        return;
      }
      void executeAssign(targetMemberId);
    },
    [actingMemberId, closeRowMenu, executeAssign, item],
  );

  const handlePressQuickClaim = useCallback(() => {
    if (assigningBusy) {
      return;
    }
    if (canDirectClaimAsActing && actingMemberId) {
      if (item.pendingTeam) {
        setAssigningBusy(true);
        void callHostHandoffClaim(item.hostId, {
          workspaceId: item.workspaceId,
          memberId: actingMemberId,
          expectedHandoffId: item.pendingTeam.handoffId,
        })
          .then((result) => {
            if (!result.supported) {
              return assignCrossHostWorkspace(item.hostId, item.workspaceId, actingMemberId).then(
                (res) => {
                  if (res.owner) {
                    toast.show(t("sidebarRow.toastAssigned", { id: res.owner.id }), {
                      variant: "success",
                    });
                  }
                },
              );
            }
            if (result.data.conflict) {
              toast.show(formatHandoffConflictMessage(result.data.conflict, t), {
                variant: "warning",
              });
              void refreshHostSnapshot(item.hostId, [item.workspaceId]).catch(() => {});
              return;
            }
            setOptimisticCrossHostOwner(
              item.hostId,
              item.workspaceId,
              result.data.owner,
              result.data.isWorktree,
              result.data.pendingTeam,
            );
            void refreshHostSnapshot(item.hostId, [item.workspaceId]).catch(() => {});
            toast.show(
              t("sidebarRow.toastAssigned", { id: result.data.owner?.id ?? actingMemberId }),
              { variant: "success" },
            );
          })
          .catch((error: unknown) => {
            const msg = error instanceof Error ? error.message : String(error);
            toast.error(t("sidebarRow.toastAssignFailed", { error: msg }));
          })
          .finally(() => {
            setAssigningBusy(false);
          });
        return;
      }
      void executeAssign(actingMemberId);
      return;
    }
    openMenuWithPlacement("assign", false);
  }, [
    actingMemberId,
    assigningBusy,
    canDirectClaimAsActing,
    executeAssign,
    item.hostId,
    item.pendingTeam,
    item.workspaceId,
    openMenuWithPlacement,
    t,
    toast,
  ]);

  const handleRequestArchive = useCallback(() => {
    closeRowMenu();
    if (
      requiresTeammateRunningConfirmation({
        item,
        actingMemberId,
        action: "archive",
      })
    ) {
      setPendingTeammateAction({ kind: "archive" });
      return;
    }
    setPendingTeammateAction(null);
    setArchiveConfirmOpen(true);
  }, [actingMemberId, closeRowMenu, item]);

  const handleExecuteArchive = useCallback(async () => {
    if (archivingBusy) {
      return;
    }
    setArchivingBusy(true);
    try {
      const client = getPaseoClient(item.hostId);
      const res = await client.workspaces.archive(item.workspaceId);
      const verification = verifyWorkspaceArchiveResult(res);
      if (!verification.ok) {
        toast.error(t("sidebarRow.toastArchiveFailed", { error: verification.error }));
        return;
      }
      setArchiveConfirmOpen(false);
      toast.show(t("sidebarRow.toastArchived"), { variant: "success" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("sidebarRow.toastArchiveFailed", { error: msg }));
    } finally {
      setArchivingBusy(false);
    }
  }, [archivingBusy, item.hostId, item.workspaceId, t, toast]);

  const handleBeginRename = useCallback(() => {
    closeRowMenu();
    setEditingNote(false);
    setEditingAppearance(false);
    setRenameDraft(item.title);
    setRenaming(true);
  }, [closeRowMenu, item.title]);

  const handleSubmitRename = useCallback(async () => {
    if (savingRename || isImeComposingRef.current) {
      return;
    }
    const trimmed = renameDraft.trim();
    if (trimmed === item.title) {
      setRenaming(false);
      return;
    }
    setSavingRename(true);
    try {
      const client = getPaseoClient(item.hostId);
      const nextTitle = trimmed.length > 0 ? trimmed : null;
      await client.workspaces.ref(item.workspaceId).setTitle(nextTitle);
      const hostEntry = getTeamCollabHostEntry(item.hostId);
      await hostEntry
        ?.lockWorkspaceNaming?.({
          workspaceId: item.workspaceId,
          locked: nextTitle !== null,
          title: nextTitle,
          reason: "manual_rename",
        })
        .catch(() => {});
      void refreshHostSnapshot(item.hostId, [item.workspaceId]).catch(() => {});
      setRenaming(false);
      toast.show(t("sidebarRow.toastRenamed"), { variant: "success" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("sidebarRow.toastRenameFailed", { error: msg }));
    } finally {
      setSavingRename(false);
    }
  }, [item.hostId, item.title, item.workspaceId, renameDraft, savingRename, t, toast]);

  const [applyingRuleNaming, setApplyingRuleNaming] = useState(false);

  const handleApplyRuleNaming = useCallback(async () => {
    if (applyingRuleNaming) return;
    closeRowMenu();
    const hostEntry = getTeamCollabHostEntry(item.hostId);
    if (!hostEntry?.applyWorkspaceNaming) {
      toast.error(t("sidebarRow.toastRuleNamingUnsupported"));
      return;
    }
    setApplyingRuleNaming(true);
    try {
      const res = await hostEntry.applyWorkspaceNaming({
        workspaceId: item.workspaceId,
        forceOverwriteLocked: true,
        unlock: true,
        actorMemberId: getDefaultMemberId(),
      });
      void refreshHostSnapshot(item.hostId, [item.workspaceId]).catch(() => {});
      if (res.applied && res.title) {
        if (res.naming?.status === "degraded") {
          toast.show(t("sidebarRow.toastRuleNamedDegraded", { title: res.title }), {
            variant: "info",
          });
        } else {
          toast.show(t("sidebarRow.toastRuleNamed", { title: res.title }), {
            variant: "success",
          });
        }
      } else {
        toast.show(t("sidebarRow.toastRuleNamingSkipped", { reason: res.skippedReason ?? "" }), {
          variant: "info",
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("sidebarRow.toastRuleNamingFailed", { error: msg }));
    } finally {
      setApplyingRuleNaming(false);
    }
  }, [applyingRuleNaming, closeRowMenu, item.hostId, item.workspaceId, t, toast]);

  const handleRenameKeyPress = useCallback(
    (e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      const nativeEvt = e.nativeEvent as TextInputKeyPressEventData & { isComposing?: boolean };
      if (nativeEvt.isComposing || isImeComposingRef.current) {
        return;
      }
      if (nativeEvt.key === "Escape") {
        setRenaming(false);
      }
    },
    [],
  );

  const handleBeginEditNote = useCallback(() => {
    closeRowMenu();
    setRenaming(false);
    setEditingAppearance(false);
    setNoteDraft(item.note ?? "");
    setEditingNote(true);
  }, [closeRowMenu, item.note]);

  const handleToggleAppearancePicker = useCallback(() => {
    closeRowMenu();
    setRenaming(false);
    setEditingNote(false);
    setEditingAppearance((prev) => !prev);
  }, [closeRowMenu]);

  const handleOpenAppearancePicker = useCallback(() => {
    closeRowMenu();
    setRenaming(false);
    setEditingNote(false);
    setEditingAppearance(true);
  }, [closeRowMenu]);

  const handleUpdateAppearance = useCallback(
    async (patch: { icon?: string | null; color?: IdentityColorName | null }) => {
      try {
        await saveCrossHostWorkspaceAppearance(item.hostId, item.workspaceId, patch);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("sidebarRow.toastAppearanceFailed", { error: msg }));
      }
    },
    [item.hostId, item.workspaceId, t, toast],
  );

  const handleSubmitNote = useCallback(
    async (rawNextNote: string | null) => {
      if (savingNote || noteImeComposingRef.current) {
        return;
      }
      const normalizedCurrent = item.note ?? null;
      const trimmedCandidate = rawNextNote ? rawNextNote.trim() : "";
      if ((trimmedCandidate || null) === normalizedCurrent) {
        setEditingNote(false);
        return;
      }
      setSavingNote(true);
      try {
        const saved = await saveCrossHostWorkspaceNote(item.hostId, item.workspaceId, rawNextNote);
        setEditingNote(false);
        if (saved) {
          toast.show(t("sidebarRow.toastNoteSaved"), { variant: "success" });
        } else {
          toast.show(t("sidebarRow.toastNoteCleared"), { variant: "info" });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("sidebarRow.toastNoteFailed", { error: msg }));
      } finally {
        setSavingNote(false);
      }
    },
    [item.hostId, item.note, item.workspaceId, savingNote, t, toast],
  );

  const handleNoteKeyPress = useCallback((e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    const nativeEvt = e.nativeEvent as TextInputKeyPressEventData & { isComposing?: boolean };
    if (nativeEvt.isComposing || noteImeComposingRef.current) {
      return;
    }
    if (nativeEvt.key === "Escape") {
      setEditingNote(false);
    }
  }, []);

  const copyPathOnly = useCallback(async (): Promise<boolean> => {
    if (!item.cwd) return false;
    try {
      await copyText(item.cwd);
      toast.show(t("sidebarRow.toastPathCopied"), { variant: "success" });
      return true;
    } catch {
      toast.error(t("sidebarRow.toastCopyFailed"));
      return false;
    }
  }, [item.cwd, t, toast]);

  const copyBranchOnly = useCallback(async (): Promise<boolean> => {
    if (!item.branch) return false;
    try {
      await copyText(item.branch);
      toast.show(t("sidebarRow.toastBranchCopied"), { variant: "success" });
      return true;
    } catch {
      toast.error(t("sidebarRow.toastCopyFailed"));
      return false;
    }
  }, [item.branch, t, toast]);

  const handleCopyPath = useCallback(() => {
    closeRowMenu();
    void copyPathOnly();
  }, [closeRowMenu, copyPathOnly]);

  const handleCopyBranch = useCallback(() => {
    closeRowMenu();
    void copyBranchOnly();
  }, [closeRowMenu, copyBranchOnly]);

  const handleOpenExternalUrlAsync = useCallback(
    (url: string) =>
      openExternalUrl(url).catch(() => {
        toast.error(t("handoff.toastOpenLinkFailed"));
      }),
    [t, toast],
  );

  const handoffBrief = item.triage?.handoff ?? null;
  const handoffSignal = useMemo(() => resolveWorkspaceHandoffSignal(item), [item]);
  const pendingTeamColor = useMemo(
    () =>
      handoffSignal.pendingTeamId
        ? resolveIdentityForeground(
            hashIdentityColor(`team:${handoffSignal.pendingTeamId}`),
            isDark,
          )
        : null,
    [handoffSignal.pendingTeamId, isDark],
  );
  const topUrgencyBadge = item.triage?.topUrgencyBadge ?? null;
  const needsOneSecondClock = Boolean(
    placements.urgency !== "hidden" &&
    topUrgencyBadge?.kind === "cache_warmth" &&
    topUrgencyBadge.cacheWarmth &&
    !topUrgencyBadge.cacheWarmth.compacted &&
    topUrgencyBadge.cacheWarmth.state !== "cold",
  );
  const subscribedClockNowMs = useSharedClockNowMs(
    needsOneSecondClock ? 1_000 : 60_000,
    nowMsProp !== undefined,
  );
  const nowMs = nowMsProp ?? subscribedClockNowMs;
  const runningState = resolveWorkspaceRunningState(item);
  const isDelegatedRunning = runningState.isDelegatedRunning;
  const isActiveRunning = runningState.isRunning;
  const statusBucket = resolveWorkspaceStatusBucket(item);
  const isWarning = statusBucket === "waiting_permission" || statusBucket === "needs_input";
  const isUnclaimedCommitBlocked = isActionableCommitBlock(item.guard);
  const isError = statusBucket === "error";
  const isUnread = statusBucket === "unread";
  const isRunningStatus = statusBucket === "running";
  const isMigratedOut = Boolean(item.migratedTo);
  const isUnclaimedOnTeamHost = item.teamCollabEnabledOnHost && item.owner === null;
  const showQuickClaimButton = isUnclaimedOnTeamHost && !isMigratedOut;

  const isBotOwner = Boolean(
    item.owner && (item.owner.kind === "bot" || item.owner.id === SYSTEM_BOT_MEMBER_ID),
  );

  const ownerIdentityColor = useMemo(() => {
    if (!item.owner) {
      return theme.colors.foregroundMuted;
    }
    if (isBotOwner) {
      return theme.colors.accent;
    }
    return resolveMemberIdentityColor(item.owner.id, isDark);
  }, [isBotOwner, isDark, item.owner, theme.colors.accent, theme.colors.foregroundMuted]);

  const handleCopyHandoff = useCallback(async (): Promise<boolean> => {
    if (!handoffBrief) return false;
    const text = formatHandoffBriefText(handoffBrief, {
      hostLabel: item.hostName ?? item.hostId,
      workspaceTitle: item.title,
      t: (key, params) => t(key, params),
    });
    if (!text) return false;
    try {
      await copyText(text);
      toast.show(t("handoff.toastCopied"), { variant: "success" });
      return true;
    } catch {
      toast.error(t("handoff.toastCopyFailed"));
      return false;
    }
  }, [handoffBrief, item.hostId, item.hostName, item.title, t, toast]);

  const formatWorkspaceDuration = useCallback((ms: number): string => {
    const totalHours = Math.floor(ms / 3_600_000);
    if (totalHours >= 24) {
      const days = Math.floor(totalHours / 24);
      const remHours = totalHours % 24;
      return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
    }
    return formatDurationMs(ms);
  }, []);

  const detailModel = useMemo(() => {
    const migratedAlertText = item.migratedTo
      ? t("sidebarRow.detailMigratedValue", {
          host: item.migratedTo.targetHostLabel,
          branch: item.migratedTo.targetBranch,
        })
      : null;

    return buildWorkspaceDetailModel({
      item,
      showHostBadge,
      densityMode,
      customFields,
      fieldPlacements,
      labelLimit,
      nowMs,
      colors: {
        foreground: theme.colors.foreground,
        foregroundMuted: theme.colors.foregroundMuted,
        accent: theme.colors.accent,
        statusWarning: theme.colors.statusWarning,
        statusDanger: theme.colors.statusDanger,
        statusSuccess: theme.colors.statusSuccess,
        ownerColor: ownerIdentityColor,
        mergedStatusColor,
      },
      t: (key, params) => t(key as never, params as never),
      formatDuration: formatWorkspaceDuration,
      formatCompactNumber,
      formatUsd,
      migratedAlertText,
      onCopyPath: copyPathOnly,
      onCopyBranch: copyBranchOnly,
      onOpenUrl: handleOpenExternalUrlAsync,
    });
  }, [
    copyBranchOnly,
    copyPathOnly,
    customFields,
    densityMode,
    fieldPlacements,
    formatWorkspaceDuration,
    handleOpenExternalUrlAsync,
    item,
    labelLimit,
    mergedStatusColor,
    nowMs,
    ownerIdentityColor,
    showHostBadge,
    t,
    theme.colors.accent,
    theme.colors.foreground,
    theme.colors.foregroundMuted,
    theme.colors.statusDanger,
    theme.colors.statusSuccess,
    theme.colors.statusWarning,
  ]);

  const detailRows: readonly FloatingDetailRowSpec[] = useMemo(
    () =>
      detailModel.rows.map((row) => ({
        label: row.label,
        value: row.value,
        subvalue: row.subvalue,
        valueColor: row.valueColor,
        mono: row.mono,
        copyAction: row.copyAction
          ? {
              label: row.copyAction.label,
              copiedLabel: row.copyAction.copiedLabel,
              onPress: row.copyAction.onCopy,
            }
          : null,
        links: row.links?.map((link) => ({
          label: link.label,
          color: link.color,
          mono: link.mono,
          onPress: link.onPress,
        })),
      })),
    [detailModel.rows],
  );

  const floatingLabelStyles: readonly (FloatingDetailLabelStyleSpec | null)[] = useMemo(
    () =>
      detailModel.overflowLabels.map((lbl) => {
        if (!labelColorsForHost) {
          return null;
        }
        const resolved = resolveWorkspaceLabelColors(lbl, labelColorsForHost, isDark);
        if (!resolved) {
          return null;
        }
        return {
          color: resolved.foreground,
          backgroundColor: resolved.backgroundColor,
          borderColor: "transparent",
        };
      }),
    [detailModel.overflowLabels, isDark, labelColorsForHost],
  );

  const floatingPayload: FloatingDetailCardUpdateSpec = useMemo(() => {
    const canOpenHandoff = Boolean(item.teamCollabEnabledOnHost && onOpenHandoff);
    let actionButton: FloatingDetailCardUpdateSpec["actionButton"] = null;
    let secondaryActionButton: FloatingDetailCardUpdateSpec["secondaryActionButton"] = null;

    if (canOpenHandoff && onOpenHandoff) {
      actionButton = {
        label: t("sidebarRow.menuOpenHandoff"),
        onPress: () => {
          setDetailOpen(false);
          onOpenHandoff(item);
        },
      };
      if (handoffBrief) {
        secondaryActionButton = {
          label: t("handoff.copyAction"),
          copiedLabel: t("handoff.copiedAction"),
          onPress: handleCopyHandoff,
        };
      }
    } else if (handoffBrief) {
      actionButton = {
        label: t("handoff.copyAction"),
        copiedLabel: t("handoff.copiedAction"),
        onPress: handleCopyHandoff,
      };
    }

    return {
      title: item.title,
      subtitle: detailModel.subtitle,
      subtitleColor: detailModel.subtitleColor,
      ariaLabel: `${item.title} — ${t("sidebarRow.detailsAction")}`,
      closeAriaLabel: t("sidebarRow.detailCloseAction"),
      alerts: detailModel.alerts.map((alert) => ({
        text: alert.text,
        severity: alert.severity,
        actionLabel: alert.actionLabel,
        onAction: alert.onAction,
      })),
      rows: detailRows,
      labels: detailModel.overflowLabels,
      labelStyles: floatingLabelStyles,
      labelsHeading: t("sidebarRow.detailOverflowLabelsLabel"),
      emptyHint: detailModel.emptyHint,
      actionButton,
      secondaryActionButton,
      colors: {
        surface1: theme.colors.surface1,
        surface2: theme.colors.surface2,
        border: theme.colors.border,
        foreground: theme.colors.foreground,
        foregroundMuted: theme.colors.foregroundMuted,
        statusWarning: theme.colors.statusWarning,
        statusDanger: theme.colors.statusDanger,
        accent: theme.colors.accent,
      },
    };
  }, [
    detailModel.alerts,
    detailModel.emptyHint,
    detailModel.overflowLabels,
    detailModel.subtitle,
    detailModel.subtitleColor,
    detailRows,
    floatingLabelStyles,
    handleCopyHandoff,
    handoffBrief,
    item,
    onOpenHandoff,
    t,
    theme.colors,
  ]);

  const latestFloatingPayloadRef = useRef(floatingPayload);
  latestFloatingPayloadRef.current = floatingPayload;

  useEffect(() => {
    if (!detailOpen || isCompactOrTouch || !canShowFloatingDetailCard()) {
      floatingCardHandleRef.current?.close();
      floatingCardHandleRef.current = null;
      return;
    }
    const measurable = rowNodeRef.current as MeasurableView | null;
    if (!measurable?.measureInWindow) {
      setDetailOpen(false);
      return;
    }

    let cancelled = false;

    measurable.measureInWindow((x, y, width, height) => {
      if (cancelled) {
        return;
      }
      if (width <= 0 || height <= 0) {
        setDetailOpen(false);
        return;
      }
      const ignoreNodes = infoButtonNodeRef.current ? [infoButtonNodeRef.current] : undefined;
      const handle = showFloatingDetailCard({
        anchor: { x, y, width, height },
        fontSource: rowNodeRef.current,
        ignorePointerDownNodes: ignoreNodes,
        ...latestFloatingPayloadRef.current,
        onDismiss: () => {
          floatingCardHandleRef.current = null;
          setDetailOpen(false);
        },
      });
      floatingCardHandleRef.current = handle;
    });

    return () => {
      cancelled = true;
      floatingCardHandleRef.current?.close();
      floatingCardHandleRef.current = null;
    };
  }, [detailOpen, isCompactOrTouch]);

  useEffect(() => {
    if (!detailOpen || isCompactOrTouch || !floatingCardHandleRef.current) {
      return;
    }
    floatingCardHandleRef.current.update(floatingPayload);
  }, [detailOpen, floatingPayload, isCompactOrTouch]);

  const customColor = item.color ?? null;
  const customIcon = item.icon ?? null;
  const customColorFg = useMemo(
    () => (customColor ? resolveIdentityForeground(customColor, isDark) : null),
    [customColor, isDark],
  );
  const customColorTint = useMemo(
    () => (customColor ? resolveIdentityTint(customColor) : null),
    [customColor],
  );

  let railColor: string | null = null;
  if (isError) {
    railColor = theme.colors.statusDanger;
  } else if (isWarning) {
    railColor = theme.colors.statusWarning;
  } else if (isRunningStatus) {
    railColor = theme.colors.accent;
  } else if (customColorFg) {
    railColor = customColorFg;
  } else if (active) {
    railColor = theme.colors.accent;
  } else if (isUnclaimedCommitBlocked) {
    railColor = theme.colors.statusWarning;
  }

  let rowBackground = "transparent";
  if (batchSelectMode && batchSelected) {
    rowBackground = theme.colors.surface2;
  } else if (active) {
    rowBackground = theme.colors.surface2;
  } else if (isRowHovered || menuOpen || editingAppearance || (!isCompactOrTouch && detailOpen)) {
    rowBackground = theme.colors.surface1;
  }

  const displayTimestampMs =
    sortBy === "recent" ? resolveWorkspaceInteractionAtMs(item) : item.lastActivityAtMs;
  const relativeTime = useMemo(() => {
    const parts = computeRelativeTimeParts(displayTimestampMs, nowMs);
    if (!parts) return null;
    switch (parts.unit) {
      case "now":
        return t("sidebarRow.timeNow");
      case "minutes":
        return t("sidebarRow.timeMinutes", { count: parts.count });
      case "hours":
        return t("sidebarRow.timeHours", { count: parts.count });
      case "days":
        return t("sidebarRow.timeDays", { count: parts.count });
    }
  }, [displayTimestampMs, nowMs, t]);

  const showKebab =
    !batchSelectMode &&
    (isCompactOrTouch ||
      isRowHovered ||
      menuOpen ||
      editingAppearance ||
      (!isCompactOrTouch && detailOpen));
  const showInfoDetailBtn =
    !batchSelectMode &&
    (isCompactOrTouch ||
      isRowHovered ||
      menuOpen ||
      editingAppearance ||
      (!isCompactOrTouch && detailOpen));
  const showQuickAppearanceBtn =
    !batchSelectMode &&
    !isCompactOrTouch &&
    !showQuickClaimButton &&
    (isRowHovered || menuOpen || editingAppearance || detailOpen);
  const showActionOverlay =
    !batchSelectMode &&
    (showQuickClaimButton || showInfoDetailBtn || showKebab || showQuickAppearanceBtn);

  // Constant right padding on Line 1 based on non-hover structural state so hover NEVER shifts text wrapping
  let titleRightClearance = 0;
  if (!batchSelectMode) {
    if (showQuickClaimButton) {
      titleRightClearance = isCompactOrTouch ? 116 : 84;
    } else if (isCompactOrTouch) {
      titleRightClearance = 60;
    }
  }
  let firstLinePaddingRight = titleRightClearance;
  if (isTouchReordering) {
    firstLinePaddingRight = isCompactOrTouch ? 100 : 80;
  }

  const projectBranchText = useMemo(() => {
    if (item.projectName && item.branch) {
      return `${item.projectName} › ${item.branch}`;
    }
    return item.branch || item.projectName || null;
  }, [item.branch, item.projectName]);

  const rowZIndex = Platform.OS === "web" && isRowHovered ? 10 : 1;

  const metaTextStyle = useMemo(
    () => ({
      fontSize: density.metaFontSize,
      lineHeight: density.metaLineHeight,
    }),
    [density.metaFontSize, density.metaLineHeight],
  );
  const pillTextStyle = useMemo(
    () => ({
      fontSize: density.pillFontSize,
      lineHeight: density.pillLineHeight,
    }),
    [density.pillFontSize, density.pillLineHeight],
  );
  const metaIconSize = Math.max(10, density.iconSize - 2);

  let leadingStatusNode: React.ReactNode = null;
  if (isError) {
    leadingStatusNode = (
      <View style={[styles.statusDot, { backgroundColor: theme.colors.statusDanger }]} />
    );
  } else if (isWarning) {
    leadingStatusNode = (
      <View style={[styles.statusDot, { backgroundColor: theme.colors.statusWarning }]} />
    );
  } else if (isRunningStatus) {
    leadingStatusNode = (
      <StatusSpinner
        size={Math.max(10, density.iconSize - 1)}
        color={theme.colors.accent}
        trackColor={theme.colors.border}
        accessibilityLabel={
          isDelegatedRunning
            ? t("sidebarRow.urgencyDelegatedRunning")
            : t("sidebarRow.urgencyRunning")
        }
      />
    );
  } else if (isUnread) {
    leadingStatusNode = (
      <View
        style={[styles.statusDot, { backgroundColor: resolveIdentityForeground("sky", isDark) }]}
      />
    );
  } else if (isUnclaimedCommitBlocked && !customColorFg && !active) {
    leadingStatusNode = (
      <View style={[styles.statusDot, { backgroundColor: theme.colors.statusWarning }]} />
    );
  }

  let dispatchedBotBadgeNode: React.ReactNode = null;
  const botAttribution = item.botAttribution;
  if (botAttribution?.primaryBot) {
    const primaryBot = botAttribution.primaryBot;
    const otherCount = botAttribution.otherBots.length;
    let botTint = theme.colors.foregroundMuted;
    if (!primaryBot.isDeleted && primaryBot.color) {
      botTint = resolveIdentityForeground(primaryBot.color, isDark);
    }
    if (groupBy === "bot") {
      if (otherCount > 0) {
        dispatchedBotBadgeNode = (
          <View
            accessibilityLabel={t("sidebarRow.otherBotsBadgeLabel", { count: otherCount })}
            style={[
              styles.inlinePillBadge,
              styles.dispatchedBotPill,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="Bot" size={metaIconSize} color={theme.colors.foregroundMuted} />
            <Text
              numberOfLines={1}
              style={[
                styles.inlinePillText,
                pillTextStyle,
                { color: theme.colors.foregroundMuted },
              ]}
            >
              {`+${otherCount}`}
            </Text>
          </View>
        );
      }
    } else if (densityMode !== "compact") {
      const displayBotName = primaryBot.shortName || primaryBot.name;
      const labelText = otherCount > 0 ? `${displayBotName} +${otherCount}` : displayBotName;
      dispatchedBotBadgeNode = (
        <View
          accessibilityLabel={
            otherCount > 0
              ? `${displayBotName} (${t("sidebarRow.otherBotsBadgeLabel", { count: otherCount })})`
              : displayBotName
          }
          style={[
            styles.inlinePillBadge,
            styles.dispatchedBotPill,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Bot" size={metaIconSize} color={botTint} />
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[styles.inlinePillText, pillTextStyle, { color: botTint }]}
          >
            {labelText}
          </Text>
        </View>
      );
    }
  }

  let attributionBadgeNode: React.ReactNode = null;
  if (placements.owner !== "hidden") {
    if (item.owner) {
      if (!hideOwnerInRow) {
        attributionBadgeNode = (
          <View style={styles.metaSegment}>
            {isBotOwner ? (
              <Icon name="Bot" size={metaIconSize} color={theme.colors.accent} />
            ) : null}
            <Text
              numberOfLines={1}
              style={[
                styles.ownerHandleText,
                metaTextStyle,
                {
                  color: ownerIdentityColor,
                  fontFamily: mono,
                },
              ]}
            >
              @{item.owner.id}
            </Text>
          </View>
        );
      }
    } else if (isUnclaimedOnTeamHost && handoffSignal.pendingTeamId && pendingTeamColor) {
      attributionBadgeNode = (
        <View
          style={[
            styles.inlinePillBadge,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Users" size={metaIconSize} color={pendingTeamColor} />
          <Text
            numberOfLines={1}
            style={[
              styles.inlinePillText,
              pillTextStyle,
              { color: pendingTeamColor, fontFamily: mono },
            ]}
          >
            {formatTeamWorkspaceLabel(handoffSignal.pendingTeamId)}
          </Text>
        </View>
      );
    } else if (isUnclaimedOnTeamHost && !isMigratedOut) {
      attributionBadgeNode = (
        <View
          style={[
            styles.inlinePillBadge,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="AlertTriangle" size={metaIconSize} color={theme.colors.statusWarning} />
          <Text
            numberOfLines={1}
            style={[styles.inlinePillText, pillTextStyle, { color: theme.colors.statusWarning }]}
          >
            {t("sidebarRow.unclaimedBadge")}
          </Text>
        </View>
      );
    }
  }

  let handoffAnnotationBadgeNode: React.ReactNode = null;
  if (handoffSignal.openActionRequiredCount > 0) {
    handoffAnnotationBadgeNode = (
      <View
        style={[
          styles.inlinePillBadge,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="CircleAlert" size={metaIconSize} color={theme.colors.statusDanger} />
        <Text
          numberOfLines={1}
          style={[
            styles.inlinePillText,
            pillTextStyle,
            { color: theme.colors.statusDanger, fontFamily: mono },
          ]}
        >
          {t("sidebarRow.handoffActionRequiredBadge", {
            count: handoffSignal.openActionRequiredCount,
          })}
        </Text>
      </View>
    );
  } else if (handoffSignal.openAnnotationCount > 0) {
    handoffAnnotationBadgeNode = (
      <View
        style={[
          styles.inlinePillBadge,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="MessageSquare" size={metaIconSize} color={theme.colors.statusWarning} />
        <Text
          numberOfLines={1}
          style={[
            styles.inlinePillText,
            pillTextStyle,
            { color: theme.colors.statusWarning, fontFamily: mono },
          ]}
        >
          {t("sidebarRow.handoffAnnotationsBadge", { count: handoffSignal.openAnnotationCount })}
        </Text>
      </View>
    );
  } else if (handoffSignal.hasChangesRequested) {
    handoffAnnotationBadgeNode = (
      <View
        style={[
          styles.inlinePillBadge,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="CornerUpLeft" size={metaIconSize} color={theme.colors.statusDanger} />
        <Text
          numberOfLines={1}
          style={[styles.inlinePillText, pillTextStyle, { color: theme.colors.statusDanger }]}
        >
          {t("sidebarRow.handoffChangesBadge")}
        </Text>
      </View>
    );
  }

  const formattedRunElapsed = useMemo(() => {
    if (!effectiveFields.showProgressAndElapsed) {
      return null;
    }
    const parts = computeRunElapsedParts(item.runStartedAtMs, nowMs);
    if (!parts) {
      return null;
    }
    switch (parts.kind) {
      case "under_minute":
        return t("sidebarRow.elapsedUnderMinute");
      case "minutes":
        return t("sidebarRow.elapsedMinutes", { mins: parts.mins });
      case "hours":
        return t("sidebarRow.elapsedHours", { hours: parts.hours });
      case "hours_minutes":
        return t("sidebarRow.elapsedHoursMinutes", { hours: parts.hours, mins: parts.mins });
    }
  }, [effectiveFields.showProgressAndElapsed, item.runStartedAtMs, nowMs, t]);

  let urgencyMarkerNode: React.ReactNode = null;
  if (placements.urgency !== "hidden" && topUrgencyBadge) {
    let badgeText: string | null = null;
    let badgeColor = theme.colors.foregroundMuted;
    let badgeIcon: string | null = null;
    let badgeMono = false;

    if (topUrgencyBadge.kind === "permission") {
      badgeText = t("sidebarRow.urgencyPermission");
      badgeColor = theme.colors.statusWarning;
      badgeIcon = "ShieldAlert";
    } else if (topUrgencyBadge.kind === "question") {
      badgeText = t("sidebarRow.urgencyQuestion");
      badgeColor = theme.colors.statusWarning;
      badgeIcon = "MessageSquare";
    } else if (topUrgencyBadge.kind === "stop_error") {
      badgeColor = theme.colors.statusDanger;
      badgeIcon = "CircleAlert";
      if (topUrgencyBadge.stopKind === "quota") {
        badgeText = t("sidebarRow.urgencyQuota");
      } else {
        badgeText = t("sidebarRow.urgencyStopError");
      }
    } else if (topUrgencyBadge.kind === "live_issue") {
      badgeColor = theme.colors.statusDanger;
      badgeIcon = "AlertTriangle";
      badgeText =
        topUrgencyBadge.liveIssueKind === "looping"
          ? t("sidebarRow.urgencyLooping")
          : t("sidebarRow.urgencyStuck");
    } else if (topUrgencyBadge.kind === "running") {
      const runCount = topUrgencyBadge.count ?? 1;
      badgeColor = theme.colors.accent;
      badgeIcon = "Activity";
      const baseRunLabel =
        runCount > 1
          ? t("sidebarRow.urgencyRunningCount", { count: runCount })
          : t("sidebarRow.urgencyRunning");
      const runSegments: string[] = [baseRunLabel];
      if (effectiveFields.showProgressAndElapsed) {
        if (item.todoProgress && item.todoProgress.total > 0) {
          runSegments.push(`${item.todoProgress.completed}/${item.todoProgress.total}`);
        }
        if (formattedRunElapsed) {
          runSegments.push(formattedRunElapsed);
        }
      }
      badgeText = runSegments.join(" · ");
    } else if (topUrgencyBadge.kind === "delegated_running") {
      const delegatedCount = topUrgencyBadge.count ?? 1;
      badgeColor = theme.colors.accent;
      badgeIcon = "Layers";
      const baseDelegatedLabel =
        delegatedCount > 1
          ? t("sidebarRow.urgencyDelegatedRunningCount", { count: delegatedCount })
          : t("sidebarRow.urgencyDelegatedRunning");
      const delegatedSegments: string[] = [baseDelegatedLabel];
      if (effectiveFields.showProgressAndElapsed) {
        if (item.todoProgress && item.todoProgress.total > 0) {
          delegatedSegments.push(`${item.todoProgress.completed}/${item.todoProgress.total}`);
        }
        if (formattedRunElapsed) {
          delegatedSegments.push(formattedRunElapsed);
        }
      }
      badgeText = delegatedSegments.join(" · ");
    } else if (topUrgencyBadge.kind === "unread") {
      badgeText = t("sidebarRow.urgencyUnread");
      badgeColor = resolveIdentityForeground("sky", isDark);
    } else if (topUrgencyBadge.kind === "cache_warmth" && topUrgencyBadge.cacheWarmth) {
      const display = computeCacheWarmthDisplay(topUrgencyBadge.cacheWarmth, nowMs);
      if (display.state !== "cold") {
        badgeIcon = "Clock";
        badgeMono = true;
        badgeColor =
          display.state === "expiring" ? theme.colors.statusWarning : theme.colors.foregroundMuted;
        badgeText = display.estimated
          ? t("triage.cacheEstimatedCountdown", { time: display.countdownText })
          : t("triage.cacheCountdown", { time: display.countdownText });
      }
    }

    if (badgeText) {
      urgencyMarkerNode = (
        <View
          style={[
            styles.inlinePillBadge,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {badgeIcon ? <Icon name={badgeIcon} size={metaIconSize} color={badgeColor} /> : null}
          <Text
            numberOfLines={1}
            style={[
              styles.inlinePillText,
              pillTextStyle,
              {
                color: badgeColor,
                fontFamily: badgeMono ? mono : undefined,
              },
            ]}
          >
            {badgeText}
          </Text>
        </View>
      );
    }
  }

  const { visibleLabels, overflowLabelCount } = useMemo(() => {
    if (
      placements.labels === "hidden" ||
      item.labels.length === 0 ||
      effectiveFields.maxVisibleLabels <= 0
    ) {
      return { visibleLabels: [] as readonly string[], overflowLabelCount: 0 };
    }
    const filteredLabels = filterDisplayWorkspaceLabels(item.labels, item.owner?.id);
    if (filteredLabels.length === 0) {
      return { visibleLabels: [] as readonly string[], overflowLabelCount: 0 };
    }
    const maxVisible = Number.isFinite(effectiveFields.maxVisibleLabels)
      ? Math.min(effectiveFields.maxVisibleLabels, MAX_SIDEBAR_ROW_VISIBLE_LABELS)
      : MAX_SIDEBAR_ROW_VISIBLE_LABELS;
    const sliced = filteredLabels.slice(0, maxVisible);
    return {
      visibleLabels: sliced,
      overflowLabelCount: Math.max(0, filteredLabels.length - sliced.length),
    };
  }, [effectiveFields.maxVisibleLabels, item.labels, item.owner?.id, placements.labels]);

  const hasWorktreeLabel = visibleLabels.some((lbl) => {
    const k = lbl.trim().toLowerCase();
    return k === "wt" || k === "worktree";
  });

  let guardMarkerNode: React.ReactNode = null;
  if (item.guard?.commitPushBlocked) {
    const isSharedMainBlock = item.guard.blockReason === "shared_main_checkout";
    const badgeColor = isSharedMainBlock ? theme.colors.statusWarning : theme.colors.statusDanger;
    const badgeText = isSharedMainBlock
      ? t("sidebarRow.sharedDirBadge")
      : t("sidebarRow.commitBlockedBadge");
    guardMarkerNode = (
      <View
        style={[
          styles.inlinePillBadge,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="ShieldAlert" size={metaIconSize} color={badgeColor} />
        <Text
          numberOfLines={1}
          style={[styles.inlinePillText, pillTextStyle, { color: badgeColor }]}
        >
          {badgeText}
        </Text>
      </View>
    );
  } else if (placements.guardSetup !== "hidden" && effectiveFields.densityMode !== "compact") {
    if (item.guard?.isSharedMainCheckout) {
      guardMarkerNode = (
        <Text
          numberOfLines={1}
          style={[styles.metaMutedText, metaTextStyle, { color: theme.colors.statusWarning }]}
        >
          {t("sidebarRow.sharedDirBadge")}
        </Text>
      );
    } else if (item.isWorktree && !hasWorktreeLabel) {
      guardMarkerNode = (
        <View style={styles.metaSegment}>
          <Icon name="GitBranch" size={metaIconSize} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={[styles.metaMutedText, metaTextStyle, { color: theme.colors.foregroundMuted }]}
          >
            {t("sidebarRow.worktreeBadge")}
          </Text>
        </View>
      );
    }
  }

  let setupStatusNode: React.ReactNode = null;
  if (placements.guardSetup !== "hidden") {
    if (item.setupStatus === "failed") {
      setupStatusNode = (
        <View
          style={[
            styles.inlinePillBadge,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="CircleAlert" size={metaIconSize} color={theme.colors.statusDanger} />
          <Text
            numberOfLines={1}
            style={[styles.inlinePillText, pillTextStyle, { color: theme.colors.statusDanger }]}
          >
            {t("sidebarRow.setupFailedBadge")}
          </Text>
        </View>
      );
    } else if (item.setupStatus === "blocked") {
      setupStatusNode = (
        <View
          style={[
            styles.inlinePillBadge,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="AlertTriangle" size={metaIconSize} color={theme.colors.statusWarning} />
          <Text
            numberOfLines={1}
            style={[styles.inlinePillText, pillTextStyle, { color: theme.colors.statusWarning }]}
          >
            {t("sidebarRow.setupBlockedBadge")}
          </Text>
        </View>
      );
    }
  }

  let backgroundWorkNode: React.ReactNode = null;
  const bgWorkCount = item.backgroundWorkCount ?? 0;
  if (placements.backgroundWork !== "hidden" && !isActiveRunning && bgWorkCount > 0) {
    backgroundWorkNode = (
      <View
        style={[
          styles.inlinePillBadge,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="Terminal" size={metaIconSize} color={theme.colors.statusWarning} />
        <Text
          numberOfLines={1}
          style={[
            styles.inlinePillText,
            pillTextStyle,
            { color: theme.colors.statusWarning, fontFamily: mono },
          ]}
        >
          {t("sidebarRow.backgroundWorkBadge", { count: bgWorkCount })}
        </Text>
      </View>
    );
  }

  let diffStatNode: React.ReactNode = null;
  if (
    placements.diffStat !== "hidden" &&
    item.diffStat &&
    (item.diffStat.additions > 0 || item.diffStat.deletions > 0)
  ) {
    diffStatNode = (
      <View style={styles.metaSegment}>
        {item.diffStat.additions > 0 ? (
          <Text
            numberOfLines={1}
            style={[
              styles.inlinePillText,
              pillTextStyle,
              { color: theme.colors.statusSuccess, fontFamily: mono },
            ]}
          >
            +{item.diffStat.additions}
          </Text>
        ) : null}
        {item.diffStat.deletions > 0 ? (
          <Text
            numberOfLines={1}
            style={[
              styles.inlinePillText,
              pillTextStyle,
              { color: theme.colors.statusDanger, fontFamily: mono },
            ]}
          >
            -{item.diffStat.deletions}
          </Text>
        ) : null}
      </View>
    );
  }

  let modelAndModeNode: React.ReactNode = null;
  if (placements.modelAndMode !== "hidden" && (item.modelLabel || item.currentModeId === "plan")) {
    modelAndModeNode = (
      <>
        {item.modelLabel ? (
          <View
            style={[
              styles.inlinePillBadge,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.inlinePillText,
                pillTextStyle,
                { color: theme.colors.foregroundMuted },
              ]}
            >
              {item.modelLabel}
            </Text>
          </View>
        ) : null}
        {item.currentModeId === "plan" ? (
          <View
            style={[
              styles.inlinePillBadge,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[styles.inlinePillText, pillTextStyle, { color: theme.colors.accent }]}
            >
              {t("sidebarRow.planModeBadge")}
            </Text>
          </View>
        ) : null}
      </>
    );
  }

  const unreadSummaryText = useMemo(() => {
    if (placements.resultSummary === "hidden") {
      return null;
    }
    if ((item.triage?.unreadCount ?? 0) <= 0) {
      return null;
    }
    const candidate =
      item.triage?.resultSummary ??
      handoffBrief?.resultSummary ??
      item.usage?.lastResultSummary ??
      null;
    return candidate && candidate.trim() ? candidate.trim() : null;
  }, [
    handoffBrief?.resultSummary,
    item.triage?.resultSummary,
    item.triage?.unreadCount,
    item.usage?.lastResultSummary,
    placements.resultSummary,
  ]);

  const visibleChangeRequest =
    placements.prLinks !== "hidden" && item.changeRequest?.isAuthoritative === true
      ? item.changeRequest
      : null;
  const visiblePrConflict = Boolean(
    placements.prLinks !== "hidden" &&
    effectiveFields.showPrConflict &&
    item.changeRequest?.isAuthoritative === true &&
    item.changeRequest?.hasConflict,
  );
  const visibleIssues = useMemo(() => {
    if (
      placements.linkedIssues === "hidden" ||
      !item.linkedIssues ||
      item.linkedIssues.length === 0
    ) {
      return [];
    }
    return item.linkedIssues.slice(0, MAX_INLINE_ISSUE_CHIPS);
  }, [item.linkedIssues, placements.linkedIssues]);

  const visiblePorts = useMemo(() => {
    if (placements.ports === "hidden" || !item.servicePorts || item.servicePorts.length === 0) {
      return [];
    }
    return item.servicePorts;
  }, [item.servicePorts, placements.ports]);

  let prBadgeIcon = "GitPullRequest";
  let prBadgeColor = theme.colors.foregroundMuted;
  let prChecksIcon: string | undefined;
  let prChecksColor: string | undefined;
  let prBadgeLabel = "";

  if (visibleChangeRequest) {
    const crPrefix = visibleChangeRequest.forgeKind === "gitlab" ? "MR" : "PR";
    const crSigil = visibleChangeRequest.forgeKind === "gitlab" ? "!" : "#";
    prBadgeLabel =
      visibleChangeRequest.number !== null
        ? `${crPrefix} ${crSigil}${visibleChangeRequest.number}`
        : crPrefix;

    if (visibleChangeRequest.state === "merged") {
      prBadgeIcon = "GitMerge";
      prBadgeColor = mergedStatusColor;
    } else if (visibleChangeRequest.state === "open") {
      prBadgeColor = theme.colors.statusSuccess;
    } else if (visibleChangeRequest.state === "draft") {
      prBadgeIcon = "GitPullRequestDraft";
      prBadgeLabel = `${prBadgeLabel} · ${t("sidebarRow.prStateDraft")}`;
      prBadgeColor = theme.colors.foregroundMuted;
    } else if (visibleChangeRequest.state === "closed") {
      prBadgeColor = theme.colors.statusDanger;
    }

    if (visibleChangeRequest.checksStatus === "failure") {
      prChecksIcon = "X";
      prChecksColor = theme.colors.statusDanger;
    } else if (visibleChangeRequest.checksStatus === "success") {
      prChecksIcon = "Check";
      prChecksColor = theme.colors.statusSuccess;
    } else if (visibleChangeRequest.checksStatus === "pending") {
      prChecksIcon = "Clock";
      prChecksColor = theme.colors.statusWarning;
    }
  }

  const showHostSegment = Boolean(placements.host !== "hidden" && showHostBadge && item.hostName);
  const showBranchSegment = Boolean(placements.projectBranch !== "hidden" && projectBranchText);

  let migratedBadgeNode: React.ReactNode = null;
  if (item.migratedTo) {
    migratedBadgeNode = (
      <View
        style={[
          styles.inlinePillBadge,
          {
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="ArrowUpRight" size={metaIconSize} color={theme.colors.statusWarning} />
        <Text
          numberOfLines={1}
          style={[styles.inlinePillText, pillTextStyle, { color: theme.colors.statusWarning }]}
        >
          {t("sidebarRow.migratedToBadge", { host: item.migratedTo.targetHostLabel })}
        </Text>
      </View>
    );
  }

  const handleRowMainPress = useCallback(() => {
    if (menuOpen) {
      closeRowMenu();
      return;
    }
    if (batchSelectMode) {
      if (isActiveRunning) {
        toast.show(t("sidebarRow.batchForbiddenRunningHint"), { variant: "warning" });
        return;
      }
      onToggleBatchSelect?.(item.key);
      return;
    }
    if (isTouchReordering) {
      onToggleTouchReorder?.(sectionId, item.key);
      return;
    }
    if (isTouchReorderActiveInSection) {
      onTouchReorderMoveTo?.(sectionId, item.key);
      return;
    }
    onOpenWorkspace(item);
  }, [
    batchSelectMode,
    closeRowMenu,
    isActiveRunning,
    isTouchReorderActiveInSection,
    isTouchReordering,
    item,
    menuOpen,
    onOpenWorkspace,
    onToggleBatchSelect,
    onToggleTouchReorder,
    onTouchReorderMoveTo,
    sectionId,
    t,
    toast,
  ]);

  const handleRowLongPress = useMemo(
    () => (isCompactOrTouch && !batchSelectMode ? () => setDetailOpen((prev) => !prev) : undefined),
    [batchSelectMode, isCompactOrTouch],
  );

  const renderPlacedLine = (targetLine: "line2" | "line3"): React.ReactNode => {
    const hasHostOnLine = showHostSegment && placements.host === targetLine;
    const hasBranchOnLine = showBranchSegment && placements.projectBranch === targetLine;
    const ownerLine = placements.owner !== "hidden" ? placements.owner : "line3";

    const nonLinkNodes: React.ReactNode[] = [];
    if (hasHostOnLine) {
      nonLinkNodes.push(
        <View key="host" style={styles.hostSegmentFixed}>
          <Icon name="Server" size={metaIconSize} color={hostIdentityColor} />
          <Text
            numberOfLines={1}
            style={[styles.metaMutedText, metaTextStyle, { color: hostIdentityColor }]}
          >
            {item.hostName}
          </Text>
        </View>,
      );
    }
    if (hasBranchOnLine) {
      nonLinkNodes.push(
        <View key="branch" style={styles.branchSegmentFlex}>
          {item.gitDirty ? (
            <View
              accessibilityLabel={t("sidebarRow.dirtyChangesLabel")}
              style={[styles.dirtyDot, { backgroundColor: theme.colors.statusWarning }]}
            />
          ) : null}
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[
              styles.metaBranchText,
              metaTextStyle,
              {
                color: theme.colors.foregroundMuted,
                fontFamily: mono,
              },
            ]}
          >
            {projectBranchText}
          </Text>
          {(item.gitAhead ?? 0) > 0 || (item.gitBehind ?? 0) > 0 ? (
            <Text
              numberOfLines={1}
              style={[
                styles.metaSyncCountText,
                metaTextStyle,
                { color: theme.colors.foregroundMuted, fontFamily: mono },
              ]}
            >
              {`${(item.gitAhead ?? 0) > 0 ? `↑${item.gitAhead}` : ""}${(item.gitBehind ?? 0) > 0 ? `↓${item.gitBehind}` : ""}`}
            </Text>
          ) : null}
        </View>,
      );
    }
    if (migratedBadgeNode && ownerLine === targetLine) {
      nonLinkNodes.push(<React.Fragment key="migrated">{migratedBadgeNode}</React.Fragment>);
    }
    if (attributionBadgeNode && placements.owner === targetLine) {
      nonLinkNodes.push(<React.Fragment key="owner">{attributionBadgeNode}</React.Fragment>);
    }
    if (dispatchedBotBadgeNode && ownerLine === targetLine) {
      nonLinkNodes.push(
        <React.Fragment key="dispatched-bot">{dispatchedBotBadgeNode}</React.Fragment>,
      );
    }
    if (handoffAnnotationBadgeNode && ownerLine === targetLine) {
      nonLinkNodes.push(
        <React.Fragment key="handoff">{handoffAnnotationBadgeNode}</React.Fragment>,
      );
    }
    if (urgencyMarkerNode && placements.urgency === targetLine) {
      nonLinkNodes.push(<React.Fragment key="urgency">{urgencyMarkerNode}</React.Fragment>);
    }
    const guardLine =
      item.guard?.commitPushBlocked && placements.guardSetup === "hidden"
        ? "line3"
        : placements.guardSetup;
    if (guardMarkerNode && guardLine === targetLine) {
      nonLinkNodes.push(<React.Fragment key="guard">{guardMarkerNode}</React.Fragment>);
    }
    if (setupStatusNode && placements.guardSetup === targetLine) {
      nonLinkNodes.push(<React.Fragment key="setup">{setupStatusNode}</React.Fragment>);
    }
    if (backgroundWorkNode && placements.backgroundWork === targetLine) {
      nonLinkNodes.push(<React.Fragment key="bgwork">{backgroundWorkNode}</React.Fragment>);
    }
    if (diffStatNode && placements.diffStat === targetLine) {
      nonLinkNodes.push(<React.Fragment key="diff">{diffStatNode}</React.Fragment>);
    }
    if (modelAndModeNode && placements.modelAndMode === targetLine) {
      nonLinkNodes.push(<React.Fragment key="model">{modelAndModeNode}</React.Fragment>);
    }
    if (placements.labels === targetLine && visibleLabels.length > 0) {
      nonLinkNodes.push(
        <View key="lbl:group" testID="sidebar-row-labels-inline" style={styles.inlineLabelsGroup}>
          {visibleLabels.map((lbl) => (
            <WorkspaceLabelPill
              key={`lbl:${lbl}`}
              label={lbl}
              catalog={labelColorsForHost}
              isDark={isDark}
              theme={theme}
            />
          ))}
          {overflowLabelCount > 0 ? (
            <View
              key="lbl:overflow"
              testID="sidebar-row-labels-overflow"
              style={[
                styles.inlinePillBadge,
                styles.inlineLabelsOverflow,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.inlinePillText,
                  pillTextStyle,
                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                ]}
              >
                +{overflowLabelCount}
              </Text>
            </View>
          ) : null}
        </View>,
      );
    }
    if (placements.linkedIssues === targetLine && visibleIssues.length > 0) {
      for (const issue of visibleIssues) {
        if (!issue.url) {
          nonLinkNodes.push(
            <View
              key={`iss:${issue.kind}:${issue.number}`}
              style={[
                styles.inlinePillBadge,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.inlinePillText,
                  pillTextStyle,
                  { color: theme.colors.foregroundMuted, fontFamily: mono },
                ]}
              >
                {issue.label}
              </Text>
            </View>,
          );
        }
      }
    }
    if (placements.ports === targetLine && visiblePorts.length > 0) {
      for (const svc of visiblePorts) {
        if (!svc.proxyUrl) {
          let portColor = theme.colors.accent;
          if (svc.status === "healthy") {
            portColor = theme.colors.statusSuccess;
          } else if (svc.status === "error") {
            portColor = theme.colors.statusDanger;
          }
          nonLinkNodes.push(
            <View
              key={`port:${svc.scriptName}:${svc.port}`}
              style={[
                styles.inlinePillBadge,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="Globe" size={metaIconSize} color={portColor} />
              <Text
                numberOfLines={1}
                style={[
                  styles.inlinePillText,
                  pillTextStyle,
                  { color: portColor, fontFamily: mono },
                ]}
              >
                :{svc.port}
              </Text>
            </View>,
          );
        }
      }
    }
    if (placements.note === targetLine && item.note) {
      nonLinkNodes.push(
        <View key="note" style={styles.previewLineRowFull}>
          <Icon name="FileText" size={metaIconSize} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={[styles.previewLineText, metaTextStyle, { color: theme.colors.foregroundMuted }]}
          >
            {item.note}
          </Text>
        </View>,
      );
    }
    if (placements.resultSummary === targetLine && unreadSummaryText) {
      nonLinkNodes.push(
        <View key="summary" style={styles.previewLineRowFull}>
          <Icon name="CornerDownRight" size={metaIconSize} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={[styles.previewLineText, metaTextStyle, { color: theme.colors.foregroundMuted }]}
          >
            {unreadSummaryText}
          </Text>
        </View>,
      );
    }

    const linkNodes: React.ReactNode[] = [];
    if (!batchSelectMode) {
      if (placements.prLinks === targetLine && visibleChangeRequest) {
        linkNodes.push(
          <InteractiveLinkChip
            key="pr"
            label={prBadgeLabel}
            accessibilityLabel={t("sidebarRow.openExternalLinkLabel", {
              label: prBadgeLabel,
            })}
            icon={prBadgeIcon}
            iconColor={prBadgeColor}
            trailingIcon={prChecksIcon}
            trailingIconColor={prChecksColor}
            textColor={prBadgeColor}
            monoFont={mono}
            compactTouch={isCompactOrTouch}
            theme={theme}
            onPress={() => handleOpenExternalSafe(visibleChangeRequest.url)}
          />,
        );
      }
      if (placements.prLinks === targetLine && visiblePrConflict && item.changeRequest) {
        linkNodes.push(
          <InteractiveLinkChip
            key="pr-conflict"
            label={t("sidebarRow.prConflictBadge")}
            accessibilityLabel={t("sidebarRow.openExternalLinkLabel", {
              label: t("sidebarRow.prConflictBadge"),
            })}
            icon="AlertTriangle"
            textColor={theme.colors.statusDanger}
            compactTouch={isCompactOrTouch}
            theme={theme}
            onPress={() => handleOpenExternalSafe(item.changeRequest!.url)}
          />,
        );
      }
      if (placements.linkedIssues === targetLine && visibleIssues.length > 0) {
        // Hermes disables ES6BlockScoping by default; use .forEach so deferred JSX callbacks get per-iteration closure slots.
        visibleIssues.forEach((issue) => {
          if (issue.url) {
            linkNodes.push(
              <InteractiveLinkChip
                key={`iss-link:${issue.kind}:${issue.number}`}
                label={issue.label}
                accessibilityLabel={t("sidebarRow.openExternalLinkLabel", {
                  label: issue.label,
                })}
                textColor={theme.colors.foregroundMuted}
                monoFont={mono}
                compactTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => handleOpenExternalSafe(issue.url!)}
              />,
            );
          }
        });
      }
      if (placements.ports === targetLine && visiblePorts.length > 0) {
        // Hermes disables ES6BlockScoping by default; use .forEach so deferred JSX callbacks get per-iteration closure slots.
        visiblePorts.forEach((svc) => {
          if (svc.proxyUrl) {
            let portColor = theme.colors.accent;
            if (svc.status === "healthy") {
              portColor = theme.colors.statusSuccess;
            } else if (svc.status === "error") {
              portColor = theme.colors.statusDanger;
            }
            const portText = `:${svc.port}`;
            linkNodes.push(
              <InteractiveLinkChip
                key={`port-link:${svc.scriptName}:${svc.port}`}
                label={portText}
                accessibilityLabel={t("sidebarRow.openExternalLinkLabel", {
                  label: `${svc.scriptName} ${portText}`,
                })}
                icon="Globe"
                textColor={portColor}
                monoFont={mono}
                compactTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => handleOpenExternalSafe(svc.proxyUrl!)}
              />,
            );
          }
        });
      }
    }

    // Auto-collapse when no fields on this line produce content
    if (nonLinkNodes.length === 0 && linkNodes.length === 0) {
      return null;
    }

    const isPureSingleBranchLine =
      hasBranchOnLine && linkNodes.length === 0 && nonLinkNodes.length <= (hasHostOnLine ? 2 : 1);

    if (isPureSingleBranchLine) {
      return (
        <View pointerEvents="none" style={[styles.hostBranchRow, { columnGap: density.metaGap }]}>
          {nonLinkNodes}
        </View>
      );
    }

    return (
      <View pointerEvents="box-none" style={[styles.metaWrapRow, { columnGap: density.metaGap }]}>
        {nonLinkNodes.length > 0 ? (
          <View
            pointerEvents="none"
            style={[styles.lineNonLinkGroup, { columnGap: density.metaGap }]}
          >
            {nonLinkNodes}
          </View>
        ) : null}
        {linkNodes}
      </View>
    );
  };

  const line2Node = renderPlacedLine("line2");
  const line3Node = renderPlacedLine("line3");

  const showReorderHandle = reorderEnabled && !batchSelectMode;
  const effectiveShowActionOverlay = showActionOverlay || isTouchReordering;

  let rowMenuBody: React.ReactNode = null;
  if (menuOpen) {
    rowMenuBody = (
      <>
        {menuSubmode === "main" ? (
          <>
            <View style={styles.quickActionStrip}>
              <MenuQuickTile
                icon="Pin"
                label={item.pinned ? t("sidebarRow.quickUnpin") : t("sidebarRow.quickPin")}
                accessibilityLabel={
                  item.pinned ? t("sidebarRow.menuUnpin") : t("sidebarRow.menuPin")
                }
                active={item.pinned}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => {
                  closeRowMenu();
                  togglePinnedWorkspace(item.key);
                }}
              />
              <MenuQuickTile
                icon="Info"
                label={t("sidebarRow.quickDetails")}
                accessibilityLabel={t("sidebarRow.detailsAction")}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => {
                  closeRowMenu();
                  setEditingAppearance(false);
                  setRenaming(false);
                  setEditingNote(false);
                  setDetailOpen(true);
                }}
              />
              <MenuQuickTile
                icon="Palette"
                label={t("sidebarRow.quickAppearance")}
                accessibilityLabel={t("sidebarRow.menuAppearance")}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={handleOpenAppearancePicker}
              />
              {item.changeRequest ? (
                <MenuQuickTile
                  icon="ExternalLink"
                  label={t("sidebarRow.quickOpenPr")}
                  accessibilityLabel={t("sidebarRow.menuOpenPr")}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => {
                    closeRowMenu();
                    handleOpenExternalSafe(item.changeRequest!.url);
                  }}
                />
              ) : null}
            </View>

            <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />

            {item.teamCollabEnabledOnHost && onOpenHandoff ? (
              <MenuRowButton
                icon="ArrowRightLeft"
                label={t("sidebarRow.menuOpenHandoff")}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => {
                  closeRowMenu();
                  onOpenHandoff(item);
                }}
              />
            ) : null}

            {item.teamCollabEnabledOnHost ? (
              <MenuRowButton
                icon="UserCheck"
                label={t("sidebarRow.menuAssignMember")}
                trailingChevron
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => setMenuSubmode("assign")}
              />
            ) : null}

            <MenuRowButton
              icon="SlidersHorizontal"
              label={t("sidebarRow.menuCustomize")}
              trailingChevron
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setMenuSubmode("customize")}
            />

            {item.cwd || item.branch ? (
              <View style={styles.compactCopyRow}>
                {item.cwd ? (
                  <MenuCompactChip
                    icon="Copy"
                    label={t("sidebarRow.copyPathShort")}
                    accessibilityLabel={t("sidebarRow.menuCopyPath")}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={handleCopyPath}
                  />
                ) : null}
                {item.branch ? (
                  <MenuCompactChip
                    icon="GitBranch"
                    label={t("sidebarRow.copyBranchShort")}
                    accessibilityLabel={t("sidebarRow.menuCopyBranch")}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={handleCopyBranch}
                  />
                ) : null}
              </View>
            ) : null}

            <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />

            <MenuRowButton
              icon="Archive"
              label={t("sidebarRow.menuArchive")}
              danger
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleRequestArchive}
            />
          </>
        ) : null}
        {menuSubmode === "customize" ? (
          <>
            <MenuRowButton
              icon="ArrowLeft"
              label={t("sidebarRow.menuBackToActions")}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setMenuSubmode("main")}
            />
            <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />

            <MenuRowButton
              icon="Pencil"
              label={t("sidebarRow.menuRename")}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleBeginRename}
            />

            <MenuRowButton
              icon="Sparkles"
              label={
                item.naming?.status === "degraded"
                  ? t("sidebarRow.menuRetryRuleRename")
                  : t("sidebarRow.menuRuleRename")
              }
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => void handleApplyRuleNaming()}
            />

            <MenuRowButton
              icon="Palette"
              label={t("sidebarRow.menuAppearance")}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleOpenAppearancePicker}
            />

            <MenuRowButton
              icon="FileText"
              label={item.note ? t("sidebarRow.menuEditNote") : t("sidebarRow.menuAddNote")}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={handleBeginEditNote}
            />

            <MenuRowButton
              icon="Volume2"
              label={t("sidebarRow.menuSound")}
              trailingChevron
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => {
                setSoundBackSubmode("customize");
                setMenuSubmode("sound");
              }}
            />

            {reorderEnabled && (canMoveUp || canMoveDown) ? (
              <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />
            ) : null}

            {reorderEnabled && canMoveUp ? (
              <MenuRowButton
                icon="ArrowUp"
                label={t("sidebarRow.moveUpAction")}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => {
                  closeRowMenu();
                  onMoveUp?.(sectionId, item.key);
                }}
              />
            ) : null}

            {reorderEnabled && canMoveDown ? (
              <MenuRowButton
                icon="ArrowDown"
                label={t("sidebarRow.moveDownAction")}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => {
                  closeRowMenu();
                  onMoveDown?.(sectionId, item.key);
                }}
              />
            ) : null}
          </>
        ) : null}
        {menuSubmode === "sound" ? (
          <RowSoundSubmenu
            hostId={item.hostId}
            workspaceId={item.workspaceId}
            showBack={menuOpenedFromMain}
            isCompactOrTouch={isCompactOrTouch}
            theme={theme}
            onBack={() => setMenuSubmode(soundBackSubmode)}
            onDone={closeRowMenu}
          />
        ) : null}
        {menuSubmode === "assign" ? (
          <>
            {menuOpenedFromMain ? (
              <>
                <MenuRowButton
                  icon="ArrowLeft"
                  label={t("sidebarRow.menuBackToActions")}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => setMenuSubmode("main")}
                />
                <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />
              </>
            ) : null}

            {item.teamCollabEnabledOnHost && item.owner !== null ? (
              <>
                <MenuRowButton
                  icon="UserMinus"
                  label={t("sidebarRow.menuReleaseOwner")}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => requestAssign(null)}
                />
                <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />
              </>
            ) : null}

            {enabledHostMembers.length === 0 ? (
              <View style={styles.emptyMembersMenuBlock}>
                <Text
                  style={[styles.emptyMembersMenuText, { color: theme.colors.foregroundMuted }]}
                >
                  {t("sidebarRow.menuNoMembers")}
                </Text>
                <MenuRowButton
                  icon="KeyRound"
                  label={t("sidebarRow.menuOpenSettings")}
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => {
                    closeRowMenu();
                    onOpenSettings();
                  }}
                />
              </View>
            ) : (
              enabledHostMembers.map((member) => {
                const selected = item.owner?.kind === "member" && item.owner.id === member.id;
                return (
                  <MenuRowButton
                    key={member.id}
                    icon={selected ? "Check" : "User"}
                    label={`${member.name} · @${member.id}`}
                    selected={selected}
                    isCompactOrTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() => requestAssign(member.id)}
                  />
                );
              })
            )}

            <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />

            <MenuRowButton
              icon={isBotOwner ? "Check" : "Bot"}
              label={t("sidebarRow.menuAssignBot")}
              selected={isBotOwner}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => requestAssign(SYSTEM_BOT_MEMBER_ID)}
            />
          </>
        ) : null}
      </>
    );
  }

  let desktopOverlayMenuNode: React.ReactNode = null;
  if (menuOpen && !isCompactOrTouch && rowMenuPortal && rowMenuBody !== null) {
    let overlayPosStyle: Record<string, number>;
    if (overlayPlacement) {
      overlayPosStyle = {
        right: overlayPlacement.right,
        ...(overlayPlacement.top !== null ? { top: overlayPlacement.top } : {}),
        ...(overlayPlacement.bottom !== null ? { bottom: overlayPlacement.bottom } : {}),
      };
    } else {
      overlayPosStyle = {
        top: Math.max(8, topChromeHeight + 32),
        right: 14,
      };
    }
    desktopOverlayMenuNode = (
      <View
        ref={floatingMenuRef}
        accessibilityRole="menu"
        style={[
          styles.floatingMenuOverlay,
          overlayPosStyle,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <ScrollView
          style={{ maxHeight: floatingMenuMaxHeight }}
          contentContainerStyle={styles.floatingMenuScrollContent}
        >
          {rowMenuBody}
        </ScrollView>
      </View>
    );
  }

  useEffect(() => {
    if (!rowMenuPortal || !menuOpen || isCompactOrTouch) {
      return;
    }
    return () => {
      rowMenuPortal.clear(effectiveMenuKey);
    };
  }, [effectiveMenuKey, isCompactOrTouch, menuOpen, rowMenuPortal]);

  useEffect(() => {
    if (!rowMenuPortal || !menuOpen || isCompactOrTouch || desktopOverlayMenuNode === null) {
      return;
    }
    rowMenuPortal.publish({ menuKey: effectiveMenuKey, node: desktopOverlayMenuNode });
  }, [desktopOverlayMenuNode, effectiveMenuKey, isCompactOrTouch, menuOpen, rowMenuPortal]);

  let inlineRowMenuNode: React.ReactNode = null;
  if (menuOpen && rowMenuBody !== null) {
    if (isCompactOrTouch) {
      let rowMenuModalTitle = item.title;
      if (menuSubmode === "assign") {
        rowMenuModalTitle = t("sidebarRow.menuAssignMember");
      } else if (menuSubmode === "customize") {
        rowMenuModalTitle = t("sidebarRow.menuCustomize");
      } else if (menuSubmode === "sound") {
        rowMenuModalTitle = t("sidebarRow.menuSound");
      }
      inlineRowMenuNode = (
        <Modal
          title={rowMenuModalTitle}
          open={menuOpen}
          onOpenChange={(next) => {
            if (!next) {
              closeRowMenu();
            }
          }}
        >
          <Modal.Content contentContainerStyle={styles.modalMenuContent}>
            {rowMenuBody}
          </Modal.Content>
        </Modal>
      );
    } else if (!rowMenuPortal) {
      inlineRowMenuNode = (
        <View
          accessibilityRole="menu"
          style={[
            styles.floatingMenu,
            menuOpenUpward ? styles.floatingMenuUpward : styles.floatingMenuDownward,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <ScrollView
            style={{ maxHeight: floatingMenuMaxHeight }}
            contentContainerStyle={styles.floatingMenuScrollContent}
          >
            {rowMenuBody}
          </ScrollView>
        </View>
      );
    }
  }

  return (
    <View
      ref={setCombinedRowRef}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      style={[
        styles.rowEnvelope,
        {
          marginVertical: density.rowMarginVertical,
          backgroundColor: rowBackground,
          zIndex: rowZIndex,
        },
      ]}
    >
      {/* Reorder Drop Indicator Line */}
      {dropIndicatorPosition ? (
        <View
          pointerEvents="none"
          style={[
            styles.reorderDropIndicator,
            dropIndicatorPosition === "before"
              ? styles.reorderDropIndicatorTop
              : styles.reorderDropIndicatorBottom,
            { backgroundColor: theme.colors.accent },
          ]}
        />
      ) : null}

      {/* Left Status Rail (non-interactive) */}
      {railColor ? (
        <View
          pointerEvents="none"
          style={[
            styles.statusRail,
            {
              top: density.statusRailInset,
              bottom: density.statusRailInset,
              backgroundColor: railColor,
            },
          ]}
        />
      ) : null}

      {/* Active Workspace or Touch-Reorder Outline (non-interactive, zero layout shift) */}
      {active || isTouchReordering ? (
        <View
          pointerEvents="none"
          style={[
            styles.activeOutline,
            {
              borderColor: isTouchReordering ? theme.colors.statusWarning : theme.colors.accent,
            },
          ]}
        />
      ) : null}

      <View style={styles.rowHorizontalTrack}>
        {/* Optional Leading Batch Selection Checkbox (Strictly sibling Pressable) */}
        {batchSelectMode ? (
          <BatchSelectCheckbox
            selected={batchSelected}
            forbidden={isActiveRunning}
            label={
              isActiveRunning
                ? t("sidebarRow.batchForbiddenRunningHint")
                : t("sidebarRow.batchSelectLabel", { title: item.title })
            }
            compactTouch={isCompactOrTouch}
            theme={theme}
            onPress={() => {
              if (isActiveRunning) {
                toast.show(t("sidebarRow.batchForbiddenRunningHint"), { variant: "warning" });
                return;
              }
              onToggleBatchSelect?.(item.key);
            }}
          />
        ) : null}

        {/* Optional Leading Manual Reorder Grip Handle (Strictly sibling Pressable) */}
        {showReorderHandle ? (
          <Pressable
            ref={reorderHandleDragRef}
            accessibilityRole="button"
            accessibilityLabel={t("sidebarRow.reorderHandleLabel", { title: item.title })}
            onPress={() => onToggleTouchReorder?.(sectionId, item.key)}
            onLongPress={() => onToggleTouchReorder?.(sectionId, item.key)}
            hitSlop={4}
            style={({ pressed }) => [
              styles.reorderHandleSlot,
              {
                minWidth: isCompactOrTouch ? 24 : 18,
                paddingVertical: density.rowPaddingVertical,
                opacity:
                  isTouchReordering || isRowHovered || allowRowBodyReorderDrag || isCompactOrTouch
                    ? 0.9
                    : 0.4,
              },
              pressed && styles.pressedDim,
            ]}
          >
            <Icon
              name="GripVertical"
              size={12}
              color={isTouchReordering ? theme.colors.accent : theme.colors.foregroundMuted}
            />
          </Pressable>
        ) : null}

        <View style={styles.rowMainArea}>
          {/* Full-Row Navigation Click Backdrop (Sibling #1 — covers padding & gaps cleanly without nested Pressables) */}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: batchSelectMode ? batchSelected : active }}
            accessibilityLabel={item.title}
            onPress={handleRowMainPress}
            onLongPress={handleRowLongPress}
            style={({ pressed }) => [styles.rowMainBackdropPressable, pressed && styles.pressedDim]}
          />

          <View
            pointerEvents="box-none"
            style={[
              styles.rowMainColumn,
              {
                paddingTop: density.rowPaddingVertical,
                paddingBottom: density.rowPaddingVertical,
                paddingLeft:
                  batchSelectMode || showReorderHandle
                    ? Math.max(4, density.rowPaddingLeft - 4)
                    : density.rowPaddingLeft,
                paddingRight: density.rowPaddingRight,
                gap: density.rowGap,
              },
            ]}
          >
            {/* First Line: Pin + Status Dot + Custom Icon + Bold Title + Relative Time */}
            <View
              pointerEvents="none"
              style={[
                styles.firstLineRow,
                {
                  paddingRight: firstLinePaddingRight,
                  minHeight: density.firstLineMinHeight,
                },
              ]}
            >
              <View style={[styles.titleLeadingGroup, { gap: density.titleGap }]}>
                {item.pinned ? (
                  <Icon name="Pin" size={density.iconSize} color={theme.colors.accent} />
                ) : null}
                {leadingStatusNode}
                {customIcon ? (
                  <View
                    style={[
                      styles.customIconBadge,
                      { backgroundColor: customColorTint ?? theme.colors.surface2 },
                    ]}
                  >
                    <Icon
                      name={customIcon}
                      size={density.iconSize}
                      color={customColorFg ?? theme.colors.foreground}
                    />
                  </View>
                ) : null}
                <Text
                  numberOfLines={titleLines}
                  style={[
                    styles.titleText,
                    {
                      color: customColorFg ?? theme.colors.foreground,
                      fontSize: density.titleFontSize,
                      lineHeight: density.titleLineHeight,
                    },
                  ]}
                >
                  {item.title}
                </Text>
              </View>

              {relativeTime &&
              !showQuickClaimButton &&
              !isCompactOrTouch &&
              !batchSelectMode &&
              !isTouchReordering ? (
                <Text
                  numberOfLines={1}
                  style={[
                    styles.relativeTimeText,
                    {
                      fontSize: density.metaFontSize,
                      lineHeight: density.titleLineHeight,
                      color: theme.colors.foregroundMuted,
                      opacity: showKebab || showInfoDetailBtn || showQuickAppearanceBtn ? 0 : 1,
                    },
                  ]}
                >
                  {relativeTime}
                </Text>
              ) : null}
            </View>

            {/* Placed Line 2 & Line 3 (Auto-collapsed when empty, link chips sit outside Pressable) */}
            {line2Node}
            {line3Node}
          </View>
        </View>
      </View>

      {/* Sibling #2: Right-Side Quick Actions or Touch Reorder Controls (Strictly sibling Pressables) */}
      {!batchSelectMode ? (
        <View
          pointerEvents={effectiveShowActionOverlay ? "box-none" : "none"}
          style={[
            styles.trailingActionsOverlay,
            {
              top: Math.max(4, density.rowPaddingVertical - 1),
              opacity: effectiveShowActionOverlay ? 1 : 0,
              backgroundColor: rowBackground,
            },
          ]}
        >
          {isTouchReordering ? (
            <>
              <RowIconButton
                icon="ArrowUp"
                label={t("sidebarRow.moveUpAction")}
                compactTouch={isCompactOrTouch}
                disabled={!canMoveUp}
                theme={theme}
                onPress={() => onMoveUp?.(sectionId, item.key)}
              />
              <RowIconButton
                icon="ArrowDown"
                label={t("sidebarRow.moveDownAction")}
                compactTouch={isCompactOrTouch}
                disabled={!canMoveDown}
                theme={theme}
                onPress={() => onMoveDown?.(sectionId, item.key)}
              />
              <RowIconButton
                icon="Check"
                label={t("sidebarRow.reorderDoneAction")}
                compactTouch={isCompactOrTouch}
                active
                accentColor={theme.colors.accent}
                theme={theme}
                onPress={() => onToggleTouchReorder?.(sectionId, item.key)}
              />
            </>
          ) : (
            <>
              {showQuickClaimButton ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("sidebarRow.claimAction")}
                  disabled={assigningBusy}
                  onPress={handlePressQuickClaim}
                  hitSlop={4}
                  style={({ pressed }) => [
                    styles.claimQuickBtn,
                    {
                      minHeight: isCompactOrTouch ? 28 : 22,
                      backgroundColor: theme.colors.surface2,
                      borderColor: theme.colors.accent,
                    },
                    assigningBusy && styles.disabledDim,
                    pressed && styles.pressedDim,
                  ]}
                >
                  <Icon name="UserCheck" size={11} color={theme.colors.accent} />
                  <Text
                    numberOfLines={1}
                    style={[styles.claimQuickBtnText, { color: theme.colors.accent }]}
                  >
                    {assigningBusy ? t("sidebarRow.claimingAction") : t("sidebarRow.claimAction")}
                  </Text>
                </Pressable>
              ) : null}

              {showInfoDetailBtn ? (
                <RowIconButton
                  buttonRef={(node) => {
                    infoButtonNodeRef.current = node;
                  }}
                  icon="Info"
                  label={t("sidebarRow.detailsAction")}
                  compactTouch={isCompactOrTouch}
                  active={detailOpen}
                  theme={theme}
                  onPress={() => {
                    closeRowMenu();
                    setEditingAppearance(false);
                    setRenaming(false);
                    setEditingNote(false);
                    setPendingTeammateAction(null);
                    setArchiveConfirmOpen(false);
                    setDetailOpen((prev) => !prev);
                  }}
                />
              ) : null}

              {showQuickAppearanceBtn ? (
                <RowIconButton
                  icon="Palette"
                  label={t("sidebarRow.appearanceAction")}
                  compactTouch={false}
                  active={editingAppearance}
                  accentColor={customColorFg ?? undefined}
                  theme={theme}
                  onPress={handleToggleAppearancePicker}
                />
              ) : null}

              {showKebab ? (
                <RowIconButton
                  icon="Ellipsis"
                  label={t("sidebarRow.moreActions")}
                  compactTouch={isCompactOrTouch}
                  active={menuOpen}
                  theme={theme}
                  onPress={() => {
                    if (menuOpen) {
                      closeRowMenu();
                    } else {
                      setEditingAppearance(false);
                      openMenuWithPlacement("main", true);
                    }
                  }}
                />
              ) : null}
            </>
          )}
        </View>
      ) : null}

      {/* Sibling #3: Inline Rename Bar */}
      {renaming ? (
        <View
          style={[
            styles.inlineBar,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          <TextInput
            value={renameDraft}
            onChangeText={setRenameDraft}
            placeholder={t("sidebarRow.renamePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            autoFocus
            editable={!savingRename}
            onKeyPress={handleRenameKeyPress}
            onSubmitEditing={() => void handleSubmitRename()}
            {...(Platform.OS === "web"
              ? ({
                  onCompositionStart: () => {
                    isImeComposingRef.current = true;
                  },
                  onCompositionEnd: () => {
                    isImeComposingRef.current = false;
                  },
                } as object)
              : {})}
            style={[
              styles.renameInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          />
          <View style={styles.inlineConfirmBtns}>
            <InlineSmallButton
              label={t("sidebarRow.cancelAction")}
              variant="ghost"
              disabled={savingRename}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setRenaming(false)}
            />
            <InlineSmallButton
              label={savingRename ? t("sidebarRow.renameSaving") : t("sidebarRow.renameSave")}
              variant="secondary"
              disabled={savingRename}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => void handleSubmitRename()}
            />
          </View>
        </View>
      ) : null}

      {/* Sibling #3B: Inline Workspace Note Editor */}
      {editingNote ? (
        <View
          style={[
            styles.inlineBar,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          <TextInput
            value={noteDraft}
            onChangeText={setNoteDraft}
            maxLength={MAX_WORKSPACE_NOTE_CODE_POINTS}
            placeholder={t("sidebarRow.notePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            autoFocus
            editable={!savingNote}
            onKeyPress={handleNoteKeyPress}
            onSubmitEditing={() => void handleSubmitNote(noteDraft)}
            {...(Platform.OS === "web"
              ? ({
                  onCompositionStart: () => {
                    noteImeComposingRef.current = true;
                  },
                  onCompositionEnd: () => {
                    noteImeComposingRef.current = false;
                  },
                } as object)
              : {})}
            style={[
              styles.renameInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          />
          <View style={styles.inlineConfirmBtns}>
            {item.note ? (
              <InlineSmallButton
                label={t("sidebarRow.noteClearAction")}
                variant="ghost"
                disabled={savingNote}
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => void handleSubmitNote(null)}
              />
            ) : null}
            <InlineSmallButton
              label={t("sidebarRow.cancelAction")}
              variant="ghost"
              disabled={savingNote}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setEditingNote(false)}
            />
            <InlineSmallButton
              label={savingNote ? t("sidebarRow.noteSavingAction") : t("sidebarRow.noteSaveAction")}
              variant="secondary"
              disabled={savingNote}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => void handleSubmitNote(noteDraft)}
            />
          </View>
        </View>
      ) : null}

      {/* Sibling #3C: Inline Quick Icon & Color Picker */}
      {!batchSelectMode && editingAppearance ? (
        <View
          style={[
            styles.inlineBar,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.appearanceHeaderRow}>
            <Text style={[styles.appearanceSectionLabel, { color: theme.colors.foregroundMuted }]}>
              {t("sidebarRow.appearanceHeading")}
            </Text>
            <View style={styles.appearanceHeaderActions}>
              {customIcon || customColor ? (
                <InlineSmallButton
                  label={t("sidebarRow.appearanceResetAction")}
                  variant="ghost"
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => void handleUpdateAppearance({ icon: null, color: null })}
                />
              ) : null}
              <InlineSmallButton
                label={t("sidebarRow.appearanceDoneAction")}
                variant="secondary"
                isCompactOrTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => setEditingAppearance(false)}
              />
            </View>
          </View>

          <View style={styles.appearanceSection}>
            <Text style={[styles.appearanceSubLabel, { color: theme.colors.foregroundMuted }]}>
              {t("sidebarRow.appearanceColorLabel")}
            </Text>
            <View style={styles.colorSwatchesWrap}>
              <ColorSwatchButton
                color={null}
                label={t("sidebarRow.appearanceColorDefault")}
                selected={customColor === null}
                compactTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => {
                  if (customColor !== null) {
                    void handleUpdateAppearance({ color: null });
                  }
                }}
              />
              {IDENTITY_COLOR_NAMES.map((colorName) => {
                const selected = customColor === colorName;
                return (
                  <ColorSwatchButton
                    key={colorName}
                    color={colorName}
                    label={t(COLOR_LABEL_KEYS[colorName])}
                    selected={selected}
                    compactTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() =>
                      void handleUpdateAppearance({ color: selected ? null : colorName })
                    }
                  />
                );
              })}
            </View>
          </View>

          <View style={styles.appearanceSection}>
            <Text style={[styles.appearanceSubLabel, { color: theme.colors.foregroundMuted }]}>
              {t("sidebarRow.appearanceIconLabel")}
            </Text>
            <View style={styles.iconGridWrap}>
              <IconPresetButton
                iconName={null}
                label={t("sidebarRow.appearanceIconNone")}
                selected={customIcon === null}
                activeColor={customColorFg ?? theme.colors.accent}
                activeTint={customColorTint ?? theme.colors.surface2}
                compactTouch={isCompactOrTouch}
                theme={theme}
                onPress={() => {
                  if (customIcon !== null) {
                    void handleUpdateAppearance({ icon: null });
                  }
                }}
              />
              {WORKSPACE_ICON_NAMES.map((iconName) => {
                const selected = customIcon === iconName;
                return (
                  <IconPresetButton
                    key={iconName}
                    iconName={iconName}
                    label={t(ICON_LABEL_KEYS[iconName])}
                    selected={selected}
                    activeColor={customColorFg ?? theme.colors.accent}
                    activeTint={customColorTint ?? theme.colors.surface2}
                    compactTouch={isCompactOrTouch}
                    theme={theme}
                    onPress={() =>
                      void handleUpdateAppearance({ icon: selected ? null : iconName })
                    }
                  />
                );
              })}
            </View>
          </View>
        </View>
      ) : null}

      {/* Sibling #4: Anti-Misfire Confirmation #1 — Teammate Running Warning */}
      {pendingTeammateAction !== null ? (
        <View
          style={[
            styles.inlineBar,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.statusWarning,
            },
          ]}
        >
          <View style={styles.inlineWarnRow}>
            <Icon name="AlertTriangle" size={13} color={theme.colors.statusWarning} />
            <Text style={[styles.inlineWarnText, { color: theme.colors.foreground }]}>
              {t("sidebarRow.teammateRunningWarn", { id: item.owner?.id ?? "" })}
            </Text>
          </View>
          <View style={styles.inlineConfirmBtns}>
            <InlineSmallButton
              label={t("sidebarRow.cancelAction")}
              variant="ghost"
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setPendingTeammateAction(null)}
            />
            <InlineSmallButton
              label={t("sidebarRow.confirmAction")}
              variant="warning"
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => {
                const action = pendingTeammateAction;
                setPendingTeammateAction(null);
                if (action.kind === "assign") {
                  void executeAssign(action.targetMemberId);
                } else {
                  setArchiveConfirmOpen(true);
                }
              }}
            />
          </View>
        </View>
      ) : null}

      {/* Sibling #5: Anti-Misfire Confirmation #2 — 5s Safe Archive Confirmation */}
      {archiveConfirmOpen ? (
        <View
          style={[
            styles.inlineBar,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text style={[styles.inlineWarnText, { color: theme.colors.foreground }]}>
            {t("sidebarRow.archiveConfirmPrompt")}
          </Text>
          <View style={styles.inlineConfirmBtns}>
            <InlineSmallButton
              label={t("sidebarRow.cancelAction")}
              variant="ghost"
              disabled={archivingBusy}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => setArchiveConfirmOpen(false)}
            />
            <InlineSmallButton
              label={
                archivingBusy
                  ? t("sidebarRow.archivingAction")
                  : t("sidebarRow.archiveConfirmAction")
              }
              variant="danger"
              disabled={archivingBusy}
              isCompactOrTouch={isCompactOrTouch}
              theme={theme}
              onPress={() => void handleExecuteArchive()}
            />
          </View>
        </View>
      ) : null}

      {/* Sibling #6: Mobile / Compact Expandable Detail Panel */}
      {isCompactOrTouch && detailOpen ? (
        <View
          style={[
            styles.mobileDetailBox,
            {
              backgroundColor: theme.colors.surface1,
              borderTopColor: theme.colors.border,
            },
          ]}
        >
          {detailModel.subtitle ? (
            <Text
              style={[
                styles.mobileDetailSubtitle,
                { color: detailModel.subtitleColor ?? theme.colors.foregroundMuted },
              ]}
            >
              {detailModel.subtitle}
            </Text>
          ) : null}

          {detailModel.alerts.map((alert) => {
            const sevColor =
              alert.severity === "danger" ? theme.colors.statusDanger : theme.colors.statusWarning;
            return (
              <View
                key={alert.id}
                style={[
                  styles.mobileDetailAlert,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: sevColor,
                  },
                ]}
              >
                <Text style={[styles.mobileDetailAlertText, { color: sevColor }]}>
                  {alert.text}
                </Text>
                {alert.actionLabel && alert.onAction ? (
                  <InlineSmallButton
                    label={alert.actionLabel}
                    variant="secondary"
                    isCompactOrTouch
                    theme={theme}
                    onPress={() => void alert.onAction?.()}
                  />
                ) : null}
              </View>
            );
          })}

          {detailModel.rows.map((dRow) => (
            <View key={dRow.id} style={styles.mobileDetailField}>
              <View style={styles.mobileDetailLabelRow}>
                <Text style={[styles.mobileDetailLabel, { color: theme.colors.foregroundMuted }]}>
                  {dRow.label}
                </Text>
                {dRow.copyAction ? (
                  <InlineSmallButton
                    label={dRow.copyAction.label}
                    variant="ghost"
                    isCompactOrTouch
                    theme={theme}
                    onPress={() => void dRow.copyAction?.onCopy()}
                  />
                ) : null}
              </View>
              {dRow.value ? (
                <Text
                  style={[
                    styles.mobileDetailValue,
                    {
                      color: dRow.valueColor ?? theme.colors.foreground,
                      fontFamily: dRow.mono ? mono : undefined,
                    },
                  ]}
                >
                  {dRow.value}
                </Text>
              ) : null}
              {dRow.subvalue ? (
                <Text
                  style={[
                    styles.mobileDetailSubvalue,
                    {
                      color: theme.colors.foregroundMuted,
                      fontFamily: dRow.mono ? mono : undefined,
                    },
                  ]}
                >
                  {dRow.subvalue}
                </Text>
              ) : null}
              {dRow.links && dRow.links.length > 0 ? (
                <View style={styles.mobileDetailLinksWrap}>
                  {dRow.links.map((link) => (
                    <InteractiveLinkChip
                      key={link.id}
                      label={link.label}
                      accessibilityLabel={t("sidebarRow.openExternalLinkLabel", {
                        label: link.label,
                      })}
                      textColor={link.color ?? theme.colors.accent}
                      monoFont={link.mono ? mono : undefined}
                      compactTouch
                      theme={theme}
                      onPress={() => void link.onPress()}
                    />
                  ))}
                </View>
              ) : null}
            </View>
          ))}

          {detailModel.emptyHint &&
          detailModel.rows.length === 0 &&
          detailModel.alerts.length === 0 ? (
            <Text style={[styles.mobileDetailEmpty, { color: theme.colors.foregroundMuted }]}>
              {detailModel.emptyHint}
            </Text>
          ) : null}

          {detailModel.overflowLabels.length > 0 ? (
            <View style={styles.mobileLabelsWrap}>
              {detailModel.overflowLabels.map((tag) => (
                <WorkspaceLabelPill
                  key={tag}
                  label={tag}
                  catalog={labelColorsForHost}
                  isDark={isDark}
                  theme={theme}
                />
              ))}
            </View>
          ) : null}

          {Boolean(item.teamCollabEnabledOnHost && onOpenHandoff) ||
          Boolean(item.changeRequest) ||
          Boolean(handoffBrief) ? (
            <View style={styles.mobileActionsWrap}>
              {item.teamCollabEnabledOnHost && onOpenHandoff ? (
                <InlineSmallButton
                  label={t("sidebarRow.menuOpenHandoff")}
                  variant="secondary"
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => onOpenHandoff(item)}
                />
              ) : null}
              {item.changeRequest ? (
                <InlineSmallButton
                  label={t("sidebarRow.menuOpenPr")}
                  variant="secondary"
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => handleOpenExternalSafe(item.changeRequest!.url)}
                />
              ) : null}
              {handoffBrief ? (
                <InlineSmallButton
                  label={t("handoff.copyAction")}
                  variant="secondary"
                  isCompactOrTouch={isCompactOrTouch}
                  theme={theme}
                  onPress={() => void handleCopyHandoff()}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Sibling #7: Overflow / Member Assignment Menu (Modal on touch/compact; desktop overlay hosted by sidebar-view) */}
      {inlineRowMenuNode}
    </View>
  );
});

const BatchSelectCheckbox = memo(function BatchSelectCheckbox({
  selected,
  forbidden,
  label,
  compactTouch,
  theme,
  onPress,
}: {
  selected: boolean;
  forbidden: boolean;
  label: string;
  compactTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  let boxBg = "transparent";
  let boxBorder = theme.colors.border;
  if (selected) {
    boxBg = theme.colors.accent;
    boxBorder = theme.colors.accent;
  } else if (hovered && !forbidden) {
    boxBg = theme.colors.surface2;
    boxBorder = theme.colors.foregroundMuted;
  }

  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected, disabled: forbidden }}
      accessibilityLabel={label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.batchCheckboxSlot,
        { minWidth: compactTouch ? 36 : 32 },
        forbidden && styles.disabledDim,
        pressed && !forbidden && styles.pressedDim,
      ]}
    >
      <View
        style={[
          styles.batchCheckboxBox,
          {
            backgroundColor: boxBg,
            borderColor: boxBorder,
          },
        ]}
      >
        {selected ? (
          <Icon
            name="Check"
            size={11}
            color={pickReadableForeground(theme.colors.accent, theme.colors.accentForeground)}
          />
        ) : null}
      </View>
    </Pressable>
  );
});

const RowIconButton = memo(function RowIconButton({
  buttonRef,
  icon,
  label,
  compactTouch,
  active = false,
  disabled = false,
  accentColor,
  theme,
  onPress,
}: {
  buttonRef?: (node: unknown) => void;
  icon: string;
  label: string;
  compactTouch: boolean;
  active?: boolean;
  disabled?: boolean;
  accentColor?: string;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const boxSize = compactTouch ? 28 : 22;
  let glyphColor = theme.colors.foregroundMuted;
  if (accentColor && !disabled) {
    glyphColor = accentColor;
  } else if ((hovered || active) && !disabled) {
    glyphColor = theme.colors.foreground;
  }

  return (
    <Pressable
      ref={buttonRef as never}
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      hitSlop={6}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.iconBtn,
        {
          width: boxSize,
          height: boxSize,
          backgroundColor: (hovered || active) && !disabled ? theme.colors.surface2 : "transparent",
        },
        disabled && styles.disabledDim,
        pressed && !disabled && styles.pressedDim,
      ]}
    >
      <Icon name={icon} size={14} color={glyphColor} />
    </Pressable>
  );
});

const ColorSwatchButton = memo(function ColorSwatchButton({
  color,
  label,
  selected,
  compactTouch,
  theme,
  onPress,
}: {
  color: IdentityColorName | null;
  label: string;
  selected: boolean;
  compactTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const size = compactTouch ? 28 : 22;
  const fill = color ? resolveIdentityBaseColor(color) : theme.colors.surface0;
  let borderColor = color ? "transparent" : theme.colors.border;
  if (selected) {
    borderColor = theme.colors.foreground;
  } else if (hovered) {
    borderColor = theme.colors.foregroundMuted;
  }

  let swatchIcon: React.ReactNode = null;
  if (color === null) {
    swatchIcon = (
      <Icon
        name="X"
        size={11}
        color={selected ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
    );
  } else if (selected) {
    swatchIcon = <Icon name="Check" size={11} color={pickReadableForeground(fill)} />;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={label}
      hitSlop={4}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.colorSwatchBtn,
        {
          width: size,
          height: size,
          backgroundColor: fill,
          borderColor,
          borderWidth: selected ? 2 : 1,
        },
        pressed && styles.pressedDim,
      ]}
    >
      {swatchIcon}
    </Pressable>
  );
});

const IconPresetButton = memo(function IconPresetButton({
  iconName,
  label,
  selected,
  activeColor,
  activeTint,
  compactTouch,
  theme,
  onPress,
}: {
  iconName: string | null;
  label: string;
  selected: boolean;
  activeColor: string;
  activeTint: string;
  compactTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const size = compactTouch ? 32 : 26;

  let bg = theme.colors.surface0;
  let borderColor = theme.colors.border;
  let glyphColor = theme.colors.foregroundMuted;
  if (selected) {
    bg = activeTint;
    borderColor = activeColor;
    glyphColor = activeColor;
  } else if (hovered) {
    bg = theme.colors.surface2;
    borderColor = theme.colors.foregroundMuted;
    glyphColor = theme.colors.foreground;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={label}
      hitSlop={2}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.iconPresetBtn,
        {
          width: size,
          height: size,
          backgroundColor: bg,
          borderColor,
          borderWidth: selected ? 1 : StyleSheet.hairlineWidth,
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon name={iconName ?? "X"} size={13} color={glyphColor} />
    </Pressable>
  );
});

const RowSoundSubmenu = memo(function RowSoundSubmenu({
  hostId,
  workspaceId,
  showBack,
  isCompactOrTouch,
  theme,
  onBack,
  onDone,
}: {
  hostId: string;
  workspaceId: string;
  showBack: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onBack(): void;
  onDone(): void;
}) {
  const { t } = useTeamCollabTranslation();
  const toast = useToast();
  const soundOverride = useWorkspaceSoundOverride(hostId, workspaceId);

  const applySound = useCallback(
    async (nextOverride: WorkspaceSoundOverride | null) => {
      onDone();
      try {
        await saveCrossHostWorkspaceSoundOverride(hostId, workspaceId, nextOverride);
        toast.show(t("sidebarRow.soundToastUpdated"), { variant: "success" });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("sidebarRow.soundToastFailed", { error: msg }));
      }
    },
    [hostId, onDone, t, toast, workspaceId],
  );

  const isDefault = soundOverride === null;
  const isMuted = soundOverride?.muted === true;

  return (
    <>
      {showBack ? (
        <>
          <MenuRowButton
            icon="ArrowLeft"
            label={t("sidebarRow.menuBackToActions")}
            isCompactOrTouch={isCompactOrTouch}
            theme={theme}
            onPress={onBack}
          />
          <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />
        </>
      ) : null}

      <MenuRowButton
        icon={isDefault ? "Check" : "Volume2"}
        label={t("sidebarRow.soundDefault")}
        selected={isDefault}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={() => void applySound(null)}
      />

      <MenuRowButton
        icon={isMuted ? "Check" : "VolumeX"}
        label={isMuted ? t("sidebarRow.soundUnmute") : t("sidebarRow.soundMute")}
        selected={isMuted}
        isCompactOrTouch={isCompactOrTouch}
        theme={theme}
        onPress={() => {
          if (isMuted) {
            const { muted: _ignored, ...rest } = soundOverride ?? {};
            void applySound(serializeWorkspaceSoundOverrideMetadata(rest));
          } else {
            void applySound({ ...soundOverride, muted: true });
          }
        }}
      />

      <View style={[styles.menuDivider, { backgroundColor: theme.colors.border }]} />

      {SOUND_PACK_IDS.map((packId: SoundPackId) => {
        const selected = !isMuted && soundOverride?.packId === packId;
        return (
          <MenuRowButton
            key={packId}
            icon={selected ? "Check" : "Volume2"}
            label={t(`sound.pack.${packId}.label`)}
            selected={selected}
            isCompactOrTouch={isCompactOrTouch}
            theme={theme}
            onPress={() => {
              const { muted: _ignored, ...rest } = soundOverride ?? {};
              void applySound({ ...rest, packId });
            }}
          />
        );
      })}
    </>
  );
});

const MenuQuickTile = memo(function MenuQuickTile({
  icon,
  label,
  accessibilityLabel,
  active = false,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  icon: string;
  label: string;
  accessibilityLabel: string;
  active?: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const fgColor = active ? theme.colors.accent : theme.colors.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={accessibilityLabel}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.quickActionTile,
        {
          minHeight: isCompactOrTouch ? 44 : 38,
          backgroundColor: hovered || active ? theme.colors.surface2 : "transparent",
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon name={icon} size={13} color={fgColor} />
      <Text
        numberOfLines={1}
        style={[
          styles.quickActionLabel,
          { color: active ? theme.colors.accent : theme.colors.foreground },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

const MenuCompactChip = memo(function MenuCompactChip({
  icon,
  label,
  accessibilityLabel,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  icon: string;
  label: string;
  accessibilityLabel: string;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={accessibilityLabel}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.compactCopyChip,
        {
          minHeight: isCompactOrTouch ? 34 : 28,
          backgroundColor: hovered ? theme.colors.surface2 : theme.colors.surface0,
          borderColor: theme.colors.border,
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon name={icon} size={12} color={theme.colors.foregroundMuted} />
      <Text
        numberOfLines={1}
        style={[styles.compactCopyLabel, { color: theme.colors.foregroundMuted }]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

const MenuRowButton = memo(function MenuRowButton({
  icon,
  label,
  danger = false,
  selected = false,
  trailingChevron = false,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  icon: string;
  label: string;
  danger?: boolean;
  selected?: boolean;
  trailingChevron?: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  let fgColor = theme.colors.foreground;
  let iconColor = theme.colors.foregroundMuted;
  if (danger) {
    fgColor = theme.colors.statusDanger;
    iconColor = theme.colors.statusDanger;
  } else if (selected) {
    fgColor = theme.colors.accent;
    iconColor = theme.colors.accent;
  }

  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.menuItemRow,
        {
          minHeight: isCompactOrTouch ? 36 : 30,
          backgroundColor: hovered || selected ? theme.colors.surface2 : "transparent",
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon name={icon} size={13} color={iconColor} />
      <Text numberOfLines={1} style={[styles.menuItemLabel, { color: fgColor }]}>
        {label}
      </Text>
      {trailingChevron ? (
        <Icon name="ChevronRight" size={12} color={theme.colors.foregroundMuted} />
      ) : null}
    </Pressable>
  );
});

const InlineSmallButton = memo(function InlineSmallButton({
  label,
  variant,
  disabled = false,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  label: string;
  variant: "ghost" | "secondary" | "warning" | "danger";
  disabled?: boolean;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);

  let bg = "transparent";
  let border = "transparent";
  let fg = theme.colors.foregroundMuted;
  if (variant === "secondary") {
    bg = hovered ? theme.colors.surface0 : theme.colors.surface2;
    border = theme.colors.border;
    fg = theme.colors.foreground;
  } else if (variant === "warning") {
    bg = theme.colors.surface2;
    border = theme.colors.statusWarning;
    fg = theme.colors.statusWarning;
  } else if (variant === "danger") {
    bg = theme.colors.statusDanger;
    border = theme.colors.statusDanger;
    fg = pickReadableForeground(theme.colors.statusDanger);
  } else if (hovered) {
    bg = theme.colors.surface2;
    fg = theme.colors.foreground;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.inlineSmallBtn,
        {
          minHeight: isCompactOrTouch ? 32 : 24,
          backgroundColor: bg,
          borderColor: border,
          borderWidth: border === "transparent" ? 0 : 1,
        },
        disabled && styles.disabledDim,
        pressed && !disabled && styles.pressedDim,
      ]}
    >
      <Text numberOfLines={1} style={[styles.inlineSmallBtnText, { color: fg }]}>
        {label}
      </Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  rowEnvelope: {
    position: "relative",
    borderRadius: 8,
    marginVertical: 2,
  },
  statusRail: {
    position: "absolute",
    left: 0,
    top: 8,
    bottom: 8,
    width: 3,
    borderRadius: 2,
    zIndex: 4,
  },
  activeOutline: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderRadius: 8,
    borderWidth: 1,
    zIndex: 5,
  },
  rowHorizontalTrack: {
    flexDirection: "row",
    alignItems: "stretch",
  },
  reorderDropIndicator: {
    position: "absolute",
    left: 8,
    right: 8,
    height: 2,
    borderRadius: 1,
    zIndex: 20,
  },
  reorderDropIndicatorTop: {
    top: -1,
  },
  reorderDropIndicatorBottom: {
    bottom: -1,
  },
  reorderHandleSlot: {
    paddingLeft: 4,
    alignItems: "center",
    justifyContent: "flex-start",
  },
  batchCheckboxSlot: {
    paddingLeft: 8,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "flex-start",
  },
  batchCheckboxBox: {
    width: 16,
    height: 16,
    marginTop: 2,
    borderRadius: 4,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  rowMainArea: {
    flex: 1,
    minWidth: 0,
    position: "relative",
  },
  rowMainBackdropPressable: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  rowMainColumn: {
    minWidth: 0,
  },
  lineNonLinkGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 6,
    rowGap: 4,
    flexShrink: 1,
    minWidth: 0,
    flexGrow: 1,
  },
  firstLineRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
    minHeight: 20,
  },
  titleLeadingGroup: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  customIconBadge: {
    width: 18,
    height: 18,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  titleText: {
    flex: 1,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "600",
  },
  relativeTimeText: {
    fontSize: 11,
    lineHeight: 20,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  hostBranchRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "nowrap",
    gap: 6,
    width: "100%",
    minWidth: 0,
  },
  hostSegmentFixed: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 0,
  },
  branchSegmentFlex: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flex: 1,
    minWidth: 0,
  },
  metaWrapRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 6,
    rowGap: 4,
  },
  metaSegment: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  dirtyDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  metaMutedText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
  },
  metaBranchText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
    flexShrink: 1,
    minWidth: 0,
  },
  metaSyncCountText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
    flexShrink: 0,
  },
  ownerHandleText: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
  },
  inlineLabelsGroup: {
    flexDirection: "row",
    flexWrap: "nowrap",
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
    overflow: "hidden",
  },
  inlineLabelsOverflow: {
    flexShrink: 0,
  },
  inlinePillBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inlinePillText: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "400",
    fontVariant: ["tabular-nums"],
  },
  previewLineRowFull: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    width: "100%",
    minWidth: 0,
  },
  previewLineText: {
    flex: 1,
    fontSize: 11,
    lineHeight: 16,
    fontWeight: "400",
  },
  trailingActionsOverlay: {
    position: "absolute",
    top: 7,
    right: 6,
    minHeight: 22,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingLeft: 4,
    borderRadius: 6,
    zIndex: 12,
  },
  claimQuickBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    borderRadius: 999,
    borderWidth: 1,
  },
  claimQuickBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  iconBtn: {
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  inlineBar: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderTopWidth: 1,
    gap: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
  },
  renameInput: {
    fontSize: 12,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  inlineWarnRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  inlineWarnText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "400",
  },
  inlineConfirmBtns: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
  inlineSmallBtn: {
    paddingHorizontal: 10,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  inlineSmallBtnText: {
    fontSize: 11,
    fontWeight: "500",
  },
  appearanceHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  appearanceHeaderActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  appearanceSectionLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  appearanceSection: {
    gap: 4,
  },
  appearanceSubLabel: {
    fontSize: 11,
    fontWeight: "400",
  },
  colorSwatchesWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  colorSwatchBtn: {
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  iconGridWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 4,
  },
  iconPresetBtn: {
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  mobileDetailBox: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
    borderBottomLeftRadius: 8,
    borderBottomRightRadius: 8,
  },
  mobileDetailSubtitle: {
    fontSize: 11,
    fontWeight: "400",
    lineHeight: 15,
  },
  mobileDetailAlert: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
  },
  mobileDetailAlertText: {
    flex: 1,
    fontSize: 11,
    fontWeight: "500",
  },
  mobileDetailField: {
    gap: 2,
  },
  mobileDetailLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  mobileDetailLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  mobileDetailValue: {
    fontSize: 12,
    fontWeight: "400",
  },
  mobileDetailSubvalue: {
    fontSize: 11,
    fontWeight: "400",
  },
  mobileDetailLinksWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
    paddingTop: 2,
  },
  mobileDetailEmpty: {
    fontSize: 11,
    fontWeight: "400",
  },
  mobileLabelsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 4,
    paddingTop: 4,
  },
  mobileActionsWrap: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
  floatingMenu: {
    position: "absolute",
    right: 8,
    minWidth: 220,
    maxWidth: 260,
    padding: 4,
    borderRadius: 8,
    borderWidth: 1,
    elevation: 6,
  },
  floatingMenuOverlay: {
    position: "absolute",
    minWidth: 220,
    maxWidth: 260,
    padding: 4,
    borderRadius: 8,
    borderWidth: 1,
    elevation: 6,
  },
  floatingMenuScrollContent: {
    gap: 2,
  },
  modalMenuContent: {
    paddingHorizontal: 12,
    paddingVertical: 12,
    gap: 2,
  },
  floatingMenuDownward: {
    top: 32,
  },
  floatingMenuUpward: {
    bottom: "100%",
    marginBottom: 4,
  },
  menuItemRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
  },
  menuItemLabel: {
    flex: 1,
    fontSize: 12,
    fontWeight: "400",
  },
  quickActionStrip: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 2,
    paddingHorizontal: 2,
    paddingBottom: 2,
  },
  quickActionTile: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    paddingHorizontal: 4,
    paddingVertical: 5,
    borderRadius: 6,
  },
  quickActionLabel: {
    flexShrink: 1,
    fontSize: 10,
    fontWeight: "500",
  },
  compactCopyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  compactCopyChip: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  compactCopyLabel: {
    flexShrink: 1,
    fontSize: 11,
    fontWeight: "500",
  },
  menuDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 2,
  },
  emptyMembersMenuBlock: {
    paddingHorizontal: 4,
    paddingVertical: 4,
    gap: 4,
  },
  emptyMembersMenuText: {
    fontSize: 11,
    paddingHorizontal: 6,
  },
  disabledDim: {
    opacity: 0.5,
  },
  dispatchedBotPill: {
    maxWidth: 112,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
