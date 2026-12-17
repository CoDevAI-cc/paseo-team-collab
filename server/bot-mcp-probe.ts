import { spawn } from "node:child_process";
import type { TeamCollabMcpRegistryTestOutput } from "../shared/contracts.js";
import { redactSecrets } from "../shared/turn-classifier.js";

export type ProviderMcpServerConfig =
  | {
      type: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
    }
  | {
      type: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
    };

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_HTTP_BODY_BYTES = 524_288;
const MAX_ERROR_BODY_BYTES = 1_024;
const MAX_STDIO_STDOUT_BYTES = 524_288;
const MAX_STDIO_STDERR_BYTES = 4_096;
const MAX_TOOL_NAMES = 12;
const TOOLS_PHASE_BUDGET_MS = 2_500;
const MIN_TOOLS_PHASE_MS = 400;
const NON_SECRET_HTTP_HEADERS = new Set(["accept", "content-type", "user-agent", "mcp-session-id"]);
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const INITIALIZE_PAYLOAD = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "paseo-team-collab", version: "0.6.3" },
  },
};

const INITIALIZED_NOTIFICATION = {
  jsonrpc: "2.0",
  method: "notifications/initialized",
};

const TOOLS_LIST_PAYLOAD = {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/list",
  params: {},
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function collectSensitiveProbeValues(config: ProviderMcpServerConfig): string[] {
  const unique = new Set<string>();
  const rawValues: string[] = [];
  if (config.type === "stdio") {
    for (const val of Object.values(config.env ?? {})) {
      rawValues.push(val);
    }
  } else {
    for (const [key, val] of Object.entries(config.headers ?? {})) {
      if (!NON_SECRET_HTTP_HEADERS.has(key.trim().toLowerCase())) {
        rawValues.push(val);
      }
    }
  }
  for (const val of rawValues) {
    const trimmed = val.trim();
    if (trimmed.length >= 6) {
      unique.add(trimmed);
    }
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx > 0) {
      const tokenPart = trimmed.slice(spaceIdx + 1).trim();
      if (tokenPart.length >= 6) {
        unique.add(tokenPart);
      }
    }
  }
  return Array.from(unique).sort((a, b) => b.length - a.length);
}

