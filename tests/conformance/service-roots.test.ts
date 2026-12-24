/**
 * tests/conformance/service-roots.test.ts
 *
 * The manifest, the documented base URLs and the maps of keys and navigations agree with SAP's
 * definitions in specs/ (ADR 0015).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DOMAIN_MANIFEST, type SapService } from "../../src/core/domains.js";
import { locateServices } from "../../src/core/http/url.js";
import { CPI_ENTITY_KEYS } from "../../src/domains/CloudIntegration/shared.js";
import { IA_NAVIGATION, IaQueryableEntities } from "../../src/domains/IntegrationAssessment/shared.js";
import { loadOperations } from "./definitions.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

const operations = loadOperations();
const domains = DOMAIN_MANIFEST as readonly { module: string; envPrefix: string; services: readonly SapService[] }[];

/** Roots of a domain as SAP writes them. The messaging gateway of Event Mesh names its root in every path. */
function publishedRoots(module: string): string[] {
  const roots = operations
    .filter((o) => o.domain === module)
    .flatMap((o) => o.servers.map((server) => server || o.template.split("/").slice(0, 3).join("/")))
    // SAP's cloud access to an edge runtime: the location is part of the configured base URL.
    .map((root) => root.replace(/^\/location\/\{[^}]+\}/, ""));
  return [...new Set(roots)].sort();
}

describe("the manifest names SAP's services", () => {
  it.each(domains.map((d) => [d.module, d] as const))("%s: the roots of the definitions", (module, domain) => {
    expect(domain.services.map((service) => service.root).sort()).toEqual(publishedRoots(module));
  });

  it.each(domains.map((d) => [d.module, d] as const))("%s: a CSRF token where SAP documents one", (module, domain) => {
    for (const service of domain.services) {
      const definitions = operations.filter(
        (o) => o.domain === module && o.servers.some((server) => server.endsWith(service.root)),
      );
      const documented = definitions.some((o) => o.csrf);
      const writes = definitions.some((o) => o.method !== "GET");
      if (service.csrf === "fetch") expect(documented, service.root).toBe(true);
      else expect(documented, service.root).toBe(false);
      if (service.csrf === "on-demand") expect(writes, service.root).toBe(true);
    }
  });
});

describe("requests that SAP offers in one environment only", () => {
  it.each(domains.map((d) => [d.module, d] as const))("%s: the resources of the definitions", (module, domain) => {
    const documented: Record<string, string[]> = {};
    // The server changes none of these resources, so the readable ones are enough.
    for (const o of operations.filter((op) => op.domain === module && op.method === "GET" && op.onlyIn)) {
      const names = (documented[o.onlyIn ?? ""] ??= []);
      const name = o.segments[0]?.name ?? "";
      if (!names.includes(name)) names.push(name);
    }
    const sorted = (map: Readonly<Record<string, readonly string[]>>) =>
      Object.fromEntries(Object.entries(map).map(([environment, names]) => [environment, [...names].sort()]));
    expect(sorted(domain.services.find((service) => service.onlyIn)?.onlyIn ?? {})).toEqual(sorted(documented));
  });
});

describe("documented base URLs", () => {
  /** `SAP_<X>_URL` with its example value, from every file that shows one. */
  const examples = [".env.example", "README.md", "server.json"].flatMap((file) => {
    const text = read(file).replace(/"name": "(SAP_[A-Z]+_URL)"[^}]*?"placeholder": /g, "$1 ");
    return [...text.matchAll(/(SAP_(?:CPI|APIM|EM|IA|OC|EIC)_URL)\b[^\n]*?(https:\/\/<?[^\s"`]+)[`",]*\s*\|?$/gm)].map(
      (m) => ({ file, name: m[1] as string, url: (m[2] as string).replace(/<([^>]+)>/g, "sample") }),
    );
  });

  it("are shown for every domain in the environment file, the README and the registry entry", () => {
    for (const file of [".env.example", "README.md", "server.json"]) {
      const names = new Set(examples.filter((e) => e.file === file).map((e) => e.name));
      expect([...names].sort(), file).toEqual(domains.map((d) => `${d.envPrefix}_URL`).sort());
    }
  });

  it.each(examples)("$file: $name leads to the published services", ({ name, url }) => {
    const domain = domains.find((d) => `${d.envPrefix}_URL` === name);
    // The base that is left is the host alone, so every request goes to `https://<host><published root>`.
    expect(locateServices(url, domain?.services ?? []).base).toBe(new URL(url).origin);
  });
});

describe("keys and navigations of the entity tools", () => {
  const segmentsOf = (domain: string, entity: string) =>
    operations
      .filter((o) => o.domain === domain && o.method === "GET" && o.segments[0]?.name === entity && o.segments[0].key)
      .map((o) => o.segments);

  it("Cloud Integration: the key properties SAP names, and none where SAP reads no single entity", () => {
    for (const [entity, keys] of Object.entries(CPI_ENTITY_KEYS)) {
      const key = segmentsOf("CloudIntegration", entity).find((segments) => segments.length === 1)?.[0]?.key;
      // A single key is written without its name; the variable shows which one it is.
      const names = (key ?? []).map((part) => part.name || part.value.replace(/^'?\{|\}'?$/g, ""));
      expect([...keys].sort(), entity).toEqual(names.sort());
    }
  });

  it("Integration Assessment: exactly the navigations SAP publishes", () => {
    for (const entity of IaQueryableEntities) {
      const published = segmentsOf("IntegrationAssessment", entity)
        .filter((segments) => segments.length === 2)
        .map((segments) => segments[1]?.name);
      expect([...(IA_NAVIGATION[entity] ?? [])].sort(), entity).toEqual(published.sort());
    }
    // One level deep only: a longer path would need another rule in navigationSegment().
    const deeper = operations.filter((o) => o.domain === "IntegrationAssessment" && o.segments.length > 2);
    expect(deeper.map((o) => o.template)).toEqual([]);
  });
});
