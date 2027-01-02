/**
 * tests/conformance/definitions.ts
 *
 * SAP's API definitions in specs/ as an index of published operations, and the match of a request
 * against that index (ADR 0015): service, path, key names, method, and query options with their values.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const SPECS_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "specs");

const METHODS = ["get", "head", "post", "put", "patch", "delete"] as const;

interface KeyPart {
  /** Empty for a key that is written without its name, such as `('Flow1')`. */
  readonly name: string;
  readonly value: string;
}

interface Segment {
  readonly name: string;
  readonly key?: readonly KeyPart[];
}

export interface Operation {
  /** Folder under specs/, the same name as the domain module. */
  readonly domain: string;
  readonly file: string;
  readonly method: string;
  /** The path as SAP writes it, below the service root. */
  readonly template: string;
  /** Path of every tenant server the definition names. */
  readonly servers: readonly string[];
  readonly query: ReadonlyMap<string, QueryOption>;
  readonly segments: readonly Segment[];
  /** True when the definition tells callers to fetch a CSRF token for writes. */
  readonly csrf: boolean;
  /** For `/$batch`: the requests SAP shows inside the batch. */
  readonly batch: readonly BatchPart[];
  /** The environment of SAP BTP, when SAP offers the operation in one only. */
  readonly onlyIn?: "Cloud Foundry" | "Neo";
}

export interface QueryOption {
  readonly required: boolean;
  /** The values that SAP offers, when its definition lists them. */
  readonly values?: ReadonlySet<string>;
}

export interface BatchPart {
  readonly method: string;
  readonly segments: readonly Segment[];
}

interface RawSchema {
  example?: unknown;
  enum?: unknown[];
  items?: { enum?: unknown[] };
}

/** Swagger 2.0 has the type of a query option in the parameter itself, OpenAPI 3 in its schema. */
interface RawParameter extends RawSchema {
  $ref?: string;
  name?: string;
  in?: string;
  required?: boolean;
  schema?: RawSchema;
}

interface RawDefinition {
  basePath?: string;
  servers?: Array<{ url: string }>;
  "x-servers"?: Array<{ url: string }>;
  paths?: Record<string, Record<string, RawOperation> & { parameters?: RawParameter[] }>;
}

interface RawOperation {
  description?: string;
  parameters?: RawParameter[];
}

/** "This resource is only available in the Neo environment", with SAP's variations. */
function environmentOf({ description = "" }: RawOperation): Operation["onlyIn"] {
  const text = description.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const mark = /only (?:available |present )?in (?:the )?(Neo|Cloud Foundry) environment/.exec(text);
  return mark?.[1] as Operation["onlyIn"];
}

/** Splits at `separator` outside of quotes and parentheses. */
function splitOutside(text: string, separator: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "'") quoted = !quoted;
    else if (!quoted && char === "(") depth++;
    else if (!quoted && char === ")") depth--;
    if (char === separator && !quoted && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  parts.push(current);
  return parts;
}

