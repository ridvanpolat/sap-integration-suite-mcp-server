/**
 * tests/security/credentials.test.ts
 *
 * Signing in at SAP with a certificate and with secrets that are replaced while the server runs
 * (docs/adr/0020), against a local token endpoint with mutual TLS. Whatever happens, no private key and
 * no secret may get into a log, an error, a metric, an audit record or the report of `--check`.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../../src/app.js";
import { check, formatReport } from "../../src/check.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { createApiClient } from "../../src/core/apiClient.js";
import { watchCertificates } from "../../src/core/credentials/watch.js";
import { createAuthProvider } from "../../src/core/http/auth.js";
import { createLogger } from "../../src/core/logger.js";
import { createRuntime, startAudit, type Runtime } from "../../src/runtime.js";
import { MemoryOutput } from "../support/audit-records.js";
import { daysFromNow, makeCertificate, type TestCertificate } from "../support/certificates.js";
import { startTokenServer, type TokenServer } from "../support/token-server.js";

type Env = Record<string, string>;

const PACKAGES = "/api/v1/IntegrationPackages";
const SECRET = "s3cret-of-acme";
let folder: string;
let tokens: TokenServer;
let client: TestCertificate;
const at = (name: string) => join(folder, name);
const write = (name: string, content: string) => {
  writeFileSync(at(name), content);
  return at(name);
};

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "credentials-"));
  tokens = await startTokenServer();
  client = makeCertificate({ commonName: "acme-client", issuer: tokens.authority });
});
afterAll(async () => {
  await tokens.close();
  rmSync(folder, { recursive: true });
});
beforeEach(() => {
  tokens.reset();
  write("cert", client.cert);
  write("key", client.key);
  write("secret", SECRET);
});

const COMMON: Env = {
  SAP_CPI_URL: "https://acme.it-cpi001.example.test/api/v1",
  SAP_CPI_CLIENT_ID: "sb-acme",
  SAP_RETRY_BASE_DELAY_MS: "1",
  SAP_RETRY_MAX_DELAY_MS: "1",
  LOG_LEVEL: "debug",
};
const withCertificate = (): Env => ({
  ...COMMON,
  SAP_CPI_TOKEN_URL: tokens.url,
  SAP_CPI_CLIENT_CERT_FILE: at("cert"),
  SAP_CPI_CLIENT_KEY_FILE: at("key"),
});
const withSecretFile = (): Env => ({
  ...COMMON,
  SAP_CPI_TOKEN_URL: "https://acme.authentication.example.test/oauth/token",
  SAP_CPI_CLIENT_SECRET_FILE: at("secret"),
});

interface Sent {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly csrf: string | null;
  readonly cookie: string | null;
}
type Answer = Response | Promise<Response> | undefined;

/** A runtime whose fetch is a stub; everything it writes ends up in `written`. */
function start(env: Env, answer: (sent: Sent) => Answer = () => undefined) {
  const written: string[] = [];
  const sent: Sent[] = [];
  const logger = createLogger({ level: "debug", sink: (line) => void written.push(line) });
  const auditOutput = new MemoryOutput();
  const runtime = createRuntime(parseEnvConfig(env), {
    logger,
    auditLogger: logger,
    auditOutput,
    metrics: true,
    fetch: (url, init) => {
      const headers = new Headers(init.headers);
      const [authorization, csrf, cookie] = ["authorization", "x-csrf-token", "cookie"].map((name) =>
        headers.get(name),
      );
      const request = { method: init.method!, url, authorization: authorization!, csrf: csrf!, cookie: cookie! };
      sent.push(request);
      const token = url.endsWith("/oauth/token") && Response.json({ access_token: `fetched-${sent.length}` });
      return Promise.resolve(answer(request) ?? (token || Response.json({ d: { results: [] } })));
    },
  });
  const service = runtime.domains[0]!.client;
  /** A read, and the token that it carried. */
  const read = async (path = PACKAGES) => {
    await service.get(path);
    return sent.at(-1)?.authorization;
  };
  return { runtime, client: service, read, sent, written, auditOutput };
}

