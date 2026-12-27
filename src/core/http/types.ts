/**
 * src/core/http/types.ts
 *
 * Public types of the SAP API client.
 */

import type { SapService } from "../domains.js";
import type { SapApiError } from "../errors.js";
import type { DomainAuthConfig } from "./auth.js";
import type { CircuitState, RetryPolicy } from "./resilience.js";
import type { FetchLike } from "./transport.js";
import type { QueryParams } from "./url.js";
import type { LogLevel } from "../logger.js";

export type { LogLevel };
/** `(level, message)` logging function of the client (wired to the structured logger by the runtime). */
export type Logger = (level: LogLevel, message: string) => void;
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

/** Optional hooks for metrics and tracing (wired by the runtime). */
export interface ClientTelemetry {
  onAttempt?(sample: {
    method: string;
    outcome: number | "timeout" | "network" | "cancelled" | "too_large";
    durationMs: number;
    /** Path with masked query values. */
    path: string;
    /** 1 for the first attempt of a request. */
    attempt: number;
    /** Identifiers of the tool call that issued the request (caller, correlation and trace ids). */
    log?: Readonly<Record<string, unknown>>;
  }): void;
  onRetry?(reason: "status" | "network" | "unauthorized" | "csrf"): void;
  /** The request rate limit delayed or refused a request, or SAP's Retry-After paused the domain. */
  onRateLimit?(event: "delayed" | "rejected" | "paused"): void;
  onCircuitStateChange?(state: CircuitState): void;
  onTokenRefresh?(outcome: "success" | "failure"): void;
  onCsrfRefresh?(outcome: "success" | "failure"): void;
}

export interface ApiClientOptions {
  baseUrl: string;
  /** Domain key used in spans and metrics. */
  domain?: string;
  auth?: DomainAuthConfig;
  /** CSRF handshake for mutating requests (default true). */
  csrfEnabled?: boolean;
  /**
   * Published services behind the base URL, each with its own CSRF token. The part of the base URL
   * that belongs to one of them is removed, so every service is reached from the same configuration.
   * Default: one service at the base URL.
   */
  services?: readonly SapService[];
  /** Collection items returned before truncation (context window guard). */
  maxResults?: number;
  /** Deadline per attempt covering headers and body (default 30 000 ms). */
  timeoutMs?: number;
  logger?: Logger;
  fetch?: FetchLike;
  retry?: Partial<RetryPolicy>;
  /** failureThreshold 0 disables the breaker. */
  circuitBreaker?: { failureThreshold: number; resetMs: number };
  /** maxConcurrent 0 disables the bulkhead. */
  bulkhead?: { maxConcurrent: number; maxQueue: number };
  /** Upper bound for any response body (default 16 MiB). */
  maxResponseBytes?: number;
  /** Requests per minute to this SAP service with a burst allowance; perMinute 0 disables the limit. */
  rateLimit?: { perMinute: number; burst: number };
  telemetry?: ClientTelemetry;
}

export interface RequestOptions {
  method?: HttpMethod;
  path: string;
  query?: QueryParams;
  headers?: Record<string, string>;
  body?: unknown;
  skipCsrf?: boolean;
  skipUnwrap?: boolean;
  /**
   * "binary": successful bodies are returned as a base64 BinaryPayload.
   * "content": the body is something SAP passes on, such as a message. It is returned as it is: HTML is
   * no error page, and nothing is taken out of a JSON envelope. Paths ending in `$value` always work so.
   * "text": SAP documents a text, and no form for it. What it calls JSON and isn't is a text then.
   */
  responseType?: "auto" | "binary" | "content" | "text";
  /** Per-request body limit (tightens the client limit). */
  maxResponseBytes?: number;
  /** Cancels the request (MCP cancellation, client disconnect). */
  signal?: AbortSignal;
  /** Identifiers for the request log; never sent to SAP. */
  log?: Readonly<Record<string, unknown>>;
  requests?: RequestCounter;
  /** The change inside this request, where SAP takes it only in an envelope. A plan shows it (ADR 0021). */
  carries?: { readonly method: HttpMethod; readonly path: string; readonly body: unknown };
  /** An error that SAP documents as an answer. It still rejects, and is no sign that the service has failed. */
  isAnswer?: (error: SapApiError) => boolean;
  /** Not a GET, and changes nothing all the same. Set for what a tool declares as a check (ADR 0024). */
  changesNothing?: boolean;
  /**
   * A read that the call can do without. It is sent once and waits for 10 seconds at most, and when it fails, that isn't
   * counted as a failure of the service. So it can't keep SAP from getting the request that matters (ADR 0024).
   */
  canFail?: boolean;
}

/** The requests of one tool call or resource read. Those for tokens are not among them. */
export interface RequestCounter {
  /** Sent, of any kind. */
  sent: number;
  /** Sent to change something, and not refused with 429. */
  changes: number;
  /** Of these changes, the ones that SAP refused with another 4xx. */
  refused: number;
  /** The OAuth2 client whose token the last request carried. */
  clientId?: string | undefined;
}

export const noRequests = (): RequestCounter => ({ sent: 0, changes: 0, refused: 0 });

export interface ApiResponse<T = unknown> {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  data: T;
  raw: unknown;
  hasMore?: boolean;
  totalCount?: number;
  nextPageToken?: string;
  url?: string;
}

export interface BinaryPayload {
  base64: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

/** Public request API shared by the client and its request-scoped views. */
export interface SapClient {
  request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>>;
  get<T = unknown>(path: string, query?: QueryParams, headers?: Record<string, string>): Promise<ApiResponse<T>>;
  post<T = unknown>(
    path: string,
    body?: unknown,
    query?: QueryParams,
    headers?: Record<string, string>,
  ): Promise<ApiResponse<T>>;
  put<T = unknown>(
    path: string,
    body?: unknown,
    query?: QueryParams,
    headers?: Record<string, string>,
  ): Promise<ApiResponse<T>>;
  patch<T = unknown>(
    path: string,
    body?: unknown,
    query?: QueryParams,
    headers?: Record<string, string>,
  ): Promise<ApiResponse<T>>;
  delete<T = unknown>(path: string, query?: QueryParams, headers?: Record<string, string>): Promise<ApiResponse<T>>;
}

export interface RequestContext {
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
  /** Identifiers of the tool call for the request log; never sent to SAP. */
  readonly log?: Readonly<Record<string, unknown>>;
  /** Shared by all requests of the tool call. */
  readonly requests?: RequestCounter;
  /** The call is classed as reading, so nothing but GET and the checks leaves the server. */
  readonly readOnly?: boolean;
  /** Paths of the checks that its tool declares (ADR 0024). */
  readonly checks?: readonly string[] | undefined;
}
