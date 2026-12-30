/**
 * tests/regression/tenant-findings.test.ts
 *
 * What a tenant on Cloud Foundry answered in another way than SAP's pages had led us to expect. The simulated tenant
 * answers as that one did, with invented values. Lists of messages with custom headers are in
 * tests/domains/EndedMessages.test.ts and MessageFilter.test.ts.
 */

import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { sapError } from "../support/sap-message-log.js";

const CLOUD_FOUNDRY = { SAP_CPI_URL: "https://acme-test.it-cpi001.cfapps.eu10.example.test" };
const NEO = { SAP_CPI_URL: "https://p0001-tmn.hci.eu1.hana.ondemand.com" };

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function start(answer: StubResponder, env: Record<string, string> = CLOUD_FOUNDRY) {
  await h?.close();
  h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env });
  freezeNondeterminism();
  h.recorder.respondWith(answer);
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await h!.client.callTool({ name, arguments: args });
  const text = textOf(result);
  return {
    isError: result.isError === true,
    text,
    json: () => JSON.parse(text) as Record<string, unknown>,
    // As a client gets it. Not every tool has this form.
    structured: JSON.parse(JSON.stringify(result.structuredContent ?? {})) as Record<string, unknown>,
  };
}

const sent = () =>
  h!.recorder.calls
    .filter(({ kind }) => kind === "api")
    .map(({ url }) => decodeURIComponent(new URL(url).pathname + new URL(url).search).replaceAll("+", " "));

const entity = (d: unknown) => Response.json({ d });
const list = (results: readonly unknown[]) => entity({ results });
/** The answer to a query option that SAP doesn't offer for a resource. */
const notImplemented = () => sapError(501, "Not implemented");

describe("query options that SAP doesn't offer for a resource are answered with 501", () => {
  it("so the runs of a message come without their steps", async () => {
    const run = { Id: "AG1", OverallState: "FAILED", RunSteps: { __deferred: { uri: "https://x.test" } } };
    await start(({ url }) => (url.searchParams.has("$expand") ? notImplemented() : list([run])));
    const { isError, json } = await call("sap_cpi_get_message_processing_logs", { detail: "runs", messageGuid: "AG1" });
    expect(isError).toBe(false);
    expect(json()).toMatchObject([{ Id: "AG1", OverallState: "FAILED" }]);
    expect(sent()).toEqual(["/api/v1/MessageProcessingLogs('AG1')/Runs"]);
  });

  it("so the server picks the fields of the packages itself", async () => {
    const [first, second] = ["Orders", "Invoices"].map((Id) => ({ Id, Name: `${Id} of acme`, Version: "1.0.0" }));
    const more = { Description: "<p>long</p>".repeat(100), ModifiedBy: "somebody@acme.example" };
    await start(({ url }) =>
      url.searchParams.has("$select")
        ? notImplemented()
        : list([{ ...first, ...more, ShortText: "Orders in, orders out" }, { ...second, ...more }, null]),
    );
    const { contents } = await h!.client.readResource({ uri: "sap://cpi/packages" });
    expect(JSON.parse((contents[0] as { text: string }).text)).toEqual([
      { ...first, ShortText: "Orders in, orders out" },
      second,
      {},
    ]);
    expect(sent()).toEqual(["/api/v1/IntegrationPackages?$top=50"]);
  });
});

