/**
 * tests/characterization/normalize.ts
 *
 * The Phase 0 golden files under __golden__/phase0 are immutable (their
 * SHA-256 digests are listed in the review report). Every intended,
 * client-observable difference introduced later is listed here with its
 * justification and implemented either as a normalization applied to both
 * sides of the comparison, or as an expected record change that is excluded
 * from the equality check and asserted by a dedicated test instead.
 */

export interface JustifiedDifference {
  id: string;
  phase: number;
  justification: string;
  /** Test that asserts the new behaviour. */
  assertedBy: string;
}

export const JUSTIFIED_DIFFERENCES: JustifiedDifference[] = [
  {
    id: "tool-annotations",
    phase: 1,
    justification:
      "S4: every tool now carries MCP annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint). Additive.",
    assertedBy:
      "tests/characterization/catalogue.test.ts (annotations snapshot), tests/security/tool-guardrails.test.ts",
  },
  {
    id: "error-code-prefix",
    phase: 1,
    justification:
      "Error model (ADR 0007): error texts start with a stable [CODE]; argument-validation errors no longer claim to be 'Unexpected error'.",
    assertedBy: "tests/core/errors.test.ts",
  },
  {
    id: "correlation-header",
    phase: 4,
    justification:
      "O1: every SAP request carries X-Correlation-ID (<session reference>.<JSON-RPC request id>) so SAP logs can be joined with the server's logs. Additive header.",
    assertedBy: "tests/observability/telemetry.test.ts",
  },
  {
    id: "prompt-oc-troubleshoot-instance",
    phase: 1,
    justification:
      "N1: the prompt declared a numeric argument although MCP prompt arguments are strings; it failed with -32602 for every client and now renders.",
    assertedBy: "tests/regression/review-findings.test.ts (N1)",
  },
  {
    id: "event-mesh-consume-default",
    phase: 5,
    justification:
      "Owner decision for 2.0.0 (ADR 0003): sap_em_consume_message no longer acknowledges, and so removes, a message by default.",
    assertedBy: "tests/characterization/catalogue.test.ts, tests/security/tool-guardrails.test.ts",
  },
  {
    id: "event-mesh-qos-header",
    phase: 5,
    justification:
      "The REST messaging API requires x-qos for publishing and consuming; it was never sent. Additive header.",
    assertedBy: "tests/domains/EventMesh.test.ts",
  },
  {
    id: "event-mesh-acknowledge-tool",
    phase: 6,
    justification:
      "2.1.0: sap_em_acknowledge_message acknowledges, and so removes, a message consumed earlier by its ID, which the consume default of 2.0.0 left no way to do. Additive tool.",
    assertedBy: "tests/domains/EventMesh.test.ts, tests/security/tool-guardrails.test.ts",
  },
  {
    id: "trace-header",
    phase: 7,
    justification:
      "Every SAP request carries a W3C traceparent, also without a tracing SDK, so a call can be followed from the client through the server's logs to SAP. Additive header.",
    assertedBy: "tests/observability/request-log.test.ts",
  },
  {
    id: "payload-access-default",
    phase: 7,
    justification:
      "Owner decision (ADR 0013): calls that return message bodies, attachments and stored payloads are off unless MCP_ALLOW_PAYLOAD_ACCESS=true. The characterization environment turns it on, so the Phase 0 records still compare; the default is asserted separately.",
    assertedBy: "tests/security/payload-access.test.ts",
  },
  {
    id: "tool-visibility",
    phase: 7,
    justification:
      "Owner decision (ADR 0013): a caller is offered only the tools and actions it may use. The characterization environment has the full profile and no scopes, so its tool list is unchanged; restricted lists are asserted separately.",
    assertedBy: "tests/security/tool-visibility.test.ts",
  },
  {
    id: "diagnostic-tools",
    phase: 7,
    justification:
      "Five read-only diagnostic tools for Cloud Integration return short, structured results instead of raw OData. Additive tools.",
    assertedBy: "tests/domains/CloudIntegrationDiagnostics.test.ts",
  },
  {
    id: "json-schema-dialect",
    phase: 8,
    justification:
      "MCP SDK 2 (ADR 0012): input schemas name JSON Schema 2020-12 in `$schema`, the dialect MCP specifies, instead of draft-07. Every keyword and value of the schemas is unchanged.",
    assertedBy: "tests/characterization/catalogue.test.ts, tests/core/schema.test.ts",
  },
  {
    id: "tool-execution-field",
    phase: 8,
    justification:
      'MCP SDK 2 (ADR 0012): tools/list entries no longer carry `execution: { taskSupport: "forbidden" }`, which SDK 1 added to every tool. Its absence means the same: no tool supports task-augmented calls.',
    assertedBy: "tests/characterization/catalogue.test.ts",
  },
  {
    id: "unknown-tool-protocol-error",
    phase: 8,
    justification:
      "MCP SDK 2 (ADR 0012): a call to a tool the server does not offer is answered with the JSON-RPC error -32602, as the MCP specification asks, instead of an error result. No Phase 0 record calls such a tool.",
    assertedBy: "tests/security/tool-visibility.test.ts, tests/security/tool-guardrails.test.ts",
  },
];

