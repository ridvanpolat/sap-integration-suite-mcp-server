/**
 * tests/security/declared-checks.test.ts
 *
 * A reading call sends GET requests, and the checks that its tool declares (docs/adr/0024, section 2): operations of SAP
 * that take a POST and change nothing. Nobody is asked before such a call, so nothing else may get through.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AccessLevel } from "../../src/core/access.js";
import type { HttpMethod } from "../../src/core/http/types.js";
import { defineTool, runToolCall } from "../../src/core/tools.js";
import { toolTelemetry } from "../../src/runtime.js";
import { connectAudited, type Audited } from "../support/audit-records.js";
import { allTools } from "../support/tools.js";

const CHECK = "/api/v1/CheckSomething";

let s: Audited;
beforeAll(async () => {
  s = await connectAudited({ env: { SAP_RETRY_MAX_ATTEMPTS: "1" } });
});
afterAll(() => s.close());
beforeEach(() => {
  s.recorder.calls.length = 0;
  s.recorder.respondWith(undefined);
  s.output.text = "";
});

/** What a tool of this level does with one request. It declares CHECK, unless told otherwise; null for nothing. */
async function send(
  request: { readonly method: HttpMethod; readonly path: string },
  { level = "read", checks = [CHECK] }: { level?: AccessLevel; checks?: readonly string[] | null } = {},
) {
  const tool = defineTool({
    name: "sap_checks_something",
    description: "",
    access: { level },
    inputSchema: {},
    identifiers: {},
    ...(checks && { checks }),
    handler: async (_args, { client, ok }) => ok((await client.request(request)).data),
  });
  const { client } = s.runtime.domain("cloud-integration") ?? {};
  if (!client) throw new Error("no client");
  const deps = { resolveClient: () => client, telemetry: toolTelemetry(s.runtime) };
  const { isError = false, structuredContent } = await runToolCall(tool, {}, undefined, deps);
  return {
    isError,
    error: structuredContent as Record<string, unknown> | undefined,
    sent: s.recorder.calls.filter(({ kind }) => kind === "api").map(({ method }) => method),
    records: s.output.records(),
  };
}

describe("the checks that a reading call may send", () => {
  it("are these, and one more would need a decision like ADR 0024", async () => {
    const declared = (await allTools()).flatMap(({ name, checks }) => (checks ? [[name, checks]] : []));
    expect(declared).toEqual([
      [
        "sap_cpi_check_artifact",
        [
          "/api/v1/ValidateIntegrationDesigntimeArtifact",
          "/api/v1/ExecuteIntegrationDesigntimeArtifactsGuidelines",
          "/api/v1/ExecuteScriptCollectionDesigntimeArtifactsGuidelines",
        ],
      ],
    ]);
  });

  it("get through with POST, on a record of a call that reads", async () => {
    const { isError, sent, records } = await send({ method: "POST", path: CHECK });
    expect([isError, sent]).toEqual([false, ["POST"]]);
    expect(records).toMatchObject([{ type: "tool_call", operation: { access: "read" }, outcome: "success" }]);
  });

  it.each<[string, { method: HttpMethod; path: string }, readonly string[] | null]>([
    ["another path", { method: "POST", path: "/api/v1/DeploySomething" }, [CHECK]],
    ["a path that starts the same way", { method: "POST", path: `${CHECK}Else` }, [CHECK]],
    ["a path below it", { method: "POST", path: `${CHECK}/$links/Results('1')` }, [CHECK]],
    ["the path in other letters", { method: "POST", path: CHECK.toLowerCase() }, [CHECK]],
    ["the path with a query in it", { method: "POST", path: `${CHECK}?Id='1'` }, [CHECK]],
    ["PUT", { method: "PUT", path: CHECK }, [CHECK]],
    ["PATCH", { method: "PATCH", path: CHECK }, [CHECK]],
    ["DELETE", { method: "DELETE", path: CHECK }, [CHECK]],
    ["a check that the tool doesn't declare", { method: "POST", path: CHECK }, []],
    ["a check of a tool that declares none", { method: "POST", path: CHECK }, null],
  ])("don't open the way for %s", async (_what, request, checks) => {
    const { isError, sent } = await send(request, { checks });
    expect([isError, sent]).toEqual([true, []]);
  });

  it("are no change: a check that failed can be sent again, and a change that failed is unknown", async () => {
    s.recorder.respondWith(() => new Response("Try again", { status: 503 }));
    const check = await send({ method: "POST", path: CHECK });
    expect(check.error).toMatchObject({ error_code: "UPSTREAM_UNAVAILABLE", retryable: true });
    expect(check.records.at(-1)).toMatchObject({ outcome: "error" });
    s.output.text = "";
    const change = await send({ method: "POST", path: "/api/v1/DeploySomething" }, { level: "write" });
    expect(change.error).toMatchObject({ error_code: "UPSTREAM_UNAVAILABLE", retryable: false });
    expect(change.records.at(-1)).toMatchObject({ type: "change_completed" });
  });
});
