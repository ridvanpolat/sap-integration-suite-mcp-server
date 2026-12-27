/**
 * tests/core/unused-arguments.test.ts
 *
 * ADR 0021, section 1, for every change of every tool: a plan names the arguments that have no effect, and shows
 * what the call sends. Whoever approves a change must not take a text for a part of it that isn't one, and
 * nothing that counts may be missing.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { parseEnvConfig } from "../../src/config/env.js";
import { classifyAccess } from "../../src/core/access.js";
import { watchArguments } from "../../src/core/change-plan/plan.js";
import { PlanningClient } from "../../src/core/change-plan/planning-client.js";
import { shownArguments, shownRequest } from "../../src/core/change-plan/shown.js";
import { contentHash } from "../../src/core/content-hash.js";
import { errorResult, SapApiError, type McpToolResult } from "../../src/core/errors.js";
import type { SapClient } from "../../src/core/http/types.js";
import { REDACTED } from "../../src/core/redaction.js";
import type { ToolDefinition } from "../../src/core/tools.js";
import { generateCases, MANUAL_CASES, type ListedTool, type ToolCase } from "../characterization/cases.js";
import { CHARACTERIZATION_ENV, connectHarness } from "../characterization/harness.js";
import { AcceptingClient } from "../support/accepting-client.js";
import { allTools } from "../support/tools.js";
import { zipOf } from "../support/zip.js";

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

/** The value of a binary parameter has to be base64, which a made-up text isn't. */
const BASE64 = ["create_binary_parameter", "update_binary_parameter"].map((action) => ({
  id: action,
  tool: "sap_eic_manage_partner_directory",
  args: { action, ...PARTNER, contentType: "crt", value: "AAAA" },
}));

/** What an artifact holds: a change of its content goes by what is there (ADR 0023), and so does its deployment. */
const SCRIPT = "src/main/resources/script/check.groovy";
const FILES = [
  { path: "META-INF/MANIFEST.MF", content: "Bundle-Version: 1.0.7" },
  { path: SCRIPT, content: "return 1" },
];
const HASH = contentHash(FILES.map(({ path, content }) => ({ path, content: Buffer.from(content) })));
const CONTENT_ARGUMENTS = {
  packageId: "acme",
  name: "Acme",
  path: SCRIPT,
  fileName: "enrich.groovy",
  content: "return 2",
  parameter: "Order Limit",
  value: "20",
  newVersion: "1.0.8",
};
const CONTENT = ["add_resource", "replace_resource", "delete_resource", "set_parameter", "save_version"].map(
  (action) => ({ action, artifactId: "acme_orders", expectedContentHash: HASH }),
);
const CONTENT_CASES: ToolCase[] = [
  ...[...CONTENT, { action: "create", artifactId: "acme_new" }].map((args) => ({
    id: `content ${args.action}`,
    tool: "sap_cpi_change_artifact_content",
    args: { ...CONTENT_ARGUMENTS, ...args, artifactType: "integration_flow" },
  })),
  {
    id: "deployment",
    tool: "sap_cpi_manage_designtime_artifact",
    args: { action: "deploy", packageId: "acme", artifactId: "acme_orders", taskId: "1", expectedContentHash: HASH },
  },
];

/** An SAP that has the artifact, and nothing else of its own. */
const sapWithArtifact = () =>
  new AcceptingClient((path) => {
    if (path.includes("acme_new")) {
      throw new SapApiError({ message: "Not found", status: 404, statusText: "", url: path, method: "GET" });
    }
    if (path.endsWith("/$value")) return { base64: zipOf(FILES).toString("base64") };
    if (path.endsWith("/Configurations")) return [{ ParameterKey: "Order Limit", ParameterValue: "10" }];
    return { PackageId: "acme", Version: "1.0.7" };
  });

/** The partner directory of an edge runtime can be changed at the address of its location only. */
const config = parseEnvConfig({
  ...CHARACTERIZATION_ENV,
  SAP_EIC_URL: "https://eic.example.test/location/edge01",
  MCP_WRITE_PACKAGES: "acme",
});

interface Change {
  readonly id: string;
  readonly definition: ToolDefinition;
  readonly args: Fields;
}