async function connectTo(runtime: Runtime) {
  await startAudit(runtime, { transport: "stdio" });
  const server = await createServer({ runtime });
  const [there, here] = InMemoryTransport.createLinkedPair();
  const connected = new Client({ name: "tests", version: "1.0.0" });
  await Promise.all([server.connect(there), connected.connect(here)]);
  return { client: connected, server };
}

const basic = (secret: string, id = "sb-acme") => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;

describe("a client certificate", () => {
  it("signs the token request in, and nothing else", async () => {
    const { read, sent } = start(withCertificate());
    expect(await read()).toBe("Bearer token-1");
    await read();
    expect(tokens.requests).toHaveLength(1);
    const [{ client: name, form, authorization }] = tokens.requests as [TokenServer["requests"][0]];
    expect([name, authorization]).toEqual(["acme-client", undefined]);
    expect(Object.fromEntries(form)).toEqual({ grant_type: "client_credentials", client_id: "sb-acme" });
    // The calls to the API don't go through the connection with the certificate.
    expect(sent.map(({ url }) => new URL(url).host)).toEqual(Array(2).fill("acme.it-cpi001.example.test"));
  });

  it("is replaced while the server runs", async () => {
    const answers = [undefined, new Response(null, { status: 401 })];
    const { read } = start(withCertificate(), () => answers.shift());
    await read();
    const next = makeCertificate({ commonName: "acme-client-2", issuer: tokens.authority });
    write("cert", next.cert);
    write("key", next.key);
    // SAP refuses the old token, so the server gets another one with what the files hold by then.
    expect(await read()).toBe("Bearer token-2");
    expect(tokens.requests.map((request) => request.client)).toEqual(["acme-client", "acme-client-2"]);
  });

  it("that the token server doesn't accept gives an error that says so", async () => {
    const stranger = makeCertificate({ commonName: "globex-client" });
    write("cert", stranger.cert);
    write("key", stranger.key);
    const { client: service } = start({ ...withCertificate(), SAP_RETRY_MAX_ATTEMPTS: "2" });
    await expect(service.get(PACKAGES)).rejects.toMatchObject({
      code: "UPSTREAM_NETWORK_ERROR",
      message: expect.stringContaining("OAuth2 token request failed"),
    });
    expect(tokens.requests).toEqual([]);
  });

  it.each([
    ["an authority that the server doesn't trust", { trusted: false }],
    ["another host", { host: "acme.authentication.example.test" }],
  ])("isn't used with a token server whose certificate is from %s", async (_what, options) => {
    const wrong = await startTokenServer(options);
    try {
      // The server would let this client in. It is the client that has to notice.
      const known = makeCertificate({ commonName: "acme-client", issuer: wrong.authority });
      write("cert", known.cert);
      write("key", known.key);
      const { client: service } = start({ ...withCertificate(), SAP_CPI_TOKEN_URL: wrong.url });
      await expect(service.get(PACKAGES)).rejects.toMatchObject({ code: "UPSTREAM_NETWORK_ERROR" });
      expect(wrong.requests).toEqual([]);
    } finally {
      await wrong.close();
    }
  });

  it("gets over an answer that changes the protocol", async () => {
    const raw = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
    const { client: service } = start({
      ...withCertificate(),
      SAP_TIMEOUT_MS: "1000",
      SAP_RETRY_MAX_ATTEMPTS: "1",
    });
    tokens.answer({ status: 101, raw });
    await expect(service.getAccessToken()).rejects.toMatchObject({ code: "UPSTREAM_NETWORK_ERROR" });
    expect(await service.getAccessToken()).toBe("token-2");
  }, 5_000);

  it("keeps deadline, repeats and size limit of a token request, and follows no redirect", async () => {
    const token = async (env: Env = {}) => start({ ...withCertificate(), ...env }).client.getAccessToken();
    tokens.answer({ status: 503 }, { status: 429, headers: { "retry-after": "0" } });
    expect(await token()).toBe("token-3");
    tokens.answer({ status: 200, body: '{"access_', stall: true });
    await expect(token({ SAP_TIMEOUT_MS: "200" })).rejects.toMatchObject({ code: "UPSTREAM_TIMEOUT" });
    tokens.answer({ status: 200, body: "x".repeat(1024 * 1024 + 1) });
    await expect(token()).rejects.toThrow("exceeds the 1048576 byte limit");
    tokens.answer({ status: 204, body: "" });
    await expect(token()).rejects.toMatchObject({ code: "UPSTREAM_INVALID_RESPONSE" });
    const before = tokens.requests.length;
    tokens.answer({ status: 307, headers: { location: tokens.url } });
    await expect(token()).rejects.toThrow("OAuth2 token request failed: 307");
    expect(tokens.requests).toHaveLength(before + 1);
  });

  it("shows its end as a metric, also after it was replaced", async () => {
    const { runtime, client: service } = start(withCertificate());
    const value = (certificate: TestCertificate, days: number) => {
      const [, seconds] = /expiry_timestamp_seconds\{domain="cloud-integration"\} (\d+)/.exec(
        runtime.metrics.render(),
      )!;
      expect(certificate.cert).toContain("BEGIN");
      expect(Math.abs(Number(seconds) - daysFromNow(days).getTime() / 1000)).toBeLessThan(120);
    };
    value(client, 364);
    const next = makeCertificate({ commonName: "acme", issuer: tokens.authority, validTo: daysFromNow(30) });
    write("cert", next.cert);
    write("key", next.key);
    await service.getAccessToken();
    value(next, 30);
  });
});

