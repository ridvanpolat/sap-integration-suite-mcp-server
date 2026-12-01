/**
 * src/core/http/url.ts
 *
 * Resolves request paths against a domain base URL. Absolute URLs are only
 * accepted for the configured origin, because credentials are attached to
 * every request (S7). Relative paths are joined so a base URL that already
 * ends with the service's API path is not duplicated (N3).
 */

import { SapApiError } from "../errors.js";

export type QueryParams = Record<string, string | number | boolean | undefined>;

/**
 * Joins a base path and a request path, collapsing the longest overlap between
 * the end of the base path and the start of the request path
 * (`/api/v1` + `/api/v1/X` -> `/api/v1/X`).
 */
export function joinPaths(basePath: string, requestPath: string): string {
  const baseSegments = basePath.split("/").filter((s) => s.length > 0);
  const requestSegments = requestPath.replace(/^\/+/, "").split("/");
  let overlap = 0;
  for (let k = Math.min(baseSegments.length, requestSegments.length); k > 0; k--) {
    const tail = baseSegments.slice(-k);
    if (tail.every((segment, i) => segment === requestSegments[i])) {
      overlap = k;
      break;
    }
  }
  return `/${[...baseSegments, ...requestSegments.slice(overlap)].join("/")}`;
}

/** Builds the absolute request URL; throws `UPSTREAM_URL_REJECTED` for foreign absolute URLs. */
export function buildRequestUrl(baseUrl: string, path: string, query?: QueryParams, method = "GET"): string {
  const base = new URL(baseUrl);
  let target: string;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
    let absolute: URL | undefined;
    try {
      absolute = new URL(path);
    } catch {
      absolute = undefined;
    }
    if (!absolute || absolute.origin !== base.origin || absolute.username || absolute.password) {
      throw new SapApiError({
        message: `Absolute URL outside the configured origin ${base.origin} was rejected`,
        status: 0,
        statusText: "URL Rejected",
        url: absolute ? absolute.toString() : base.toString(),
        method,
        code: "UPSTREAM_URL_REJECTED",
      });
    }
    target = absolute.toString();
  } else {
    const queryStart = path.indexOf("?");
    const pathOnly = queryStart === -1 ? path : path.slice(0, queryStart);
    const search = queryStart === -1 ? "" : path.slice(queryStart);
    target = `${base.origin}${joinPaths(base.pathname, pathOnly)}${search}`;
  }

  const url = new URL(target);
  if (query) {
    for (const [key, val] of Object.entries(query)) {
      if (val !== undefined && val !== null) url.searchParams.append(key, String(val));
    }
  }
  return url.toString();
}
