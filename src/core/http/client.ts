/**
 * src/core/http/client.ts
 *
 * SAP API client: orchestrates one logical request through the bulkhead,
 * the circuit breaker and up to `retry.maxAttempts` attempts (idempotent
 * methods only), with one OAuth2 refresh on 401 and one CSRF refresh on 403.
 * Every attempt waits for a slot of the request rate limit, and a 429 from SAP
 * pauses all requests to the service for its Retry-After.
 * `withContext()` returns a request-scoped view that carries the caller's
 * cancellation signal and correlation headers while sharing all state.
 */

import { SapApiError, ToolInputError } from "../errors.js";
import { redactUrl, sanitizeHeaders } from "../redaction.js";
import { createAuthProvider, OAuth2ClientCredentialsProvider, type AuthProvider } from "./auth.js";
import { toApiResponse, transportError } from "./response.js";
import { RequestVerbs, ScopedClient } from "./verbs.js";
import { CsrfTokens, type ServiceCsrf } from "./csrf.js";
import {
  Bulkhead,
  BulkheadRejectedError,
  CircuitBreaker,
  DEFAULT_RETRY_POLICY,
  RETRYABLE_STATUSES,
  RateLimitExceededError,
  RateLimiter,
  backoffDelay,
  parseRetryAfter,
  sleep,
  type CircuitState,
  type RetryPolicy,
} from "./resilience.js";
import {
  BodyTooLargeError,
  DeadlineExceededError,
  NetworkError,
  fetchAttempt,
  type AttemptResult,
  type FetchLike,
} from "./transport.js";
import { buildRequestUrl, locateServices, whyNotOffered, type ServiceMap } from "./url.js";
import { upstreamAttributes, withUpstreamSpan } from "../tracing.js";
import type {
  ApiClientOptions,
  ApiResponse,
  ClientTelemetry,
  HttpMethod,
  LogLevel,
  Logger,
  RequestContext,
  RequestOptions,
  SapClient,
} from "./types.js";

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
} from "./types.js";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

interface AttemptPlan {
  readonly method: HttpMethod;
  readonly url: string;
  /** Whether it may be sent again after a failure that could pass. */
  readonly repeatable: boolean;
  readonly timeoutMs: number;
  /** CSRF token of the service a write goes to; undefined for reads and services without one. */
  readonly csrf?: ServiceCsrf;
  readonly isBinary: boolean;
  readonly maxBytes: number;
}

interface RetryState {
  retries: number;
  authRetried: boolean;
  csrfRetried: boolean;
  /** Attempts sent so far, of any kind. */
  attempts: number;
}

/** Without a list of services, the base URL is the only one and hands out the token. */
const ONE_SERVICE = [{ root: "", csrf: "fetch" }] as const;

/** Longest wait for a read that the call can do without. */
const OPTIONAL_READ_TIMEOUT_MS = 10_000;

/** Pause after a 429 that names no Retry-After. */
const DEFAULT_THROTTLE_PAUSE_MS = 1_000;

/** SAP's answer says that it changed nothing. After a timeout (408) or an error of its own, nobody knows. */
const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 408;

/** Serializes a request body; objects become JSON unless a Content-Type was set. */
function encodeBody(body: unknown, headers: Record<string, string>): string | Uint8Array | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string" || body instanceof Uint8Array) return body;
  headers["Content-Type"] ??= "application/json";
  return JSON.stringify(body);
}

export class SapApiClient extends RequestVerbs {
  private readonly baseUrl: string;
  /** Published services of the domain; undefined for a client without a list of them. */
  private readonly published?: ServiceMap;
  private readonly domain: string;
  private readonly maxResults: number;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly retry: RetryPolicy;
  private readonly logger: Logger;
  private readonly fetchImpl?: FetchLike;
  private readonly telemetry: ClientTelemetry;
  private readonly authProvider: AuthProvider;
  private readonly csrf: CsrfTokens;
  private readonly breaker: CircuitBreaker;
  private readonly bulkhead: Bulkhead;
  private readonly limiter: RateLimiter;