describe("a secret from a file", () => {
  it("is read before each token request", async () => {
    const answers: Array<Response | undefined> = [undefined, undefined, new Response(null, { status: 401 })];
    const { read, sent } = start(withSecretFile(), () => answers.shift());
    await read();
    write("secret", "the-next-secret\n");
    await read();
    const signIns = sent.filter(({ url }) => url.endsWith("/oauth/token"));
    expect(signIns.map(({ authorization }) => authorization)).toEqual([basic(SECRET), basic("the-next-secret")]);
  });

  it("is read once more after a 401 from the token endpoint, and sent again only if it changed", async () => {
    let refusals = 0;
    const { client: service, sent } = start(withSecretFile(), ({ authorization }) => {
      if (authorization !== basic(SECRET)) return undefined;
      // The rotation reaches the file while the request with the old secret is on its way.
      if (++refusals === 1) write("secret", "the-next-secret");
      return new Response(null, { status: 401 });
    });
    expect(await service.getAccessToken()).toBe("fetched-2");
    expect(sent.map(({ authorization }) => authorization)).toEqual([basic(SECRET), basic("the-next-secret")]);

    write("secret", SECRET);
    const refused = start(withSecretFile(), () => new Response(null, { status: 401 }));
    await expect(refused.client.getAccessToken()).rejects.toMatchObject({ code: "UPSTREAM_UNAUTHORIZED" });
    expect(refused.sent).toHaveLength(1);
  });

  it("changes together with the client ID, which audit records then name", async () => {
    const { SAP_CPI_CLIENT_ID: _value, ...rest } = withSecretFile();
    const names = { MCP_AUDIT_OUTPUT: "stderr", MCP_CUSTOMER: "acme" };
    const env = { ...rest, ...names, SAP_CPI_CLIENT_ID_FILE: write("id", "sb-first\n") };
    const { runtime, client: service, sent, auditOutput } = start(env);
    await startAudit(runtime, { transport: "stdio" });
    const clientId = () => {
      const { settings, sap } = auditOutput.records().at(-1) as {
        settings?: { services: Array<{ client_id: string }> };
        sap?: { client_id: string };
      };
      return settings?.services[0]?.client_id ?? sap?.client_id;
    };
    expect(clientId()).toBe("sb-first");
    write("id", "sb-second");
    write("secret", "the-next-secret");
    await service.getAccessToken();
    expect(sent.at(-1)?.authorization).toBe(basic("the-next-secret", "sb-second"));
    const resource = { uri: "sap://acme", service: "cloud-integration" };
    const call = runtime.agentAudit!.resourceRead({ resource, auth: undefined, ids: { correlationId: "1" } });
    await call.end({ failed: false });
    expect(clientId()).toBe("sb-second");
    await runtime.agentAudit!.stop();
  });

  it("changes the client in the audit record of a call exactly when the call's token does", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { SAP_CPI_CLIENT_ID: _value, ...rest } = withCertificate();
    const env = { ...rest, MCP_AUDIT_OUTPUT: "stderr", MCP_CUSTOMER: "acme", SAP_CPI_CLIENT_ID_FILE: at("id") };
    const use = (id: string) => {
      const next = makeCertificate({ commonName: id, issuer: tokens.authority });
      write("id", id);
      write("cert", next.cert);
      write("key", next.key);
    };
    use("sb-first");
    let refuse: string | undefined;
    const { runtime, sent, auditOutput } = start(env, ({ authorization }) =>
      authorization === refuse ? new Response(null, { status: 401 }) : undefined,
    );
    const reads = vi.spyOn(runtime.credentials.get("cloud-integration")!, "refresh");
    const stop = watchCertificates(runtime.credentials, runtime.logger);
    try {
      const { client: sap, server } = await connectTo(runtime);
      /** A call through the server: the client in its record, and the one that its last token is for. */
      const call = async () => {
        const args = { action: "get", packageId: "acme" };
        const { isError } = await sap.callTool({ name: "sap_cpi_manage_package", arguments: args });
        expect(isError ?? false).toBe(false);
        const { sap: named } = auditOutput.records().at(-1) as { sap?: { client_id: string } };
        const number = Number(/^Bearer token-(\d+)$/.exec(sent.at(-1)?.authorization ?? "")?.[1]);
        return [named?.client_id, tokens.requests[number - 1]?.form.get("client_id")];
      };
      expect(await call()).toEqual(["sb-first", "sb-first"]);
      // The hourly look at the files finds the new key, but the token of the old one is still in use.
      use("sb-second");
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      await reads.mock.results[0]?.value;
      expect(runtime.credentials.get("cloud-integration")?.clientId()).toBe("sb-second");
      expect(await call()).toEqual(["sb-first", "sb-first"]);
      await sap.callTool({ name: "sap_cpi_manage_package", arguments: { action: "delete", packageId: "acme" } });
      const change = auditOutput.records().slice(-2) as unknown as Array<{ type: string; sap: { client_id: string } }>;
      expect(change.map(({ type, sap: { client_id: id } }) => [type, id])).toEqual([
        ["change_requested", "sb-first"],
        ["change_completed", "sb-first"],
      ]);
      // SAP stops taking it in the middle of a call.
      refuse = sent.at(-1)?.authorization ?? undefined;
      expect(await call()).toEqual(["sb-second", "sb-second"]);
      await server.close();
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("is named in the audit record even if SAP doesn't let the new client in", async () => {
    const { SAP_CPI_CLIENT_ID: _value, ...rest } = withSecretFile();
    const env = { ...rest, MCP_AUDIT_OUTPUT: "stderr", MCP_CUSTOMER: "acme", SAP_CPI_CLIENT_ID_FILE: at("id") };
    write("id", "sb-first");
    const { runtime, auditOutput } = start(env, () => new Response(null, { status: 401 }));
    const { client: sap, server } = await connectTo(runtime);
    write("id", "sb-second");
    await sap.callTool({ name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "acme" } });
    expect(auditOutput.records().at(-1)).toMatchObject({ outcome: "error", sap: { client_id: "sb-second" } });
    await server.close();
  });

  it("isn't named for a resource read that was sent with the client before", async () => {
    const { SAP_CPI_CLIENT_ID: _value, ...rest } = withSecretFile();
    const env = { ...rest, MCP_AUDIT_OUTPUT: "stderr", MCP_CUSTOMER: "acme", SAP_CPI_CLIENT_ID_FILE: at("id") };
    write("id", "sb-first");
    let [refuse, slow]: [string | null, Promise<Response> | undefined] = [null, undefined];
    const {
      runtime,
      client: service,
      sent,
      auditOutput,
    } = start(env, ({ url, authorization }) => {
      if (url.endsWith("/oauth/token")) return undefined;
      return authorization === refuse ? new Response(null, { status: 401 }) : slow;
    });
    const { client: sap, server } = await connectTo(runtime);
    const { resources } = await sap.listResources();
    // The read waits for SAP while another request gets a token for the new client.
    let answer: (response: Response) => void = () => undefined;
    slow = new Promise((resolve) => (answer = resolve));
    const reading = sap.readResource({ uri: resources[0]!.uri });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    [refuse, slow] = [sent[1]!.authorization, undefined];
    write("id", "sb-second");
    await service.get(PACKAGES);
    expect(service.clientId).toBe("sb-second");
    answer(Response.json({ d: { results: [] } }));
    await reading;
    expect(auditOutput.records().at(-1)).toMatchObject({
      type: "resource_read",
      outcome: "success",
      sap: { client_id: "sb-first" },
    });
    await server.close();
  });

  describe("that brings another client", () => {
    /** SAP with a CSRF token and a session for each client. Writes, with the client that each part of them is for. */
    const writeWith = (env: Env) => {
      let refused: string | undefined;
      const idOf = (authorization: string | null) =>
        Buffer.from(authorization!.replace("Basic ", ""), "base64").toString().split(":")[0];
      const { client: service, sent } = start(env, ({ url, authorization, csrf }) => {
        if (url.endsWith("/oauth/token")) return Response.json({ access_token: idOf(authorization) });
        const who = authorization!.replace("Bearer ", "");
        if (who === refused) return new Response(null, { status: 401 });
        const session = { "x-csrf-token": who, "set-cookie": `JSESSIONID=${who}; Path=/; HttpOnly` };
        return csrf === "Fetch" ? new Response(null, { headers: session }) : undefined;
      });
      const parts = ({ authorization, csrf, cookie }: Sent) =>
        [authorization!.replace("Bearer ", ""), csrf, cookie?.replace("JSESSIONID=", "")] as const;
      return {
        write: async () => {
          sent.length = 0;
          await service.post(PACKAGES, {});
          return sent.filter(({ url }) => url.endsWith(PACKAGES)).map(parts);
        },
        handshakes: () => sent.filter(({ csrf }) => csrf === "Fetch").length,
        refuse: (id: string) => void (refused = id),
      };
    };
    const env = () => {
      const { SAP_CPI_CLIENT_ID: _value, ...rest } = withSecretFile();
      return { ...rest, SAP_CPI_CLIENT_ID_FILE: write("id", "sb-first") };
    };

    it("leaves the CSRF token and the session of the old one behind", async () => {
      const sap = writeWith(env());
      const [first, second] = ["sb-first", "sb-second"].map((id) => [id, id, id]);
      expect(await sap.write()).toEqual([first]);
      write("id", "sb-second");
      sap.refuse("sb-first");
      expect(await sap.write()).toEqual([first, second]);
      expect(await sap.write()).toEqual([second]);
      expect(sap.handshakes()).toBe(0);
    });

    it("gets no new session when only its secret is new", async () => {
      const sap = writeWith(env());
      await sap.write();
      write("secret", "the-next-secret");
      expect(await sap.write()).toHaveLength(1);
      expect(sap.handshakes()).toBe(0);
    });
  });

  it("of Open Connectors is used from the next request on", async () => {
    const { read, sent } = start({
      SAP_OC_URL: "https://connectors.example.test",
      SAP_OC_USER_SECRET_FILE: write("user", "user-1"),
      SAP_OC_ORG_SECRET: "org",
    });
    const instances = "/elements/api-v2/instances";
    expect(await read(instances)).toBe("User user-1, Organization org");
    write("user", "a-longer-user-2");
    expect(await read(instances)).toBe("User a-longer-user-2, Organization org");
    expect(sent).toHaveLength(2);
  });

  it("that disappears doesn't stop a server that runs", async () => {
    const answers = [undefined, undefined, new Response(null, { status: 401 })];
    const { runtime, read, written } = start(withSecretFile(), () => answers.shift());
    await read();
    rmSync(at("secret"));
    expect(await read()).toMatch(/^Bearer fetched-/);
    const lines = written.filter((line) => line.includes('"sap.credentials"'));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "warn",
      domain: "cloud-integration",
      state: "failing",
      message: "SAP_CPI_CLIENT_SECRET_FILE: there is no such file",
    });
    // Somebody whose log starts at "warn" has to see the end of it too.
    write("secret", "the-next-secret");
    await runtime.credentials.get("cloud-integration")!.refresh();
    const later = written.filter((line) => line.includes('"sap.credentials"')).slice(1);
    expect(later.map((line) => JSON.parse(line) as object)).toMatchObject([
      { level: "info", state: "replaced" },
      { level: "warn", state: "working" },
    ]);
  });
});

