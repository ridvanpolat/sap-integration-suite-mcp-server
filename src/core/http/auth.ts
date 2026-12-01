/**
 * src/core/http/auth.ts
 *
 * Upstream authentication providers: OAuth2 client credentials, Open
 * Connectors header secrets and static bearer tokens. The OAuth2 provider
 * refreshes single-flight, never caches a failure, invalidates only the
 * credential that failed, and runs its token call under the same deadline
 * and retry policy as API calls.
 */

import { SapApiError, errorCodeForStatus } from "../errors.js";
import { truncateText } from "../redaction.js";
import { DeadlineExceededError, NetworkError, fetchAttempt, type FetchLike } from "./transport.js";
import {
  RETRYABLE_STATUSES,
  backoffDelay,
  parseRetryAfter,
  raceSignal,
  sleep,
  type RetryPolicy,
} from "./resilience.js";

export interface OAuth2AuthConfig {
  type: "oauth2";
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
}

export interface OpenConnectorsAuthConfig {
  type: "open-connectors";
  userSecret: string;
  orgSecret: string;
}

export interface BearerAuthConfig {
  type: "bearer";
  token: string;
}

export type DomainAuthConfig = OAuth2AuthConfig | OpenConnectorsAuthConfig | BearerAuthConfig;

export interface AuthProvider {
  /** Authorization header value; undefined when no authentication is configured. */
  authorization(signal?: AbortSignal): Promise<string | undefined>;
  /** Drops the cached credential if it is still `authorization`; true when a fresh one can be obtained. */
  invalidate(authorization: string): boolean;
}

export interface AuthProviderDeps {
  readonly timeoutMs: number;
  readonly retry: RetryPolicy;
  readonly fetchImpl?: FetchLike;
  readonly log?: (level: "debug" | "warn", message: string) => void;
  readonly onTokenRefresh?: (outcome: "success" | "failure") => void;
  readonly now?: () => number;
}

class StaticAuthProvider implements AuthProvider {
  constructor(private readonly value: string | undefined) {}
  authorization(): Promise<string | undefined> {
    return Promise.resolve(this.value);
  }
  invalidate(): boolean {
    return false;
  }
}

const TOKEN_BODY_LIMIT = 1024 * 1024;

export class OAuth2ClientCredentialsProvider implements AuthProvider {
  private cached?: { token: string; refreshAt: number };
  private inflight?: Promise<string>;
  private readonly now: () => number;

  constructor(
    private readonly config: OAuth2AuthConfig,
    private readonly deps: AuthProviderDeps,
  ) {
    this.now = deps.now ?? Date.now;
  }

  async authorization(signal?: AbortSignal): Promise<string> {
    return `Bearer ${await this.getAccessToken(signal)}`;
  }

  async getAccessToken(signal?: AbortSignal): Promise<string> {
    if (this.cached && this.cached.refreshAt > this.now()) return this.cached.token;
    // Single flight, decoupled from the caller: one caller's cancellation must not fail the others.
    this.inflight ??= this.fetchToken().finally(() => {
      this.inflight = undefined;
    });
    return raceSignal(this.inflight, signal);
  }

  invalidate(authorization: string): boolean {
    if (this.cached && `Bearer ${this.cached.token}` === authorization) this.cached = undefined;
    return true;
  }

  private async fetchToken(): Promise<string> {
    const { tokenUrl, clientId, clientSecret, scope } = this.config;
    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (scope) form.append("scope", scope);
    const init: RequestInit = {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    };

    for (let attempt = 1; ; attempt++) {
      const canRetry = attempt < this.deps.retry.maxAttempts;
      let result;
      try {
        result = await fetchAttempt({
          url: tokenUrl,
          init,
          timeoutMs: this.deps.timeoutMs,
          read: "body",
          maxBytes: TOKEN_BODY_LIMIT,
          fetchImpl: this.deps.fetchImpl,
        });
      } catch (err) {
        if (err instanceof NetworkError && canRetry) {
          await sleep(backoffDelay(attempt, this.deps.retry));
          continue;
        }
        this.deps.onTokenRefresh?.("failure");
        const timedOut = err instanceof DeadlineExceededError;
        throw new SapApiError({
          message: `OAuth2 token request failed: ${err instanceof Error ? err.message : String(err)}`,
          status: timedOut ? 504 : 0,
          statusText: timedOut ? "Gateway Timeout" : "Network Error",
          url: tokenUrl,
          method: "POST",
          code: timedOut ? "UPSTREAM_TIMEOUT" : "UPSTREAM_NETWORK_ERROR",
          cause: err,
        });
      }

      const { response, body } = result;
      const text = new TextDecoder().decode(body);
      if (!response.ok) {
        const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.now());
        if (
          RETRYABLE_STATUSES.has(response.status) &&
          canRetry &&
          (retryAfter ?? 0) <= this.deps.retry.maxRetryAfterMs
        ) {
          await sleep(retryAfter ?? backoffDelay(attempt, this.deps.retry));
          continue;
        }
        this.deps.onTokenRefresh?.("failure");
        throw new SapApiError({
          message: `OAuth2 token request failed: ${response.status} ${response.statusText}`,
          status: response.status,
          statusText: response.statusText,
          url: tokenUrl,
          method: "POST",
          responseBody: truncateText(text, 500),
          code: errorCodeForStatus(response.status),
        });
      }

      let data: { access_token?: unknown; expires_in?: unknown };
      try {
        data = JSON.parse(text) as typeof data;
      } catch {
        data = {};
      }
      if (typeof data.access_token !== "string" || data.access_token.length === 0) {
        this.deps.onTokenRefresh?.("failure");
        throw new SapApiError({
          message: "OAuth2 token response is missing 'access_token'",
          status: response.status,
          statusText: response.statusText,
          url: tokenUrl,
          method: "POST",
          code: "UPSTREAM_INVALID_RESPONSE",
        });
      }
      const lifetimeMs = (typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600) * 1000;
      // Refresh 60 s early, or at half the lifetime for very short-lived tokens.
      const margin = Math.min(60_000, lifetimeMs / 2);
      this.cached = { token: data.access_token, refreshAt: this.now() + lifetimeMs - margin };
      this.deps.onTokenRefresh?.("success");
      this.deps.log?.("debug", `OAuth2 token acquired (expires in ${Math.round(lifetimeMs / 1000)}s)`);
      return data.access_token;
    }
  }
}

export function createAuthProvider(auth: DomainAuthConfig | undefined, deps: AuthProviderDeps): AuthProvider {
  if (!auth) return new StaticAuthProvider(undefined);
  switch (auth.type) {
    case "oauth2":
      return new OAuth2ClientCredentialsProvider(auth, deps);
    case "open-connectors":
      return new StaticAuthProvider(`User ${auth.userSecret}, Organization ${auth.orgSecret}`);
    case "bearer":
      return new StaticAuthProvider(`Bearer ${auth.token}`);
  }
}
