import { useCallback } from "react";
import { useSettings } from "@getpaseo/plugin/client";
import {
  createGroupInDoc,
  deleteGroupInDoc,
  EMPTY_GROUPS,
  groupsSettings,
  moveGroupInDoc,
  moveGroupStepInDoc,
  moveProjectInDoc,
  reorderGroupInDoc,
  reorderProjectInDoc,
  updateGroupInDoc,
  type GroupDraft,
  type GroupsDocument,
} from "../shared/groups.js";

export type { GroupDraft };

function newGroupId(): string {
  return `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Host-scoped custom project groups document (shared across devices) plus atomic mutations. */
export function useGroups() {
  const state = useSettings(groupsSettings);
  const groups = state.status === "ready" ? state.values : EMPTY_GROUPS;

  const update = useCallback(
    (patch: (doc: GroupsDocument) => GroupsDocument): Promise<boolean> => {
      if (state.status !== "ready") {
        return Promise.resolve(false);
      }
      const next = patch(state.values);
      if (next === state.values) {
        return Promise.resolve(true);
      }
      return state.save(next, state.revision);
    },
    [state],
  );

  const createGroup = useCallback(
    async (
      draft: GroupDraft,
      parentId: string | null = null,
      assignProjectKey: string | null = null,
    ): Promise<{ ok: boolean; id: string | null }> => {
      const id = newGroupId();
      let created = false;
      const ok = await update((doc) => {
        const withGroup = createGroupInDoc(doc, draft, id, parentId);
        if (withGroup === doc) {
          return doc;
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
      update((doc) => updateGroupInDoc(doc, id, draft)),
    [update],
  );

  const deleteGroup = useCallback(
    (id: string): Promise<boolean> => update((doc) => deleteGroupInDoc(doc, id)),
    [update],
  );

  const moveGroup = useCallback(
    (id: string, parentId: string | null): Promise<boolean> =>
      update((doc) => moveGroupInDoc(doc, id, parentId)),
    [update],
  );

  const moveGroupStep = useCallback(
    (id: string, direction: -1 | 1): Promise<boolean> =>
      update((doc) => moveGroupStepInDoc(doc, id, direction)),
    [update],
  );

  const reorderGroup = useCallback(
    (id: string, index: number): Promise<boolean> =>
      update((doc) => reorderGroupInDoc(doc, id, index)),
    [update],
  );

  const moveProject = useCallback(
    (projectKey: string, groupId: string | null): Promise<boolean> =>
      update((doc) => moveProjectInDoc(doc, projectKey, groupId)),
    [update],
  );

  const reorderProject = useCallback(
    (
      projectKey: string,
      targetGroupId: string | null,
      visibleSiblingKeys: readonly string[],
      targetIndex: number,
    ): Promise<boolean> =>
      update((doc) =>
        reorderProjectInDoc(doc, projectKey, targetGroupId, visibleSiblingKeys, targetIndex),
      ),
    [update],
  );

  const setProjectOrder = useCallback(
    (projectOrder: string[]): Promise<boolean> =>
      update((doc) => ({ ...doc, projectOrder: [...projectOrder] })),
    [update],
  );

  return {
    state,
    groups,
    update,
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
