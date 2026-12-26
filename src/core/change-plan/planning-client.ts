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

  constructor(private readonly client: SapClient) {
    super();
  }

  async request<T = unknown>(options: RequestOptions): Promise<ApiResponse<T>> {
    const { method = "GET", path, query, headers, body, carries } = options;
    if (method === "GET") return this.client.request<T>(options);
    this.change ??= carries ?? { method, path, query, headers, body };
    throw new Error("A plan sends no change");
  }
}