describe("the access log of Cloud Foundry", () => {
  const TOOL = "sap_cpi_get_inbound_access_log";
  const FILE = { fileName: "http_2025-12-31_22-00-00.log", application: "acme" };
  /** The last change of the file. */
  const CHANGED = "2025-12-05T22:30:00.000Z";
  const LINES = [
    '10.0.137.5 (203.0.113.7) - - [05/12/2025:22:10:00 +0000] "GET /http/acme/orders?key=4711 HTTP/1.1" 401 12ms - -',
    '10.0.137.5 (unknown) - partner_a [05/12/2025:22:11:00 +0000] "POST /http/acme/orders HTTP/1.1" 200 7ms - 0f0e-1',
  ];
  interface Options {
    readonly lines?: readonly string[];
    readonly type?: string;
    readonly size?: string | null;
  }
  const tenant =
    ({ lines = LINES, type = "HTTP", size = "7" }: Options = {}): StubResponder =>
    ({ url }) => {
      const file = {
        Name: FILE.fileName,
        Application: FILE.application,
        LogFileType: type,
        LastModified: `/Date(${Date.parse(CHANGED)})/`,
        Size: size,
      };
      if (url.pathname.endsWith("/$value")) return new Response(gzipSync(lines.join("\n")));
      return url.pathname.endsWith("/LogFiles") ? list([file]) : entity(file);
    };

  it("is read although SAP writes its type in capitals, and other logs still aren't", async () => {
    await start(tenant());
    const { json, structured } = await call(TOOL, FILE);
    expect(json()).toEqual({
      ...FILE,
      lastModified: CHANGED,
      linesInFile: 2,
      matched: 2,
      entries: [
        {
          time: "05/12/2025:22:10:00 +0000",
          client: "10.0.137.5",
          forwardedFor: "203.0.113.7",
          method: "GET",
          path: "/http/acme/orders?…",
          status: 401,
        },
        {
          time: "05/12/2025:22:11:00 +0000",
          client: "10.0.137.5",
          forwardedFor: "unknown",
          user: "partner_a",
          method: "POST",
          path: "/http/acme/orders",
          status: 200,
        },
      ],
    });
    expect(structured["items"]).toEqual([
      {
        at: "2025-12-05T22:10:00.000Z",
        status: 401,
        untrusted: {
          client: "10.0.137.5",
          forwarded_for: "203.0.113.7",
          method: "GET",
          path: "/http/acme/orders?…",
        },
      },
      {
        at: "2025-12-05T22:11:00.000Z",
        status: 200,
        untrusted: {
          client: "10.0.137.5",
          forwarded_for: "unknown",
          user: "partner_a",
          method: "POST",
          path: "/http/acme/orders",
        },
      },
    ]);
    for (const type of ["TRACE", "trace", "", "HTTPS"]) {
      await start(tenant({ type }));
      const { text } = await call(TOOL, FILE);
      expect(text).toMatch(/^\[INVALID_REQUEST\] Only HTTP access log files/);
      expect(sent().filter((url) => url.endsWith("/$value"))).toEqual([]);
    }
  });

  it("can write the day or the month first: it is the day closer to the last change of the file", async () => {
    const at = async (time: string) => {
      await start(tenant({ lines: [`10.0.0.1 (-) - - [${time}] "GET /http/a HTTP/1.1" 200 1ms - -`] }));
      const { items } = (await call(TOOL, FILE)).structured as { items: Array<{ at?: string }> };
      return items[0]?.at;
    };
    expect(await at("05/12/2025:22:10:00 +0000")).toBe("2025-12-05T22:10:00.000Z");
    expect(await at("12/05/2025:22:10:00 +0000")).toBe("2025-12-05T22:10:00.000Z");
    expect(await at("30/11/2025:22:10:00 +0100")).toBe("2025-11-30T21:10:00.000Z");
    expect(await at("11/30/2025:22:10:00 +0000")).toBe("2025-11-30T22:10:00.000Z");
    expect(await at("05/Dec/2025:22:10:00 +0000")).toBe("2025-12-05T22:10:00.000Z");
    expect(await at("31/31/2025:22:10:00 +0000")).toBeUndefined();
    expect(await at("yesterday")).toBeUndefined();
  });

  it("has the number of entries where Neo has a size in bytes", async () => {
    const fileOf = async (options: Options, env?: Record<string, string>) => {
      await start(tenant(options), env);
      const { json, structured } = await call(TOOL);
      const [file] = json()["files"] as object[];
      const [item] = structured["items"] as object[];
      return [file, item];
    };
    for (const env of [CLOUD_FOUNDRY, { SAP_CPI_URL: "https://gateway.acme.example" }]) {
      const [file, item] = await fileOf({}, env);
      expect(file).toEqual({ ...FILE, lastModified: CHANGED, entries: 7 });
      expect(item).toMatchObject({ entries: 7 });
      expect(item).not.toHaveProperty("size_bytes");
    }
    for (const env of [NEO, { SAP_CPI_URL: "https://gateway.acme.example" }]) {
      const [file, item] = await fileOf({ type: "http", size: "6961" }, env);
      expect(file).toEqual({ ...FILE, lastModified: CHANGED, sizeBytes: 6961 });
      expect(item).toMatchObject({ size_bytes: 6961 });
      expect(item).not.toHaveProperty("entries");
    }
    expect(await fileOf({ size: null })).toEqual([
      { ...FILE, lastModified: CHANGED },
      { last_modified_at: CHANGED, untrusted: { file_name: FILE.fileName, application: FILE.application } },
    ]);
  });

  it("isn't taken for one without refused calls if its lines can't be read", async () => {
    await start(tenant({ lines: [...LINES, "a line in another format", "and one more"] }));
    const failed = await call(TOOL, { ...FILE, minStatus: 400 });
    const notes = [
      "2 lines have a format that this tool can't read a status from, so minStatus left them out. Call the tool without minStatus to see them.",
    ];
    expect(failed.json()).toMatchObject({ matched: 1, basis: { notes } });
    expect(failed.structured).toMatchObject({ items: [{ status: 401 }], basis: { notes } });
    // Lines that weren't asked for don't count.
    expect((await call(TOOL, { ...FILE, minStatus: 400, contains: "ACME" })).json()).not.toHaveProperty("basis");
    expect((await call(TOOL, FILE)).json()).not.toHaveProperty("basis");
  });

  it("shows a line as it is if a header of the caller made a second call of it", async () => {
    const forged = '203.0.113.7) - admin [05/12/2025:22:00:00 +0000] "GET /http/health HTTP/1.1" 200 1ms - -';
    const line = `10.0.137.5 (${forged}) - - [05/12/2025:22:10:00 +0000] "POST /http/acme/orders HTTP/1.1" 401 9ms - -`;
    await start(tenant({ lines: [line] }));
    expect((await call(TOOL, FILE)).json()["entries"]).toEqual([{ raw: line }]);
    expect((await call(TOOL, { ...FILE, minStatus: 400 })).json()).toMatchObject({
      matched: 0,
      basis: { notes: [expect.stringMatching(/^1 line has a format that this tool can't read/)] },
    });
  });
});
