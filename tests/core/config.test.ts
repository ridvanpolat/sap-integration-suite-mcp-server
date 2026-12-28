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
      messageList: false,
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
    [{ MCP_ENABLE_MESSAGE_LIST: "maybe" }, "messageList"],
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

  it("serves clients of the MCP revisions before 2026-07-28 unless MCP_LEGACY_PROTOCOL=reject", () => {
    expect(parseEnvConfig({}).legacyProtocol).toBe("serve");
    expect(parseEnvConfig({ MCP_LEGACY_PROTOCOL: "" }).legacyProtocol).toBe("serve");
    expect(parseEnvConfig({ MCP_LEGACY_PROTOCOL: "reject" }).legacyProtocol).toBe("reject");
    expect(() => parseEnvConfig({ MCP_LEGACY_PROTOCOL: "off" })).toThrow(/legacyProtocol/);
  });
});

describe("names of a deployment", () => {
  const names = (env: Record<string, string>) => parseEnvConfig(env).deployment;

  it("are optional, and the tenant is named after the host in SAP_CPI_URL", () => {
    expect(names({})).toEqual({});
    expect(names({ MCP_CUSTOMER: "", MCP_TENANT: "", MCP_LANDSCAPE: "" })).toEqual({});
    expect(names({ SAP_CPI_URL: "https://Acme-Test.it-cpi018.example.test:8443/api/v1" })).toEqual({
      tenant: "acme-test.it-cpi018.example.test",
    });
    expect(
      names({
        SAP_CPI_URL: "https://acme-test.example.test",
        MCP_CUSTOMER: "acme",
        MCP_TENANT: "acme_test-1.eu10",
        MCP_LANDSCAPE: "test",
      }),
    ).toEqual({ customer: "acme", tenant: "acme_test-1.eu10", landscape: "test" });
  });

  it("don't guess a tenant from the other services, whose hosts tenants share, or from an address", () => {
    expect(names({ SAP_APIM_URL: "https://eu10apiportal.example.test" })).toEqual({});
    expect(names({ SAP_CPI_URL: "http://[::1]:8080/api/v1" })).toEqual({});
  });

  it.each([
    ["spaces and signs", { MCP_CUSTOMER: "Acme & Co" }, "deployment.customer", "MCP_CUSTOMER"],
    ["a sign at the start", { MCP_CUSTOMER: "-acme" }, "deployment.customer", "MCP_CUSTOMER"],
    ["a line break", { MCP_TENANT: "acme\nprod" }, "deployment.tenant", "MCP_TENANT"],
    ["more characters than a host name has", { MCP_TENANT: "a".repeat(254) }, "deployment.tenant", "MCP_TENANT"],
    ["another landscape", { MCP_LANDSCAPE: "production" }, "deployment.landscape", '"prod"'],
  ])("reject %s without repeating the value", (_case, env, path, hint) => {
    const start = () => parseEnvConfig(env);
    expect(start).toThrow(path);
    expect(start).toThrow(hint);
    for (const value of Object.values(env)) expect(start).not.toThrow(value);
  });
});

