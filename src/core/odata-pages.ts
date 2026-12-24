/**
 * src/core/odata-pages.ts
 *
 * Reads an OData collection for the server's own use: without the context-window cut that
 * `client.get` applies, and across the pages SAP cuts a long list into. Used where SAP offers no
 * filter and the server has to pick from the list, and wherever a result says whether it is complete.
 */

import { unwrapODataResponse, type SapClient } from "./apiClient.js";
import type { QueryParams } from "./http/url.js";

export interface Collection<T> {
  readonly items: T[];
  /** Total number SAP reports (`$inlinecount=allpages`). */
  readonly total?: number;
  /** False when SAP has more of what was asked for than was read. */
  readonly complete: boolean;
}

/** SAP cuts a list at 1,000 entries, so this reads up to 5,000. */
const MAX_PAGES = 5;

/**
 * Query of the next page. Only the options of SAP's link are used, never its host or path, so the
 * request stays on the configured route also behind a gateway.
 */
function nextQuery(link: string, query: QueryParams): QueryParams | undefined {
  try {
    const options = Object.fromEntries(new URL(link, "https://next.invalid/").searchParams);
    return Object.keys(options).length > 0 ? { ...query, ...options } : undefined;
  } catch {
    return undefined;
  }
}

export async function readCollection<T>(
  client: SapClient,
  path: string,
  query: QueryParams = {},
  maxPages: number = MAX_PAGES,
): Promise<Collection<T>> {
  const items: T[] = [];
  const wanted = Number(query["$top"] ?? Number.POSITIVE_INFINITY);
  let total: number | undefined;
  let page: QueryParams = query;
  for (let read = 1; ; read++) {
    const res = await client.request<unknown>({ method: "GET", path, query: page, skipUnwrap: true });
    const { data, totalCount, nextPageToken } = unwrapODataResponse<unknown>(res.data, Number.MAX_SAFE_INTEGER);
    if (Array.isArray(data)) items.push(...(data as T[]));
    total ??= totalCount;
    if (!nextPageToken || items.length >= wanted) return { items: items.slice(0, wanted), total, complete: true };
    const next = read < maxPages ? nextQuery(nextPageToken, query) : undefined;
    if (!next) return { items, total, complete: false };
    page = next;
  }
}

/**
 * Entries of a collection that SAP offers no filter for, picked by the server and cut to `limit`
 * as `client.get` cuts a page. `hasMore` is also true when SAP has more pages than were read.
 */
export async function pickFromCollection<T>(
  client: SapClient,
  path: string,
  matches: (item: T, index: number) => boolean,
  limit: number,
): Promise<{ data: T[]; hasMore: boolean }> {
  const { items, complete } = await readCollection<T>(client, path);
  const found = items.filter(matches);
  return { data: found.slice(0, limit), hasMore: !complete || found.length > limit };
}
