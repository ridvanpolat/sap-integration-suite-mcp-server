/**
 * tests/support/request-to.test.ts
 *
 * The request matcher answers for its own host only. The patterns it replaced treated the dots of the
 * host name as wildcards and matched anywhere in the URL.
 */

import { describe, it, expect } from "vitest";
import { requestTo } from "./request-to.js";

const BASE = "https://tenant.example.test";

describe("requestTo", () => {
  const matches = (url: string, path = "/api/Items$") => requestTo(BASE, path)({ request: new Request(url) });

  it.each([
    [`${BASE}/api/Items`, true],
    [`${BASE}/api/Items?$top=1`, true],
    [`${BASE}/api/Items/1`, false],
    [`${BASE}/v2/api/Items`, false],
    ["https://tenantXexample.test/api/Items", false],
    ["https://tenant.example.test.attacker.test/api/Items", false],
    [`https://attacker.test/${BASE}/api/Items`, false],
    ["http://tenant.example.test/api/Items", false],
    ["https://tenant.example.test:8443/api/Items", false],
  ])("%s -> %s", (url, expected) => {
    expect(matches(url)).toBe(expected);
  });

  it("matches a prefix when the pattern has no end anchor", () => {
    expect(matches(`${BASE}/api/Items/1`, "/api/Items")).toBe(true);
  });
});
