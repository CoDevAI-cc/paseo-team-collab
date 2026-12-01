export interface SectionCapResult<T> {
  readonly visible: readonly T[];
  readonly hiddenCount: number;
  readonly cappedBy: number | null;
}

/**
 * Limit how many leading rows a sidebar section renders.
 * `limit <= 0` means unlimited.
 */
export function capSectionItems<T>(items: readonly T[], limit: number): SectionCapResult<T> {
  if (!Number.isInteger(limit) || limit <= 0 || items.length <= limit) {
    return { visible: items, hiddenCount: 0, cappedBy: null };
  }
  return { visible: items.slice(0, limit), hiddenCount: items.length - limit, cappedBy: limit };
}

/**
 * Find the section holding the most recently active workspace so the sidebar
 * can offer a "Latest" jump when that row is collapsed, capped, or scrolled away.
 */
export function findLatestSectionItem(
  sections: readonly { id: string; items: readonly { key: string; lastActivityAtMs: number }[] }[],
  excludeKey: string | null,
): { key: string; sectionId: string } | null {
  let best: { key: string; sectionId: string; at: number } | null = null;
  for (const section of sections) {
    for (const item of section.items) {
      if (item.key === excludeKey) {
        continue;
      }
      if (best === null || item.lastActivityAtMs > best.at) {
        best = { key: item.key, sectionId: section.id, at: item.lastActivityAtMs };
      }
    }
  }
  return best ? { key: best.key, sectionId: best.sectionId } : null;
}
