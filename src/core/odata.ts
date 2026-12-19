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

function parsePredicate(text: string): string | undefined {
  const scanner = new PredicateScanner(text);
  const single = scanner.literal();
  if (single && scanner.done()) return `(${serializeLiteral(single)})`;

  const scan = new PredicateScanner(text);
  const parts: string[] = [];
  do {
    const name = scan.identifier();
    if (!name || !scan.consume("=")) return undefined;
    const value = scan.literal();
    if (!value) return undefined;
    parts.push(`${name}=${serializeLiteral(value)}`);
  } while (scan.consume(","));
  return scan.done() && parts.length > 0 ? `(${parts.join(",")})` : undefined;
}

/**
 * Builds a key segment from caller input, which may be a plain id (`MyPackage`),
 * a parenthesised literal (`('1001')`) or a key predicate
 * (`Id='Flow1',Version='active'`, with or without parentheses). Predicates are
 * parsed and re-serialized; anything malformed is rejected.
 */
export function odataKeyFromInput(input: string): string {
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
  return odataKey(input);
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

const NAVIGATION_PATH = /^[A-Za-z0-9_$-]+(\/[A-Za-z0-9_$-]+)*$/;

/**
 * A navigation-property path such as `Vendor`, `RequestLineItems/Decisions` or
 * `RequestLineItems/$count`. Dots, quotes, parentheses and empty segments are
 * rejected, so the path cannot traverse to another resource.
 */
export function odataNavigationPath(path: string): string {
  const clean = path.replace(/^\/+/, "");
  if (!NAVIGATION_PATH.test(clean)) {
    throw new ODataInputError(
      `Invalid navigation property ${JSON.stringify(path)}: use property names separated by '/'`,
    );
  }
  return clean;
}

/** One percent-encoded REST path segment; empty, `.` and `..` are rejected. */
export function pathSegment(value: string | number): string {
  const text = String(value);
  if (text.length === 0) throw new ODataInputError("Path segments must not be empty");
  if (text === "." || text === "..") throw new ODataInputError("Path segments must not be '.' or '..'");
  return encodeURIComponent(text);
}
