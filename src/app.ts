/**
 * src/app.ts
 *
 * Builds a configured, un-connected McpServer for one session from a runtime
 * (src/runtime.ts): the configured domains' tools, resources and prompts, and
 * the opt-in export tool. Importing this module has no side effects.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadEnvConfig, type EnvConfig } from "./config/env.js";
import { registerActiveDomains } from "./core/registry.js";
import { EXPORT_TOOL_NAME, registerExportTool } from "./core/export.js";
import { DEFAULT_SCOPES, type ScopeNames } from "./core/access.js";
import type { ToolPolicy } from "./core/tools.js";
import { Bulkhead } from "./core/http/resilience.js";
import { createRuntime, type Runtime } from "./runtime.js";
import {
  createLogger as createStructuredLogger,
  legacyLogFunction,
  sanitizeLogValue,
  type LogFields,
  type Logger,
  type LogLevel,
} from "./core/logger.js";
import type { Logger as LegacyLoggerType } from "./core/http/types.js";
import { packageVersion } from "./version.js";

// ---------------------------------------------------------------------------
// Session logging
// ---------------------------------------------------------------------------
export type { LogLevel };

/** `(level, message)` logging function for components that log plain strings. */
export type LegacyLogger = LegacyLoggerType;

/**
 * Per-session logger: every record goes to the base logger (JSON on stderr).
 * Lifecycle events (`server.*`) and warnings are also forwarded to the MCP
 * client through `notifications/message` while connected — best effort, as
 * MCP Logging is deprecated in the 2026-07-28 revision. Tool-call records and
 * audit records are never forwarded.
 */
export function createSessionLogger(server: McpServer, base: Logger): Logger {
  const forward = (level: LogLevel, event: string, fields: LogFields | undefined) => {
    if (!server.isConnected() || (level !== "warn" && level !== "error" && !event.startsWith("server."))) return;
    server.server
      .sendLoggingMessage({
        level: level === "warn" ? "warning" : level,
        logger: "sap-integration-suite",
        data: sanitizeLogValue({ event, ...fields }),
      })
      .catch(() => undefined);
  };
  const wrap = (logger: Logger): Logger => {
    const emit = (level: LogLevel) => (event: string, fields?: LogFields) => {
      logger[level](event, fields);
      if (logger.isEnabled(level)) forward(level, event, fields);
    };
    return {
      debug: emit("debug"),
      info: emit("info"),
      warn: emit("warn"),
      error: emit("error"),
      child: (b) => wrap(logger.child(b)),
      isEnabled: (level) => logger.isEnabled(level),
    };
  };
  return wrap(base);
}

/**
 * Compatibility helper: a `(level, message)` function writing structured
 * `server.log` records (stderr, plus MCP forwarding when connected).
 */
export function createLogger(
  server: McpServer,
  base: Logger = createStructuredLogger({ level: "debug" }),
): LegacyLogger {
  const logger = createSessionLogger(server, base);
  return (level, message) => logger[level]("server.log", { message });
}

// ---------------------------------------------------------------------------
// Server Factory
// ---------------------------------------------------------------------------
export interface CreateServerOptions {
  /** Process-level runtime; created from `config` (or the environment) when absent. */
  runtime?: Runtime;
  /** Configuration used when no runtime is passed. */
  config?: EnvConfig;
  name?: string;
  version?: string;
  /** Enforce the caller's token scopes per tool call (authenticated HTTP sessions). */
  enforceScopes?: boolean;
  /** Scope names for read, write and destructive calls. */
  scopes?: ScopeNames;
  /** Identifier of a request served without a transport session (stateless HTTP). */
  sessionId?: string;
}

/** Builds the per-server tool policy from configuration and transport options. */
export function buildToolPolicy(
  config: EnvConfig,
  options: Pick<CreateServerOptions, "enforceScopes" | "scopes" | "sessionId"> = {},
): ToolPolicy {
  return {
    profile: config.toolProfile,
    enforceScopes: options.enforceScopes ?? false,
    scopes: options.scopes ?? DEFAULT_SCOPES,
    redactSecrets: config.redactSecrets,
    maxResultBytes: config.maxResultBytes,
    // One limiter per server instance, i.e. per MCP session.
    concurrency:
      config.maxConcurrentToolCalls > 0
        ? new Bulkhead(config.maxConcurrentToolCalls, 4 * config.maxConcurrentToolCalls)
        : undefined,
    sessionId: options.sessionId,
  };
}

/**
 * Creates a configured, un-connected McpServer for one session. Domains are
 * registered from the runtime; a domain that fails to register is skipped.
 */
export async function createServer(options: CreateServerOptions = {}): Promise<McpServer> {
  const runtime = options.runtime ?? createRuntime(options.config ?? loadEnvConfig());
  const config = runtime.config;

  const server = new McpServer(
    { name: options.name ?? "sap-integration-suite", version: options.version ?? packageVersion() },
    { capabilities: { logging: {} } },
  );
  const log = legacyLogFunction(createSessionLogger(server, runtime.logger), "server.lifecycle");

  if (runtime.domains.length === 0) {
    log("warn", "No SAP domains are configured. Set at least one SAP_*_URL variable in your .env file.");
  }

  const policy = buildToolPolicy(config, options);
  await registerActiveDomains(server, runtime, policy, log);
  if (config.toolProfile === "read-only") {
    log("info", "Tool profile: read-only (write and destructive tool calls are rejected)");
  }

  if (config.exportTool.enabled && runtime.domains.length > 0) {
    registerExportTool(
      server,
      config,
      runtime.domains.map((d) => d.entry.key),
      log,
      {
        policy,
        telemetry: {
          logger: runtime.logger,
          metrics: runtime.instruments,
          audit: runtime.audit,
          lifecycle: runtime.lifecycle,
        },
        clientFactory: (key) => {
          const domain = runtime.domain(key);
          if (!domain) throw new Error(`Domain "${key}" is not configured`);
          return domain.client;
        },
      },
    );
    log("info", `Registered ${EXPORT_TOOL_NAME} (read-only export tool for automated pipelines)`);
  }

  return server;
}