  constructor(options: ApiClientOptions) {
    super();
    this.published = options.services && locateServices(options.baseUrl, options.services);
    this.baseUrl = this.published?.base ?? options.baseUrl.replace(/\/+$/, "");
    this.domain = options.domain ?? new URL(this.baseUrl).host;
    this.maxResults = options.maxResults ?? 50;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxResponseBytes = options.maxResponseBytes ?? 16 * 1024 * 1024;
    this.retry = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.logger = options.logger ?? (() => undefined);
    this.fetchImpl = options.fetch;
    this.telemetry = options.telemetry ?? {};
    const log = (level: "debug" | "warn", message: string) => this.log(level, message);
    this.authProvider = createAuthProvider(options.auth, {
      timeoutMs: this.timeoutMs,
      retry: this.retry,
      fetchImpl: this.fetchImpl,
      log,
      onTokenRefresh: (outcome) => this.telemetry.onTokenRefresh?.(outcome),
    });
    const services = options.csrfEnabled === false ? [] : (this.published?.services ?? ONE_SERVICE);
    this.csrf = new CsrfTokens(this.baseUrl, services, {
      timeoutMs: this.timeoutMs,
      fetchImpl: this.fetchImpl,
      log,
      onRefresh: (outcome) => this.telemetry.onCsrfRefresh?.(outcome),
    });
    const breaker = options.circuitBreaker ?? { failureThreshold: 5, resetMs: 30_000 };
    this.breaker = new CircuitBreaker({ ...breaker, onStateChange: (s) => this.telemetry.onCircuitStateChange?.(s) });
    const bulkhead = options.bulkhead ?? { maxConcurrent: 16, maxQueue: 64 };
    this.bulkhead = new Bulkhead(bulkhead.maxConcurrent, bulkhead.maxQueue);
    this.limiter = new RateLimiter({
      perMinute: options.rateLimit?.perMinute ?? 0,
      burst: options.rateLimit?.burst ?? 1,
      maxWaitMs: this.timeoutMs,
      onEvent: (event) => this.telemetry.onRateLimit?.(event),
    });
  }

  private log(level: LogLevel, message: string): void {
    try {
      this.logger(level, message);
    } catch {
      // A failing logger must never fail a request.
    }
  }

  /** Current circuit state (cached health signal for readiness). */
  get circuitState(): CircuitState {
    return this.breaker.state;
  }

  /** The tenant's address without the parts that belong to a service, however it was configured. */
  get address(): string {
    return this.baseUrl;
  }

  /** The OAuth2 client of the access token in use, as long as there is one. */
  get clientId(): string | undefined {
    return this.authProvider.clientId;
  }

  /** Request-scoped view: same state, caller's signal and headers. */
  withContext(context: RequestContext): SapClient {
    return new ScopedClient(this, context);
  }

  /** Where a request goes. Throws when the configured address doesn't offer that. */
  urlOf({ method, path, query }: Pick<RequestOptions, "method" | "path" | "query">): string {
    const url = buildRequestUrl(this.baseUrl, path, query, method);
    const notOffered = this.published && whyNotOffered(url, this.published);
    if (notOffered) throw new ToolInputError(notOffered, "NOT_AVAILABLE", { quoted: true });
    return url;
  }

  /** OAuth2 access token (compatibility helper). */
  async getAccessToken(): Promise<string> {
    if (!(this.authProvider instanceof OAuth2ClientCredentialsProvider)) {
      throw new Error("Cannot get OAuth2 access token: client is not configured with OAuth2.");
    }
    return this.authProvider.getAccessToken();
  }

  async request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>> {
    const method = (options.method ?? "GET").toUpperCase() as HttpMethod;
    const url = this.urlOf({ ...options, method });
    let release: () => void;
    try {
      release = await this.bulkhead.acquire(options.signal);
    } catch (err) {
      if (err instanceof BulkheadRejectedError) {
        throw new SapApiError({
          message: err.message,
          status: 503,
          statusText: "Concurrency Limit",
          url,
          method,
          code: "CONCURRENCY_LIMIT",
        });
      }
      throw err;
    }
    try {
      const { canFail = false } = options;
      // After an outage a single request is the trial. That is for one that the call can't do without.
      if (canFail ? this.breaker.state === "open" : !this.breaker.tryAcquire()) {
        throw new SapApiError({
          message: `SAP service unavailable: circuit open after repeated failures (retry in ${Math.ceil(this.breaker.retryInMs() / 1000)}s)`,
          status: 503,
          statusText: "Circuit Open",
          url,
          method,
          code: "UPSTREAM_UNAVAILABLE",
          retryAfterMs: this.breaker.retryInMs(),
        });
      }
      let outcome: "success" | "failure" | "neutral" = "neutral";
      try {
        const response = await this.execute<T>(options, method, url);
        outcome = "success";
        return response;
      } catch (err) {
        const healthFailure =
          err instanceof SapApiError &&
          (err.code === "UPSTREAM_TIMEOUT" ||
            err.code === "UPSTREAM_NETWORK_ERROR" ||
            (err.status >= 500 && err.code !== "CONCURRENCY_LIMIT")) &&
          !options.isAnswer?.(err);
        outcome = healthFailure ? "failure" : "neutral";
        throw err;
      } finally {
        if (outcome === "success") this.breaker.onSuccess();
        else if (!canFail && outcome === "failure") this.breaker.onFailure();
        else if (!canFail) this.breaker.onNeutral();
      }
    } finally {
      release();
    }
  }

