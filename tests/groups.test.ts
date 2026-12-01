import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  appearanceSettings,
  AppearanceDocumentSchema,
  EMPTY_APPEARANCE,
  isEmptyAppearance,
  NO_APPEARANCE,
} from "../shared/appearance.js";
import {
  createGroupInDoc,
  deleteGroupInDoc,
  EMPTY_GROUPS,
  GROUP_COLORS,
  groupOfProject,
  groupsSettings,
  GroupsDocumentSchema,
  moveGroupInDoc,
  moveGroupStepInDoc,
  moveProjectInDoc,
  parentOf,
  reorderGroupInDoc,
  reorderProjectInDoc,
  sortByProjectOrder,
  subgroupsOf,
  topGroupOfProject,
  topLevelGroups,
  updateGroupInDoc,
  type Group,
} from "../shared/groups.js";
import {
  buildProjectGroupTree,
  collectProjectTreeCollapseIds,
  groupCollapseId,
  makeWorkspaceKey,
  projectCollapseId,
  resolveWorkspaceAncestorCollapseIds,
  resolveWorkspaceProjectKey,
  type SidebarWorkspaceItem,
} from "../shared/sidebar-model.js";

function makeWs(
  overrides: Partial<SidebarWorkspaceItem> & { workspaceId: string },
): SidebarWorkspaceItem {
  const hostId = overrides.hostId ?? "srv-1";
  return {
    key: overrides.key ?? makeWorkspaceKey(hostId, overrides.workspaceId),
    hostId,
    workspaceId: overrides.workspaceId,
    hostName: overrides.hostName ?? "Host 1",
    teamCollabEnabledOnHost: true,
    title: overrides.title ?? overrides.workspaceId,
    projectId: overrides.projectId !== undefined ? overrides.projectId : "p1",
    projectName: overrides.projectName !== undefined ? overrides.projectName : "Alpha",
    branch: "main",
    cwd: "/repo",
    isWorktree: true,
    owner: null,
    agentStatus: overrides.agentStatus ?? "idle",
    runningAgentCount: overrides.runningAgentCount ?? 0,
    labels: [],
    createdAtMs: overrides.createdAtMs ?? 1000,
    lastActivityAtMs: overrides.lastActivityAtMs ?? 1000,
    pinned: overrides.pinned ?? false,
  };
}

