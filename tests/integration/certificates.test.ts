/**
 * tests/integration/certificates.test.ts
 *
 * A server as an operator runs it says at the start that a client certificate ends soon (docs/adr/0020,
 * section 4), and ends when it is asked to.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { daysFromNow, makeCertificate } from "../support/certificates.js";
import { listening, spawnEntry } from "../support/spawn-entry.js";

describe("a client certificate that ends soon", () => {
  let folder: string;
  beforeAll(() => {
    folder = mkdtempSync(path.join(tmpdir(), "certificates-"));
  });
  afterAll(() => rmSync(folder, { recursive: true }));

  it("is in the log, and doesn't keep the server from ending", async () => {
    const [certFile, keyFile] = [path.join(folder, "cert.pem"), path.join(folder, "key.pem")];
    const { cert, key } = makeCertificate({
      commonName: "acme-client",
      validFrom: daysFromNow(-9),
      validTo: daysFromNow(1),
    });
    writeFileSync(certFile, cert);
    writeFileSync(keyFile, key);
    const server = await spawnEntry({
      MCP_ALLOW_UNAUTHENTICATED: "true",
      SAP_CPI_URL: "https://acme.it-cpi001.example.test/api/v1",
      SAP_CPI_TOKEN_URL: "https://acme.authentication.example.test/oauth/token",
      SAP_CPI_CLIENT_ID: "sb-acme",
      SAP_CPI_CLIENT_CERT_FILE: certFile,
      SAP_CPI_CLIENT_KEY_FILE: keyFile,
    });
    try {
      expect(await server.waitForStderr(/"event":"sap\.certificate".*"state":"ends_soon"/, 40_000)).toBe(true);
      await listening(server);
    } finally {
      await server.stop();
    }
    // Windows has no signals: there the process is ended from outside.
    if (process.platform !== "win32") expect(await server.exited).toBe(0);
  }, 60_000);
});
