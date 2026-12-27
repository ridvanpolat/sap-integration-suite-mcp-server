/**
 * src/core/http/verbs.ts
 *
 * HTTP verb helpers shared by the SAP client and its request-scoped views.
 */

import type { ApiResponse, RequestContext, RequestOptions, SapClient } from "./types.js";
import type { QueryParams } from "./url.js";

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

/** View for what a call reads besides, and can do without. */
export class OptionalReads extends RequestVerbs {
  constructor(private readonly client: Pick<SapClient, "request">) {
    super();
  }
  request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>> {
    return this.client.request<T>({ ...options, canFail: true });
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
      signal: options.signal ?? this.context.signal,
      headers: { ...this.context.headers, ...options.headers },
      log: options.log ?? this.context.log,
      requests: options.requests ?? this.context.requests,
    });
  }
}
