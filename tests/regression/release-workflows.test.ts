/**
 * tests/regression/release-workflows.test.ts
 *
 * What a release may do. The npm package is published through npm trusted publishing (the identity
 * of publish.yml, no token); the image is the one the CI gate builds and scans. Both workflows run
 * only when a release is published, so nothing else exercises them.
 */

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { parse } from "yaml";

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}
interface Job {
  name?: string;
  uses?: string;
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  strategy?: { matrix?: { include?: Array<Record<string, string>> } };
  steps?: Step[];
}
interface Workflow {
  on: Record<string, { types?: string[] } | null>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

const DIR = fileURLToPath(new URL("../../.github/workflows", import.meta.url));
const load = (file: string) => {
  const text = readFileSync(path.join(DIR, file), "utf8");
  return { text, workflow: parse(text) as Workflow };
};

/** Every condition of a job or step. What is skipped looks as if it had passed, so a new one has to be added here. */
const CONDITIONS: Record<string, Array<[where: string, condition: string]>> = {
  "ci.yml": [
    // Can't run on a release, or has passed before the merge.
    ["portability", "github.event_name != 'release'"],
    ["secret-scan", "github.event_name != 'release'"],
    ["dependency-review", "github.event_name == 'pull_request'"],
    // These two skip no check: they run after a failure.
    ["container-result", "always()"],
    ["kubernetes: Diagnostics", "failure()"],
  ],
  "image-scan.yml": [
    ["scan: Upload findings to code scanning", "${{ !cancelled() && hashFiles('trivy-image.sarif') != '' }}"],
  ],
};

describe.each([
  ["publish.yml", "publish", { contents: "read", "id-token": "write" }],
  [
    "publish-ghcr.yml",
    "build-and-push-image",
    { contents: "read", packages: "write", attestations: "write", "id-token": "write" },
  ],
] as const)("%s", (file, jobName, permissions) => {
  const { text, workflow } = load(file);
  const job = workflow.jobs[jobName];
  const steps = job?.steps ?? [];

  it("runs only when a release is published, after the CI gate, with the permissions it needs", () => {
    expect(workflow.on).toEqual({ release: { types: ["published"] } });
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.jobs["ci"]?.uses).toBe("./.github/workflows/ci.yml");
    expect(job?.needs).toBe("ci");
    // A condition of its own, such as `!cancelled()`, would let it run after a gate that has failed.
    expect(job?.if).toBeUndefined();
    expect(job?.permissions).toEqual(permissions);
  });

  it("stops when the release tag is not the package version", () => {
    const check = steps.findIndex((s) => s.run?.includes("GITHUB_REF_NAME") && s.run.includes("package.json"));
    const publish = steps.findIndex((s) => s.run?.includes("npm publish") || s.with?.["push"] === true);
    expect(check).toBeGreaterThanOrEqual(0);
    expect(publish).toBeGreaterThan(check);
  });

  it("uses no long-lived secret, no dependency cache and only pinned actions", () => {
    const secrets = [...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
    expect(secrets.filter((s) => s !== "GITHUB_TOKEN")).toEqual([]);
    for (const step of steps) {
      // A cache input may only switch a cache off.
      const caches = Object.entries(step.with ?? {}).filter(([k, v]) => k.startsWith("cache") && v !== false);
      expect(caches).toEqual([]);
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

describe("publish.yml", () => {
  const steps = load("publish.yml").workflow.jobs["publish"]?.steps ?? [];

  it("lets npm authenticate with trusted publishing", () => {
    // A registry URL makes setup-node write an .npmrc that expects a token.
    for (const step of steps) {
      expect(step.with ?? {}).not.toHaveProperty("registry-url");
      expect(step.env ?? {}).not.toHaveProperty("NODE_AUTH_TOKEN");
    }
    expect(steps.at(-1)?.run).toBe("npm publish --provenance --access public");
    // The job can obtain the publishing identity, so no dependency may run install scripts in it.
    const installs = steps.map((s) => s.run ?? "").filter((run) => /\bnpm (ci|install|i)\b/.test(run));
    expect(installs).toEqual(["npm ci --ignore-scripts"]);
  });
});

describe("publish.yml registry listing", () => {
  const { workflow } = load("publish.yml");
  const job = workflow.jobs["mcp-registry"];
  const steps = job?.steps ?? [];
  const index = (match: (step: Step) => boolean) => steps.findIndex(match);
  /** Hosts of the https URLs a step's script requests. */
  const hosts = (run = "") => [...run.matchAll(/https:\/\/[^\s"'$]+/g)].map((m) => new URL(m[0]).host);

  it("runs after the npm package is published, with the identity token only", () => {
    expect(job?.needs).toBe("publish");
    expect(job?.permissions).toEqual({ contents: "read", "id-token": "write" });
  });

  it("checks server.json against the release before it waits for npm and publishes", () => {
    const check = index((s) => s.run?.includes("server.json") === true && s.run.includes("GITHUB_REF_NAME"));
    const wait = index((s) => hosts(s.run).some((host) => host === "registry.npmjs.org"));
    const publish = index((s) => s.run === "./mcp-publisher publish");
    expect(check).toBeGreaterThanOrEqual(0);
    expect(wait).toBeGreaterThan(check);
    expect(publish).toBeGreaterThan(wait);
  });

  it("runs a pinned publisher only after its checksum and signature are verified", () => {
    expect(job?.env?.["MCP_PUBLISHER_VERSION"]).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(job?.env?.["MCP_PUBLISHER_SHA256"]).toMatch(/^[0-9a-f]{64}$/);
    const download = steps.find((s) => s.run?.includes("mcp-publisher_linux_amd64.tar.gz"))?.run ?? "";
    expect(download).toContain("sha256sum -c -");
    expect(download).toContain("cosign verify-blob");
    expect(download).toContain(
      '--certificate-identity "https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/${MCP_PUBLISHER_VERSION}"',
    );
    expect(download.indexOf("sha256sum")).toBeLessThan(download.indexOf("tar xzf"));
    expect(download.indexOf("cosign verify-blob")).toBeLessThan(download.indexOf("tar xzf"));
    expect(download).not.toContain("releases/latest");
    for (const step of steps) if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
  });
});

describe("publish-ghcr.yml", () => {
  const steps = load("publish-ghcr.yml").workflow.jobs["build-and-push-image"]?.steps ?? [];

  it("publishes the platforms the CI gate verifies, with SBOM, provenance and attestation", () => {
    const build = steps.find((s) => s.with?.["push"] === true);
    expect(build?.with).toMatchObject({ platforms: "linux/amd64,linux/arm64", sbom: true, provenance: "mode=max" });
    const ci = load("ci.yml").workflow.jobs["container"]?.strategy?.matrix?.include ?? [];
    expect(ci.map((entry) => entry["platform"]).join(",")).toBe(build?.with?.["platforms"]);
    expect(steps.at(-1)?.uses).toMatch(/^actions\/attest-build-provenance@/);
    // What is attested is what was pushed.
    expect(build?.id).toBe("push");
    expect(steps.at(-1)?.with?.["subject-digest"]).toBe("${{ steps.push.outputs.digest }}");
  });

  it("emulates only arm64, with an emulator image pinned by digest and not restored from a cache", () => {
    const qemu = steps.findIndex((s) => s.uses?.startsWith("docker/setup-qemu-action@"));
    const build = steps.findIndex((s) => s.with?.["push"] === true);
    expect(qemu).toBeGreaterThanOrEqual(0);
    expect(qemu).toBeLessThan(build);
    expect(steps[qemu]?.with).toMatchObject({ platforms: "arm64", "cache-image": false });
    expect(steps[qemu]?.with?.["image"]).toMatch(/^docker\.io\/tonistiigi\/binfmt:[\w.-]+@sha256:[0-9a-f]{64}$/);
    for (const step of steps) if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
  });
});

describe("ci.yml as the release gate", () => {
  it("is callable", () => {
    expect(load("ci.yml").workflow.on).toHaveProperty("workflow_call");
  });

  it("builds the image for every platform as a release does, and pushes nothing", () => {
    const action = (file: string, job: string, name: string) =>
      load(file).workflow.jobs[job]?.steps?.find((step) => step.uses?.startsWith(`docker/${name}-action@`));
    const rehearsed = (name: string) => action("ci.yml", "container-release", name);
    const released = (name: string) => action("publish-ghcr.yml", "build-and-push-image", name);
    expect(rehearsed("setup-qemu")).toBeDefined();
    expect(rehearsed("setup-qemu")).toEqual(released("setup-qemu"));
    expect(rehearsed("setup-buildx")).toEqual(released("setup-buildx"));
    const { uses, with: options } = released("build-push") ?? {};
    const differs = ["push", "tags", "labels", "build-args"];
    const same = Object.fromEntries(Object.entries(options ?? {}).filter(([name]) => !differs.includes(name)));
    expect(rehearsed("build-push")).toMatchObject({ uses, with: { ...same, push: false } });
  });

  it("passes the check that main requires for the image only if every container job has succeeded", () => {
    const { "container-result": result, ...others } = load("ci.yml").workflow.jobs;
    const containers = Object.keys(others).filter((name) => name.startsWith("container"));
    expect(containers).toEqual(["container", "container-release"]);
    // The ruleset of main knows the job by this name.
    expect(result?.name).toBe("Container build, scan and SBOM");
    expect(result?.needs).toEqual(containers);
    const [step, ...rest] = result?.steps ?? [];
    expect(rest).toEqual([]);
    expect(Object.values(step?.env ?? {})).toEqual(containers.map((name) => `\${{ needs.${name}.result }}`));
    for (const name of Object.keys(step?.env ?? {})) {
      expect(step?.run?.split("\n")).toContain(`test "$${name}" = success`);
    }
  });

  it("only reads the repository, in every job", () => {
    const { workflow } = load("ci.yml");
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(Object.values(workflow.jobs).filter((job) => job.permissions)).toEqual([]);
  });
});

describe.each(readdirSync(DIR))("%s", (file) => {
  it("skips nothing but what is listed here", () => {
    const conditions = Object.entries(load(file).workflow.jobs).flatMap(([name, job]) => [
      [name, job.if],
      ...(job.steps ?? []).map((step) => [`${name}: ${step.name ?? step.uses}`, step.if]),
    ]);
    expect(conditions.filter(([, condition]) => condition !== undefined)).toEqual(CONDITIONS[file] ?? []);
  });

  it("lets nothing fail unnoticed, and runs only actions that are pinned to a commit", () => {
    const { text, workflow } = load(file);
    expect(text).not.toMatch(/continue-on-error|set \+e/);
    const used = Object.values(workflow.jobs).flatMap((job) => [job.uses, ...(job.steps ?? []).map((s) => s.uses)]);
    const actions = used.filter((name) => name !== undefined && !name.startsWith("./"));
    for (const action of actions) expect(action).toMatch(/@[0-9a-f]{40}$/);
  });
});
