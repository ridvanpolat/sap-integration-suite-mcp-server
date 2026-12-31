/**
 * tests/support/audit-records.ts
 *
 * A server that keeps audit records (ADR 0017) in memory, with a client and a played SAP. The records
 * are checked against the published schema, read strictly.
 */

import { readFileSync } from "node:fs";
import { Client, type ClientCapabilities, type ElicitResult } from "@modelcontextprotocol/client";
import { InMemoryTransport, type AuthInfo } from "@modelcontextprotocol/server";
import { createServer, type CreateServerOptions } from "../../src/app.js";
import { parseEnvConfig } from "../../src/config/env.js";
import type { AuditOutput, Handover } from "../../src/core/agent-audit/output.js";
import { createLogger } from "../../src/core/logger.js";
import { createRuntime, type RuntimeOptions } from "../../src/runtime.js";
import { CHARACTERIZATION_ENV, createFetchRecorder } from "../characterization/harness.js";
import { closed, problemsOf } from "./structured-results.js";

export interface AuditRecord {
  readonly type: string;
  readonly seq: number;
  readonly [field: string]: unknown;
}

export const RECORD_SCHEMA = JSON.parse(
  readFileSync(new URL("../../schemas/agent-audit/v1.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const STRICT_RECORD = { ...closed(RECORD_SCHEMA), $id: "strict-audit-record" };

/** The records in a text, each of them valid. Lines of the log are left out. */
export function recordsIn(text: string): AuditRecord[] {
  const records = text
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as AuditRecord)
    .filter((record) => record["schema"] === "agent-audit/v1");
  for (const record of records) {
    const problems = problemsOf(STRICT_RECORD, record);
    if (problems) throw new Error(`Invalid audit record: ${problems}\n${JSON.stringify(record, null, 2)}`);
  }
  return records;
}

/** Keeps the records in memory. With `failure` set it takes none. */
export class MemoryOutput implements AuditOutput {
  text = "";
  failure: Error | undefined;
  /** Called for each write, with whether it has to reach the disk. The write fails if this throws. */
  onWrite: ((flush: boolean) => void) | undefined;

  open(): Promise<void> {
    return this.failure ? Promise.reject(this.failure) : Promise.resolve();
  }
  write(lines: readonly string[], flush: boolean): Promise<Handover> {
    if (this.failure) return Promise.resolve({ complete: 0, flushed: false, error: this.failure });
    try {
      this.onWrite?.(flush);
    } catch (error) {
      return Promise.resolve({ complete: 0, flushed: false, error });
    }
    this.text += lines.join("");
    return Promise.resolve({ complete: lines.length, flushed: true });
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  records(): AuditRecord[] {
    return recordsIn(this.text);
  }
}

export const AUDIT_ENV: Record<string, string> = {
  ...CHARACTERIZATION_ENV,
  MCP_AUDIT_OUTPUT: "stderr",
  MCP_CUSTOMER: "acme",
  MCP_TENANT: "acme-test",
  MCP_LANDSCAPE: "test",
};

export interface AuditedOptions {
  /** The client shows questions to its user, who answers with this. */
  readonly onQuestion?: (question: string) => ElicitResult | Promise<ElicitResult>;
  /** What the client says it can do (default: show questions if there is an `onQuestion`). */
  readonly capabilities?: ClientCapabilities;
  readonly env?: Record<string, string | undefined>;
  readonly server?: Omit<CreateServerOptions, "runtime" | "config">;
  /** The caller of every message, as the HTTP transport passes it on after authentication. */
  readonly auth?: Partial<AuthInfo>;
  readonly runtime?: Omit<RuntimeOptions, "auditOutput" | "fetch">;
  /** Writes the records to this file instead of the memory. */
  readonly file?: string;
  /** Called before each request to SAP, the one for a token included. SAP answers once it has resolved. */
  readonly beforeRequest?: (url: string, init: RequestInit | undefined) => void | Promise<void>;
}

/** Connects a client to a server that keeps audit records. */
export async function connectAudited(options: AuditedOptions = {}) {
  const recorder = createFetchRecorder();
  const output = new MemoryOutput();
  const log: Array<Record<string, unknown>> = [];
  const logger = createLogger({ level: "debug", sink: (line) => log.push(JSON.parse(line) as (typeof log)[number]) });
  const { file, beforeRequest } = options;
  const env = { ...AUDIT_ENV, ...(file && { MCP_AUDIT_OUTPUT: file }), ...options.env };
  const runtime = createRuntime(parseEnvConfig(env), {
    logger,
    auditLogger: logger,
    ...options.runtime,
    ...(!file && { auditOutput: output }),
    fetch: async (url, init) => {
      await beforeRequest?.(String(url), init);
      return recorder.fetchImpl(url, init);
    },
  });
  const server = await createServer({ ...options.server, runtime });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  const authInfo = options.auth && { token: "caller-token", clientId: "unknown", scopes: [], ...options.auth };
  const sendAs: typeof send = (message, more) => send(message, { ...more, ...(authInfo && { authInfo }) });
  clientTransport.send = sendAs;
  await server.connect(serverTransport);
  const { onQuestion, capabilities = onQuestion ? { elicitation: {} } : {} } = options;
  const client = new Client({ name: "audit-test", version: "1.0.0" }, { capabilities });
  if (onQuestion) client.setRequestHandler("elicitation/create", ({ params }) => onQuestion(params.message));
  await client.connect(clientTransport);
  return {
    client,
    output,
    runtime,
    recorder,
    log,
    /** Sends a message as it is, which the client would not do. */
    sendRaw: (message: unknown) => sendAs(message as Parameters<typeof send>[0]),
    call: (name: string, args?: Record<string, unknown>, _meta?: Record<string, unknown>) =>
      client.callTool({ name, ...(args && { arguments: args }), ...(_meta && { _meta }) }) as Promise<{
        isError?: boolean;
        content: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
      }>,
    close: async () => {
      await client.close();
      await server.close();
      await runtime.agentAudit?.stop();
    },
  };
}

export type Audited = Awaited<ReturnType<typeof connectAudited>>;
