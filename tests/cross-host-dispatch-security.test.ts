import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { BotStore } from "../server/bot-store.js";
import { BotTaskService } from "../server/bot-task-service.js";
import { createBotBuiltinTools } from "../server/bot-tools.js";
import { handleRemoteDispatchAuthzProbe } from "../server/remote-dispatch-authz.js";
import { UsageLedger } from "../server/usage-ledger.js";
import {
  isRemoteProjectAllowedByGuardrails,
  parseRemoteProjectAllowlistEntry,
  REMOTE_DISPATCH_AUTHZ_PROBE_RPC,
  scanRemoteDispatchPayloadForSecrets,
  SYSTEM_BOT_MEMBER_ID,
  TEAM_COLLAB_BOT_ID_META_KEY,
  TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY,
  TEAM_COLLAB_OWNER_META_KEY,
  TEAM_COLLAB_PENDING_TEAM_META_KEY,
  validateRemoteDispatchParams,
  type TeamMemberProfile,
} from "../shared/contracts.js";
import { makeBotDefinition } from "./helpers/bot-fixtures.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("composite remote project allowlist and param/secret guards", () => {
  it("fails closed on empty allowlist, local-only allowlist, wildcards, and host mismatches", () => {
    expect(parseRemoteProjectAllowlistEntry("ez-dev1:*")).toBeNull();
    expect(parseRemoteProjectAllowlistEntry("*:repo")).toBeNull();
    expect(parseRemoteProjectAllowlistEntry("repo-no-colon")).toBeNull();
    expect(parseRemoteProjectAllowlistEntry("ez-dev1:core-api")).toEqual({
      serverId: "ez-dev1",
      projectKey: "core-api",
    });

    expect(
      isRemoteProjectAllowedByGuardrails({ allowedRemoteProjectKeys: [] }, "ez-dev1", [
        "/srv/repos/core-api",
        "core-api",
      ]),
    ).toBe(false);
    expect(
      isRemoteProjectAllowedByGuardrails(
        { allowedRemoteProjectKeys: ["ez-dev1:*", "*:core-api"] },
        "ez-dev1",
        ["core-api"],
      ),
    ).toBe(false);
    expect(
      isRemoteProjectAllowedByGuardrails(
        { allowedRemoteProjectKeys: ["ez-dev2:core-api"] },
        "ez-dev1",
        ["core-api"],
      ),
    ).toBe(false);
    expect(
      isRemoteProjectAllowedByGuardrails(
        { allowedRemoteProjectKeys: ["ez-dev1:core-api"] },
        "ez-dev1",
        ["/srv/repos/core-api"],
      ),
    ).toBe(true);
  });

  it("rejects forbidden local-only params, leaf=false, and privileged labels", () => {
    expect(validateRemoteDispatchParams({ lazyToolConfig: "/tmp/lazy.json" })).toMatchObject({
      ok: false,
      errorCode: "remote_param_forbidden",
    });
    expect(validateRemoteDispatchParams({ profile: "review" })).toMatchObject({
      ok: false,
      errorCode: "remote_routing_unsupported",
    });
    expect(validateRemoteDispatchParams({ risk: "high" })).toMatchObject({
      ok: false,
      errorCode: "remote_routing_unsupported",
    });
    expect(validateRemoteDispatchParams({ leaf: false })).toMatchObject({
      ok: false,
      errorCode: "remote_leaf_required",
    });
    expect(
      validateRemoteDispatchParams({ labels: { "paseo.parent-agent-id": "ag_local" } }),
    ).toMatchObject({ ok: false, errorCode: "remote_label_forbidden" });
    expect(
      validateRemoteDispatchParams({ labels: { "team-collab.owner": "alice" } }),
    ).toMatchObject({ ok: false, errorCode: "remote_label_forbidden" });
    expect(
      validateRemoteDispatchParams({
        labels: { recipe: "code-review@v2", ticket: "PR-123" },
      }),
    ).toMatchObject({ ok: true });
  });

  it("blocks TEAM_COLLAB_CRED_SOCK, credential env names, sockets, and tokens without echoing secret values", () => {
    const cases = [
      { prompt: "export TEAM_COLLAB_CRED_SOCK=/tmp/cred.sock" },
      { systemPrompt: "use TEAM_COLLAB_CRED_IPC_TOKEN=abc123" },
      { title: "sock /tmp/team-collab-abc.sock" },
      { labels: { note: "Bearer super_secret_token_999" } },
      { prompt: "key sk-1234567890abcdef1234" },
      { prompt: "ghp_1234567890abcdef1234" },
      { prompt: "glpat_1234567890abcdef1234" },
      { prompt: "-----BEGIN RSA PRIVATE KEY-----\nabc" },
    ];
    for (const payload of cases) {
      const res = scanRemoteDispatchPayloadForSecrets(payload);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorCode).toBe("remote_secret_blocked");
        expect(res.reason).not.toContain("super_secret_token_999");
        expect(res.reason).not.toContain("sk-1234567890abcdef1234");
      }
    }
    expect(
      scanRemoteDispatchPayloadForSecrets({
        prompt: "Run targeted unit tests in core-api.",
        title: "Targeted test run",
        labels: { recipe: "qa@v1" },
      }),
    ).toEqual({ ok: true });
  });
});

