/**
 * tests/collector/run.ts
 *
 * Runs the OpenTelemetry Collector with the configurations of deploy/opentelemetry-collector, audit
 * records of the built server (dist/) and an HTTP server in place of the SIEM. Every record has to arrive
 * as it was written. CI job "Collector example"; by hand, with Docker:
 *
 *   npm run build && npx tsx tests/collector/run.ts
 */

import { deepStrictEqual } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { recordsIn, type AuditRecord } from "../support/audit-records.js";
import { startStubSap } from "../support/stub-sap.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const EXAMPLE = path.join(ROOT, "deploy/opentelemetry-collector");
const AUTHORIZATION = "Bearer siem-token";
const POD = "sap-integration-suite-mcp-server-7d9c5b6f4-x2x5k";

const work = mkdtempSync(path.join(tmpdir(), "collector-"));
const folder = (...names: string[]) => {
  const created = path.join(work, ...names);
  mkdirSync(created, { recursive: true });
  return created;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// The SIEM
// ---------------------------------------------------------------------------

/** A value in OTLP's JSON form. One that is empty stands for null. */
interface AnyValue {
  stringValue?: string;
  intValue?: string;
  boolValue?: boolean;
  arrayValue?: { values?: AnyValue[] };
  kvlistValue?: { values?: KeyValue[] };
}
interface KeyValue {
  key: string;
  value: AnyValue;
}
interface Logs {
  resourceLogs: Array<{
    resource: { attributes?: KeyValue[] };
    scopeLogs: Array<{ logRecords: Array<{ timeUnixNano: string; body: AnyValue }> }>;
  }>;
}

const objectOf = (entries: KeyValue[] = []) => Object.fromEntries(entries.map(({ key, value }) => [key, plain(value)]));
function plain(value: AnyValue): unknown {
  if (value.kvlistValue) return objectOf(value.kvlistValue.values);
  if (value.arrayValue) return (value.arrayValue.values ?? []).map(plain);
  return value.intValue === undefined ? (value.stringValue ?? value.boolValue ?? null) : Number(value.intValue);
}

interface Entry {
  readonly body: unknown;
  readonly time: number;
  readonly resource: Record<string, unknown>;
}
const siem = { entries: [] as Entry[], away: false, refused: 0 };

const listener = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    if (siem.away) {
      siem.refused++;
      response.writeHead(503).end();
      return;
    }
    if (request.url !== "/v1/logs" || request.headers.authorization !== AUTHORIZATION) {
      throw new Error(`Unexpected request to the SIEM: ${request.url}, ${request.headers.authorization}`);
    }
    const data = Buffer.concat(chunks);
    const text = request.headers["content-encoding"] === "gzip" ? gunzipSync(data) : data;
    for (const { resource, scopeLogs } of (JSON.parse(text.toString("utf8")) as Logs).resourceLogs) {
      for (const { body, timeUnixNano } of scopeLogs.flatMap(({ logRecords }) => logRecords)) {
        const time = Number(BigInt(timeUnixNano) / 1_000_000n);
        siem.entries.push({ body: plain(body), time, resource: objectOf(resource.attributes) });
      }
    }
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
});
await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;

const nameOf = ({ instance_id, seq }: Record<string, unknown>) => `${String(instance_id)} ${String(seq)}`;

/** Waits until the SIEM has these records, and compares each with what the server wrote. */
async function arrived(what: string, records: readonly AuditRecord[], resource: Record<string, unknown>) {
  const expected = new Map(records.map((record) => [nameOf(record), record]));
  const byName = () => new Map(siem.entries.map((entry) => [nameOf(entry.body as AuditRecord), entry]));
  const deadline = Date.now() + 120_000;
  while (byName().size < expected.size && Date.now() < deadline) await sleep(200);
  // Time for something that shouldn't come, such as a line of the log.
  await sleep(2_000);
  const found = byName();
  deepStrictEqual([...found.keys()].sort(), [...expected.keys()].sort(), what);
  for (const [name, record] of expected) {
    const entry = found.get(name);
    deepStrictEqual(entry?.body, record, what);
    deepStrictEqual(entry?.time, Date.parse(String(record["time"])), what);
    for (const [key, value] of Object.entries(resource)) deepStrictEqual(entry?.resource[key], value, key);
  }
  console.log(`${what}: ${expected.size} records, ${siem.entries.length - expected.size} of them twice`);
}

// ---------------------------------------------------------------------------
// The server and the Collector
// ---------------------------------------------------------------------------

const sap = await startStubSap();

