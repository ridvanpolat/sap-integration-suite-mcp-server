/**
 * tests/regression/kubernetes-example.test.ts
 *
 * The Kubernetes example (deploy/kubernetes) stays consistent with the image, the configuration and
 * the release: the published version, port 3000, user 1000, the probe paths, settings that exist,
 * the restricted Pod Security Standard and a termination grace period above the shutdown grace.
 * CI deploys it to a kind cluster (ci.yml, job "kubernetes"); this test checks what kind cannot.
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");
const DIR = "deploy/kubernetes";
const NAME = "sap-integration-suite-mcp-server";
const SELECTOR = { "app.kubernetes.io/name": NAME };

interface Probe {
  httpGet?: { path?: string; port?: string };
}
interface Container {
  name: string;
  image: string;
  ports?: Array<{ name?: string; containerPort?: number }>;
  envFrom?: Array<{ configMapRef?: { name: string }; secretRef?: { name: string } }>;
  startupProbe?: Probe;
  livenessProbe?: Probe;
  readinessProbe?: Probe;
  lifecycle?: { preStop?: { sleep?: { seconds?: number } } };
  resources?: { limits?: Record<string, string> };
  securityContext?: Record<string, unknown>;
  volumeMounts?: Array<{ name: string; mountPath: string }>;
}
interface Manifest {
  kind: string;
  metadata: { name: string; labels?: Record<string, string> };
  data?: Record<string, string>;
  spec?: {
    replicas?: number;
    selector?: { matchLabels?: Record<string, string> } & Record<string, unknown>;
    podSelector?: { matchLabels?: Record<string, string> };
    egress?: Array<{ to?: Array<{ ipBlock?: { cidr: string; except?: string[] } }> }>;
    ports?: Array<{ port: number; targetPort: string }>;
    template?: {
      metadata: { labels: Record<string, string> };
      spec: {
        automountServiceAccountToken?: boolean;
        enableServiceLinks?: boolean;
        terminationGracePeriodSeconds?: number;
        securityContext?: Record<string, unknown>;
        containers: Container[];
        volumes?: Array<{ name: string; emptyDir?: Record<string, unknown> }>;
      };
    };
  };
}

const kustomization = parse(read(`${DIR}/kustomization.yaml`)) as { namespace: string; resources: string[] };
const manifests = kustomization.resources.map((file) => parse(read(`${DIR}/${file}`)) as Manifest);
const byKind = (kind: string) => manifests.find((m) => m.kind === kind);
const deployment = byKind("Deployment");
const pod = deployment?.spec?.template?.spec;
const container = pod?.containers[0];
const config = byKind("ConfigMap")?.data ?? {};

describe("Kubernetes example", () => {
  it("lists every manifest of the directory in its kustomization", () => {
    const files = readdirSync(path.join(REPO_ROOT, DIR)).filter(
      (f) => f.endsWith(".yaml") && f !== "kustomization.yaml",
    );
    expect([...kustomization.resources].sort()).toEqual(files.sort());
    expect(manifests.map((m) => m.kind).sort()).toEqual(
      ["ConfigMap", "Deployment", "Namespace", "NetworkPolicy", "PodDisruptionBudget", "Service"].sort(),
    );
  });

  it("deploys the released image version", () => {
    const pkg = JSON.parse(read("package.json")) as { version: string };
    expect(container?.image).toBe(`ghcr.io/ridvanpolat/${NAME}:${pkg.version}`);
  });

  it("runs in a namespace that enforces the restricted Pod Security Standard", () => {
    const namespace = byKind("Namespace");
    expect(namespace?.metadata.name).toBe(kustomization.namespace);
    expect(namespace?.metadata.labels?.["pod-security.kubernetes.io/enforce"]).toBe("restricted");
  });

  it("runs as the image's unprivileged user with a read-only root filesystem", () => {
    expect(read("Dockerfile")).toMatch(/^USER node$/m);
    expect(pod?.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      seccompProfile: { type: "RuntimeDefault" },
    });
    expect(container?.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    expect(container?.volumeMounts).toEqual([{ name: "tmp", mountPath: "/tmp" }]);
    expect(pod?.volumes?.find((v) => v.name === "tmp")?.emptyDir).toBeDefined();
    expect(pod?.automountServiceAccountToken).toBe(false);
    // Service links would inject <SERVICE>_PORT variables, for example MCP_PORT for a Service "mcp".
    expect(pod?.enableServiceLinks).toBe(false);
  });

  it("probes the image's health endpoints on the port the image listens on", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toMatch(/PORT=3000\b/);
    expect(dockerfile).toMatch(/^EXPOSE 3000$/m);
    expect(container?.ports).toEqual([{ name: "http", containerPort: 3000 }]);
    expect(container?.startupProbe?.httpGet).toEqual({ path: "/livez", port: "http" });
    expect(container?.livenessProbe?.httpGet).toEqual({ path: "/livez", port: "http" });
    expect(container?.readinessProbe?.httpGet).toEqual({ path: "/readyz", port: "http" });
    expect(byKind("Service")?.spec?.ports).toEqual([{ name: "http", port: 80, targetPort: "http" }]);
  });

  it("waits for the shutdown to finish before Kubernetes kills the pod", () => {
    const shutdownGraceMs = Number(/^# MCP_SHUTDOWN_GRACE_MS=(\d+)$/m.exec(read(".env.example"))?.[1]);
    expect(shutdownGraceMs).toBeGreaterThan(0);
    const preStopSeconds = container?.lifecycle?.preStop?.sleep?.seconds ?? 0;
    expect(preStopSeconds).toBeGreaterThan(0);
    expect((pod?.terminationGracePeriodSeconds ?? 0) * 1000).toBeGreaterThan(preStopSeconds * 1000 + shutdownGraceMs);
  });

  it("serves several replicas without sessions and sets only documented variables", () => {
    expect(deployment?.spec?.replicas).toBeGreaterThan(1);
    expect(config["MCP_STATELESS"]).toBe("true");
    const documented = new Set([...read(".env.example").matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]));
    expect(Object.keys(config).filter((key) => !documented.has(key))).toEqual([]);
    expect(container?.envFrom).toEqual([{ configMapRef: { name: NAME } }, { secretRef: { name: NAME } }]);
    expect(container?.resources?.limits?.["memory"]).toBe("512Mi");
  });

  it("selects the Deployment's pods in the Service, budget and network policy", () => {
    expect(deployment?.spec?.template?.metadata.labels).toEqual(SELECTOR);
    expect(deployment?.spec?.selector?.matchLabels).toEqual(SELECTOR);
    expect(byKind("Service")?.spec?.selector).toEqual(SELECTOR);
    expect(byKind("PodDisruptionBudget")?.spec?.selector?.matchLabels).toEqual(SELECTOR);
    expect(byKind("NetworkPolicy")?.spec?.podSelector?.matchLabels).toEqual(SELECTOR);
  });

  it("keeps link-local addresses such as the cloud metadata service out of reach", () => {
    const blocks = (byKind("NetworkPolicy")?.spec?.egress ?? []).flatMap((rule) => rule.to ?? []);
    const open = blocks.filter((to) => to.ipBlock?.cidr === "0.0.0.0/0");
    expect(open.length).toBeGreaterThan(0);
    for (const to of open) expect(to.ipBlock?.except).toContain("169.254.0.0/16");
  });
});

describe("Kubernetes example CI overlay (tests/kubernetes)", () => {
  const overlay = parse(read("tests/kubernetes/kustomization.yaml")) as {
    resources: string[];
    secretGenerator: Array<{ name: string; namespace: string; literals: string[] }>;
  };

  it("deploys the example with a placeholder tenant on a reserved domain", () => {
    expect(overlay.resources).toEqual([`../../${DIR}`]);
    const [secret] = overlay.secretGenerator;
    expect(secret).toMatchObject({ name: NAME, namespace: kustomization.namespace });
    const urls = (secret?.literals ?? []).filter((l) => l.includes("://")).map((l) => new URL(l.split("=")[1] ?? ""));
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url.hostname.endsWith(".invalid"), url.hostname).toBe(true);
  });
});