describe("remote authz probe RPC isolation", () => {
  const roster: TeamMemberProfile[] = [
    {
      id: "alice",
      name: "Alice",
      email: "alice@example.com",
      teams: ["platform"],
      enabled: true,
    },
  ];

  function makeRemotePaseo(wsMeta: Record<string, unknown>, dir = "/srv/repos/core-api") {
    return {
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws_remote",
            projectName: "core-api",
            workspaceDirectory: dir,
            metadata: wsMeta,
          }),
          current: () => null,
        }),
      },
      agents: {
        ref: () => ({
          refresh: async () => null,
          current: () => null,
        }),
      },
    } as never;
  }

  it("denies managed bot workspaces and unmapped callers without borrowing workspaceOwnerId", async () => {
    const managedRes = await handleRemoteDispatchAuthzProbe(
      {
        action: "create",
        workspaceId: "ws_remote",
        originServerId: "m4",
        originMemberId: "alice",
      },
      makeRemotePaseo({ [TEAM_COLLAB_BOT_ID_META_KEY]: "bot-remote" }),
      {
        getRosterMembers: () => roster,
        getTrustedRemoteSharedGroupId: () => 42,
      },
    );
    expect(managedRes.authorized).toBe(false);
    expect(managedRes.isManagedBot).toBe(true);
    expect(managedRes.errorCode).toBe("remote_managed_bot_forbidden");

    const privateOwnerRes = await handleRemoteDispatchAuthzProbe(
      {
        action: "create",
        workspaceId: "ws_remote",
        originServerId: "m4",
        originMemberId: "bob",
        originSharedGroupId: 42,
      },
      makeRemotePaseo({
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "carol",
          name: "Carol",
          email: "carol@example.com",
          kind: "member",
          assignedAt: "2026-12-30T00:00:00.000Z",
        },
      }),
      {
        getRosterMembers: () => roster,
        getTrustedRemoteSharedGroupId: () => 42,
      },
    );
    expect(privateOwnerRes.authorized).toBe(false);
    expect(privateOwnerRes.errorCode).toBe("remote_owner_mismatch");
  });

  it("authorizes via roster_member, roster_team, or trusted remote hub_shared_group (ignoring forged request group)", async () => {
    const memberRes = await handleRemoteDispatchAuthzProbe(
      {
        action: "create",
        workspaceId: "ws_remote",
        originServerId: "m4",
        originMemberId: "alice",
      },
      makeRemotePaseo({}),
      {
        getRosterMembers: () => roster,
        getTrustedRemoteSharedGroupId: () => null,
      },
    );
    expect(memberRes).toMatchObject({ ok: true, authorized: true, authzSource: "roster_member" });

    const teamRes = await handleRemoteDispatchAuthzProbe(
      {
        action: "create",
        workspaceId: "ws_remote",
        originServerId: "m4",
        originMemberId: "alice",
      },
      makeRemotePaseo({
        [TEAM_COLLAB_OWNER_META_KEY]: {
          id: "carol",
          name: "Carol",
          email: "carol@example.com",
          kind: "member",
          assignedAt: "2026-12-30T00:00:00.000Z",
        },
        [TEAM_COLLAB_PENDING_TEAM_META_KEY]: {
          teamId: "platform",
          handoffId: "h_1",
          status: "handed_off",
          fromOwnerId: "carol",
          fromOwnerName: "Carol",
          fromTeamId: null,
          assignedAt: "2026-12-30T00:00:00.000Z",
        },
      }),
      {
        getRosterMembers: () => roster,
        getTrustedRemoteSharedGroupId: () => null,
      },
    );
    expect(teamRes).toMatchObject({ ok: true, authorized: true, authzSource: "roster_team" });

    // Forged remoteSharedGroupId in request payload must NEVER authorize when remote state is null
    const forgedRes = await handleRemoteDispatchAuthzProbe(
      {
        action: "create",
        workspaceId: "ws_remote",
        originServerId: "m4",
        originMemberId: "dave",
        originSharedGroupId: 99,
        ...({ remoteSharedGroupId: 99 } as Record<string, unknown>),
      },
      makeRemotePaseo({}),
      {
        getRosterMembers: () => roster,
        getTrustedRemoteSharedGroupId: () => null,
      },
    );
    expect(forgedRes.authorized).toBe(false);
    expect(forgedRes.errorCode).toBe("remote_authz_denied");

    const groupRes = await handleRemoteDispatchAuthzProbe(
      {
        action: "create",
        workspaceId: "ws_remote",
        originServerId: "m4",
        originMemberId: "dave",
        originSharedGroupId: 99,
      },
      makeRemotePaseo({}),
      {
        getRosterMembers: () => roster,
        getTrustedRemoteSharedGroupId: () => 99,
      },
    );
    expect(groupRes).toMatchObject({
      ok: true,
      authorized: true,
      authzSource: "hub_shared_group",
    });
  });
});