/** `Entity(A='x',B='y')` as name and key; any other segment as a plain name. */
function parseSegment(text: string): Segment {
  const match = /^([^(]+)\((.*)\)$/s.exec(text);
  if (!match) return { name: text };
  const key = splitOutside(match[2] as string, ",").map((part): KeyPart => {
    const named = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(part.trim());
    return named ? { name: named[1] as string, value: named[2] as string } : { name: "", value: part.trim() };
  });
  return { name: match[1] as string, key };
}

export function parsePath(text: string): Segment[] {
  return splitOutside(text.replace(/^\/+|\/+$/g, ""), "/").map(parseSegment);
}

/** Template defects in SAP's files that would hide an operation: file, text as written, text as meant. */
const TEMPLATE_CORRECTIONS: ReadonlyArray<readonly [file: string, written: string, meant: string]> = [
  // The quote after {application_id} is missing.
  ["APIManagement/DevPortal_Application_CF.yaml", "entityId='{application_id},", "entityId='{application_id}',"],
];

function correctTemplate(file: string, template: string): string {
  return TEMPLATE_CORRECTIONS.filter(([f]) => f === file).reduce(
    (text, [, written, meant]) => text.replace(written, meant),
    template,
  );
}

/** Service roots on a tenant. The public sandbox has roots of its own and is left out. */
function serverPaths(definition: RawDefinition): string[] {
  const urls = [...(definition["x-servers"] ?? []), ...(definition.servers ?? [])].map((s) => s.url);
  const paths = urls
    .filter((url) => !url.startsWith("https://sandbox.api.sap.com/"))
    .map((url) => url.replace(/^https?:\/\/[^/]+/, "").replace(/\/+$/, ""));
  return [...new Set(paths.length > 0 ? paths : [definition.basePath ?? ""])];
}

function resolveParameter(definition: RawDefinition, parameter: RawParameter): RawParameter {
  if (!parameter.$ref) return parameter;
  let node: unknown = definition;
  for (const step of parameter.$ref.replace(/^#\//, "").split("/")) node = (node as Record<string, unknown>)[step];
  return node as RawParameter;
}

function queryOption({ required, schema, ...own }: RawParameter): QueryOption {
  const { items, enum: single } = schema ?? own;
  const values = items?.enum ?? single;
  return { required: required === true, ...(values && { values: new Set(values.map(String)) }) };
}

const REQUEST_LINE = /^(GET|POST|PUT|PATCH|MERGE|DELETE) (\S+) HTTP\/1\.1\s*$/gm;

/** Request lines inside a multipart batch body. */
export function batchParts(body: string): BatchPart[] {
  return [...body.matchAll(REQUEST_LINE)].map((m) => ({
    method: m[1] as string,
    segments: parsePath(decodeURIComponent(m[2] as string)),
  }));
}

/** The requests in SAP's example of a batch, with the example's key values as variables. */
function examplesOf(parameters: readonly RawParameter[]): BatchPart[] {
  const example = parameters.find((p) => p.in === "body")?.schema?.example;
  if (typeof example !== "string") return [];
  return batchParts(example).map((part) => ({
    ...part,
    segments: part.segments.map((segment) => ({
      ...segment,
      key: segment.key?.map((key) => ({ ...key, value: key.value.startsWith("'") ? "'{value}'" : "{value}" })),
    })),
  }));
}

const files = new Map<string, { readonly text: string; readonly content: unknown }>();

/** A file under specs/. Parsing all of them takes seconds, so each is parsed once. */
function fileOf(domain: string, name: string) {
  const key = `${domain}/${name}`;
  const known = files.get(key);
  if (known) return known;
  const text = readFileSync(path.join(SPECS_ROOT, domain, name), "utf8");
  const file = { text, content: parse(text) as unknown };
  files.set(key, file);
  return file;
}

function readDefinition(domain: string, name: string): Operation[] {
  const { text, content } = fileOf(domain, name);
  const definition = content as RawDefinition;
  const csrf = /x-csrf-token/i.test(text);
  const file = `${domain}/${name}`;
  const servers = serverPaths(definition);
  const operations: Operation[] = [];
  for (const [written, item] of Object.entries(definition.paths ?? {})) {
    const template = correctTemplate(file, written);
    for (const method of METHODS) {
      const operation = item[method];
      if (!operation) continue;
      const parameters = [...(item.parameters ?? []), ...(operation.parameters ?? [])].map((p) =>
        resolveParameter(definition, p),
      );
      operations.push({
        domain,
        file,
        method: method.toUpperCase(),
        template,
        servers,
        query: new Map(parameters.filter((p) => p.in === "query").map((p) => [p.name ?? "", queryOption(p)])),
        segments: parsePath(template),
        csrf,
        batch: template === "/$batch" ? examplesOf(parameters) : [],
        onlyIn: environmentOf(operation),
      });
    }
  }
  return operations;
}

function fromEachFile<T>(read: (domain: string, name: string) => T[]): T[] {
  return readdirSync(SPECS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name: domain }) =>
      readdirSync(path.join(SPECS_ROOT, domain))
        .filter((name) => name.endsWith(".yaml"))
        .sort()
        .flatMap((name) => read(domain, name)),
    );
}

/** Every operation of every definition file. */
export const loadOperations = (): Operation[] => fromEachFile(readDefinition);

/** An object that SAP describes: an entry of a list, or something inside one. */
export interface RowType {
  readonly domain: string;
  /** Its name in the definition, or that of the field that holds it. */
  readonly type: string;
  readonly fields: readonly string[];
}

type Node = Readonly<Record<string, unknown>>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null;

/** Its own fields and those of what it refers to. */
function fieldsOf(file: Node, { properties, $ref: ref, allOf }: Node, depth = 0): string[] {
  const parts: unknown[] = Array.isArray(allOf) ? [...(allOf as unknown[])] : [];
  if (typeof ref === "string") {
    parts.push(ref.split("/").reduce<unknown>((at, name) => (name === "#" ? at : isNode(at) && at[name]), file));
  }
  const inherited = depth > 8 ? [] : parts.filter(isNode).flatMap((part) => fieldsOf(file, part, depth + 1));
  return [...(isNode(properties) ? Object.keys(properties) : []), ...inherited];
}

/** Every object with fields in every definition file, wherever it stands. */
export const loadRowTypes = (): RowType[] =>
  fromEachFile((domain, name) => {
    const file = fileOf(domain, name).content as Node;
    const seen = new Set<unknown>();
    const walk = (node: unknown, type = ""): RowType[] => {
      if (!isNode(node) || seen.has(node)) return [];
      seen.add(node);
      // Many objects only refer to others.
      const isObject = isNode(node["properties"]) || Array.isArray(node["allOf"]);
      const own = isObject ? [{ domain, type, fields: [...new Set(fieldsOf(file, node))] }] : [];
      return [...own, ...Object.entries(node).flatMap(([field, child]) => walk(child, field))];
    };
    return walk(file);
  });

/** What SAP says about the answer of an operation that reads, and the names of the fields in it, at any depth. */
export interface Answer {
  readonly template: string;
  readonly summary: string;
  readonly fields: ReadonlySet<string>;
}

/** What a part of a file refers to, at any depth: the objects themselves, and the names of their fields. */
function reachedFrom(file: Node, start: unknown) {
  const objects = new Set<unknown>();
  const fields = new Set<string>();
  const referred = (ref: string) =>
    ref.split("/").reduce<unknown>((at, part) => (part === "#" ? at : isNode(at) && at[part]), file);
  const walk = (node: unknown): void => {
    if (!isNode(node) || objects.has(node)) return;
    objects.add(node);
    const { $ref: ref, properties } = node;
    if (isNode(properties)) Object.keys(properties).forEach((name) => fields.add(name));
    if (typeof ref === "string") walk(referred(ref));
    Object.values(node).forEach(walk);
  };
  walk(start);
  return { objects, fields };
}

export const loadAnswers = (): Answer[] =>
  fromEachFile((domain, name) => {
    const file = fileOf(domain, name).content as Node;
    return Object.entries((file["paths"] as Node | undefined) ?? {}).flatMap(([template, item]) => {
      const operation = isNode(item) ? item["get"] : undefined;
      if (!isNode(operation)) return [];
      const { summary, responses } = operation;
      const { fields } = reachedFrom(file, responses);
      return [{ template, summary: typeof summary === "string" ? summary : "", fields }];
    });
  });

/** Objects that a file describes and no address refers to, with the names of their fields at any depth. */
export const loadUnused = (): Array<{ readonly type: string; readonly fields: ReadonlySet<string> }> =>
  fromEachFile((domain, name) => {
    const file = fileOf(domain, name).content as Node;
    const { objects } = reachedFrom(file, file["paths"]);
    const described = file["definitions"] ?? (file["components"] as Node | undefined)?.["schemas"] ?? {};
    return Object.entries(described as Node)
      .filter(([, node]) => !objects.has(node))
      .map(([type, node]) => ({ type, fields: reachedFrom(file, node).fields }));
  });

/** Names that lead from one object to another: in published addresses, and in the links of SAP's examples. */
export const loadLinks = (): Array<{ readonly file: string; readonly name: string }> =>
  fromEachFile((domain, name) => {
    const file = fileOf(domain, name).content as Node;
    const addresses = Object.keys((file["paths"] as Node | undefined) ?? {});
    const walk = (node: unknown): void => {
      if (!isNode(node)) return;
      const link = node["__deferred"];
      if (isNode(link) && typeof link["uri"] === "string") addresses.push(link["uri"].replace(/^https?:\/\/[^/]*/, ""));
      Object.values(node).forEach(walk);
    };
    walk(file);
    const links = addresses
      .map((address) => parsePath(decodeURIComponent(address)))
      .flatMap((parts) => parts.filter((part, i) => parts[i - 1]?.key && !part.name.startsWith("$")));
    return [...new Set(links.map((part) => part.name))].map((link) => ({ file: `${domain}/${name}`, name: link }));
  });

export interface SentRequest {
  readonly domain: string;
  readonly method: string;
  readonly url: string;
}

/** One value against SAP's template: a variable in quotes takes a string literal, a bare one any other literal. */
function matchesValue(template: string, value: string): boolean {
  const variable = /^('?)\{([^}]+)\}'?$/.exec(template);
  if (!variable) return template === value;
  const quoted = /^'.*'$/s.test(value);
  if (quoted !== (variable[1] === "'")) return false;
  // SAP's names for hex-encoded key parts all start with "Hex".
  return !/^hex/i.test(variable[2] as string) || /^'(?:[0-9a-f]{2})*'$/i.test(value);
}

function matchesKey(template: readonly KeyPart[] | undefined, key: readonly KeyPart[] | undefined): boolean {
  if (!template || !key) return template === key;
  if (template.length !== key.length) return false;
  return template.every((part) => {
    // A single key may be written without its name.
    const sent =
      key.find((k) => k.name === part.name) ?? (key.length === 1 && key[0]?.name === "" ? key[0] : undefined);
    return sent !== undefined && matchesValue(part.value, sent.value);
  });
}

function matchesName(template: string, name: string): boolean {
  if (!template.includes("{")) return template === name;
  const pattern = template.split(/\{[^}]+\}/).map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${pattern.join(".+")}$`, "s").test(name);
}

export function matchesSegments(template: readonly Segment[], sent: readonly Segment[]): boolean {
  return (
    template.length === sent.length &&
    template.every((segment, i) => {
      const other = sent[i] as Segment;
      return matchesName(segment.name, other.name) && matchesKey(segment.key, other.key);
    })
  );
}

/** True when `pathname` is the service root `server` itself, with or without a slash at its end. */
export function isServiceRoot(server: string, pathname: string): boolean {
  const root = server.split("/");
  const sent = pathname.replace(/\/$/, "").split("/");
  return root.length === sent.length && root.every((step, i) => matchesName(step, sent[i] as string));
}

/** The path below the service root `server`, or undefined when the request goes to another service. */
function belowServer(server: string, pathname: string): string | undefined {
  const root = server.split("/").filter(Boolean);
  const sent = pathname.split("/").filter(Boolean);
  if (sent.length < root.length || !root.every((step, i) => matchesName(step, sent[i] as string))) return undefined;
  return sent.slice(root.length).join("/");
}

/** The published operations a request is an instance of: same service, path, key names and method. */
export function findOperations(operations: readonly Operation[], request: SentRequest): Operation[] {
  const pathname = decodeURIComponent(new URL(request.url).pathname);
  return operations.filter(
    (operation) =>
      operation.domain === request.domain &&
      operation.method === request.method &&
      operation.servers.some((server) => {
        const below = belowServer(server, pathname);
        return below !== undefined && matchesSegments(operation.segments, parsePath(below));
      }),
  );
}
