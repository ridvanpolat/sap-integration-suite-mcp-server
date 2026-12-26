/**
 * src/core/approval/dialog.ts
 *
 * What a request says about its client's user: whether the client can show them a question, and their
 * answer (docs/adr/0021, section 4). All of it comes from the client.
 */

import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  type ClientCapabilities,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";

/** From this revision on, a client that lacks a capability gets an error of the protocol. */
const PER_REQUEST_REVISION = "2026-07-28";

export interface Dialog {
  readonly context: ServerContext;
  /** The client declared that it shows questions with a form, which is also what an empty declaration means. */
  readonly canAsk: boolean;
  /** How to tell a client that it can't be asked; undefined where the protocol has no error for it. */
  readonly cannotAsk?: (message: string) => Error;
}

export function dialogOf(server: McpServer, context: ServerContext): Dialog {
  const envelope = context.mcpReq.envelope as Readonly<Record<string, unknown>> | undefined;
  const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  // Without a session, a client of an earlier revision has declared nothing to this instance.
  const { elicitation } = declared ?? server.server.getClientCapabilities() ?? {};
  const canAsk = elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
  const revision = server.server.getNegotiatedProtocolVersion() ?? "";
  if (revision < PER_REQUEST_REVISION) return { context, canAsk };
  const requiredCapabilities = { elicitation: { form: {} } };
  return {
    context,
    canAsk,
    cannotAsk: (message) => new MissingRequiredClientCapabilityError({ requiredCapabilities }, message),
  };
}
