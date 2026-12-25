/**
 * src/runtime.ts
 *
 * Composition root (docs/adr/0001): builds the process-level objects once per
 * process — structured logger, audit sink, metrics, lifecycle state and one
 * API client (token cache, CSRF state, circuit breaker, bulkhead) per
 * configured domain. Per-session MCP servers are created from a runtime by
 * `createServer()` in src/app.ts. Nothing here runs on import.
 */

import { getActiveDomains, type EnvConfig } from "./config/env.js";
import { manifestEntry, type DomainEntry, type DomainKey } from "./core/domains.js";
import { createDomainApiClient, type ClientTelemetry, type SapApiClient } from "./core/apiClient.js";
import type { FetchLike } from "./core/http/transport.js";
import { createLogger, legacyLogFunction, type LogFields, type Logger } from "./core/logger.js";
import { createMetrics, serverMetrics, type MetricsRegistry, type ServerMetrics } from "./core/metrics.js";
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
  readonly logger: Logger;
  /** Audit records for write and destructive calls; never filtered by LOG_LEVEL. */
  readonly audit: (fields: LogFields) => void;
  readonly metrics: MetricsRegistry;
  readonly instruments: ServerMetrics;
  readonly lifecycle: Lifecycle;
}

export interface RuntimeOptions {
  /** Structured logger (default: JSON lines on stderr at LOG_LEVEL). */
  readonly logger?: Logger;
  /** Audit sink (default: JSON lines on stderr, always enabled). */
  readonly auditLogger?: Logger;
  /** Force metrics on or off (default: on when MCP_METRICS_PORT is configured). */
  readonly metrics?: boolean;
  /** fetch implementation for every domain client (tests, custom dispatchers). */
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

export function createRuntime(config: EnvConfig, options: RuntimeOptions = {}): Runtime {
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const auditLogger = options.auditLogger ?? createLogger({ level: "debug" });
  const metrics = createMetrics(options.metrics ?? config.metrics.port !== undefined);
  const instruments = serverMetrics(metrics);
  const { customer = "", tenant = "", landscape = "" } = config.deployment;
  instruments.info.set({ version: packageVersion(), customer, tenant, landscape }, 1);

  const domains: DomainRuntime[] = getActiveDomains(config).map((key) => {
    const domainLogger = logger.child({ domain: key });
    return {
      entry: manifestEntry(key),
      client:
        options.clients?.[key] ??
        createDomainApiClient(key, config, legacyLogFunction(domainLogger, "sap.http"), {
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
    logger,
    audit: (fields) => auditLogger.info("audit", fields),
    metrics,
    instruments,
    lifecycle: { draining: false, inFlight: 0 },
  };
}
