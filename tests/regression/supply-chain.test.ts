/**
 * tests/regression/supply-chain.test.ts
 *
 * Checks that guard the dependency and image supply chain: package signatures are verified in the
 * gate, Dependabot waits a week before proposing a new npm or action release, and the published
 * image is scanned every week, so an advisory published after a release does not go unnoticed.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<
    string,
    {
      permissions?: Record<string, string>;
      strategy?: { matrix?: { include?: Array<Record<string, string>> } };
      steps: Step[];
    }
  >;
}
const workflow = (file: string) => parse(read(`.github/workflows/${file}`)) as Workflow;

describe("CI gate", () => {
  it("verifies registry signatures and attestations right after the lockfile install", () => {
    const runs = (workflow("ci.yml").jobs["verify"]?.steps ?? []).map((step) => step.run);
    expect(runs.indexOf("npm audit signatures")).toBe(runs.indexOf("npm ci") + 1);
  });
});

describe("Dependabot", () => {
  const config = parse(read(".github/dependabot.yml")) as {
    updates: Array<{ "package-ecosystem": string; cooldown?: { "default-days"?: number } }>;
  };
  const cooldown = (ecosystem: string) =>
    config.updates.find((update) => update["package-ecosystem"] === ecosystem)?.cooldown?.["default-days"];

  it("proposes npm packages, actions and the Collector only once a release is at least 7 days old", () => {
    expect(cooldown("npm")).toBeGreaterThanOrEqual(7);
    expect(cooldown("github-actions")).toBeGreaterThanOrEqual(7);
    expect(cooldown("docker-compose")).toBeGreaterThanOrEqual(7);
  });

  it("keeps the platform default for the base image, whose digests carry security fixes", () => {
    expect(cooldown("docker")).toBeUndefined();
  });
});

describe("image-scan.yml", () => {
  const scan = workflow("image-scan.yml");
  const steps = scan.jobs["scan"]?.steps ?? [];

  it("runs every week and on demand, with read access plus code scanning uploads", () => {
    expect(Object.keys(scan.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(scan.permissions).toEqual({ contents: "read" });
    expect(scan.jobs["scan"]?.permissions).toEqual({ contents: "read", "security-events": "write" });
  });

  it("fails on fixable high or critical findings in the published image and reports them", () => {
    const trivy = steps.find((step) => step.uses?.startsWith("aquasecurity/trivy-action@"));
    expect(trivy?.with).toMatchObject({
      "scan-type": "image",
      "image-ref": "ghcr.io/${{ github.repository }}:latest",
      severity: "HIGH,CRITICAL",
      "ignore-unfixed": true,
      "exit-code": "1",
      format: "sarif",
    });
    const upload = steps.find((step) => step.uses?.startsWith("github/codeql-action/upload-sarif@"));
    expect(upload?.with?.["sarif_file"]).toBe(trivy?.with?.["output"]);
    // The findings are uploaded when the scan step fails because of them.
    expect(upload?.if).toContain("!cancelled()");
  });

  it("scans every published platform, each reported in its own category", () => {
    expect(scan.jobs["scan"]?.strategy?.matrix?.include).toEqual([
      { platform: "linux/amd64", category: "published-image" },
      { platform: "linux/arm64", category: "published-image-arm64" },
    ]);
    const trivy = steps.find((step) => step.uses?.startsWith("aquasecurity/trivy-action@"));
    expect(trivy?.env).toEqual({ TRIVY_PLATFORM: "${{ matrix.platform }}" });
    const upload = steps.find((step) => step.uses?.startsWith("github/codeql-action/upload-sarif@"));
    expect(upload?.with?.["category"]).toBe("${{ matrix.category }}");
  });

  it("uses only pinned actions", () => {
    for (const step of steps) if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
  });
});
