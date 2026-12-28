/**
 * tests/regression/registry-listing.test.ts
 *
 * server.json is the server's entry in the MCP Registry, published by publish.yml for every
 * release. The registry accepts it only when the npm package of that version names the server in
 * `mcpName`, the name lies in the publisher's GitHub namespace and the description fits 100
 * characters; the listed environment variables must be ones the server reads. The address of a package
 * that is served over HTTP can only name variables of that list.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

interface ServerJson {
  $schema: string;
  name: string;
  description: string;
  version: string;
  repository: { url: string; source: string };
  packages: Array<{
    registryType: string;
    identifier: string;
    version: string;
    transport: { type: string; url: string };
    environmentVariables: Array<{ name: string; isSecret?: boolean; default?: string }>;
  }>;
}

const server = JSON.parse(read("server.json")) as ServerJson;
const pkg = JSON.parse(read("package.json")) as {
  name: string;
  version: string;
  mcpName: string;
  repository: { url: string };
};

describe("MCP Registry entry", () => {
  it("names the npm package of the same version, which names the server back", () => {
    expect(server.$schema).toMatch(
      /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/\d{4}-\d{2}-\d{2}\/server\.schema\.json$/,
    );
    expect(server.name).toBe(pkg.mcpName);
    expect(server.name).toMatch(/^io\.github\.ridvanpolat\/[a-zA-Z0-9._-]+$/);
    expect(server.version).toBe(pkg.version);
    expect(server.packages).toEqual([
      expect.objectContaining({
        registryType: "npm",
        identifier: pkg.name,
        version: pkg.version,
        transport: { type: "streamable-http", url: "http://127.0.0.1:{PORT}/mcp" },
      }),
    ]);
    expect(pkg.repository.url).toBe(`git+${server.repository.url}.git`);
  });

  it("has an address whose variables are settings with a default", () => {
    const [entry] = server.packages;
    const names = [...(entry?.transport.url ?? "").matchAll(/\{(\w+)\}/g)].map(([, name]) => name);
    expect(names).toEqual(["PORT"]);
    const port = entry?.environmentVariables.find(({ name }) => name === "PORT");
    expect(read("src/transports/http/serve.ts")).toContain(`const DEFAULT_PORT = ${port?.default};`);
  });

  it("keeps the description within the registry's limit", () => {
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });

  it("lists only variables the server reads, and marks the credentials secret", () => {
    const variables = server.packages[0]?.environmentVariables ?? [];
    expect(variables.length).toBeGreaterThan(0);
    const example = read(".env.example");
    for (const variable of variables) {
      expect(example, variable.name).toMatch(new RegExp(`^#? ?${variable.name}=`, "m"));
      expect(variable.isSecret === true, variable.name).toBe(/SECRET$/.test(variable.name));
    }
  });
});
