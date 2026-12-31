/**
 * tests/regression/entry-points.test.ts
 *
 * The package has one transport, Streamable HTTP. HTTP+SSE was removed in 2.0.0 (docs/adr/0010) and STDIO
 * in 4.0.0 (docs/adr/0025).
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

describe("the entry point", () => {
  it("is the server for Streamable HTTP, under both names that the package has had", () => {
    const server = "dist/streamable-http.js";
    expect(pkg.main).toBe(server);
    expect(pkg.bin).toEqual({
      "sap-integration-suite-mcp-server": server,
      "sap-integration-suite-mcp-server-http": server,
    });
    expect(existsSync(path.join(REPO_ROOT, "src/streamable-http.ts"))).toBe(true);
  });

  it("starts from npm scripts that point at existing files", () => {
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

  it("uses no other transport of the SDK", () => {
    const sources = readdirSync(path.join(REPO_ROOT, "src"), { recursive: true, encoding: "utf8" }).filter((file) =>
      file.endsWith(".ts"),
    );
    expect(sources.length).toBeGreaterThan(50);
    const others = /SSEServerTransport|StdioServerTransport|serveStdio|server\/stdio/;
    expect(sources.filter((file) => others.test(read(path.join("src", file))))).toEqual([]);
    for (const removed of ["src/sse.ts", "src/index.ts"]) expect(existsSync(path.join(REPO_ROOT, removed))).toBe(false);
  });
});
