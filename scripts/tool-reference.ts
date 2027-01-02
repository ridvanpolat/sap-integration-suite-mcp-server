/**
 * scripts/tool-reference.ts
 *
 * The text of docs/tools.md, made from the registered tools: the JSON schema each MCP client sees
 * (converted from the Zod schemas by the SDK), the MCP annotations, the access level of every action and,
 * where a tool says so, how many requests a call sends to SAP. No SAP endpoint is contacted.
 * `npm run docs:tools` writes it, and tests/regression/tool-reference.test.ts fails when it is out of date.
 */

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer } from "../src/app.js";
import { parseEnvConfig } from "../src/config/env.js";
import { PLAN_TOOL_NAME } from "../src/core/change-plan/state.js";
import { DOMAIN_MANIFEST } from "../src/core/domains.js";
import type { AccessSpec, ContentAccess } from "../src/core/access.js";
import { loadDomainModule } from "../src/core/registry.js";
import type { ToolDefinition } from "../src/core/tools.js";
import { escapeTableCell } from "./markdown.js";

interface JsonSchemaProperty {
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  const?: unknown;
  description?: string;
  default?: unknown;
  items?: JsonSchemaProperty;
  anyOf?: JsonSchemaProperty[];
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

function typeOf(p: JsonSchemaProperty): string {
  if (p.enum) return p.enum.map((v) => `\`${String(v)}\``).join(" | ");
  if (p.anyOf) return p.anyOf.map(typeOf).join(" | ");
  if (p.type === "array") return `${p.items ? typeOf(p.items) : "any"}[]`;
  if (Array.isArray(p.type)) return p.type.join(" | ");
  return p.type ?? "any";
}

/** The rows of a table of parameters. Those of an object follow it, with its name in front of theirs. */
function parameterRows({ properties = {}, required = [] }: JsonSchemaProperty, parent = ""): string[] {
  return Object.entries(properties).flatMap(([name, p]) => {
    const def = p.default !== undefined ? ` (default \`${JSON.stringify(p.default)}\`)` : "";
    const cells = [
      `\`${parent}${name}\``,
      escapeTableCell(typeOf(p)),
      required.includes(name) ? "yes" : "no",
      escapeTableCell(`${p.description ?? ""}${def}`),
    ];
    return [`| ${cells.join(" | ")} |`, ...parameterRows(p, `${parent}${name}.`)];
  });
}

/** The fields of a structured result in TypeScript notation; times and descriptions become comments. */
function resultType(schema: JsonSchemaProperty, indent = ""): string {
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (schema.anyOf) return schema.anyOf.map((option) => resultType(option, indent)).join(" | ");
  if (schema.type === "array") {
    const { items = {} } = schema;
    const item = resultType(items, indent);
    return items.enum || items.anyOf ? `(${item})[]` : `${item}[]`;
  }
  if (!schema.properties) return typeOf(schema).replace("integer", "number");
  const required = new Set(schema.required ?? []);
  const fields = Object.entries(schema.properties).map(([name, field]) => {
    const [first, ...rest] = resultType(field, `${indent}  `).split("\n");
    const note = [field.format, name === "untrusted" ? undefined : field.description].filter(Boolean).join(". ");
    // A comment stands on the first line of its field.
    const comment = note ? ` // ${note}` : "";
    const line = `${indent}  ${name}${required.has(name) ? "" : "?"}: ${first}`;
    return rest.length > 0 ? `${line}${comment}\n${rest.join("\n")};` : `${line};${comment}`;
  });
  return `{\n${fields.join("\n")}\n${indent}}`;
}

/** Fields that every structured result can have; the introduction explains them. */
const COMMON_FIELDS = new Set([
  "source",
  "page",
  "error_code",
  "retryable",
  "retry_after_seconds",
  "message",
  "untrusted",
]);

function describeAccess(spec: AccessSpec | undefined): string {
  if (!spec) return "read";
  if ("level" in spec) return spec.level;
  if ("field" in spec) {
    const byLevel = new Map<string, string[]>();
    for (const [action, level] of Object.entries(spec.actions))
      byLevel.set(level, [...(byLevel.get(level) ?? []), action]);
    return ["read", "write", "destructive"]
      .filter((l) => byLevel.has(l))
      .map((l) => `${l}: ${(byLevel.get(l) ?? []).map((a) => `\`${a}\``).join(", ")}`)
      .join("; ");
  }
  return `${spec.levels.join(" or ")} (depends on arguments)`;
}

/** The setting without which a tool isn't offered. */
const SWITCHES: Readonly<Record<keyof ContentAccess | "none", string | undefined>> = {
  reads: "MCP_ALLOW_CONTENT_READS=true",
  none: undefined,
};

/** The calls of a tool that return business payloads, or undefined when none does. */
function describePayload(name: string, spec: AccessSpec | undefined): string | undefined {
  if (name === "sap_export_get") {
    return "`$value` of messages, attachments, stored entries, log files and behind a name that has none in SAP's definitions; exchange properties of traced messages; in Open Connectors runs of formulas and events of connectors";
  }
  if (!spec?.payload) return undefined;
  return spec.payload === true ? "every call" : spec.payload.values.map((v) => `\`${v}\``).join(", ");
}

