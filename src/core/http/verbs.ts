/**
 * src/core/http/verbs.ts
 *
 * HTTP verb helpers shared by the SAP client and its request-scoped views.
 */

import { transportError } from "./response.js";
import { DeadlineExceededError } from "./transport.js";
import type { ApiResponse, RequestContext, RequestOptions, SapClient } from "./types.js";
import type { QueryParams } from "./url.js";

/** Time for everything that a call reads besides, with all waits. */
export const OPTIONAL_READS_MS = 10_000;

/** Ends with the first of these signals, and with its reason. */
function firstOf(...signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal | undefined {
  const given = signals.filter((signal) => signal !== undefined);
  return given.length > 1 ? AbortSignal.any(given) : given[0];
}

export abstract class RequestVerbs implements SapClient {
  abstract request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>>;
  get<T = unknown>(path: string, query?: QueryParams, headers?: Record<string, string>) {
    return this.request<T>({ method: "GET", path, query, headers });
  }
  post<T = unknown>(path: string, body?: unknown, query?: QueryParams, headers?: Record<string, string>) {
    return this.request<T>({ method: "POST", path, body, query, headers });
  }
  put<T = unknown>(path: string, body?: unknown, query?: QueryParams, headers?: Record<string, string>) {
    return this.request<T>({ method: "PUT", path, body, query, headers });
  }
  patch<T = unknown>(path: string, body?: unknown, query?: QueryParams, headers?: Record<string, string>) {
    return this.request<T>({ method: "PATCH", path, body, query, headers });
  }
  delete<T = unknown>(path: string, query?: QueryParams, headers?: Record<string, string>) {
    return this.request<T>({ method: "DELETE", path, query, headers });
  }
}

/**
 * View for what a call reads besides, and can do without. Its time runs from now on and is the same for all of it: the
 * waits in the queue and for the request rate, a sign-in, and each request (ADR 0005).
 */
export class OptionalReads extends RequestVerbs {
  private readonly end = performance.now() + OPTIONAL_READS_MS;
  constructor(private readonly client: Pick<SapClient, "request">) {
    super();
  }
  async request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>> {
    const timeIsUp = new DeadlineExceededError(OPTIONAL_READS_MS);
    const limit = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const left = this.end - performance.now();
      if (left <= 0) throw timeIsUp;
      timer = setTimeout(() => limit.abort(timeIsUp), left);
      return await this.client.request<T>({ ...options, signal: firstOf(options.signal, limit.signal), canFail: true });
    } catch (err) {
      // An error of the request itself is one of SAP's already. This is for a wait before it.
      throw transportError(err, options.path, options.method ?? "GET");
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Request-scoped view: same state as the base client, caller's signal and headers. */
export class ScopedClient extends RequestVerbs {
  constructor(
    private readonly base: Pick<SapClient, "request">,
    private readonly context: RequestContext,
  ) {
    super();
  }
  async request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>> {
    const method = (options.method ?? "GET").toUpperCase();
    const isCheck = method === "POST" && this.context.checks?.includes(options.path) === true;
    // A wrong classification must not end in a change that nobody was asked about or recorded.
    if (this.context.readOnly && method !== "GET" && !isCheck) {
      throw new Error(`This call is classed as reading, so it can't send ${method}. Nothing was sent.`);
    }
    return this.base.request<T>({
      ...options,
      changesNothing: isCheck,
      signal: firstOf(options.signal, this.context.signal),
      headers: { ...this.context.headers, ...options.headers },
      log: options.log ?? this.context.log,
      requests: options.requests ?? this.context.requests,
    });
  }
}
