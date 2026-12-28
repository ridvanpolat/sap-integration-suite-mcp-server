/**
 * tests/characterization/harness.ts
 *
 * Black-box characterization harness (Phase 0). It drives the server only
 * through its public surface — environment variables, `createServer()` from
 * src/app.ts and the MCP protocol over an in-memory transport — so the same
 * golden files remain valid while the internals are refactored.
 *
 * Outbound HTTP is captured by a stubbed global `fetch`; no request leaves the
 * process.
 */

import { vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

const STUB_BASE_URLS = {
  SAP_CPI_URL: "https://cpi.example.test",
  SAP_APIM_URL: "https://apim.example.test",
  SAP_EM_URL: "https://em.example.test",
  SAP_IA_URL: "https://ia.example.test",
  SAP_OC_URL: "https://oc.example.test",
  SAP_EIC_URL: "https://eic.example.test",
} as const;

/** Full environment enabling every domain plus the opt-in tools and payload access. */
export const CHARACTERIZATION_ENV: Record<string, string> = {
  ...STUB_BASE_URLS,
  SAP_CPI_TOKEN_URL: "https://auth.example.test/cpi/oauth/token",
  SAP_CPI_CLIENT_ID: "cpi-client",
  SAP_CPI_CLIENT_SECRET: "cpi-secret-value",
  SAP_APIM_TOKEN_URL: "https://auth.example.test/apim/oauth/token",
  SAP_APIM_CLIENT_ID: "apim-client",
  SAP_APIM_CLIENT_SECRET: "apim-secret-value",
  SAP_EM_TOKEN_URL: "https://auth.example.test/em/oauth/token",
  SAP_EM_CLIENT_ID: "em-client",
  SAP_EM_CLIENT_SECRET: "em-secret-value",
  SAP_IA_TOKEN_URL: "https://auth.example.test/ia/oauth/token",
  SAP_IA_CLIENT_ID: "ia-client",
  SAP_IA_CLIENT_SECRET: "ia-secret-value",
  SAP_OC_USER_SECRET: "oc-user-secret-value",
  SAP_OC_ORG_SECRET: "oc-org-secret-value",
  SAP_EIC_TOKEN_URL: "https://auth.example.test/eic/oauth/token",
  SAP_EIC_CLIENT_ID: "eic-client",
  SAP_EIC_CLIENT_SECRET: "eic-secret-value",
  MCP_ENABLE_EXPORT_TOOL: "true",
  MCP_ENABLE_MESSAGE_LIST: "true",
  MCP_ALLOW_PAYLOAD_ACCESS: "true",
  MCP_ALLOW_CONTENT_READS: "true",
  // The harness sends several hundred requests in one burst; the request rate limit has its own tests.
  SAP_RATE_LIMIT_PER_MINUTE: "0",
  SAP_MAX_RESULTS: "50",
  LOG_LEVEL: "error",
};

export interface RecordedRequest {
  method: string;
  url: string;
  /** Lower-cased, sorted request header names (values are never recorded). */
  headers: string[];
  kind: "token" | "csrf" | "api";
  /** Value of X-Correlation-ID / traceparent (correlation values are not secrets). */
  correlationId?: string;
  traceparent?: string;
  /** Value of Accept (content negotiation, not a secret). */
  accept?: string;
  /** Body of a `$batch`, which holds the requests SAP carries out. Other bodies are not recorded. */
  body?: string;
}

function headerNames(init: RequestInit | undefined): { names: string[]; get: (n: string) => string | undefined } {
  const map = new Map<string, string>();
  const raw = init?.headers;
  if (raw instanceof Headers) {
    raw.forEach((value, key) => map.set(key.toLowerCase(), value));
  } else if (Array.isArray(raw)) {
    for (const [key, value] of raw) map.set(String(key).toLowerCase(), String(value));
  } else if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, string>)) map.set(key.toLowerCase(), String(value));
  }
  return { names: [...map.keys()].sort(), get: (n) => map.get(n.toLowerCase()) };
}

/** Answers a request in place of SAP; undefined for the usual answer. `body` is there for a request that has a text. */
export type StubResponder = (request: { method: string; url: URL; body?: string }) => Response | undefined;

/**
 * Creates a deterministic fetch stub that answers every SAP call and records
 * method, URL and header names.
 */
