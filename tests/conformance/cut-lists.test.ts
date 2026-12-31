/**
 * tests/conformance/cut-lists.test.ts
 *
 * A list with more entries than a result holds (SAP_MAX_RESULTS) is cut, and the result has to say so in both forms.
 * Whoever doesn't know it takes 50 queues for all there are. So every list of every tool is read here with more entries.
 */

import { expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type StubResponder,
} from "../characterization/harness.js";
import { generateCases, MANUAL_CASES, type ListedTool } from "../characterization/cases.js";
import { EXTRA_CASES } from "./cases.js";

const KEPT = 50;
const rows = Array.from({ length: KEPT + 10 }, (_, index) => ({ Id: `row-${index}`, Name: `row-${index}` }));

/** What SAP's definitions have as one object, or as a file. OData has the key in brackets at the end of the address. */
const SINGLE = /\[action=(?:get|get_metadata|get_object_metadata|get_docs|get_status|get_execution|export)\]/;

/** Every service has its own form for a list. */
const longLists: StubResponder = ({ url }) => {
  const text = (body: string) => new Response(body, { headers: { "content-type": "text/plain" } });
  if (url.pathname.endsWith("/$count")) return text(String(rows.length));
  if (/\/(?:\$|%24)value$/i.test(url.pathname)) return text("text");
  if (/^(?:oc|em)\./.test(url.host)) return Response.json(rows);
  if (url.host.startsWith("ia.") || url.pathname.includes("/api/eic/")) return Response.json({ value: rows });
  return Response.json({ d: { results: rows } });
};

interface Common {
  readonly items?: readonly unknown[];
  readonly page?: { readonly truncated?: boolean };
}

it("every list that was cut says so", async () => {
  const silent: string[] = [];
  const cut = new Set<string>();
  // The partner directory of an edge runtime has another address.
  for (const url of [CHARACTERIZATION_ENV["SAP_EIC_URL"], "https://eic.example.test/location/edge01"]) {
    const h = await connectHarness({ ...CHARACTERIZATION_ENV, SAP_EIC_URL: url!, MCP_STRUCTURED_RESULTS: "all" });
    try {
      freezeNondeterminism();
      h.recorder.respondWith(longLists);
      const { tools } = await h.client.listTools();
      const cases = [...generateCases(tools as unknown as ListedTool[]), ...MANUAL_CASES, ...EXTRA_CASES];
      for (const { id, tool, args } of cases) {
        h.recorder.calls.length = 0;
        const result = await h.client.callTool({ name: tool, arguments: args });
        const [first, ...more] = h.recorder.calls.filter(({ kind }) => kind === "api");
        // What a tool makes of several answers has rules of its own.
        const isOneAnswer = first?.method === "GET" && more.length === 0;
        const isList = isOneAnswer && !new URL(first.url).pathname.endsWith(")") && !SINGLE.test(id);
        const { items, page } = (result.structuredContent ?? {}) as Common;
        if (!isList || items?.length !== KEPT) continue;
        cut.add(tool);
        if (page?.truncated !== true || !/truncated/i.test(textOf(result))) silent.push(id);
      }
    } finally {
      await h.close();
    }
  }
  expect(silent).toEqual([]);
  expect(cut.size).toBeGreaterThan(30);
}, 60_000);
