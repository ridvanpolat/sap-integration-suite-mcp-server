/**
 * src/core/odata.ts
 *
 * Builder for every value that is interpolated into an SAP URL:
 *   - OData string literals with doubled single quotes (`O'Brien` -> `'O''Brien'`)
 *   - key predicates for URL paths (`('id')`, `(Id='x',Version='active')`)
 *   - caller-supplied key predicates, parsed with a strict grammar and
 *     re-serialized, so they cannot leave the addressed entity
 *   - `$filter` comparisons
 *   - plain REST path segments (percent-encoded, never `.` or `..`)
 *
 * Raw template interpolation of input into OData or URL paths is forbidden by
 * the ESLint configuration; use these helpers instead.
 */

export type ODataKeyValue = string | number | boolean;

/** Raised for input that cannot be expressed safely; mapped to `[INVALID_REQUEST]`. */
export class ODataInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ODataInputError";
  }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PROPERTY_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\/[A-Za-z_][A-Za-z0-9_]*)*$/;
const NUMBER_LITERAL = /^-?\d+(\.\d+)?([eE][+-]?\d+)?[LlMmDdFf]?$/;
const BARE_GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TYPED_PREFIXES = new Set(["guid", "datetime", "datetimeoffset", "time", "binary", "X"]);
const TYPED_CONTENT = /^[0-9A-Za-z:.+-]*$/;

function assertIdentifier(name: string): void {
  if (!IDENTIFIER.test(name)) {
    throw new ODataInputError(`Invalid OData property name: ${JSON.stringify(name)}`);
  }
}

/** OData string literal for `$filter` and other query options (no percent-encoding). */
export function odataString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Literal for a key predicate inside a URL path: quotes doubled, then percent-encoded. */
export function odataKeyLiteral(value: ODataKeyValue): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ODataInputError("Key values must be finite numbers");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return `'${encodeURIComponent(value.replace(/'/g, "''"))}'`;
}

/**
 * Builds a key predicate segment for a URL path.
 *   odataKey("A")                              -> ('A')
 *   odataKey({ Id: "A", Version: "active" })   -> (Id='A',Version='active')
 */
export function odataKey(key: ODataKeyValue | Readonly<Record<string, ODataKeyValue>>): string {
  if (typeof key === "object") {
    const parts = Object.entries(key).map(([name, value]) => {
      assertIdentifier(name);
      return `${name}=${odataKeyLiteral(value)}`;
    });
    if (parts.length === 0) throw new ODataInputError("A key predicate needs at least one property");
    return `(${parts.join(",")})`;
  }
  return `(${odataKeyLiteral(key)})`;
}

// ---------------------------------------------------------------------------
// Caller-supplied key predicates
// ---------------------------------------------------------------------------

type LiteralToken = { kind: "string"; value: string } | { kind: "raw"; text: string };

class PredicateScanner {
  private pos = 0;
  constructor(private readonly text: string) {}

  done(): boolean {
    this.skipSpaces();
    return this.pos >= this.text.length;
  }

  skipSpaces(): void {
    while (this.text[this.pos] === " ") this.pos++;
  }

  consume(char: string): boolean {
    this.skipSpaces();
    if (this.text[this.pos] === char) {
      this.pos++;
      return true;
    }
    return false;
  }