/** Runs a change against a client that sends nothing. */
async function run({ definition }: Change, args: Fields, client: SapClient) {
  const watched = watchArguments(args);
  const ok = (): McpToolResult => ({ content: [] });
  const [found, record] = [() => undefined, () => undefined];
  // A deployment of its own for each call. Else a change would wait until SAP shows the one before it (ADR 0023).
  const own = { ...config };
  const ctx = { client, config: own, ok, found, record, fail: errorResult, request: {}, signal: undefined };
  const answer = await Promise.resolve(definition.handler(watched.args, ctx as never)).catch(() => undefined);
  return { refused: answer === undefined || answer.isError === true, unused: watched.unused() };
}

/** What an SAP that accepts everything got, without the IDs that a tool makes up for each batch. */
const sentTo = ({ requests }: AcceptingClient) =>
  JSON.stringify(requests).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "");

/** Other values that the tool takes for an argument; undefined leaves it out. */
function otherValues(value: unknown, schema: z.ZodType | undefined): unknown[] {
  const { enum: choices = [] } = schema ? z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) : {};
  const others: unknown[] = [undefined, ...choices];
  if (typeof value === "string") others.push(`${value}x`, "https://other.example.test/x", "AA==", "0".repeat(64));
  if (typeof value === "number") others.push(value + 1, value - 1);
  if (typeof value === "boolean") others.push(!value);
  if (Array.isArray(value)) others.push([], [...(value as unknown[]), ...(value as unknown[])]);
  else if (typeof value === "object") others.push({}, { other: 1 });
  return others.filter((other) => schema?.safeParse(other).success);
}

/** The single values in an object or a list, at any depth. An empty one counts as a value. */
function valuesIn(whole: unknown): unknown[] {
  if (typeof whole !== "object" || whole === null) return [whole];
  const parts: unknown[] = Object.values(whole);
  return parts.length > 0 ? parts.flatMap(valuesIn) : [whole];
}

