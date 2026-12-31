/**
 * src/core/refused-calls.ts
 *
 * Calls that never reach their tool: the tool or the action isn't offered to the caller, the tool
 * doesn't exist, or the arguments are invalid. The protocol layer or the input schema answers them,
 * and what is written here changes nothing about the answer. The same goes for reading a resource.
 */

import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { classifyAccess, describeAction, dispatchField } from "./access.js";
import type { AgentAudit } from "./agent-audit/agent-audit.js";
import { asArguments, type Arguments } from "./agent-audit/identifiers.js";
import { authorizeCall, authorizePayload, authorizeTool } from "./authorize.js";
import { callerClient, callerSubject, requestIds, type IdentifiedRequest } from "./caller.js";
import { errorCodeOf } from "./errors.js";
import { auditTargets } from "./redaction.js";
import type { ToolDefinition, ToolDeps, ToolPolicy } from "./tools.js";
import { callerTrace } from "./tracing.js";
import { offersCall, type ToolView } from "./visibility.js";

export interface CatalogueEntry {
  readonly definition: ToolDefinition;
  /** The tool as registered for the caller; undefined when it is not offered at all. */
  readonly view: ToolView | undefined;
  readonly deps: ToolDeps;
  readonly policy: ToolPolicy;
}

export interface ResourceEntry {
  readonly uri: string;
  readonly service: string;
  readonly offered: boolean;
}

/** What the services of a server have, offered or not. */
interface Catalogue {
  readonly tools: Map<string, CatalogueEntry>;
  readonly resources: Map<string, ResourceEntry>;
}

const CATALOGUES = new WeakMap<McpServer, Catalogue>();

function catalogueOf(server: McpServer): Catalogue {
  const catalogue = CATALOGUES.get(server) ?? { tools: new Map(), resources: new Map() };
  CATALOGUES.set(server, catalogue);
  return catalogue;
}

export function addToCatalogue(server: McpServer, entry: CatalogueEntry): void {
  catalogueOf(server).tools.set(entry.definition.name, entry);
}

export function addResourceToCatalogue(server: McpServer, entry: ResourceEntry): void {
  catalogueOf(server).resources.set(normalized(entry.uri), entry);
}

/** A URI as the protocol layer compares it. */
const normalized = (uri: unknown) => (typeof uri === "string" && URL.canParse(uri) ? new URL(uri).href : "");

/** The arguments that the tool has. Others name no target, and a caller could push these out of the log with them. */
const knownArguments = ({ inputSchema }: ToolDefinition, args: Arguments): Arguments =>
  Object.fromEntries(Object.keys(inputSchema).map((name) => [name, args[name]]));

/** The code of the check that refuses a call which isn't offered. */
function refusalCode({ definition, policy }: CatalogueEntry, args: Arguments, scopes?: readonly string[]): string {
  const level = classifyAccess(definition.access, args);
  const action = describeAction(definition.access, args);
  const denial =
    authorizeTool(definition.name, args, policy) ??
    authorizeCall(definition.name, level, action, policy, scopes) ??
    authorizePayload(definition.name, action, definition.access, args, policy);
  // NOT_OFFERED: the tool list was built for a caller with fewer rights than this request has.
  return (denial && errorCodeOf(denial)) ?? "NOT_OFFERED";
}

interface CallMessage {
  readonly method?: unknown;
  readonly id?: unknown;
  readonly params?: {
    readonly name?: unknown;
    readonly arguments?: unknown;
    readonly uri?: unknown;
    readonly _meta?: unknown;
  };
}

/** The requests with this method in an incoming message, which can be a batch. */
const requestsIn = (message: unknown, method: "tools/call" | "resources/read"): CallMessage[] =>
  (Array.isArray(message) ? message : [message]).filter(
    (item: unknown): item is CallMessage =>
      typeof item === "object" && item !== null && (item as CallMessage).method === method,
  );

const requestId = ({ id }: CallMessage) => (typeof id === "string" || typeof id === "number" ? id : undefined);

/**
 * Writes the `audit` event for `tools/call` requests that name a tool or an action the server does
 * not offer to the caller. Such a request never reaches the pipeline (the answer is "tool not
 * found" or "invalid arguments"), so it is recorded here, from the incoming message.
 */
