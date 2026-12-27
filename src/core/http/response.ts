/**
 * src/core/http/response.ts
 *
 * Final-response handling of the SAP client: binary payloads, body decoding,
 * SAP error mapping, OData unwrapping, and transport-error mapping.
 */

import { createHash } from "node:crypto";
import { SapApiError } from "../errors.js";
import { decodeBody, extractErrorMessage, unwrapODataResponse, type BodyKind } from "./codec.js";
import { parseRetryAfter } from "./resilience.js";
import { BodyTooLargeError, DeadlineExceededError, NetworkError } from "./transport.js";
import type { ApiResponse, BinaryPayload, RequestOptions } from "./types.js";

function toRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/** Maps transport failures to SapApiError with stable codes (cancellation passes through). */
export function transportError(err: unknown, url: string, method: string): Error {
  if (err instanceof DeadlineExceededError) {
    return new SapApiError({
      message: err.message,
      status: 504,
      statusText: "Gateway Timeout",
      url,
      method,
      code: "UPSTREAM_TIMEOUT",
      cause: err,
    });
  }
  if (err instanceof BodyTooLargeError) {
    return new SapApiError({
      message: err.message,
      status: 413,
      statusText: "Payload Too Large",
      url,
      method,
      code: "PAYLOAD_TOO_LARGE",
    });
  }
  if (err instanceof NetworkError) {
    return new SapApiError({
      message: err.message,
      status: 500,
      statusText: "Internal Client Error",
      url,
      method,
      code: "UPSTREAM_NETWORK_ERROR",
      cause: err,
    });
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** Decodes a final response into an ApiResponse, or throws SapApiError for non-success statuses. */
export function toApiResponse<T>(
  response: Response,
  bytes: Uint8Array,
  options: RequestOptions,
  method: string,
  url: string,
  isBinary: boolean,
  maxResults: number,
): ApiResponse<T> {
  const headers = toRecord(response.headers);
  if (isBinary && response.ok) {
    const buffer = Buffer.from(bytes);
    const payload: BinaryPayload = {
      base64: buffer.toString("base64"),
      contentType: response.headers.get("content-type") || "application/octet-stream",
      sizeBytes: buffer.byteLength,
      sha256: createHash("sha256").update(buffer).digest("hex"),
    };
    return { status: response.status, statusText: response.statusText, headers, data: payload as T, raw: null, url };
  }

  // OData's $value is the stored value itself. A messaging request says so in its options.
  const isContent = response.ok && (options.responseType === "content" || new URL(url).pathname.endsWith("/$value"));
  const kind: BodyKind = isContent ? "content" : response.ok && options.responseType === "text" ? "text" : "data";
  const decoded = decodeBody(bytes, response.headers.get("content-type") || "", kind);
  if (!response.ok) {
    throw new SapApiError({
      message: extractErrorMessage(
        decoded.data,
        `SAP API Request Failed with status ${response.status} ${response.statusText}`,
      ),
      status: response.status,
      statusText: response.statusText,
      url,
      method,
      responseBody: decoded.data,
      isHtmlError: decoded.isHtml,
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
    });
  }
  if (decoded.malformedJson) {
    throw new SapApiError({
      message: "SAP returned a malformed JSON body",
      status: response.status,
      statusText: response.statusText,
      url,
      method,
      code: "UPSTREAM_INVALID_RESPONSE",
    });
  }
  if (decoded.isHtml) {
    // No API in specs/ answers with a page. A logon page after a redirect has status 200.
    throw new SapApiError({
      message: `SAP answered with a web page instead of data, as a wrong address or a logon page does: ${String(decoded.data)}`,
      status: response.status,
      statusText: response.statusText,
      url,
      method,
      isHtmlError: true,
      code: "UPSTREAM_INVALID_RESPONSE",
    });
  }
  if (options.skipUnwrap || isContent) {
    return {
      status: response.status,
      statusText: response.statusText,
      headers,
      data: decoded.data as T,
      raw: decoded.data,
      url,
    };
  }
  const unwrapped = unwrapODataResponse<T>(decoded.data, maxResults);
  return {
    status: response.status,
    statusText: response.statusText,
    headers,
    data: unwrapped.data,
    raw: decoded.data,
    hasMore: unwrapped.hasMore,
    totalCount: unwrapped.totalCount,
    nextPageToken: unwrapped.nextPageToken,
    url,
  };
}
