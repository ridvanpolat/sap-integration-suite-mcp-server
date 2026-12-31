/**
 * tests/support/certificates.ts
 *
 * X.509 certificates that tests make when they run, so that no private key is in the repository. Node
 * reads certificates but doesn't write them, hence the few lines of DER (RFC 5280, ECDSA with P-256).
 */

import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

const der = (tag: number, ...parts: readonly Buffer[]): Buffer => {
  const content = Buffer.concat(parts);
  const { length } = content;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), content]);
};
const sequence = (...parts: readonly Buffer[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const bits = (content: Buffer) => der(0x03, Buffer.from([0]), content);
const text = (tag: number, value: string) => der(tag, Buffer.from(value));

const COMMON_NAME = "550403";
const ECDSA_WITH_SHA256 = "2a8648ce3d040302";
const BASIC_CONSTRAINTS = "551d13";
const SUBJECT_ALT_NAME = "551d11";
const TRUE = Buffer.from([0x01, 0x01, 0xff]);

const name = (commonName: string) => sequence(der(0x31, sequence(oid(COMMON_NAME), text(0x0c, commonName))));
/** GeneralizedTime, for example 20261226120000Z. */
const time = (date: Date) =>
  text(
    0x18,
    date
      .toISOString()
      .replace(/\.\d+Z$/, "Z")
      .replace(/[-:T]/g, ""),
  );
const pem = (content: Buffer) =>
  `-----BEGIN CERTIFICATE-----\n${content.toString("base64").replace(/.{64}/g, "$&\n").trimEnd()}\n-----END CERTIFICATE-----\n`;

export interface TestCertificate {
  readonly cert: string;
  readonly key: string;
  readonly privateKey: KeyObject;
  readonly commonName: string;
}

export interface CertificateOptions {
  readonly commonName: string;
  /** Default: signs itself and may sign others. */
  readonly issuer?: TestCertificate;
  readonly validFrom?: Date;
  readonly validTo?: Date;
  /** The name of the server that it is for (default: localhost, and 127.0.0.1). */
  readonly host?: string;
  /** Of its key (default: P-256). */
  readonly curve?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS);

/** Valid from yesterday on for a year unless told otherwise. */
export function makeCertificate(options: CertificateOptions): TestCertificate {
  const {
    commonName,
    issuer,
    validFrom = daysFromNow(-1),
    validTo = daysFromNow(364),
    host,
    curve = "P-256",
  } = options;
  const address = host === undefined ? [der(0x87, Buffer.from([127, 0, 0, 1]))] : [];
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: curve });
  const algorithm = sequence(oid(ECDSA_WITH_SHA256));
  const extension = issuer
    ? sequence(oid(SUBJECT_ALT_NAME), der(0x04, sequence(text(0x82, host ?? "localhost"), ...address)))
    : sequence(oid(BASIC_CONSTRAINTS), TRUE, der(0x04, sequence(TRUE)));
  const content = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
    algorithm,
    name(issuer?.commonName ?? commonName),
    sequence(time(validFrom), time(validTo)),
    name(commonName),
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(extension)),
  );
  const signature = sign("sha256", content, issuer?.privateKey ?? privateKey);
  return {
    cert: pem(sequence(content, algorithm, bits(signature))),
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    privateKey,
    commonName,
  };
}
