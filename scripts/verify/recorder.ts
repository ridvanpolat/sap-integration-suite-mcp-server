/**
 * scripts/verify/recorder.ts
 *
 * The network side of a verification run: lets reads and token requests through and nothing else,
 * whatever a tool or a setting says, and notes the status and media type of each answer.
 */

import type { FetchLike } from "../../src/core/http/transport.js";

/** Media types that say nothing about a tenant. An integration flow can set one of its own. */
const COMMON_TYPES =
  /^(application\/(json|xml|atom\+xml|octet-stream|zip|gzip|x-gzip)|text\/(plain|xml|html|csv)|multipart\/mixed)$/;

/** Media type and character set of an answer, e.g. `text/plain; charset=utf-8`. */
export function mediaTypeOf(header: string | null): string {
  if (!header) return "none";
  const [type = "", ...parameters] = header.toLowerCase().split(";");
  if (!COMMON_TYPES.test(type.trim())) return "another type";
  const charset = /charset="?([a-z]+-[\d-]+)/.exec(parameters.join(";"))?.[1];
  return type.trim() + (charset ? `; charset=${charset}` : "");
}

export class Recorder {
  private statuses: string[] = [];
  private types = new Set<string>();

  constructor(
    private readonly inner: FetchLike,
    private readonly tokenUrls: ReadonlySet<string>,
  ) {}

  readonly fetch: FetchLike = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST" && this.tokenUrls.has(url)) return this.inner(url, init);
    if (method !== "GET") {
      this.statuses.push(`${method} not sent`);
      throw new Error(`A verification run only reads: ${method} was not sent`);
    }
    try {
      const response = await this.inner(url, init);
      this.statuses.push(String(response.status));
      this.types.add(mediaTypeOf(response.headers.get("content-type")));
      return response;
    } catch (error) {
      this.statuses.push("no answer");
      throw error;
    }
  };

  /** Statuses since the last call of this method. */
  takeStatuses(): string[] {
    const statuses = this.statuses;
    this.statuses = [];
    return statuses;
  }

  /** Media types since the last call of this method. */
  takeTypes(): string[] {
    const types = [...this.types].sort();
    this.types = new Set();
    return types;
  }
}

/** `["200", "404", "200"]` → `200 ×2, 404`. */
export function countOf(values: readonly string[], separator = ", "): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([value, count]) => (count > 1 ? `${value} ×${count}` : value)).join(separator);
}
