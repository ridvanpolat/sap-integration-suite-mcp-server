/**
 * src/core/http/csrf.ts
 *
 * SAP CSRF handshake: a GET of the service root with `X-CSRF-Token: Fetch`, as
 * SAP documents it, with its session cookie jar. Refresh is single-flight and
 * never caches a failure; invalidation only clears the token that actually
 * failed (R6); the body of the handshake response is always cancelled.
 *
 * A domain can have several services, each with its own token (docs/adr/0015):
 * `CsrfTokens` picks the one a write goes to. Token and session belong to the
 * client that signed in for them, which can change (docs/adr/0020).
 */

import type { SapService } from "../domains.js";
import { SapApiError } from "../errors.js";
import { redactUrl } from "../redaction.js";
import type { SignIn } from "./auth.js";
import { DeadlineExceededError, NetworkError, fetchAttempt, type FetchLike } from "./transport.js";
import { raceSignal } from "./resilience.js";
import { buildRequestUrl } from "./url.js";

export interface CsrfState {
  readonly token: string;
  readonly cookies: readonly string[];
}

export interface CsrfManagerDeps {
  readonly url: string;
  readonly timeoutMs: number;
  readonly fetchImpl?: FetchLike;
  readonly log?: (level: "debug" | "warn", message: string) => void;
  readonly onRefresh?: (outcome: "success" | "failure") => void;
}

function parseCookies(response: Response): string[] {
  const raw =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : (response.headers.get("set-cookie")?.split(/,(?=\s*[A-Za-z0-9_-]+=)/) ?? []);
  const byName = new Map<string, string>();
  for (const entry of raw) {
    const pair = entry.split(";")[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf("=");
    byName.set(eq === -1 ? pair : pair.slice(0, eq).trim(), pair);
  }
  return [...byName.values()];
}

export class CsrfManager {
  private cached?: CsrfState;
  private inflight?: Promise<CsrfState>;

  constructor(private readonly deps: CsrfManagerDeps) {}

  /** Returns the cached token or performs the handshake (single flight), with the Authorization header of the write. */
  async get(authorization: string | undefined, signal?: AbortSignal): Promise<CsrfState> {
    if (this.cached) return this.cached;
    this.inflight ??= this.handshake(authorization).finally(() => {
      this.inflight = undefined;
    });
    return raceSignal(this.inflight, signal);
  }

  /** Clears the cache only if it still holds `token` (a concurrent refresh is kept). */
  invalidate(token?: string): void {
    if (token === undefined || this.cached?.token === token) this.cached = undefined;
  }

  private async fetchToken(authorization: string | undefined): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json", "X-CSRF-Token": "Fetch" };
    if (authorization) headers["Authorization"] = authorization;
    const { response } = await fetchAttempt({
      url: this.deps.url,
      init: { method: "GET", headers },
      timeoutMs: this.deps.timeoutMs,
      read: "headers",
      maxBytes: 0,
      fetchImpl: this.deps.fetchImpl,
    });
    return response;
  }

  private async handshake(authorization: string | undefined): Promise<CsrfState> {
    this.deps.log?.("debug", `Fetching CSRF token from ${redactUrl(this.deps.url)}`);
    let response: Response;
    try {
      response = await this.fetchToken(authorization);
    } catch (err) {
      this.deps.onRefresh?.("failure");
      const timedOut = err instanceof DeadlineExceededError;
      throw new SapApiError({
        message: `CSRF token handshake failed: ${err instanceof Error ? err.message : String(err)}`,
        status: timedOut ? 504 : 0,
        statusText: timedOut ? "Gateway Timeout" : "Network Error",
        url: this.deps.url,
        method: "GET",
        code: timedOut ? "UPSTREAM_TIMEOUT" : err instanceof NetworkError ? "UPSTREAM_NETWORK_ERROR" : "UPSTREAM_ERROR",
        cause: err,
      });
    }

    const token = response.headers.get("x-csrf-token");
    if (!token || isTokenRequired(token)) {
      this.deps.onRefresh?.("failure");
      throw new SapApiError({
        message: `SAP service did not return an X-CSRF-Token header (Status: ${response.status} ${response.statusText})`,
        status: response.status,
        statusText: response.statusText,
        url: this.deps.url,
        method: "GET",
      });
    }
    const state: CsrfState = { token, cookies: parseCookies(response) };
    this.cached = state;
    this.deps.onRefresh?.("success");
    this.deps.log?.("debug", `CSRF token acquired with ${state.cookies.length} session cookie(s)`);
    return state;
  }
}

/** SAP answers a write without a valid token with 403 and `X-CSRF-Token: Required`. */
function isTokenRequired(header: string | null): boolean {
  return header?.toLowerCase() === "required";
}

/** The token of one service, and whether its writes need one. */
export class ServiceCsrf {
  private tokens: CsrfManager;
  private clientId: string | undefined;

  constructor(
    private readonly deps: CsrfManagerDeps,
    /** False for an "on-demand" service until SAP asks for a token. */
    public needed: boolean,
  ) {
    this.tokens = new CsrfManager(deps);
  }

  /** The token for a write with this sign-in. Another client gets a token and a session of its own. */
  get({ authorization, clientId }: SignIn, signal?: AbortSignal): Promise<CsrfState> {
    if (clientId !== this.clientId) {
      this.tokens = new CsrfManager(this.deps);
      this.clientId = clientId;
    }
    return this.tokens.get(authorization, signal);
  }

  /**
   * Decides whether a write that SAP refused with 403 is sent again with a fresh token: when it
   * carried a token, or when SAP asks for one that the service's definition doesn't mention.
   */
  retryAfterRefusal(response: Response, sentToken: string | undefined): boolean {
    if (sentToken !== undefined) {
      this.tokens.invalidate(sentToken);
      return true;
    }
    if (!isTokenRequired(response.headers.get("x-csrf-token"))) return false;
    this.needed = true;
    return true;
  }
}

/** The CSRF tokens of a domain, one per published service that hands them out. */
export class CsrfTokens {
  private readonly services: ReadonlyArray<{ readonly url: string; readonly csrf: ServiceCsrf }>;

  constructor(baseUrl: string, services: readonly SapService[], deps: Omit<CsrfManagerDeps, "url">) {
    this.services = services
      .filter((service) => service.csrf !== "none")
      .map((service) => {
        const url = buildRequestUrl(baseUrl, `${service.root}/`);
        return { url, csrf: new ServiceCsrf({ ...deps, url }, service.csrf === "fetch") };
      });
  }

  /** The service a request goes to; undefined when it has no token. */
  forUrl(url: string): ServiceCsrf | undefined {
    return this.services.find((service) => url.startsWith(service.url))?.csrf;
  }
}
