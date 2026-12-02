import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useReduceMotion } from "./motion.js";

const MEASURE_TIMEOUT_MS = 300;
const ROW_MOUNT_SETTLE_MS = 60;
const SCROLL_SETTLE_MS = 120;
const JUMP_SETTLE_MS = 180;
const EDGE_FUDGE_PX = 4;
const JUMP_ICON = { above: "ArrowUp", below: "ArrowDown" } as const;

export interface ScrollableNode {
  measureInWindow?: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
  scrollTo?: (options: { y: number; animated?: boolean }) => void;
}

export type OffscreenDirection = "above" | "below" | null;

interface MeasuredSpan {
  y: number;
  height: number;
}

interface RowGeometry {
  rowTopInContent: number;
  rowHeight: number;
  listHeight: number;
}

export interface JumpTracker {
  readonly offscreen: OffscreenDirection;
  readonly setRow: (node: unknown) => void;
  readonly remeasure: () => void;
  readonly onScroll: (offsetY: number) => void;
  readonly jump: () => void;
}

function measureSpan(node: unknown): Promise<MeasuredSpan | null> {
  const fn = (node as ScrollableNode | null)?.measureInWindow?.bind(node);
  if (!fn) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), MEASURE_TIMEOUT_MS);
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

function directionFor(rowTop: number, geometry: RowGeometry): OffscreenDirection {
  if (geometry.listHeight <= 0 || geometry.rowHeight <= 0) {
    return null;
  }
  if (rowTop + geometry.rowHeight <= EDGE_FUDGE_PX) {
    return "above";
  }
  if (rowTop >= geometry.listHeight - EDGE_FUDGE_PX) {
    return "below";
  }
  return null;
}

export interface JumpRowFallback {
  getEstimatedOffsetY?: () => number | null;
  getViewportHeight?: () => number;
  rowHeight?: number;
}

/**
 * Tracks whether a row (by ref) sits outside the visible bounds of a ScrollView and
 * scrolls it back into view. Geometry is re-measured via measureInWindow after mount,
 * layout, content-size, and scroll-settle events; direction is derived arithmetically
 * between measurements. Supports estimated offscreen geometry when rows are virtualized.
 */
