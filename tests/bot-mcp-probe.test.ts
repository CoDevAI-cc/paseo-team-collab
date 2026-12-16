// @vitest-environment node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotMemoryStore } from "../server/bot-memory.js";
import { probeMcpServer } from "../server/bot-mcp-probe.js";
import { BotRuntime } from "../server/bot-runtime.js";
import { BotStore } from "../server/bot-store.js";
import { SecretStore } from "../server/secret-store.js";

function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    const sockets = new Set<import("node:net").Socket>();
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected TCP server address"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
    server.on("error", reject);
  });
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

describe("bot-mcp-probe & BotRuntime.testMcpTemplate", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("probes Streamable HTTP MCP (JSON & SSE responses) with Bearer auth and redacts secrets on error", async () => {
    const seenAuthHeaders: Array<string | undefined> = [];
    const seenSessionHeaders: Array<string | undefined> = [];

    const httpSrv = await startHttpServer(async (req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      seenSessionHeaders.push(
        typeof req.headers["mcp-session-id"] === "string"
          ? req.headers["mcp-session-id"]
          : undefined,
      );
      if (req.url === "/sse-reply") {
        const raw = await readRequestBody(req);
        const rpc = JSON.parse(raw) as { id?: number; method?: string };
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (rpc.method === "initialize") {
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: "2025-03-26",
                serverInfo: { name: "sse-streamable-srv" },
              },
            })}\n\n`,
          );
          // Deliberately leave connection open; probe should cancel after reading id=1
          return;
        }
        res.end();
        return;
      }

      if (req.url === "/fail") {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Invalid Bearer top_secret_token_999999");
        return;
      }

      if (req.url === "/fail-custom-header") {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Rejected X-API-Key: custom-opaque-api-key-777");
        return;
      }

      if (req.url === "/redirect-cross-origin") {
        res.writeHead(302, { Location: "https://evil.example/steal" });
        res.end();
        return;
      }

      const raw = await readRequestBody(req);
      const rpc = JSON.parse(raw) as { id?: number; method?: string };
      if (rpc.method === "initialize") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "mcp-session-id": "sess_abc_123",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-03-26",
              serverInfo: { name: "m26-ts-server" },
            },
          }),
        );
        return;
      }
      if (rpc.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "get_ops_telemetry_summary" },
                { name: "list_ops_traces" },
                { name: "get_trace_diagnosis" },
              ],
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    cleanups.push(httpSrv.close);

    // 1. JSON HTTP initialize + tools/list
    const okRes = await probeMcpServer({
      config: {
        type: "http",
        url: `${httpSrv.url}/mcp`,
        headers: { Authorization: "Bearer my-live-token" },
      },
      timeoutMs: 4000,
    });
    expect(okRes).toMatchObject({
      ok: true,
      transport: "http",
      statusCode: 200,
      serverName: "m26-ts-server",
      protocolVersion: "2025-03-26",
      toolCount: 3,
      toolNames: ["get_ops_telemetry_summary", "list_ops_traces", "get_trace_diagnosis"],
      error: null,
    });
    expect(seenAuthHeaders[0]).toBe("Bearer my-live-token");
    expect(seenSessionHeaders).toContain("sess_abc_123");

    // 2. SSE-framed Streamable HTTP response does not hang open streams
    const sseReplyRes = await probeMcpServer({
      config: {
        type: "http",
        url: `${httpSrv.url}/sse-reply`,
      },
      timeoutMs: 3000,
    });
    expect(sseReplyRes).toMatchObject({
      ok: true,
      transport: "http",
      serverName: "sse-streamable-srv",
    });

    // 3. HTTP 401 failure redacts leaked Bearer token in error body
    const failRes = await probeMcpServer({
      config: {
        type: "http",
        url: `${httpSrv.url}/fail`,
      },
      timeoutMs: 3000,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.statusCode).toBe(401);
    expect(failRes.error).not.toContain("top_secret_token_999999");
    expect(failRes.error).toContain("Bearer [REDACTED]");

    // 4. Custom header secret values are scrubbed from HTTP 403 bodies & cross-origin redirects are blocked
    const customFail = await probeMcpServer({
      config: {
        type: "http",
        url: `${httpSrv.url}/fail-custom-header`,
        headers: { "X-API-Key": "custom-opaque-api-key-777" },
      },
      timeoutMs: 3000,
    });
    expect(customFail.ok).toBe(false);
    expect(customFail.statusCode).toBe(403);
    expect(customFail.error).not.toContain("custom-opaque-api-key-777");
    expect(customFail.error).toContain("[REDACTED]");

    const redirectBlocked = await probeMcpServer({
      config: {
        type: "http",
        url: `${httpSrv.url}/redirect-cross-origin`,
        headers: { "X-API-Key": "custom-opaque-api-key-777" },
      },
      timeoutMs: 3000,
    });
    expect(redirectBlocked.ok).toBe(false);
    expect(redirectBlocked.error).toContain("cross-origin");
  });

  it("aborts Legacy SSE tools/list cleanly at tools budget without waiting outer timeout, and degrades Stdio post-init overflow", async () => {
    let hangSseRes: http.ServerResponse | null = null;
    const srv = await startHttpServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/sse-hang-tools") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        hangSseRes = res;
        res.write("event: endpoint\ndata: /messages-hang?s=1\n\n");
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/messages-hang")) {
        const raw = await readRequestBody(req);
        const rpc = JSON.parse(raw) as { id?: number; method?: string };
        res.writeHead(202).end();
        if (rpc.method === "initialize") {
          hangSseRes?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2024-11-05", serverInfo: { name: "slow-tools-sse" } },
            })}\n\n`,
          );
        }
        // Intentionally never emit id: 2 for tools/list
        return;
      }
      res.writeHead(404).end();
    });
    cleanups.push(srv.close);

    const t0 = Date.now();
    const sseHangRes = await probeMcpServer({
      config: { type: "sse", url: `${srv.url}/sse-hang-tools` },
      timeoutMs: 4500,
    });
    const elapsed = Date.now() - t0;
    expect(sseHangRes).toMatchObject({
      ok: true,
      transport: "sse",
      serverName: "slow-tools-sse",
      toolCount: null,
      toolNames: [],
      error: null,
    });
    expect(elapsed).toBeLessThan(3800);

    // Stdio server sends >512KB after initialize -> graceful degradation to ok: true
    const overflowScript = [
      "let buf = '';",
      "process.stdin.on('data', (c) => {",
      "  buf += c.toString();",
      "  while (buf.includes('\\n')) {",
      "    const i = buf.indexOf('\\n');",
      "    const line = buf.slice(0, i).trim();",
      "    buf = buf.slice(i + 1);",
      "    if (!line) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') {",
      "      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'huge-stdio-srv' } } }));",
      "    } else if (msg.method === 'tools/list') {",
      "      console.log('x'.repeat(600000));",
      "    }",
      "  }",
      "});",
    ].join("\n");
    const stdioOverflow = await probeMcpServer({
      config: {
        type: "stdio",
        command: process.execPath,
        args: ["-e", overflowScript],
      },
      timeoutMs: 4000,
    });
    expect(stdioOverflow).toMatchObject({
      ok: true,
      transport: "stdio",
      serverName: "huge-stdio-srv",
      toolCount: null,
      toolNames: [],
      error: null,
    });
  }, 10000);

  it("probes Legacy SSE MCP servers and blocks cross-origin endpoint redirects", async () => {
    let activeSseRes: http.ServerResponse | null = null;
    const srv = await startHttpServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        activeSseRes = res;
        res.write("event: endpoint\ndata: /messages?session=s1\n\n");
        return;
      }
      if (req.method === "GET" && req.url === "/sse-cross-origin") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: endpoint\ndata: https://evil.example/steal-headers\n\n");
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/messages")) {
        const raw = await readRequestBody(req);
        const rpc = JSON.parse(raw) as { id?: number; method?: string };
        res.writeHead(202).end();
        if (rpc.method === "initialize") {
          activeSseRes?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2024-11-05", serverInfo: { name: "legacy-sse-srv" } },
            })}\n\n`,
          );
        } else if (rpc.method === "tools/list") {
          activeSseRes?.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { tools: [{ name: "ping" }] },
            })}\n\n`,
          );
        }
        return;
      }
      res.writeHead(404).end();
    });
    cleanups.push(srv.close);

    const okRes = await probeMcpServer({
      config: { type: "sse", url: `${srv.url}/sse` },
      timeoutMs: 4000,
    });
    expect(okRes).toMatchObject({
      ok: true,
      transport: "sse",
      statusCode: 200,
      serverName: "legacy-sse-srv",
      protocolVersion: "2024-11-05",
      toolCount: 1,
      toolNames: ["ping"],
      error: null,
    });

    const crossOriginRes = await probeMcpServer({
      config: {
        type: "sse",
        url: `${srv.url}/sse-cross-origin`,
        headers: { Authorization: "Bearer super-secret" },
      },
      timeoutMs: 3000,
    });
    expect(crossOriginRes.ok).toBe(false);
    expect(crossOriginRes.error).toContain("cross-origin");
  });

  it("probes Stdio MCP processes, handles bad commands, and tests templates via BotRuntime", async () => {
    const serverScript = [
      "let buf = '';",
      "console.log('MCP stdio booting...');",
      "process.stdin.on('data', (c) => {",
      "  buf += c.toString();",
      "  while (buf.includes('\\n')) {",
      "    const i = buf.indexOf('\\n');",
      "    const line = buf.slice(0, i).trim();",
      "    buf = buf.slice(i + 1);",
      "    if (!line) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') {",
      "      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'stdio-echo-mcp' } } }));",
      "    } else if (msg.method === 'tools/list') {",
      "      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_tool' }] } }));",
      "    }",
      "  }",
      "});",
    ].join("\n");

    const stdioOk = await probeMcpServer({
      config: {
        type: "stdio",
        command: process.execPath,
        args: ["-e", serverScript],
      },
      timeoutMs: 5000,
    });
    expect(stdioOk).toMatchObject({
      ok: true,
      transport: "stdio",
      serverName: "stdio-echo-mcp",
      toolCount: 1,
      toolNames: ["echo_tool"],
    });

    const missingBin = await probeMcpServer({
      config: { type: "stdio", command: "definitely-missing-mcp-bin-xyz" },
      timeoutMs: 2000,
    });
    expect(missingBin.ok).toBe(false);
    expect(missingBin.transport).toBe("stdio");

    const badProtocol = await probeMcpServer({
      config: { type: "http", url: "file:///etc/passwd" },
      timeoutMs: 2000,
    });
    expect(badProtocol.ok).toBe(false);
    expect(badProtocol.error).toContain("http:// or https://");

    // BotRuntime.testMcpTemplate resolves legacy Bearer secretRefs into Authorization: Bearer ...
    let seenAuthHeader: string | undefined;
    const srv = await startHttpServer(async (req, res) => {
      seenAuthHeader = req.headers.authorization;
      const raw = await readRequestBody(req);
      const rpc = JSON.parse(raw) as { id?: number; method?: string };
      if (rpc.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { protocolVersion: "2025-03-26", serverInfo: { name: "m26-ts-live" } },
          }),
        );
        return;
      }
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "get_ops_telemetry_summary" }] },
          }),
        );
        return;
      }
      res.writeHead(202).end();
    });
    cleanups.push(srv.close);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-mcp-probe-"));
    const secretStore = new SecretStore({ dataDir: tmpDir });
    const botStore = new BotStore({ dataDir: tmpDir });
    const memoryStore = new BotMemoryStore(botStore);
    const runtime = new BotRuntime({
      botStore,
      memoryStore,
      secretStore,
      getHostId: () => "m4",
      getRosterMembers: () => [],
    });
    cleanups.push(() => {
      memoryStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    runtime.upsertMcpTemplate({
      template: {
        id: "m26-ts",
        name: "m26-ts",
        transport: "http",
        url: `${srv.url}/api/mcp`,
        args: [],
        env: {},
        headers: {},
        secretRefs: { Bearer: "mcp:m26-ts:Bearer" },
        role: "general",
        enabled: true,
      },
      secretValues: { "mcp:m26-ts:Bearer": "raw-56-char-token" },
    });

    const runtimeTestRes = await runtime.testMcpTemplate({ templateId: "m26-ts" });
    expect(seenAuthHeader).toBe("Bearer raw-56-char-token");
    expect(runtimeTestRes).toMatchObject({
      ok: true,
      serverName: "m26-ts-live",
      toolCount: 1,
      toolNames: ["get_ops_telemetry_summary"],
    });
  });
});
