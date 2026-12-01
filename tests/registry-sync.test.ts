// @vitest-environment node
import { describe, expect, it } from "vitest";

interface RegistryArtifact {
  kind: string;
  remote?: string;
  commit?: string;
  tag?: string;
}

interface RegistryEntry {
  name?: string;
  artifact: RegistryArtifact;
  repository?: {
    url?: string;
    commit?: string;
  };
}

interface RegistryEntryUpdateResult {
  upToDate: boolean;
  previousCommit: string;
  previousTag: string;
  nextEntry: RegistryEntry;
}

const syncModuleUrl = new URL("../scripts/sync-paseo-registry.mjs", import.meta.url).href;
const { buildRegistryEntryUpdate } = (await import(syncModuleUrl)) as {
  buildRegistryEntryUpdate: (
    entry: RegistryEntry,
    target: { tag: string; commit: string },
  ) => RegistryEntryUpdateResult;
};

describe("sync-paseo-registry entry builder", () => {
  const nextCommit = "bc44179d80ba658f29ad61ea5cbb747c8990b0d4";
  const prevCommit = "74f3bca31c0e0312d8100b7ac504920e13fc22fb";

  it("updates artifact.tag alongside artifact.commit and repository.commit", () => {
    const entry: RegistryEntry = {
      name: "team-collab",
      artifact: {
        kind: "git",
        remote: "https://github.com/CoDevAI-cc/paseo-team-collab.git",
        commit: prevCommit,
        tag: "v0.1.2",
      },
      repository: {
        url: "https://github.com/CoDevAI-cc/paseo-team-collab",
        commit: prevCommit,
      },
    };

    const res = buildRegistryEntryUpdate(entry, { tag: "v0.2.0", commit: nextCommit });
    expect(res.upToDate).toBe(false);
    expect(res.previousCommit).toBe(prevCommit);
    expect(res.previousTag).toBe("v0.1.2");
    expect(res.nextEntry.artifact).toEqual({
      kind: "git",
      remote: "https://github.com/CoDevAI-cc/paseo-team-collab.git",
      commit: nextCommit,
      tag: "v0.2.0",
    });
    expect(res.nextEntry.repository).toEqual({
      url: "https://github.com/CoDevAI-cc/paseo-team-collab",
      commit: nextCommit,
    });
  });

  it("treats stale artifact.tag as out of date even when commit matches", () => {
    const entry: RegistryEntry = {
      artifact: {
        kind: "git",
        remote: "https://github.com/CoDevAI-cc/paseo-team-collab.git",
        commit: nextCommit,
        tag: "v0.1.2",
      },
      repository: {
        url: "https://github.com/CoDevAI-cc/paseo-team-collab",
        commit: nextCommit,
      },
    };

    const res = buildRegistryEntryUpdate(entry, { tag: "v0.2.0", commit: nextCommit });
    expect(res.upToDate).toBe(false);
    expect(res.nextEntry.artifact.tag).toBe("v0.2.0");
  });

  it("marks entry up to date when commit, tag, and repository.commit all match", () => {
    const entry: RegistryEntry = {
      artifact: {
        kind: "git",
        remote: "https://github.com/CoDevAI-cc/paseo-team-collab.git",
        commit: nextCommit,
        tag: "v0.2.0",
      },
      repository: {
        url: "https://github.com/CoDevAI-cc/paseo-team-collab",
        commit: nextCommit,
      },
    };

    const res = buildRegistryEntryUpdate(entry, { tag: "v0.2.0", commit: nextCommit });
    expect(res.upToDate).toBe(true);
  });
});