export function useJumpToRow(
  scrollRef: RefObject<ScrollableNode | null>,
  enabled: boolean,
  rowKey: string | null,
  fallback?: JumpRowFallback,
): JumpTracker {
  const rowRef = useRef<unknown>(null);
  const scrollYRef = useRef(0);
  const geometryRef = useRef<RowGeometry | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  const reduceMotion = useReduceMotion();
  const [offscreen, setOffscreen] = useState<OffscreenDirection>(null);

  const evaluate = useCallback(() => {
    if (!enabledRef.current) {
      geometryRef.current = null;
      setOffscreen(null);
      return;
    }
    void Promise.all([measureSpan(rowRef.current), measureSpan(scrollRef.current)]).then(
      ([row, list]) => {
        if (!row) {
          const estimatedTop = fallbackRef.current?.getEstimatedOffsetY?.() ?? null;
          const listHeight =
            list && list.height > 0
              ? list.height
              : (fallbackRef.current?.getViewportHeight?.() ?? 0);
          const estRowHeight = fallbackRef.current?.rowHeight ?? 48;
          if (estimatedTop !== null && listHeight > 0 && estRowHeight > 0) {
            const estimatedGeometry: RowGeometry = {
              rowTopInContent: estimatedTop,
              rowHeight: estRowHeight,
              listHeight,
            };
            geometryRef.current = estimatedGeometry;
            setOffscreen(directionFor(estimatedTop - scrollYRef.current, estimatedGeometry));
            return;
          }
          geometryRef.current = null;
          setOffscreen(null);
          return;
        }
        if (!list || row.height <= 0 || list.height <= 0) {
          geometryRef.current = null;
          setOffscreen(null);
          return;
        }
        const geometry: RowGeometry = {
          rowTopInContent: row.y - list.y + scrollYRef.current,
          rowHeight: row.height,
          listHeight: list.height,
        };
        geometryRef.current = geometry;
        setOffscreen(directionFor(geometry.rowTopInContent - scrollYRef.current, geometry));
      },
    );
  }, [scrollRef]);

  const scheduleRemeasure = useCallback(
    (delayMs: number) => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        evaluate();
      }, delayMs);
    },
    [evaluate],
  );

  const remeasure = useCallback(() => scheduleRemeasure(0), [scheduleRemeasure]);

  const onScroll = useCallback(
    (offsetY: number) => {
      scrollYRef.current = offsetY;
      if (!enabledRef.current || !geometryRef.current) {
        return;
      }
      setOffscreen(
        directionFor(geometryRef.current.rowTopInContent - offsetY, geometryRef.current),
      );
      scheduleRemeasure(SCROLL_SETTLE_MS);
    },
    [scheduleRemeasure],
  );

  const jump = useCallback(() => {
    void Promise.all([measureSpan(rowRef.current), measureSpan(scrollRef.current)]).then(
      ([row, list]) => {
        if (row && list && list.height > 0) {
          const targetY = Math.max(
            0,
            Math.round(
              scrollYRef.current + (row.y - list.y) - Math.max(0, (list.height - row.height) / 2),
            ),
          );
          scrollRef.current?.scrollTo?.({ y: targetY, animated: !reduceMotion });
          scheduleRemeasure(JUMP_SETTLE_MS);
          return;
        }

        const estimatedTop = fallbackRef.current?.getEstimatedOffsetY?.() ?? null;
        if (estimatedTop === null) {
          return;
        }
        const listHeight =
          list && list.height > 0
            ? list.height
            : (fallbackRef.current?.getViewportHeight?.() ?? 400);
        const estRowHeight = fallbackRef.current?.rowHeight ?? 48;
        const targetY = Math.max(
          0,
          Math.round(estimatedTop - Math.max(0, (listHeight - estRowHeight) / 2)),
        );
        scrollRef.current?.scrollTo?.({ y: targetY, animated: !reduceMotion });
        scheduleRemeasure(JUMP_SETTLE_MS);
      },
    );
  }, [reduceMotion, scheduleRemeasure, scrollRef]);

  const setRow = useCallback(
    (node: unknown) => {
      rowRef.current = node;
      if (node) {
        scheduleRemeasure(0);
      }
    },
    [scheduleRemeasure],
  );

  useEffect(() => {
    if (!enabled) {
      geometryRef.current = null;
      setOffscreen(null);
      return;
    }
    if (rowKey !== null) {
      scheduleRemeasure(ROW_MOUNT_SETTLE_MS);
    }
  }, [enabled, rowKey, scheduleRemeasure]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    },
    [],
  );

  return useMemo(
    () => ({ offscreen, setRow, remeasure, onScroll, jump }),
    [jump, offscreen, onScroll, remeasure, setRow],
  );
}

export const JumpPill = memo(function JumpPill({
  label,
  accessibilityLabel,
  direction,
  isCompactOrTouch,
  theme,
  onPress,
}: {
  label: string;
  accessibilityLabel: string;
  direction: OffscreenDirection;
  isCompactOrTouch: boolean;
  theme: PluginTheme;
  onPress(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const iconName = direction ? JUMP_ICON[direction] : "LocateFixed";
  const contentColor = hovered ? theme.colors.foreground : theme.colors.foregroundMuted;
  const minHeight = isCompactOrTouch ? 40 : 32;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={onPress}
      style={({ pressed }) => [
        styles.pill,
        {
          minHeight,
          borderRadius: minHeight / 2,
          backgroundColor: hovered ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: theme.colors.border,
        },
        pressed && styles.pressedDim,
      ]}
    >
      <Icon name={iconName} size={14} color={contentColor} />
      <Text numberOfLines={1} style={[styles.pillText, { color: contentColor }]}>
        {label}
      </Text>
    </Pressable>
  );
});

export const JumpPills = memo(function JumpPills({ children }: { children: React.ReactNode }) {
  return (
    <View pointerEvents="box-none" style={styles.pillsContainer}>
      <View style={styles.pillsRow}>{children}</View>
    </View>
  );
});

const styles = StyleSheet.create({
  pillsContainer: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 12,
    zIndex: 30,
    alignItems: "center",
    paddingHorizontal: 12,
  },
  pillsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: 6,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    maxWidth: "100%",
    paddingHorizontal: 10,
    borderWidth: 1,
    elevation: 4,
  },
  pillText: {
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  pressedDim: {
    opacity: 0.78,
  },
});
