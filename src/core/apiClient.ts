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
import { fitJson } from "./fit.js";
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

/** Default byte cap for a result's text, and for its structured form (MCP_MAX_RESULT_BYTES). */
export const DEFAULT_MAX_RESULT_BYTES = 1024 * 1024;

/**
 * Formats data into the text of an MCP tool success result: JSON, and a note when something is
 * missing. Collections truncated to `maxResults` get a pagination note. A result above
 * `maxResultBytes` is shortened between two entries, so a single result cannot flood the model's
 * context and its JSON can always be parsed.
 */
export function createMcpSuccessResult(
  data: unknown,
  hasMore?: boolean,
  maxResults?: number,
  maxResultBytes: number = DEFAULT_MAX_RESULT_BYTES,
): McpToolResult {
  const fitted = fitJson(data, maxResultBytes, { indent: 2 });
  let text = fitted.text;
  if (fitted.shortened) {
    const shown =
      Array.isArray(data) && Array.isArray(fitted.value)
        ? `, with the first ${fitted.value.length} of ${data.length} entries`
        : "";
    text += `\n\n[Note: Result truncated at ${maxResultBytes} bytes (MCP_MAX_RESULT_BYTES)${shown}. Narrow the request with $select, $filter or $top.]`;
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
    services: entry.services,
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
