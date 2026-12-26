/**
 * tests/support/modern-call.ts
 *
 * Sends one `tools/call` of MCP 2026-07-28 as it stands on the wire, so that a test can repeat an answer
 * or change it, which no client library would do.
 */

import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { createServer } from "../../src/app.js";
import type { Runtime } from "../../src/runtime.js";

export interface ModernCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly requestState?: string;
  readonly inputResponses?: Record<string, unknown>;
  readonly _meta?: Record<string, unknown>;
}

export interface ModernAnswer {
  readonly status: number;
  readonly result?: {
    readonly resultType?: string;
    readonly requestState?: string;
    readonly inputRequests?: Record<string, { readonly method: string; readonly params: { readonly message: string } }>;
    readonly isError?: boolean;
    readonly content?: ReadonlyArray<{ readonly text: string }>;
  };
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

const REVISION = "2026-07-28";

export async function callModern(
  runtime: Runtime,
  call: ModernCall,
  options: { readonly auth?: Partial<AuthInfo>; readonly capabilities?: Record<string, unknown> } = {},
): Promise<ModernAnswer> {
  const { auth, capabilities = { elicitation: {} } } = options;
  const handler = createMcpHandler(() => createServer({ runtime }), { legacy: "reject" });
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": REVISION,
    "io.modelcontextprotocol/clientInfo": { name: "modern-test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": capabilities,
    ...call._meta,
  };
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": REVISION,
      "mcp-method": "tools/call",
      "mcp-name": call.name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { ...call, _meta } }),
  });
  const authInfo = auth && { token: "caller-token", clientId: "unknown", scopes: [], ...auth };
  try {
    const response = await handler.fetch(request, { ...(authInfo && { authInfo }) });
    const text = await response.text();
    const json = text.startsWith("{") ? text : (/^data: (\{.*\})$/m.exec(text)?.[1] ?? "{}");
    return { status: response.status, ...(JSON.parse(json) as Omit<ModernAnswer, "status">) };
  } finally {
    await handler.close();
  }
}
