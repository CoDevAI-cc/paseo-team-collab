import crypto from "node:crypto";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import {
  TEAM_BOT_WORKBENCH_SCREEN_ID,
  type BotDefinition,
  type BotWebhookChannel,
  type BotWebhookProvider,
} from "../shared/contracts.js";
import { settleResultText } from "../shared/result-settlement.js";
import { redactSecrets } from "../shared/turn-classifier.js";
import type { SecretStore } from "./secret-store.js";
import type { SoundAlertHub } from "./sound-alert-hub.js";

const WEBHOOK_TIMEOUT_MS = 8_000;

export interface WebhookDispatchInput {
  botName: string;
  hostId: string;
  title: string;
  body: string;
  severity: "info" | "warning" | "urgent";
  targets: string[];
  signingSecret?: string | null;
}

export interface WebhookDispatchResult {
  channelId: string;
  channelName: string;
  provider: BotWebhookProvider;
  ok: boolean;
  statusCode: number | null;
  error: string | null;
}

export type FetchLike = (
  input: string | URL,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
}>;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function isBlockedIpOrHost(hostname: string): boolean {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!lower) return true;
  if (lower === "0.0.0.0" || lower === "::") return true;
  if (lower.startsWith("169.254.")) return true;
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower === "metadata.google.internal") return true;
  return false;
}

export function validateWebhookUrl(
  rawUrl: string,
  options?: { allowLocalhostHttp?: boolean },
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("Webhook URL is empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid webhook URL syntax");
  }

  const allowLocalHttp = Boolean(options?.allowLocalhostHttp);
  if (parsed.protocol === "https:") {
    if (isBlockedIpOrHost(parsed.hostname)) {
      throw new Error(`Blocked webhook host '${parsed.hostname}'`);
    }
    return parsed;
  }

  if (parsed.protocol === "http:" && allowLocalHttp && isLoopbackHost(parsed.hostname)) {
    return parsed;
  }

  throw new Error(`Unsupported or insecure webhook protocol '${parsed.protocol}'`);
}

export function formatWebhookPayload(
  provider: BotWebhookProvider,
  input: WebhookDispatchInput,
): Record<string, unknown> {
  const targetStr = input.targets.length > 0 ? input.targets.join(", ") : "team";
  const textHeader = `[${input.botName}] ${input.title}`;
  const fullText = `${textHeader}\n${input.body}\nTargets: ${targetStr} · Host: ${input.hostId}`;

  if (provider === "feishu") {
    const payload: Record<string, unknown> = {
      msg_type: "post",
      content: {
        post: {
          zh_cn: {
            title: textHeader,
            content: [
              [{ tag: "text", text: input.body }],
              [{ tag: "text", text: `Targets: ${targetStr} | Host: ${input.hostId}` }],
            ],
          },
        },
      },
    };
    if (input.signingSecret) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const stringToSign = `${timestamp}\n${input.signingSecret}`;
      const sign = crypto.createHmac("sha256", stringToSign).digest("base64");
      payload.timestamp = timestamp;
      payload.sign = sign;
    }
    return payload;
  }

  if (provider === "dingtalk") {
    return {
      msgtype: "markdown",
      markdown: {
        title: textHeader,
        text: `### ${textHeader}\n\n${input.body}\n\n- Targets: ${targetStr}\n- Host: ${input.hostId}`,
      },
    };
  }

  if (provider === "wecom") {
    return {
      msgtype: "markdown",
      markdown: {
        content: `### ${textHeader}\n${input.body}\n> Targets: ${targetStr} · Host: ${input.hostId}`,
      },
    };
  }

  if (provider === "slack") {
    return {
      text: `*${textHeader}*\n${input.body}\n_Targets: ${targetStr} · Host: ${input.hostId}_`,
    };
  }

  return {
    event: "team_collab.bot.notify",
    botName: input.botName,
    hostId: input.hostId,
    severity: input.severity,
    title: input.title,
    body: input.body,
    targets: input.targets,
    message: fullText,
    sentAt: new Date().toISOString(),
  };
}

