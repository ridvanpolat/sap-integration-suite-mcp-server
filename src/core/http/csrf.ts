/**
 * src/core/http/csrf.ts
 *
 * SAP CSRF handshake (`X-CSRF-Token: Fetch` via HEAD, falling back to GET)
 * with its session cookie jar. Refresh is single-flight and never caches a
 * failure; invalidation only clears the token that actually failed (R6);
 * the GET fallback runs under a fresh deadline and probe bodies are always
 * cancelled.
 */

import { SapApiError } from "../errors.js";
import { redactUrl } from "../redaction.js";
import { DeadlineExceededError, NetworkError, fetchAttempt, type FetchLike } from "./transport.js";
import { raceSignal } from "./resilience.js";

export interface CsrfState {
  readonly token: string;
  readonly cookies: readonly string[];
}

export interface CsrfManagerDeps {
  readonly url: string;
  readonly timeoutMs: number;
  /** Authorization header for the handshake (the token may be refreshed in between). */
  readonly authorization: () => Promise<string | undefined>;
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

  /** Returns the cached token or performs the handshake (single flight). */
  async get(signal?: AbortSignal, forceRefresh = false): Promise<CsrfState> {
    if (this.cached && !forceRefresh) return this.cached;
    this.inflight ??= this.handshake().finally(() => {
      this.inflight = undefined;
    });
    return raceSignal(this.inflight, signal);
  }

  /** Clears the cache only if it still holds `token` (a concurrent refresh is kept). */
  invalidate(token?: string): void {
    if (token === undefined || this.cached?.token === token) this.cached = undefined;
  }

  private async probe(method: "HEAD" | "GET"): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json", "X-CSRF-Token": "Fetch" };
    const authorization = await this.deps.authorization();
    if (authorization) headers["Authorization"] = authorization;
    const { response } = await fetchAttempt({
      url: this.deps.url,
      init: { method, headers },
      timeoutMs: this.deps.timeoutMs,
      read: "headers",
      maxBytes: 0,
      fetchImpl: this.deps.fetchImpl,
    });
    return response;
  }

  private async handshake(): Promise<CsrfState> {
    this.deps.log?.("debug", `Fetching CSRF token from ${redactUrl(this.deps.url)}`);
    let response: Response | undefined;
    try {
      response = await this.probe("HEAD");
    } catch (err) {
      this.deps.log?.(
        "debug",
        `CSRF HEAD probe failed (${err instanceof Error ? err.message : String(err)}), falling back to GET`,
      );
    }
    try {
      if (!response || response.status === 405) response = await this.probe("GET");
    } catch (err) {
      this.deps.onRefresh?.("failure");
      const timedOut = err instanceof DeadlineExceededError;
      throw new SapApiError({
        message: `CSRF token handshake failed: ${err instanceof Error ? err.message : String(err)}`,
        status: timedOut ? 504 : 0,
        statusText: timedOut ? "Gateway Timeout" : "Network Error",
        url: this.deps.url,
        method: "HEAD/GET",
        code: timedOut ? "UPSTREAM_TIMEOUT" : err instanceof NetworkError ? "UPSTREAM_NETWORK_ERROR" : "UPSTREAM_ERROR",
        cause: err,
      });
    }

    const token = response.headers.get("x-csrf-token");
    if (!token || token.toLowerCase() === "required") {
      this.deps.onRefresh?.("failure");
      throw new SapApiError({
        message: `SAP service did not return an X-CSRF-Token header (Status: ${response.status} ${response.statusText})`,
        status: response.status,
        statusText: response.statusText,
        url: this.deps.url,
        method: "HEAD/GET",
      });
    }
    const state: CsrfState = { token, cookies: parseCookies(response) };
    this.cached = state;
    this.deps.onRefresh?.("success");
    this.deps.log?.("debug", `CSRF token acquired with ${state.cookies.length} session cookie(s)`);
    return state;
  }
}
