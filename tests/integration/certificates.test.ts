/**
 * tests/integration/certificates.test.ts
 *
 * Both commands as an operator runs them say at the start that a client certificate ends soon
 * (docs/adr/0020, section 4), and end when they are asked to.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { daysFromNow, makeCertificate } from "../support/certificates.js";
import { spawnEntry } from "../support/spawn-entry.js";

describe("a client certificate that ends soon", () => {
  let folder: string;
  beforeAll(() => {
    folder = mkdtempSync(path.join(tmpdir(), "certificates-"));
  });
  afterAll(() => rmSync(folder, { recursive: true }));

  it("is in the log of both commands, and keeps neither from ending", async () => {
    const [certFile, keyFile] = [path.join(folder, "cert.pem"), path.join(folder, "key.pem")];
    const { cert, key } = makeCertificate({
      commonName: "acme-client",
      validFrom: daysFromNow(-9),
      validTo: daysFromNow(1),
    });
    writeFileSync(certFile, cert);
    writeFileSync(keyFile, key);
    const env = {
      SAP_CPI_URL: "https://acme.it-cpi001.example.test/api/v1",
      SAP_CPI_TOKEN_URL: "https://acme.authentication.example.test/oauth/token",
      SAP_CPI_CLIENT_ID: "sb-acme",
      SAP_CPI_CLIENT_CERT_FILE: certFile,
      SAP_CPI_CLIENT_KEY_FILE: keyFile,
    };
    const [stdio, http] = await Promise.all([
      spawnEntry("src/index.ts", env),
      spawnEntry("src/streamable-http.ts", { ...env, MCP_ALLOW_UNAUTHENTICATED: "true" }),
    ]);
    try {
      for (const { waitForStderr } of [stdio, http]) {
        expect(await waitForStderr(/"event":"sap\.certificate".*"state":"ends_soon"/, 40_000)).toBe(true);
      }
      expect(await stdio.waitForStderr(/"event":"server\.started"/)).toBe(true);
      stdio.child.stdin?.end();
      expect(await stdio.exited).toBe(0);
    } finally {
      await Promise.all([stdio.stop(), http.stop()]);
    }
  }, 60_000);
});
