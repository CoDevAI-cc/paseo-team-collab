// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  hasUnresolvedConflictMarkers,
  threeWayMergeMarkdown,
} from "../shared/hub-three-way-merge.js";

describe("hub-three-way-merge", () => {
  it("normalizes CRLF and returns unchanged when local equals remote", () => {
    const res = threeWayMergeMarkdown({
      base: "# Title\nline 1\n",
      local: "# Title\r\nline 1\r\n",
      remote: "# Title\nline 1\n",
    });
    expect(res.status).toBe("unchanged");
    expect(res.changedFromLocal).toBe(false);
    expect(res.hasConflicts).toBe(false);
    expect(res.conflicts).toEqual([]);
    expect(res.merged).toBe("# Title\nline 1\n");
  });

  it("fast-forwards empty local file when base is null", () => {
    const res = threeWayMergeMarkdown({
      base: null,
      local: "   \n\t ",
      remote: "# Agents\nFollow SOP.",
    });
    expect(res.status).toBe("clean");
    expect(res.changedFromLocal).toBe(true);
    expect(res.hasConflicts).toBe(false);
    expect(res.merged).toBe("# Agents\nFollow SOP.");
  });

  it("refuses silent overwrite when base is null and local is non-empty", () => {
    const res = threeWayMergeMarkdown({
      base: null,
      local: "# Local Soul\nCustom voice.",
      remote: "# Hub Soul\nStandard voice.",
    });
    expect(res.status).toBe("conflict");
    expect(res.hasConflicts).toBe(true);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]?.startLineInMerged).toBe(1);
    expect(res.merged).toContain("<<<<<<< LOCAL");
    expect(res.merged).toContain("# Local Soul\nCustom voice.");
    expect(res.merged).toContain("=======");
    expect(res.merged).toContain("# Hub Soul\nStandard voice.");
    expect(res.merged).toContain(">>>>>>> HUB");
    expect(hasUnresolvedConflictMarkers(res.merged)).toBe(true);
  });

  it("fast-forwards remote-only changes and keeps local-only changes", () => {
    const remoteOnly = threeWayMergeMarkdown({
      base: "a\nb\nc",
      local: "a\nb\nc",
      remote: "a\nb-hub\nc",
    });
    expect(remoteOnly.status).toBe("clean");
    expect(remoteOnly.changedFromLocal).toBe(true);
    expect(remoteOnly.merged).toBe("a\nb-hub\nc");

    const localOnly = threeWayMergeMarkdown({
      base: "a\nb\nc",
      local: "a\nb-local\nc",
      remote: "a\nb\nc",
    });
    expect(localOnly.status).toBe("unchanged");
    expect(localOnly.changedFromLocal).toBe(false);
    expect(localOnly.merged).toBe("a\nb-local\nc");
  });

  it("cleanly merges non-overlapping edits and converges identical overlapping edits", () => {
    const nonOverlap = threeWayMergeMarkdown({
      base: "line1\nline2\nline3\nline4\nline5",
      local: "line1-local\nline2\nline3\nline4\nline5",
      remote: "line1\nline2\nline3\nline4\nline5-hub",
    });
    expect(nonOverlap.status).toBe("clean");
    expect(nonOverlap.hasConflicts).toBe(false);
    expect(nonOverlap.merged).toBe("line1-local\nline2\nline3\nline4\nline5-hub");

    const convergent = threeWayMergeMarkdown({
      base: "line1\nline2\nline3",
      local: "line1\nshared-edit\nline3",
      remote: "line1\nshared-edit\nline3",
    });
    expect(convergent.status).toBe("unchanged");
    expect(convergent.hasConflicts).toBe(false);
    expect(convergent.merged).toBe("line1\nshared-edit\nline3");

    const convergentWithOther = threeWayMergeMarkdown({
      base: "a\nb\nc\nd",
      local: "a\nsame\nc\nd-local",
      remote: "a\nsame\nc\nd",
    });
    expect(convergentWithOther.status).toBe("unchanged");
    expect(convergentWithOther.hasConflicts).toBe(false);
    expect(convergentWithOther.merged).toBe("a\nsame\nc\nd-local");
  });

  it("emits structured conflicts with startLineInMerged on overlapping divergent edits", () => {
    const res = threeWayMergeMarkdown({
      base: "header\nrule\nfooter",
      local: "header\nlocal rule\nfooter",
      remote: "header\nhub rule\nfooter",
    });
    expect(res.status).toBe("conflict");
    expect(res.hasConflicts).toBe(true);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]).toEqual({
      index: 0,
      baseLines: ["rule"],
      localLines: ["local rule"],
      remoteLines: ["hub rule"],
      startLineInMerged: 2,
    });
    expect(res.merged).toBe(
      [
        "header",
        "<<<<<<< LOCAL",
        "local rule",
        "=======",
        "hub rule",
        ">>>>>>> HUB",
        "footer",
      ].join("\n"),
    );
    expect(res.diffFromLocal.some((line) => line.kind === "add")).toBe(true);
  });

  it("degrades safely to whole-file conflict when exceeding LCS pair budget", () => {
    const baseLines = Array.from({ length: 1500 }, (_, i) => `base-${i}`);
    const localLines = Array.from({ length: 1500 }, (_, i) => `local-${i}`);
    const remoteLines = Array.from({ length: 1500 }, (_, i) => `remote-${i}`);
    const res = threeWayMergeMarkdown({
      base: baseLines.join("\n"),
      local: localLines.join("\n"),
      remote: remoteLines.join("\n"),
    });
    expect(res.status).toBe("conflict");
    expect(res.hasConflicts).toBe(true);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]?.startLineInMerged).toBe(1);
    expect(hasUnresolvedConflictMarkers(res.merged)).toBe(true);
  });

  it("hasUnresolvedConflictMarkers ignores Markdown Setext headings and detects markers", () => {
    expect(hasUnresolvedConflictMarkers("Title\n=======\nBody")).toBe(false);
    expect(hasUnresolvedConflictMarkers("<<<<<<< LOCAL\na\n=======\nb\n>>>>>>> HUB")).toBe(true);
    expect(hasUnresolvedConflictMarkers("leftover\n>>>>>>> HUB")).toBe(true);
    expect(hasUnresolvedConflictMarkers("leftover\n<<<<<<<")).toBe(true);
    expect(hasUnresolvedConflictMarkers("clean markdown")).toBe(false);
  });
});
