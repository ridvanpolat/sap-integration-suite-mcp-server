/**
 * scripts/verify/identity-provider.ts
 *
 * One call from end to end with a token of the configured identity provider (for example Microsoft
 * Entra ID): gets an application token, starts the HTTP server with the same settings and calls it.
 * Needs VERIFY_CLIENT_ID and VERIFY_CLIENT_SECRET of a client application, and VERIFY_SCOPE where the
 * provider wants one (Entra: api://<application ID>/.default).
 */

import { spawn } from "node:child_process";
import { devNull } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { decodeJwt } from "jose";
import { callsOf } from "./calls.js";
import type { Settings } from "./run.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

/** Claims that standards or Microsoft define. Any other name could be the customer's own. */
const KNOWN_CLAIMS = new Set(
  "aio appid appidacr aud azp azpacr client_id exp groups iat idp idtyp iss jti nbf oid rh roles scope scp sub tid uti ver wids".split(
    " ",
  ),
);

async function applicationToken(settings: Settings): Promise<string> {
  const issuer = (settings["MCP_AUTH_ISSUER"] ?? "").replace(/\/+$/, "");
  const metadata = await fetch(`${issuer}/.well-known/openid-configuration`);
  const { token_endpoint: endpoint } = (await metadata.json()) as { token_endpoint: string };
  const answer = await fetch(endpoint, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: settings["VERIFY_CLIENT_ID"] ?? "",
      client_secret: settings["VERIFY_CLIENT_SECRET"] ?? "",
      ...(settings["VERIFY_SCOPE"] && { scope: settings["VERIFY_SCOPE"] }),
    }),
  });
  if (!answer.ok) throw new Error(`the token request was answered with ${answer.status}`);
  return ((await answer.json()) as { access_token: string }).access_token;
}

/** Starts the HTTP server on a free local port and resolves with its MCP address. */
async function startServer(settings: Settings, log: (line: string) => void) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/streamable-http.ts"], {
    cwd: ROOT,
    env: {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      ...settings,
      DOTENV_CONFIG_PATH: devNull,
      LOG_LEVEL: "info",
      MCP_TOOL_PROFILE: "read-only",
      // It listens locally and once, whatever the deployment does.
      HOST: "127.0.0.1",
      PORT: "0",
      MCP_ALLOWED_HOSTS: "",
      MCP_METRICS_PORT: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let output = "";
  const url = await new Promise<string>((resolve, reject) => {
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const port = /"event":"server\.listening".*"port":(\d+)/.exec(output)?.[1];
      if (port) resolve(`http://127.0.0.1:${port}/mcp`);
    });
    child.once("exit", () => {
      log(output);
      reject(new Error("the server didn't start"));
    });
  });
  return { url, stop: () => child.kill("SIGTERM") };
}

export async function signIn(settings: Settings, log: (line: string) => void): Promise<string[] | undefined> {
  if (!settings["MCP_AUTH_ISSUER"] || !settings["VERIFY_CLIENT_ID"] || !settings["VERIFY_CLIENT_SECRET"]) {
    return undefined;
  }
  const facts: string[] = [];
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const token = await applicationToken(settings);
    const claims = Object.keys(decodeJwt(token));
    const known = claims.filter((claim) => KNOWN_CLAIMS.has(claim)).sort();
    const others = claims.length - known.length;
    facts.push(
      `Claims of the token: ${known.map((claim) => `\`${claim}\``).join(", ")}${others ? ` and ${others} more` : ""}.`,
    );
    server = await startServer(settings, log);
    const client = new Client({ name: "verify-tenant", version: "1.0.0" });
    const requestInit = { headers: { Authorization: `Bearer ${token}` } };
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit }));
    const { tools } = await client.listTools();
    facts.push(`The server accepts it and offers ${tools.length} tools.`);
    const call = callsOf(tools).find(({ schema, args }) => !schema.required?.some((name) => !(name in args)));
    if (call) {
      const result = await client.callTool({ name: call.tool, arguments: { ...call.args } });
      const [content] = result.content;
      const code = content?.type === "text" ? /^\[[A-Z_]+\]/.exec(content.text)?.[0] : undefined;
      facts.push(`Call of \`${call.tool}\`: ${result.isError ? (code ?? "error") : "ok"}.`);
    }
    await client.close();
  } catch (error) {
    // The text can name the tenant or the application.
    log(`Sign-in: ${error instanceof Error ? error.message : String(error)}`);
    facts.push("Failed; the reason is in the output of the run.");
  } finally {
    server?.stop();
  }
  return facts;
}
