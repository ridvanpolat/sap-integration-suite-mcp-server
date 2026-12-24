/**
 * tests/core/url.test.ts
 *
 * Base URLs as operators configure them: the host, the URL of one service, or a gateway in front of
 * SAP. Every published service of the domain must be reached from each form (ADR 0015).
 */

import { describe, it, expect } from "vitest";
import { buildRequestUrl, gatewayBase, isPublished, locateServices } from "../../src/core/http/url.js";
import { DOMAIN_MANIFEST, type SapService } from "../../src/core/domains.js";
import { createApiClient } from "../../src/core/apiClient.js";

const APIM = ["/apiportal/api/1.0/Management.svc", "/api/1.0/AnalyticsService"];

describe("gatewayBase", () => {
  it.each([
    ["https://apim.example.test", "https://apim.example.test"],
    ["https://apim.example.test/", "https://apim.example.test"],
    // The form SAP's service documentation and the earlier examples of this repository use.
    ["https://apim.example.test/apiportal/api/1.0", "https://apim.example.test"],
    ["https://apim.example.test/apiportal/api/1.0/Management.svc/", "https://apim.example.test"],
    ["https://gateway.example.test/sap/apim", "https://gateway.example.test/sap/apim"],
    ["https://gateway.example.test:8443/sap/apiportal/api/1.0", "https://gateway.example.test:8443/sap"],
    ["https://apim.example.test/api/1.0/AnalyticsService", "https://apim.example.test"],
    // The path of a gateway that happens to look like the start of a secondary service stays.
    ["https://gateway.example.test/api", "https://gateway.example.test/api"],
  ])("%s -> %s", (configured, expected) => {
    expect(gatewayBase(configured, APIM)).toBe(expected);
  });

  it("reaches every service of a domain from the URL of any one of them", () => {
    for (const { services } of DOMAIN_MANIFEST as readonly { services: readonly SapService[] }[]) {
      const roots = services.filter((service) => !service.onlyAt).map((service) => service.root);
      for (const prefix of ["https://host.example.test", "https://gateway.example.test/sap"]) {
        for (const configured of ["", ...roots]) {
          const { base, services: offered } = locateServices(`${prefix}${configured}`, services);
          expect(offered.map((service) => service.root)).toEqual(roots);
          for (const root of roots) expect(buildRequestUrl(base, `${root}/X`)).toBe(`${prefix}${root}/X`);
        }
      }
    }
  });
});

describe("isPublished", () => {
  const published = locateServices(
    "https://apim.example.test",
    APIM.map((root) => ({ root, csrf: "none" as const })),
  );
  it.each([
    ["https://apim.example.test/apiportal/api/1.0/Management.svc/APIProxies", true],
    ["https://apim.example.test/api/1.0/AnalyticsService?$top=1", true],
    ["https://apim.example.test/apiportal/api/1.0/Management.svcX/APIProxies", false],
    ["https://apim.example.test/apiportal/api/1.0/Other.svc/APIProxies", false],
    ["https://other.example.test/apiportal/api/1.0/Management.svc/APIProxies", false],
  ])("%s: %s", (url, expected) => {
    expect(isPublished(url, published)).toBe(expected);
  });
});

describe("a client with a list of published services", () => {
  const edge: readonly SapService[] = DOMAIN_MANIFEST.find((d) => d.key === "edge-integration-cell")!.services;

  const clientAt = (baseUrl: string) => {
    const sent: string[] = [];
    const client = createApiClient({
      baseUrl,
      services: edge,
      fetch: (url, init) => {
        sent.push(`${init.method} ${url}`);
        return Promise.resolve(Response.json({ d: { results: [] } }, { headers: { "x-csrf-token": "t" } }));
      },
    });
    return { client, sent };
  };

  it("sends no request outside of them, whichever tool or resource asks", async () => {
    const { client, sent } = clientAt("https://edge.example.test");
    await expect(client.get("/api/v1/Partners")).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    await expect(client.post("/admin/Restart")).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
    expect(sent).toEqual([]);
    await client.get("/local/api/v1/Partners");
    expect(sent).toEqual(["GET https://edge.example.test/local/api/v1/Partners"]);
  });

  it("offers the partner directory alone, with changes, at SAP's cloud access to an edge runtime", async () => {
    for (const suffix of ["", "/api/v1"]) {
      const { client, sent } = clientAt(`https://cpi.example.test/location/edge01${suffix}`);
      await expect(client.get("/local/api/v1/MessageProcessingLogs")).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
      await client.post("/api/v1/StringParameters", {});
      expect(sent).toEqual([
        "GET https://cpi.example.test/location/edge01/api/v1/",
        "POST https://cpi.example.test/location/edge01/api/v1/StringParameters",
      ]);
    }
  });
});
