/**
 * src/core/apiClient.ts
 *
 * Compatibility facade over the HTTP client units in src/core/http/:
 *   url.ts        URL building (origin guard, base-path join)
 *   transport.ts  one attempt under a header+body deadline with byte limits
 *   resilience.ts retries with full jitter, circuit breaker, bulkhead
 *   auth.ts       OAuth2 client credentials, Open Connectors, bearer
 *   csrf.ts       CSRF handshake and cookie jar
 *   codec.ts      body decoding, SAP error extraction, OData unwrapping
 *   client.ts     request orchestration and request-scoped views
 * plus MCP result formatting and the per-domain client factory.
 */

import {
  domainConfig,
  type EnvConfig,
  type OAuthDomainConfig,
  type OpenConnectorsDomainConfig,
} from "../config/env.js";
import { manifestEntry, type DomainEntry } from "./domains.js";
import { toErrorResult, type McpToolResult } from "./errors.js";
import { SapApiClient, type ApiClientOptions, type Logger } from "./http/client.js";
import type { DomainAuthConfig } from "./http/auth.js";

export { SapApiError } from "./errors.js";
export type { McpToolResult } from "./errors.js";
export { sanitizeHeaders } from "./redaction.js";
export { unwrapODataResponse, type UnwrappedResult } from "./http/codec.js";
export { SapApiClient } from "./http/client.js";
export type {
  ApiClientOptions,
  ApiResponse,
  BinaryPayload,
  ClientTelemetry,
  HttpMethod,
  LogLevel,
  Logger,
  RequestContext,
  RequestOptions,
  SapClient,
} from "./http/client.js";
export type { BearerAuthConfig, DomainAuthConfig, OAuth2AuthConfig, OpenConnectorsAuthConfig } from "./http/auth.js";

/** Default byte cap for model-facing result text (MCP_MAX_RESULT_BYTES). */
export const DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;

function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;
  // Decoding a cut buffer may end in a partial character; drop it.
  return buffer.subarray(0, maxBytes).toString("utf8").replace(/�+$/, "");
}

/**
 * Formats data into an MCP tool success result. Collections truncated to
 * `maxResults` get a pagination note; text above `maxResultBytes` is cut with
 * a note so a single result cannot flood the model's context.
 */
export function createMcpSuccessResult(
  data: unknown,
  hasMore?: boolean,
  maxResults?: number,
  maxResultBytes: number = DEFAULT_MAX_RESULT_BYTES,
): McpToolResult {
  let text = JSON.stringify(data, null, 2) ?? "null";
  if (Buffer.byteLength(text, "utf8") > maxResultBytes) {
    text = `${truncateUtf8(text, maxResultBytes)}\n\n[Note: Result truncated at ${maxResultBytes} bytes (MCP_MAX_RESULT_BYTES). Narrow the request with $select, $filter or $top.]`;
  }
  if (hasMore) {
    const limitNote = maxResults ? ` to ${maxResults} items` : "";
    text += `\n\n[Note: Results truncated${limitNote}. Use pagination parameters ($skip, $top, $skiptoken) to retrieve more records.]`;
  }
  return { content: [{ type: "text", text }], isError: false };
}

/** Formats any error into an MCP tool error result with a stable `[CODE]` prefix. */
export function createMcpErrorResult(error: unknown): McpToolResult {
  return toErrorResult(error);
}

export function createApiClient(options: ApiClientOptions): SapApiClient {
  return new SapApiClient(options);
}

function authFor(entry: DomainEntry, env: EnvConfig): DomainAuthConfig | undefined {
  const block = domainConfig(env, entry);
  if (entry.auth === "open-connectors") {
    const oc = block as OpenConnectorsDomainConfig;
    return oc.userSecret && oc.orgSecret
      ? { type: "open-connectors", userSecret: oc.userSecret, orgSecret: oc.orgSecret }
      : undefined;
  }
  const oauth = block as OAuthDomainConfig;
  return oauth.tokenUrl && oauth.clientId && oauth.clientSecret
    ? { type: "oauth2", tokenUrl: oauth.tokenUrl, clientId: oauth.clientId, clientSecret: oauth.clientSecret }
    : undefined;
}

/**
 * Creates a domain-configured client from the parsed configuration.
 *
 * @param domainKey - "cloud-integration", "api-management", "event-mesh",
 *                    "integration-assessment", "open-connectors" or "edge-integration-cell".
 */
export function createDomainApiClient(
  domainKey: string,
  env: EnvConfig,
  logger?: Logger,
  overrides: Partial<ApiClientOptions> = {},
): SapApiClient {
  const entry = manifestEntry(domainKey);
  if (!entry) throw new Error(`Unknown domain key: "${domainKey}".`);
  const baseUrl = domainConfig(env, entry).url;
  if (!baseUrl) {
    throw new Error(`Cannot create API client for domain "${domainKey}": base URL is not configured in environment.`);
  }
  const r = env.resilience;
  return new SapApiClient({
    baseUrl,
    domain: entry.key,
    auth: authFor(entry, env),
    csrfEnabled: entry.csrf.enabled,
    csrfFetchPath: entry.csrf.fetchPath,
    maxResults: env.maxResults,
    timeoutMs: r?.timeoutMs,
    retry: r
      ? {
          maxAttempts: r.retryMaxAttempts,
          baseDelayMs: r.retryBaseDelayMs,
          maxDelayMs: r.retryMaxDelayMs,
          maxRetryAfterMs: r.retryMaxRetryAfterMs,
        }
      : undefined,
    circuitBreaker: r ? { failureThreshold: r.circuitFailureThreshold, resetMs: r.circuitResetMs } : undefined,
    bulkhead: r ? { maxConcurrent: r.maxConcurrency, maxQueue: r.maxQueue } : undefined,
    rateLimit: r ? { perMinute: r.rateLimitPerMinute, burst: r.rateLimitBurst } : undefined,
    maxResponseBytes: r?.maxResponseBytes,
    logger,
    ...overrides,
  });
}
