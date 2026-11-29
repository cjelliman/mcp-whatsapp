#!/usr/bin/env node
import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getConfig, logStderr } from "./config.js";
import { createWhatsAppMcpServer, getMcpServerFlags } from "./mcp.js";
import { WhatsAppStore } from "./store.js";
import { WhatsAppClient } from "./whatsapp.js";

const MAX_BODY_BYTES = 1_048_576; // 1 MiB
const MAX_AUTH_FAILURES = 10;
const AUTH_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
const MIN_TOKEN_LENGTH = 32;

interface RateLimitEntry {
  failures: number;
  lockedUntil: number;
}

const authFailuresByIp = new Map<string, RateLimitEntry>();

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function tokensEqual(provided: string, expected: string): boolean {
  return crypto.timingSafeEqual(sha256(provided), sha256(expected));
}

function getClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      return xff.split(",")[0].trim();
    }
  }
  return req.socket.remoteAddress || "unknown";
}

function checkRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const entry = authFailuresByIp.get(ip);
  if (!entry) return { allowed: true };

  if (entry.lockedUntil > now) {
    return {
      allowed: false,
      retryAfterSec: Math.ceil((entry.lockedUntil - now) / 1000),
    };
  }

  if (entry.lockedUntil !== 0 && entry.lockedUntil <= now) {
    authFailuresByIp.delete(ip);
  }
  return { allowed: true };
}

function recordAuthFailure(ip: string): void {
  const now = Date.now();
  const entry = authFailuresByIp.get(ip) ?? { failures: 0, lockedUntil: 0 };
  entry.failures += 1;
  if (entry.failures >= MAX_AUTH_FAILURES) {
    entry.lockedUntil = now + AUTH_LOCKOUT_MS;
    logStderr(
      "WARN",
      `[SECURITY] Rate-limiting IP ${ip} for ${AUTH_LOCKOUT_MS / 60000} minutes after ${entry.failures} failed auth attempts`
    );
  }
  authFailuresByIp.set(ip, entry);
}

function clearAuthFailures(ip: string): void {
  authFailuresByIp.delete(ip);
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  setSecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1].trim() : null;
}

async function readJsonBody(req: IncomingMessage): Promise<{ ok: true; body: unknown } | { ok: false; status: number; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (
      result:
        | { ok: true; body: unknown }
        | { ok: false; status: number; message: string }
    ) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        finish({ ok: false, status: 413, message: "Request body exceeds 1 MiB limit." });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        finish({ ok: true, body: undefined });
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        finish({ ok: true, body: JSON.parse(raw) });
      } catch {
        finish({ ok: false, status: 400, message: "Invalid JSON request body." });
      }
    });

    req.on("error", () => {
      finish({ ok: false, status: 400, message: "Failed to read request body." });
    });
  });
}

async function main(): Promise<void> {
  const host = process.env.WHATSAPP_MCP_HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.WHATSAPP_MCP_PORT?.trim() || "3456");
  const trustProxy = process.env.WHATSAPP_MCP_TRUST_PROXY === "true";
  const allowInsecureNoAuth =
    process.env.WHATSAPP_MCP_ALLOW_INSECURE_NO_AUTH === "true";
  const authToken = process.env.WHATSAPP_MCP_AUTH_TOKEN?.trim() || "";

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    logStderr("ERROR", `Invalid WHATSAPP_MCP_PORT: ${process.env.WHATSAPP_MCP_PORT}`);
    process.exit(1);
  }

  if (!allowInsecureNoAuth && authToken.length < MIN_TOKEN_LENGTH) {
    logStderr(
      "ERROR",
      `WHATSAPP_MCP_AUTH_TOKEN must be set and at least ${MIN_TOKEN_LENGTH} characters long.\n` +
        `Generate a strong token with: openssl rand -hex 32`
    );
    process.exit(1);
  }

  if (allowInsecureNoAuth) {
    logStderr(
      "WARN",
      "[SECURITY] Starting HTTP server WITHOUT authentication (WHATSAPP_MCP_ALLOW_INSECURE_NO_AUTH=true). Never expose this publicly!"
    );
  }

  const config = getConfig();
  const flags = getMcpServerFlags();
  const store = new WhatsAppStore(config.dbPath);
  const wa = new WhatsAppClient(config, store);

  // Connect WhatsApp in background so HTTP server is immediately ready.
  void wa.connect({ mode: "mcp" }).catch((err) => {
    logStderr("ERROR", `Background WhatsApp connect error: ${String(err)}`);
  });

  const httpServer = http.createServer(async (req, res) => {
    setSecurityHeaders(res);

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    // Minimal unauthenticated liveness endpoint (reveals zero WhatsApp state).
    if (pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname !== "/mcp") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    // Enforce Bearer authentication + brute-force rate limiting.
    if (!allowInsecureNoAuth) {
      const ip = getClientIp(req, trustProxy);
      const rl = checkRateLimit(ip);
      if (!rl.allowed) {
        res.setHeader("Retry-After", String(rl.retryAfterSec ?? 900));
        sendJson(res, 429, { error: "Too many failed authentication attempts." });
        return;
      }

      const providedToken = extractBearerToken(req);
      if (!providedToken || !tokensEqual(providedToken, authToken)) {
        recordAuthFailure(ip);
        res.setHeader("WWW-Authenticate", 'Bearer realm="whatsapp-mcp"');
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      clearAuthFailures(ip);
    }

    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      res.setHeader("Allow", "POST, GET, DELETE");
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    let parsedBody: unknown;
    if (req.method === "POST") {
      const bodyResult = await readJsonBody(req);
      if (!bodyResult.ok) {
        sendJson(res, bodyResult.status, {
          jsonrpc: "2.0",
          error: { code: -32000, message: bodyResult.message },
          id: null,
        });
        return;
      }
      parsedBody = bodyResult.body;
    }

    const mcpServer = createWhatsAppMcpServer(config, store, wa, flags);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close().catch(() => undefined);
      void mcpServer.close().catch(() => undefined);
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      logStderr("ERROR", `Streamable HTTP request error: ${String(err)}`);
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  httpServer.listen(port, host, () => {
    logStderr(
      "INFO",
      `whatsapp-mcp Streamable HTTP server listening on http://${host}:${port}/mcp ` +
        `(dataDir: ${config.dataDir}, sendTools: ${flags.enableSendTools}, strictReadOnly: ${flags.strictReadOnly})`
    );
  });

  const shutdown = async () => {
    logStderr("INFO", "Shutting down whatsapp-mcp HTTP server...");
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await wa.close();
    store.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  logStderr("ERROR", `Fatal error in whatsapp-mcp HTTP server: ${String(err)}`);
  process.exit(1);
});