  /** The sign-in for an attempt, and the CSRF token if it is a write that needs one. */
  private async authorize(plan: AttemptPlan, state: RetryState, signal?: AbortSignal) {
    for (;;) {
      const signedIn = await this.authProvider.signIn(signal);
      try {
        return { ...signedIn, csrf: plan.csrf?.needed ? await plan.csrf.get(signedIn, signal) : undefined };
      } catch (err) {
        // When SAP doesn't take the access token any more, a write learns it from the handshake already.
        const refused = err instanceof SapApiError && err.status === 401;
        if (!refused || !this.signsInAgain(signedIn.authorization, plan, state)) throw err;
      }
    }
  }

  /** Drops an access token that SAP refused. True if the request may be repeated with another one, which is once. */
  private signsInAgain(authorization: string | undefined, plan: AttemptPlan, state: RetryState): boolean {
    if (!authorization || state.authRetried || !this.authProvider.invalidate(authorization)) return false;
    state.authRetried = true;
    this.telemetry.onRetry?.("unauthorized");
    this.log(
      "warn",
      `Received 401 for ${plan.method} ${redactUrl(plan.url)}; refreshing the access token and retrying once`,
    );
    return true;
  }

  private async buildHeaders(options: RequestOptions, plan: AttemptPlan, state: RetryState) {
    const { authorization, clientId, csrf } = await this.authorize(plan, state, options.signal);
    const headers: Record<string, string> = { Accept: plan.isBinary ? "*/*" : "application/json" };
    if (authorization) headers["Authorization"] = authorization;
    if (options.headers) Object.assign(headers, options.headers);
    if (csrf) {
      headers["X-CSRF-Token"] = csrf.token;
      if (csrf.cookies.length > 0) headers["Cookie"] = csrf.cookies.join("; ");
    }
    return { headers, authorization, clientId, csrfToken: csrf?.token };
  }

  private async execute<T>(options: RequestOptions, method: HttpMethod, url: string): Promise<ApiResponse<T>> {
    const plan: AttemptPlan = {
      method,
      url,
      repeatable: (method === "GET" || method === "HEAD") && !options.canFail,
      timeoutMs: options.canFail ? Math.min(this.timeoutMs, OPTIONAL_READ_TIMEOUT_MS) : this.timeoutMs,
      csrf: MUTATING.has(method) && !options.skipCsrf ? this.csrf.forUrl(url) : undefined,
      isBinary: options.responseType === "binary",
      maxBytes: Math.min(options.maxResponseBytes ?? this.maxResponseBytes, this.maxResponseBytes),
    };
    const state: RetryState = { retries: 0, authRetried: false, csrfRetried: false, attempts: 0 };
    const { requests, changesNothing } = options;
    const change = MUTATING.has(method) && !changesNothing ? requests : undefined;

    for (;;) {
      const signedIn = await this.buildHeaders(options, plan, state);
      const { headers, authorization, csrfToken } = signedIn;
      const body = encodeBody(options.body, headers);
      this.log("debug", `HTTP ${method} ${redactUrl(url)} [Headers: ${JSON.stringify(sanitizeHeaders(headers))}]`);

      try {
        await this.limiter.acquire(options.signal);
      } catch (err) {
        if (!(err instanceof RateLimitExceededError)) throw err;
        throw new SapApiError({
          message: err.message,
          status: 429,
          statusText: "Rate Limited",
          url,
          method,
          code: err.upstream ? "UPSTREAM_RATE_LIMITED" : "RATE_LIMITED",
          retryAfterMs: err.retryInMs,
        });
      }

      let result: AttemptResult;
      if (requests) {
        requests.sent++;
        requests.clientId = signedIn.clientId;
      }
      if (change) change.changes++;
      try {
        result = await this.attemptOnce(plan, headers, body, ++state.attempts, options);
      } catch (err) {
        if (err instanceof NetworkError && plan.repeatable && state.retries + 1 < this.retry.maxAttempts) {
          state.retries++;
          this.telemetry.onRetry?.("network");
          await sleep(backoffDelay(state.retries, this.retry), options.signal);
          continue;
        }
        throw transportError(err, url, method);
      }

      if (result.response.status === 429) {
        // The tenant is throttling: hold every request to this service back, not only this one.
        this.limiter.pause(parseRetryAfter(result.response.headers.get("retry-after")) ?? DEFAULT_THROTTLE_PAUSE_MS);
        if (change) change.changes--;
      } else if (change && isRefusal(result.response.status)) change.refused++;
      const delayMs = this.retryDelay(result.response, plan, state, authorization, csrfToken);
      if (delayMs === undefined)
        return toApiResponse<T>(result.response, result.body, options, method, url, plan.isBinary, this.maxResults);
      if (delayMs > 0) await sleep(delayMs, options.signal);
    }
  }