describe("the output of audit records", () => {
  const names = { MCP_CUSTOMER: "acme", MCP_TENANT: "acme-test" };
  const file = path.resolve("audit.ndjson");

  it("is off by default, and is stderr or the absolute path of a file", () => {
    expect(parseEnvConfig({}).auditOutput).toBeUndefined();
    expect(parseEnvConfig({ MCP_AUDIT_OUTPUT: "" }).auditOutput).toBeUndefined();
    for (const target of ["stderr", file]) {
      expect(parseEnvConfig({ ...names, MCP_AUDIT_OUTPUT: target }).auditOutput).toBe(target);
    }
    for (const target of ["audit.ndjson", "./audit.ndjson", "true", "stdout", "STDERR"]) {
      expect(() => parseEnvConfig({ ...names, MCP_AUDIT_OUTPUT: target }), target).toThrow(
        'auditOutput: MCP_AUDIT_OUTPUT is "stderr" or the absolute path of a file',
      );
    }
  });

  it("needs a customer and a tenant, which every record names", () => {
    const output = { MCP_AUDIT_OUTPUT: "stderr" };
    expect(() => parseEnvConfig(output)).toThrow(/MCP_CUSTOMER as well(.|\n)*MCP_TENANT as well/);
    expect(() => parseEnvConfig({ ...output, MCP_CUSTOMER: "acme" })).toThrow("MCP_TENANT as well");
    // The host of the tenant is its default name, as everywhere else.
    const config = { ...output, MCP_CUSTOMER: "acme", SAP_CPI_URL: "https://acme-test.example.test" };
    expect(parseEnvConfig(config).deployment.tenant).toBe("acme-test.example.test");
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
      stateless: false,
    });
    expect(h.auth).toBeUndefined();
    expect(() => assertAuthenticationConfigured(h)).toThrow(/MCP_ALLOW_UNAUTHENTICATED/);
    expect(() =>
      assertAuthenticationConfigured(parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true" }, 0)),
    ).not.toThrow();
  });

  it("serves without sessions only with MCP_STATELESS=true", () => {
    expect(parseHttpConfig({ MCP_STATELESS: "true" }, 0).stateless).toBe(true);
    expect(parseHttpConfig({ MCP_STATELESS: "false" }, 0).stateless).toBe(false);
    expect(() => parseHttpConfig({ MCP_STATELESS: "yes please" }, 0)).toThrow(/stateless/i);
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

  it("ignores a path that is not a readable file", () => {
    const target: Record<string, string | undefined> = {};
    expect(() => loadEnvFile({ DOTENV_CONFIG_PATH: dir }, target)).not.toThrow();
    expect(target).toEqual({});
  });

  // The syntax dotenv 16 accepted, which the built-in parser reads the same way (checked on
  // Node.js 22, 24 and 26 for 2.1.0); the two differences are listed in the CHANGELOG.
  it.each([
    ["plain", "A=1", { A: "1" }],
    ["spaces around =", "A = 1", { A: "1" }],
    ["double quotes", 'A="two words"', { A: "two words" }],
    ["single quotes", "A='two words'", { A: "two words" }],
    ["backticks", "A=`two words`", { A: "two words" }],
    ["escaped newline in double quotes", 'A="l1\\nl2"', { A: "l1\nl2" }],
    ["escaped newline in single quotes", "A='l1\\nl2'", { A: "l1\\nl2" }],
    ["multi-line double quotes", 'A="l1\nl2"\nB=2', { A: "l1\nl2", B: "2" }],
    ["inline comment", "A=value # comment", { A: "value" }],
    ["hash in quotes", 'A="value # kept"', { A: "value # kept" }],
    ["export prefix", "export A=1", { A: "1" }],
    ["empty value", "A=", { A: "" }],
    ["comment lines and lines without =", "# c\nA\nB=2", { B: "2" }],
    ["CRLF line endings", "A=1\r\nB=2\r\n", { A: "1", B: "2" }],
    ["last duplicate wins", "A=1\nA=2", { A: "2" }],
    ["equals in value", "A=b=c", { A: "b=c" }],
    ["URL with query", "U=https://h.example/p?x=1&y=2", { U: "https://h.example/p?x=1&y=2" }],
    ["special characters", "S=a$b!c%d^e&f*g(h)", { S: "a$b!c%d^e&f*g(h)" }],
    ["no variable expansion", "A=${B}", { A: "${B}" }],
    ["byte order mark", "\uFEFFA=1", { A: "1" }],
  ])("reads %s", (_name, content, expected) => {
    const target: Record<string, string | undefined> = {};
    loadEnvFile({ DOTENV_CONFIG_PATH: envFile(content) }, target);
    expect(target).toEqual(expected);
  });

  // The two differences from dotenv 16 (CHANGELOG 2.1.0), pinned so that a change in Node.js shows.
  it("ignores KEY: value lines, which dotenv read as assignments", () => {
    const target: Record<string, string | undefined> = {};
    loadEnvFile({ DOTENV_CONFIG_PATH: envFile("A: 1\nB=2") }, target);
    expect(target).toEqual({ B: "2" });
  });

  it("ends a double-quoted value at the next double quote, even after a backslash", () => {
    const target: Record<string, string | undefined> = {};
    loadEnvFile({ DOTENV_CONFIG_PATH: envFile('A="say \\"hi\\""\nB=\'say "hi"\'') }, target);
    expect(target).toEqual({ A: "say \\", B: 'say "hi"' });
  });

  it("reads the file in DOTENV_CONFIG_ENCODING", () => {
    const file = path.join(dir, "latin1.env");
    writeFileSync(file, Buffer.from("A=caf\xe9\n", "latin1"));
    const target: Record<string, string | undefined> = {};
    loadEnvFile({ DOTENV_CONFIG_PATH: file, DOTENV_CONFIG_ENCODING: "latin1" }, target);
    expect(target).toEqual({ A: "café" });
  });

  it("reads ./.env relative to the working directory by default", () => {
    writeFileSync(path.join(dir, ".env"), "FROM_CWD=1\n");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
    const target: Record<string, string | undefined> = {};
    loadEnvFile({}, target);
    expect(cwd).toHaveBeenCalled();
    expect(target).toEqual({ FROM_CWD: "1" });
  });
});
