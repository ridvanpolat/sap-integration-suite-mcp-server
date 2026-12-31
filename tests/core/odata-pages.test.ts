/**
 * tests/core/odata-pages.test.ts
 *
 * SAP cuts a list at 1,000 entries and links to the rest. A list read for the server's own use
 * follows that link within a cap, and says when it is not complete.
 */

import { describe, it, expect } from "vitest";
import { createApiClient } from "../../src/core/apiClient.js";
import { readCollection } from "../../src/core/odata-pages.js";

/** SAP stub with `pages` pages of one entry each; `link` builds the `__next` link to page n. */
function sap(pages: number, link: (page: number) => string) {
  const urls: string[] = [];
  const client = createApiClient({
    baseUrl: "https://gateway.example.test/sap",
    csrfEnabled: false,
    // One entry is over the context-window limit of an ordinary read.
    maxResults: 0,
    fetch: (url) => {
      urls.push(url);
      const page = Number(new URL(url).searchParams.get("$skiptoken") ?? 0);
      const next = page + 1 < pages ? { __next: link(page + 1) } : {};
      return Promise.resolve(Response.json({ d: { results: [{ Id: page }], __count: String(pages), ...next } }));
    },
  });
  return { client, urls };
}

describe("readCollection", () => {
  it("returns a single page uncut and complete", async () => {
    const { client, urls } = sap(1, String);
    expect(await readCollection(client, "/api/v1/Partners")).toEqual({ items: [{ Id: 0 }], total: 1, complete: true });
    expect(urls).toEqual(["https://gateway.example.test/sap/api/v1/Partners"]);
  });

  it.each([
    ["a relative link", (n: number) => `Partners?$skiptoken=${n}`],
    [
      "an absolute link to the SAP host behind the gateway",
      (n: number) => `https://sap.example.test/api/v1/Partners?$skiptoken=${n}`,
    ],
  ])("follows %s on the configured route and keeps the query", async (_name, link) => {
    const { client, urls } = sap(3, link);
    const result = await readCollection(client, "/api/v1/Partners", { $filter: "Pid eq 'acme'" });
    expect(result).toEqual({ items: [{ Id: 0 }, { Id: 1 }, { Id: 2 }], total: 3, complete: true });
    expect(new Set(urls.map((url) => url.split("?")[0]))).toEqual(
      new Set(["https://gateway.example.test/sap/api/v1/Partners"]),
    );
    expect(urls.every((url) => new URL(url).searchParams.get("$filter") === "Pid eq 'acme'")).toBe(true);
  });

  it("stops at the page cap and reports the list as incomplete", async () => {
    const { client, urls } = sap(9, (n) => `Partners?$skiptoken=${n}`);
    expect(await readCollection(client, "/api/v1/Partners", {}, 2)).toMatchObject({ total: 9, complete: false });
    expect(urls).toHaveLength(2);
  });

  it("reports the list as incomplete when the link carries no option to continue with", async () => {
    const { client, urls } = sap(3, () => "Partners");
    expect(await readCollection(client, "/api/v1/Partners")).toMatchObject({ items: [{ Id: 0 }], complete: false });
    expect(urls).toHaveLength(1);
  });

  it("reads no more than was asked for, whatever SAP links to", async () => {
    const { client, urls } = sap(9, (n) => `Partners?$skiptoken=${n}`);
    const result = await readCollection(client, "/api/v1/Partners", { $top: 2 });
    expect(result).toEqual({ items: [{ Id: 0 }, { Id: 1 }], total: 9, complete: true });
    expect(urls).toHaveLength(2);
  });
});
