/**
 * src/core/change-plan/planning-client.ts
 *
 * Lets a tool run up to its first change (docs/adr/0021): what reads is sent, and the first request that
 * would change something is noted and never sent. So a plan checks the arguments as the tool does, and
 * knows the object from the request itself.
 */

import type { ApiResponse, RequestOptions, SapClient } from "../http/types.js";
import { RequestVerbs } from "../http/verbs.js";
import type { ChangeRequest } from "./state.js";

export class PlanningClient extends RequestVerbs {
  /** The first request that wasn't sent. */
  change: ChangeRequest | undefined;
  private readonly answers = new Map<string, Promise<ApiResponse<unknown>>>();

  constructor(
    private readonly client: SapClient,
    /** Throws for a request that couldn't be sent, so that nobody is asked about it. */
    private readonly check: (request: RequestOptions) => void = () => undefined,
  ) {
    super();
  }

  async request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>> {
    const { method = "GET", path, query, headers, body, carries } = options;
    if (method === "GET") return (await this.read(options)) as ApiResponse<T>;
    this.check(options);
    // The client that sends takes null for no body.
    this.change ??= carries ?? { method, path, query, headers, body: body ?? undefined };
    throw new Error("A plan sends no change");
  }

  /**
   * Asks SAP once for the same thing. Some tools send back what they have read, and the state has to be that of
   * the same object, also when somebody changes it meanwhile.
   */
  private read(options: RequestOptions): Promise<ApiResponse<unknown>> {
    const { path, query = {}, headers = {}, responseType, skipUnwrap, maxResponseBytes } = options;
    const key = JSON.stringify([path, query, headers, responseType, skipUnwrap, maxResponseBytes]);
    let answer = this.answers.get(key);
    if (!answer) this.answers.set(key, (answer = this.client.request(options)));
    return answer;
  }
}
