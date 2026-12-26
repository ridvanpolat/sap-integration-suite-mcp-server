/**
 * src/core/change-plan/shown.ts
 *
 * What a person gets to see of a change (docs/adr/0021, section 1): the arguments that count, and the request
 * that goes to SAP with everything that the tool adds by itself. Secrets are masked, whatever
 * MCP_REDACT_SECRETS says, because a plan is made to be passed on.
 */

import { createHash } from "node:crypto";
import type { Arguments } from "../agent-audit/identifiers.js";
import { redactSensitive } from "../redaction.js";
import type { ToolDefinition } from "../tools.js";
import type { ChangeRequest } from "./state.js";

/** What the definition of a tool says about its values. */
type Declared = Pick<ToolDefinition, "redactKeys" | "fileArguments">;

/** Longer texts are files and message bodies. */
const MAX_TEXT = 2_000;
const KEPT = 200;

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** The hash is the one that `sha256sum` shows for the file. */
const file = (content: Uint8Array) => `[${content.length} bytes, SHA-256 ${sha256(content)}]`;

function shortened(value: unknown): unknown {
  if (value instanceof Uint8Array) return file(value);
  if (Array.isArray(value)) return value.map(shortened);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, shortened(field)]));
  }
  if (typeof value !== "string" || value.length <= MAX_TEXT) return value;
  return `${value.slice(0, KEPT)}… [${value.length} characters, SHA-256 ${sha256(value)}]`;
}

export interface Shown {
  readonly value: Readonly<Record<string, unknown>>;
  readonly masked: boolean;
}

/** Fields of any kind, without secrets and with long texts and files shortened. */
export function shownFields(fields: Arguments, { redactKeys }: Declared): Shown {
  const short = shortened(fields);
  const value = redactSensitive(short, { extraKeys: redactKeys }) as Shown["value"];
  return { value, masked: JSON.stringify(value) !== JSON.stringify(short) };
}

/** Arguments. The text of a file in base64 tells nobody anything, and could be made to look as if it did. */
export function shownArguments(args: Arguments, declared: Declared): Shown {
  const files = Object.entries(args).flatMap(([name, value]) =>
    typeof value === "string" && declared.fileArguments?.includes(name) ? [[name, Buffer.from(value, "base64")]] : [],
  );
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
  return { value: { method, path, ...value } satisfies ShownRequest, masked };
}
