import React, { memo, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { View } from "react-native";

export const VIRTUALIZATION_THRESHOLD_ROWS = 40;
export const DEFAULT_OVERSCAN_PX = 600;
export const DEFAULT_VIEWPORT_HEIGHT_PX = 720;
export const SCROLL_QUANTIZE_PX = 64;

export interface SidebarRowHeightInputs {
  rowPaddingVertical: number;
  titleLineHeight: number;
  titleLines: 1 | 2 | 3;
}

export function estimateSidebarRowHeight({
  rowPaddingVertical,
  titleLineHeight,
  titleLines,
}: SidebarRowHeightInputs): number {
  const effectiveTitleLines = Math.min(titleLines, 2);
  const estimate = Math.round(rowPaddingVertical * 2 + titleLineHeight * effectiveTitleLines + 22);
  return Math.max(40, Math.min(104, estimate));
}

export interface VirtualWindowInput {
  itemCount: number;
  sectionTopY: number;
  scrollY: number;
  viewportHeight: number;
  rowHeight: number;
  overscanPx?: number;
}

export interface VirtualWindowRange {
  startIndex: number;
  endIndex: number;
}

export function computeVirtualWindow({
  itemCount,
  sectionTopY,
  scrollY,
  viewportHeight,
  rowHeight,
  overscanPx = DEFAULT_OVERSCAN_PX,
}: VirtualWindowInput): VirtualWindowRange {
  if (itemCount <= 0 || rowHeight <= 0) {
    return { startIndex: 0, endIndex: 0 };
  }

  const windowTop = scrollY - overscanPx;
  const windowBottom = scrollY + Math.max(viewportHeight, 120) + overscanPx;
  const sectionBottom = sectionTopY + itemCount * rowHeight;

  if (sectionBottom < windowTop || sectionTopY > windowBottom) {
    return { startIndex: 0, endIndex: 0 };
  }

  const rawStart = Math.floor((windowTop - sectionTopY) / rowHeight);
  const rawEnd = Math.ceil((windowBottom - sectionTopY) / rowHeight);
  const startIndex = Math.max(0, Math.min(itemCount, rawStart));
  const endIndex = Math.max(startIndex, Math.min(itemCount, rawEnd));
  return { startIndex, endIndex };
}

interface LayoutNode {
  parentId: string | null;
  y: number;
  height: number;
}

interface EstimatedSectionEntry {
  topY: number;
  itemCount: number;
  rowHeight: number;
}

export class SidebarViewportStore {
  private scrollY = 0;
  private quantizedBucket = 0;
  private viewportHeight = DEFAULT_VIEWPORT_HEIGHT_PX;
  private version = 0;
  private rowStyleSignature: string | null = null;
  private groupBySignature: string | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly layoutNodes = new Map<string, LayoutNode>();
  private readonly estimatedSections = new Map<string, EstimatedSectionEntry>();
  private readonly measuredRowHeights = new Map<string, number>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion(): number {
    return this.version;
  }

  getScrollY(): number {
    return this.scrollY;
  }

  getViewportHeight(): number {
    return this.viewportHeight;
  }

  setScrollY(nextY: number): void {
    const normalized = Math.max(0, nextY);
    this.scrollY = normalized;
    const nextBucket = Math.floor(normalized / SCROLL_QUANTIZE_PX);
    if (nextBucket !== this.quantizedBucket) {
      this.quantizedBucket = nextBucket;
      this.emit();
    }
  }

  clampScrollY(contentHeight: number): void {
    if (!Number.isFinite(contentHeight) || contentHeight < 0) {
      return;
    }
    const maxScrollY = Math.max(0, contentHeight - this.viewportHeight);
    if (this.scrollY > maxScrollY) {
      this.setScrollY(maxScrollY);
    }
  }

  syncDisplayConfig(rowStyleSignature: string, groupBySignature: string): void {
    let changed = false;
    if (this.rowStyleSignature !== null && this.rowStyleSignature !== rowStyleSignature) {
      if (this.measuredRowHeights.size > 0) {
        this.measuredRowHeights.clear();
        changed = true;
      }
    }
    this.rowStyleSignature = rowStyleSignature;

    if (this.groupBySignature !== null && this.groupBySignature !== groupBySignature) {
      if (this.layoutNodes.size > 0 || this.estimatedSections.size > 0) {
        this.layoutNodes.clear();
        this.estimatedSections.clear();
        changed = true;
      }
    }
    this.groupBySignature = groupBySignature;

    if (changed) {
      this.emit();
    }
  }

  hasMeasuredRowHeight(sectionId: string): boolean {
    return this.measuredRowHeights.has(sectionId);
  }

  setViewportHeight(nextHeight: number): void {
    if (nextHeight <= 0) {
      return;
    }
    if (Math.abs(nextHeight - this.viewportHeight) >= 16) {
      this.viewportHeight = nextHeight;
      this.emit();
    }
  }

  setLayoutNode(id: string, parentId: string | null, y: number, height: number): void {
    const prev = this.layoutNodes.get(id);
    if (
      prev &&
      prev.parentId === parentId &&
      Math.abs(prev.y - y) < 8 &&
      Math.abs(prev.height - height) < 8
    ) {
      return;
    }
    this.layoutNodes.set(id, { parentId, y, height });
    this.emit();
  }

  setEstimatedSection(sectionId: string, topY: number, itemCount: number, rowHeight: number): void {
    this.estimatedSections.set(sectionId, { topY, itemCount, rowHeight });
  }

  setMeasuredRowHeight(sectionId: string, nextRowHeight: number): void {
    if (!Number.isFinite(nextRowHeight) || nextRowHeight < 32 || nextRowHeight > 160) {
      return;
    }
    const rounded = Math.round(nextRowHeight);
    const prev = this.measuredRowHeights.get(sectionId);
    if (prev !== undefined && Math.abs(prev - rounded) < 4) {
      return;
    }
    this.measuredRowHeights.set(sectionId, rounded);
    this.emit();
  }

  getEffectiveRowHeight(sectionId: string, fallbackRowHeight: number): number {
    return this.measuredRowHeights.get(sectionId) ?? fallbackRowHeight;
  }

  getEffectiveSectionTop(sectionId: string): number | null {
    const node = this.layoutNodes.get(sectionId);
    if (node) {
      let totalY = node.y;
      let cursorId = node.parentId;
      let depth = 0;
      while (cursorId !== null && depth < 6) {
        const parent = this.layoutNodes.get(cursorId);
        if (!parent) {
          break;
        }
        totalY += parent.y;
        cursorId = parent.parentId;
        depth += 1;
      }
      return totalY;
    }
    return this.estimatedSections.get(sectionId)?.topY ?? null;
  }

  getRowEstimatedContentY(
    layoutNodeId: string,
    sectionId: string,
    rowIndex: number,
    fallbackRowHeight: number,
  ): number | null {
    const topY = this.getEffectiveSectionTop(layoutNodeId);
    if (topY === null || rowIndex < 0) {
      return null;
    }
    const rowHeight = this.getEffectiveRowHeight(sectionId, fallbackRowHeight);
    return topY + rowIndex * rowHeight;
  }

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function parseWindowSnapshot(snapshot: string): {
  startIndex: number;
  endIndex: number;
  rowHeight: number;
} {
  const parts = snapshot.split(":");
  return {
    startIndex: Number(parts[0] ?? 0),
    endIndex: Number(parts[1] ?? 0),
    rowHeight: Number(parts[2] ?? 56),
  };
}

export interface VirtualizedSectionRowsProps<T> {
  enabled: boolean;
  viewportStore: SidebarViewportStore;
  sectionId: string;
  layoutNodeId: string;
  estimatedTopY: number;
  estimatedRowHeight: number;
  items: readonly T[];
  getKey: (item: T) => string;
  pinnedKey?: string | null;
  renderRow: (item: T, index: number, totalCount: number) => React.ReactNode;
}

function VirtualizedSectionRowsInner<T>({
  enabled,
  viewportStore,
  sectionId,
  layoutNodeId,
  estimatedTopY,
  estimatedRowHeight,
  items,
  getKey,
  pinnedKey = null,
  renderRow,
}: VirtualizedSectionRowsProps<T>) {
  const itemCount = items.length;

  const latestParamsRef = useRef({
    enabled,
    viewportStore,
    sectionId,
    layoutNodeId,
    estimatedTopY,
    estimatedRowHeight,
    itemCount,
  });
  latestParamsRef.current = {
    enabled,
    viewportStore,
    sectionId,
    layoutNodeId,
    estimatedTopY,
    estimatedRowHeight,
    itemCount,
  };

  const getWindowSnapshot = useCallback((): string => {
    const p = latestParamsRef.current;
    if (!p.enabled || p.itemCount === 0) {
      return `0:${p.itemCount}:${p.estimatedRowHeight}`;
    }
    const sectionTopY = p.viewportStore.getEffectiveSectionTop(p.layoutNodeId) ?? p.estimatedTopY;
    const rowHeight = p.viewportStore.getEffectiveRowHeight(p.sectionId, p.estimatedRowHeight);
    const range = computeVirtualWindow({
      itemCount: p.itemCount,
      sectionTopY,
      scrollY: p.viewportStore.getScrollY(),
      viewportHeight: p.viewportStore.getViewportHeight(),
      rowHeight,
    });
    return `${range.startIndex}:${range.endIndex}:${rowHeight}`;
  }, []);

  const windowSnapshot = useSyncExternalStore(
    viewportStore.subscribe,
    getWindowSnapshot,
    getWindowSnapshot,
  );

  const pinnedIndex = useMemo(() => {
    if (!pinnedKey || !enabled) {
      return -1;
    }
    for (let idx = 0; idx < items.length; idx += 1) {
      if (getKey(items[idx]!) === pinnedKey) {
        return idx;
      }
    }
    return -1;
  }, [enabled, getKey, items, pinnedKey]);

  const { startIndex, endIndex, rowHeight } = parseWindowSnapshot(windowSnapshot);
  const sliceCount = enabled ? Math.max(0, endIndex - startIndex) : itemCount;
  const hasPinnedBefore = enabled && sliceCount > 0 && pinnedIndex >= 0 && pinnedIndex < startIndex;
  const hasPinnedAfter = enabled && sliceCount > 0 && pinnedIndex >= endIndex;
  const spacerHeightPx =
    enabled && sliceCount > 0 && !hasPinnedBefore && !hasPinnedAfter
      ? Math.max(0, itemCount - sliceCount) * rowHeight
      : 0;

  const handleContainerLayout = useCallback(
    (event: { nativeEvent: { layout: { height: number } } }) => {
      if (itemCount === 0 || sliceCount <= 0) {
        return;
      }
      if (enabled && (hasPinnedBefore || hasPinnedAfter)) {
        return;
      }
      if (enabled && startIndex !== 0 && viewportStore.hasMeasuredRowHeight(sectionId)) {
        return;
      }
      const renderedRowsHeight = event.nativeEvent.layout.height - spacerHeightPx;
      if (renderedRowsHeight > 0) {
        viewportStore.setMeasuredRowHeight(sectionId, renderedRowsHeight / sliceCount);
      }
    },
    [
      enabled,
      hasPinnedAfter,
      hasPinnedBefore,
      itemCount,
      sectionId,
      sliceCount,
      spacerHeightPx,
      startIndex,
      viewportStore,
    ],
  );

  const children: React.ReactNode[] = [];
  if (!enabled || itemCount === 0) {
    for (let idx = 0; idx < itemCount; idx += 1) {
      children.push(renderRow(items[idx]!, idx, itemCount));
    }
  } else if (sliceCount === 0) {
    if (pinnedIndex >= 0) {
      const beforePinnedPx = pinnedIndex * rowHeight;
      const afterPinnedPx = Math.max(0, itemCount - pinnedIndex - 1) * rowHeight;
      if (beforePinnedPx > 0) {
        children.push(<View key="__sp_before_pin__" style={{ height: beforePinnedPx }} />);
      }
      children.push(renderRow(items[pinnedIndex]!, pinnedIndex, itemCount));
      if (afterPinnedPx > 0) {
        children.push(<View key="__sp_after_pin__" style={{ height: afterPinnedPx }} />);
      }
    } else {
      children.push(<View key="__sp_empty__" style={{ height: itemCount * rowHeight }} />);
    }
  } else {
    if (hasPinnedBefore) {
      const beforePinnedPx = pinnedIndex * rowHeight;
      const betweenPinnedPx = Math.max(0, startIndex - pinnedIndex - 1) * rowHeight;
      if (beforePinnedPx > 0) {
        children.push(<View key="__sp_before_pin__" style={{ height: beforePinnedPx }} />);
      }
      children.push(renderRow(items[pinnedIndex]!, pinnedIndex, itemCount));
      if (betweenPinnedPx > 0) {
        children.push(<View key="__sp_between_pin_top__" style={{ height: betweenPinnedPx }} />);
      }
    } else if (startIndex > 0) {
      children.push(<View key="__sp_top__" style={{ height: startIndex * rowHeight }} />);
    }

    for (let idx = startIndex; idx < endIndex; idx += 1) {
      children.push(renderRow(items[idx]!, idx, itemCount));
    }

    if (hasPinnedAfter) {
      const betweenPinnedPx = Math.max(0, pinnedIndex - endIndex) * rowHeight;
      const afterPinnedPx = Math.max(0, itemCount - pinnedIndex - 1) * rowHeight;
      if (betweenPinnedPx > 0) {
        children.push(<View key="__sp_between_pin_bot__" style={{ height: betweenPinnedPx }} />);
      }
      children.push(renderRow(items[pinnedIndex]!, pinnedIndex, itemCount));
      if (afterPinnedPx > 0) {
        children.push(<View key="__sp_after_pin__" style={{ height: afterPinnedPx }} />);
      }
    } else if (endIndex < itemCount) {
      children.push(
        <View key="__sp_bottom__" style={{ height: (itemCount - endIndex) * rowHeight }} />,
      );
    }
  }

  return <View onLayout={handleContainerLayout}>{children}</View>;
}

export const VirtualizedSectionRows = memo(
  VirtualizedSectionRowsInner,
) as typeof VirtualizedSectionRowsInner;