export function sanitizeProbeText(
  raw: string,
  maxLen = 280,
  extraSecrets: readonly string[] = [],
): string {
  let text = raw;
  for (const secret of extraSecrets) {
    if (secret) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  const cleaned = redactSecrets(text)
    .replace(/[\r\n]+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxLen - 3))}...`;
}

function formatProbeCatchError(timedOut: boolean, timeoutMs: number, error: unknown): string {
  if (timedOut) {
    return `Timed out after ${timeoutMs}ms`;
  }
  return error instanceof Error ? error.message : String(error);
}

function buildProbeFailure(params: {
  transport: ProviderMcpServerConfig["type"];
  startedAt: number;
  error: string;
  statusCode?: number | null;
  extraSecrets?: readonly string[];
}): TeamCollabMcpRegistryTestOutput {
  return {
    ok: false,
    transport: params.transport,
    statusCode: params.statusCode ?? null,
    latencyMs: Math.max(0, Date.now() - params.startedAt),
    serverName: null,
    protocolVersion: null,
    toolCount: null,
    toolNames: [],
    error: sanitizeProbeText(params.error, 280, params.extraSecrets) || "MCP probe failed",
  };
}

function extractJsonRpcMessageById(
  payload: unknown,
  targetId: number,
): Record<string, unknown> | null {
  if (Array.isArray(payload)) {
    for (const item of payload) {
      if (isRecord(item) && item.id === targetId) {
        return item;
      }
    }
    return null;
  }
  if (isRecord(payload) && payload.id === targetId) {
    return payload;
  }
  return null;
}

function formatJsonRpcError(errorField: unknown, extraSecrets: readonly string[] = []): string {
  if (isRecord(errorField)) {
    const code = typeof errorField.code === "number" ? `code ${errorField.code}: ` : "";
    const msg = typeof errorField.message === "string" ? errorField.message : "JSON-RPC error";
    return sanitizeProbeText(`${code}${msg}`, 280, extraSecrets);
  }
  return sanitizeProbeText(String(errorField ?? "JSON-RPC error"), 280, extraSecrets);
}

function extractInitMetadata(
  result: Record<string, unknown>,
  extraSecrets: readonly string[] = [],
): {
  serverName: string | null;
  protocolVersion: string | null;
} {
  let serverName: string | null = null;
  if (isRecord(result.serverInfo) && typeof result.serverInfo.name === "string") {
    const cleaned = sanitizeProbeText(result.serverInfo.name, 120, extraSecrets);
    if (cleaned) {
      serverName = cleaned;
    }
  }
  let protocolVersion: string | null = null;
  if (typeof result.protocolVersion === "string" && result.protocolVersion.trim()) {
    protocolVersion = result.protocolVersion.trim();
  }
  return { serverName, protocolVersion };
}

function extractToolsMetadata(
  result: Record<string, unknown>,
  extraSecrets: readonly string[] = [],
): {
  toolCount: number | null;
  toolNames: string[];
} {
  if (!Array.isArray(result.tools)) {
    return { toolCount: null, toolNames: [] };
  }
  const names: string[] = [];
  for (const item of result.tools) {
    if (names.length >= MAX_TOOL_NAMES) break;
    if (isRecord(item) && typeof item.name === "string") {
      const cleaned = sanitizeProbeText(item.name, 120, extraSecrets);
      if (cleaned) {
        names.push(cleaned);
      }
    }
  }
  return {
    toolCount: result.tools.length,
    toolNames: names,
  };
}

async function readBoundedBodyText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let output = "";
  try {
    while (totalBytes < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = maxBytes - totalBytes;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        output += decoder.decode(slice, { stream: slice.byteLength === value.byteLength });
        totalBytes += slice.byteLength;
        if (totalBytes >= maxBytes) {
          break;
        }
      }
    }
    output += decoder.decode();
    return output;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

interface SseEvent {
  event: string;
  data: string;
}

class BoundedSseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private bytesRead = 0;
  private eof = false;

  constructor(
    stream: ReadableStream<Uint8Array>,
    private readonly maxBytes = MAX_HTTP_BODY_BYTES,
  ) {
    this.reader = stream.getReader();
  }

  async nextEvent(): Promise<SseEvent | null> {
    while (true) {
      const normalized = this.buffer.replace(/\r\n/g, "\n");
      this.buffer = normalized;
      const boundary = this.buffer.indexOf("\n\n");
      if (boundary !== -1) {
        const rawBlock = this.buffer.slice(0, boundary);
        this.buffer = this.buffer.slice(boundary + 2);
        const parsed = this.parseEventBlock(rawBlock);
        if (parsed) {
          return parsed;
        }
        continue;
      }

      if (this.eof || this.bytesRead >= this.maxBytes) {
        const trailing = this.buffer.trim();
        this.buffer = "";
        if (!trailing) return null;
        return this.parseEventBlock(trailing);
      }

      const { value, done } = await this.reader.read();
      if (done) {
        this.eof = true;
        this.buffer += this.decoder.decode();
        continue;
      }
      if (value) {
        const remaining = this.maxBytes - this.bytesRead;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        this.buffer += this.decoder.decode(slice, { stream: true });
        this.bytesRead += slice.byteLength;
      }
    }
  }

  private parseEventBlock(rawBlock: string): SseEvent | null {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawBlock.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        const val = line.slice(6).trim();
        if (val) eventName = val;
      } else if (line.startsWith("data:")) {
        const rawVal = line.slice(5);
        dataLines.push(rawVal.startsWith(" ") ? rawVal.slice(1) : rawVal);
      }
    }
    if (dataLines.length === 0) {
      return null;
    }
    return {
      event: eventName,
      data: dataLines.join("\n"),
    };
  }

  async close(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}

async function parseJsonRpcResponseById(
  response: Response,
  targetId: number,
): Promise<Record<string, unknown> | null> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream") && response.body) {
    const sse = new BoundedSseReader(response.body);
    try {
      while (true) {
        const ev = await sse.nextEvent();
        if (!ev) return null;
        try {
          const parsed = JSON.parse(ev.data) as unknown;
          const match = extractJsonRpcMessageById(parsed, targetId);
          if (match) return match;
        } catch {
          // Ignore non-JSON SSE event
        }
      }
    } finally {
      await sse.close();
    }
  }

  const rawText = await readBoundedBodyText(response, MAX_HTTP_BODY_BYTES);
  if (!rawText.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawText) as unknown;
    return extractJsonRpcMessageById(parsed, targetId);
  } catch {
    return null;
  }
}

function validateHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function fetchSameOrigin(
  fetchImpl: typeof fetch,
  baseUrl: URL,
  initialUrl: string,
  init: RequestInit,
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  let currentUrl = initialUrl;

  for (let hop = 0; hop < 3; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      ...init,
      redirect: "manual",
    });
    if (!REDIRECT_STATUS_CODES.has(res.status)) {
      return res;
    }

    const location = res.headers.get("location")?.trim() ?? "";
    await res.body?.cancel().catch(() => {});

    if (!location) {
      throw new Error(`HTTP ${res.status} redirect without Location header`);
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new Error(`Invalid redirect URL on HTTP ${res.status}`);
    }

    if (
      nextUrl.origin !== baseUrl.origin ||
      (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:")
    ) {
      throw new Error(`Refusing cross-origin HTTP redirect (${res.status})`);
    }

    const methodSafeRedirect =
      res.status === 307 || res.status === 308 || method === "GET" || method === "HEAD";
    if (!methodSafeRedirect) {
      throw new Error(`HTTP ${res.status}: unexpected redirect on ${method}`);
    }

    currentUrl = nextUrl.toString();
  }

  throw new Error("Too many same-origin redirects");
}

async function probeStreamableHttp(params: {
  config: Extract<ProviderMcpServerConfig, { type: "http" | "sse" }>;
  startedAt: number;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  extraSecrets: readonly string[];
}): Promise<TeamCollabMcpRegistryTestOutput> {
  const { config, startedAt, timeoutMs, fetchImpl, extraSecrets } = params;
  const parsedUrl = validateHttpUrl(config.url);
  if (!parsedUrl) {
    return buildProbeFailure({
      transport: "http",
      startedAt,
      error: "Endpoint URL must use http:// or https://",
      extraSecrets,
    });
  }

  let timedOut = false;
  const ac = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);

  const baseHeaders: Record<string, string> = {
    ...config.headers,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };

  try {
    const initRes = await fetchSameOrigin(fetchImpl, parsedUrl, parsedUrl.toString(), {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify(INITIALIZE_PAYLOAD),
      signal: ac.signal,
    });
    const statusCode = initRes.status;
    if (!initRes.ok) {
      const errBody = sanitizeProbeText(
        await readBoundedBodyText(initRes, MAX_ERROR_BODY_BYTES),
        160,
        extraSecrets,
      );
      return buildProbeFailure({
        transport: "http",
        startedAt,
        statusCode,
        error: errBody ? `HTTP ${statusCode}: ${errBody}` : `HTTP ${statusCode}`,
        extraSecrets,
      });
    }

    const initMsg = await parseJsonRpcResponseById(initRes, 1);
    if (!initMsg) {
      return buildProbeFailure({
        transport: "http",
        startedAt,
        statusCode,
        error: "Invalid MCP initialize response",
        extraSecrets,
      });
    }
    if (initMsg.error !== undefined) {
      return buildProbeFailure({
        transport: "http",
        startedAt,
        statusCode,
        error: formatJsonRpcError(initMsg.error, extraSecrets),
        extraSecrets,
      });
    }
    if (!isRecord(initMsg.result)) {
      return buildProbeFailure({
        transport: "http",
        startedAt,
        statusCode,
        error: "MCP initialize response is missing result object",
        extraSecrets,
      });
    }

    const { serverName, protocolVersion } = extractInitMetadata(initMsg.result, extraSecrets);
    const sessionId = initRes.headers.get("mcp-session-id")?.trim() || "";
    const sessionHeaders: Record<string, string> = sessionId
      ? { ...baseHeaders, "mcp-session-id": sessionId }
      : baseHeaders;

    let toolCount: number | null = null;
    let toolNames: string[] = [];
    const remainingMs = timeoutMs - (Date.now() - startedAt);

    if (remainingMs >= MIN_TOOLS_PHASE_MS) {
      const toolsAc = new AbortController();
      const toolsBudget = Math.min(remainingMs, TOOLS_PHASE_BUDGET_MS);
      const toolsTimer = setTimeout(() => {
        toolsAc.abort();
      }, toolsBudget);
      const onOuterAbort = () => toolsAc.abort();
      ac.signal.addEventListener("abort", onOuterAbort, { once: true });

      try {
        await fetchSameOrigin(fetchImpl, parsedUrl, parsedUrl.toString(), {
          method: "POST",
          headers: sessionHeaders,
          body: JSON.stringify(INITIALIZED_NOTIFICATION),
          signal: toolsAc.signal,
        })
          .then((r) => r.body?.cancel().catch(() => {}))
          .catch(() => {});

        const toolsRes = await fetchSameOrigin(fetchImpl, parsedUrl, parsedUrl.toString(), {
          method: "POST",
          headers: sessionHeaders,
          body: JSON.stringify(TOOLS_LIST_PAYLOAD),
          signal: toolsAc.signal,
        });
        if (toolsRes.ok) {
          const toolsMsg = await parseJsonRpcResponseById(toolsRes, 2);
          if (toolsMsg && isRecord(toolsMsg.result)) {
            const toolsMeta = extractToolsMetadata(toolsMsg.result, extraSecrets);
            toolCount = toolsMeta.toolCount;
            toolNames = toolsMeta.toolNames;
          }
        } else {
          await toolsRes.body?.cancel().catch(() => {});
        }
      } catch {
        // Best-effort tool discovery failure does not invalidate initialize success
      } finally {
        clearTimeout(toolsTimer);
        ac.signal.removeEventListener("abort", onOuterAbort);
      }
    }

    return {
      ok: true,
      transport: "http",
      statusCode,
      latencyMs: Math.max(0, Date.now() - startedAt),
      serverName,
      protocolVersion,
      toolCount,
      toolNames,
      error: null,
    };
  } catch (error) {
    return buildProbeFailure({
      transport: "http",
      startedAt,
      error: formatProbeCatchError(timedOut, timeoutMs, error),
      extraSecrets,
    });
  } finally {
    clearTimeout(timeoutTimer);
  }
}

async function readNextMatchingSseJsonRpc(
  sse: BoundedSseReader,
  targetId: number,
  signal: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (signal.aborted) {
    return null;
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    while (!signal.aborted) {
      const ev = await Promise.race([sse.nextEvent().catch(() => null), abortPromise]);
      if (!ev) return null;
      try {
        const parsed = JSON.parse(ev.data) as unknown;
        const match = extractJsonRpcMessageById(parsed, targetId);
        if (match) return match;
      } catch {
        // Ignore non-JSON SSE event
      }
    }
    return null;
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function probeLegacySse(params: {
  config: Extract<ProviderMcpServerConfig, { type: "http" | "sse" }>;
  startedAt: number;
  timeoutMs: number;
  fetchImpl: typeof fetch;
  extraSecrets: readonly string[];
}): Promise<TeamCollabMcpRegistryTestOutput> {
  const { config, startedAt, timeoutMs, fetchImpl, extraSecrets } = params;
  const baseUrl = validateHttpUrl(config.url);
  if (!baseUrl) {
    return buildProbeFailure({
      transport: "sse",
      startedAt,
      error: "Endpoint URL must use http:// or https://",
      extraSecrets,
    });
  }

  let timedOut = false;
  const ac = new AbortController();
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);

  let sseReader: BoundedSseReader | null = null;

  try {
    const sseRes = await fetchSameOrigin(fetchImpl, baseUrl, baseUrl.toString(), {
      method: "GET",
      headers: {
        ...config.headers,
        Accept: "text/event-stream",
      },
      signal: ac.signal,
    });
    const sseStatusCode = sseRes.status;
    if (!sseRes.ok) {
      const errBody = sanitizeProbeText(
        await readBoundedBodyText(sseRes, MAX_ERROR_BODY_BYTES),
        160,
        extraSecrets,
      );
      return buildProbeFailure({
        transport: "sse",
        startedAt,
        statusCode: sseStatusCode,
        error: errBody ? `HTTP ${sseStatusCode}: ${errBody}` : `HTTP ${sseStatusCode}`,
        extraSecrets,
      });
    }
    if (!sseRes.body) {
      return buildProbeFailure({
        transport: "sse",
        startedAt,
        statusCode: sseStatusCode,
        error: "SSE stream returned no body",
        extraSecrets,
      });
    }

    sseReader = new BoundedSseReader(sseRes.body);
    let postEndpointUrl: URL | null = null;
    while (!postEndpointUrl) {
      const ev = await sseReader.nextEvent();
      if (!ev) break;
      if (ev.event === "endpoint") {
        let candidateRaw = ev.data.trim();
        if (candidateRaw.startsWith("{")) {
          try {
            const parsed = JSON.parse(candidateRaw) as unknown;
            if (isRecord(parsed) && typeof parsed.uri === "string") {
              candidateRaw = parsed.uri.trim();
            } else if (isRecord(parsed) && typeof parsed.endpoint === "string") {
              candidateRaw = parsed.endpoint.trim();
            }
          } catch {
            // Fall through using trimmed data text
          }
        }
        try {
          postEndpointUrl = new URL(candidateRaw, baseUrl);
        } catch {
          return buildProbeFailure({
            transport: "sse",
            startedAt,
            statusCode: sseStatusCode,
            error: "Invalid SSE endpoint URL advertised by server",
            extraSecrets,
          });
        }
      }
    }

    if (!postEndpointUrl) {
      return buildProbeFailure({
        transport: "sse",
        startedAt,
        statusCode: sseStatusCode,
        error: "SSE stream closed before advertising endpoint event",
        extraSecrets,
      });
    }

    if (postEndpointUrl.origin !== baseUrl.origin) {
      return buildProbeFailure({
        transport: "sse",
        startedAt,
        statusCode: sseStatusCode,
        error: "Refusing cross-origin SSE POST endpoint",
        extraSecrets,
      });
    }

    const postHeaders: Record<string, string> = {
      ...config.headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };

    const initPostRes = await fetchSameOrigin(fetchImpl, baseUrl, postEndpointUrl.toString(), {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify(INITIALIZE_PAYLOAD),
      signal: ac.signal,
    });
    if (!initPostRes.ok) {
      const errBody = sanitizeProbeText(
        await readBoundedBodyText(initPostRes, MAX_ERROR_BODY_BYTES),
        160,
        extraSecrets,
      );
      return buildProbeFailure({
        transport: "sse",
        startedAt,
        statusCode: initPostRes.status,
        error: errBody ? `HTTP ${initPostRes.status}: ${errBody}` : `HTTP ${initPostRes.status}`,
        extraSecrets,
      });
    }

    let initMsg = await parseJsonRpcResponseById(initPostRes, 1);
    if (!initMsg) {
      initMsg = await readNextMatchingSseJsonRpc(sseReader, 1, ac.signal);
    }

    if (!initMsg) {
      return buildProbeFailure({
        transport: "sse",
        startedAt,
        statusCode: sseStatusCode,
        error: "Missing MCP initialize response on SSE stream",
        extraSecrets,
      });
    }
    if (initMsg.error !== undefined) {
      return buildProbeFailure({
        transport: "sse",
        startedAt,
        statusCode: sseStatusCode,
        error: formatJsonRpcError(initMsg.error, extraSecrets),
        extraSecrets,
      });
    }
    if (!isRecord(initMsg.result)) {
      return buildProbeFailure({
        transport: "sse",
        startedAt,
        statusCode: sseStatusCode,
        error: "MCP initialize response is missing result object",
        extraSecrets,
      });
    }

    const { serverName, protocolVersion } = extractInitMetadata(initMsg.result, extraSecrets);
    let toolCount: number | null = null;
    let toolNames: string[] = [];
    const remainingMs = timeoutMs - (Date.now() - startedAt);

    if (remainingMs >= MIN_TOOLS_PHASE_MS) {
      const toolsAc = new AbortController();
      const toolsBudget = Math.min(remainingMs, TOOLS_PHASE_BUDGET_MS);
      const toolsTimer = setTimeout(() => {
        toolsAc.abort();
      }, toolsBudget);
      const onOuterAbort = () => toolsAc.abort();
      ac.signal.addEventListener("abort", onOuterAbort, { once: true });

      try {
        await fetchSameOrigin(fetchImpl, baseUrl, postEndpointUrl.toString(), {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify(INITIALIZED_NOTIFICATION),
          signal: toolsAc.signal,
        })
          .then((r) => r.body?.cancel().catch(() => {}))
          .catch(() => {});

        const toolsPostRes = await fetchSameOrigin(fetchImpl, baseUrl, postEndpointUrl.toString(), {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify(TOOLS_LIST_PAYLOAD),
          signal: toolsAc.signal,
        });
        if (toolsPostRes.ok) {
          let toolsMsg = await parseJsonRpcResponseById(toolsPostRes, 2);
          if (!toolsMsg) {
            toolsMsg = await readNextMatchingSseJsonRpc(sseReader, 2, toolsAc.signal);
          }
          if (toolsMsg && isRecord(toolsMsg.result)) {
            const toolsMeta = extractToolsMetadata(toolsMsg.result, extraSecrets);
            toolCount = toolsMeta.toolCount;
            toolNames = toolsMeta.toolNames;
          }
        } else {
          await toolsPostRes.body?.cancel().catch(() => {});
        }
      } catch {
        // Best-effort tool discovery failure does not invalidate initialize success
      } finally {
        clearTimeout(toolsTimer);
        ac.signal.removeEventListener("abort", onOuterAbort);
      }
    }

    return {
      ok: true,
      transport: "sse",
      statusCode: sseStatusCode,
      latencyMs: Math.max(0, Date.now() - startedAt),
      serverName,
      protocolVersion,
      toolCount,
      toolNames,
      error: null,
    };
  } catch (error) {
    return buildProbeFailure({
      transport: "sse",
      startedAt,
      error: formatProbeCatchError(timedOut, timeoutMs, error),
      extraSecrets,
    });
  } finally {
    clearTimeout(timeoutTimer);
    if (sseReader) {
      await sseReader.close();
    }
    ac.abort();
  }
}

async function probeStdio(params: {
  config: Extract<ProviderMcpServerConfig, { type: "stdio" }>;
  startedAt: number;
  timeoutMs: number;
  extraSecrets: readonly string[];
}): Promise<TeamCollabMcpRegistryTestOutput> {
  const { config, startedAt, timeoutMs, extraSecrets } = params;
  const command = config.command.trim();
  if (!command) {
    return buildProbeFailure({
      transport: "stdio",
      startedAt,
      error: "Missing stdio command",
      extraSecrets,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let stdoutBuffer = "";
    let stdoutBytes = 0;
    let stderrBuffer = "";
    let initResultMeta: { serverName: string | null; protocolVersion: string | null } | null = null;
    let initTimer: ReturnType<typeof setTimeout> | null = null;
    let toolsTimer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    let child: ReturnType<typeof spawn> | null = null;

    const cleanup = () => {
      if (initTimer) {
        clearTimeout(initTimer);
        initTimer = null;
      }
      if (toolsTimer) {
        clearTimeout(toolsTimer);
        toolsTimer = null;
      }
      if (!child) return;
      try {
        child.stdin?.end();
      } catch {
        // Ignore
      }
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
        killTimer = setTimeout(() => {
          if (child && child.exitCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore
            }
          }
        }, 500);
        if (typeof killTimer.unref === "function") {
          killTimer.unref();
        }
      }
    };

    const finish = (result: TeamCollabMcpRegistryTestOutput) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    try {
      child = spawn(command, config.args ?? [], {
        env: { ...process.env, ...config.env },
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      finish(
        buildProbeFailure({
          transport: "stdio",
          startedAt,
          error: error instanceof Error ? error.message : String(error),
          extraSecrets,
        }),
      );
      return;
    }

    child.stdin?.on("error", () => {});

    initTimer = setTimeout(() => {
      const stderrSnippet = sanitizeProbeText(stderrBuffer, 120, extraSecrets);
      finish(
        buildProbeFailure({
          transport: "stdio",
          startedAt,
          error: stderrSnippet
            ? `Timed out after ${timeoutMs}ms (${stderrSnippet})`
            : `Timed out after ${timeoutMs}ms`,
          extraSecrets,
        }),
      );
    }, timeoutMs);

    child.on("error", (error) => {
      finish(
        buildProbeFailure({
          transport: "stdio",
          startedAt,
          error: error instanceof Error ? error.message : String(error),
          extraSecrets,
        }),
      );
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderrBuffer.length >= MAX_STDIO_STDERR_BYTES) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrBuffer += text.slice(0, MAX_STDIO_STDERR_BYTES - stderrBuffer.length);
    });

    const handleJsonLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || (!line.startsWith("{") && !line.startsWith("["))) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }

      if (!initResultMeta) {
        const initMsg = extractJsonRpcMessageById(parsed, 1);
        if (!initMsg) return;
        if (initMsg.error !== undefined) {
          finish(
            buildProbeFailure({
              transport: "stdio",
              startedAt,
              error: formatJsonRpcError(initMsg.error, extraSecrets),
              extraSecrets,
            }),
          );
          return;
        }
        if (!isRecord(initMsg.result)) {
          finish(
            buildProbeFailure({
              transport: "stdio",
              startedAt,
              error: "MCP initialize response is missing result object",
              extraSecrets,
            }),
          );
          return;
        }
        if (initTimer) {
          clearTimeout(initTimer);
          initTimer = null;
        }
        initResultMeta = extractInitMetadata(initMsg.result, extraSecrets);
        const remainingMs = timeoutMs - (Date.now() - startedAt);
        if (remainingMs < MIN_TOOLS_PHASE_MS) {
          finish({
            ok: true,
            transport: "stdio",
            statusCode: null,
            latencyMs: Math.max(0, Date.now() - startedAt),
            serverName: initResultMeta.serverName,
            protocolVersion: initResultMeta.protocolVersion,
            toolCount: null,
            toolNames: [],
            error: null,
          });
          return;
        }

        const toolsBudget = Math.min(remainingMs, TOOLS_PHASE_BUDGET_MS);
        toolsTimer = setTimeout(() => {
          finish({
            ok: true,
            transport: "stdio",
            statusCode: null,
            latencyMs: Math.max(0, Date.now() - startedAt),
            serverName: initResultMeta?.serverName ?? null,
            protocolVersion: initResultMeta?.protocolVersion ?? null,
            toolCount: null,
            toolNames: [],
            error: null,
          });
        }, toolsBudget);

        try {
          child?.stdin?.write(`${JSON.stringify(INITIALIZED_NOTIFICATION)}\n`);
          child?.stdin?.write(`${JSON.stringify(TOOLS_LIST_PAYLOAD)}\n`);
        } catch {
          finish({
            ok: true,
            transport: "stdio",
            statusCode: null,
            latencyMs: Math.max(0, Date.now() - startedAt),
            serverName: initResultMeta.serverName,
            protocolVersion: initResultMeta.protocolVersion,
            toolCount: null,
            toolNames: [],
            error: null,
          });
        }
        return;
      }

      const toolsMsg = extractJsonRpcMessageById(parsed, 2);
      if (!toolsMsg) return;
      let toolCount: number | null = null;
      let toolNames: string[] = [];
      if (isRecord(toolsMsg.result)) {
        const toolsMeta = extractToolsMetadata(toolsMsg.result, extraSecrets);
        toolCount = toolsMeta.toolCount;
        toolNames = toolsMeta.toolNames;
      }
      finish({
        ok: true,
        transport: "stdio",
        statusCode: null,
        latencyMs: Math.max(0, Date.now() - startedAt),
        serverName: initResultMeta.serverName,
        protocolVersion: initResultMeta.protocolVersion,
        toolCount,
        toolNames,
        error: null,
      });
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const chunkBytes = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
      stdoutBytes += chunkBytes;
      if (stdoutBytes > MAX_STDIO_STDOUT_BYTES) {
        if (initResultMeta) {
          finish({
            ok: true,
            transport: "stdio",
            statusCode: null,
            latencyMs: Math.max(0, Date.now() - startedAt),
            serverName: initResultMeta.serverName,
            protocolVersion: initResultMeta.protocolVersion,
            toolCount: null,
            toolNames: [],
            error: null,
          });
          return;
        }
        finish(
          buildProbeFailure({
            transport: "stdio",
            startedAt,
            error: "Stdio MCP response exceeded size limit",
            extraSecrets,
          }),
        );
        return;
      }
      stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      while (!settled) {
        const nlIdx = stdoutBuffer.indexOf("\n");
        if (nlIdx === -1) break;
        const line = stdoutBuffer.slice(0, nlIdx);
        stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
        handleJsonLine(line);
      }
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      if (stdoutBuffer.trim()) {
        const trailing = stdoutBuffer;
        stdoutBuffer = "";
        handleJsonLine(trailing);
        if (settled) return;
      }
      if (initResultMeta) {
        finish({
          ok: true,
          transport: "stdio",
          statusCode: null,
          latencyMs: Math.max(0, Date.now() - startedAt),
          serverName: initResultMeta.serverName,
          protocolVersion: initResultMeta.protocolVersion,
          toolCount: null,
          toolNames: [],
          error: null,
        });
        return;
      }
      const stderrSnippet = sanitizeProbeText(stderrBuffer, 160, extraSecrets);
      const exitDesc = signal ? `signal ${signal}` : `exit code ${code ?? "null"}`;
      finish(
        buildProbeFailure({
          transport: "stdio",
          startedAt,
          error: stderrSnippet
            ? `Process exited before MCP handshake (${exitDesc}): ${stderrSnippet}`
            : `Process exited before MCP handshake (${exitDesc})`,
          extraSecrets,
        }),
      );
    });

    try {
      child.stdin?.write(`${JSON.stringify(INITIALIZE_PAYLOAD)}\n`);
    } catch (error) {
      finish(
        buildProbeFailure({
          transport: "stdio",
          startedAt,
          error: error instanceof Error ? error.message : String(error),
          extraSecrets,
        }),
      );
    }
  });
}

export async function probeMcpServer(options: {
  config: ProviderMcpServerConfig;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<TeamCollabMcpRegistryTestOutput> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(200, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const extraSecrets = collectSensitiveProbeValues(options.config);

  if (options.config.type === "stdio") {
    return probeStdio({
      config: options.config,
      startedAt,
      timeoutMs,
      extraSecrets,
    });
  }

  if (typeof fetchImpl !== "function") {
    return buildProbeFailure({
      transport: options.config.type,
      startedAt,
      error: "Host fetch API is unavailable",
      extraSecrets,
    });
  }

  if (options.config.type === "sse") {
    return probeLegacySse({
      config: options.config,
      startedAt,
      timeoutMs,
      fetchImpl,
      extraSecrets,
    });
  }

  return probeStreamableHttp({
    config: options.config,
    startedAt,
    timeoutMs,
    fetchImpl,
    extraSecrets,
  });
}
