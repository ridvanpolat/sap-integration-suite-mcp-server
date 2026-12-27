/**
 * src/app.ts
 *
 * Builds a configured, un-connected McpServer for one session from a runtime
 * (src/runtime.ts): the configured domains' tools, resources and prompts, and
 * the opt-in export tool. Importing this module has no side effects.
 */

import { McpServer, type Transport } from "@modelcontextprotocol/server";
import { loadEnvConfig, type EnvConfig } from "./config/env.js";
import { registerActiveDomains, toolsToPlan } from "./core/registry.js";
import { EXPORT_TOOL_NAME, registerExportTool } from "./core/export.js";
import { registerPlanTool } from "./core/change-plan/plan-tool.js";
import { DEFAULT_SCOPES, type ScopeNames } from "./core/access.js";
import { assertToolsExist } from "./core/allowed-tools.js";
import type { ApprovalGate } from "./core/approval/gate.js";
import type { AgentAudit } from "./core/agent-audit/agent-audit.js";
import { auditUnofferedCalls, recordUnreachableCalls } from "./core/refused-calls.js";
import type { ToolPolicy } from "./core/tools.js";
import { Bulkhead } from "./core/http/resilience.js";
import { createRuntime, toolTelemetry, type Runtime } from "./runtime.js";
import {
  createLogger as createStructuredLogger,
  legacyLogFunction,
  sanitizeLogValue,
  sdkDiagnostics,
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

/** Whoever only observes a message must never affect how it is handled, nor what another one writes about it. */
function observe(write: () => void): void {
  try {
    write();
  } catch {
    // There is nobody to tell.
  }
}

/**
 * McpServer that also records calls to tools and actions it does not offer to its caller. The
 * protocol layer refuses such a call before any tool code runs; the record keeps it auditable.
 */
class SapMcpServer extends McpServer {
  /** Called once the server is attached to a transport. */
  onConnected?: () => void;
  agentAudit?: AgentAudit;
  /** Names the calls of a transport without a session. */
  fallbackSessionId?: string;

  override async connect(transport: Transport): Promise<void> {
    // A handler set before connect() is called by the protocol layer for every incoming message.
    const previous = transport.onmessage;
    transport.onmessage = (message, extra) => {
      previous?.(message, extra);
      const { authInfo } = extra ?? {};
      const { sessionId } = transport;
      const { agentAudit, fallbackSessionId } = this;
      observe(() => auditUnofferedCalls(this, message, authInfo, sessionId));
      if (!agentAudit) return;
      observe(() => recordUnreachableCalls(this, agentAudit, message, { authInfo, sessionId, fallbackSessionId }));
    };
    await super.connect(transport);
    this.onConnected?.();
  }
}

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
  /** Scopes of the caller the server is built for; they shape the tool list (MCP_TOOL_VISIBILITY). */
  grantedScopes?: readonly string[];
  /** Called once the server is attached to a transport. */
  onConnected?: (server: McpServer) => void;
}

/** Builds the per-server tool policy from configuration and transport options. */
export function buildToolPolicy(
  config: EnvConfig,
  options: Pick<CreateServerOptions, "enforceScopes" | "scopes" | "sessionId" | "grantedScopes"> & {
    readonly approval?: ApprovalGate | undefined;
  } = {},
): ToolPolicy {
  if (config.approval.mode !== "off" && !options.approval) {
    throw new Error("MCP_APPROVAL asks for approvals, and nothing here can check them");
  }
  return {
    profile: config.toolProfile,
    enforceScopes: options.enforceScopes ?? false,
    scopes: options.scopes ?? DEFAULT_SCOPES,
    redactSecrets: config.redactSecrets,
    payloadAccess: config.payloadAccess,
    content: config.content,
    visibility: config.toolVisibility,
    allowedTools: config.allowedTools,
    grantedScopes: options.grantedScopes,
    maxResultBytes: config.maxResultBytes,
    structuredResults: config.structuredResults,
    source: config.deployment,
    approval: options.approval,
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
 * Rejects when MCP_ALLOWED_TOOLS names a tool that doesn't exist.
 */
export async function createServer(options: CreateServerOptions = {}): Promise<McpServer> {
  const runtime = options.runtime ?? createRuntime(options.config ?? loadEnvConfig());
  const config = runtime.config;
  await assertToolsExist(config);

  const server = new SapMcpServer(
    { name: options.name ?? "sap-integration-suite", version: options.version ?? packageVersion() },
    { capabilities: { logging: {} }, logger: sdkDiagnostics(runtime.logger) },
  );
  const onConnected = options.onConnected;
  if (onConnected) server.onConnected = () => onConnected(server);
  server.agentAudit = runtime.agentAudit;
  server.fallbackSessionId = options.sessionId;
  const lifecycle = legacyLogFunction(createSessionLogger(server, runtime.logger), "server.lifecycle");
  // A server built for a single request (stateless and 2026-07-28 HTTP) would repeat its
  // registration lines with every request: they are written at debug level instead.
  const perRequest = options.sessionId !== undefined;
  const log: LegacyLogger = (level, message) => lifecycle(perRequest && level === "info" ? "debug" : level, message);

  if (runtime.domains.length === 0) {
    log("warn", "No SAP domains are configured. Set at least one SAP_*_URL variable in your .env file.");
  }

  const policy = buildToolPolicy(config, { ...options, approval: runtime.approval });
  await registerActiveDomains(server, runtime, policy, log);
  registerPlanTool(server, await toolsToPlan(runtime), { policy, config, telemetry: toolTelemetry(runtime) });
  if (config.toolProfile === "read-only") {
    log("info", "Tool profile: read-only (write and destructive tool calls are rejected)");
  }
  if (config.approval.mode !== "off") log("info", `Approvals: every change needs one (${config.approval.mode})`);
  if (config.allowedTools) log("info", `Tools: only the ${config.allowedTools.size} in MCP_ALLOWED_TOOLS`);

  if (config.exportTool.enabled && runtime.domains.length > 0) {
    const registered = registerExportTool(
      server,
      config,
      runtime.domains.map((d) => d.entry.key),
      log,
      {
        policy,
        telemetry: toolTelemetry(runtime),
        clientFactory: (key) => {
          const domain = runtime.domain(key);
          if (!domain) throw new Error(`Domain "${key}" is not configured`);
          return domain.client;
        },
      },
    );
    if (registered) log("info", `Registered ${EXPORT_TOOL_NAME} (read-only export tool for automated pipelines)`);
  }

  return server;
}
