/**
 * tests/regression/collector-example.test.ts
 *
 * The Collector example (deploy/opentelemetry-collector) fits the records that the server writes, the
 * names of the Kubernetes example and its own Compose file. CI runs the Collector with it (ci.yml, job
 * "Collector example"); this test finds a part that has moved away without Docker.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { connectAudited } from "../support/audit-records.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIR = "deploy/opentelemetry-collector";
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");
const yaml = <T>(file: string) => parse(read(file)) as T;

interface Receiver {
  include: string[];
  include_file_path?: boolean;
  operators: Array<{ type: string; expr?: string }>;
}
interface Collector {
  extensions: { file_storage: { directory: string } };
  receivers: { file_log: Receiver };
}
const file = yaml<Collector>(`${DIR}/file.yaml`);
const containers = yaml<Collector>(`${DIR}/containers.yaml`);

describe("Collector example", () => {
  it("treats records from a file and from containers in the same way", () => {
    const { include: _path, include_file_path: _name, operators, ...receiver } = containers.receivers.file_log;
    const { include: _directory, operators: parser, ...expected } = file.receivers.file_log;
    expect(receiver).toEqual(expected);
    expect(operators.map(({ type }) => type)).toEqual(["container", "filter", "json_parser"]);
    expect(operators.slice(-1)).toEqual(parser);
    expect({ ...containers, receivers: undefined }).toEqual({ ...file, receivers: undefined });
  });

  it("tells the records of the server from its log", async () => {
    const [, filter] = containers.receivers.file_log.operators;
    const literal = /^not \(body startsWith (".*")\)$/.exec(filter?.expr ?? "")?.[1] ?? "null";
    const start = JSON.parse(literal) as string;
    const { call, output, log, close } = await connectAudited();
    await call("sap_cpi_query_entities", { entity: "IntegrationPackages" });
    await call("sap_cpi_manage_runtime_artifact", { action: "undeploy", artifactId: "acme_orders" });
    await close();
    const lines = output.text.split("\n").filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines.filter((line) => !line.startsWith(start))).toEqual([]);
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter((entry) => JSON.stringify(entry).startsWith(start))).toEqual([]);
  });

  it("reads the output of the pods in the Kubernetes example", () => {
    const { namespace } = yaml<{ namespace: string }>("deploy/kubernetes/kustomization.yaml");
    const { metadata, spec } = yaml<{
      metadata: { name: string };
      spec: { template: { spec: { containers: Array<{ name: string }> } } };
    }>("deploy/kubernetes/deployment.yaml");
    const container = spec.template.spec.containers[0]?.name;
    expect(containers.receivers.file_log.include).toEqual([
      `/var/log/pods/${namespace}_${metadata.name}-*/${container}/*.log`,
    ]);
  });

  it("gets from the Compose file what file.yaml needs, and no privileges", () => {
    const { collector } = yaml<{ services: Record<"collector", Record<string, unknown>> }>(
      `${DIR}/compose.yaml`,
    ).services;
    expect(collector["image"]).toMatch(/:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
    expect(collector).toMatchObject({
      command: ["--config=/etc/otelcol/config.yaml"],
      read_only: true,
      cap_drop: ["ALL"],
      security_opt: ["no-new-privileges:true"],
    });
    const used = [...read(`${DIR}/file.yaml`).matchAll(/\$\{env:(\w+)\}/g)].map(([, name]) => name);
    expect(Object.keys(collector["environment"] as object).sort()).toEqual(used.sort());
    const [directory] = file.receivers.file_log.include.map((include) => path.posix.dirname(include));
    expect(collector["volumes"]).toEqual([
      "./file.yaml:/etc/otelcol/config.yaml:ro",
      `\${AUDIT_DIRECTORY:?}:${directory}:ro`,
      `\${COLLECTOR_STATE:?}:${file.extensions.file_storage.directory}`,
    ]);
  });
});
