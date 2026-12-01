/**
 * tests/core/app.test.ts
 *
 * Unit tests for the decoupled core application logic (src/app.ts).
 */

import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer, createLogger } from "../../src/app.js";
import { parseEnvConfig, type EnvConfig } from "../../src/config/env.js";

describe("Core App (src/app.ts)", () => {
  // A5: importing src/app.ts no longer creates a server (the former `server` singleton
  // export was built with top-level await); every call returns a new, un-connected server.
  it("creates a new un-connected McpServer per call without import-time side effects", async () => {
    const first = await createServer();
    const second = await createServer();
    expect(first).toBeInstanceOf(McpServer);
    expect(first.server).toBeDefined();
    expect(first).not.toBe(second);
    expect(first.isConnected()).toBe(false);
  });

  it("creates a new McpServer instance via createServer factory", async () => {
    const customServer = await createServer({
      name: "custom-sap-server",
      version: "2.0.0",
    });

    expect(customServer).toBeInstanceOf(McpServer);
    expect(customServer.server).toBeDefined();
  });

  it("configures server with specific active domains from provided config", async () => {
    const mockConfig: EnvConfig = {
      ...parseEnvConfig({}),
      cpi: {
        url: "https://tenant-tmn.hci.eu10.hana.ondemand.com",
        tokenUrl: "https://oauth.authentication.eu10.hana.ondemand.com/oauth/token",
        clientId: "test-client",
        clientSecret: "test-secret",
      },
      apim: {},
      em: {},
      ia: {},
      oc: {},
      eic: {},
      maxResults: 25,
      logLevel: "info",
      exportTool: { enabled: false, maxBytes: 15 * 1024 * 1024 },
    };

    const domainServer = await createServer({ config: mockConfig });
    expect(domainServer).toBeInstanceOf(McpServer);
  });

  it("createLogger falls back to process.stderr when transport is not connected", () => {
    const testServer = new McpServer({ name: "test-logger", version: "1.0.0" }, { capabilities: { logging: {} } });

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const log = createLogger(testServer);

    log("info", "Test log message");

    // O1: records are structured JSON lines on stderr (MCP forwarding is skipped while not connected).
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const lines = stderrSpy.mock.calls.map((c) => String(c[0]));
        const record = lines
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .find((r) => r["message"] === "Test log message");
        expect(record).toMatchObject({ level: "info", event: "server.log", message: "Test log message" });
        expect(typeof record?.["timestamp"]).toBe("string");
        stderrSpy.mockRestore();
        resolve();
      }, 50);
    });
  });
});
