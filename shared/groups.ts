import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Named group and project heading colors. Stored by name; client maps each to a display color. */
export const GROUP_COLORS = [
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "purple",
  "pink",
] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

export const GroupColorSchema = z.enum(GROUP_COLORS);

/** A group or project icon: a Lucide export name (PascalCase) or a single emoji. */
export const GroupIconSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("lucide"),
    name: z.string().regex(/^[A-Z][A-Za-z0-9]{0,47}$/),
  }),
  z.object({
    kind: z.literal("emoji"),
    value: z.string().trim().min(1).max(16),
  }),
]);
export const groupIcon = GroupIconSchema;
export type GroupIcon = z.output<typeof GroupIconSchema>;

export const GroupSchema = z.object({
  /** Stable id, never reused; membership references it. */
  id: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  color: GroupColorSchema.nullable().catch(null).default(null),
  icon: GroupIconSchema.nullable().catch(null).default(null),
  /**
   * Parent group id: set on a subgroup (one level only). The parent must be a top-level group;
   * otherwise (missing, itself a subgroup, or this group) the group shows as top-level.
   */
  parentId: z.string().min(1).nullable().catch(null).default(null),
});
export type Group = z.output<typeof GroupSchema>;

export type GroupDraft = Omit<Group, "id" | "parentId">;

export const GroupsDocumentSchema = z
  .object({
    groups: z
      .array(GroupSchema)
      .catch(() => [])
      .default(() => []),
    membership: z
      .record(z.string(), z.string())
      .catch(() => ({}))
      .default(() => ({})),
    projectOrder: z
      .array(z.string())
      .catch(() => [])
      .default(() => []),
  })
  .refine((doc) => new Set(doc.groups.map((entry) => entry.id)).size === doc.groups.length, {
    message: "Group ids must be unique",
    path: ["groups"],
  });

/**
 * Host-scoped (shared across devices) custom project groups document.
 * `groups` array order is the display order (top-level groups, and each group's subgroups among themselves).
 * `membership` maps a host-qualified project key (`ProjectRef.key`) to a group id; unmapped projects are ungrouped.
 * `projectOrder` is the project display order (project keys) inside every group and ungrouped;
 * unlisted projects follow in natural alphabetical order.
 */
export const groupsSettings = defineSettings({
  id: "groups",
  scope: "host",
  version: 1,
  schema: GroupsDocumentSchema,
});

export type GroupsDocument = z.output<typeof GroupsDocumentSchema>;

export const EMPTY_GROUPS: GroupsDocument = groupsSettings.schema.parse({});

/** The group a project belongs to, or null when ungrouped or its group no longer exists. */
export function groupOfProject(doc: GroupsDocument, projectKey: string): Group | null {
  const groupId = doc.membership[projectKey];
  if (!groupId) return null;
  return doc.groups.find((entry) => entry.id === groupId) ?? null;
}

/** The group's parent when it is a valid 1-level subgroup (parent exists and is top-level); otherwise null. */
export function parentOf(doc: GroupsDocument, group: Group): Group | null {
  if (!group.parentId || group.parentId === group.id) return null;
  const parent = doc.groups.find((entry) => entry.id === group.parentId);
  return parent && parent.parentId === null ? parent : null;
}

/** Groups shown at the top level, in display order: groups without a valid parent. */
export function topLevelGroups(doc: GroupsDocument): Group[] {
  return doc.groups.filter((entry) => parentOf(doc, entry) === null);
}

/** A top-level group's 1-level subgroups, in display order. */
export function subgroupsOf(doc: GroupsDocument, groupId: string): Group[] {
  return doc.groups.filter(
    (entry) => entry.parentId === groupId && parentOf(doc, entry)?.id === groupId,
  );
}

/** The top-level group a project shows under (its group, or that group's parent), or null when ungrouped. */
export function topGroupOfProject(doc: GroupsDocument, projectKey: string): Group | null {
  const group = groupOfProject(doc, projectKey);
  return group ? (parentOf(doc, group) ?? group) : null;
}

