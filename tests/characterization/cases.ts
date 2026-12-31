/**
 * tests/characterization/cases.ts
 *
 * Deterministic tool-call cases generated from each tool's published JSON
 * input schema. For every combination of "dispatch" enum fields (action,
 * detail, category, ...) two variants are produced:
 *   - "required": only required fields plus the dispatch fields
 *   - "full":     every field filled with a representative value
 * A small list of hand-written cases covers documented special input forms
 * (composite key predicates, export pagination links).
 */

export interface ToolCase {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

interface JsonSchema {
  type?: string | string[];
  enum?: unknown[];
  format?: string;
  minimum?: number;
  maximum?: number;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  additionalProperties?: boolean | JsonSchema;
  default?: unknown;
}

export interface ListedTool {
  name: string;
  inputSchema: JsonSchema;
}

const DISPATCH_FIELDS = new Set([
  "action",
  "detail",
  "category",
  "metric",
  "entityType",
  "storeType",
  "destinationType",
  "entity",
  "format",
]);

function sampleValue(name: string, schema: JsonSchema): unknown {
  if (schema.enum && schema.enum.length > 0) return schema.enum[0];
  if (schema.anyOf && schema.anyOf.length > 0) return sampleValue(name, schema.anyOf[0] as JsonSchema);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "string":
      if (schema.format === "uri") return "https://hooks.example.test/sap-webhook";
      if (/base64/i.test(name)) return "UEsDBA==";
      if (/hash$/i.test(name)) return "0".repeat(64);
      return `${name}-1`;
    case "integer":
    case "number": {
      let value = schema.minimum !== undefined ? Math.max(schema.minimum, 1) : 1;
      if (schema.maximum !== undefined) value = Math.min(value, schema.maximum);
      return value;
    }
    case "boolean":
      return true;
    case "array":
      return [sampleValue(name, schema.items ?? { type: "string" })];
    case "object": {
      if (schema.properties && Object.keys(schema.properties).length > 0) {
        const obj: Record<string, unknown> = {};
        for (const [key, sub] of Object.entries(schema.properties)) obj[key] = sampleValue(key, sub);
        return obj;
      }
      return { key: "value" };
    }
    default:
      // Unconstrained schema (z.unknown())
      return { key: "value" };
  }
}

function cartesian(fields: Array<[string, unknown[]]>): Array<Record<string, unknown>> {
  let combos: Array<Record<string, unknown>> = [{}];
  for (const [field, values] of fields) {
    const next: Array<Record<string, unknown>> = [];
    for (const combo of combos) for (const value of values) next.push({ ...combo, [field]: value });
    combos = next;
  }
  return combos;
}

export function generateCases(tools: ListedTool[]): ToolCase[] {
  const cases: ToolCase[] = [];
  for (const tool of tools) {
    const props = tool.inputSchema.properties ?? {};
    const required = new Set(tool.inputSchema.required ?? []);
    const dispatch: Array<[string, unknown[]]> = Object.entries(props)
      .filter(([name, schema]) => DISPATCH_FIELDS.has(name) && Array.isArray(schema.enum))
      .map(([name, schema]) => [name, schema.enum as unknown[]]);

    for (const combo of cartesian(dispatch)) {
      const comboId = Object.entries(combo)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(",");
      const requiredArgs: Record<string, unknown> = { ...combo };
      const fullArgs: Record<string, unknown> = { ...combo };
      for (const [name, schema] of Object.entries(props)) {
        if (name in combo) continue;
        const value = sampleValue(name, schema);
        fullArgs[name] = value;
        if (required.has(name)) requiredArgs[name] = value;
      }
      cases.push({ id: `${tool.name}[${comboId}]#required`, tool: tool.name, args: requiredArgs });
      cases.push({ id: `${tool.name}[${comboId}]#full`, tool: tool.name, args: fullArgs });
    }
  }
  return cases;
}

/** Documented special input forms that generated values do not reach. */
export const MANUAL_CASES: ToolCase[] = [
  {
    id: "sap_cpi_get_entity[composite-predicate]",
    tool: "sap_cpi_get_entity",
    args: { entity: "IntegrationDesigntimeArtifacts", id: "Id='Flow1',Version='active'" },
  },
  {
    id: "sap_cpi_get_entity[parenthesised-predicate]",
    tool: "sap_cpi_get_entity",
    args: { entity: "IntegrationDesigntimeArtifacts", id: "(Id='Flow1',Version='active')" },
  },
  {
    id: "sap_ia_get_entity[parenthesised-predicate]",
    tool: "sap_ia_get_entity",
    args: { entity: "Application", id: "('1001')" },
  },
  {
    id: "sap_export_get[json-path-query]",
    tool: "sap_export_get",
    args: { domain: "cloud-integration", path: "/api/v1/IntegrationPackages", query: { $top: 2, $select: "Id,Name" } },
  },
  {
    id: "sap_export_get[next-link]",
    tool: "sap_export_get",
    args: { domain: "cloud-integration", nextLink: "https://cpi.example.test/api/v1/IntegrationPackages?$skiptoken=2" },
  },
  {
    id: "sap_export_get[binary]",
    tool: "sap_export_get",
    args: {
      domain: "cloud-integration",
      path: "/api/v1/IntegrationDesigntimeArtifacts(Id='Flow1',Version='active')/$value",
      format: "binary",
    },
  },
];
