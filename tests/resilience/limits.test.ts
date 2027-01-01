/**
 * tests/resilience/limits.test.ts
 *
 * R5: both forms of a result are capped in bytes (MCP_MAX_RESULT_BYTES), and what is left is valid JSON (ADR 0016).
 * R3: concurrent tool calls per session are bounded (MCP_MAX_CONCURRENT_TOOL_CALLS).
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  connectHarness,
  CHARACTERIZATION_ENV,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { sapMessageLog } from "../support/sap-message-log.js";
import { closed, problemsOf } from "../support/structured-results.js";
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { structuredResult, type StructuredData } from "../../src/core/results.js";
import {
  accessLogEntries,
  accessLogFiles,
  accessLogOutput,
} from "../../src/domains/CloudIntegration/tools/access-log-output.js";
import * as output from "../../src/domains/CloudIntegration/tools/diagnostics-output.js";
import { DEFAULT_TOOL_POLICY, defineTool, runToolCall } from "../../src/core/tools.js";
import { Bulkhead } from "../../src/core/http/resilience.js";
import type { SapApiClient } from "../../src/core/apiClient.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("R5: result byte cap", () => {
  it("truncates a large result and explains how to narrow it", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_MAX_RESULT_BYTES: "4096" });
    h.recorder.respondWith(() => Response.json({ d: { Id: "P1", Description: "x".repeat(50_000) } }));
    const result = await h.client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "get", packageId: "P1" },
    });
    const text = textOf(result);
    expect(result.isError).toBe(false);
    expect(text).toContain("[Note: Result truncated at 4096 bytes");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(4096 + 300);
  });

  it("leaves results under the cap untouched", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_MAX_RESULT_BYTES: "4096" });
    h.recorder.respondWith(() => Response.json({ d: { Id: "P1" } }));
    const result = await h.client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "get", packageId: "P1" },
    });
    expect(textOf(result)).toBe(JSON.stringify({ Id: "P1" }, null, 2));
  });

  const NOTE = /\n\n\[Note: [^\]]*\]/;
  const jsonOf = (text: string) => JSON.parse(text.slice(0, NOTE.exec(text)?.index)) as unknown;

  it("cuts a list between two entries in both forms, and says so in each", async () => {
    h = await connectHarness({
      ...CHARACTERIZATION_ENV,
      MCP_MAX_RESULT_BYTES: "4096",
      MCP_STRUCTURED_RESULTS: "all",
    });
    const rows = Array.from({ length: 40 }, (_, i) => ({ Id: `P${i}`, Name: "ä".repeat(100) }));
    h.recorder.respondWith(() => Response.json({ d: { results: rows } }));
    const result = await h.client.callTool({
      name: "sap_cpi_query_entities",
      arguments: { entity: "IntegrationPackages", skip: 100 },
    });

    const text = textOf(result);
    const shown = jsonOf(text) as unknown[];
    expect(shown).toEqual(rows.slice(0, shown.length));
    expect(shown.length).toBeGreaterThan(10);
    expect(text).toContain(
      `[Note: Result truncated at 4096 bytes (MCP_MAX_RESULT_BYTES), with the first ${shown.length} of 40 entries. Narrow the request`,
    );

    const structured = result.structuredContent as { items: Array<{ untrusted: unknown }>; page: unknown };
    const returned = structured.items.length;
    expect(Buffer.byteLength(JSON.stringify(structured), "utf8")).toBeLessThanOrEqual(4096);
    expect(structured.items.map((item) => item.untrusted)).toEqual(rows.slice(0, returned));
    expect(returned).toBeGreaterThan(10);
    // The next page starts at the first entry that is missing.
    expect(structured.page).toEqual({ truncated: true, returned, next: { skip: 100 + returned } });
  });

  it("stays within every limit, wherever the cut falls", () => {
    const source = { customer: "acme", landscape: "prod" } as const;
    const items = Array.from({ length: 60 }, (_, i) => ({ untrusted: { Id: `P${i}`, Name: "n".repeat(i % 7) } }));
    for (const truncated of [false, true]) {
      const returned = new Set<number>();
      for (let maxBytes = 1024; maxBytes < 1200; maxBytes++) {
        const frame = { source, maxBytes, declared: false, skip: 100 };
        const result = structuredResult({ items, truncated, total: 1000 }, frame) as { page: { returned: number } };
        expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(maxBytes);
        returned.add(result.page.returned);
      }
      // The cut moved from entry to entry.
      expect(returned.size).toBeGreaterThan(3);
    }
  });

  it("shortens the texts of one thing, and marks it as shortened", async () => {
    h = await connectHarness({
      ...CHARACTERIZATION_ENV,
      MCP_MAX_RESULT_BYTES: "4096",
      MCP_STRUCTURED_RESULTS: "all",
    });
    h.recorder.respondWith(() => Response.json({ d: { Id: "P1", Description: "x".repeat(50_000), Version: "1.0" } }));
    const result = await h.client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "get", packageId: "P1" },
    });
    const expected = {
      Id: "P1",
      Description: expect.stringMatching(/^x{3000,}… \[truncated \d+ characters\]$/),
      Version: "1.0",
    };
    expect(jsonOf(textOf(result))).toEqual(expected);
    expect(result.structuredContent).toEqual({
      source: { tenant: "cpi.example.test" },
      item: { untrusted: expected },
      page: { truncated: true, returned: 1 },
    });
    expect(Buffer.byteLength(JSON.stringify(result.structuredContent), "utf8")).toBeLessThanOrEqual(4096);
  });

  it("keeps the results of the diagnostic tools valid at the smallest limit", async () => {
    h = await connectHarness({
      ...CHARACTERIZATION_ENV,
      MCP_MAX_RESULT_BYTES: "1024",
      MCP_CUSTOMER: "acme",
      MCP_LANDSCAPE: "prod",
    });
    freezeNondeterminism();
    const error = `com.acme.Error: ${"a long chain of causes ".repeat(60)}`;
    const runs = Array.from({ length: 60 }, (_, i) => ({
      guid: `AG${"m".repeat(24)}${i}`,
      status: i % 3 === 0 ? "RETRY" : "FAILED",
      flow: `acme_orders_${"x".repeat(60)}_${i % 30}`,
      hoursAgo: 1 + i / 10,
      error: `${error} ${i}`,
      headers: { order: "4711" },
    }));
    h.recorder.respondWith(sapMessageLog({ runs, logLevel: "ERROR", externalLogging: true, deployment: "ERROR" }));
    const schemas = new Map((await h.client.listTools()).tools.map((tool) => [tool.name, tool.outputSchema]));
    const calls: Array<[string, Record<string, unknown>]> = [
      ["sap_cpi_summarize_failures", { from: "2025-10-01T00:00:00Z" }],
      ["sap_cpi_get_process_health", { integrationFlowId: runs[1]!.flow, from: "2025-10-01T00:00:00Z" }],
      ["sap_cpi_find_messages_by_business_key", { key: "4711", searchIn: "custom_header", headerName: "order" }],
    ];
    for (const [name, args] of calls) {
      const { structuredContent, isError } = await h.client.callTool({ name, arguments: args });
      expect(isError, name).toBe(false);
      expect(problemsOf(closed(schemas.get(name) as object as Record<string, unknown>), structuredContent), name).toBe(
        undefined,
      );
      expect(structuredContent, name).toMatchObject({ page: { truncated: true } });
      expect(Buffer.byteLength(JSON.stringify(structuredContent), "utf8"), name).toBeLessThanOrEqual(1024);
    }
  });
});

describe("R3: per-session concurrency", () => {
  it("rejects tool calls beyond the session limit with CONCURRENCY_LIMIT", async () => {
    let releaseFirst: () => void = () => undefined;
    const blocker = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const tool = defineTool({
      name: "slow",
      description: "slow tool",
      inputSchema: {},
      identifiers: {},
      access: { level: "read" },
      handler: async () => {
        await blocker;
        return { content: [{ type: "text" as const, text: "done" }] };
      },
    });
    const policy = { ...DEFAULT_TOOL_POLICY, concurrency: new Bulkhead(1, 0) };
    const deps = { resolveClient: () => ({}) as SapApiClient, policy };
    const first = runToolCall(tool, {}, {}, deps);
    const second = await runToolCall(tool, {}, {}, deps);
    expect(second.isError).toBe(true);
    expect(JSON.stringify(second.content)).toContain("CONCURRENCY_LIMIT");
    releaseFirst();
    expect((await first).isError).toBeUndefined();
    // The slot is released after completion.
    const third = runToolCall(tool, {}, {}, deps);
    releaseFirst();
    expect((await third).content).toEqual([{ type: "text", text: "done" }]);
  });
});

describe("the longest answers that the diagnostic tools can give", () => {
  const time = "2026-12-24T08:00:00.123Z";
  const count = 123_456_789;
  const text = 'ä"\n'.repeat(1000);
  const guid = "g".repeat(64);
  const status = "S".repeat(64);
  const fingerprint = "0123456789abcdef";
  const window = { from: time, to: time, hours: 2160.55 };
  const basis = { logLevels: [status, status], externalLogging: "not_available" as const, notes: [text, text] };
  const message = {
    messageGuid: guid,
    status,
    start: time,
    end: time,
    durationMs: count,
    integrationFlow: text,
    customStatus: text,
    applicationMessageId: text,
    applicationMessageType: text,
    correlationId: text,
    sender: text,
    receiver: text,
  };
  const flow = {
    integrationFlow: text,
    name: text,
    packageId: text,
    failed: count,
    escalated: count,
    retry: count,
    firstFailure: time,
    lastFailure: time,
    lastMessageGuid: guid,
    errors: Array.from({ length: 5 }, () => ({
      fingerprint,
      status,
      messageGuid: guid,
      at: time,
      messages: count,
      error: text,
    })),
  };
  const expiry = {
    kind: "certificate_user_mapping",
    state: "expiring",
    validUntil: time,
    daysLeft: 730,
    ...{ alias: text, type: text, owner: text, keyType: text, subject: text, id: text, user: text },
  };
  const file = { fileName: text, application: text, lastModified: time, sizeBytes: count, entries: count };
  const line = { client: text, forwardedFor: text, user: text, method: text, path: text, raw: text };

  const answers: ReadonlyArray<[string, StandardSchemaWithJSON, StructuredData]> = [
    [
      "messages",
      output.messageListOutput,
      output.messageList({
        searchedIn: "application_message_id",
        found: count,
        messages: [message, message],
        hitsRead: count,
        counted: true,
        complete: false,
        basis,
      }),
    ],
    [
      "failures",
      output.failureListOutput,
      output.failureList({
        ...{ window, failed: count, escalated: count, retry: count, allMessages: count, failureRate: 0.12345 },
        ...{ analysed: count, complete: false, integrationFlowsWithFailures: count, integrationFlowsAffected: count },
        olderUnfinished: {
          retry: {
            messages: count,
            oldest: {
              ...{ messageGuid: guid, integrationFlow: text, startedAt: time, endedAt: time },
              ...{ error: text, fingerprint, fingerprintFormat: "error-fingerprint/v1" },
            },
          },
        },
        byIntegrationFlow: [flow, flow],
        basis,
      }),
    ],
    [
      "process health",
      output.healthOutput,
      output.health({
        integrationFlow: text,
        verdict: "no_messages",
        deployment: { status, version: text, type: status, deployedBy: text, deployedOn: time, error: text },
        window,
        messages: {
          ...{ completed: count, failed: count, retry: count, escalated: count, processing: count },
          ...{ other: count, cancelled: count, discarded: count, abandoned: count, total: count },
        },
        failureRate: 0.12345,
        lastFailure: { messageGuid: guid, status, applicationMessageId: text, at: time, error: text, fingerprint },
        newestError: { messageGuid: guid, status: "ESCALATED", at: time, completedSince: count },
        lastCompleted: time,
        errorsSinceLastCompleted: count,
        oldestProcessing: { messageGuid: guid, startedAt: time },
        olderUnfinished: {
          retry: { messages: count, oldest: { messageGuid: guid, startedAt: time, endedAt: time } },
          processing: { messages: count, oldest: { messageGuid: guid, startedAt: time } },
        },
        basis,
      }),
    ],
    [
      "expiring security material",
      output.expiryListOutput,
      output.expiryList({
        checkedAt: time,
        withinDays: 730,
        summary: { keystoreEntries: count, certificateUserMappings: count, expired: count, expiring: count },
        findings: [expiry, expiry],
        complete: false,
      }),
    ],
    [
      "log files",
      accessLogOutput,
      accessLogFiles({ logFiles: count, files: [file, file], complete: false, basis: { notes: [text] } }),
    ],
    [
      "entries of a log file",
      accessLogOutput,
      accessLogEntries({
        ...{ fileName: text, application: text, lastModified: time, linesInFile: count, matched: count },
        entries: [1, 2].map(() => ({ time: "24/Dec/2026:08:00:00 +0000", status: 500, bytes: count, ...line })),
        basis: { notes: [text] },
      }),
    ],
  ];
  const source = { customer: "c".repeat(253), tenant: "t".repeat(253), landscape: "test" as const };

  it.each(answers)("%s: fit into 2 KB and more, and into their schema", (_name, schema, data) => {
    const strict = closed(schema["~standard"].jsonSchema.output({ target: "draft-2020-12" }));
    for (const maxBytes of [2048, 2500, 4096, 10_000, 1_000_000]) {
      const result = structuredResult(data, { source, maxBytes, declared: true }) as { page: { truncated: boolean } };
      expect(problemsOf(strict, result)).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(maxBytes);
      if (maxBytes < 10_000) expect(result.page.truncated).toBe(true);
    }
  });
});
