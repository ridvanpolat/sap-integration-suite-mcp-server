/**
 * tests/python/run.ts
 *
 * Runs client.py, a client of the official Python SDK, against the built server (dist/), over HTTP with
 * a bearer token and over STDIO, at MCP 2026-07-28 and with the client's own choice of protocol. SAP and
 * the token issuer are local stubs. CI job "Python client"; by hand:
 *
 *   python3 -m venv <folder> && <folder>/bin/pip install --require-hashes -r tests/python/requirements.txt
 *   npm run build && PYTHON=<folder>/bin/python npx tsx tests/python/run.ts
 */

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { devNull } from "node:os";
import path from "node:path";
import { startTestIssuer } from "../support/oidc-issuer.js";
import { startStubSap } from "../support/stub-sap.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const AUDIENCE = "https://mcp.example.test/mcp";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const LATEST = "2026-07-28";
/** The latest revision that opens with `initialize`; the client falls back to it only when told to. */
const LEGACY = "2025-11-25";

const sap = await startStubSap();
sap.route("GET", "/api/v1/IntegrationPackages", { kind: "json", body: { d: { results: [{ Id: "acme" }] } } });
const missing = { error: { message: { value: "No such package" } } };
sap.route("GET", "/api/v1/IntegrationPackages('globex')", { kind: "json", status: 404, body: missing });
const failed = {
  MessageGuid: "AGfailed",
  Status: "FAILED",
  LogStart: "/Date(1766563200000)/",
  LogEnd: "/Date(1766563201000)/",
  IntegrationArtifact: { Id: "acme_orders" },
  ApplicationMessageId: "4711",
};
sap.route("GET", "/api/v1/MessageProcessingLogs", { kind: "json", body: { d: { results: [failed], __count: "1" } } });
const issuer = await startTestIssuer({ audience: AUDIENCE });

const base = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", DOTENV_CONFIG_PATH: devNull };
const settings = {
  SAP_CPI_URL: sap.url,
  SAP_CPI_TOKEN_URL: `${sap.url}/oauth/token`,
  SAP_CPI_CLIENT_ID: "acme-client",
  SAP_CPI_CLIENT_SECRET: "acme-secret-value",
  MCP_TOOL_PROFILE: "read-only",
  MCP_CUSTOMER: "acme",
};

/** Resolves with the port once the server listens. The log is read to the end: the server stops when nobody does. */
function listening(server: ChildProcess): Promise<number> {
  let log = "";
  return new Promise((resolve, reject) => {
    server.stderr?.on("data", (chunk: Buffer) => {
      log += chunk.toString();
      const port = /"event":"server\.listening".*"port":(\d+)/.exec(log)?.[1];
      if (port) resolve(Number(port));
    });
    server.once("exit", () => reject(new Error(`The server didn't start:\n${log}`)));
  });
}

async function client(mode: string, version: string, target: readonly string[], env: Record<string, string>) {
  const args = [path.join(ROOT, "tests/python/client.py"), mode, version, ...target];
  sap.requests.length = 0;
  const child = spawn(process.env["PYTHON"] ?? "python3", args, {
    env: { ...base, ...env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const [code] = (await once(child, "exit")) as [number | null];
  if (code !== 0) throw new Error(`${mode} ${target[0]}: the client ended with ${code}`);
  const reads = sap.requests.filter(({ path: requested }) => requested.startsWith("/api/v1/IntegrationPackages"));
  if (!reads.some(({ headers }) => String(headers["traceparent"]).includes(TRACE_ID))) {
    throw new Error(`${mode} ${target[0]}: the trace context of the client didn't reach SAP`);
  }
}

const server = spawn(process.execPath, [path.join(ROOT, "dist/streamable-http.js")], {
  env: { ...base, ...settings, PORT: "0", MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: AUDIENCE },
  stdio: ["ignore", "ignore", "pipe"],
});
try {
  const url = `http://127.0.0.1:${await listening(server)}/mcp`;
  const token = { MCP_TOKEN: await issuer.sign({ scope: "sap.read" }) };
  const stdio = ["stdio", process.execPath, path.join(ROOT, "dist/index.js")];
  for (const [mode, version] of [
    [LATEST, LATEST],
    ["auto", LATEST],
    ["legacy", LEGACY],
  ] as const) {
    await client(mode, version, ["http", url], token);
    await client(mode, version, stdio, { ...settings, LOG_LEVEL: "error" });
  }
} finally {
  server.kill("SIGTERM");
  await Promise.all([sap.close(), issuer.close()]);
}
