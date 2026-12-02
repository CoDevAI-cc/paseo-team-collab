import { useCallback, useMemo } from "react";
import { useSettings } from "@getpaseo/plugin/client";
import {
  copyGlobalGroupsToMemberInDoc,
  createGroupInDoc,
  deleteGroupInDoc,
  EMPTY_GROUPS,
  groupsSettings,
  hasGroupsData,
  hasGroupsOrMembership,
  moveGroupInDoc,
  moveGroupStepInDoc,
  moveProjectInDoc,
  normalizeGroupScopeMemberId,
  patchGroupSliceInDoc,
  reorderGroupInDoc,
  reorderProjectInDoc,
  resolveGroupsSlice,
  updateGroupInDoc,
  type GroupDraft,
  type GroupsDocument,
  type GroupsSlice,
} from "../shared/groups.js";
import { useDefaultMemberId } from "./web.js";

export type { GroupDraft, GroupsSlice };

function newGroupId(): string {
  return `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Host-scoped custom project groups document (shared across devices) plus atomic mutations
 * scoped to either a member's isolated slice or the global shared slice (`scopeMemberId === null`).
 */
export function useGroups(memberId?: string | null) {
  const [defaultMemberId] = useDefaultMemberId();
  const resolvedMemberId = memberId !== undefined ? memberId : defaultMemberId;
  const scopeMemberId = normalizeGroupScopeMemberId(resolvedMemberId);

  const state = useSettings(groupsSettings);
  const fullDocument: GroupsDocument = state.status === "ready" ? state.values : EMPTY_GROUPS;
  const groups = useMemo(
    () => resolveGroupsSlice(fullDocument, scopeMemberId),
    [fullDocument, scopeMemberId],
  );
  const hasGlobalGroups = hasGroupsOrMembership(fullDocument);
  const hasPersonalGroups = scopeMemberId !== null && hasGroupsData(groups);

  const update = useCallback(
    (patch: (slice: GroupsSlice) => GroupsSlice): Promise<boolean> => {
      if (state.status !== "ready") {
        return Promise.resolve(false);
      }
      const next = patchGroupSliceInDoc(state.values, scopeMemberId, patch);
      if (next === state.values) {
        return Promise.resolve(true);
      }
      return state.save(next, state.revision);
    },
    [scopeMemberId, state],
  );

  const copyGlobalToPersonal = useCallback((): Promise<boolean> => {
    if (state.status !== "ready" || scopeMemberId === null) {
      return Promise.resolve(false);
    }
    const next = copyGlobalGroupsToMemberInDoc(state.values, scopeMemberId);
    if (next === state.values) {
      return Promise.resolve(true);
    }
    return state.save(next, state.revision);
  }, [scopeMemberId, state]);

  const createGroup = useCallback(
    async (
      draft: GroupDraft,
      parentId: string | null = null,
      assignProjectKey: string | null = null,
    ): Promise<{ ok: boolean; id: string | null }> => {
      const id = newGroupId();
      let created = false;
      const ok = await update((slice) => {
        const withGroup = createGroupInDoc(slice, draft, id, parentId);
        if (withGroup === slice) {
          return slice;
        }
        created = true;
        return assignProjectKey ? moveProjectInDoc(withGroup, assignProjectKey, id) : withGroup;
      });
      const succeeded = ok && created;
      return { ok: succeeded, id: succeeded ? id : null };
    },
    [update],
  );

  const updateGroup = useCallback(
    (id: string, draft: GroupDraft): Promise<boolean> =>
      update((slice) => updateGroupInDoc(slice, id, draft)),
    [update],
  );

  const deleteGroup = useCallback(
    (id: string): Promise<boolean> => update((slice) => deleteGroupInDoc(slice, id)),
    [update],
  );

  const moveGroup = useCallback(
    (id: string, parentId: string | null): Promise<boolean> =>
      update((slice) => moveGroupInDoc(slice, id, parentId)),
    [update],
  );

  const moveGroupStep = useCallback(
    (id: string, direction: -1 | 1): Promise<boolean> =>
      update((slice) => moveGroupStepInDoc(slice, id, direction)),
    [update],
  );

  const reorderGroup = useCallback(
    (id: string, index: number): Promise<boolean> =>
      update((slice) => reorderGroupInDoc(slice, id, index)),
    [update],
  );

  const moveProject = useCallback(
    (projectKey: string, groupId: string | null): Promise<boolean> =>
      update((slice) => moveProjectInDoc(slice, projectKey, groupId)),
    [update],
  );

  const reorderProject = useCallback(
    (
      projectKey: string,
      targetGroupId: string | null,
      visibleSiblingKeys: readonly string[],
      targetIndex: number,
    ): Promise<boolean> =>
      update((slice) =>
        reorderProjectInDoc(slice, projectKey, targetGroupId, visibleSiblingKeys, targetIndex),
      ),
    [update],
  );

  const setProjectOrder = useCallback(
    (projectOrder: string[]): Promise<boolean> =>
      update((slice) => ({ ...slice, projectOrder: [...projectOrder] })),
    [update],
  );

  return {
    state,
    groups,
    fullDocument,
    scopeMemberId,
    hasGlobalGroups,
    hasPersonalGroups,
    update,
    copyGlobalToPersonal,
    createGroup,
    updateGroup,
    deleteGroup,
    moveGroup,
    moveGroupStep,
    reorderGroup,
    moveProject,
    reorderProject,
    setProjectOrder,
  };
}