/** Tools added after Phase 0: left out of the golden comparison and asserted by their own tests. */
export const ADDED_TOOLS: Readonly<Record<string, string>> = {
  sap_em_acknowledge_message: "event-mesh-acknowledge-tool",
  sap_cpi_find_messages_by_business_key: "diagnostic-tools",
  sap_cpi_summarize_failures: "diagnostic-tools",
  sap_cpi_get_process_health: "diagnostic-tools",
  sap_cpi_check_expiring_security_material: "diagnostic-tools",
  sap_cpi_get_inbound_access_log: "diagnostic-tools",
};

/** Record ids (tool cases, resource URIs, prompt names) whose Phase 0 record is intentionally different. */
export const EXPECTED_RECORD_CHANGES: Readonly<Record<string, string>> = {
  "oc-troubleshoot-instance": "prompt-oc-troubleshoot-instance",
  "sap_em_consume_message[]#required": "event-mesh-consume-default",
};

/** The `$schema` value of every published input schema ("json-schema-dialect"). */
export const PUBLISHED_DIALECT = "https://json-schema.org/draft/2020-12/schema";

/** An input schema without its dialect declaration ("json-schema-dialect"). */
export function withoutDialect(schema: unknown): Record<string, unknown> {
  const rest = { ...(schema as Record<string, unknown>) };
  delete rest["$schema"];
  return rest;
}

/**
 * tools/list entry without the fields added or dropped after Phase 0 ("tool-annotations",
 * "tool-execution-field"), without the dialect declaration ("json-schema-dialect") and without the
 * parameter changed by "event-mesh-consume-default".
 */
export function normalizeTool(tool: Record<string, unknown>): Record<string, unknown> {
  const rest = structuredClone(tool);
  delete rest["annotations"];
  delete rest["execution"];
  rest["inputSchema"] = withoutDialect(rest["inputSchema"]);
  if (rest["name"] === "sap_em_consume_message") {
    const schema = rest["inputSchema"] as { properties: Record<string, unknown> };
    delete schema.properties["autoAcknowledge"];
  }
  return rest;
}

/** Outbound header names without the "correlation-header", "event-mesh-qos-header" and "trace-header" additions. */
function normalizeHeaderNames(names: string[]): string[] {
  return names.filter((n) => n !== "x-correlation-id" && n !== "x-qos" && n !== "traceparent");
}

/** Result text with the "error-code-prefix" difference removed; applied to golden and current text alike. */
function normalizeResultText(text: string): string {
  return text.replace(/^\[[A-Z_]+\] /, "").replace(/^Unexpected error: /, "");
}

export interface CaseRecord {
  id: string;
  args?: Record<string, unknown>;
  requests: Array<{ method: string; url: string; headers: string[] }>;
  isError?: boolean;
  text?: string;
  protocolError?: string;
}

/** Applies the normalizations to one recorded case (used for golden and current records). */
function normalizeRecord(record: CaseRecord): CaseRecord {
  return {
    ...record,
    requests: record.requests.map((r) => ({ ...r, headers: normalizeHeaderNames(r.headers) })),
    ...(record.text !== undefined ? { text: normalizeResultText(record.text) } : {}),
  };
}

/**
 * Compares current records with the Phase 0 golden: same ids in the same order,
 * equal after normalization, except the listed expected changes.
 */
export function compareWithGolden(
  current: CaseRecord[],
  golden: CaseRecord[],
): { mismatches: string[]; skipped: string[] } {
  const mismatches: string[] = [];
  const skipped: string[] = [];
  if (current.length !== golden.length) mismatches.push(`record count ${current.length} != golden ${golden.length}`);
  golden.forEach((g, i) => {
    const c = current[i];
    if (!c || c.id !== g.id) {
      mismatches.push(`record ${i}: id ${c?.id} != golden ${g.id}`);
      return;
    }
    if (EXPECTED_RECORD_CHANGES[g.id]) {
      skipped.push(g.id);
      return;
    }
    if (JSON.stringify(normalizeRecord(c)) !== JSON.stringify(normalizeRecord(g))) mismatches.push(g.id);
  });
  return { mismatches, skipped };
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