export async function dispatchBotWebhook(params: {
  channel: BotWebhookChannel;
  webhookUrl: string;
  signingSecret?: string | null;
  input: WebhookDispatchInput;
  fetchImpl?: FetchLike;
  allowLocalhostHttp?: boolean;
}): Promise<WebhookDispatchResult> {
  const { channel, webhookUrl, signingSecret, input, fetchImpl, allowLocalhostHttp } = params;
  const sender = fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined);
  if (typeof sender !== "function") {
    return {
      channelId: channel.id,
      channelName: channel.name,
      provider: channel.provider,
      ok: false,
      statusCode: null,
      error: "Global fetch is unavailable in this Node runtime",
    };
  }

  let validatedUrl: URL;
  try {
    validatedUrl = validateWebhookUrl(webhookUrl, { allowLocalhostHttp });
  } catch (err) {
    return {
      channelId: channel.id,
      channelName: channel.name,
      provider: channel.provider,
      ok: false,
      statusCode: null,
      error: redactSecrets(err instanceof Error ? err.message : String(err)),
    };
  }

  const payload = formatWebhookPayload(channel.provider, {
    ...input,
    signingSecret,
  });

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort();
  }, WEBHOOK_TIMEOUT_MS);

  try {
    const response = await sender(validatedUrl.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) {
      const respText = await response.text().catch(() => "");
      return {
        channelId: channel.id,
        channelName: channel.name,
        provider: channel.provider,
        ok: false,
        statusCode: response.status,
        error: redactSecrets(respText || response.statusText || `HTTP ${response.status}`).slice(
          0,
          240,
        ),
      };
    }
    return {
      channelId: channel.id,
      channelName: channel.name,
      provider: channel.provider,
      ok: true,
      statusCode: response.status,
      error: null,
    };
  } catch (err) {
    return {
      channelId: channel.id,
      channelName: channel.name,
      provider: channel.provider,
      ok: false,
      statusCode: null,
      error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 240),
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

export interface BotNotifierOptions {
  secretStore: SecretStore;
  notifications?: PluginNotifications;
  soundAlertHub?: SoundAlertHub;
  fetchImpl?: FetchLike;
  allowLocalhostHttp?: boolean;
}

export class BotNotifier {
  private readonly secretStore: SecretStore;
  private readonly notifications?: PluginNotifications;
  private readonly soundAlertHub?: SoundAlertHub;
  private readonly fetchImpl?: FetchLike;
  private readonly allowLocalhostHttp: boolean;

  constructor(options: BotNotifierOptions) {
    this.secretStore = options.secretStore;
    this.notifications = options.notifications;
    this.soundAlertHub = options.soundAlertHub;
    this.fetchImpl = options.fetchImpl;
    this.allowLocalhostHttp = Boolean(options.allowLocalhostHttp);
  }

  private assertBotSecretScope(botId: string, secretKey: string): void {
    const expectedPrefix = `bot:${botId}:`;
    if (!secretKey.trim().startsWith(expectedPrefix)) {
      throw new Error(
        `Invalid webhook secret key scope '${secretKey}': must start with '${expectedPrefix}'`,
      );
    }
  }

  async sendInAppNotification(params: {
    hostId: string;
    botId: string;
    botName: string;
    title: string;
    body: string;
    severity?: "info" | "warning" | "urgent";
    targetMemberIds?: readonly string[];
    targetTeamSlugs?: readonly string[];
    threadId?: string | null;
    workspaceId?: string | null;
    agentId?: string | null;
  }): Promise<boolean> {
    const targets = [
      ...(params.targetMemberIds ?? []).map((id) => `@${id}`),
      ...(params.targetTeamSlugs ?? []).map((slug) => `@team:${slug}`),
    ];

    const targetMembers = Array.from(
      new Set((params.targetMemberIds ?? []).map((id) => id.trim()).filter(Boolean)),
    ).slice(0, 20);
    const targetTeams = Array.from(
      new Set((params.targetTeamSlugs ?? []).map((s) => s.trim()).filter(Boolean)),
    ).slice(0, 10);

    if (targetMembers.length === 0 && targetTeams.length === 0) {
      this.soundAlertHub?.emitBotNotificationAlert({
        hostId: params.hostId,
        botId: params.botId,
        botName: params.botName,
        targetMemberId: null,
        targetTeamSlug: null,
        severity: params.severity ?? "info",
        title: params.title,
      });
    } else {
      for (const targetMemberId of targetMembers) {
        this.soundAlertHub?.emitBotNotificationAlert({
          hostId: params.hostId,
          botId: params.botId,
          botName: params.botName,
          targetMemberId,
          targetTeamSlug: null,
          severity: params.severity ?? "info",
          title: params.title,
        });
      }
      for (const targetTeamSlug of targetTeams) {
        this.soundAlertHub?.emitBotNotificationAlert({
          hostId: params.hostId,
          botId: params.botId,
          botName: params.botName,
          targetMemberId: null,
          targetTeamSlug,
          severity: params.severity ?? "info",
          title: params.title,
        });
      }
    }

    if (!this.notifications?.send) {
      return false;
    }

    const cleanThreadId = params.threadId?.trim() || "";
    const cleanWorkspaceId = params.workspaceId?.trim() || "";
    const cleanAgentId = params.agentId?.trim() || "";

    const resolveOpenTarget = () => {
      if (cleanAgentId) {
        return { type: "agent", agentId: cleanAgentId } as const;
      }
      if (cleanWorkspaceId) {
        return { type: "workspace", workspaceId: cleanWorkspaceId } as const;
      }
      return {
        type: "screen",
        screenId: TEAM_BOT_WORKBENCH_SCREEN_ID,
        params: {
          hostId: params.hostId,
          botId: params.botId,
          ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
        },
      } as const;
    };
    const open = resolveOpenTarget();

    try {
      const targetLine = targets.length > 0 ? `${targets.join(" ")} · ` : "";
      const res = await this.notifications.send({
        title: `${params.botName}: ${params.title}`.slice(0, 120),
        body:
          settleResultText(`${targetLine}${params.body}`, {
            surface: "triggerRunSummary",
            singleLine: false,
          }) ?? "",
        key: `bot_notify:${params.botId}:${params.title}:${Date.now()}`,
        open,
        data: {
          kind: "bot_notify",
          hostId: params.hostId,
          botId: params.botId,
          severity: params.severity ?? "info",
          targets: targets.join(","),
          ...(cleanThreadId ? { threadId: cleanThreadId } : {}),
          ...(cleanWorkspaceId ? { workspaceId: cleanWorkspaceId } : {}),
          ...(cleanAgentId ? { agentId: cleanAgentId } : {}),
        },
      });
      return res.status === "sent";
    } catch {
      return false;
    }
  }

  async sendWebhookChannel(params: {
    bot: BotDefinition;
    hostId: string;
    channel: BotWebhookChannel;
    title: string;
    body: string;
    severity?: "info" | "warning" | "urgent";
    targets?: string[];
  }): Promise<WebhookDispatchResult> {
    const { bot, hostId, channel, title, body, severity = "info", targets = [] } = params;
    try {
      this.assertBotSecretScope(bot.id, channel.urlSecretKey);
      if (channel.signingSecretKey) {
        this.assertBotSecretScope(bot.id, channel.signingSecretKey);
      }
    } catch (err) {
      return {
        channelId: channel.id,
        channelName: channel.name,
        provider: channel.provider,
        ok: false,
        statusCode: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const webhookUrl = this.secretStore.getBotSecret(channel.urlSecretKey);
    if (!webhookUrl) {
      return {
        channelId: channel.id,
        channelName: channel.name,
        provider: channel.provider,
        ok: false,
        statusCode: null,
        error: `Missing webhook URL secret for key '${channel.urlSecretKey}'`,
      };
    }

    const signingSecret = channel.signingSecretKey
      ? this.secretStore.getBotSecret(channel.signingSecretKey)
      : null;

    return dispatchBotWebhook({
      channel,
      webhookUrl,
      signingSecret,
      input: {
        botName: bot.name,
        hostId,
        title,
        body,
        severity,
        targets,
      },
      fetchImpl: this.fetchImpl,
      allowLocalhostHttp: this.allowLocalhostHttp,
    });
  }

  async notifyTeammates(params: {
    bot: BotDefinition;
    hostId: string;
    title: string;
    body: string;
    severity?: "info" | "warning" | "urgent";
    targetMemberIds?: string[];
    targetTeamSlugs?: string[];
    threadId?: string | null;
    workspaceId?: string | null;
    agentId?: string | null;
    sendWebhooks?: boolean;
    webhookChannelIds?: string[];
  }): Promise<{
    inAppSent: boolean;
    webhookResults: WebhookDispatchResult[];
  }> {
    const {
      bot,
      hostId,
      title,
      body,
      severity = "info",
      targetMemberIds = [],
      targetTeamSlugs = [],
      threadId,
      workspaceId,
      agentId,
      sendWebhooks = false,
      webhookChannelIds,
    } = params;

    const inAppSent = await this.sendInAppNotification({
      hostId,
      botId: bot.id,
      botName: bot.name,
      title,
      body,
      severity,
      targetMemberIds,
      targetTeamSlugs,
      threadId,
      workspaceId,
      agentId,
    });

    const targets = [
      ...targetMemberIds.map((m) => `@${m}`),
      ...targetTeamSlugs.map((s) => `@team:${s}`),
    ];

    const webhookResults: WebhookDispatchResult[] = [];
    if (sendWebhooks || (webhookChannelIds && webhookChannelIds.length > 0)) {
      const idFilter =
        webhookChannelIds && webhookChannelIds.length > 0 ? new Set(webhookChannelIds) : null;
      const targetChannels = bot.webhooks.filter(
        (ch) => ch.enabled && (!idFilter || idFilter.has(ch.id)),
      );
      for (const channel of targetChannels) {
        webhookResults.push(
          await this.sendWebhookChannel({
            bot,
            hostId,
            channel,
            title,
            body,
            severity,
            targets,
          }),
        );
      }
    }

    return { inAppSent, webhookResults };
  }
}
