/**
 * src/core/agent-audit/agent-audit.ts
 *
 * Audit records of what agents do (docs/adr/0017, schemas/agent-audit/v1.json): one for a call that
 * reads, for a call that is refused and for a resource read, two for a change. The first of these two is
 * on the disk before SAP is called.
 */

import { randomUUID } from "node:crypto";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { PRODUCT_NAME, packageVersion } from "../../version.js";
import { classifyAccess, type AccessLevel, type AccessSpec } from "../access.js";
import { canonicalDigest, NotCanonicalError } from "../canonical-json.js";
import { manifestEntry } from "../domains.js";
import { errorResult, type McpToolResult } from "../errors.js";
import type { RequestCounter } from "../http/types.js";
import type { ToolShape } from "../visibility.js";
import {
  asArguments,
  identifiersOf,
  oneWord,
  withNames,
  type Arguments,
  type Identifiers,
  type RecordedNames,
} from "./identifiers.js";
import type { AuditOutput } from "./output.js";
import type { ApprovalRecord } from "../approval/gate.js";
import type { AuditSettings, ClientIdOf } from "./settings.js";
import { AuditStream, type StreamReport } from "./stream.js";

const SCHEMA = "agent-audit/v1";
const HEARTBEAT_MS = 5 * 60_000;
/** Calls that are still open at the end get this long to write their records. */
const LAST_RECORDS_MS = 1_000;

// ---------------------------------------------------------------------------
// What a record says about a call
// ---------------------------------------------------------------------------

export type AuditOutcome = "success" | "denied" | "error" | "unknown";

/** Codes with which this server refuses a call itself, as long as it sent nothing to SAP. */
const REFUSALS: ReadonlySet<string> = new Set([
  "INVALID_REQUEST",
  "DOMAIN_NOT_CONFIGURED",
  "FORBIDDEN_BY_PROFILE",
  "INSUFFICIENT_SCOPE",
  "PAYLOAD_ACCESS_DISABLED",
  "NOT_AVAILABLE",
  "CONCURRENCY_LIMIT",
  "RATE_LIMITED",
  "AUDIT_UNAVAILABLE",
  "APPROVAL_REQUIRED",
  "APPROVAL_INVALID",
  "APPROVAL_DECLINED",
  "NOT_OFFERED",
  "UNKNOWN_TOOL",
  "UNKNOWN_RESOURCE",
]);

/** How a call ended. */
export interface CallEnd {
  readonly failed: boolean;
  readonly errorCode?: string;
  /** What the call sent to SAP. A call that never reached its tool sent nothing. */
  readonly requests?: RequestCounter;
}

export function outcomeOf({ failed, errorCode = "", requests }: CallEnd): AuditOutcome {
  if (!failed) return "success";
  if (requests && requests.changes > requests.refused) return "unknown";
  return !requests?.sent && REFUSALS.has(errorCode) ? "denied" : "error";
}

/** An ID as it stands in a token. Longer than any ID, or with characters that nobody sees, it is `null`. */
const tokenId = (value: unknown) => {
  if (typeof value !== "string" || value === "") return undefined;
  return /^[^\p{Other}\p{Line_Separator}\p{Paragraph_Separator}]{1,256}$/u.test(value) ? value : null;
};

/** Who called, from the validated token (transports/http/auth.ts). */
function actorOf(auth: AuthInfo | undefined): object {
  if (!auth) return { authenticated: false };
  const { subject, actedFor, ...token } = auth.extra ?? {};
  return {
    authenticated: true,
    // `clientId` is the subject when the token names no client. `application` is there to tell.
    client_id: tokenId("application" in token ? token["application"] : auth.clientId),
    subject: tokenId(subject),
    acted_for: tokenId(actedFor),
  };
}

/** The parts of a tool that say what a call of it does. */
export interface AuditedTool {
  readonly name: string;
  readonly access: AccessSpec;
  readonly inputSchema: ToolShape;
  readonly identifiers: Identifiers;
  readonly serviceOf?: (args: Arguments) => unknown;
}

/** The value of the argument that chooses what the tool does, if it is one that the tool has. */
function actionOf({ access, inputSchema }: AuditedTool, args: Arguments): string | undefined {
  const field = "field" in access ? access.field : "action";
  const value = args[field];
  return typeof value === "string" && inputSchema[field]?.safeParse(value).success ? value : undefined;
}

