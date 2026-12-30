/**
 * tests/regression/tenant-findings.test.ts
 *
 * What a tenant on Cloud Foundry answered in another way than SAP's pages had led us to expect. The simulated tenant
 * answers as that one did, with invented values. Lists of messages with custom headers are in
 * tests/domains/EndedMessages.test.ts and MessageFilter.test.ts.
 */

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
