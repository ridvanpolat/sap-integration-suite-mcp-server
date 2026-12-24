#!/usr/bin/env node
/**
 * SAP Integration Suite MCP Server — STDIO transport entry point.
 *
 * STDOUT is reserved for JSON-RPC frames: never use `console.*` here or in
 * any module; diagnostics go through MCP logging or stderr. `--check` reports
 * on the configured services instead of serving (src/check.ts).
 */

import { loadEnvFile } from "./config/env-file.js";
import { checkRequested, runEntry } from "./transports/lifecycle.js";
import { runStdioServer } from "./transports/stdio.js";

loadEnvFile();
const serveOrCheck = checkRequested() ? async () => (await import("./check.js")).runCheck() : runStdioServer;
runEntry("SAP MCP Server (STDIO)", serveOrCheck);