describe("shared/groups schema, tree hierarchy, and pure mutations", () => {
  it("defines host-scoped groups and appearance settings at v1 and parses {} into defaults", () => {
    expect(groupsSettings.id).toBe("groups");
    expect(groupsSettings.scope).toBe("host");
    expect(groupsSettings.version).toBe(1);
    expect(groupsSettings.schema.parse({})).toEqual(EMPTY_GROUPS);

    expect(appearanceSettings.id).toBe("appearance");
    expect(appearanceSettings.scope).toBe("host");
    expect(appearanceSettings.version).toBe(1);
    expect(appearanceSettings.schema.parse({})).toEqual(EMPTY_APPEARANCE);

    expect(GROUP_COLORS).toContain("blue");
    expect(isEmptyAppearance(NO_APPEARANCE)).toBe(true);
    expect(isEmptyAppearance({ color: "teal", icon: null })).toBe(false);
    expect(isEmptyAppearance({ color: null, icon: { kind: "emoji", value: "🚀" } })).toBe(false);
  });

  it("rejects duplicate group IDs and falls back per-field on unknown color/icon values", () => {
    const dup = GroupsDocumentSchema.safeParse({
      groups: [
        { id: "g1", name: "Platform" },
        { id: "g1", name: "Duplicate" },
      ],
    });
    expect(dup.success).toBe(false);

    const unknownFields = GroupsDocumentSchema.parse({
      groups: [
        {
          id: "g1",
          name: "Platform",
          color: "neon-future-color",
          icon: { kind: "future-svg", url: "x" },
          parentId: null,
        },
      ],
      membership: { '["h1","p1"]': "g1" },
      projectOrder: ['["h1","p1"]'],
    });
    expect(unknownFields).toEqual({
      groups: [
        {
          id: "g1",
          name: "Platform",
          color: null,
          icon: null,
          parentId: null,
        },
      ],
      membership: { '["h1","p1"]': "g1" },
      projectOrder: ['["h1","p1"]'],
    });

    const unknownAppearance = AppearanceDocumentSchema.parse({
      projects: {
        '["h1","p1"]': {
          color: "future-color",
          icon: { kind: "lucide", name: "FolderGit2" },
        },
      },
      pinned: {
        color: "amber-invalid",
        icon: { kind: "emoji", value: "📌" },
      },
    });
    expect(unknownAppearance.projects['["h1","p1"]']).toEqual({
      color: null,
      icon: { kind: "lucide", name: "FolderGit2" },
    });
    expect(unknownAppearance.pinned).toEqual({
      color: null,
      icon: { kind: "emoji", value: "📌" },
    });

    expect(z.toJSONSchema(groupsSettings.schema)).toMatchObject({ type: "object" });
    expect(z.toJSONSchema(appearanceSettings.schema)).toMatchObject({ type: "object" });
  });

  it("enforces 1-level subgroup depth via parentOf and prevents self-parent or nested subgroups", () => {
    const gTop: Group = { id: "g-top", name: "Backend", color: "blue", icon: null, parentId: null };
    const gSub: Group = {
      id: "g-sub",
      name: "Auth",
      color: "teal",
      icon: { kind: "lucide", name: "Shield" },
      parentId: "g-top",
    };
    const gDeep: Group = {
      id: "g-deep",
      name: "OAuth",
      color: null,
      icon: null,
      parentId: "g-sub",
    };
    const gSelf: Group = {
      id: "g-self",
      name: "Loop",
      color: null,
      icon: null,
      parentId: "g-self",
    };
    const gOrphan: Group = {
      id: "g-orphan",
      name: "Orphan",
      color: null,
      icon: null,
      parentId: "missing",
    };

    const doc = {
      groups: [gTop, gSub, gDeep, gSelf, gOrphan],
      membership: {
        p1: "g-sub",
        p2: "g-top",
        p3: "missing-group",
      },
      projectOrder: ["p2", "p1"],
    };

    expect(parentOf(doc, gTop)).toBeNull();
    expect(parentOf(doc, gSub)?.id).toBe("g-top");
    // 2nd-level subgroup, self-parent, and orphan parent degrade safely to top-level
    expect(parentOf(doc, gDeep)).toBeNull();
    expect(parentOf(doc, gSelf)).toBeNull();
    expect(parentOf(doc, gOrphan)).toBeNull();

    expect(topLevelGroups(doc).map((g) => g.id)).toEqual(["g-top", "g-deep", "g-self", "g-orphan"]);
    expect(subgroupsOf(doc, "g-top").map((g) => g.id)).toEqual(["g-sub"]);
    expect(subgroupsOf(doc, "g-sub")).toEqual([]);

    expect(groupOfProject(doc, "p1")?.id).toBe("g-sub");
    expect(topGroupOfProject(doc, "p1")?.id).toBe("g-top");
    expect(topGroupOfProject(doc, "p2")?.id).toBe("g-top");
    expect(groupOfProject(doc, "p3")).toBeNull();
    expect(topGroupOfProject(doc, "p3")).toBeNull();
  });

  it("supports creating, updating, moving, reordering, and deleting groups and subgroups safely", () => {
    let doc = EMPTY_GROUPS;
    doc = createGroupInDoc(
      doc,
      { name: "Frontend", color: "pink", icon: { kind: "emoji", value: "🎨" } },
      "g-fe",
      null,
    );
    doc = createGroupInDoc(
      doc,
      { name: "Backend", color: "blue", icon: { kind: "lucide", name: "Server" } },
      "g-be",
      null,
    );
    // Subgroup under g-be
    doc = createGroupInDoc(doc, { name: "Billing", color: "green", icon: null }, "g-bill", "g-be");
    // Attempting to create a 2nd-level subgroup under g-bill clamps to top-level
    doc = createGroupInDoc(doc, { name: "Nested", color: null, icon: null }, "g-nested", "g-bill");
    expect(doc.groups.find((g) => g.id === "g-nested")?.parentId).toBeNull();

    // Update name/color/icon preserves id and parentId
    doc = updateGroupInDoc(doc, "g-bill", {
      name: "Billing & Tax",
      color: "orange",
      icon: { kind: "lucide", name: "CreditCard" },
    });
    expect(doc.groups.find((g) => g.id === "g-bill")).toEqual({
      id: "g-bill",
      name: "Billing & Tax",
      color: "orange",
      icon: { kind: "lucide", name: "CreditCard" },
      parentId: "g-be",
    });

    // Cannot move a group that has subgroups (g-be) under g-fe
    const blockedMove = moveGroupInDoc(doc, "g-be", "g-fe");
    expect(blockedMove.groups.find((g) => g.id === "g-be")?.parentId).toBeNull();

    // Cannot move a group under another subgroup (enforces 1-level depth even without resolving grandparents)
    const blockedDeepMove = moveGroupInDoc(doc, "g-fe", "g-bill");
    expect(blockedDeepMove.groups.find((g) => g.id === "g-fe")?.parentId).toBeNull();

    // Also rejects moving under a group with a dangling non-null parentId
    const danglingDoc = {
      ...doc,
      groups: [
        ...doc.groups,
        { id: "g-dangling", name: "Dangling", color: null, icon: null, parentId: "missing-parent" },
      ],
    };
    const blockedDanglingMove = moveGroupInDoc(danglingDoc, "g-fe", "g-dangling");
    expect(blockedDanglingMove.groups.find((g) => g.id === "g-fe")?.parentId).toBeNull();

    // Can move g-nested under g-fe
    doc = moveGroupInDoc(doc, "g-nested", "g-fe");
    expect(doc.groups.find((g) => g.id === "g-nested")?.parentId).toBe("g-fe");

    // Assign projects and delete subgroup -> projects promote to parent group
    doc = moveProjectInDoc(doc, "proj-tax", "g-bill");
    doc = moveProjectInDoc(doc, "proj-web", "g-fe");
    doc = deleteGroupInDoc(doc, "g-bill");
    expect(doc.membership["proj-tax"]).toBe("g-be");

    // Delete top-level group -> its projects become ungrouped and its subgroups become top-level
    doc = deleteGroupInDoc(doc, "g-fe");
    expect(doc.membership["proj-web"]).toBeUndefined();
    expect(doc.groups.find((g) => g.id === "g-nested")?.parentId).toBeNull();

    // Step reorder top-level groups
    doc = moveGroupStepInDoc(doc, "g-nested", -1);
    expect(topLevelGroups(doc).map((g) => g.id)).toEqual(["g-nested", "g-be"]);
    doc = reorderGroupInDoc(doc, "g-be", 0);
    expect(topLevelGroups(doc).map((g) => g.id)).toEqual(["g-be", "g-nested"]);
  });

  it("reorders projects within and across groups while preserving unlisted natural order", () => {
    let doc = createGroupInDoc(EMPTY_GROUPS, { name: "Core", color: null, icon: null }, "g-core");
    doc = createGroupInDoc(doc, { name: "Apps", color: null, icon: null }, "g-apps");
    doc = moveProjectInDoc(doc, "p-a", "g-core");
    doc = moveProjectInDoc(doc, "p-b", "g-core");
    doc = moveProjectInDoc(doc, "p-c", "g-apps");

    doc = reorderProjectInDoc(doc, "p-b", "g-core", ["p-a", "p-b"], 0);
    expect(
      sortByProjectOrder(
        [{ key: "p-a" }, { key: "p-b" }, { key: "p-unlisted" }],
        doc.projectOrder,
        (x) => x.key,
      ).map((x) => x.key),
    ).toEqual(["p-b", "p-a", "p-unlisted"]);

    // Move p-a across to g-apps at index 0
    doc = reorderProjectInDoc(doc, "p-a", "g-apps", ["p-c"], 0);
    expect(doc.membership["p-a"]).toBe("g-apps");
    const appsRank = doc.projectOrder;
    expect(appsRank.indexOf("p-a")).toBeLessThan(appsRank.indexOf("p-c"));
  });

  it("builds hierarchical project group tree with 1-level subgroups, projectOrder, and ancestor collapse resolution", () => {
    let doc = createGroupInDoc(
      EMPTY_GROUPS,
      { name: "Platform", color: "blue", icon: null },
      "g-plat",
    );
    doc = createGroupInDoc(doc, { name: "Auth", color: "teal", icon: null }, "g-auth", "g-plat");
    doc = createGroupInDoc(doc, { name: "Empty Group", color: null, icon: null }, "g-empty");

    const pCoreKey = makeWorkspaceKey("srv-1", "core");
    const pSsoKey = makeWorkspaceKey("srv-1", "sso");
    const pWebKey = makeWorkspaceKey("srv-1", "web");

    doc = moveProjectInDoc(doc, pCoreKey, "g-plat");
    doc = moveProjectInDoc(doc, pSsoKey, "g-auth");
    doc = reorderProjectInDoc(doc, pWebKey, null, [], 0);

    const items: SidebarWorkspaceItem[] = [
      makeWs({
        workspaceId: "ws-core-1",
        projectId: "core",
        projectName: "Core API",
        agentStatus: "running",
        runningAgentCount: 1,
      }),
      makeWs({ workspaceId: "ws-sso-1", projectId: "sso", projectName: "SSO Gateway" }),
      makeWs({ workspaceId: "ws-web-1", projectId: "web", projectName: "Web App" }),
      makeWs({ workspaceId: "ws-uncat", projectId: null, projectName: null }),
    ];

    expect(resolveWorkspaceProjectKey(items[0]!)).toBe(pCoreKey);
    expect(resolveWorkspaceProjectKey(items[3]!)).toBe("__uncategorized__");

    const tree = buildProjectGroupTree({
      items,
      groupsDoc: doc,
      sortBy: "recent",
      hideEmptyGroups: false,
    });

    expect(tree.topGroups.map((g) => g.group.id)).toEqual(["g-plat", "g-empty"]);
    const plat = tree.topGroups[0]!;
    expect(plat.directProjects.map((p) => p.projectKey)).toEqual([pCoreKey]);
    expect(plat.subgroups.map((s) => s.group.id)).toEqual(["g-auth"]);
    expect(plat.subgroups[0]!.projects.map((p) => p.projectKey)).toEqual([pSsoKey]);
    expect(plat.workspaceCount).toBe(2);
    expect(plat.runningCount).toBe(1);

    expect(tree.ungroupedProjects.map((p) => p.projectKey)).toEqual([pWebKey, "__uncategorized__"]);

    expect(collectProjectTreeCollapseIds(tree)).toEqual([
      groupCollapseId("g-plat"),
      projectCollapseId(pCoreKey),
      groupCollapseId("g-auth"),
      projectCollapseId(pSsoKey),
      groupCollapseId("g-empty"),
      projectCollapseId(pWebKey),
      projectCollapseId("__uncategorized__"),
    ]);

    expect(resolveWorkspaceAncestorCollapseIds(tree, items[1]!.key)).toEqual([
      groupCollapseId("g-plat"),
      groupCollapseId("g-auth"),
      projectCollapseId(pSsoKey),
    ]);
    expect(resolveWorkspaceAncestorCollapseIds(tree, items[2]!.key)).toEqual([
      projectCollapseId(pWebKey),
    ]);

    // hideEmptyGroups hides g-empty when filtering/searching
    const filteredTree = buildProjectGroupTree({
      items,
      groupsDoc: doc,
      sortBy: "recent",
      hideEmptyGroups: true,
    });
    expect(filteredTree.topGroups.map((g) => g.group.id)).toEqual(["g-plat"]);

    // manualOrder + workspaceOrder reorders items within project buckets
    const wsA = makeWs({
      hostId: "m4",
      workspaceId: "ws-a",
      projectId: "proj-web",
      projectName: "Web",
      lastActivityAtMs: 100,
    });
    const wsB = makeWs({
      hostId: "m4",
      workspaceId: "ws-b",
      projectId: "proj-web",
      projectName: "Web",
      lastActivityAtMs: 300,
    });
    const wsC = makeWs({
      hostId: "m4",
      workspaceId: "ws-c",
      projectId: "proj-web",
      projectName: "Web",
      lastActivityAtMs: 200,
    });
    const manualTree = buildProjectGroupTree({
      items: [wsA, wsB, wsC],
      groupsDoc: EMPTY_GROUPS,
      sortBy: "recent",
      manualOrder: true,
      workspaceOrder: {
        [projectCollapseId(makeWorkspaceKey("m4", "proj-web"))]: [wsA.key, wsB.key],
      },
    });
    expect(manualTree.ungroupedProjects[0]?.items.map((i) => i.workspaceId)).toEqual([
      "ws-a",
      "ws-b",
      "ws-c",
    ]);
  });
});
