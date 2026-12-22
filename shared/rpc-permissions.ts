import {
  defineRpc,
  defineSubscription,
  type PluginRpcContract,
  type PluginSubscriptionContract,
} from "@getpaseo/plugin";
import type { ZodType } from "zod";

export const PASEO_DAEMON_PERMISSIONS = [
  "daemon.read",
  "daemon.manage",
  "tunnel.manage",
  "access.manage",
  "workspace.read",
  "workspace.write",
  "workspace.manage",
  "automation.manage",
  "hub.execute",
] as const;

export type PaseoDaemonPermission = (typeof PASEO_DAEMON_PERMISSIONS)[number];

export type NonEmptyDaemonPermissions = readonly [
  PaseoDaemonPermission,
  ...PaseoDaemonPermission[],
];

export interface PermittedPluginRpcContract<
  InputSchema extends ZodType = ZodType,
  OutputSchema extends ZodType = ZodType,
> extends PluginRpcContract<InputSchema, OutputSchema> {
  readonly permissions: NonEmptyDaemonPermissions;
}

export interface PermittedPluginSubscriptionContract<
  InputSchema extends ZodType = ZodType,
  EventSchema extends ZodType = ZodType,
> extends PluginSubscriptionContract<InputSchema, EventSchema> {
  readonly permissions: NonEmptyDaemonPermissions;
}

export function definePermittedRpc<
  InputSchema extends ZodType,
  OutputSchema extends ZodType,
>(definition: {
  name: string;
  input: InputSchema;
  output: OutputSchema;
  permissions: NonEmptyDaemonPermissions;
}): PermittedPluginRpcContract<InputSchema, OutputSchema> {
  const permissions: NonEmptyDaemonPermissions = [
    definition.permissions[0],
    ...definition.permissions.slice(1),
  ];
  const baseDef = {
    name: definition.name,
    input: definition.input,
    output: definition.output,
    permissions,
  };
  const contract = defineRpc(baseDef);
  return {
    ...contract,
    permissions,
  };
}

export function definePermittedSubscription<
  InputSchema extends ZodType,
  EventSchema extends ZodType,
>(definition: {
  name: string;
  input: InputSchema;
  event: EventSchema;
  permissions: NonEmptyDaemonPermissions;
}): PermittedPluginSubscriptionContract<InputSchema, EventSchema> {
  const permissions: NonEmptyDaemonPermissions = [
    definition.permissions[0],
    ...definition.permissions.slice(1),
  ];
  const baseDef = {
    name: definition.name,
    input: definition.input,
    event: definition.event,
    permissions,
  };
  const contract = defineSubscription(baseDef);
  return {
    ...contract,
    permissions,
  };
}
