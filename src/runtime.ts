/**
 * src/runtime.ts
 *
 * Composition root (docs/adr/0001): builds the process-level objects once per
 * process — structured logger, audit sinks, metrics, lifecycle state and one
 * API client (token cache, CSRF state, circuit breaker, bulkhead) per
 * configured domain. Per-session MCP servers are created from a runtime by
 * `createServer()` in src/app.ts. Nothing here runs on import.
 */

import { getActiveDomains, type EnvConfig } from "./config/env.js";
import { createApprovalGate, type ApprovalGate, type InboundAccess } from "./core/approval/gate.js";
import { AgentAudit } from "./core/agent-audit/agent-audit.js";
import { auditOutput, type AuditOutput } from "./core/agent-audit/output.js";
import { auditSettings, type ClientIdOf, type Inbound } from "./core/agent-audit/settings.js";
import { loadCredentials, type ServiceCredentials } from "./core/credentials/service.js";
import { manifestEntry, type DomainEntry, type DomainKey } from "./core/domains.js";
import { createDomainApiClient, type ClientTelemetry, type SapApiClient } from "./core/apiClient.js";
import type { FetchLike } from "./core/http/transport.js";
import { createLogger, legacyLogFunction, type LogFields, type Logger } from "./core/logger.js";
import { createMetrics, serverMetrics, type MetricsRegistry, type ServerMetrics } from "./core/metrics.js";
import type { ToolTelemetry } from "./core/tools.js";
import { packageVersion } from "./version.js";

export interface DomainRuntime {
  readonly entry: DomainEntry;
  readonly client: SapApiClient;
  /** True while the domain's module could not be loaded or registered; readiness reports it. */
  registrationFailed?: boolean;
}

/** Process lifecycle shared by transports, readiness and graceful shutdown. */
export interface Lifecycle {
  /** True once shutdown started: readiness fails and new sessions are refused. */
  draining: boolean;
  /** Tool calls currently executing. */
  inFlight: number;
}

export interface Runtime {
  readonly config: EnvConfig;
  /** Configured domains in manifest order. */
  readonly domains: readonly DomainRuntime[];
  domain(key: DomainKey): DomainRuntime | undefined;
  /** How each configured service is signed in to; they can change while the server runs. */
  readonly credentials: ReadonlyMap<DomainKey, ServiceCredentials>;
  readonly logger: Logger;
  /** The `audit` event for write and destructive calls; never filtered by LOG_LEVEL. */
  readonly audit: (fields: LogFields) => void;
  /** The records of every agent call (docs/adr/0017); undefined without MCP_AUDIT_OUTPUT. */
  readonly agentAudit?: AgentAudit;
  /** Lets a change through only with an approval (docs/adr/0021); undefined with MCP_APPROVAL=off. */
  readonly approval?: ApprovalGate | undefined;
  readonly metrics: MetricsRegistry;
  readonly instruments: ServerMetrics;
  readonly lifecycle: Lifecycle;
}

export interface RuntimeOptions {
  /** Structured logger (default: JSON lines on stderr at LOG_LEVEL). */
  readonly logger?: Logger;
  /** Sink of the `audit` event (default: JSON lines on stderr, always enabled). */
  readonly auditLogger?: Logger;
  /** Takes the audit records of agent calls instead of what MCP_AUDIT_OUTPUT names. */
  readonly auditOutput?: AuditOutput;
  /** How clients reach the process (default: STDIO, where nobody signs in). MCP_APPROVAL depends on it. */
  readonly inbound?: InboundAccess;
  /** Force metrics on or off (default: on when MCP_METRICS_PORT is configured). */
  readonly metrics?: boolean;
  /** fetch implementation for every domain client (tests, custom dispatchers). Token requests with a certificate don't use it. */
  readonly fetch?: FetchLike;
  /** Pre-built clients, e.g. fakes in tests. */
  readonly clients?: Partial<Record<DomainKey, SapApiClient>>;
}

const CIRCUIT_VALUE = { closed: 0, half_open: 1, open: 2 } as const;

function clientTelemetry(key: DomainKey, instruments: ServerMetrics, logger: Logger): ClientTelemetry {
  return {
    onAttempt: ({ method, outcome, durationMs, path, attempt, log }) => {
      const status = typeof outcome === "number" ? `${Math.floor(outcome / 100)}xx` : outcome;
      instruments.upstreamRequests.inc({ domain: key, method, status });
      instruments.upstreamDuration.observe({ domain: key, method }, durationMs / 1000);
      // One record per SAP request, with the caller and the correlation and trace ids of its tool call.
      const failed = typeof outcome === "number" ? outcome >= 500 : outcome !== "cancelled";
      logger[failed ? "warn" : "info"]("sap.request", { ...log, method, path, status: outcome, attempt, durationMs });
    },
    onRetry: (reason) => instruments.upstreamRetries.inc({ domain: key, reason }),
    onRateLimit: (event) => {
      instruments.rateLimit.inc({ domain: key, event });
      if (event === "paused") logger.warn("sap.rate_limit", { state: "paused" });
    },
    onCircuitStateChange: (state) => {
      instruments.circuitState.set({ domain: key }, CIRCUIT_VALUE[state]);
      logger.warn("sap.circuit", { domain: key, state });
    },
    onTokenRefresh: (outcome) => instruments.tokenRefresh.inc({ domain: key, outcome }),
    onCsrfRefresh: (outcome) => instruments.csrfRefresh.inc({ domain: key, outcome }),
  };
}

