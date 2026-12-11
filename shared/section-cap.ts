const DAY_MS = 86_400_000;

export interface SectionCapResult<T> {
  readonly visible: readonly T[];
  readonly hiddenCount: number;
  readonly cappedBy: number | null;
}

export interface SectionCapOptions<T> {
  /** Hide items with lastActivityAtMs older than this many days; <= 0 disables age limit. */
  readonly ageLimitDays?: number;
  /** Reference epoch ms for age cutoff; defaults to Date.now(). */
  readonly nowMs?: number;
  /** Keys that remain visible even past row count or age limits (e.g. open/pinned workspace). */
  readonly alwaysVisibleKeys?: ReadonlySet<string>;
  /** Extract item key for alwaysVisibleKeys check. */
  readonly keyOf?: (item: T) => string;
  /** Extract last activity epoch ms for age limit check. */
  readonly activityMsOf?: (item: T) => number;
}

/** Age cutoff in epoch ms for a limit of `days`; null when the limit is off. */
export function cutoffOf(days: number, nowMs: number = Date.now()): number | null {
  return Number.isFinite(days) && days > 0 ? nowMs - days * DAY_MS : null;
}

/**
 * Limit how many leading rows a sidebar section renders, optionally hiding items
 * older than `ageLimitDays` behind "Show more" while keeping `alwaysVisibleKeys` visible.
 * `limit <= 0` means unlimited row count.
 */
export function capSectionItems<T>(
  items: readonly T[],
  limit: number,
  options?: SectionCapOptions<T>,
): SectionCapResult<T> {
  const ageLimitDays = options?.ageLimitDays ?? 0;
  const cutoff = cutoffOf(ageLimitDays, options?.nowMs);
  const alwaysVisibleKeys = options?.alwaysVisibleKeys;
  const keyOf = options?.keyOf;
  const activityMsOf = options?.activityMsOf;

  const isAlwaysVisible = (item: T): boolean =>
    Boolean(alwaysVisibleKeys && keyOf && alwaysVisibleKeys.has(keyOf(item)));

  const hasCountLimit = Number.isInteger(limit) && limit > 0;
  if (!hasCountLimit && cutoff === null) {
    return { visible: items, hiddenCount: 0, cappedBy: null };
  }

  const survivors =
    cutoff === null || !activityMsOf
      ? items
      : items.filter((item) => {
          if (isAlwaysVisible(item)) return true;
          const at = activityMsOf(item);
          return !Number.isFinite(at) || at <= 0 || at >= cutoff;
        });

  if (!hasCountLimit || survivors.length <= limit) {
    return {
      visible: survivors,
      hiddenCount: items.length - survivors.length,
      cappedBy: null,
    };
  }

  const head = survivors.slice(0, limit);
  const tail = survivors.slice(limit).filter(isAlwaysVisible);
  const visible = tail.length > 0 ? [...head, ...tail] : head;
  return { visible, hiddenCount: items.length - visible.length, cappedBy: limit };
}

/**
 * Find the section holding the most recently active workspace so the sidebar
 * can offer a "Latest" jump when that row is collapsed, capped, or scrolled away.
 */
export function findLatestSectionItem<
  T extends { readonly key: string; readonly lastActivityAtMs: number },
>(
  sections: readonly { id: string; items: readonly T[] }[],
  excludeKey: string | null,
  options?: { timestampOf?: (item: T) => number },
): { key: string; sectionId: string } | null {
  const timestampOf = options?.timestampOf ?? ((item: T) => item.lastActivityAtMs);
  let best: { key: string; sectionId: string; at: number } | null = null;
  for (const section of sections) {
    for (const item of section.items) {
      if (item.key === excludeKey) {
        continue;
      }
      const at = timestampOf(item);
      if (best === null || at > best.at) {
        best = { key: item.key, sectionId: section.id, at };
      }
    }
  }
  return best ? { key: best.key, sectionId: best.sectionId } : null;
}
