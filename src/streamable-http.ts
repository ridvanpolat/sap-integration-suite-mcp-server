#!/usr/bin/env node
/**
 * SAP Integration Suite MCP Server — Streamable HTTP transport entry point.
 *
 * Endpoints: POST/GET/DELETE /mcp, GET /health. The application itself lives
 * in src/transports/http/streamable-app.ts; this module only starts it. HTTP
 * transports refuse to start without inbound authentication unless
 * MCP_ALLOW_UNAUTHENTICATED=true is set.
 */

import { loadEnvFile } from "./config/env-file.js";
import { runHttpEntry } from "./transports/http/serve.js";

loadEnvFile();
runHttpEntry("streamable-http");