  identifier(): string | undefined {
    this.skipSpaces();
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.text.slice(this.pos));
    if (!match) return undefined;
    this.pos += match[0].length;
    return match[0];
  }

  quoted(): string | undefined {
    if (this.text[this.pos] !== "'") return undefined;
    let value = "";
    let i = this.pos + 1;
    while (i < this.text.length) {
      const ch = this.text[i] as string;
      if (ch === "'") {
        if (this.text[i + 1] === "'") {
          value += "'";
          i += 2;
          continue;
        }
        this.pos = i + 1;
        return value;
      }
      value += ch;
      i++;
    }
    return undefined;
  }

  literal(): LiteralToken | undefined {
    this.skipSpaces();
    const str = this.quoted();
    if (str !== undefined) return { kind: "string", value: str };
    const rest = this.text.slice(this.pos);
    const typed = /^([A-Za-z]+)'([^']*)'/.exec(rest);
    if (typed && TYPED_PREFIXES.has(typed[1] as string) && TYPED_CONTENT.test(typed[2] as string)) {
      this.pos += typed[0].length;
      return { kind: "raw", text: typed[0] };
    }
    const bare = /^[^,)\s]+/.exec(rest);
    if (
      bare &&
      (NUMBER_LITERAL.test(bare[0]) || BARE_GUID.test(bare[0]) || bare[0] === "true" || bare[0] === "false")
    ) {
      this.pos += bare[0].length;
      return { kind: "raw", text: bare[0] };
    }
    return undefined;
  }
}

function serializeLiteral(token: LiteralToken): string {
  return token.kind === "string" ? odataKeyLiteral(token.value) : token.text;
}

/** A key as the caller wrote it: one value, or values by property name. */
type KeyInput = { readonly single: LiteralToken } | { readonly named: ReadonlyArray<readonly [string, LiteralToken]> };

function serializeKey(key: KeyInput): string {
  if ("single" in key) return `(${serializeLiteral(key.single)})`;
  return `(${key.named.map(([name, value]) => `${name}=${serializeLiteral(value)}`).join(",")})`;
}

function parsePredicate(text: string): KeyInput | undefined {
  const scanner = new PredicateScanner(text);
  const single = scanner.literal();
  if (single && scanner.done()) return { single };

  const scan = new PredicateScanner(text);
  const named: Array<readonly [string, LiteralToken]> = [];
  do {
    const name = scan.identifier();
    if (!name || !scan.consume("=")) return undefined;
    const value = scan.literal();
    if (!value) return undefined;
    named.push([name, value]);
  } while (scan.consume(","));
  return scan.done() && named.length > 0 ? { named } : undefined;
}

function parseKeyInput(input: string): KeyInput {
  const trimmed = input.trim();
  const wrapped = trimmed.startsWith("(") && trimmed.endsWith(")");
  if (wrapped || trimmed.includes("=")) {
    const predicate = parsePredicate(wrapped ? trimmed.slice(1, -1) : trimmed);
    if (!predicate) {
      throw new ODataInputError(
        `Invalid OData key predicate ${JSON.stringify(input)}: use a plain id or Name='value' pairs separated by commas`,
      );
    }
    return predicate;
  }
  if (input.length === 0) throw new ODataInputError("Key values must not be empty");
  return { single: { kind: "string", value: input } };
}

/**
 * Builds a key segment from caller input, which may be a plain id (`MyPackage`),
 * a parenthesised literal (`('1001')`) or a key predicate
 * (`Id='Flow1',Version='active'`, with or without parentheses). Predicates are
 * parsed and re-serialized; anything malformed is rejected.
 */
export function odataKeyFromInput(input: string): string {
  return serializeKey(parseKeyInput(input));
}

/** What caller input gives a text property of a key: the plain id itself, or its part of a predicate. */
export function odataKeyValue(input: string, property: string): string | undefined {
  let key: KeyInput;
  try {
    key = parseKeyInput(input);
  } catch {
    return undefined;
  }
  const token = "single" in key ? key.single : key.named.find(([name]) => name === property)?.[1];
  return token?.kind === "string" ? token.value : token?.text;
}

/** SAP names key properties that carry hex-encoded text `Hex…` (Hexalias, Hexagency). */
const HEX_PROPERTY = /^Hex[a-z]/;
const HEX_TEXT = /^([0-9A-Fa-f]{2})+$/;

/** Hex form of a text's UTF-8 bytes, as SAP expects it in `Hex…` keys: `id_rsa` -> `69645F727361`. */
export function hexText(value: string): string {
  return Buffer.from(value, "utf8").toString("hex").toUpperCase();
}