/** The IDs that lead from a record to the records of others. */
export interface CallIds {
  readonly correlationId: string;
  readonly traceId?: string;
}

const idsOf = ({ correlationId, traceId }: CallIds) => ({
  call_id: randomUUID(),
  trace_id: traceId,
  // It contains the ID that the caller gave its request, which can be any text.
  request_correlation_id: oneWord(correlationId),
});

// ---------------------------------------------------------------------------
// One call
// ---------------------------------------------------------------------------

interface CallFacts {
  readonly type: "tool_call" | "resource_read";
  /** Unknown for a call that names no action of its tool, or no tool at all. */
  readonly access: AccessLevel | undefined;
  /** Fields of every record of the call. */
  readonly fields: object;
  /** Names the objects in SAP, and the client with which this server signs in there. */
  readonly sap: (clientId: string | undefined) => object | undefined;
}

/** The record or the two records of one call. */
export class AuditedCall {
  private readonly started = performance.now();
  private announced = false;
  private approval: ApprovalRecord | undefined;
  private entries: number | undefined;
  private names: RecordedNames = {};

  constructor(
    private readonly stream: AuditStream,
    private readonly facts: CallFacts,
    private readonly onEnd: () => void,
    /** The answer to a call that has no record in this format, so it must not run. */
    readonly refusal?: McpToolResult,
  ) {}

  /** Records a change before it starts. Resolves with false when that fails; a call that reads needs none. */
  async announce(approval?: ApprovalRecord): Promise<boolean> {
    if (this.facts.access === "read") return true;
    this.announced = await this.stream.add("change_requested", this.fields({ approval }), { flush: true });
    // Without that record nothing is changed, and the call ends like one that was refused.
    if (this.announced) this.approval = approval;
    return this.announced;
  }

  /** Writes the record of a call that ended with a question to the user. Nothing was changed. */
  async asked(approval: ApprovalRecord | undefined): Promise<void> {
    try {
      await this.stream.add("approval_requested", this.fields({ approval }));
    } finally {
      this.onEnd();
    }
  }

  /** `clientId`: whose token the call's requests carried. It can change while the call runs. */
  private fields({
    clientId,
    approval,
  }: {
    clientId?: string | undefined;
    approval?: ApprovalRecord | undefined;
  }): object {
    return withNames({ ...this.facts.fields, sap: this.facts.sap(clientId), approval }, this.names);
  }

  /** Adds names that aren't among the arguments, for the last record of the call. */
  name(names: RecordedNames): void {
    this.names = { ...this.names, ...names };
  }

  /** Notes how many entries SAP's list has. Something else than a list has no count. */
  found(data: unknown, items?: readonly unknown[]): void {
    this.entries = (Array.isArray(data) ? data : items)?.length;
  }

  /** Writes the record of the call that has ended. If that fails, the caller gets the answer all the same. */
  async end(end: CallEnd): Promise<void> {
    const { failed, errorCode = "INTERNAL_ERROR" } = end;
    try {
      await this.stream.add(this.announced ? "change_completed" : this.facts.type, {
        ...this.fields({ clientId: end.requests?.clientId, approval: this.approval }),
        outcome: outcomeOf(end),
        error_code: failed ? errorCode : undefined,
        duration_ms: Math.round(performance.now() - this.started),
        result_count: failed ? undefined : this.entries,
      });
    } finally {
      this.onEnd();
    }
  }
}

// ---------------------------------------------------------------------------
// The records of a process
// ---------------------------------------------------------------------------

export interface AgentAuditOptions {
  readonly output: AuditOutput;
  readonly report: StreamReport;
  /** The deployment that a record comes from. */
  readonly source: object;
  /** The client ID of each service's key. SAP's own logs name it, and it is no secret. */
  readonly clientIdOf: ClientIdOf;
}

export class AgentAudit {
  private readonly stream: AuditStream;
  private readonly clientIdOf: ClientIdOf;
  private settings: AuditSettings | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private open = 0;

  constructor({ output, report, source, clientIdOf }: AgentAuditOptions) {
    const common = { product: PRODUCT_NAME, product_version: packageVersion(), channel: "mcp", source };
    this.stream = new AuditStream(output, report, { schema: SCHEMA, common });
    this.clientIdOf = clientIdOf;
  }