describe("an access token", () => {
  it("has a client only as long as it is used", async () => {
    let time = 0;
    const provider = createAuthProvider(
      { type: "oauth2", tokenUrl: COMMON["SAP_CPI_URL"]!, clientId: "sb-acme", clientSecret: SECRET },
      {
        timeoutMs: 1_000,
        retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 },
        now: () => time,
        fetchImpl: () => Promise.resolve(Response.json({ access_token: "token", expires_in: 600 })),
      },
    );
    expect(provider.clientId).toBeUndefined();
    expect(await provider.signIn()).toEqual({ authorization: "Bearer token", clientId: "sb-acme" });
    expect(provider.clientId).toBe("sb-acme");
    time = 600_000;
    expect(provider.clientId).toBeUndefined();
  });
});

describe("no secret gets out", () => {
  /** Lines of a private key, its certificate's text and the client secret. */
  const secrets = () => [SECRET, basic(SECRET), folder, ...client.key.split("\n").filter((line) => line.length > 20)];
  const clean = (text: string) => {
    for (const secret of secrets()) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/PRIVATE KEY|BEGIN CERTIFICATE/);
  };

  it("through logs, metrics and errors, whether the sign-in works or not", async () => {
    for (const env of [withCertificate(), withSecretFile()]) {
      for (const status of [200, 400, 401, 500]) {
        tokens.answer(...(status === 200 ? [] : [{ status }, { status }, { status }]));
        const {
          runtime,
          client: service,
          written,
        } = start(env, ({ url }) =>
          status !== 200 && url.endsWith("/oauth/token") ? new Response("no", { status }) : undefined,
        );
        const error = await service.get(PACKAGES).then(
          () => "",
          (reason: unknown) => JSON.stringify(reason) + String(reason),
        );
        expect(error === "").toBe(status === 200);
        rmSync(at("key"), { force: true });
        rmSync(at("secret"), { force: true });
        await service.getAccessToken().catch(() => undefined);
        clean(error + written.join("\n") + runtime.metrics.render());
        write("key", client.key);
        write("secret", SECRET);
        tokens.reset();
      }
    }
  });

  it("through an error about a header that can't be sent", async () => {
    // Before, fetch's own error repeated the whole value: 'Headers.append: "User …" is an invalid header value.'
    const service = createApiClient({
      baseUrl: "https://connectors.example.test",
      auth: { type: "open-connectors", userSecret: `${SECRET}\nsecond line`, orgSecret: "org" },
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 },
    });
    const error = await service.get("/instances").then(
      () => new Error("the request was sent"),
      (reason: unknown) => reason as Error,
    );
    expect(error).toMatchObject({ code: "UPSTREAM_NETWORK_ERROR" });
    expect(error.message).toContain("The value for the header Authorization has a line break");
    clean([JSON.stringify(error), error.message, error.stack, String((error.cause as Error).stack)].join("\n"));
  });
});

