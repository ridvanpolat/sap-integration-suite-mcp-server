/**
 * tests/security/absolute-url.test.ts
 *
 * Regression test for finding S7 (latent): absolute URLs passed as a
 * request path were honoured while credentials were attached. The client must
 * only send credentials to the configured origin.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { createApiClient } from "../../src/core/apiClient.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch() {
  const calls: Array<{ url: string; authorization?: string }> = [];
  vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), authorization: headers["Authorization"] ?? headers["authorization"] });
    return Promise.resolve(Response.json({ d: { results: [] } }));
  });
  return calls;
}

describe("S7: credentials are only sent to the configured origin", () => {
  const client = () =>
    createApiClient({
      baseUrl: "https://cpi.example.test/api/v1",
      auth: { type: "bearer", token: "secret-bearer-token" },
      csrfEnabled: false,
    });

  it.each([
    "https://attacker.example.test/steal",
    "http://cpi.example.test/api/v1/IntegrationPackages",
    "https://user:pass@cpi.example.test/api/v1/IntegrationPackages",
    "https://cpi.example.test.attacker.example/api/v1",
  ])("rejects the absolute URL %s without sending a request", async (url) => {
    const calls = stubFetch();
    await expect(client().get(url)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("allows a same-origin absolute URL (e.g. an OData next link)", async () => {
    const calls = stubFetch();
    await client().get("https://cpi.example.test/api/v1/IntegrationPackages?$skiptoken=2");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.authorization).toBe("Bearer secret-bearer-token");
  });
});
