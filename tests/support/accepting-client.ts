/**
 * tests/support/accepting-client.ts
 *
 * An SAP that accepts every request, and what it got: with the bodies, which the recorder of the
 * characterization harness leaves out.
 */

import type { ApiResponse, RequestOptions } from "../../src/core/http/types.js";
import { RequestVerbs } from "../../src/core/http/verbs.js";

export class AcceptingClient extends RequestVerbs {
  readonly requests: RequestOptions[] = [];

  /** `read`: what a request with GET finds. */
  constructor(private readonly read: (path: string) => unknown = () => ({})) {
    super();
  }

  request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>> {
    this.requests.push(options);
    const { method = "GET", path } = options;
    const answer = { status: 200, statusText: "OK", headers: { "x-message-id": "m-1" }, raw: undefined };
    const data = path.endsWith("/$batch") ? "HTTP/1.1 204 No Content" : method === "GET" ? this.read(path) : {};
    return Promise.resolve({ ...answer, data: data as T });
  }

  /** The requests that would change something. */
  get changes(): RequestOptions[] {
    return this.requests.filter(({ method = "GET" }) => method !== "GET");
  }
}