describe("an address with a password in it", () => {
  it.each([`acme:${SECRET}`, SECRET])("isn't repeated in the error, and nothing is sent: %#", async (userinfo) => {
    const withPassword = (url: string) => url.replace("https://", `https://${userinfo}@`);
    // Before, fetch's own error repeated it: 'Request cannot be constructed from a URL that includes credentials: …'
    const env = withSecretFile();
    const service = createApiClient({
      baseUrl: env["SAP_CPI_URL"]!,
      auth: {
        type: "oauth2",
        tokenUrl: withPassword(env["SAP_CPI_TOKEN_URL"]!),
        clientId: "sb-acme",
        clientSecret: "s",
      },
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 },
    });
    const other = start({
      ...withCertificate(),
      SAP_CPI_TOKEN_URL: withPassword(tokens.url),
      SAP_RETRY_MAX_ATTEMPTS: "1",
    });
    for (const [asked, log] of [
      [service, []],
      [other.client, other.written],
    ] as const) {
      const error = await asked.get(PACKAGES).then(
        () => new Error("the request was sent"),
        (reason: unknown) => reason as Error,
      );
      expect(error.message).toContain("The address has a user name or a password in it, which can't be sent");
      expect(JSON.stringify(error)).not.toContain(SECRET);
      expect([error.message, error.stack, String((error.cause as Error).stack), ...log].join("\n")).not.toContain(
        SECRET,
      );
    }
    expect(tokens.requests).toEqual([]);
  });
});