export function auditUnofferedCalls(
  server: McpServer,
  message: unknown,
  authInfo?: AuthInfo,
  transportSessionId?: string,
): void {
  const { tools } = catalogueOf(server);
  for (const request of requestsIn(message, "tools/call")) {
    const entry = typeof request.params?.name === "string" ? tools.get(request.params.name) : undefined;
    if (!entry) continue;
    const raw = request.params?.arguments;
    const args = (raw && typeof raw === "object" ? raw : {}) as Arguments;
    if (entry.view && offersCall(entry.view, args)) continue;

    const { definition, deps, policy } = entry;
    const domain = deps.domain ?? "unknown";
    const ids = requestIds({ sessionId: transportSessionId, requestId: requestId(request) }, policy.sessionId);
    deps.telemetry?.audit?.({
      subject: callerSubject(authInfo),
      clientId: callerClient(authInfo),
      toolName: definition.name,
      action: describeAction(definition.access, args),
      access: classifyAccess(definition.access, args),
      targets: auditTargets(knownArguments(definition, args), dispatchField(definition.access)),
      outcome: "denied",
      errorCode: refusalCode(entry, args, authInfo?.scopes),
      domain,
      ...ids,
      offered: false,
    });
    deps.telemetry?.metrics?.toolCalls.inc({ tool: definition.name, domain, outcome: "denied" });
  }
}

/** The IDs of a request that has no span. */
const idsOf = (request: IdentifiedRequest | undefined, fallbackSessionId: string | undefined) => ({
  correlationId: requestIds(request, fallbackSessionId).correlationId,
  traceId: callerTrace(request?._meta)?.traceId,
});

/**
 * Writes the audit record of a call that doesn't reach its tool. Without an `entry` the tool doesn't exist.
 * Should a tool stumble over odd arguments, this throws. A promise that rejects could end the process.
 */
export function recordRefusal(
  audit: AgentAudit,
  entry: CatalogueEntry | undefined,
  sent: unknown,
  request: IdentifiedRequest | undefined,
  fallbackSessionId: string | undefined,
): Promise<void> {
  const args = asArguments(sent);
  let errorCode = "UNKNOWN_TOOL";
  if (entry?.view && offersCall(entry.view, args)) errorCode = "INVALID_REQUEST";
  else if (entry) errorCode = refusalCode(entry, args, request?.authInfo?.scopes);
  const call = audit.toolCall({
    tool: entry?.definition,
    sent,
    service: entry?.deps.domain,
    auth: request?.authInfo,
    ids: idsOf(request, fallbackSessionId),
  });
  return call.end({ failed: true, errorCode });
}

/**
 * Writes the audit records of the requests in a message that the protocol layer answers itself: the tool or
 * the resource isn't registered for the caller, or the arguments aren't an object. Whatever is registered
 * records all others.
 */
export function recordUnreachableCalls(
  server: McpServer,
  audit: AgentAudit,
  message: unknown,
  caller: { readonly authInfo?: AuthInfo; readonly sessionId?: string; readonly fallbackSessionId?: string },
): void {
  const { tools, resources } = catalogueOf(server);
  const { authInfo, sessionId, fallbackSessionId } = caller;
  // Without an ID it is a notification, and those call nothing.
  const identified = (method: "tools/call" | "resources/read") =>
    requestsIn(message, method).filter((request) => requestId(request) !== undefined);
  const requestOf = (request: CallMessage) => ({
    sessionId,
    requestId: requestId(request),
    _meta: request.params?._meta,
    authInfo,
  });

  for (const request of identified("tools/call")) {
    const { name, arguments: sent } = request.params ?? {};
    const entry = typeof name === "string" ? tools.get(name) : undefined;
    if (entry?.view && (sent === undefined || asArguments(sent) === sent)) continue;
    void recordRefusal(audit, entry, sent, requestOf(request), fallbackSessionId);
  }
  for (const request of identified("resources/read")) {
    const resource = resources.get(normalized(request.params?.uri));
    if (resource?.offered) continue;
    const read = audit.resourceRead({ resource, auth: authInfo, ids: idsOf(requestOf(request), fallbackSessionId) });
    void read.end({ failed: true, errorCode: resource ? "FORBIDDEN_BY_PROFILE" : "UNKNOWN_RESOURCE" });
  }
}