export function createFetchRecorder() {
  const calls: RecordedRequest[] = [];
  let responder: StubResponder | undefined;

  const respond = (input: string | URL | Request, init?: RequestInit): Response => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = headerNames(init);
    const isToken = /\/oauth\/token$/.test(new URL(url).pathname);
    const isCsrf = headers.get("x-csrf-token")?.toLowerCase() === "fetch";
    calls.push({
      method,
      url,
      headers: headers.names,
      kind: isToken ? "token" : isCsrf ? "csrf" : "api",
      correlationId: headers.get("x-correlation-id"),
      traceparent: headers.get("traceparent"),
      accept: headers.get("accept"),
      ...(url.endsWith("/$batch") && typeof init?.body === "string" ? { body: init.body } : {}),
    });

    if (isToken) {
      return Response.json({ access_token: "stub-access-token", token_type: "bearer", expires_in: 3600 });
    }
    if (isCsrf) {
      return new Response(null, {
        status: 200,
        headers: { "x-csrf-token": "stub-csrf-token", "set-cookie": "JSESSIONID=stub-session; Path=/" },
      });
    }
    const body = typeof init?.body === "string" ? init.body : undefined;
    const custom = responder?.({ method, url: new URL(url), body });
    if (custom) return custom;
    if (new URL(url).pathname.endsWith("/$value")) {
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response(JSON.stringify({ d: { results: [] } }), {
      status: 200,
      headers: { "content-type": "application/json", "x-message-id": "stub-message-1" },
    });
  };

  const fetchImpl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    try {
      return Promise.resolve(respond(input, init));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  };

  return {
    calls,
    fetchImpl,
    /** Overrides the stub answer for API requests (token/CSRF stay built in). */
    respondWith: (fn: StubResponder | undefined) => {
      responder = fn;
    },
  };
}

/** Applies the characterization environment, returning a restore function. */
export function applyEnv(env: Record<string, string>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export interface ConnectedHarness {
  client: Client;
  recorder: ReturnType<typeof createFetchRecorder>;
  close: () => Promise<void>;
}

/**
 * Sets the environment, stubs fetch, imports the app fresh and connects an
 * in-memory MCP client to a newly created server.
 */
export async function connectHarness(
  env: Record<string, string> = CHARACTERIZATION_ENV,
  options: {
    realFetch?: boolean;
    /** Options for `createServer`, e.g. `enforceScopes` and `grantedScopes`. */
    serverOptions?: Record<string, unknown>;
    /** Verified caller attached to every client message, as the HTTP transport does after authentication. */
    authInfo?: { token: string; clientId: string; scopes: string[]; extra?: Record<string, unknown> };
  } = {},
): Promise<ConnectedHarness> {
  const restoreEnv = applyEnv(env);
  const recorder = createFetchRecorder();
  // realFetch: talk to a loopback stub server instead of the in-process fetch stub.
  if (!options.realFetch) vi.stubGlobal("fetch", recorder.fetchImpl);
  vi.resetModules();

  const app = (await import("../../src/app.js")) as {
    createServer: (
      options?: Record<string, unknown>,
    ) => Promise<{ connect: (t: unknown) => Promise<void>; close: () => Promise<void> }>;
  };
  const server = await app.createServer(options.serverOptions);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  if (options.authInfo) {
    const send = clientTransport.send.bind(clientTransport);
    clientTransport.send = (message, sendOptions) => send(message, { ...sendOptions, authInfo: options.authInfo });
  }
  await server.connect(serverTransport);
  const client = new Client({ name: "characterization-harness", version: "1.0.0" });
  await client.connect(clientTransport);

  return {
    client,
    recorder,
    close: async () => {
      vi.useRealTimers();
      await client.close();
      await server.close();
      vi.unstubAllGlobals();
      restoreEnv();
    },
  };
}

/**
 * Pins clock and randomness for deterministic golden output (e.g. generated
 * CloudEvents ids). Call inside each test body: `restoreMocks` resets spies
 * before every test.
 */
export function freezeNondeterminism(): void {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00.000Z") });
  vi.spyOn(Math, "random").mockReturnValue(0.123456789);
}

/** Extracts the concatenated text content of a tool or resource result. */
export function textOf(result: object): string {
  const items = ("content" in result ? result.content : (result as { contents?: unknown }).contents) as
    Array<{ type?: string; text?: string; resource?: { blob?: string; mimeType?: string } }> | undefined;
  return (items ?? [])
    .map((c) =>
      typeof c.text === "string" ? c.text : c.resource ? `[resource ${c.resource.mimeType ?? ""}]` : `[${c.type}]`,
    )
    .join("\n");
}
