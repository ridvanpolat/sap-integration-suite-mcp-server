/**
 * src/core/metrics.ts
 *
 * Minimal Prometheus registry (text exposition format 0.0.4): counters,
 * gauges and histograms with fixed label names. Label values come from
 * bounded sets (tool names, domain keys, outcomes, error codes, methods,
 * status classes) and from the settings that name the deployment.
 * `createMetrics(false)` returns a no-op registry, so telemetry costs
 * nothing unless MCP_METRICS_PORT is configured.
 */

type Labels = Readonly<Record<string, string>>;

export interface Counter {
  inc(labels?: Labels, value?: number): void;
}
export interface Gauge {
  set(labels: Labels, value: number): void;
  inc(labels?: Labels, value?: number): void;
  dec(labels?: Labels, value?: number): void;
}
export interface Histogram {
  observe(labels: Labels, value: number): void;
}

export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function labelKey(names: readonly string[], labels: Labels): string {
  return names.map((n) => `${n}="${escapeLabel(labels[n] ?? "")}"`).join(",");
}

interface Series {
  readonly type: "counter" | "gauge" | "histogram";
  readonly help: string;
  readonly labelNames: readonly string[];
  readonly values: Map<string, number>;
  readonly buckets?: readonly number[];
  readonly histograms?: Map<string, { counts: number[]; sum: number; count: number }>;
}

export interface MetricsRegistry {
  readonly enabled: boolean;
  counter(name: string, help: string, labelNames?: readonly string[]): Counter;
  gauge(name: string, help: string, labelNames?: readonly string[]): Gauge;
  histogram(name: string, help: string, labelNames?: readonly string[], buckets?: readonly number[]): Histogram;
  /** Prometheus text exposition, including process metrics. */
  render(): string;
}

const NOOP = { inc: () => undefined, set: () => undefined, dec: () => undefined, observe: () => undefined };

function noopRegistry(): MetricsRegistry {
  return { enabled: false, counter: () => NOOP, gauge: () => NOOP, histogram: () => NOOP, render: () => "" };
}

function liveRegistry(): MetricsRegistry {
  const series = new Map<string, Series>();
  const define = (name: string, s: Series): Series => {
    const existing = series.get(name);
    if (existing) return existing;
    series.set(name, s);
    return s;
  };

  return {
    enabled: true,
    counter(name, help, labelNames = []) {
      const s = define(name, { type: "counter", help, labelNames, values: new Map() });
      return {
        inc: (labels = {}, value = 1) => {
          const k = labelKey(s.labelNames, labels);
          s.values.set(k, (s.values.get(k) ?? 0) + value);
        },
      };
    },
    gauge(name, help, labelNames = []) {
      const s = define(name, { type: "gauge", help, labelNames, values: new Map() });
      const add = (labels: Labels, delta: number) => {
        const k = labelKey(s.labelNames, labels);
        s.values.set(k, (s.values.get(k) ?? 0) + delta);
      };
      return {
        set: (labels, value) => s.values.set(labelKey(s.labelNames, labels), value),
        inc: (labels = {}, value = 1) => add(labels, value),
        dec: (labels = {}, value = 1) => add(labels, -value),
      };
    },
    histogram(name, help, labelNames = [], buckets = DURATION_BUCKETS) {
      const s = define(name, {
        type: "histogram",
        help,
        labelNames,
        values: new Map(),
        buckets,
        histograms: new Map(),
      });
      return {
        observe: (labels, value) => {
          const k = labelKey(s.labelNames, labels);
          const h = s.histograms?.get(k) ?? {
            counts: new Array<number>((s.buckets ?? []).length).fill(0),
            sum: 0,
            count: 0,
          };
          (s.buckets ?? []).forEach((bound, i) => {
            if (value <= bound) h.counts[i] = (h.counts[i] ?? 0) + 1;
          });
          h.sum += value;
          h.count++;
          s.histograms?.set(k, h);
        },
      };
    },
    render() {
      const lines: string[] = [];
      for (const [name, s] of series) {
        lines.push(`# HELP ${name} ${s.help}`, `# TYPE ${name} ${s.type}`);
        if (s.type === "histogram") {
          for (const [k, h] of s.histograms ?? []) {
            const sep = k ? "," : "";
            (s.buckets ?? []).forEach((bound, i) =>
              lines.push(`${name}_bucket{${k}${sep}le="${bound}"} ${h.counts[i] ?? 0}`),
            );
            lines.push(
              `${name}_bucket{${k}${sep}le="+Inf"} ${h.count}`,
              `${name}_sum${k ? `{${k}}` : ""} ${h.sum}`,
              `${name}_count${k ? `{${k}}` : ""} ${h.count}`,
            );
          }
        } else {
          for (const [k, v] of s.values) lines.push(`${name}${k ? `{${k}}` : ""} ${v}`);
        }
      }
      const mem = process.memoryUsage();
      const cpu = process.cpuUsage();
      lines.push(
        "# HELP process_resident_memory_bytes Resident memory size in bytes.",
        "# TYPE process_resident_memory_bytes gauge",
        `process_resident_memory_bytes ${mem.rss}`,
        "# HELP nodejs_heap_used_bytes V8 heap used in bytes.",
        "# TYPE nodejs_heap_used_bytes gauge",
        `nodejs_heap_used_bytes ${mem.heapUsed}`,
        "# HELP process_cpu_seconds_total Total user and system CPU time in seconds.",
        "# TYPE process_cpu_seconds_total counter",
        `process_cpu_seconds_total ${(cpu.user + cpu.system) / 1e6}`,
      );
      return `${lines.join("\n")}\n`;
    },
  };
}