/** The client of the token in use. Without a token, the one that would ask for it. */
const clientIdOf =
  ({ credentials, domains }: Pick<Runtime, "credentials" | "domains">): ClientIdOf =>
  (service) =>
    domains.find(({ entry }) => entry.key === service)?.client.clientId ??
    credentials.get(service as DomainKey)?.clientId();

/** Throws when a file can't be used: the server must not start with half of its credentials. */
function readCredentials(config: EnvConfig, instruments: ServerMetrics, logger: Logger): Runtime["credentials"] {
  const showExpiry = (domain: DomainKey) => {
    const ends = credentials.get(domain)?.certificate()?.validTo;
    if (ends) instruments.certificateExpiry.set({ domain }, ends.getTime() / 1000);
  };
  const credentials = loadCredentials(config, (domain) => (state, message) => {
    logger[state === "replaced" ? "info" : "warn"]("sap.credentials", { domain, state, message });
    showExpiry(domain);
  });
  for (const key of credentials.keys()) showExpiry(key);
  return credentials;
}

function createAgentAudit(
  config: EnvConfig,
  signsInAs: ClientIdOf,
  output: AuditOutput | undefined,
  instruments: ServerMetrics,
  logger: Logger,
): AgentAudit | undefined {
  const { auditOutput: target, deployment } = config;
  if (target === undefined) return undefined;
  // From the start, because Prometheus sees no increase in a series that begins above zero.
  for (const result of ["written", "lost"]) instruments.auditRecords.inc({ result }, 0);
  return new AgentAudit({
    output: output ?? auditOutput(target),
    source: deployment,
    clientIdOf: signsInAs,
    report: {
      record: (result) => instruments.auditRecords.inc({ result }),
      state: (state, { lost, error }) => {
        const message = error instanceof Error ? error.message : undefined;
        logger[state === "failing" ? "error" : "warn"]("audit.output", { state, lost, message });
      },
    },
  });
}

export function createRuntime(config: EnvConfig, options: RuntimeOptions = {}): Runtime {
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const auditLogger = options.auditLogger ?? createLogger({ level: "debug" });
  const metrics = createMetrics(options.metrics ?? config.metrics.port !== undefined);
  const instruments = serverMetrics(metrics);
  const { customer = "", tenant = "", landscape = "" } = config.deployment;
  instruments.info.set({ version: packageVersion(), customer, tenant, landscape }, 1);

  const credentials = readCredentials(config, instruments, logger);

  const domains: DomainRuntime[] = getActiveDomains(config).map((key) => {
    const domainLogger = logger.child({ domain: key });
    return {
      entry: manifestEntry(key),
      client:
        options.clients?.[key] ??
        createDomainApiClient(key, config, legacyLogFunction(domainLogger, "sap.http"), {
          auth: credentials.get(key)?.auth,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          telemetry: clientTelemetry(key, instruments, domainLogger),
        }),
    };
  });
  const byKey = new Map<DomainKey, DomainRuntime>(domains.map((d) => [d.entry.key, d]));
  return {
    config,
    domains,
    domain: (key) => byKey.get(key),
    credentials,
    logger,
    audit: (fields) => auditLogger.info("audit", fields),
    agentAudit: createAgentAudit(
      config,
      clientIdOf({ credentials, domains }),
      options.auditOutput,
      instruments,
      logger,
    ),
    approval: createApprovalGate(config, options.inbound ?? { transport: "stdio" }, logger),
    metrics,
    instruments,
    lifecycle: { draining: false, inFlight: 0 },
  };
}

/** The sinks that the tool pipeline of every server of this process writes to. */
export function toolTelemetry(runtime: Runtime): ToolTelemetry {
  const { logger, instruments: metrics, audit, agentAudit, lifecycle } = runtime;
  return { logger, metrics, audit, agentAudit, lifecycle };
}

/**
 * Writes the first audit record, if the deployment keeps them. Call it before the first client is
 * served. Rejects when the record can't be written: without its audit records the server must not start.
 */
export async function startAudit(runtime: Runtime, inbound: Inbound): Promise<void> {
  try {
    await runtime.agentAudit?.start(auditSettings(runtime.config, clientIdOf(runtime), inbound));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The audit records can't be written to MCP_AUDIT_OUTPUT: ${reason}`, { cause: error });
  }
}
