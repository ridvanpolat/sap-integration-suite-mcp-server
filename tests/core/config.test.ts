/**
 * tests/core/config.test.ts
 *
 * Validation rules of the environment and HTTP transport configuration.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { loadEnvFile } from "../../src/config/env-file.js";
import { domainConfig, getActiveDomains, parseEnvConfig } from "../../src/config/env.js";
import { assertAuthenticationConfigured, parseHttpConfig } from "../../src/config/http.js";
import { isLoopbackHostname, isSecureOrLoopbackUrl } from "../../src/config/shared.js";
import { manifestEntry } from "../../src/core/domains.js";

describe("environment configuration", () => {
  it("applies defaults", () => {
    const c = parseEnvConfig({});
    expect(c).toMatchObject({
      maxResults: 50,
      logLevel: "info",
      toolProfile: "full",
      redactSecrets: true,
      maxResultBytes: 1024 * 1024,
      maxConcurrentToolCalls: 8,
      exportTool: { enabled: false, maxBytes: 15 * 1024 * 1024 },
      resilience: { timeoutMs: 30_000, retryMaxAttempts: 3, circuitFailureThreshold: 5, maxConcurrency: 16 },
      metrics: { host: "127.0.0.1" },
    });
    expect(c.metrics.port).toBeUndefined();
    expect(getActiveDomains(c)).toEqual([]);
  });

  it("derives domain blocks and variable names from the manifest", () => {
    const c = parseEnvConfig({
      SAP_OC_URL: "https://oc.example.test",
      SAP_OC_USER_SECRET: "u",
      SAP_OC_ORG_SECRET: "o",
      SAP_EIC_URL: "https://eic.example.test",
      SAP_EIC_CLIENT_ID: "id",
    });
    expect(getActiveDomains(c)).toEqual(["open-connectors", "edge-integration-cell"]);
    expect(domainConfig(c, manifestEntry("open-connectors"))).toEqual({
      url: "https://oc.example.test",
      userSecret: "u",
      orgSecret: "o",
    });
    expect(domainConfig(c, manifestEntry("edge-integration-cell"))).toMatchObject({
      url: "https://eic.example.test",
      clientId: "id",
    });
  });

  it.each([
    [{ MCP_ENABLE_EXPORT_TOOL: "maybe" }, "exportTool.enabled"],
    [{ SAP_MAX_RESULTS: "-1" }, "maxResults"],
    [{ MCP_TOOL_PROFILE: "admin" }, "toolProfile"],
    [{ LOG_LEVEL: "verbose" }, "logLevel"],
    [{ MCP_METRICS_PORT: "70000" }, "metrics.port"],
    [{ SAP_RETRY_MAX_ATTEMPTS: "0" }, "resilience.retryMaxAttempts"],
  ])("rejects %j", (env, path) => {
    expect(() => parseEnvConfig(env)).toThrow(path);
  });

  it("parses booleans, lists and the metrics listener", () => {
    const c = parseEnvConfig({
      MCP_ENABLE_EXPORT_TOOL: "yes",
      MCP_REDACT_SECRETS: "off",
      SAP_EM_WEBHOOK_ALLOWED_HOSTS: " hooks.example.test, *.corp.example ,",
      MCP_METRICS_PORT: "9464",
      MCP_METRICS_HOST: "0.0.0.0",
    });
    expect(c.exportTool.enabled).toBe(true);
    expect(c.redactSecrets).toBe(false);
    expect(c.emWebhookAllowedHosts).toEqual(["hooks.example.test", "*.corp.example"]);
    expect(c.metrics).toEqual({ port: 9464, host: "0.0.0.0" });
  });
});

describe("HTTP transport configuration", () => {
  it("defaults to loopback, no CORS, no authentication", () => {
    const h = parseHttpConfig({}, 3001);
    expect(h).toMatchObject({
      host: "127.0.0.1",
      port: 3001,
      allowUnauthenticated: false,
      corsOrigins: [],
      allowedHosts: [],
      trustProxy: false,
    });
    expect(h.auth).toBeUndefined();
    expect(() => assertAuthenticationConfigured(h)).toThrow(/MCP_ALLOW_UNAUTHENTICATED/);
    expect(() =>
      assertAuthenticationConfigured(parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true" }, 0)),
    ).not.toThrow();
  });

  it("builds the auth configuration with defaults and custom scopes", () => {
    const h = parseHttpConfig(
      {
        MCP_AUTH_ISSUER: "https://idp.example.test",
        MCP_AUTH_AUDIENCE: "https://mcp.example.test/mcp/, api://other",
        MCP_AUTH_SCOPE_WRITE: "app.write",
        PORT: "8080",
        HOST: "0.0.0.0",
        MCP_ALLOWED_HOSTS: "mcp.example.test",
        MCP_CORS_ORIGINS: "https://console.example.test/",
        MCP_TRUST_PROXY: "1",
      },
      3001,
    );
    expect(h.auth).toMatchObject({
      issuer: "https://idp.example.test",
      audience: ["https://mcp.example.test/mcp/", "api://other"],
      algorithms: ["RS256", "PS256", "ES256"],
      resourceUrl: "https://mcp.example.test/mcp",
      scopes: { read: "sap.read", write: "app.write", destructive: "sap.destructive" },
    });
    expect(h).toMatchObject({
      port: 8080,
      host: "0.0.0.0",
      allowedHosts: ["mcp.example.test"],
      corsOrigins: ["https://console.example.test"],
      trustProxy: 1,
    });
  });

  it.each([
    [{ MCP_AUTH_ISSUER: "https://idp.example.test" }, "MCP_AUTH_AUDIENCE is required"],
    [{ MCP_AUTH_AUDIENCE: "https://mcp.example.test" }, "MCP_AUTH_ISSUER is required"],
    [{ MCP_AUTH_ISSUER: "https://idp.example.test", MCP_AUTH_AUDIENCE: "api://mcp" }, "MCP_PUBLIC_URL is required"],
    [{ MCP_AUTH_ISSUER: "http://idp.example.test", MCP_AUTH_AUDIENCE: "https://mcp.example.test" }, "https"],
    [
      {
        MCP_AUTH_ISSUER: "https://idp.example.test",
        MCP_AUTH_AUDIENCE: "https://m.test",
        MCP_AUTH_ALGORITHMS: "HS256",
      },
      "algorithms",
    ],
    [{ MCP_CORS_ORIGINS: "https://console.example.test/path" }, "corsOrigins"],
    [{ PORT: "99999" }, "port"],
  ])("rejects %j", (env, message) => {
    expect(() => parseHttpConfig(env, 3001)).toThrow(message);
  });

  it("accepts an opaque audience with MCP_PUBLIC_URL and parses trust proxy forms", () => {
    const h = parseHttpConfig(
      {
        MCP_AUTH_ISSUER: "https://idp.example.test",
        MCP_AUTH_AUDIENCE: "api://mcp",
        MCP_PUBLIC_URL: "https://mcp.example.test/mcp",
      },
      0,
    );
    expect(h.auth?.resourceUrl).toBe("https://mcp.example.test/mcp");
    expect(parseHttpConfig({ MCP_TRUST_PROXY: "true" }, 0).trustProxy).toBe(true);
    expect(parseHttpConfig({ MCP_TRUST_PROXY: "false" }, 0).trustProxy).toBe(false);
    expect(parseHttpConfig({ MCP_TRUST_PROXY: "loopback, uniquelocal" }, 0).trustProxy).toBe("loopback, uniquelocal");
  });
});

describe("URL helpers", () => {
  it.each([
    ["localhost", true],
    ["127.0.0.1", true],
    ["127.10.20.30", true],
    ["[::1]", true],
    ["10.0.0.1", false],
    ["localhost.example.test", false],
  ])("isLoopbackHostname(%s) = %s", (host, expected) => {
    expect(isLoopbackHostname(host)).toBe(expected);
  });

  it("accepts https and loopback http only", () => {
    expect(isSecureOrLoopbackUrl("https://sap.example.test")).toBe(true);
    expect(isSecureOrLoopbackUrl("http://127.0.0.1:8080")).toBe(true);
    expect(isSecureOrLoopbackUrl("http://sap.example.test")).toBe(false);
    expect(isSecureOrLoopbackUrl("ftp://sap.example.test")).toBe(false);
    expect(isSecureOrLoopbackUrl("not a url")).toBe(false);
  });
});

describe(".env file loading", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "sap-mcp-envfile-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function envFile(content: string): string {
    const file = path.join(dir, "test.env");
    writeFileSync(file, content);
    return file;
  }

  it("keeps variables that are already set and never writes to stdout", () => {
    const file = envFile("SAP_CPI_URL=https://from-file.example.test\nLOG_LEVEL=debug\n");
    const stdout = vi.spyOn(process.stdout, "write");
    const log = vi.spyOn(console, "log");
    const target: Record<string, string | undefined> = { LOG_LEVEL: "warn" };
    // dotenv's debug and "injecting env" output would go to stdout; both requests are ignored.
    loadEnvFile({ DOTENV_CONFIG_PATH: file, DOTENV_CONFIG_DEBUG: "true", DOTENV_CONFIG_QUIET: "false" }, target);
    expect(target).toEqual({ LOG_LEVEL: "warn", SAP_CPI_URL: "https://from-file.example.test" });
    expect(stdout).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("overrides existing variables only with DOTENV_CONFIG_OVERRIDE=true", () => {
    const file = envFile("LOG_LEVEL=debug\n");
    const target: Record<string, string | undefined> = { LOG_LEVEL: "warn" };
    loadEnvFile({ DOTENV_CONFIG_PATH: file, DOTENV_CONFIG_OVERRIDE: "true" }, target);
    expect(target["LOG_LEVEL"]).toBe("debug");
  });

  it("ignores a missing file silently", () => {
    const log = vi.spyOn(console, "log");
    const target: Record<string, string | undefined> = {};
    expect(() => loadEnvFile({ DOTENV_CONFIG_PATH: path.join(dir, "missing.env") }, target)).not.toThrow();
    expect(target).toEqual({});
    expect(log).not.toHaveBeenCalled();
  });
});