/** Checks a value for a `Hex…` key; anything but hex digits in pairs is refused. */
export function hexKeyValue(name: string, value: string): string {
  if (HEX_TEXT.test(value)) return value;
  throw new ODataInputError(`${name} takes the hex form of the text, e.g. '${hexText("id_rsa")}' for id_rsa`);
}

/**
 * Key segment from caller input for an entity whose key properties are known. With one property a
 * plain id is enough; with several the input has to name all of them. The error says which are missing.
 */
export function odataEntityKey(properties: readonly string[], input: string): string {
  const key = parseKeyInput(input);
  const needed = properties.map((name) => `${name}='…'`).join(",");
  if ("single" in key) {
    if (properties.length > 1) throw new ODataInputError(`A plain id is not enough, SAP needs the key ${needed}`);
    return serializeKey(key);
  }
  const given = new Map(key.named);
  const missing = properties.filter((name) => !given.has(name));
  const unknown = [...given.keys()].filter((name) => !properties.includes(name));
  if (missing.length > 0 || unknown.length > 0) {
    const problems = [
      missing.length > 0 && `missing: ${missing.join(", ")}`,
      unknown.length > 0 && `not a key: ${unknown.join(", ")}`,
    ];
    throw new ODataInputError(`SAP needs the key ${needed} (${problems.filter(Boolean).join("; ")})`);
  }
  const named = properties.map((name) => [name, given.get(name) as LiteralToken] as const);
  for (const [name, value] of named) {
    if (HEX_PROPERTY.test(name)) hexKeyValue(name, value.kind === "string" ? value.value : "");
  }
  const [first, ...others] = named;
  return first && others.length === 0 ? serializeKey({ single: first[1] }) : serializeKey({ named });
}

// ---------------------------------------------------------------------------
// $filter and path helpers
// ---------------------------------------------------------------------------

function filterLiteral(value: ODataKeyValue): string {
  if (typeof value === "string") return odataString(value);
  if (typeof value === "number" && !Number.isFinite(value)) throw new ODataInputError("Filter values must be finite");
  return String(value);
}

/** `Property eq <literal>` with the literal escaped. */
export function odataEq(property: string, value: ODataKeyValue): string {
  if (!PROPERTY_PATH.test(property))
    throw new ODataInputError(`Invalid OData property path: ${JSON.stringify(property)}`);
  return `${property} eq ${filterLiteral(value)}`;
}

/** OData v2 datetime literal in UTC, to the second: `datetime'2026-12-19T10:00:00'`. */
export function odataDateTime(value: Date): string {
  if (Number.isNaN(value.getTime())) throw new ODataInputError("Invalid date");
  return `datetime'${value.toISOString().slice(0, 19)}'`;
}

/** `Property <op> <datetime literal>`, e.g. `LogStart ge datetime'2026-12-19T10:00:00'`. */
export function odataDateCompare(property: string, op: "ge" | "gt" | "le" | "lt", value: Date): string {
  if (!PROPERTY_PATH.test(property))
    throw new ODataInputError(`Invalid OData property path: ${JSON.stringify(property)}`);
  return `${property} ${op} ${odataDateTime(value)}`;
}

/** Joins the given clauses with `and`, skipping empty ones; undefined when none remain. */
export function odataAnd(...clauses: Array<string | undefined | false | null>): string | undefined {
  const present = clauses.filter((c): c is string => typeof c === "string" && c.length > 0);
  return present.length > 0 ? present.join(" and ") : undefined;
}

/** One percent-encoded REST path segment; empty, `.` and `..` are rejected. */
export function pathSegment(value: string | number): string {
  const text = String(value);
  if (text.length === 0) throw new ODataInputError("Path segments must not be empty");
  if (text === "." || text === "..") throw new ODataInputError("Path segments must not be '.' or '..'");
  return encodeURIComponent(text);
}
