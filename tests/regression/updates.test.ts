/**
 * tests/regression/updates.test.ts
 *
 * An update changes what the caller names, and nothing else. Until 3.3.0 some tools sent values of their own
 * with it, or used a request with which SAP replaces the whole object. What SAP does with a request is taken
 * from its definitions in specs/ and has not been seen on a tenant.
 */

import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { parseEnvConfig } from "../../src/config/env.js";
import { errorResult } from "../../src/core/errors.js";
import type { ToolDefinition } from "../../src/core/tools.js";
import { CHARACTERIZATION_ENV } from "../characterization/harness.js";
import { AcceptingClient } from "../support/accepting-client.js";
import { allTools } from "../support/tools.js";

type Fields = Record<string, unknown>;

const config = parseEnvConfig(CHARACTERIZATION_ENV);
let tools: Map<string, ToolDefinition>;
beforeAll(async () => {
  tools = new Map((await allTools()).map((definition) => [definition.name, definition]));
});

/** The one change that a call sends. */
async function change(tool: string, args: Fields, read?: (path: string) => unknown) {
  const { inputSchema, handler } = tools.get(tool)!;
  const client = new AcceptingClient(read);
  const ctx = { client, config, ok: () => ({ content: [] }), fail: errorResult };
  const answer = await handler(z.object(inputSchema).parse(args), ctx as never);
  expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
  const [first, ...others] = client.changes;
  expect(others).toEqual([]);
  return { method: first?.method, path: first?.path, body: first?.body };
}

const SCHEDULE = { "@odata.type": "#com.sap.eic.api.JobScheduleDailyOnTime", OnHour: 3 };

describe("an update sends what the caller names, and nothing else", () => {
  it.each<[what: string, tool: string, args: Fields, sent: Fields]>([
    [
      "a queue keeps its access type",
      "sap_em_manage_queue",
      { action: "update", queueName: "orders", maxRedeliveryCount: 5 },
      { method: "PUT", path: "/sap-event-mesh/rest/api/v1/queues/orders", body: { maxRedeliveryCount: 5 } },
    ],
    [
      "an API provider keeps its port and its authentication",
      "sap_apim_manage_provider",
      { action: "update", name: "acme", pathPrefix: "/v2" },
      {
        method: "PUT",
        path: "/apiportal/api/1.0/Management.svc/APIProviders('acme')",
        body: { pathPrefix: "/v2" },
      },
    ],
    [
      "the encryption of an API provider can be changed",
      "sap_apim_manage_provider",
      { action: "update", name: "acme", host: "", port: 0, useSSL: true },
      {
        method: "PUT",
        path: "/apiportal/api/1.0/Management.svc/APIProviders('acme')",
        body: { host: "", port: 0, useSSL: true },
      },
    ],
    [
      "a job gets no empty list of parameters",
      "sap_eic_manage_job",
      { action: "update", jobId: "Cleanup", schedule: SCHEDULE },
      { method: "PUT", path: "/local/api/eic/v1/Jobs/Cleanup", body: { Schedule: SCHEDULE } },
    ],
    [
      "a formula keeps its steps when it gets another name",
      "sap_oc_manage_formula",
      { action: "update", formulaId: 7, name: "Orders", description: "", active: false },
      {
        method: "PATCH",
        path: "/elements/api-v2/formulas/7",
        body: { name: "Orders", description: "", active: false },
      },
    ],
  ])("%s", async (_what, tool, args, sent) => {
    expect(await change(tool, args)).toEqual(sent);
  });

  it("a formula keeps what isn't named when it gets other steps, because SAP replaces all of it", async () => {
    const [step, trigger] = [
      { name: "send", type: "script" },
      { type: "event", properties: {}, onSuccess: ["send"] },
    ];
    const saved = {
      id: 7,
      userId: 1,
      createdDate: "2026-12-01T00:00:00Z",
      name: "Orders",
      description: "From the shop",
      active: true,
      configuration: [{ id: 3, key: "shop", name: "Shop", type: "elementInstance" }],
      steps: [{ id: 4, name: "old", type: "script" }],
      triggers: [{ id: 5, ...trigger }],
    };
    const read = (path: string) => (path === "/elements/api-v2/formulas/7" ? saved : undefined);
    const formula = {
      name: "Orders",
      description: "From the shop",
      active: true,
      configuration: [{ key: "shop", name: "Shop", type: "elementInstance" }],
      steps: [step],
      triggers: [trigger],
    };
    const update = { action: "update", formulaId: 7 };
    const request = { method: "PUT", path: "/elements/api-v2/formulas/7" };
    expect(await change("sap_oc_manage_formula", { ...update, steps: [step] }, read)).toEqual({
      ...request,
      body: formula,
    });
    expect(await change("sap_oc_manage_formula", { ...update, name: "New", triggers: [] }, read)).toEqual({
      ...request,
      body: { ...formula, name: "New", steps: [{ name: "old", type: "script" }], triggers: [] },
    });
    // SAP's definition of the update has no null.
    const empty = await change("sap_oc_manage_formula", { ...update, steps: [] }, () => ({
      name: "a",
      description: null,
    }));
    expect(JSON.stringify(empty.body)).toBe('{"name":"a","steps":[]}');
  });
});

describe("a new object", () => {
  it("gets what its tool chooses when the caller names nothing", async () => {
    const queue = await change("sap_em_manage_queue", { action: "create", queueName: "orders" });
    expect(queue.body).toEqual({ accessType: "EXCLUSIVE" });
    const provider = await change("sap_apim_manage_provider", { action: "create", name: "acme" });
    expect(provider.body).toMatchObject({ port: 443, authType: "Basic", useSSL: true });
    const product = await change("sap_apim_manage_product", { action: "create", name: "acme" });
    expect(product.body).toMatchObject({ quotaCount: 1000, quotaInterval: 1 });
  });

  it("gets a zero that the caller names", async () => {
    const zeros = { quotaCount: 0, quotaInterval: 0 };
    const product = await change("sap_apim_manage_product", { action: "create", name: "acme", ...zeros });
    expect(product.body).toMatchObject(zeros);
    const provider = await change("sap_apim_manage_provider", { action: "create", name: "acme", port: 0 });
    expect(provider.body).toMatchObject({ port: 0 });
  });
});
