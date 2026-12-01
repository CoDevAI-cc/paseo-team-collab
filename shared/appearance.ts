import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { GROUP_COLORS, GroupColorSchema, GroupIconSchema, type GroupColor } from "./groups.js";

/**
 * Display hex colors for named group & project heading colors.
 * Gray follows the active theme muted color so it stays legible in light and dark mode.
 */
export const GROUP_COLOR_VALUES: Readonly<Record<Exclude<GroupColor, "gray">, string>> =
  Object.freeze({
    red: "#ef4444",
    orange: "#f97316",
    yellow: "#eab308",
    green: "#22c55e",
    teal: "#14b8a6",
    blue: "#3b82f6",
    purple: "#a855f7",
    pink: "#ec4899",
  });

export function resolveGroupColorHex(
  color: GroupColor | null | undefined,
  mutedFallback: string,
): string {
  if (!color || color === "gray") {
    return mutedFallback;
  }
  return GROUP_COLOR_VALUES[color];
}

export const AppearanceSchema = z.object({
  color: GroupColorSchema.nullable().catch(null).default(null),
  icon: GroupIconSchema.nullable().catch(null).default(null),
});
export type Appearance = z.output<typeof AppearanceSchema>;

export const NO_APPEARANCE: Appearance = Object.freeze({ color: null, icon: null });

export const AppearanceDocumentSchema = z.object({
  projects: z
    .record(z.string(), AppearanceSchema)
    .catch(() => ({}))
    .default(() => ({})),
  pinned: AppearanceSchema.catch(() => ({ ...NO_APPEARANCE })).default(() => ({
    ...NO_APPEARANCE,
  })),
});

/**
 * Host-scoped (shared across devices) heading appearance for projects and the Pinned section.
 * `projects` maps a host-qualified project key (`ProjectRef.key`) to its appearance; unmapped projects have none.
 */
export const appearanceSettings = defineSettings({
  id: "appearance",
  scope: "host",
  version: 1,
  schema: AppearanceDocumentSchema,
});

export type AppearanceDocument = z.output<typeof AppearanceDocumentSchema>;

export const EMPTY_APPEARANCE: AppearanceDocument = appearanceSettings.schema.parse({});

/** True when the appearance sets neither a color nor an icon. */
export function isEmptyAppearance(value: Appearance): boolean {
  return value.color === null && value.icon === null;
}

export { GROUP_COLORS };