/** `items` in the stored project order; unlisted projects follow last, keeping their input order (stable). */
export function sortByProjectOrder<T>(
  items: readonly T[],
  order: readonly string[],
  keyOf: (item: T) => string,
): T[] {
  if (order.length === 0) return [...items];
  const rank = new Map(order.map((key, index) => [key, index]));
  const at = (item: T) => rank.get(keyOf(item)) ?? Number.MAX_SAFE_INTEGER;
  return [...items].sort((a, b) => at(a) - at(b));
}

function resolveValidNewParentId(doc: GroupsDocument, rawParentId: string | null): string | null {
  if (!rawParentId) return null;
  const parent = doc.groups.find((entry) => entry.id === rawParentId);
  // Enforce 1-level subgroup depth: parent must exist and be top-level itself.
  return parent && parent.parentId === null ? parent.id : null;
}

/** Appends a new top-level group or 1-level subgroup with a unique id. */
export function createGroupInDoc(
  doc: GroupsDocument,
  draft: GroupDraft,
  id: string,
  parentId: string | null = null,
): GroupsDocument {
  const trimmedId = id.trim();
  const trimmedName = draft.name.trim();
  if (!trimmedId || !trimmedName) {
    return doc;
  }
  if (doc.groups.some((entry) => entry.id === trimmedId)) {
    return doc;
  }
  const validParentId = resolveValidNewParentId(doc, parentId);
  return {
    ...doc,
    groups: [
      ...doc.groups,
      {
        id: trimmedId,
        name: trimmedName,
        color: draft.color ?? null,
        icon: draft.icon ?? null,
        parentId: validParentId,
      },
    ],
  };
}

/** Updates a group's name, color, and icon while preserving its id and parentId. */
export function updateGroupInDoc(
  doc: GroupsDocument,
  id: string,
  draft: GroupDraft,
): GroupsDocument {
  const trimmedName = draft.name.trim();
  if (!trimmedName) {
    return doc;
  }
  let changed = false;
  const nextGroups = doc.groups.map((entry) => {
    if (entry.id !== id) return entry;
    changed = true;
    return {
      ...entry,
      name: trimmedName,
      color: draft.color ?? null,
      icon: draft.icon ?? null,
    };
  });
  return changed ? { ...doc, groups: nextGroups } : doc;
}

/**
 * Deletes a group. A subgroup's projects promote up to its parent group;
 * a top-level group's projects become ungrouped and its subgroups become top-level.
 */
export function deleteGroupInDoc(doc: GroupsDocument, id: string): GroupsDocument {
  const target = doc.groups.find((entry) => entry.id === id);
  if (!target) {
    return doc;
  }
  const parentId = parentOf(doc, target)?.id ?? null;
  const nextMembership: Record<string, string> = {};
  for (const [projectKey, groupId] of Object.entries(doc.membership)) {
    if (groupId !== id) {
      nextMembership[projectKey] = groupId;
    } else if (parentId) {
      nextMembership[projectKey] = parentId;
    }
  }
  return {
    ...doc,
    groups: doc.groups
      .filter((entry) => entry.id !== id)
      .map((entry) => (entry.parentId === id ? { ...entry, parentId: null } : entry)),
    membership: nextMembership,
  };
}

/**
 * Makes a group a 1-level subgroup of `parentId` (or top-level when null).
 * Rejects self-parenting, non-existent/subgroup parents, or moving a group that already has subgroups.
 */
export function moveGroupInDoc(
  doc: GroupsDocument,
  id: string,
  parentId: string | null,
): GroupsDocument {
  const moved = doc.groups.find((entry) => entry.id === id);
  if (!moved || moved.parentId === parentId) {
    return doc;
  }
  if (parentId !== null) {
    const parent = doc.groups.find((entry) => entry.id === parentId);
    if (!parent || parent.id === id || parent.parentId !== null || parentOf(doc, parent) !== null) {
      return doc;
    }
    if (subgroupsOf(doc, id).length > 0) {
      return doc;
    }
  }
  const others = doc.groups.filter((entry) => entry.id !== id);
  return {
    ...doc,
    groups: [...others, { ...moved, parentId }],
  };
}

