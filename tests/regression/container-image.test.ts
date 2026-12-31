/**
 * tests/regression/container-image.test.ts
 *
 * The runtime image carries no npm, npx, Corepack or Yarn. The copies bundled with the Node.js base
 * image have their own advisories (2.0.0 failed its image scan on npm's `tar`), and the server never
 * runs them. They are removed from a prepared root filesystem, which is then copied into an empty
 * image, so no layer contains them. The CI container job checks the built image itself.
 *
 * The image is published for linux/amd64 and linux/arm64. The stages that run npm produce only
 * JavaScript and run once, on the platform of the build machine; that is safe only while no
 * production dependency has native code or install scripts.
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
  /** The `--platform` of the FROM line; undefined for the target platform. */
  platform: string | undefined;
  body: string;
}

/** Splits a Dockerfile into its build stages. */
function stages(dockerfile: string): Stage[] {
  return dockerfile
    .split(/^FROM\s+/m)
    .slice(1)
    .map((part) => {
      const [head = "", ...rest] = part.split("\n");
      const match = /^(?:--platform=(\S+)\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(head);
      return { platform: match?.[1], image: match?.[2] ?? "", name: match?.[3] ?? "", body: rest.join("\n") };
    });
}

const PUBLISHED_PLATFORMS = ["linux/amd64", "linux/arm64"];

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

  it("runs the npm stages on the build platform and the root filesystem stage on the target", () => {
    expect(all.map((stage) => [stage.name, stage.platform])).toEqual([
      ["build", "$BUILDPLATFORM"],
      ["deps", "$BUILDPLATFORM"],
      ["rootfs", undefined],
      ["runtime", undefined],
    ]);
  });

  it("can copy the production dependencies across platforms: no native code or install scripts", () => {
    const lock = JSON.parse(read("package-lock.json")) as {
      packages: Record<
        string,
        { dev?: boolean; os?: unknown; cpu?: unknown; libc?: unknown; hasInstallScript?: boolean }
      >;
    };
    const production = Object.entries(lock.packages).filter(([key, entry]) => key !== "" && !entry.dev);
    expect(production.length).toBeGreaterThan(0);
    const platformBound = production
      .filter(([, entry]) => entry.os || entry.cpu || entry.libc || entry.hasInstallScript)
      .map(([key]) => key);
    expect(platformBound).toEqual([]);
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
    env?: Record<string, string>;
    with?: Record<string, unknown>;
  }
  interface Job {
    "runs-on"?: string;
    strategy?: { matrix?: { include?: Array<Record<string, string>> } };
    steps: Step[];
  }
  const workflow = parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, Job> };
  const job = workflow.jobs["container"];
  const steps = job?.steps ?? [];

  it("builds and checks every published platform on a runner of that architecture", () => {
    const matrix = job?.strategy?.matrix?.include ?? [];
    expect(matrix.map((entry) => entry["platform"])).toEqual(PUBLISHED_PLATFORMS);
    for (const entry of matrix) {
      expect(entry["platform"]).toBe(`linux/${entry["architecture"]}`);
      expect(entry["runner"]?.endsWith("-arm"), entry["runner"]).toBe(entry["architecture"] === "arm64");
    }
    expect(job?.["runs-on"]).toBe("${{ matrix.runner }}");
    const build = steps.find((step) => step.uses?.startsWith("docker/build-push-action@"));
    expect(build?.with?.["platforms"]).toBe("${{ matrix.platform }}");
    // The image itself says which platform it is for.
    const inspected = steps.find((step) => step.env?.["PLATFORM"] === "${{ matrix.platform }}")?.run ?? "";
    const comparison = inspected.split("\n").find((line) => line.startsWith("test "));
    expect(comparison).toContain("docker image inspect");
    expect(comparison).toContain("{{.Os}}/{{.Architecture}}");
    expect(comparison?.endsWith('" = "$PLATFORM"')).toBe(true);
    // Artefact names are unique within a run.
    expect(new Set(matrix.map((entry) => entry["artifact"])).size).toBe(matrix.length);
  });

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
    // Every step looks at the image that the job has built.
    const built = steps.find((step) => step.uses?.startsWith("docker/build-push-action@"))?.with?.["tags"];
    const scanned = steps.filter((step) => step.uses?.startsWith("aquasecurity/trivy-action@"));
    expect(scanned.map((step) => step.with?.["image-ref"])).toEqual([built, built]);
    for (const step of steps) if (step.run?.includes("docker run")) expect(step.run).toContain(built);
  });

  it("starts the image with the hardening options the documentation recommends", () => {
    const smoke = steps.find((step) => step.run?.includes("docker run -d"))?.run ?? "";
    for (const option of ["--read-only", "--tmpfs /tmp", "--cap-drop ALL", "--security-opt no-new-privileges"]) {
      expect(smoke).toContain(option);
    }
    expect(smoke.split("\n")).toContain('[ "$status" = "healthy" ]');
  });
});