/** Runs the server for a read and a change, and resolves with what it wrote to stderr. */
async function useServer(auditOutput: string): Promise<string> {
  const server = spawn(process.execPath, [path.join(ROOT, "dist/streamable-http.js")], {
    env: {
      DOTENV_CONFIG_PATH: devNull,
      PORT: "0",
      MCP_ALLOW_UNAUTHENTICATED: "true",
      SAP_CPI_URL: sap.url,
      MCP_CUSTOMER: "acme",
      MCP_TENANT: "acme-test",
      MCP_AUDIT_OUTPUT: auditOutput,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let output = "";
  const closed = once(server, "close");
  const url = await new Promise<string>((resolve, reject) => {
    server.stderr.setEncoding("utf8").on("data", (text: string) => {
      output += text;
      const listening = /"event":"server\.listening".*"url":"([^"]+)"/.exec(output)?.[1];
      if (listening) resolve(listening);
    });
    server.once("exit", () => reject(new Error(`The server didn't start:\n${output}`)));
  });
  const client = new Client({ name: "collector-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  await client.callTool({ name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages" } });
  const undeploy = { action: "undeploy", artifactId: "acme_orders" };
  await client.callTool({ name: "sap_cpi_manage_runtime_artifact", arguments: undeploy });
  await client.close();
  server.kill("SIGTERM");
  await closed;
  return output;
}

const docker = (args: readonly string[], env: Record<string, string> = {}) =>
  execFileSync("docker", args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });

const user = `${process.getuid?.()}:${process.getgid?.()}`;

try {
  const directory = folder("logs");
  const file = path.join(directory, "audit.ndjson");
  const rotated = path.join(directory, "audit-20261224.ndjson");
  const env = {
    AUDIT_DIRECTORY: directory,
    COLLECTOR_STATE: folder("state"),
    COLLECTOR_USER: user,
    SIEM_OTLP_ENDPOINT: endpoint,
    SIEM_AUTHORIZATION: AUTHORIZATION,
  };
  const files = [path.join(EXAMPLE, "compose.yaml"), path.join(ROOT, "tests/collector/compose.yaml")];
  const compose = (...args: string[]) => docker(["compose", ...files.flatMap((name) => ["-f", name]), ...args], env);
  const service = { "service.name": "sap-integration-suite-mcp-server" };
  const image = compose("config", "--images").trim();
  console.log(image);

  try {
    // Written before the Collector starts for the first time.
    await useServer(file);
    compose("up", "-d");
    await arrived("A file", recordsIn(readFileSync(file, "utf8")), service);

    siem.away = true;
    await useServer(file);
    renameSync(file, rotated);
    await useServer(file);
    while (siem.refused === 0) await sleep(200);
    compose("stop");
    await useServer(file);
    siem.away = false;
    compose("up", "-d");
    const written = [rotated, file].flatMap((name) => recordsIn(readFileSync(name, "utf8")));
    await arrived("Rotated, while the SIEM was away and the Collector restarted", written, service);
  } catch (error) {
    console.log(compose("logs", "--no-color"));
    throw error;
  } finally {
    compose("down");
  }

  // The format of containerd: time, stream, F for a whole line, and the line.
  siem.entries.length = 0;
  const output = (await useServer("stderr")).split("\n").filter(Boolean);
  const pods = folder("pods");
  const container = folder("pods", `sap-mcp_${POD}_0b0d9c1e-3f0b-4a39-8d0c-9c6f0f6b8f55`, "server");
  const lines = output.map((line) => `${new Date().toISOString().replace("Z", "000001Z")} stderr F ${line}\n`);
  writeFileSync(path.join(container, "0.log"), lines.join(""));
  const records = recordsIn(output.join("\n"));
  if (records.length === output.length) throw new Error("The server's log is missing among its records");
  const mounts = [
    `${path.join(EXAMPLE, "containers.yaml")}:/etc/otelcol/config.yaml:ro`,
    `${pods}:/var/log/pods:ro`,
    `${folder("state-of-containers")}:/var/lib/otelcol/file_storage`,
  ];
  const collector = docker(
    [
      ...["run", "--detach", "--network", "host", "--user", user, "--read-only", "--cap-drop", "ALL"],
      ...mounts.flatMap((mount) => ["--volume", mount]),
      ...["--env", "SIEM_OTLP_ENDPOINT", "--env", "SIEM_AUTHORIZATION", image],
      ...["--config=/etc/otelcol/config.yaml", "--config=yaml:exporters::otlp_http::encoding: json"],
    ],
    env,
  ).trim();
  try {
    await arrived("The output of a pod", records, {
      ...service,
      "k8s.namespace.name": "sap-mcp",
      "k8s.pod.name": POD,
    });
  } catch (error) {
    console.log(docker(["logs", collector]));
    throw error;
  } finally {
    docker(["rm", "--force", collector]);
  }
} finally {
  listener.close();
  await sap.close();
  rmSync(work, { recursive: true, force: true });
}
