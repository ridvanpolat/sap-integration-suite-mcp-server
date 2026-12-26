/**
 * src/core/issuer-keys.ts
 *
 * The public keys with which an issuer signs its tokens: of access tokens (docs/adr/0002) and of approvals
 * (docs/adr/0021, section 5). They come from the issuer's metadata, or from an address that is configured.
 */

import type * as JoseModule from "jose";
import { isSecureOrLoopbackUrl } from "../config/shared.js";

const DISCOVERY_TIMEOUT_MS = 5_000;

/** `jose` is loaded on first use, so processes that check no token never pay for it. */
export type Jose = typeof JoseModule;
export type KeySet = ReturnType<Jose["createRemoteJWKSet"]>;
let josePromise: Promise<Jose> | undefined;
export function loadJose(): Promise<Jose> {
  josePromise ??= import("jose");
  return josePromise;
}

/** RFC 8414 metadata location: /.well-known/oauth-authorization-server inserted before the issuer path. */
function oauthMetadataUrl(issuer: string): string {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}/.well-known/oauth-authorization-server${path === "/" ? "" : path}`;
}

async function fetchJson(url: string): Promise<{ ok: boolean; body: unknown }> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, body: undefined };
  }
  return { ok: true, body: await response.json() };
}

/** Resolves the JWKS URI from OpenID Connect discovery, then RFC 8414 metadata. */
async function discoverJwksUri(issuer: string): Promise<string> {
  const candidates = [`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, oauthMetadataUrl(issuer)];
  for (const url of candidates) {
    const { ok, body } = await fetchJson(url);
    if (!ok || !body || typeof body !== "object") continue;
    const meta = body as { issuer?: unknown; jwks_uri?: unknown };
    if (meta.issuer !== issuer) {
      throw new Error(
        `Authorization server metadata at ${url} names issuer ${String(meta.issuer)}, expected ${issuer}`,
      );
    }
    if (typeof meta.jwks_uri === "string" && isSecureOrLoopbackUrl(meta.jwks_uri)) return meta.jwks_uri;
    throw new Error(`Authorization server metadata at ${url} has no usable jwks_uri`);
  }
  throw new Error(`No authorization server metadata found for issuer ${issuer}`);
}

export class IssuerKeys {
  private keySet?: KeySet;
  private pending?: Promise<KeySet>;

  constructor(private readonly issuer: { readonly issuer: string; readonly jwksUri?: string | undefined }) {}

  /** Single-flight key set resolution; a failed discovery is retried on the next request. */
  async get(): Promise<KeySet> {
    if (this.keySet) return this.keySet;
    this.pending ??= (async () => {
      try {
        const uri = this.issuer.jwksUri ?? (await discoverJwksUri(this.issuer.issuer));
        const { createRemoteJWKSet } = await loadJose();
        this.keySet = createRemoteJWKSet(new URL(uri), {
          timeoutDuration: DISCOVERY_TIMEOUT_MS,
          cooldownDuration: 30_000,
        });
        return this.keySet;
      } finally {
        this.pending = undefined;
      }
    })();
    return this.pending;
  }

  /** Fetches the keys now; rejects when they can't be had (`--check`). */
  async fetch(): Promise<void> {
    await (await this.get()).reload();
  }
}
