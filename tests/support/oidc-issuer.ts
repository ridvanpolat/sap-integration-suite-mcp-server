/**
 * tests/support/oidc-issuer.ts
 *
 * Minimal local OpenID Connect issuer for authentication tests: generates a
 * fresh RS256 key pair, serves OIDC discovery and a JWKS document on
 * 127.0.0.1, and mints signed access tokens, also at its token endpoint.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, exportJWK, generateKeyPair, type JWTHeaderParameters, type JWTPayload } from "jose";

export interface TestIssuer {
  issuer: string;
  jwksUri: string;
  /** Number of JWKS document fetches served. */
  jwksFetches: () => number;
  sign: (
    claims?: JWTPayload & { scope?: string },
    options?: { expiresIn?: string | number; kid?: string; alg?: string },
  ) => Promise<string>;
  /** Signs with a key that is NOT published in the JWKS. */
  signWithForeignKey: (claims?: JWTPayload) => Promise<string>;
  /** Signs these claims and no others. `foreign`: with a key that is not published, under the name of the one that is. */
  signClaims: (claims: JWTPayload, header?: Partial<JWTHeaderParameters>, foreign?: boolean) => Promise<string>;
  close: () => Promise<void>;
}

export async function startTestIssuer(defaults: { audience: string }): Promise<TestIssuer> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const foreign = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key-1", alg: "RS256", use: "sig" };
  let fetches = 0;

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/.well-known/openid-configuration") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer,
          jwks_uri: `${issuer}/jwks`,
          token_endpoint: `${issuer}/token`,
          authorization_endpoint: `${issuer}/authorize`,
        }),
      );
      return;
    }
    if (url.pathname === "/jwks") {
      fetches++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (url.pathname === "/token") {
      void sign({ azp: "acme-agent" }).then((token) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: token, token_type: "Bearer", expires_in: 300 }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const issuer = `http://127.0.0.1:${port}`;

  const sign: TestIssuer["sign"] = async (claims = {}, options = {}) =>
    new SignJWT({ scope: "sap.read", ...claims })
      .setProtectedHeader({ alg: options.alg ?? "RS256", kid: options.kid ?? "test-key-1", typ: "at+jwt" })
      .setIssuer(typeof claims.iss === "string" ? claims.iss : issuer)
      .setAudience(claims.aud ?? defaults.audience)
      .setSubject(typeof claims.sub === "string" ? claims.sub : "user-1")
      .setIssuedAt()
      .setExpirationTime(options.expiresIn ?? "5m")
      .sign(privateKey);

  return {
    issuer,
    jwksUri: `${issuer}/jwks`,
    jwksFetches: () => fetches,
    sign,
    signWithForeignKey: async (claims = {}) =>
      new SignJWT({ scope: "sap.read", ...claims })
        .setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
        .setIssuer(issuer)
        .setAudience(defaults.audience)
        .setSubject("user-1")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(foreign.privateKey),
    signClaims: (claims, header = {}, useForeign = false) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "test-key-1", ...header })
        .sign(useForeign ? foreign.privateKey : privateKey),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