export function createMetrics(enabled: boolean): MetricsRegistry {
  return enabled ? liveRegistry() : noopRegistry();
}

/** The metric families used by the server (one place for names, help texts and labels). */
export function serverMetrics(registry: MetricsRegistry) {
  return {
    info: registry.gauge(
      "mcp_server_info",
      "Version of the server and names of its deployment; the value is always 1.",
      ["version", "customer", "tenant", "landscape"],
    ),
    toolCalls: registry.counter("mcp_tool_calls_total", "Tool calls by outcome (success, error, denied).", [
      "tool",
      "domain",
      "outcome",
    ]),
    toolErrors: registry.counter("mcp_tool_errors_total", "Tool error results by stable error code.", [
      "tool",
      "domain",
      "code",
    ]),
    toolDuration: registry.histogram("mcp_tool_call_duration_seconds", "Tool call duration in seconds.", [
      "tool",
      "domain",
    ]),
    upstreamRequests: registry.counter(
      "sap_upstream_requests_total",
      "SAP request attempts by status class or failure kind.",
      ["domain", "method", "status"],
    ),
    upstreamDuration: registry.histogram(
      "sap_upstream_request_duration_seconds",
      "SAP request attempt duration in seconds.",
      ["domain", "method"],
    ),
    upstreamRetries: registry.counter("sap_upstream_retries_total", "Retried SAP requests by reason.", [
      "domain",
      "reason",
    ]),
    rateLimit: registry.counter(
      "sap_rate_limit_events_total",
      "Request rate limit events per domain: delayed, rejected, or paused after a 429 from SAP.",
      ["domain", "event"],
    ),
    tokenRefresh: registry.counter("sap_oauth_token_refresh_total", "OAuth2 token requests by outcome.", [
      "domain",
      "outcome",
    ]),
    certificateExpiry: registry.gauge(
      "sap_client_certificate_expiry_timestamp_seconds",
      "End of the client certificate in use (SAP_<SERVICE>_CLIENT_CERT_FILE), in seconds since 1970.",
      ["domain"],
    ),
    csrfRefresh: registry.counter("sap_csrf_token_refresh_total", "CSRF handshakes by outcome.", ["domain", "outcome"]),
    circuitState: registry.gauge("sap_circuit_state", "Circuit state per domain: 0 closed, 1 half-open, 2 open.", [
      "domain",
    ]),
    sessionsActive: registry.gauge("mcp_sessions_active", "Open MCP sessions.", ["transport"]),
    sessionsCreated: registry.counter("mcp_sessions_created_total", "Created MCP sessions.", ["transport"]),
    sessionsEvicted: registry.counter("mcp_sessions_evicted_total", "Sessions closed by the server.", [
      "transport",
      "reason",
    ]),
    auditRecords: registry.counter(
      "mcp_audit_records_total",
      "Audit records of agent calls (MCP_AUDIT_OUTPUT) by result: written or lost.",
      ["result"],
    ),
    httpRejections: registry.counter("mcp_http_rejections_total", "HTTP requests rejected before reaching MCP.", [
      "reason",
    ]),
  };
}

export type ServerMetrics = ReturnType<typeof serverMetrics>;