/** Moves a group to `index` in `doc.groups` display order. */
export function reorderGroupInDoc(
  doc: GroupsDocument,
  id: string,
  targetIndex: number,
): GroupsDocument {
  const moved = doc.groups.find((entry) => entry.id === id);
  if (!moved) {
    return doc;
  }
  const others = doc.groups.filter((entry) => entry.id !== id);
  const clamped = Math.max(0, Math.min(targetIndex, others.length));
  return {
    ...doc,
    groups: [...others.slice(0, clamped), moved, ...others.slice(clamped)],
  };
}

/** Moves a group one step up (-1) or down (+1) among its sibling groups at the same hierarchy level. */
export function moveGroupStepInDoc(
  doc: GroupsDocument,
  id: string,
  direction: -1 | 1,
): GroupsDocument {
  const target = doc.groups.find((entry) => entry.id === id);
  if (!target) {
    return doc;
  }
  const parent = parentOf(doc, target);
  const siblings = parent ? subgroupsOf(doc, parent.id) : topLevelGroups(doc);
  const currentIdx = siblings.findIndex((entry) => entry.id === id);
  const swapIdx = currentIdx + direction;
  if (currentIdx < 0 || swapIdx < 0 || swapIdx >= siblings.length) {
    return doc;
  }
  const sibling = siblings[swapIdx]!;
  const posA = doc.groups.findIndex((entry) => entry.id === id);
  const posB = doc.groups.findIndex((entry) => entry.id === sibling.id);
  if (posA < 0 || posB < 0) {
    return doc;
  }
  const nextGroups = [...doc.groups];
  nextGroups[posA] = sibling;
  nextGroups[posB] = target;
  return {
    ...doc,
    groups: nextGroups,
  };
}

/** Assigns a project to `groupId`, or ungroups it when `groupId` is null. */
export function moveProjectInDoc(
  doc: GroupsDocument,
  projectKey: string,
  groupId: string | null,
): GroupsDocument {
  if (groupId !== null && !doc.groups.some((entry) => entry.id === groupId)) {
    return doc;
  }
  const { [projectKey]: _previous, ...rest } = doc.membership;
  return {
    ...doc,
    membership: groupId ? { ...rest, [projectKey]: groupId } : rest,
  };
}

/**
 * Moves and/or reorders `projectKey` into `targetGroupId` at `targetIndex` within
 * `visibleSiblingKeys`, preserving the relative order of projects in other groups.
 */
export function reorderProjectInDoc(
  doc: GroupsDocument,
  projectKey: string,
  targetGroupId: string | null,
  visibleSiblingKeys: readonly string[],
  targetIndex: number,
): GroupsDocument {
  if (targetGroupId !== null && !doc.groups.some((entry) => entry.id === targetGroupId)) {
    return doc;
  }

  const nextDoc = moveProjectInDoc(doc, projectKey, targetGroupId);
  const siblingsWithoutMoved = visibleSiblingKeys.filter((k) => k !== projectKey);
  const clampedIdx = Math.max(0, Math.min(targetIndex, siblingsWithoutMoved.length));
  const nextSiblings = [
    ...siblingsWithoutMoved.slice(0, clampedIdx),
    projectKey,
    ...siblingsWithoutMoved.slice(clampedIdx),
  ];

  const siblingSet = new Set(nextSiblings);
  const preservedOthers = doc.projectOrder.filter((k) => !siblingSet.has(k));

  const oldNonMovedSiblingSet = new Set(siblingsWithoutMoved);
  let anchorIdx = preservedOthers.length;
  let preservedCountBefore = 0;
  for (const key of doc.projectOrder) {
    if (oldNonMovedSiblingSet.has(key)) {
      anchorIdx = preservedCountBefore;
      break;
    }
    if (!siblingSet.has(key)) {
      preservedCountBefore += 1;
    }
  }

  return {
    ...nextDoc,
    projectOrder: [
      ...preservedOthers.slice(0, anchorIdx),
      ...nextSiblings,
      ...preservedOthers.slice(anchorIdx),
    ],
  };
}
