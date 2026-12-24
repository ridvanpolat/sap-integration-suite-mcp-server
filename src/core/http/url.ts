/**
 * src/core/http/url.ts
 *
 * Resolves request paths against a domain base URL. Absolute URLs are only
 * accepted for the configured origin, because credentials are attached to
 * every request (S7). Relative paths are joined so a base URL that already
 * ends with the service's API path is not duplicated (N3). With the published
 * service roots of a domain, `gatewayBase` removes that path from the base URL.
 */

import { ENVIRONMENT_HOSTS, type BtpEnvironment, type SapService } from "../domains.js";
import { SapApiError } from "../errors.js";
import { redactUrl } from "../redaction.js";

export type QueryParams = Record<string, string | number | boolean | undefined>;

const segmentsOf = (path: string): string[] => path.split("/").filter((s) => s.length > 0);

/**
 * The configured base URL without the part that belongs to a service root: the origin, plus the
 * path of a gateway in front of SAP. An operator may configure the host, or the URL of a service,
 * while a domain has several services at different roots.
 *   https://host/apiportal/api/1.0  ->  https://host
 *   https://gateway/sap/api/v1      ->  https://gateway/sap
 * What is removed is a whole root, or the start of the domain's first one; anything else could be
 * the path of the gateway (`https://gateway/api`).
 */
export function gatewayBase(baseUrl: string, roots: readonly string[]): string {
  const base = new URL(baseUrl);
  const path = segmentsOf(base.pathname);
  const belongsToRoot = (tail: string) => roots[0]?.startsWith(`${tail}/`) || roots.includes(tail);
  let kept = 0;
  while (kept < path.length && !belongsToRoot(`/${path.slice(kept).join("/")}`)) kept++;
  return [base.origin, ...path.slice(0, kept)].join("/");
}

/** Where the published services of a domain are reached with the configured base URL. */
export interface ServiceMap {
  /** Host, plus the path of a gateway or a runtime location. */
  readonly base: string;
  readonly services: readonly SapService[];
}

export function locateServices(baseUrl: string, services: readonly SapService[]): ServiceMap {
  const base = gatewayBase(
    baseUrl,
    services.map((service) => service.root),
  );
  const tied = services.filter((service) => service.onlyAt?.test(base));
  return { base, services: tied.length > 0 ? tied : services.filter((service) => !service.onlyAt) };
}

function serviceOf(url: string, { base, services }: ServiceMap): { service: SapService; resource: string } | undefined {
  const target = url.split(/[?#]/)[0] ?? "";
  const service = services.find(({ root }) => target === `${base}${root}` || target.startsWith(`${base}${root}/`));
  return service && { service, resource: target.slice(base.length + service.root.length + 1).split(/[/(]/)[0] ?? "" };
}

/** True when `url` is the root of a published service or a resource below it. */
export function isPublished(url: string, published: ServiceMap): boolean {
  return serviceOf(url, published) !== undefined;
}

/** Why SAP doesn't offer the request at the configured address; undefined when it does. */
export function whyNotOffered(url: string, published: ServiceMap): string | undefined {
  const found = serviceOf(url, published);
  if (!found) {
    const offered = published.services.map((service) => service.root).join(", ");
    return `SAP publishes no API at ${redactUrl(url)}, so nothing was sent. Published at this address: ${offered}.`;
  }
  const host = new URL(url).hostname;
  const here = (Object.keys(ENVIRONMENT_HOSTS) as BtpEnvironment[]).find((name) => ENVIRONMENT_HOSTS[name].test(host));
  const elsewhere = Object.entries(found.service.onlyIn ?? {}).find(
    ([environment, resources]) => environment !== here && resources.includes(found.resource),
  );
  if (!here || !elsewhere) return undefined;
  return `SAP offers ${found.resource} in the ${elsewhere[0]} environment only. This tenant runs in ${here}, so nothing was sent.`;
}

/**
 * Joins a base path and a request path, collapsing the longest overlap between
 * the end of the base path and the start of the request path
 * (`/api/v1` + `/api/v1/X` -> `/api/v1/X`).
 */
export function joinPaths(basePath: string, requestPath: string): string {
  const baseSegments = segmentsOf(basePath);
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
