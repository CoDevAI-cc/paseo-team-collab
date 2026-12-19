import { z } from "zod";
import { redactSecrets } from "./turn-classifier.js";

export const TriagePermissionKindSchema = z.enum(["tool", "plan", "question", "mode", "other"]);
export type TriagePermissionKind = z.infer<typeof TriagePermissionKindSchema>;

export const TriagePermissionActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  behavior: z.enum(["allow", "deny"]),
  variant: z.enum(["primary", "secondary", "danger"]).optional(),
  intent: z.enum(["implement", "implement_resume", "dismiss"]).optional(),
  isPersistent: z.boolean().default(false),
});
export type TriagePermissionAction = z.infer<typeof TriagePermissionActionSchema>;

export const TriagePermissionSummarySchema = z.object({
  requestId: z.string(),
  kind: TriagePermissionKindSchema,
  name: z.string(),
  title: z.string().nullable().default(null),
  description: z.string().nullable().default(null),
  command: z.string().nullable().default(null),
  filePath: z.string().nullable().default(null),
  canApproveInPlace: z.boolean().default(false),
  actions: z.array(TriagePermissionActionSchema).default([]),
});
export type TriagePermissionSummary = z.infer<typeof TriagePermissionSummarySchema>;

export interface PermissionActionLike {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
  intent?: "implement" | "implement_resume" | "dismiss";
}

export interface PermissionRequestLike {
  id: string;
  kind: string;
  name: string;
  title?: string | null;
  description?: string | null;
  input?: Record<string, unknown> | string | null;
  detail?: Record<string, unknown> | null;
  suggestions?: ReadonlyArray<Record<string, unknown>> | null;
  actions?: readonly PermissionActionLike[] | null;
}

export type PermissionResponsePayload =
  | {
      behavior: "allow";
      selectedActionId?: string;
      updatedPermissions?: Array<Record<string, unknown>>;
    }
  | {
      behavior: "deny";
      selectedActionId?: string;
      message?: string;
      interrupt?: boolean;
    };

const PERSISTENT_ID_RE = /(?:always|session|workspace|permanent|persist|trust|remember)/i;
const PERSISTENT_LABEL_RE =
  /(?:\balways\b|\bfor\s+this\s+session\b|\bfor\s+session\b|\bpermanent|\btrust\b|始终允许|总是允许|永久允许|本会话.*允许|信任并允许)/i;

export function isPersistentPermissionAction(action: {
  id?: string | null;
  label?: string | null;
  behavior?: string | null;
}): boolean {
  if (action.behavior !== "allow") {
    return false;
  }
  const id = action.id ?? "";
  const label = action.label ?? "";
  return PERSISTENT_ID_RE.test(id) || PERSISTENT_LABEL_RE.test(label);
}

export function canApprovePermissionInPlace(request: {
  kind: string;
  actions?: readonly unknown[] | null;
}): boolean {
  if (request.kind === "tool") {
    return true;
  }
  if (request.kind === "mode") {
    return Array.isArray(request.actions) && request.actions.length > 0;
  }
  return false;
}

function normalizePermissionKind(kind: string): TriagePermissionKind {
  if (kind === "tool" || kind === "plan" || kind === "question" || kind === "mode") {
    return kind;
  }
  return "other";
}

function extractCommandPreview(request: PermissionRequestLike): string | null {
  const detail = request.detail;
  if (
    detail &&
    detail.type === "shell" &&
    typeof detail.command === "string" &&
    detail.command.trim()
  ) {
    return redactSecrets(detail.command.trim());
  }
  const input = request.input;
  if (typeof input === "string" && input.trim()) {
    return redactSecrets(input.trim());
  }
  if (input && typeof input === "object") {
    if (typeof input.command === "string" && input.command.trim()) {
      return redactSecrets(input.command.trim());
    }
    if (Array.isArray(input.command)) {
      const parts = input.command.filter((p): p is string => typeof p === "string");
      if (parts.length > 0) {
        return redactSecrets(parts.join(" "));
      }
    }
    if (typeof input.cmd === "string" && input.cmd.trim()) {
      return redactSecrets(input.cmd.trim());
    }
  }
  return null;
}

function extractFilePathPreview(request: PermissionRequestLike): string | null {
  const detail = request.detail;
  if (detail && typeof detail.filePath === "string" && detail.filePath.trim()) {
    return detail.filePath.trim();
  }
  const input = request.input;
  if (input && typeof input === "object") {
    for (const key of ["filePath", "file_path", "path"]) {
      const val = input[key];
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
  }
  return null;
}

export function buildTriagePermissionSummary(
  request: PermissionRequestLike,
): TriagePermissionSummary {
  const kind = normalizePermissionKind(request.kind);
  const inPlace = canApprovePermissionInPlace({ kind, actions: request.actions });

  let actions: TriagePermissionAction[] = [];
  if (Array.isArray(request.actions) && request.actions.length > 0) {
    actions = request.actions.map((action) => ({
      id: action.id,
      label: action.label,
      behavior: action.behavior,
      ...(action.variant ? { variant: action.variant } : {}),
      ...(action.intent ? { intent: action.intent } : {}),
      isPersistent: isPersistentPermissionAction(action),
    }));
  } else if (kind === "tool") {
    actions = [
      {
        id: "allow",
        label: "Allow",
        behavior: "allow",
        variant: "primary",
        isPersistent: false,
      },
    ];
    if (Array.isArray(request.suggestions) && request.suggestions.length > 0) {
      actions.push({
        id: "allow_always",
        label: "Always Allow",
        behavior: "allow",
        variant: "secondary",
        isPersistent: true,
      });
    }
    actions.push({
      id: "deny",
      label: "Deny",
      behavior: "deny",
      variant: "danger",
      isPersistent: false,
    });
  }

  return {
    requestId: request.id,
    kind,
    name: request.name,
    title: request.title ? redactSecrets(request.title) : null,
    description: request.description ? redactSecrets(request.description) : null,
    command: extractCommandPreview(request),
    filePath: extractFilePathPreview(request),
    canApproveInPlace: inPlace,
    actions,
  };
}

export function buildPermissionResponseForAction(
  request: PermissionRequestLike,
  action: TriagePermissionAction,
  options?: { interrupt?: boolean; denyMessage?: string },
): PermissionResponsePayload {
  if (action.behavior === "allow") {
    const response: PermissionResponsePayload = {
      behavior: "allow",
      selectedActionId: action.id,
    };
    if (
      action.isPersistent &&
      Array.isArray(request.suggestions) &&
      request.suggestions.length > 0
    ) {
      response.updatedPermissions = request.suggestions.map((s) => ({ ...s }));
    }
    return response;
  }

  return {
    behavior: "deny",
    selectedActionId: action.id,
    ...(options?.denyMessage ? { message: options.denyMessage } : {}),
    ...(options?.interrupt !== undefined ? { interrupt: options.interrupt } : {}),
  };
}
