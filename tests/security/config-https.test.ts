/**
 * tests/security/config-https.test.ts
 *
 * Regression tests for finding S5: plain HTTP must be rejected for SAP
 * service and OAuth2 token URLs, with an explicit exception for loopback
 * hosts (local development and test stubs).
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { applyEnv } from "../characterization/harness.js";

let restore: (() => void) | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
});

async function load(env: Record<string, string>): Promise<unknown> {
  restore = applyEnv(env);
  vi.resetModules();
  const mod = (await import("../../src/config/env.js")) as { loadEnvConfig: () => unknown };
  return mod.loadEnvConfig();
}

describe("S5: HTTPS-only SAP and token endpoints", () => {
  it.each([
    ["SAP_CPI_URL", { SAP_CPI_URL: "http://cpi.example.test/api/v1" }],
    [
      "SAP_APIM_TOKEN_URL",
      { SAP_APIM_URL: "https://apim.example.test", SAP_APIM_TOKEN_URL: "http://auth.example.test/oauth/token" },
    ],
    ["SAP_OC_URL", { SAP_OC_URL: "http://oc.example.test/elements/api-v2" }],
    ["SAP_EIC_URL", { SAP_EIC_URL: "http://10.0.0.5:8443" }],
  ])("rejects plain HTTP in %s", async (_name, env) => {
    await expect(load(env)).rejects.toThrow(/https/i);
  });

  it.each([
    ["127.0.0.1", "http://127.0.0.1:8080/api/v1"],
    ["localhost", "http://localhost:4004"],
    ["[::1]", "http://[::1]:9000"],
  ])("allows plain HTTP for the loopback host %s", async (_name, url) => {
    await expect(load({ SAP_CPI_URL: url })).resolves.toMatchObject({ cpi: { url } });
  });

  it("accepts HTTPS", async () => {
    await expect(load({ SAP_CPI_URL: "https://cpi.example.test/api/v1" })).resolves.toMatchObject({
      cpi: { url: "https://cpi.example.test/api/v1" },
    });
  });
});
