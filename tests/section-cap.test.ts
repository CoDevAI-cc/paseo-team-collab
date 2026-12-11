import { describe, expect, it } from "vitest";
import { capSectionItems, cutoffOf, findLatestSectionItem } from "../shared/section-cap.js";

interface StubItem {
  key: string;
  lastActivityAtMs: number;
}

describe("section-cap", () => {
  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const dayMs = 86_400_000;

  it("computes cutoff timestamps and returns null when disabled", () => {
    expect(cutoffOf(0, nowMs)).toBeNull();
    expect(cutoffOf(-5, nowMs)).toBeNull();
    expect(cutoffOf(7, nowMs)).toBe(nowMs - 7 * dayMs);
  });

  it("caps by row limit and preserves alwaysVisibleKeys past the limit", () => {
    const items: StubItem[] = [
      { key: "k1", lastActivityAtMs: nowMs },
      { key: "k2", lastActivityAtMs: nowMs - dayMs },
      { key: "k3", lastActivityAtMs: nowMs - 2 * dayMs },
      { key: "k4", lastActivityAtMs: nowMs - 3 * dayMs },
    ];

    const res = capSectionItems(items, 2, {
      alwaysVisibleKeys: new Set(["k4"]),
      keyOf: (i) => i.key,
      activityMsOf: (i) => i.lastActivityAtMs,
    });

    expect(res.visible.map((i) => i.key)).toEqual(["k1", "k2", "k4"]);
    expect(res.hiddenCount).toBe(1);
    expect(res.cappedBy).toBe(2);
  });

  it("hides items older than ageLimitDays while keeping alwaysVisibleKeys", () => {
    const items: StubItem[] = [
      { key: "recent", lastActivityAtMs: nowMs - 2 * dayMs },
      { key: "old-pinned", lastActivityAtMs: nowMs - 40 * dayMs },
      { key: "old-normal", lastActivityAtMs: nowMs - 40 * dayMs },
    ];

    const res = capSectionItems(items, 0, {
      ageLimitDays: 30,
      nowMs,
      alwaysVisibleKeys: new Set(["old-pinned"]),
      keyOf: (i) => i.key,
      activityMsOf: (i) => i.lastActivityAtMs,
    });

    expect(res.visible.map((i) => i.key)).toEqual(["recent", "old-pinned"]);
    expect(res.hiddenCount).toBe(1);
  });

  it("finds latest section item using custom timestampOf selector", () => {
    const sections = [
      {
        id: "sec_a",
        items: [
          { key: "ws_bg", lastActivityAtMs: 900, lastInteractionAtMs: 100 },
          { key: "ws_active", lastActivityAtMs: 200, lastInteractionAtMs: 800 },
        ],
      },
      {
        id: "sec_b",
        items: [{ key: "ws_human", lastActivityAtMs: 300, lastInteractionAtMs: 500 }],
      },
    ];

    expect(findLatestSectionItem(sections, "ws_active")).toEqual({
      key: "ws_bg",
      sectionId: "sec_a",
    });
    expect(
      findLatestSectionItem(sections, "ws_active", {
        timestampOf: (item) => item.lastInteractionAtMs,
      }),
    ).toEqual({
      key: "ws_human",
      sectionId: "sec_b",
    });
  });
});
