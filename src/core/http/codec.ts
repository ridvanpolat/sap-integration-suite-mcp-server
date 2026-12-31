/**
 * src/core/http/codec.ts
 *
 * Response decoding: JSON / text / HTML gateway pages, SAP error-message
 * extraction (OData v2 and v4), and OData collection unwrapping with the
 * `maxResults` context-window guard.
 */

export interface DecodedBody {
  readonly data: unknown;
  readonly isHtml: boolean;
  /** True when the body claimed to be JSON but did not parse. */
  readonly malformedJson: boolean;
}

const decoder = new TextDecoder();

/** A text that only quotes HTML, such as the error of a receiver, is not a page; nor is an empty answer. */
const isPage = (text: string, contentType: string) =>
  /^\s*<(?:!doctype\s+html|html)\b/i.test(text) || (contentType.includes("text/html") && /<html\b/i.test(text));

/**
 * The text between `<body>` and `</body>`. One pattern for all of it would look for the end anew from every
 * start, and a page can have a million of them.
 */
function bodyOf(page: string): string | undefined {
  const start = page.search(/<body>/i);
  const rest = start < 0 ? "" : page.slice(start);
  const end = rest.search(/<\/body>/i);
  if (end < 0) return undefined;
  return rest
    .slice(0, end)
    .replace(/<[^<>]+>/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * What a body is. `text`: SAP documents a text, so broken JSON is one. `content`: something SAP stores or passes on,
 * returned as it is even if it's HTML.
 */
export type BodyKind = "data" | "text" | "content";

export function decodeBody(bytes: Uint8Array, contentType: string, kind: BodyKind = "data"): DecodedBody {
  const text = decoder.decode(bytes);
  if (contentType.includes("application/json")) {
    if (text.trim().length === 0) return { data: null, isHtml: false, malformedJson: false };
    try {
      return { data: JSON.parse(text) as unknown, isHtml: false, malformedJson: false };
    } catch {
      if (kind === "data") return { data: null, isHtml: false, malformedJson: true };
    }
  }
  if (kind !== "content" && isPage(text, contentType)) {
    const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1];
    return {
      data: `[HTML Gateway Response: ${title || bodyOf(text) || "HTML Error Page"}]`,
      isHtml: true,
      malformedJson: false,
    };
  }
  return { data: text, isHtml: false, malformedJson: false };
}

/** SAP error message from OData v2 (`error.message.value`), v4 (`error.message`) or a text body. */
export function extractErrorMessage(data: unknown, fallback: string): string {
  if (data && typeof data === "object") {
    const error = (data as Record<string, unknown>)["error"];
    if (error && typeof error === "object") {
      const message = (error as Record<string, unknown>)["message"];
      if (typeof message === "string") return message;
      if (message && typeof message === "object") {
        const value = (message as Record<string, unknown>)["value"];
        if (typeof value === "string") return value;
      }
    }
    return fallback;
  }
  if (typeof data === "string" && data.length > 0) return data.length > 500 ? `${data.slice(0, 500)}…` : data;
  return fallback;
}

/** A number of entries that SAP gives as text or as a number. Anything else is as good as none. */
function countOf(value: unknown): number | undefined {
  const isCount = (typeof value === "string" || typeof value === "number") && /^\d+$/.test(String(value));
  return isCount && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

export interface UnwrappedResult<T = unknown> {
  data: T;
  hasMore: boolean;
  totalCount?: number;
  nextPageToken?: string;
}

/**
 * Unwraps SAP OData v2 and v4 responses, extracting entities, counts and
 * pagination tokens, and truncating collections to `maxResults`.
 */
export function unwrapODataResponse<T = unknown>(raw: unknown, maxResults = 50): UnwrappedResult<T> {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return { data: raw as T, hasMore: false };
  }

  const rec = raw as Record<string, unknown>;
  let unwrapped: unknown = raw;
  let totalCount: number | undefined;
  let nextPageToken: string | undefined;

  if ("d" in rec && rec["d"] !== null && typeof rec["d"] === "object") {
    const d = rec["d"] as Record<string, unknown>;
    if (Array.isArray(d["results"])) {
      unwrapped = d["results"];
      totalCount = countOf(d["__count"]);
      if (typeof d["__next"] === "string") nextPageToken = d["__next"];
    } else {
      unwrapped = d;
    }
  } else if (Array.isArray(rec["value"])) {
    unwrapped = rec["value"];
    totalCount = countOf(rec["@odata.count"]);
    if (typeof rec["@odata.nextLink"] === "string") nextPageToken = rec["@odata.nextLink"];
  }

  let hasMore = Boolean(nextPageToken);
  if (Array.isArray(unwrapped) && unwrapped.length > maxResults) {
    unwrapped = unwrapped.slice(0, maxResults);
    hasMore = true;
  }

  return { data: unwrapped as T, hasMore, totalCount, nextPageToken };
}
