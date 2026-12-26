/**
 * src/core/credentials/certificate.ts
 *
 * A client certificate and its private key from two PEM files, and when to warn that it ends
 * (docs/adr/0020, sections 1 and 4).
 */

import { createPrivateKey, X509Certificate, type KeyObject } from "node:crypto";
import { createSecureContext } from "node:tls";
import { CredentialFileError } from "./source.js";

export interface ClientCertificate {
  /** The certificate and its chain, PEM. */
  readonly cert: string;
  /** The private key, PEM. */
  readonly key: string;
  readonly validFrom: Date;
  readonly validTo: Date;
}

export interface PemFile {
  readonly variable: string;
  readonly text: string;
}

/** The JSON of a service key writes a line break as the two characters `\n`. */
const withLineBreaks = (text: string) => text.replace(/\\r\\n|\\n/g, "\n");

function certificateIn({ variable }: PemFile, pem: string): X509Certificate {
  try {
    return new X509Certificate(pem);
  } catch {
    throw new CredentialFileError([`${variable}: the file has no certificate in PEM form`]);
  }
}

function privateKeyIn({ variable }: PemFile, pem: string): KeyObject {
  if (/BEGIN ENCRYPTED|,ENCRYPTED/.test(pem)) {
    throw new CredentialFileError([`${variable}: the private key has a passphrase, which the server can't enter`]);
  }
  try {
    return createPrivateKey(pem);
  } catch {
    throw new CredentialFileError([`${variable}: the file has no private key in PEM form`]);
  }
}

/** A file that is being written can end anywhere. The text between two certificates can be anything. */
function isCutOff(pem: string): boolean {
  const rest = pem.replace(/^-----BEGIN ([^-\n]+)-----[ \t]*$[^-]*^-----END \1-----[ \t]*$/gm, "");
  const lastLine = rest.split("\n").at(-1) ?? "";
  return rest.includes("-----BEGIN") || (lastLine !== "" && "-----BEGIN".startsWith(lastLine));
}

/** Throws a CredentialFileError unless the key belongs to the first certificate, and the chain is whole. */
export function clientCertificate(certFile: PemFile, keyFile: PemFile): ClientCertificate {
  const cert = withLineBreaks(certFile.text);
  const key = withLineBreaks(keyFile.text);
  const certificate = certificateIn(certFile, cert);
  if (!certificate.checkPrivateKey(privateKeyIn(keyFile, key))) {
    const problem = `the private key doesn't belong to the first certificate in ${certFile.variable}`;
    throw new CredentialFileError([`${keyFile.variable}: ${problem}`]);
  }
  try {
    if (isCutOff(cert)) throw new Error("cut off");
    // Reads the chain as the token request will.
    createSecureContext({ cert, key });
  } catch (error) {
    // In OpenSSL's words, for example "ee key too small". They contain nothing of the file.
    const reason = error instanceof Error && "reason" in error ? ` (${String(error.reason)})` : "";
    const problem = `a certificate in the file is damaged, cut off or refused by TLS${reason}`;
    throw new CredentialFileError([`${certFile.variable}: ${problem}`]);
  }
  return { cert, key, validFrom: certificate.validFromDate, validTo: certificate.validToDate };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export type CertificateState = "not_yet_valid" | "valid" | "ends_soon" | "expired";

/** `ends_soon`: from 30 days before the end, or once a third of the validity is left, whichever is later. */
export function certificateState({ validFrom, validTo }: ClientCertificate, now: number): CertificateState {
  const [start, end] = [validFrom.getTime(), validTo.getTime()];
  if (now >= end) return "expired";
  if (now < start) return "not_yet_valid";
  const notice = Math.min(30 * DAY_MS, (end - start) / 3);
  return now >= end - notice ? "ends_soon" : "valid";
}
