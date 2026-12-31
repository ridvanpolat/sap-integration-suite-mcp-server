/**
 * tests/integration/self-check.test.ts
 *
 * `--check` as an operator runs it: as a child process against a local stub of SAP and a token issuer.
 * What the report says in each case is tested in tests/core/self-check.test.ts.
 */

import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CheckReport } from "../../src/check.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";
import { spawnEntry } from "../support/spawn-entry.js";
import { startStubSap, type StubSap } from "../support/stub-sap.js";

describe("--check", () => {
  const audience = "https://mcp.example.test/mcp";
  let stub: StubSap;
  let issuer: TestIssuer;
  let folder: string;
  beforeAll(async () => {
    [stub, issuer] = await Promise.all([startStubSap(), startTestIssuer({ audience })]);
    folder = mkdtempSync(path.join(tmpdir(), "self-check-"));
  });
  afterAll(async () => {
    rmSync(folder, { recursive: true, force: true });
    await Promise.all([stub.close(), issuer.close()]);
  });

  const settings = () => ({
    SAP_CPI_URL: stub.url,
    SAP_CPI_TOKEN_URL: `${stub.url}/oauth/token`,
    SAP_CPI_CLIENT_ID: "acme-client",
    SAP_CPI_CLIENT_SECRET: "acme-secret-value",
    MCP_AUTH_ISSUER: issuer.issuer,
    MCP_AUTH_AUDIENCE: audience,
  });

  async function runCheck(env: Record<string, string>) {
    const spawned = await spawnEntry(env, { args: ["--check"] });
    // Not "exit", which can come before the last output has been read.
    const [code] = (await once(spawned.child, "close")) as [number | null];
    for (const text of [spawned.stdout(), spawned.stderr()]) {
      expect(text).not.toContain("acme-secret-value");
      expect(text).not.toContain("stub-token");
    }
    // One JSON document and nothing else, although records are written to stderr meanwhile.
    return { code, report: JSON.parse(spawned.stdout()) as CheckReport, stderr: spawned.stderr() };
  }

  it("prints the report, ends with 0 or 1 and serves nobody", async () => {
    const envFile = path.join(folder, "acme.env");
    const lines = Object.entries(settings()).map(([name, value]) => `${name}=${value}`);
    writeFileSync(envFile, lines.join("\n"));
    stub.route("GET", "/api/v1/Variables", { kind: "json", status: 403, body: {} });

    const [signedIn, open] = await Promise.all([
      runCheck({ DOTENV_CONFIG_PATH: envFile, MCP_METRICS_PORT: "0" }),
      runCheck({ SAP_EM_URL: stub.url, MCP_ALLOW_UNAUTHENTICATED: "true" }),
    ]);

    expect(signedIn.code).toBe(1);
    expect(signedIn.report).toMatchObject({ ok: false, failed: [], unsafe: [] });
    expect(signedIn.report.missingRoles).toMatchObject([{ permission: "DataStorePayloadsRead" }]);
    expect(signedIn.report.works.length).toBeGreaterThan(3);
    expect(signedIn.report.works.at(-1)).toMatchObject({ service: "Inbound authentication" });
    expect(signedIn.stderr).toContain('"status":403');

    expect(open.code).toBe(0);
    expect(open.report).toMatchObject({ ok: true, works: [{ service: "Event Mesh" }] });
    expect(open.report.unsafe).toEqual([expect.stringMatching(/^MCP_ALLOW_UNAUTHENTICATED=true/)]);

    for (const { stderr } of [signedIn, open]) expect(stderr).not.toMatch(/server\.(listening|fatal)|metrics\./);
  }, 60_000);
});
