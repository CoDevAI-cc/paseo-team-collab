import { useCallback } from "react";
import { useSettings } from "@getpaseo/plugin/client";
import {
  appearanceSettings,
  EMPTY_APPEARANCE,
  isEmptyAppearance,
  NO_APPEARANCE,
  type Appearance,
} from "../shared/appearance.js";

/** Host-scoped project heading appearance (shared across devices), with lookups and setters. */
export function useAppearance() {
  const state = useSettings(appearanceSettings);
  const doc = state.status === "ready" ? state.values : EMPTY_APPEARANCE;

  const projectAppearance = useCallback(
    (projectKey: string): Appearance => doc.projects[projectKey] ?? NO_APPEARANCE,
    [doc],
  );

  const setProjectAppearance = useCallback(
    (projectKey: string, value: Appearance): Promise<boolean> => {
      if (state.status !== "ready") {
        return Promise.resolve(false);
      }
      const { [projectKey]: _previous, ...rest } = state.values.projects;
      const projects = isEmptyAppearance(value) ? rest : { ...rest, [projectKey]: value };
      return state.save({ ...state.values, projects }, state.revision);
    },
    [state],
  );

  const setPinnedAppearance = useCallback(
    (value: Appearance): Promise<boolean> => {
      if (state.status !== "ready") {
        return Promise.resolve(false);
      }
      return state.save({ ...state.values, pinned: value }, state.revision);
    },
    [state],
  );

  return {
    state,
    projectAppearance,
    pinnedAppearance: doc.pinned,
    setProjectAppearance,
    setPinnedAppearance,
  };
}