  /** False while records are lost and changes are refused. */
  get works(): boolean {
    return this.stream.works;
  }

  /** Writes the first record. Rejects when that isn't possible; the server must not start then. */
  async start(settings: AuditSettings): Promise<void> {
    await this.stream.open();
    this.settings = settings;
    const written = await this.stream.add("server_started", { settings }, { flush: true });
    if (!written) throw new Error("the first record could not be written");
    this.heartbeat = setInterval(() => void this.stream.add("heartbeat", {}), HEARTBEAT_MS).unref();
  }

  /** Writes the last record, after those of the calls that are still open. */
  async stop(): Promise<void> {
    clearInterval(this.heartbeat);
    const latest = performance.now() + LAST_RECORDS_MS;
    while (this.open > 0 && performance.now() < latest) await new Promise((resolve) => setTimeout(resolve, 10));
    if (this.settings) await this.stream.add("server_stopped", { settings: this.settings }, { flush: true });
    await this.stream.close();
  }

  /** Starts the record of a tool call. */
  toolCall(call: {
    /** Missing when the caller named a tool that doesn't exist. That name is not repeated. */
    readonly tool: AuditedTool | undefined;
    /** What the caller sent as arguments, whatever it is. */
    readonly sent: unknown;
    /** The arguments as the tool gets them, if they are valid. */
    readonly args?: Arguments;
    readonly service?: string;
    readonly auth: AuthInfo | undefined;
    readonly ids: CallIds;
  }): AuditedCall {
    const { tool, sent = {}, args = asArguments(sent), auth, ids } = call;
    const action = tool && actionOf(tool, args);
    // An action that the tool doesn't have counts as destructive for the checks. Here nothing is known about it.
    const known = tool && (call.args !== undefined || !("field" in tool.access) || action !== undefined);
    const access = known ? classifyAccess(tool.access, args) : undefined;
    const service = this.serviceNamed(tool?.serviceOf ? tool.serviceOf(args) : call.service);
    const { sap, targets, leftOut } = tool ? identifiersOf(tool, args) : { sap: {}, targets: {}, leftOut: 0 };
    let digest: string | undefined;
    let refusal: McpToolResult | undefined;
    try {
      digest = canonicalDigest(sent);
    } catch (error) {
      if (!(error instanceof NotCanonicalError)) throw error;
      refusal = errorResult("INVALID_REQUEST", `The arguments can't be recorded: ${error.message}.`);
    }
    const fields = {
      actor: actorOf(auth),
      operation: { tool: tool?.name, action, access, service },
      targets: Object.keys(targets).length > 0 ? targets : undefined,
      targets_left_out: leftOut > 0 ? leftOut : undefined,
      arguments_sha256: digest,
      ...idsOf(ids),
    };
    return this.begin({ type: "tool_call", access, fields, sap: this.sapFields(service, sap) }, refusal);
  }

  /** Starts the record of a resource read. */
  resourceRead(read: {
    /** Missing when the caller named a resource that doesn't exist. That URI is not repeated. */
    readonly resource: { readonly uri: string; readonly service: string } | undefined;
    readonly auth: AuthInfo | undefined;
    readonly ids: CallIds;
  }): AuditedCall {
    const access = "read";
    const { uri, service: name } = read.resource ?? {};
    const service = this.serviceNamed(name);
    const fields = {
      actor: actorOf(read.auth),
      operation: uri === undefined ? {} : { resource: uri, access, service },
      ...idsOf(read.ids),
    };
    return this.begin({ type: "resource_read", access, fields, sap: this.sapFields(service, {}) });
  }

  private begin(facts: CallFacts, refusal?: McpToolResult): AuditedCall {
    this.open++;
    return new AuditedCall(this.stream, facts, () => this.open--, refusal);
  }

  /** The key of a service of the manifest. Anything else can be the caller's text. */
  private serviceNamed(name: unknown): string | undefined {
    return typeof name === "string" ? manifestEntry(name)?.key : undefined;
  }

  /** Without a request that has a token, the client is the one that would sign in now. */
  private sapFields(service: string | undefined, objects: object): CallFacts["sap"] {
    return (clientId = service && this.clientIdOf(service)) => {
      const sap = { ...objects, ...(clientId && { client_id: clientId }) };
      return Object.keys(sap).length > 0 ? sap : undefined;
    };
  }
}
