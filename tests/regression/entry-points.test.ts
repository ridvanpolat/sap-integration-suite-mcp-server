/**
 * tests/regression/entry-points.test.ts
 *
 * The package offers exactly two transports, STDIO and Streamable HTTP. The HTTP+SSE transport was
 * removed in 2.0.0 (docs/adr/0010).
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

const pkg = JSON.parse(read("package.json")) as {
  main: string;
  bin: Record<string, string>;
  scripts: Record<string, string>;
};

describe("entry points", () => {
  it("are STDIO and Streamable HTTP, each compiled from a source file", () => {
    expect(pkg.bin).toEqual({
      "sap-integration-suite-mcp-server": "dist/index.js",
      "sap-integration-suite-mcp-server-http": "dist/streamable-http.js",
    });
    for (const target of [pkg.main, ...Object.values(pkg.bin)]) {
      expect(existsSync(path.join(REPO_ROOT, target.replace(/^dist\//, "src/").replace(/\.js$/, ".ts"))), target).toBe(
        true,
      );
    }
  });

  it("start from npm scripts that point at existing files", () => {
    for (const [name, command] of Object.entries(pkg.scripts)) {
      for (const source of command.match(/\b(?:src|scripts)\/[\w/-]+\.ts\b/g) ?? []) {
        expect(existsSync(path.join(REPO_ROOT, source)), `${name}: ${source}`).toBe(true);
      }
      for (const compiled of command.match(/\bdist\/[\w/-]+\.js\b/g) ?? []) {
        const source = compiled.replace(/^dist\//, "src/").replace(/\.js$/, ".ts");
        expect(existsSync(path.join(REPO_ROOT, source)), `${name}: ${compiled}`).toBe(true);
      }
    }
  });

  it("do not use the SDK's SSE transport", () => {
    const sources = readdirSync(path.join(REPO_ROOT, "src"), { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".ts") && !file.startsWith("generated"),
    );
    expect(sources.length).toBeGreaterThan(50);
    const users = sources.filter((file) => read(path.join("src", file)).includes("SSEServerTransport"));
    expect(users).toEqual([]);
    expect(existsSync(path.join(REPO_ROOT, "src/sse.ts"))).toBe(false);
  });
});