describe("--check", () => {
  const run = async (env: Env, answer: () => Response = () => Response.json({ d: { results: [] } })) => {
    const written: string[] = [];
    const logger = createLogger({ level: "debug", sink: (line) => void written.push(line) });
    const report = await check(env, { logger, fetch: () => Promise.resolve(answer()) });
    const text = formatReport(report);
    for (const secret of [SECRET, folder, "sb-acme", "BEGIN"]) expect(text).not.toContain(secret);
    return { report, written };
  };

  it("names the end of each certificate, and nothing of it otherwise", async () => {
    const { report } = await run(withCertificate());
    expect(report).toMatchObject({ ok: true, failed: [] });
    expect(report.certificates).toEqual([
      { service: "Cloud Integration", state: "valid", expires: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) },
    ]);
    expect(
      (await run({ ...withSecretFile() }, () => Response.json({ access_token: "t", d: [] }))).report,
    ).not.toHaveProperty("certificates");
  });

  it("says that a certificate ends soon, and fails for one that has expired", async () => {
    const use = (validFrom: Date, validTo: Date) => {
      const { cert, key } = makeCertificate({ commonName: "acme", issuer: tokens.authority, validFrom, validTo });
      write("cert", cert);
      write("key", key);
    };
    use(daysFromNow(-6), daysFromNow(1));
    const soon = (await run(withCertificate())).report;
    expect([soon.ok, soon.certificates?.[0]?.state]).toEqual([true, "ends_soon"]);
    use(daysFromNow(-8), daysFromNow(-1));
    const { report } = await run({ ...withCertificate(), SAP_RETRY_MAX_ATTEMPTS: "1" });
    expect([report.ok, report.certificates?.[0]?.state]).toEqual([false, "expired"]);
    expect(report.failed[0]?.reason).toMatch(/^The client certificate expired on \d{4}-/);
    use(daysFromNow(1), daysFromNow(8));
    const early = (await run({ ...withCertificate(), SAP_RETRY_MAX_ATTEMPTS: "1" })).report;
    expect([early.ok, early.certificates?.[0]?.state]).toEqual([false, "not_yet_valid"]);
    expect(early.failed[0]?.reason).toMatch(/^The client certificate isn't valid before \d{4}-/);
  });

  it("names the files that can't be used, and asks no service", async () => {
    rmSync(at("key"));
    const { report } = await run(withCertificate());
    expect(report.ok).toBe(false);
    expect(report.failed).toEqual([
      { service: "Configuration", reason: "SAP_CPI_CLIENT_KEY_FILE: there is no such file" },
    ]);
    expect(tokens.requests).toEqual([]);
  });

  it("names the address for certificates when the sign-in fails", async () => {
    tokens.answer({ status: 401 });
    const { report } = await run(withCertificate());
    expect(report.failed[0]).toMatchObject({
      code: "UPSTREAM_UNAUTHORIZED",
      reason:
        "No access token. Check SAP_CPI_TOKEN_URL, SAP_CPI_CLIENT_ID, SAP_CPI_CLIENT_CERT_FILE. With a certificate, " +
        "SAP_CPI_TOKEN_URL is SAP's address for certificates, which has another host.",
    });
  });
});
