/**
 * src/core/http/auth.ts
 *
 * Upstream authentication providers: OAuth2 client credentials with a secret
 * or a client certificate, Open Connectors header secrets and static bearer
 * tokens. The OAuth2 provider refreshes single-flight, never caches a failure,
 * invalidates only the credential that failed, and runs its token call under
 * the same deadline and retry policy as API calls. Credentials from files are
 * read again when they are needed (docs/adr/0020).
 */

import type { ClientCertificate } from "../credentials/certificate.js";
import { fixedSource, type CredentialSource } from "../credentials/source.js";

import { SapApiError, errorCodeForStatus } from "../errors.js";
import { truncateText } from "../redaction.js";
import { mutualTlsFetch } from "./mutual-tls.js";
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

/** A client signs in with its secret or with a certificate. */
export type OAuthClient = { readonly clientId: string } & (
  | { readonly clientSecret: string; readonly certificate?: undefined }
  | { readonly certificate: ClientCertificate; readonly clientSecret?: undefined }
);

/** As OAuth2AuthConfig, for credentials that can change while the server runs. */
export interface OAuth2SourceAuthConfig {
  type: "oauth2";
  tokenUrl: string;
  client: CredentialSource<OAuthClient>;
  scope?: string;
}

export interface OpenConnectorsSecrets {
  readonly userSecret: string;
  readonly orgSecret: string;
}

export interface OpenConnectorsAuthConfig extends OpenConnectorsSecrets {
  type: "open-connectors";
}

/** As OpenConnectorsAuthConfig, for secrets that can change while the server runs. */
export interface OpenConnectorsSourceAuthConfig {
  type: "open-connectors";
  secrets: CredentialSource<OpenConnectorsSecrets>;
}

export interface BearerAuthConfig {
  type: "bearer";
  token: string;
}

export type DomainAuthConfig =
  | OAuth2AuthConfig
  | OAuth2SourceAuthConfig
  | OpenConnectorsAuthConfig
  | OpenConnectorsSourceAuthConfig
  | BearerAuthConfig;

export interface SignIn {
  /** Value of the Authorization header; undefined when no authentication is configured. */
  readonly authorization?: string | undefined;
  /** The OAuth2 client that the token was issued to. */
  readonly clientId?: string;
}

export interface AuthProvider {
  signIn(signal?: AbortSignal): Promise<SignIn>;
  /** The client of the token in use, as long as there is one. */
  readonly clientId?: string | undefined;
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
  constructor(private readonly authorization: string | undefined) {}
  signIn(): Promise<SignIn> {
    return Promise.resolve({ authorization: this.authorization });
  }
  invalidate(): boolean {
    return false;
  }
}

class OpenConnectorsAuthProvider implements AuthProvider {
  constructor(private readonly secrets: CredentialSource<OpenConnectorsSecrets>) {}
  /** The secrets go out with every request, so the files are looked at before each one. */
  async signIn(signal?: AbortSignal): Promise<SignIn> {
    await raceSignal(this.secrets.refresh({ ifChanged: true }), signal);
    const { userSecret, orgSecret } = this.secrets.current;
    return { authorization: `User ${userSecret}, Organization ${orgSecret}` };
  }
  invalidate(): boolean {
    return false;
  }
}

const TOKEN_BODY_LIMIT = 1024 * 1024;

interface AccessToken {
  readonly token: string;
  readonly clientId: string;
  readonly refreshAt: number;
}

export class OAuth2ClientCredentialsProvider implements AuthProvider {
  private cached?: AccessToken;
  private inflight?: Promise<AccessToken>;
  private readonly now: () => number;
  private readonly client: CredentialSource<OAuthClient>;

  constructor(
    private readonly config: OAuth2AuthConfig | OAuth2SourceAuthConfig,
    private readonly deps: AuthProviderDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.client = "client" in config ? config.client : fixedSource(config);
  }

  async signIn(signal?: AbortSignal): Promise<SignIn> {
    const { token, clientId } = await this.accessToken(signal);
    return { authorization: `Bearer ${token}`, clientId };
  }

  async getAccessToken(signal?: AbortSignal): Promise<string> {
    return (await this.accessToken(signal)).token;
  }

  get clientId(): string | undefined {
    return this.cached && this.cached.refreshAt > this.now() ? this.cached.clientId : undefined;
  }

  private async accessToken(signal?: AbortSignal): Promise<AccessToken> {
    if (this.cached && this.cached.refreshAt > this.now()) return this.cached;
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

  /** The token request of this client, and what sends it: a certificate belongs to the connection. */
  private tokenRequest({ clientId, clientSecret, certificate }: OAuthClient): {
    init: RequestInit;
    fetchImpl?: FetchLike;
  } {
    const { scope } = this.config;
    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (scope) form.append("scope", scope);
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    };
    if (certificate) {
      // RFC 8705, section 2: the server finds the client by its ID and compares the certificate.
      form.append("client_id", clientId);
      return { init: { method: "POST", headers, body: form.toString() }, fetchImpl: mutualTlsFetch(certificate) };
    }
    headers["Authorization"] = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    return { init: { method: "POST", headers, body: form.toString() }, fetchImpl: this.deps.fetchImpl };
  }

  private async fetchToken(): Promise<AccessToken> {
    const { tokenUrl } = this.config;
    await this.client.refresh();
    let client = this.client.current;
    let request = this.tokenRequest(client);
    let readAgain = false;

    for (let attempt = 1; ; attempt++) {
      const canRetry = attempt < this.deps.retry.maxAttempts;
      let result;
      try {
        result = await fetchAttempt({
          ...request,
          url: tokenUrl,
          timeoutMs: this.deps.timeoutMs,
          read: "body",
          maxBytes: TOKEN_BODY_LIMIT,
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
      if (response.status === 401 && !readAgain) {
        // A rotation may have replaced the files since they were read.
        readAgain = true;
        await this.client.refresh();
        if (this.client.current !== client) {
          client = this.client.current;
          request = this.tokenRequest(client);
          attempt--;
          continue;
        }
      }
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
      const { clientId } = client;
      this.cached = { token: data.access_token, clientId, refreshAt: this.now() + lifetimeMs - margin };
      this.deps.onTokenRefresh?.("success");
      this.deps.log?.("debug", `OAuth2 token acquired (expires in ${Math.round(lifetimeMs / 1000)}s)`);
      return this.cached;
    }
  }
}

export function createAuthProvider(auth: DomainAuthConfig | undefined, deps: AuthProviderDeps): AuthProvider {
  if (!auth) return new StaticAuthProvider(undefined);
  switch (auth.type) {
    case "oauth2":
      return new OAuth2ClientCredentialsProvider(auth, deps);
    case "open-connectors":
      return new OpenConnectorsAuthProvider("secrets" in auth ? auth.secrets : fixedSource(auth));
    case "bearer":
      return new StaticAuthProvider(`Bearer ${auth.token}`);
  }
}
