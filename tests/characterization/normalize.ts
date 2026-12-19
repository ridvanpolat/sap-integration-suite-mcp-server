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
];

/** Tools added after Phase 0: left out of the golden comparison and asserted by their own tests. */
export const ADDED_TOOLS: Readonly<Record<string, string>> = {
  sap_em_acknowledge_message: "event-mesh-acknowledge-tool",
};

/** Record ids (tool cases, resource URIs, prompt names) whose Phase 0 record is intentionally different. */
export const EXPECTED_RECORD_CHANGES: Readonly<Record<string, string>> = {
  "oc-troubleshoot-instance": "prompt-oc-troubleshoot-instance",
  "sap_em_consume_message[]#required": "event-mesh-consume-default",
};

/**
 * tools/list entry without the fields added after Phase 0 ("tool-annotations") and without the
 * parameter changed by "event-mesh-consume-default".
 */
export function normalizeTool(tool: Record<string, unknown>): Record<string, unknown> {
  const rest = structuredClone(tool);
  delete rest["annotations"];
  if (rest["name"] === "sap_em_consume_message") {
    const schema = rest["inputSchema"] as { properties: Record<string, unknown> };
    delete schema.properties["autoAcknowledge"];
  }
  return rest;
}

/** Outbound header names without the "correlation-header" and "event-mesh-qos-header" additions. */
function normalizeHeaderNames(names: string[]): string[] {
  return names.filter((n) => n !== "x-correlation-id" && n !== "x-qos");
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
