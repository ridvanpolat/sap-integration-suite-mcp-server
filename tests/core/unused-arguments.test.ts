/**
 * tests/core/unused-arguments.test.ts
 *
 * ADR 0021, section 1: a plan names the arguments that have no effect. Whoever approves a change must not
 * take a text in one of them for a part of it, and nothing that counts may be called unused.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { parseEnvConfig } from "../../src/config/env.js";
import { classifyAccess } from "../../src/core/access.js";
import { watchArguments } from "../../src/core/change-plan/plan.js";
import { PlanningClient } from "../../src/core/change-plan/planning-client.js";
import { errorResult, type McpToolResult } from "../../src/core/errors.js";
import type { SapClient } from "../../src/core/http/types.js";
import type { ToolDefinition } from "../../src/core/tools.js";
import { generateCases, MANUAL_CASES, type ListedTool, type ToolCase } from "../characterization/cases.js";
import { CHARACTERIZATION_ENV, connectHarness } from "../characterization/harness.js";
import { allTools } from "../support/tools.js";

type Fields = Record<string, unknown>;

/** The generated cases name the messages in several ways at once, and use no hexadecimal keys. Tools refuse both. */
const QUEUES = { sourceQueue: "orders", targetQueue: "orders-again", queueName: "orders", forceDelete: true };
const FILTERS = { correlationId: "c-1", mplId: "p-1", sender: "acme", receiver: "globex" };
const MORE_FILTERS = {
  messageType: "ORDERS",
  applicationId: "a-1",
  createdAfter: "2026-12-24T08:00:00Z",
  createdBefore: "2026-12-25T08:00:00Z",
};
const SELECTIONS: ReadonlyArray<readonly [tool: string, ways: readonly Fields[]]> = [
  [
    "sap_cpi_manage_messaging_queues",
    [{ jmsMessageId: "m-1", messageIds: ["m-2"] }, { ...FILTERS, ...MORE_FILTERS }, { allMessages: true }],
  ],
  ["sap_eic_manage_messaging_queues", [{ jmsMessageId: "m-1", messageIds: ["m-2"] }, FILTERS]],
];
const PARTNER = { hexagency: "61", hexscheme: "62", hexid: "63", pid: "p-1", filter: "x", id: "i-1", user: "ann" };
const MORE_CASES: ToolCase[] = [
  ...SELECTIONS.flatMap(([tool, ways]) =>
    ways.flatMap((way) =>
      ["move_messages", "retry_messages"].map((action) => ({
        id: `${tool} ${action} ${Object.keys(way).join()}`,
        tool,
        args: { action, ...QUEUES, ...way },
      })),
    ),
  ),
  ...["update_alternative_partner", "delete_alternative_partner"].map((action) => ({
    id: action,
    tool: "sap_eic_manage_partner_directory",
    args: { action, ...PARTNER },
  })),
];

/** The partner directory of an edge runtime can be changed at the address of its location only. */
const config = parseEnvConfig({ ...CHARACTERIZATION_ENV, SAP_EIC_URL: "https://eic.example.test/location/edge01" });

interface Change {
  readonly id: string;
  readonly definition: ToolDefinition;
  readonly args: Fields;
}

/** Runs a change against a client that sends nothing. */
async function run({ definition }: Change, args: Fields, client: SapClient) {
  const watched = watchArguments(args);
  const ok = (): McpToolResult => ({ content: [] });
  const ctx = { client, config, ok, found: () => undefined, fail: errorResult, request: {}, signal: undefined };
  const answer = await Promise.resolve(definition.handler(watched.args, ctx as never)).catch(() => undefined);
  return { refused: answer === undefined || answer.isError === true, unused: watched.unused() };
}

