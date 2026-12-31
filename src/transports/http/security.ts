/**
 * src/transports/http/security.ts
 *
 * Network-exposure controls of the HTTP transport (docs/adr/0002):
 *   - Origin validation (MCP DNS-rebinding rule: a present, unlisted Origin
 *     receives 403) and CORS only for explicitly allowed origins;
 *   - Host header validation via the MCP SDK middleware;
 *   - a fixed-window rate limiter keyed by authenticated subject or client IP.
 */

import type { Request, RequestHandler, Response } from "express";
import cors from "cors";
import { hostHeaderValidation, localhostHostValidation } from "@modelcontextprotocol/express";
import { isLoopbackHostname } from "../../config/shared.js";
import { authSubject } from "./auth.js";

export function jsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  res.status(status).set(headers).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

/** Rejects requests whose Origin header is present and not allowlisted. */
export function originGuard(allowedOrigins: readonly string[], onReject?: () => void): RequestHandler {
  const allowed = new Set(allowedOrigins.map((o) => o.toLowerCase()));
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin === undefined || allowed.has(origin.toLowerCase())) {
      next();
      return;
    }
    onReject?.();
    jsonRpcError(res, 403, -32000, "Forbidden: origin not allowed");
  };
}

/** Wraps a middleware so that a request it ends (does not pass on) is counted as rejected. */
export function countRejections(middleware: RequestHandler, onReject: () => void): RequestHandler {
  return (req, res, next) => {
    let passed = false;
    res.once("finish", () => {
      if (!passed) onReject();
    });
    void middleware(req, res, (err?: unknown) => {
      passed = true;
      next(err);
    });
  };
}

/** CORS for allowlisted origins only; returns undefined (no CORS headers at all) when the list is empty. */
export function corsForAllowedOrigins(allowedOrigins: readonly string[]): RequestHandler | undefined {
  if (allowedOrigins.length === 0) return undefined;
  return cors({
    origin: [...allowedOrigins],
    exposedHeaders: ["mcp-session-id", "www-authenticate"],
    allowedHeaders: [
      "content-type",
      "accept",
      "authorization",
      "mcp-session-id",
      "mcp-protocol-version",
      // MCP 2026-07-28: the method and the tool, resource or prompt name of the request.
      "mcp-method",
      "mcp-name",
      "last-event-id",
    ],
    maxAge: 600,
  });
}

/**
 * Host validation: explicit allowlist when configured, localhost-only when
 * bound to a loopback interface, otherwise none (the caller logs a warning).
 */
export function hostValidation(bindHost: string, allowedHosts: readonly string[]): RequestHandler | undefined {
  if (allowedHosts.length > 0) return hostHeaderValidation([...allowedHosts]);
  if (isLoopbackHostname(bindHost)) return localhostHostValidation();
  return undefined;
}

/** Identity used for quotas: the token subject when authenticated, otherwise the client address. */
export function clientKey(req: Request): string {
  const subject = authSubject(req.auth);
  if (subject) return `sub:${subject}`;
  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
  // Group IPv6 clients by /64 so a single host cannot rotate addresses.
  if (ip.includes(":") && !ip.startsWith("::ffff:")) return `ip:${ip.split(":").slice(0, 4).join(":")}::/64`;
  return `ip:${ip}`;
}

export interface RateLimiter {
  middleware: RequestHandler;
  /** Number of tracked clients (tests). */
  size: () => number;
}

/** Fixed one-minute window per client key; `limitPerMinute` 0 disables limiting. */
export function createRateLimiter(limitPerMinute: number, onReject?: () => void): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  const windowMs = 60_000;
  const middleware: RequestHandler = (req, res, next) => {
    if (limitPerMinute <= 0) {
      next();
      return;
    }
    // Not the system clock: if that is set back, a window would last until it has caught up.
    const t = performance.now();
    if (windows.size > 10_000) {
      for (const [key, w] of windows) if (t - w.start >= windowMs) windows.delete(key);
    }
    const key = clientKey(req);
    const current = windows.get(key);
    const entry = current && t - current.start < windowMs ? current : { start: t, count: 0 };
    entry.count++;
    windows.set(key, entry);
    if (entry.count > limitPerMinute) {
      const retryAfter = Math.max(1, Math.ceil((entry.start + windowMs - t) / 1000));
      onReject?.();
      jsonRpcError(res, 429, -32000, "Too many requests", { "Retry-After": String(retryAfter) });
      return;
    }
    next();
  };
  return { middleware, size: () => windows.size };
}
