// @vitest-environment node
/**
 * Host-boundary contract tests for `team-collab`.
 *
 * Allowlist provenance (historical read-only reference; this test runs with zero external repo paths):
 * - `@getpaseo/plugin@0.18.2`:
 *   - `dist/server/contracts.d.ts` (`PluginServerContext`)
 *   - `dist/server/lifecycle.d.ts` / `@getpaseo/plugin/internal/lifecycle` (`pluginHookRegistry`)
 *   - `dist/settings.d.ts` (`SettingsDefinition`)
 *   - `dist/client/contracts.d.ts` (`PluginClientContext` and contribution interfaces)
 *   - `dist/client/buttons.d.ts` (`PluginHeaderButtonContribution`, `PluginComposerPillContribution`)
 *   - `dist/client/new-workspace.d.ts` (`PluginNewWorkspaceItemContribution`)
 * - Paseo host daemon source (historical read-only baseline, not bundled in this repo):
 *   - `packages/server/src/server/plugins/manifest.ts` (`PluginManifestSchema`, plus registry-only
 *     `translations` documented as ignored by daemon in `manifest.test.ts`)
 *   - `packages/protocol/src/plugin-config.ts` (`PluginRequirementsSchema`)
 *   - `packages/server/src/server/plugins/plugin-process-protocol.ts` (`PluginProcessMessageSchema`
 *     strict `type: "ready"` message — excluding `authenticationSources`, which triggered daemon
 *     fail-closed `unrecognized_keys` on older hosts per `launchd.stderr.log`).
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PluginCleanup, SettingsDefinition } from "@getpaseo/plugin";
import { pluginHookRegistry } from "@getpaseo/plugin/internal/lifecycle";
import type { PluginServerContext } from "@getpaseo/plugin/server";

vi.mock("@getpaseo/plugin/client", () => {
  const noop = () => {};
  const noopAsync = async () => {};
  return {
    defineTranslations: <T>(config: T) => ({
      ...config,
      message: (key: string, params?: Record<string, unknown>) => ({ key, params }),
    }),
    getPaseoClient: () => null,
    openExternalUrl: noopAsync,
    useAgents: () => [],
    useComposer: () => null,
    useComposers: () => [],
    useHosts: () => [],
    useNewWorkspace: () => null,
    useProject: () => null,
    useProjects: () => [],
    useRpc: () => noopAsync,
    useSettings: () => [{}, noop],
    useTranslation: () => ({ t: (k: string) => k, locale: "en" }),
    useWorkspace: () => null,
    useWorkspaces: () => [],
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const ReactMod = await import("react");
  const stub = ({ children }: { children?: React.ReactNode }) =>
    ReactMod.createElement("div", null, children);
  return {
    AgentChat: stub,
    Icon: stub,
    Loading: stub,
    Modal: Object.assign(stub, { Content: stub }),
    ScrollView: stub,
    Select: stub,
    SettingsAction: stub,
    SettingsCard: stub,
    SettingsRow: stub,
    SettingsSection: stub,
    SettingsSelect: stub,
    SettingsSwitch: stub,
    SidebarRow: stub,
    TextInput: stub,
    WorkspaceRowBadge: stub,
    copyText: async () => {},
    useToast: () => ({ show: () => {}, success: () => {}, error: () => {}, info: () => {} }),
  };
});

import contributeClient from "../index.client.js";
import contributeServer from "../index.server.js";
import { resetTeamCollabHostRegistry } from "../client/host-registry.js";
import { DEFAULT_TEAM_COLLAB_SETTINGS } from "../shared/contracts.js";
import { PASEO_DAEMON_PERMISSIONS } from "../shared/rpc-permissions.js";
import { createStrictPluginClientContext } from "./helpers/strict-plugin-client-context.js";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Strict manifest schema: Paseo daemon `PluginManifestSchema` + registry-only `translations`.
const StrictRequirementsSchema = z
  .object({
    paseo: z.string().optional(),
    app: z.string().optional(),
  })
  .strict();

const StrictManifestSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/),
    name: z.string().trim().min(1).optional(),
    description: z.string().trim().min(1).optional(),
    translations: z.record(z.string(), z.unknown()).optional(),
    icon: z.string().min(1).optional(),
    media: z.array(z.string().min(1)).optional(),
    requirements: StrictRequirementsSchema.optional(),
    build: z
      .array(z.array(z.string().min(1)).min(1))
      .min(1)
      .optional(),
  })
  .strict();

// Synthetic daemon-IPC `ready` baseline (pre-`authenticationSources`):
// Covers only fields derived from this plugin's own server registrations and does NOT intercept
// SDK-internal IPC frames (which `@getpaseo/plugin` does not export). SDK-side reintroduction
// of `authenticationSources` / `registerAuthenticationSource` is guarded by the `dist/` scan test.
const StrictDaemonReadyMessageSchema = z
  .object({
    type: z.literal("ready"),
    methods: z.array(z.string()),
    subscriptions: z.array(z.string()).optional(),
    methodPermissions: z.record(z.string(), z.array(z.enum(PASEO_DAEMON_PERMISSIONS))).optional(),
    subscriptionPermissions: z
      .record(z.string(), z.array(z.enum(PASEO_DAEMON_PERMISSIONS)))
      .optional(),
    providers: z.array(z.unknown()),
    usageSources: z.array(z.unknown()).optional(),
    hooks: z.array(z.string()).optional(),
    worktreeManager: z.unknown().nullable().optional(),
    tunnelProviders: z.array(z.unknown()).optional(),
    accessAuthenticators: z.array(z.string().min(1)).optional(),
  })
  .strict();

const ALLOWED_SERVER_CONTEXT_KEYS = new Set<string>([
  "registerSettings",
  "handle",
  "addHook",
  "on",
  "before",
  "registerProvider",
  "registerUsageSource",
  "registerWorktreeManager",
  "registerTunnelProvider",
  "notifications",
  // Post-0.18.2 Paseo host properties probed by index.server.ts (see AGENTS.md constraint #3
  // and tests/paseo-0222-compat.test.ts): long-lived daemon API and capability probe only.
  "paseo",
  "registerAccessAuthenticator",
]);

const ALLOWED_SETTINGS_KEYS = new Set<string>(["id", "scope", "version", "schema", "migrate"]);
const ALLOWED_RPC_CONTRACT_KEYS = new Set<string>(["name", "input", "output", "permissions"]);
const ALLOWED_SUB_CONTRACT_KEYS = new Set<string>(["name", "input", "event", "permissions"]);

const ALLOWED_CLIENT_CONTEXT_KEYS = new Set<string>([
  "i18n",
  "paseo",
  "rpc",
  "openScreen",
  "composers",
  "openSurface",
  "openSettings",
  "playAudio",
  "addSurface",
  "addSidebarItem",
  "addSettingsScreen",
  "addScreen",
  "addSidebarView",
  "addSidebarHeaderItem",
  "addSidebarFooterItem",
  "addAgentPanel",
  "addWorkspaceRowBadgeItem",
  "addWorkspacePanel",
  "addCommandCenterItem",
  "addSlashCommand",
  "addHeaderButton",
  "addComposerPill",
  "addAttachmentSource",
  "addComposerItem",
  "addNewWorkspaceItem",
  "addTheme",
  "addFilePanel",
  "addTimelineTransformer",
  "addTimelineRenderer",
  "onNotificationOpen",
  "openPanel",
  "subscribe",
]);

const ALLOWED_CONTRIBUTION_KEYS: Record<string, ReadonlySet<string>> = {
  addSettingsScreen: new Set(["id", "title", "icon", "Component"]),
  addScreen: new Set(["id", "title", "Component"]),
  addSidebarView: new Set(["id", "title", "description", "Component"]),
  addSidebarHeaderItem: new Set(["id", "title", "Component"]),
  addSidebarFooterItem: new Set(["id", "title", "Component"]),
  addSidebarItem: new Set(["id", "title", "icon", "surface"]),
  addAgentPanel: new Set(["id", "title", "icon", "locations", "Component"]),
  addWorkspacePanel: new Set(["id", "title", "icon", "locations", "context", "Component"]),
  addFilePanel: new Set(["id", "title", "icon", "files", "Component"]),
  addWorkspaceRowBadgeItem: new Set(["id", "title", "icon", "Component"]),
  addNewWorkspaceItem: new Set(["id", "Component"]),
  addComposerItem: new Set(["id", "Component"]),
  addHeaderButton: new Set(["id", "workspaceId", "button"]),
  addComposerPill: new Set(["id", "workspaceId", "agentId", "button"]),
  addCommandCenterItem: new Set(["id", "title", "icon", "keywords", "context", "onSelect"]),
  addSlashCommand: new Set(["name", "description", "argumentHint", "context", "onSubmit"]),
  addAttachmentSource: new Set([
    "id",
    "title",
    "icon",
    "pickerTitle",
    "searchPlaceholder",
    "search",
  ]),
  addTheme: new Set(["id", "name", "appearance", "colors"]),
  addTimelineTransformer: new Set(["id", "query", "transform"]),
  addTimelineRenderer: new Set(["kind", "version", "schema", "Component"]),
};

const FORBIDDEN_SDK_TOKENS = ["authenticationSources", "registerAuthenticationSource"] as const;

function collectSdkDistFiles(
  rootDir: string,
  currentDir = rootDir,
): Array<{ rel: string; content: string }> {
  const results: Array<{ rel: string; content: string }> = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSdkDistFiles(rootDir, fullPath));
    } else if (entry.isFile() && /\.(?:js|mjs|cjs|d\.ts)$/.test(entry.name)) {
      results.push({
        rel: path.relative(rootDir, fullPath).replace(/\\/g, "/"),
        content: fs.readFileSync(fullPath, "utf8"),
      });
    }
  }
  return results;
}

function findForbiddenSdkTokens(
  files: ReadonlyArray<{ rel: string; content: string }>,
  tokens: readonly string[],
): string[] {
  const hits: string[] = [];
  for (const file of files) {
    for (const token of tokens) {
      if (file.content.includes(token)) {
        hits.push(`${file.rel}: contains "${token}"`);
      }
    }
  }
  return hits;
}

function assertOnlyAllowedKeys(value: unknown, allowed: ReadonlySet<string>, label: string): void {
  expect(typeof value, `${label} must be an object`).toBe("object");
  expect(value, `${label} must be non-null`).not.toBeNull();
  const unknown = Object.keys(value as Record<string, unknown>).filter((k) => !allowed.has(k));
  expect(unknown, `${label} contains unrecognized keys: ${unknown.join(", ")}`).toEqual([]);
}

describe("host plugin contract allowlists", () => {
  let tmpDir: string;
  let teardownServer: PluginCleanup | undefined;
  let teardownClient: PluginCleanup | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-collab-host-contract-"));
    resetTeamCollabHostRegistry();
    teardownServer = undefined;
    teardownClient = undefined;
  });

  afterEach(async () => {
    if (typeof teardownClient === "function") {
      await teardownClient();
      teardownClient = undefined;
    }
    if (typeof teardownServer === "function") {
      await teardownServer();
      teardownServer = undefined;
    }
    resetTeamCollabHostRegistry();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces strict paseo-plugin.json manifest and requirements keys", () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(pluginRoot, "paseo-plugin.json"), "utf8"),
    ) as Record<string, unknown>;

    expect(() => StrictManifestSchema.parse(raw)).not.toThrow();

    // Negative control: unknown top-level and requirements fields fail immediately.
    expect(() => StrictManifestSchema.parse({ ...raw, authenticationSources: [] })).toThrow(
      /authenticationSources/,
    );
    expect(() =>
      StrictManifestSchema.parse({
        ...raw,
        requirements: { ...(raw.requirements as Record<string, unknown>), unknownFlag: true },
      }),
    ).toThrow(/unknownFlag/);
  });

  it("validates server registrations against SDK context allowlist and strict daemon ready payload", async () => {
    const registeredSettings: SettingsDefinition[] = [];
    const methods: string[] = [];
    const subscriptions: string[] = [];
    const methodPermissions: Record<string, string[]> = {};
    const subscriptionPermissions: Record<string, string[]> = {};
    const hooks: string[] = [];
    const disallowedRegistrations: string[] = [];
    const unknownContextAccesses: string[] = [];
    const pendingReads: Promise<unknown>[] = [];

    const baseServer: PluginServerContext = {
      registerSettings(definition) {
        assertOnlyAllowedKeys(definition, ALLOWED_SETTINGS_KEYS, `settings(${definition.id})`);
        registeredSettings.push(definition);
        return {
          read: () => {
            const p = Promise.resolve({
              status: "ready" as const,
              revision: "rev_1",
              values: definition.schema.parse(DEFAULT_TEAM_COLLAB_SETTINGS),
            });
            pendingReads.push(p);
            return p;
          },
          subscribe: () => () => {},
        };
      },
      handle(contract) {
        const rec = contract as unknown as Record<string, unknown>;
        if ("output" in contract) {
          assertOnlyAllowedKeys(rec, ALLOWED_RPC_CONTRACT_KEYS, `rpc(${contract.name})`);
          methods.push(contract.name);
          if (Array.isArray(rec.permissions)) {
            methodPermissions[contract.name] = rec.permissions as string[];
          }
        } else {
          assertOnlyAllowedKeys(rec, ALLOWED_SUB_CONTRACT_KEYS, `subscription(${contract.name})`);
          subscriptions.push(contract.name);
          if (Array.isArray(rec.permissions)) {
            subscriptionPermissions[contract.name] = rec.permissions as string[];
          }
        }
      },
      addHook(name) {
        expect(
          Object.prototype.hasOwnProperty.call(pluginHookRegistry, name),
          `Unknown hook name: ${String(name)}`,
        ).toBe(true);
        hooks.push(String(name));
        return () => {};
      },
      on(name) {
        disallowedRegistrations.push(`legacy.on:${String(name)}`);
        return () => {};
      },
      before(name) {
        disallowedRegistrations.push(`legacy.before:${String(name)}`);
        return () => {};
      },
      registerProvider(provider) {
        disallowedRegistrations.push(`provider:${String(provider?.id ?? "unknown")}`);
      },
      registerUsageSource(source) {
        disallowedRegistrations.push(`usageSource:${String(source?.id ?? "unknown")}`);
      },
      registerWorktreeManager() {
        disallowedRegistrations.push("worktreeManager");
        return () => {};
      },
      registerTunnelProvider(provider) {
        disallowedRegistrations.push(`tunnelProvider:${String(provider?.id ?? "unknown")}`);
        return () => {};
      },
      notifications: {
        send: async () => ({ status: "deduplicated" }),
      },
    };

    const strictServer = new Proxy(baseServer, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !ALLOWED_SERVER_CONTEXT_KEYS.has(prop)) {
          unknownContextAccesses.push(prop);
          throw new Error(`Unexpected PluginServerContext property access: ${prop}`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    teardownServer = contributeServer(strictServer, { dataDir: tmpDir });
    await Promise.allSettled(pendingReads);

    expect(typeof teardownServer).toBe("function");
    expect(unknownContextAccesses).toEqual([]);
    expect(disallowedRegistrations).toEqual([]);
    expect(registeredSettings.length).toBeGreaterThan(0);
    expect(methods.length).toBeGreaterThan(0);
    expect(hooks.length).toBeGreaterThan(0);

    // Synthetic baseline check: validates only plugin-registration-driven fields (not SDK IPC frames).
    const readyPayload = {
      type: "ready" as const,
      methods,
      subscriptions,
      methodPermissions,
      subscriptionPermissions,
      providers: [],
      hooks: Array.from(new Set(hooks)),
    };

    expect(() => StrictDaemonReadyMessageSchema.parse(readyPayload)).not.toThrow();

    // Negative control: reproducing the 2026-12-23 daemon fail-closed `authenticationSources` error.
    expect(() =>
      StrictDaemonReadyMessageSchema.parse({
        ...readyPayload,
        authenticationSources: [],
      }),
    ).toThrow(/authenticationSources/);
  });

  it("scans installed @getpaseo/plugin dist/ for forbidden authenticationSources tokens", () => {
    const req = createRequire(import.meta.url);
    const entryPath = req.resolve("@getpaseo/plugin");
    const distDir = path.dirname(entryPath);
    const pkgPath = path.resolve(distDir, "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    const sdkVersion = pkg.version ?? "unknown";

    // Negative control: verify the scanner detects forbidden tokens and ignores clean source.
    expect(
      findForbiddenSdkTokens(
        [
          { rel: "clean.js", content: "export const ok = true;" },
          {
            rel: "bad-ready.js",
            content: "const msg = { type: 'ready', authenticationSources: [] };",
          },
          { rel: "bad-api.d.ts", content: "registerAuthenticationSource(src: unknown): void;" },
        ],
        FORBIDDEN_SDK_TOKENS,
      ),
    ).toEqual([
      'bad-ready.js: contains "authenticationSources"',
      'bad-api.d.ts: contains "registerAuthenticationSource"',
    ]);

    const distFiles = collectSdkDistFiles(distDir);
    expect(distFiles.length).toBeGreaterThan(0);

    const hits = findForbiddenSdkTokens(distFiles, FORBIDDEN_SDK_TOKENS);
    expect(
      hits,
      `Installed @getpaseo/plugin@${sdkVersion} dist/ contains authentication-source identifiers (${hits.join(
        "; ",
      )}). Before upgrading, verify compatibility against the target Paseo daemon's plugin-process-protocol.ts.`,
    ).toEqual([]);
  });

  it("validates client registrations against SDK context and contribution key allowlists", () => {
    const harness = createStrictPluginClientContext({
      rpc: async (contract: { name?: string }) => {
        if (contract.name?.startsWith("settings.")) {
          return { status: "missing" };
        }
        return {};
      },
    });

    const unknownClientAccesses: string[] = [];
    const contributionViolations: string[] = [];

    const strictClient = new Proxy(harness.client, {
      get(target, prop, receiver) {
        if (typeof prop === "string") {
          if (!ALLOWED_CLIENT_CONTEXT_KEYS.has(prop)) {
            unknownClientAccesses.push(prop);
            throw new Error(`Unexpected PluginClientContext property access: ${prop}`);
          }
          const val = Reflect.get(target, prop, receiver);
          const allowedKeys = ALLOWED_CONTRIBUTION_KEYS[prop];
          if (allowedKeys && typeof val === "function") {
            return (contribution: unknown, ...rest: unknown[]) => {
              if (typeof contribution !== "object" || contribution === null) {
                contributionViolations.push(`${prop}: contribution is not an object`);
              } else {
                const unknown = Object.keys(contribution as Record<string, unknown>).filter(
                  (k) => !allowedKeys.has(k),
                );
                if (unknown.length > 0) {
                  contributionViolations.push(`${prop}: unrecognized keys [${unknown.join(", ")}]`);
                }
              }
              return (val as (...args: unknown[]) => unknown).call(target, contribution, ...rest);
            };
          }
          return val;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    teardownClient = contributeClient(strictClient);

    expect(typeof teardownClient).toBe("function");
    expect(unknownClientAccesses).toEqual([]);
    expect(contributionViolations).toEqual([]);
    expect(harness.registered.screens.size).toBeGreaterThan(0);
    expect(harness.registered.commandCenterItems.size).toBeGreaterThan(0);

    // Negative control: unknown key on a contribution object must be rejected by the allowlist.
    expect(() =>
      assertOnlyAllowedKeys(
        { id: "sample", title: "Sample", Component: () => null, extraField: 1 },
        ALLOWED_CONTRIBUTION_KEYS.addScreen!,
        "addScreen",
      ),
    ).toThrow(/extraField/);
  });
});