describe("bot_dispatch_agent cross-host gates and guaranteed dispose", () => {
  function setupTool(overrides?: {
    allowedRemoteProjectKeys?: string[];
    writePolicy?: "safe-auto" | "confirm";
  }) {
    const dataDir = makeTempDir("team-collab-xhost-tool-");
    const botStore = new BotStore({ dataDir });
    const memoryStore = new BotMemoryStore(botStore);
    const usageLedger = new UsageLedger({ dataDir });
    const botTaskService = new BotTaskService({
      botStore,
      memoryStore,
      getHostId: () => "m4",
      getRosterMembers: () => [],
    });
    const bot = makeBotDefinition({
      id: "bot-cto",
      ownerMemberId: "alice",
      teamSlug: "platform",
      guardrails: {
        dailyBudgetUsd: 5,
        maxAutoRunsPerHour: 12,
        eventCooldownSec: 120,
        writePolicy: overrides?.writePolicy ?? "safe-auto",
        allowedProjectKeys: ["core-api"],
        allowedRemoteProjectKeys: overrides?.allowedRemoteProjectKeys ?? ["ez-dev1:core-api"],
        pausedByGuardrail: false,
        taskReconcileGraceMinutes: 10,
        unattendedChildModeGuard: "coerce",
      },
    });
    botStore.upsertBot(bot);

    const tools = createBotBuiltinTools({
      bot,
      hostId: "m4",
      botStore,
      memoryStore,
      usageLedger,
      botTaskService,
      triggeredByMemberId: "alice",
      getOriginSharedGroupId: () => 7,
    });
    const dispatchTool = tools.find((t) => t.name === "bot_dispatch_agent")!;
    return { dataDir, botStore, memoryStore, usageLedger, botTaskService, dispatchTool };
  }

  it("enforces confirmed+confirmServerId, blocks secrets pre-flight, preserves local path, and disposes remote client", async () => {
    const { memoryStore, usageLedger, dispatchTool } = setupTool();
    const hostsClient = vi.fn();
    const localCreate = vi.fn(async () => ({ id: "ag_local_created", current: () => null }));

    const localPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "m4" },
          hosts: [{ serverId: "ez-dev1", status: "online" }],
        }),
        client: hostsClient,
      },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws_local",
            projectName: "core-api",
            workspaceDirectory: "/repos/core-api",
            metadata: {},
          }),
          current: () => null,
          agents: { create: localCreate },
        }),
      },
      providers: {
        snapshot: async () => ({ entries: [] }),
      },
    } as never;

    // 1. Omitted serverId -> local path untouched, hosts.client never called
    const localRes = await dispatchTool.execute(
      { action: "create", workspaceId: "ws_local", prompt: "Local check", notifyOnComplete: true },
      { paseo: localPaseo } as never,
    );
    expect(localRes.isError).toBeUndefined();
    expect(hostsClient).not.toHaveBeenCalled();
    expect(localCreate).toHaveBeenCalledTimes(1);
    const localDspId = (localRes.structuredContent as { dispatchId: string }).dispatchId;
    expect(memoryStore.getBotDispatch(localDspId)?.targetServerId).toBeNull();

    // 2. Remote write without confirmServerId -> confirmation challenge
    const challengeRes = await dispatchTool.execute(
      {
        action: "create",
        serverId: "ez-dev1",
        workspaceId: "ws_remote",
        prompt: "Edit files on remote",
        confirmed: true,
        confirmServerId: "wrong-host",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(challengeRes.structuredContent).toMatchObject({
      confirmationRequired: true,
      targetServerId: "ez-dev1",
      requiredConfirmServerId: "ez-dev1",
    });
    expect(hostsClient).not.toHaveBeenCalled();

    // 3. Secret in prompt -> blocked before hosts.client
    const secretRes = await dispatchTool.execute(
      {
        action: "create",
        serverId: "ez-dev1",
        workspaceId: "ws_remote",
        prompt: "leak TEAM_COLLAB_CRED_SOCK=/tmp/team-collab-cred.sock",
        confirmed: true,
        confirmServerId: "ez-dev1",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(secretRes.isError).toBe(true);
    expect(secretRes.structuredContent).toMatchObject({ errorCode: "remote_secret_blocked" });
    expect(hostsClient).not.toHaveBeenCalled();

    // 4. Confirmed remote create -> probe, leaf enforced, dispose in finally, links stamped
    const remoteDispose = vi.fn(async () => {});
    const remoteCreate = vi.fn(async () => ({ id: "ag_remote_99", current: () => null }));
    const remoteInvoke = vi.fn(async (_pluginId: string, method: string) => {
      expect(method).toBe(REMOTE_DISPATCH_AUTHZ_PROBE_RPC);
      return {
        ok: true,
        authorized: true,
        authzSource: "roster_member",
        workspaceId: "ws_remote",
        projectCandidates: ["ws_remote", "core-api", "/srv/repos/core-api"],
        isManagedBot: false,
      };
    });
    hostsClient.mockResolvedValue({
      plugins: { invoke: remoteInvoke },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws_remote",
            projectName: "core-api",
            workspaceDirectory: "/srv/repos/core-api",
            metadata: {},
          }),
          current: () => null,
          agents: { create: remoteCreate },
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
      dispose: remoteDispose,
    });

    const remoteRes = await dispatchTool.execute(
      {
        action: "create",
        serverId: "ez-dev1",
        workspaceId: "ws_remote",
        prompt: "Run checks on remote",
        provider: "codex/gpt-5",
        confirmed: true,
        confirmServerId: "ez-dev1",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(remoteRes.isError).toBeUndefined();
    expect(remoteDispose).toHaveBeenCalledTimes(1);
    const remoteCreateReq = (remoteCreate.mock.calls[0] as unknown[])[0] as {
      labels: Record<string, string>;
      config: { systemPrompt?: string };
      prompt: string;
    };
    expect(remoteCreateReq.labels[TEAM_COLLAB_DISPATCH_LEAF_LABEL_KEY]).toBe("true");
    expect(remoteCreateReq.config.systemPrompt).toContain("[Leaf Dispatch Guard]");
    expect(remoteCreateReq.prompt).toContain("[dispatched by bot:bot-cto@m4]");

    const sc = remoteRes.structuredContent as { dispatchId: string; taskId: string };
    const stored = memoryStore.getBotDispatch(sc.dispatchId);
    expect(stored?.targetServerId).toBe("ez-dev1");
    expect(stored?.originServerId).toBe("m4");

    const links = memoryStore.listTaskLinks(sc.taskId);
    expect(links.find((l) => l.kind === "agent")?.hostId).toBe("ez-dev1");
    expect(links.find((l) => l.kind === "workspace")?.hostId).toBe("ez-dev1");
    expect(links.find((l) => l.kind === "dispatch")?.hostId).toBe("m4");

    const audits = usageLedger.queryAuditEvents({ limit: 50 }).events;
    expect(audits.some((e) => e.action === "bot.dispatch_agent.remote_create")).toBe(true);
    expect(audits.some((e) => e.action === "bot.dispatch_agent.remote_secret_blocked")).toBe(true);

    memoryStore.close();
    usageLedger.close();
  });

  it("R2 security regressions: spoofed send workspaceId, non-readonly send confirm, secret redaction, env rejection, unknown/system identity, dispose on throw, and post-create task failure isolation", async () => {
    // 1. action="send" with forged workspaceId differing from real agent workspaceId -> remote_authz_denied
    const spoofedSendRes = await handleRemoteDispatchAuthzProbe(
      {
        action: "send",
        agentId: "ag_victim",
        workspaceId: "ws_attacker_allowed",
        originServerId: "m4",
        originMemberId: "alice",
      },
      {
        agents: {
          ref: () => ({
            refresh: async () => ({ id: "ag_victim", workspaceId: "ws_victim_private" }),
            current: () => null,
          }),
        },
        workspaces: {
          ref: () => ({
            refresh: async () => ({
              id: "ws_attacker_allowed",
              projectName: "core-api",
              metadata: {},
            }),
            current: () => null,
          }),
        },
      } as never,
      {
        getRosterMembers: () => [
          {
            id: "alice",
            name: "Alice",
            email: "alice@example.com",
            teams: ["platform"],
            enabled: true,
          },
        ],
        getTrustedRemoteSharedGroupId: () => null,
      },
    );
    expect(spoofedSendRes.authorized).toBe(false);
    expect(spoofedSendRes.errorCode).toBe("remote_authz_denied");

    // 5. originMemberId "unknown" / SYSTEM_BOT_MEMBER_ID rejected on remote probe
    for (const badMemberId of ["unknown", "UNKNOWN", SYSTEM_BOT_MEMBER_ID]) {
      const badRes = await handleRemoteDispatchAuthzProbe(
        {
          action: "create",
          workspaceId: "ws_remote",
          originServerId: "m4",
          originMemberId: badMemberId,
        },
        {
          workspaces: {
            ref: () => ({
              refresh: async () => ({ id: "ws_remote", projectName: "core-api", metadata: {} }),
              current: () => null,
            }),
          },
        } as never,
        {
          getRosterMembers: () => [
            {
              id: badMemberId,
              name: "Bad",
              email: "bad@example.com",
              teams: [],
              enabled: true,
            },
          ],
          getTrustedRemoteSharedGroupId: () => null,
        },
      );
      expect(badRes.authorized).toBe(false);
      expect(badRes.errorCode).toBe("remote_authz_denied");
    }

    // 3. Bearer phrasing allowed, /tmp/paseo.sock & provider/modeId/thinkingOptionId secrets blocked, label key redacted
    expect(
      scanRemoteDispatchPayloadForSecrets({ prompt: "Fix Bearer auth header handling" }),
    ).toEqual({ ok: true });
    expect(
      scanRemoteDispatchPayloadForSecrets({ prompt: "connect /tmp/paseo.sock" }),
    ).toMatchObject({
      ok: false,
      errorCode: "remote_secret_blocked",
      reason: "local_credential_socket_path",
    });
    expect(
      scanRemoteDispatchPayloadForSecrets({ provider: "sk-1234567890abcdef1234" }),
    ).toMatchObject({ ok: false, field: "provider" });
    expect(
      scanRemoteDispatchPayloadForSecrets({ modeId: "ghp_1234567890abcdef1234" }),
    ).toMatchObject({ ok: false, field: "modeId" });
    expect(
      scanRemoteDispatchPayloadForSecrets({ thinkingOptionId: "glpat_1234567890abcdef1234" }),
    ).toMatchObject({ ok: false, field: "thinkingOptionId" });

    const { memoryStore, usageLedger, botTaskService, dispatchTool } = setupTool({
      writePolicy: "safe-auto",
    });
    const secretKey = "sk-SUPERSECRETKEY999999999";
    const localPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "m4" },
          hosts: [{ serverId: "ez-dev1", status: "online" }],
        }),
        client: vi.fn(),
      },
    } as never;

    const labelKeySecretRes = await dispatchTool.execute(
      {
        action: "create",
        serverId: "ez-dev1",
        workspaceId: "ws_remote",
        prompt: "Clean prompt",
        labels: { [secretKey]: "val" },
        confirmed: true,
        confirmServerId: "ez-dev1",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(labelKeySecretRes.isError).toBe(true);
    expect(labelKeySecretRes.structuredContent).toMatchObject({
      errorCode: "remote_secret_blocked",
      field: "labels.<redacted_key>",
    });
    expect(labelKeySecretRes.text).not.toContain(secretKey);

    const envRes = await dispatchTool.execute(
      {
        action: "create",
        serverId: "ez-dev1",
        workspaceId: "ws_remote",
        prompt: "Clean prompt",
        env: { FOO: "bar" },
        confirmed: true,
        confirmServerId: "ez-dev1",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(envRes.isError).toBe(true);
    expect(envRes.structuredContent).toMatchObject({ errorCode: "remote_param_forbidden" });

    // 2. action="send" with readonly=true on non-readonly remote agent -> still triggers confirmationRequired & high risk audit when confirmed
    const sendDispose = vi.fn(async () => {});
    const remoteSend = vi.fn(async () => ({}));
    const sendInvoke = vi.fn(async () => ({
      ok: true,
      authorized: true,
      authzSource: "roster_member",
      workspaceId: "ws_remote",
      projectCandidates: ["ws_remote", "core-api"],
      isManagedBot: false,
    }));
    (localPaseo as { hosts: { client: ReturnType<typeof vi.fn> } }).hosts.client.mockResolvedValue({
      plugins: { invoke: sendInvoke },
      agents: {
        ref: () => ({
          refresh: async () => ({
            id: "ag_rw",
            workspaceId: "ws_remote",
            labels: {},
            metadata: {},
          }),
          current: () => null,
          send: remoteSend,
        }),
      },
      dispose: sendDispose,
    });
    const unconfirmedSend = await dispatchTool.execute(
      {
        action: "send",
        serverId: "ez-dev1",
        agentId: "ag_rw",
        prompt: "Attempt readonly bypass",
        readonly: true,
        confirmed: false,
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(unconfirmedSend.structuredContent).toMatchObject({
      confirmationRequired: true,
      targetServerId: "ez-dev1",
      action: "send",
    });
    expect(remoteSend).not.toHaveBeenCalled();
    expect(sendDispose).toHaveBeenCalledTimes(1);

    const confirmedSend = await dispatchTool.execute(
      {
        action: "send",
        serverId: "ez-dev1",
        agentId: "ag_rw",
        prompt: "Confirmed send",
        readonly: true,
        confirmed: true,
        confirmServerId: "ez-dev1",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(confirmedSend.isError).toBeUndefined();
    expect(remoteSend).toHaveBeenCalledTimes(1);
    const auditsAfterSend = usageLedger.queryAuditEvents({ limit: 50 }).events;
    const sendAudit = auditsAfterSend.find((e) => e.action === "bot.dispatch_agent.remote_send");
    expect(sendAudit?.riskLevel).toBe("high");
    expect(
      auditsAfterSend
        .filter((e) => e.action === "bot.dispatch_agent.remote_secret_blocked")
        .every((e) => !e.summary.includes(secretKey) && !(e.detail ?? "").includes(secretKey)),
    ).toBe(true);

    // 4 & 9. remoteClient.dispose() called when agents.create truly throws, and ensureTaskForDispatch throw does not fail remote_create
    const spoofReadonlyLabelRes = await dispatchTool.execute(
      {
        action: "create",
        serverId: "ez-dev1",
        workspaceId: "ws_remote",
        prompt: "Attempt label spoof",
        labels: { "team-collab.dispatch-readonly": "true" },
        confirmed: true,
        confirmServerId: "ez-dev1",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(spoofReadonlyLabelRes.isError).toBe(true);
    expect(spoofReadonlyLabelRes.structuredContent).toMatchObject({
      errorCode: "remote_label_forbidden",
    });

    const createErrDispose = vi.fn(async () => {});
    (localPaseo as { hosts: { client: ReturnType<typeof vi.fn> } }).hosts.client.mockResolvedValue({
      plugins: { invoke: sendInvoke },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws_remote",
            projectName: "core-api",
            metadata: {},
          }),
          current: () => null,
          agents: {
            create: async () => {
              throw new Error("remote create crashed");
            },
          },
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
      dispose: createErrDispose,
    });
    const failedCreateRes = await dispatchTool.execute(
      {
        action: "create",
        serverId: "ez-dev1",
        workspaceId: "ws_remote",
        prompt: "Trigger create failure",
        provider: "codex/gpt-5",
        confirmed: true,
        confirmServerId: "ez-dev1",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(failedCreateRes.isError).toBe(true);
    expect(failedCreateRes.structuredContent).toMatchObject({
      errorCode: "remote_dispatch_failed",
    });
    expect(createErrDispose).toHaveBeenCalledTimes(1);

    const throwDispose = vi.fn(async () => {});
    const onRemoteDispatchCreated = vi.fn();
    (localPaseo as { hosts: { client: ReturnType<typeof vi.fn> } }).hosts.client.mockResolvedValue({
      plugins: { invoke: sendInvoke },
      workspaces: {
        ref: () => ({
          refresh: async () => ({
            id: "ws_remote",
            projectName: "core-api",
            metadata: {},
          }),
          current: () => null,
          agents: {
            create: async () => ({ id: "ag_created_ok", current: () => null }),
          },
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
      dispose: throwDispose,
    });
    const ensureSpy = vi
      .spyOn(botTaskService, "ensureTaskForDispatch")
      .mockRejectedValueOnce(new Error("sqlite busy"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const isolatedTools = createBotBuiltinTools({
      bot: makeBotDefinition({
        id: "bot-iso",
        ownerMemberId: "alice",
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          allowedRemoteProjectKeys: ["ez-dev1:core-api"],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
      hostId: "m4",
      memoryStore,
      usageLedger,
      botTaskService,
      triggeredByMemberId: "alice",
      onRemoteDispatchCreated,
    });
    const isoTool = isolatedTools.find((t) => t.name === "bot_dispatch_agent")!;
    const okDespiteTaskErr = await isoTool.execute(
      {
        action: "create",
        serverId: "ez-dev1",
        workspaceId: "ws_remote",
        prompt: "Create succeeds even if task link fails",
        provider: "codex/gpt-5",
        confirmed: true,
        confirmServerId: "ez-dev1",
        notifyOnComplete: true,
      },
      { paseo: localPaseo } as never,
    );
    expect(okDespiteTaskErr.isError).toBeUndefined();
    expect(onRemoteDispatchCreated).toHaveBeenCalledTimes(1);
    expect(throwDispose).toHaveBeenCalledTimes(1);
    ensureSpy.mockRestore();
    warnSpy.mockRestore();

    // 5b. Origin side also rejects SYSTEM_BOT_MEMBER_ID / unknown
    const sysTools = createBotBuiltinTools({
      bot: makeBotDefinition({
        id: "bot-sys",
        ownerMemberId: SYSTEM_BOT_MEMBER_ID,
        guardrails: {
          dailyBudgetUsd: 5,
          maxAutoRunsPerHour: 12,
          eventCooldownSec: 120,
          writePolicy: "safe-auto",
          allowedProjectKeys: [],
          allowedRemoteProjectKeys: ["ez-dev1:core-api"],
          pausedByGuardrail: false,
          taskReconcileGraceMinutes: 10,
          unattendedChildModeGuard: "coerce",
        },
      }),
      hostId: "m4",
      memoryStore,
      usageLedger,
    });
    const sysRes = await sysTools
      .find((t) => t.name === "bot_dispatch_agent")!
      .execute(
        {
          action: "create",
          serverId: "ez-dev1",
          workspaceId: "ws_remote",
          prompt: "Should reject system caller",
          confirmed: true,
          confirmServerId: "ez-dev1",
          notifyOnComplete: true,
        },
        { paseo: localPaseo } as never,
      );
    expect(sysRes.isError).toBe(true);
    expect(sysRes.structuredContent).toMatchObject({ errorCode: "remote_authz_denied" });

    memoryStore.close();
    usageLedger.close();
  });
});
