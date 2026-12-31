/**
 * src/core/change-plan/shown.ts
 *
 * What a person gets to see of a change (docs/adr/0021, section 1): the arguments that count, and the request
 * that goes to SAP with everything that the tool adds by itself. Secrets are masked, whatever
 * MCP_REDACT_SECRETS says and under more names than in results, because a plan is made to be passed on.
 */

import { createHash } from "node:crypto";
import type { Arguments } from "../agent-audit/identifiers.js";
import { FileText } from "../base64.js";
import { redactSensitive } from "../redaction.js";
import type { ToolDefinition } from "../tools.js";
import type { ChangeRequest } from "./state.js";

/** What the definition of a tool says about its values. */
type Declared = Pick<ToolDefinition, "redactKeys" | "fileArguments">;

/** The same with what is a secret in this call alone. */
export function declaredFor(definition: ToolDefinition, args: Arguments): Declared {
  const { fileArguments, redactKeys = [], secretArguments } = definition;
  return { fileArguments, redactKeys: [...redactKeys, ...(secretArguments?.(args) ?? [])] };
}

/** Longer texts are files and message bodies. */
const MAX_TEXT = 2_000;
const KEPT = 200;

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** The hash is the one that `sha256sum` shows for the file. */
const file = (content: Uint8Array) => `[${content.length} bytes, SHA-256 ${sha256(content)}]`;

function shortened(value: unknown): unknown {
  if (value instanceof Uint8Array) return file(value);
  if (value instanceof FileText) return file(value.content);
  if (Array.isArray(value)) return value.map(shortened);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, shortened(field)]));
  }
  if (typeof value !== "string" || value.length <= MAX_TEXT) return value;
  return `${value.slice(0, KEPT)}… [${value.length} characters, SHA-256 ${sha256(value)}]`;
}

export interface Shown {
  readonly value: Readonly<Record<string, unknown>>;
  /** Names of the fields in which something is masked. */
  readonly masked: readonly string[];
}

/** Fields of any kind, without secrets and with long texts and files shortened. */
export function shownFields(fields: Arguments, { redactKeys }: Declared): Shown {
  const short = shortened(fields) as Shown["value"];
  const value = redactSensitive(short, { extraKeys: redactKeys, strict: true });
  const masked = Object.keys(short).filter((name) => JSON.stringify(value[name]) !== JSON.stringify(short[name]));
  return { value, masked };
}

const isList = (names: Declared["fileArguments"]): names is readonly string[] => Array.isArray(names);

/** Names of the arguments that hold a file. */
const filesOf = ({ fileArguments }: Declared, args: Arguments): readonly string[] =>
  isList(fileArguments) ? fileArguments : (fileArguments?.[String(args["action"])] ?? []);

/** Arguments. The text of a file in base64 tells nobody anything, and could be made to look as if it did. */
export function shownArguments(args: Arguments, declared: Declared): Shown {
  const files = filesOf(declared, args).flatMap((name) => {
    const text = args[name];
    return typeof text === "string" ? [[name, Buffer.from(text, "base64")]] : [];
  });
  return shownFields({ ...args, ...(Object.fromEntries(files) as Arguments) }, declared);
}

export interface ShownRequest {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
}

/** Without a query or headers that nobody set. */
const ifAny = (name: string, fields: object = {}) =>
  Object.values(fields).some((field) => field !== undefined) ? { [name]: fields } : {};

export function shownRequest({ method, path, query, headers, body }: ChangeRequest, declared: Declared) {
  const parts = { ...ifAny("query", query), ...ifAny("headers", headers), ...(body !== undefined && { body }) };
  const { value, masked } = shownFields(parts, declared);
  return { value: { method, path, ...value } satisfies ShownRequest, masked: masked.length > 0 };
}