/** An SAP that accepts everything, and what it got. */
function acceptingClient() {
  const sent: unknown[] = [];
  const answer = { status: 200, statusText: "OK", headers: { "x-message-id": "m-1" }, data: {} };
  const batchAnswer = { ...answer, status: 202, data: "HTTP/1.1 204 No Content" };
  const client = new Proxy({} as SapClient, {
    get:
      (_target, method) =>
      (...request: unknown[]) => {
        sent.push([method, ...request]);
        return Promise.resolve(JSON.stringify(request).includes("/$batch") ? batchAnswer : answer);
      },
  });
  /** Without the IDs that a tool makes up for each batch. */
  return { client, sent: () => JSON.stringify(sent).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "") };
}

/** Other values that the tool takes for an argument; undefined leaves it out. */
function otherValues(value: unknown, schema: z.ZodType | undefined): unknown[] {
  const { enum: choices = [] } = schema ? z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) : {};
  const others: unknown[] = [undefined, ...choices];
  if (typeof value === "string") others.push(`${value}x`, "https://other.example.test/x", "AA==");
  if (typeof value === "number") others.push(value + 1, value - 1);
  if (typeof value === "boolean") others.push(!value);
  if (Array.isArray(value)) others.push([], [...(value as unknown[]), ...(value as unknown[])]);
  else if (typeof value === "object") others.push({}, { other: 1 });
  return others.filter((other) => schema?.safeParse(other).success);
}

describe("the arguments that a plan calls unused", () => {
  let changes: Change[];
  let names: string[];

  beforeAll(async () => {
    const harness = await connectHarness();
    const { tools } = await harness.client.listTools();
    await harness.close();
    const definitions = new Map((await allTools()).map((definition) => [definition.name, definition]));
    names = [...definitions.values()].flatMap(({ name, access }) =>
      ("field" in access ? Object.keys(access.actions) : [undefined])
        .filter((action) => classifyAccess(access, { action }) !== "read")
        .map((action) => `${name} ${action ?? ""}`),
    );
    changes = [...generateCases(tools as ListedTool[]), ...MANUAL_CASES, ...MORE_CASES].flatMap(
      ({ id, tool, args }) => {
        const definition = definitions.get(tool);
        if (!definition || classifyAccess(definition.access, args) === "read") return [];
        const { success, data } = z.object(definition.inputSchema).safeParse(args);
        return success ? [{ id, definition, args: data }] : [];
      },
    );
  });
  // Some requests contain the time and an ID made up for them.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("are those that nobody has read, looked for or listed", () => {
    const watch = (look: (args: Fields) => unknown) => {
      const { args, unused } = watchArguments({ a: 1, b: undefined });
      look(args);
      return unused();
    };
    expect(watch(() => undefined)).toEqual(["a", "b"]);
    expect(watch(({ a }) => a)).toEqual(["b"]);
    expect(watch((args) => "b" in args)).toEqual(["a"]);
    expect(watch((args) => Object.keys(args))).toEqual([]);
    expect(watch((args) => ({ ...args }))).toEqual([]);
  });

  it("are the same when the tool runs up to its first change and when it runs to its end", async () => {
    for (const change of changes) {
      const { client } = acceptingClient();
      const planned = await run(change, change.args, new PlanningClient(client));
      expect(planned.unused, change.id).toEqual((await run(change, change.args, client)).unused);
    }
  });

  it("are exactly those without an effect on what is sent, for every change of every tool", async () => {
    const compared = new Set<string>();
    for (const change of changes) {
      const { args, definition } = change;
      const whole = acceptingClient();
      const { refused, unused } = await run(change, args, whole.client);
      if (refused) continue;
      const withoutEffect: string[] = [];
      for (const name of Object.keys(args)) {
        let counts = false;
        for (const other of otherValues(args[name], definition.inputSchema[name])) {
          const { [name]: _left, ...rest } = args;
          const changed = acceptingClient();
          const result = await run(change, other === undefined ? rest : { ...rest, [name]: other }, changed.client);
          counts ||= result.refused || changed.sent() !== whole.sent();
        }
        if (!counts) withoutEffect.push(name);
      }
      expect(unused, change.id).toEqual(withoutEffect);
      compared.add(`${definition.name} ${"field" in definition.access ? String(args[definition.access.field]) : ""}`);
    }
    expect([...compared].sort()).toEqual([...names].sort());
  });
});