describe("every change", () => {
  let changes: Change[];
  let names: string[];

  beforeAll(async () => {
    // Before the harness, which loads every module once more: the tools must know the errors that are made up here.
    const definitions = new Map((await allTools()).map((definition) => [definition.name, definition]));
    const harness = await connectHarness();
    const { tools } = await harness.client.listTools();
    await harness.close();
    names = [...definitions.values()].flatMap(({ name, access }) =>
      ("field" in access ? Object.keys(access.actions) : [undefined])
        .filter((action) => classifyAccess(access, { action }) !== "read")
        .map((action) => `${name} ${action ?? ""}`),
    );
    const cases = [
      ...generateCases(tools as ListedTool[]),
      ...MANUAL_CASES,
      ...MORE_CASES,
      ...BASE64,
      ...CONTENT_CASES,
    ];
    changes = cases.flatMap(({ id, tool, args }) => {
      const definition = definitions.get(tool);
      if (!definition || classifyAccess(definition.access, args) === "read") return [];
      const { success, data } = z.object(definition.inputSchema).safeParse(args);
      return success ? [{ id, definition, args: data }] : [];
    });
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

  it("counts as unused what nobody has read, looked for or listed", () => {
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

  it("has read all it uses, and shows all it sends, when its first request that changes something is due", async () => {
    for (const change of changes) {
      const planning = new PlanningClient(sapWithArtifact());
      const planned = await run(change, change.args, planning);
      const client = sapWithArtifact();
      expect(planned.unused, change.id).toEqual((await run(change, change.args, client)).unused);
      const [first, ...others] = client.changes;
      const { method, path, query, headers, body, carries } = first ?? {};
      if (carries) {
        // The envelope has the change that the plan shows, and nothing else that SAP would do.
        expect(planning.change, change.id).toEqual(carries);
        const requests = String(body).match(/^(GET|HEAD|POST|PUT|PATCH|MERGE|DELETE) \S+/gm);
        expect(requests).toEqual([`${carries.method} ${carries.path.split("/").at(-1)}`]);
        expect(String(body)).toContain(`\r\n\r\n${JSON.stringify(carries.body)}\r\n`);
      } else {
        expect(planning.change, change.id).toEqual(first && { method, path, query, headers, body });
      }
      // The only call with a second change says so in an argument (`autoAcknowledge`).
      if (change.definition.name !== "sap_em_consume_message") expect(others, change.id).toEqual([]);
    }
  });

  it("sends with an update only what the caller names", async () => {
    let updates = 0;
    for (const change of changes) {
      const { definition, args, id } = change;
      if (!("field" in definition.access) || !/^(update|patch)/.test(String(args[definition.access.field]))) continue;
      // Without all that the tool doesn't insist on.
      let least = args;
      for (const name of Object.keys(args)) {
        const { [name]: _left, ...rest } = least;
        if (!(await run(change, rest, sapWithArtifact())).refused) least = rest;
      }
      const client = sapWithArtifact();
      await run(change, least, client);
      const named = JSON.stringify(least);
      const sent = Object.values(client.changes[0]?.body ?? {}).flatMap(valuesIn);
      const added = sent.filter((value) => value !== undefined && !named.includes(JSON.stringify(value)));
      expect(added, id).toEqual([]);
      updates++;
    }
    expect(updates).toBeGreaterThan(20);
  });

  it("does the same whether a client leaves out the published defaults or fills them in", async () => {
    // A form shows them for every action, so one that only counts for a new object would get into an update.
    let filledIn = 0;
    for (const change of changes) {
      const { definition, args, id } = change;
      const { properties = {} } = z.toJSONSchema(z.object(definition.inputSchema), {
        io: "input",
        unrepresentable: "any",
      });
      const defaults = Object.entries(properties).flatMap(([name, schema]) =>
        typeof schema === "object" && schema.default !== undefined ? [[name, schema.default] as const] : [],
      );
      const others = Object.entries(args).filter(([name]) => !defaults.some(([other]) => other === name));
      const sent = async (fields: Fields) => {
        const client = sapWithArtifact();
        await run(change, z.object(definition.inputSchema).parse(fields), client);
        return sentTo(client);
      };
      const without = await sent(Object.fromEntries(others));
      expect(await sent(Object.fromEntries([...others, ...defaults])), id).toBe(without);
      filledIn += defaults.length;
    }
    expect(filledIn).toBeGreaterThan(20);
  });

  it("shows nothing in the request that is masked in the arguments", async () => {
    const SECRET = "s3cret";
    /** The arguments with a known text in each place that a plan masks. */
    const marked = (value: unknown, shown: unknown): unknown => {
      if (shown === REDACTED) return typeof value === "string" ? SECRET : value;
      if (Array.isArray(value)) return value.map((item, i) => marked(item, (shown as unknown[])[i]));
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(Object.entries(value).map(([name, v]) => [name, marked(v, (shown as Fields)[name])]));
    };
    const withSecret = new Set<string>();
    for (const change of changes) {
      const { definition, args, id } = change;
      const filled = Object.fromEntries(
        Object.entries(args).map(([name, value]) => {
          // Somebody may put a secret into any field of an object that has no form of its own.
          const isFree = typeof value === "object" && value !== null && !Array.isArray(value);
          const more = isFree ? { ...value, password: SECRET } : value;
          return [name, definition.inputSchema[name]?.safeParse(more).success ? more : value];
        }),
      );
      const secret = marked(filled, shownArguments(filled, definition).value) as Fields;
      const planning = new PlanningClient(sapWithArtifact());
      await run(change, secret, planning);
      if (!planning.change || !JSON.stringify(secret).includes(SECRET)) continue;
      expect(JSON.stringify(shownRequest(planning.change, definition).value), id).not.toContain(SECRET);
      if (JSON.stringify(planning.change).includes(SECRET)) withSecret.add(definition.name);
    }
    expect(withSecret.size).toBeGreaterThan(5);
  });

  it("names exactly the arguments without an effect on what is sent", async () => {
    const compared = new Set<string>();
    for (const change of changes) {
      const { args, definition } = change;
      const whole = sapWithArtifact();
      const { refused, unused } = await run(change, args, whole);
      if (refused) continue;
      const withoutEffect: string[] = [];
      for (const name of Object.keys(args)) {
        let counts = false;
        for (const other of otherValues(args[name], definition.inputSchema[name])) {
          const { [name]: _left, ...rest } = args;
          const changed = sapWithArtifact();
          const result = await run(change, other === undefined ? rest : { ...rest, [name]: other }, changed);
          counts ||= result.refused || sentTo(changed) !== sentTo(whole);
        }
        if (!counts) withoutEffect.push(name);
      }
      expect(unused, change.id).toEqual(withoutEffect);
      compared.add(`${definition.name} ${"field" in definition.access ? String(args[definition.access.field]) : ""}`);
    }
    expect([...compared].sort()).toEqual([...names].sort());
  });
});