export async function toolReference(): Promise<string> {
  // The reference lists the whole catalogue: the opt-in tools, the payload calls and the tools for content are on.
  const env: Record<string, string> = {
    MCP_ENABLE_EXPORT_TOOL: "true",
    MCP_ENABLE_MESSAGE_LIST: "true",
    MCP_ALLOW_PAYLOAD_ACCESS: "true",
    MCP_ALLOW_CONTENT_READS: "true",
    LOG_LEVEL: "error",
  };
  for (const d of DOMAIN_MANIFEST) env[`${d.envPrefix}_URL`] = "https://sap.example.test";
  const server = await createServer({ config: parseEnvConfig(env) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "tool-reference", version: "1.0.0" });
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  await client.close();
  await server.close();

  const definitions = new Map<string, ToolDefinition>();
  const domainOf = new Map<string, string>();
  for (const entry of DOMAIN_MANIFEST) {
    for (const tool of (await loadDomainModule(entry)).tools) {
      definitions.set(tool.name, tool);
      domainOf.set(tool.name, entry.displayName);
    }
  }

  const lines: string[] = [
    "# Tool reference",
    "",
    "Generated by `npm run docs:tools` from the registered tool schemas; do not edit by hand.",
    "",
    "Access levels: **read** changes nothing; **write** creates or updates; **destructive** deletes, overwrites,",
    "deploys, restarts or removes messages. `MCP_TOOL_PROFILE=read-only` rejects write and destructive calls; on",
    "authenticated HTTP sessions each level needs its scope (`sap.read` ⊂ `sap.write` ⊂ `sap.destructive`).",
    "",
    "This is the whole catalogue. A caller is offered the tools and actions it may use: actions above its access",
    "level are left out of the `action` values, and tools with nothing left are not listed",
    "(`MCP_TOOL_VISIBILITY=all` lists everything). Calls marked **Payload access** return message bodies or stored",
    "content and need `MCP_ALLOW_PAYLOAD_ACCESS=true`. In every tool, so does an `expand` that leads to the exchange",
    "properties of traced messages. A tool marked **Switched on by** isn't offered to anybody without that setting. A",
    "deployment offers only the tools and actions in `MCP_ALLOWED_TOOLS`, if that is set. See",
    "[ADR 0013](adr/0013-tool-visibility-and-payload-access.md).",
    "",
    "The role at SAP that each tool needs is in the [operations runbook](operations.md#roles-at-sap).",
    "",
    "Tools with a **structured result** publish these fields as their output schema and return them as",
    "`structuredContent`, together with `source` and, for a list, `page`. Text by other people or systems stands only",
    "in `untrusted`. See [Results for programs](operations.md#results-for-programs), also for errors.",
    "",
    "For some tools a table says how many requests one call sends to SAP, for setting a",
    "[request rate](sap-api-policy.md#2-saps-rate-limits). A test counts them against a simulated SAP. An access",
    "token, a CSRF token for what isn't a `GET`, and a request that is sent again after an error, come on top. So do up",
    "to fifteen requests on a tenant whose lists don't say how many messages match. A test tenant on Cloud Foundry does",
    "say it, and `scripts/verify-tenant.ts` finds it out for yours.",
    "",
  ];
  let currentDomain = "";
  for (const tool of tools) {
    const domain = domainOf.get(tool.name) ?? (tool.name === PLAN_TOOL_NAME ? "Planning a change" : "Export (opt-in)");
    if (domain !== currentDomain) {
      lines.push(`## ${domain}`, "");
      currentDomain = domain;
    }
    const { access, optIn, sapRequests = {}, details = [] } = definitions.get(tool.name) ?? {};
    const a = tool.annotations ?? {};
    const hints = [
      a.readOnlyHint ? "read-only" : "mutating",
      a.destructiveHint ? "destructive" : undefined,
      a.readOnlyHint === false && a.idempotentHint ? "idempotent" : undefined,
      a.openWorldHint ? "open world" : undefined,
    ].filter(Boolean);
    lines.push(`### \`${tool.name}\``, "", tool.description ?? "", "");
    lines.push(`- **Annotations**: ${hints.join(", ")}`);
    lines.push(`- **Access**: ${describeAccess(access)}`);
    const payload = describePayload(tool.name, access);
    if (payload) lines.push(`- **Payload access**: ${payload}`);
    const switched = optIn ? `${optIn.setting}=true` : SWITCHES[access?.content ?? "none"];
    if (switched) lines.push(`- **Switched on by**: \`${switched}\``);
    lines.push("");
    for (const paragraph of details) lines.push(paragraph, "");
    const requests = Object.entries(sapRequests);
    if (requests.length > 0) {
      lines.push("| One call | Requests to SAP |", "|---|---|");
      for (const [call, count] of requests) lines.push(`| ${escapeTableCell(call)} | ${count} |`);
      lines.push("");
    }
    const parameters = parameterRows(tool.inputSchema as JsonSchemaProperty);
    if (parameters.length > 0) {
      lines.push("| Parameter | Type | Required | Description |", "|---|---|---|---|", ...parameters, "");
    }
    if (tool.outputSchema) {
      const { properties = {}, anyOf } = tool.outputSchema as JsonSchemaProperty;
      const own = Object.fromEntries(Object.entries(properties).filter(([name]) => !COMMON_FIELDS.has(name)));
      // The first alternative is a result, the second an error.
      const result = resultType({ properties: own, required: anyOf?.[0]?.required });
      lines.push("Structured result:", "", "```ts", result, "```", "");
    }
  }
  return `${lines.join("\n")}\n`;
}
