/**
 * tests/regression/container-image.test.ts
 *
 * The runtime image carries no npm, npx, Corepack or Yarn. The copies bundled with the Node.js base
 * image have their own advisories (2.0.0 failed its image scan on npm's `tar`), and the server never
 * runs them. They are removed from a prepared root filesystem, which is then copied into an empty
 * image, so no layer contains them. The CI container job checks the built image itself.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

interface Stage {
  image: string;
  name: string;
  body: string;
}

/** Splits a Dockerfile into its build stages. */
function stages(dockerfile: string): Stage[] {
  return dockerfile
    .split(/^FROM\s+/m)
    .slice(1)
    .map((part) => {
      const [head = "", ...rest] = part.split("\n");
      const match = /^(\S+)(?:\s+AS\s+(\S+))?/i.exec(head);
      return { image: match?.[1] ?? "", name: match?.[2] ?? "", body: rest.join("\n") };
    });
}

const PACKAGE_MANAGERS = [
  "/usr/local/lib/node_modules",
  "/usr/local/bin/npm",
  "/usr/local/bin/npx",
  "/usr/local/bin/corepack",
  "/usr/local/bin/yarn",
  "/usr/local/bin/yarnpkg",
  "/opt/yarn-v*",
];

describe("container image", () => {
  const all = stages(read("Dockerfile"));
  const runtime = all.at(-1);
  const rootfs = all.find((stage) => stage.name === "rootfs");

  it("is an empty image that receives one prepared root filesystem", () => {
    expect(runtime).toMatchObject({ image: "scratch", name: "runtime" });
    expect(runtime?.body).toMatch(/^COPY --from=rootfs \/ \/$/m);
    // Nothing is installed or copied in besides that filesystem.
    expect(runtime?.body.match(/^(RUN|COPY|ADD)\b.*$/gm)).toEqual(["COPY --from=rootfs / /"]);
  });

  it("has the base image's package managers removed from that filesystem", () => {
    // The arguments of `rm -rf`, across line continuations.
    const removal = /rm -rf ((?:[^\n\\]|\\\n)*)/.exec(rootfs?.body ?? "")?.[1] ?? "";
    expect(removal.split(/[\s\\]+/).filter(Boolean)).toEqual(PACKAGE_MANAGERS);
  });

  it("runs npm only in stages that are not part of the image", () => {
    const users = all.filter((stage) => /^RUN\b.*\bnpm\b/m.test(stage.body)).map((stage) => stage.name);
    expect(users).toEqual(["build", "deps"]);
    expect(rootfs?.body).toMatch(/^COPY --from=deps \/app\/node_modules \.\/node_modules$/m);
    expect(rootfs?.body).toMatch(/^COPY --from=build \/app\/dist \.\/dist$/m);
  });

  it("keeps the runtime settings an empty image does not inherit", () => {
    expect(runtime?.body).toMatch(/^ENV PATH=\/usr\/local\/sbin:\/usr\/local\/bin:/m);
    expect(runtime?.body).toMatch(/^USER node$/m);
    expect(runtime?.body).toMatch(/^ENTRYPOINT \["\/sbin\/tini", "--"\]$/m);
    expect(runtime?.body).toMatch(/^HEALTHCHECK /m);
  });
});

describe("ci.yml container job", () => {
  interface Step {
    name?: string;
    uses?: string;
    run?: string;
    with?: Record<string, unknown>;
  }
  const workflow = parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, { steps: Step[] }> };
  const steps = workflow.jobs["container"]?.steps ?? [];

  it("checks the built image for package managers and then fails on fixable high or critical findings", () => {
    const contents = steps.findIndex((step) =>
      ["npm", "npx", "corepack", "yarn", "yarnpkg"].every((tool) => new RegExp(`\\b${tool}\\b`).test(step.run ?? "")),
    );
    const scan = steps.findIndex(
      (step) => step.uses?.startsWith("aquasecurity/trivy-action@") && step.with?.["exit-code"] === "1",
    );
    expect(contents).toBeGreaterThanOrEqual(0);
    expect(scan).toBeGreaterThan(contents);
    expect(steps[scan]?.with).toMatchObject({ severity: "HIGH,CRITICAL", "ignore-unfixed": true });
  });

  it("starts the image with the hardening options the documentation recommends", () => {
    const smoke = steps.find((step) => step.run?.includes("docker run -d"))?.run ?? "";
    for (const option of ["--read-only", "--tmpfs /tmp", "--cap-drop ALL", "--security-opt no-new-privileges"]) {
      expect(smoke).toContain(option);
    }
  });
});