  /** One instrumented attempt: CLIENT span, trace headers, attempt metrics. */
  private async attemptOnce(
    plan: AttemptPlan,
    headers: Record<string, string>,
    body: string | Uint8Array | undefined,
    attempt: number,
    options: Pick<RequestOptions, "signal" | "log">,
  ): Promise<AttemptResult> {
    const { signal, log } = options;
    const path = redactUrl(plan.url);
    const started = Date.now();
    try {
      const result = await withUpstreamSpan(
        { ...upstreamAttributes(plan.method, plan.url), "sap.domain": this.domain },
        headers,
        async (span) => {
          const attempt = await fetchAttempt({
            url: plan.url,
            init: { method: plan.method, headers, body },
            timeoutMs: plan.timeoutMs,
            signal,
            read: "body",
            maxBytes: plan.maxBytes,
            fetchImpl: this.fetchImpl,
          });
          span.setAttribute("http.response.status_code", attempt.response.status);
          return attempt;
        },
      );
      this.telemetry.onAttempt?.({
        method: plan.method,
        outcome: result.response.status,
        durationMs: Date.now() - started,
        path,
        attempt,
        log,
      });
      return result;
    } catch (err) {
      const outcome =
        err instanceof DeadlineExceededError
          ? "timeout"
          : err instanceof NetworkError
            ? "network"
            : err instanceof BodyTooLargeError
              ? "too_large"
              : "cancelled";
      this.telemetry.onAttempt?.({
        method: plan.method,
        outcome,
        durationMs: Date.now() - started,
        path,
        attempt,
        log,
      });
      throw err;
    }
  }

  /**
   * Decides whether a response is retried: undefined means "finish with this
   * response"; a number is the delay before the next attempt (0 = immediately).
   */
  private retryDelay(
    response: Response,
    plan: AttemptPlan,
    state: RetryState,
    authorization?: string,
    csrfToken?: string,
  ): number | undefined {
    if (response.status === 401 && this.signsInAgain(authorization, plan, state)) return 0;
    if (response.status === 403 && !state.csrfRetried && plan.csrf?.retryAfterRefusal(response, csrfToken)) {
      state.csrfRetried = true;
      this.telemetry.onRetry?.("csrf");
      this.log(
        "warn",
        `Received 403 Forbidden for ${plan.method} ${redactUrl(plan.url)}. Fetching a new CSRF token and retrying...`,
      );
      return 0;
    }
    if (!RETRYABLE_STATUSES.has(response.status) || !plan.repeatable || state.retries + 1 >= this.retry.maxAttempts)
      return undefined;
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    if (retryAfter !== undefined && retryAfter > this.retry.maxRetryAfterMs) return undefined;
    state.retries++;
    this.telemetry.onRetry?.("status");
    return retryAfter ?? backoffDelay(state.retries, this.retry);
  }
}
