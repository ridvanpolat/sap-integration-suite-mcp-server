#!/usr/bin/env node
/**
 * SAP Integration Suite MCP Server — STDIO transport entry point.
 *
 * STDOUT is reserved for JSON-RPC frames: never use `console.*` here or in
 * any module; diagnostics go through MCP logging or stderr.
 */

import { loadEnvFile } from "./config/env-file.js";
import { runEntry } from "./transports/lifecycle.js";
import { runStdioServer } from "./transports/stdio.js";

loadEnvFile();
runEntry("SAP MCP Server (STDIO)", runStdioServer);
