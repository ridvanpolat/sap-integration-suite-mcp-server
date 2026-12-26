/**
 * tests/domains/RecentChanges.test.ts
 *
 * sap_cpi_list_recent_changes: the latest change of deployed artifacts, keystore entries and credentials,
 * in one list, without anybody's name unless the caller asks for it.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";
import { closed, problemsOf } from "../support/structured-results.js";

const TOOL = "sap_cpi_list_recent_changes";
const NOW = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;
const hoursAgo = (hours: number) => `/Date(${NOW - hours * HOUR})/`;

const list = (...results: unknown[]) => Response.json({ d: { results } });
const refused = (status: number) => Response.json({ error: { message: { value: "Refused" } } }, { status });

const artifact = (Id: string, hours: number, more: object = {}) => ({
  Id,
  Name: `Flow ${Id}`,
  Version: "1.0.7",
  Type: "INTEGRATION_FLOW",
  Status: "STARTED",
  DeployedOn: hoursAgo(hours),
  DeployedBy: "jo@acme.example",
  ...more,
});
const credential = (Name: string, hours: number, more: object = {}) => ({
  Name,
  Kind: "default",
  Description: "acme description",
  User: "acme-technical-user",
  Password: "hunter2",
  SecurityArtifactDescriptor: {
    Type: "CREDENTIALS",
    DeployedBy: "kim@acme.example",
    DeployedOn: hoursAgo(hours),
    Status: "DEPLOYED",
  },
  ...more,
});

type Answers = Partial<
  Record<
    "IntegrationRuntimeArtifacts" | "KeystoreEntries" | "UserCredentials" | "OAuth2ClientCredentials",
    () => Response
  >
>;

const TENANT: Required<Answers> = {
  IntegrationRuntimeArtifacts: () => list(artifact("acme_orders", 2), artifact("acme_invoices", 30)),
  KeystoreEntries: () =>
    list({
      Alias: "acme_tls",
      Type: "Key Pair",
      Owner: "Tenant Administrator",
      LastModifiedTime: hoursAgo(1),
      LastModifiedBy: "jo@acme.example",
    }),
  UserCredentials: () => list(credential("ERP_LOGON", 3)),
  OAuth2ClientCredentials: () => list(credential("SHOP_API", 0.5, { Kind: undefined, ClientId: "acme-client-id" })),
};

let h: ConnectedHarness;

beforeEach(() => void captureStderr());
afterEach(async () => {
  await h.close();
});

async function connect(answers: Answers = {}) {
  h = await connectHarness(CHARACTERIZATION_ENV);
  freezeNondeterminism();
  h.recorder.respondWith(({ url }) =>
    ({ ...TENANT, ...answers })[url.pathname.split("/").at(-1) as keyof typeof TENANT](),
  );
}

interface Structured {
  items: Array<{ kind: string; changed_at: string; untrusted: Record<string, string> }>;
  summary: { window: object; sources: Array<{ kind: string; state: string; objects?: number; changed?: number }> };
  page: object;
  basis: { notes: string[] };
  error_code?: string;
}

async function call(args: Record<string, unknown> = {}) {
  const schema = (await h.client.listTools()).tools.find(({ name }) => name === TOOL)?.outputSchema;
  const result = await h.client.callTool({ name: TOOL, arguments: args });
  const structured = result.structuredContent as Structured;
  expect(problemsOf(closed(schema as Record<string, unknown>), structured)).toBeUndefined();
  return { structured, text: textOf(result), isError: result.isError === true };
}

const ids = ({ structured }: { structured: Structured }) => structured.items.map(({ untrusted }) => untrusted["id"]);

describe("the list", () => {
  it("puts the changes of all sources in one order, newest first, and leaves out what is older", async () => {
    await connect();
    const { structured, text } = await call();
    expect(structured.items).toEqual([
      {
        kind: "oauth2_client_credential",
        changed_at: "2025-12-31T23:30:00.000Z",
        status: "DEPLOYED",
        untrusted: { id: "SHOP_API" },
      },
      {
        kind: "keystore_entry",
        changed_at: "2025-12-31T23:00:00.000Z",
        untrusted: { id: "acme_tls", type: "Key Pair", owner: "Tenant Administrator" },
      },
      {
        kind: "deployed_artifact",
        changed_at: "2025-12-31T22:00:00.000Z",
        status: "STARTED",
        untrusted: { id: "acme_orders", name: "Flow acme_orders", version: "1.0.7", type: "INTEGRATION_FLOW" },
      },
      {
        kind: "user_credential",
        changed_at: "2025-12-31T21:00:00.000Z",
        status: "DEPLOYED",
        untrusted: { id: "ERP_LOGON", type: "default" },
      },
    ]);
    expect(structured.page).toEqual({ truncated: false, returned: 4, total: 4 });
    expect(structured.summary).toEqual({
      window: { from: "2025-12-31T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z", hours: 24 },
      sources: [
        { kind: "deployed_artifact", state: "read", objects: 2, changed: 1 },
        { kind: "keystore_entry", state: "read", objects: 1, changed: 1 },
        { kind: "user_credential", state: "read", objects: 1, changed: 1 },
        { kind: "oauth2_client_credential", state: "read", objects: 1, changed: 1 },
      ],
    });
    expect(JSON.parse(text)).toMatchObject({
      found: 4,
      complete: true,
      changes: [
        { changedAt: "2025-12-31T23:30:00.000Z", kind: "oauth2_client_credential", id: "SHOP_API" },
        { id: "acme_tls" },
        { id: "acme_orders", version: "1.0.7", status: "STARTED" },
        { id: "ERP_LOGON" },
      ],
    });
  });

  it("follows the window, and says what it leaves out", async () => {
    await connect();
    expect(ids(await call({ sinceHours: 48 }))).toContain("acme_invoices");
    expect(ids(await call({ from: "2025-12-31T21:30:00Z", to: "2025-12-31T23:00:00Z" }))).toEqual(["acme_orders"]);
    const { structured, text } = await call({ top: 1 });
    expect(ids({ structured })).toEqual(["SHOP_API"]);
    expect(structured.page).toEqual({ truncated: true, returned: 1, total: 4 });
    expect(JSON.parse(text)).toMatchObject({ found: 4, complete: false });
  });

  it("shows a change that SAP dates a little ahead of this server's clock", async () => {
    await connect({ IntegrationRuntimeArtifacts: () => list(artifact("just_now", -0.01)) });
    expect(ids(await call())[0]).toBe("just_now");
    // An end that the caller names is an end.
    expect(ids(await call({ to: "2026-01-01T00:00:00Z" }))).not.toContain("just_now");
  });
});

describe("people", () => {
  it("aren't named, and SAP isn't asked for them where it can be avoided", async () => {
    await connect();
    const { structured, text } = await call();
    expect(text + JSON.stringify(structured)).not.toMatch(/acme\.example|changedBy|changed_by/);
    expect(h.recorder.calls.map(({ url }) => decodeURIComponent(url)).join()).not.toMatch(/DeployedBy|LastModifiedBy/);
  });

  it("are named with includeActor", async () => {
    await connect();
    const { structured, text } = await call({ includeActor: true });
    expect(structured.items.map(({ untrusted }) => untrusted["changed_by"])).toEqual([
      "kim@acme.example",
      "jo@acme.example",
      "jo@acme.example",
      "kim@acme.example",
    ]);
    expect(text).toContain('"changedBy"');
  });

  it("nor is anything else of a credential shown", async () => {
    await connect();
    const { structured, text } = await call({ includeActor: true });
    expect(text + JSON.stringify(structured)).not.toMatch(
      /acme-technical-user|hunter2|acme-client-id|acme description/,
    );
  });
});

describe("what the list can't show", () => {
  it("is said every time", async () => {
    await connect();
    const { structured, text } = await call();
    for (const word of ["latest change", "deletions", "roles", "service keys", "secure parameters"]) {
      expect(structured.basis.notes.join(" ")).toContain(word);
      expect(text).toContain(word);
    }
  });

  it.each([
    [403, "refused", "lacks a role"],
    [404, "not_available", "doesn't offer"],
    [501, "not_available", "doesn't offer"],
  ])("a source that answers %i is named, and the others are shown", async (status, state, words) => {
    await connect({ OAuth2ClientCredentials: () => refused(status) });
    const { structured } = await call();
    expect(ids({ structured })).toEqual(["acme_tls", "acme_orders", "ERP_LOGON"]);
    expect(structured.summary.sources[3]).toEqual({ kind: "oauth2_client_credential", state });
    expect(structured.basis.notes[0]).toContain(words);
  });

  it("is an error when nothing could be read, because an empty list would mean that nothing changed", async () => {
    const no = () => refused(403);
    await connect({
      IntegrationRuntimeArtifacts: no,
      KeystoreEntries: no,
      UserCredentials: no,
      OAuth2ClientCredentials: no,
    });
    const { structured, isError } = await call();
    expect(isError).toBe(true);
    expect(structured.error_code).toBe("UPSTREAM_FORBIDDEN");
  });

  it("fails as a whole when SAP is out of order, instead of showing half of it", async () => {
    await connect({ UserCredentials: () => refused(400) });
    expect((await call()).isError).toBe(true);
  });

  it("counts objects without a time, and says when SAP has more than were read", async () => {
    let page = 0;
    await connect({
      KeystoreEntries: () => list({ Alias: "old", LastModifiedTime: null }, { Alias: "odd", LastModifiedTime: "soon" }),
      IntegrationRuntimeArtifacts: () =>
        Response.json({ d: { results: [artifact(`flow_${++page}`, page)], __next: `x?$skiptoken=${page}` } }),
    });
    const { structured } = await call();
    expect(structured.basis.notes.join(" ")).toContain("For 2 objects SAP gives no time");
    expect(structured.summary.sources[0]).toMatchObject({ state: "cut", objects: 5 });
    expect(structured.page).toEqual({ truncated: true, returned: 7 });
  });

  it.each([null, {}, [null, 7], [{ SecurityArtifactDescriptor: null }], [{ DeployedOn: {}, LastModifiedTime: [] }]])(
    "an answer like %j breaks nothing",
    async (results) => {
      const odd = () => Response.json({ d: { results } });
      await connect({
        IntegrationRuntimeArtifacts: odd,
        KeystoreEntries: odd,
        UserCredentials: odd,
        OAuth2ClientCredentials: odd,
      });
      const { structured, isError } = await call({ includeActor: true });
      expect(isError).toBe(false);
      expect(structured.items).toEqual([]);
    },
  );
});
