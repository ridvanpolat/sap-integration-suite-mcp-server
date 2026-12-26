/**
 * tests/support/token-server.ts
 *
 * A token endpoint on 127.0.0.1 that asks for a client certificate, as the certificate address of SAP's
 * authorization service does.
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { getCACertificates, setDefaultCACertificates, type TLSSocket } from "node:tls";
import { makeCertificate, type TestCertificate } from "./certificates.js";

export interface TokenRequest {
  /** Common name in the certificate that the client sent. */
  readonly client: string;
  readonly form: URLSearchParams;
  readonly authorization: string | undefined;
}

interface TokenAnswer {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /** Sends the headers and the body, and never ends. */
  readonly stall?: boolean;
  /** Sent as it is, in place of everything else. */
  readonly raw?: string;
}

interface TokenServerOptions {
  /** False: no client trusts the authority that signed the server's certificate. */
  readonly trusted?: boolean;
  /** The host that the server's certificate is for (default: localhost). */
  readonly host?: string;
}

export interface TokenServer {
  readonly url: string;
  /** Signs the certificates of clients that the server lets in. */
  readonly authority: TestCertificate;
  readonly requests: TokenRequest[];
  /** Answers for the next requests; afterwards every request gets a token again. */
  answer(...answers: readonly TokenAnswer[]): void;
  /** Forgets the requests so far and the answers that are left. */
  reset(): void;
  close(): Promise<void>;
}

/** The process trusts the server's certificate from now on, unless told otherwise. */
export async function startTokenServer({ trusted = true, host }: TokenServerOptions = {}): Promise<TokenServer> {
  // Clients find the authority of a certificate by its name, so two of them must not share one.
  const authority = makeCertificate({ commonName: `Test authority ${randomUUID()}` });
  const { cert, key } = makeCertificate({ commonName: "localhost", issuer: authority, host });
  if (trusted) setDefaultCACertificates([...getCACertificates("default"), authority.cert]);

  const requests: TokenRequest[] = [];
  const next: TokenAnswer[] = [];
  const server = createServer({ cert, key, ca: authority.cert, requestCert: true }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const { CN } = (req.socket as TLSSocket).getPeerCertificate().subject;
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      requests.push({ client: String(CN), form, authorization: req.headers.authorization });
      const token = JSON.stringify({ access_token: `token-${requests.length}`, expires_in: 3600 });
      const { status, headers, body = token, stall, raw } = next.shift() ?? { status: 200 };
      if (raw !== undefined) return void req.socket.write(raw);
      res.writeHead(status, { "content-type": "application/json", ...headers });
      if (stall) res.write(body);
      else res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `https://localhost:${port}/oauth/token`,
    authority,
    requests,
    answer: (...answers) => void next.push(...answers),
    reset: () => {
      requests.length = 0;
      next.length = 0;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
