/**
 * src/core/fit.ts
 *
 * Shortens a value until its JSON text fits a byte limit (MCP_MAX_RESULT_BYTES, docs/adr/0016), so that
 * what is left is still valid JSON:
 *   - a list loses whole entries from its end; its first entry is shortened only when it doesn't fit alone;
 *   - an object keeps its numbers and short texts, and its long texts and lists share the rest of the space;
 *   - a text keeps its start, with a mark that says how much is missing; `…` alone if there is no space for that.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The least that is left of a long text: a few words and the mark. */
const MIN_TEXT_BYTES = 48;
/** What is left of some when a value keeps all its properties and that is too much for it to fit. */
const OMITTED = "…";
/** `[]` or `{}`. */
const EMPTY_BYTES = 2;

const bytesOf = (value: Json) => Buffer.byteLength(JSON.stringify(value), "utf8");
const sum = (numbers: readonly number[]) => numbers.reduce((total, n) => total + n, 0);

export interface FitOptions {
  /** Spaces per level, as in `JSON.stringify`. */
  readonly indent?: number;
  /**
   * The value has a declared schema, so no property is left out, even if the text gets longer than the
   * limit because of that. Without it, an object with more properties than fit loses some.
   */
  readonly keepProperties?: boolean;
}

export interface FittedJson {
  readonly value: unknown;
  readonly text: string;
  /** False when `value` is the whole value. */
  readonly shortened: boolean;
}

class Fitter {
  private readonly sizes = new Map<object, number>();
  private readonly minima = new Map<object, number>();
  private readonly indent: number;
  private readonly keepProperties: boolean;
  private readonly minText: number;

  constructor({ indent = 0, keepProperties = false }: FitOptions, minText: number) {
    this.indent = indent;
    this.keepProperties = keepProperties;
    this.minText = minText;
  }

  /** Bytes of the line break and the indentation in front of an entry at this depth. */
  private lineBreak(depth: number): number {
    return this.indent > 0 ? 1 + this.indent * depth : 0;
  }

  /** Bytes around a property's value: line break, key, colon and comma. */
  private aroundProperty(key: string, depth: number): number {
    return this.lineBreak(depth) + bytesOf(key) + (this.indent > 0 ? 2 : 1) + 1;
  }

  /** Bytes of an object or a list, given those of its entries with everything around them. */
  private enclosed(entries: readonly number[], depth: number): number {
    // Every entry counts a comma, the last one has none.
    return entries.length === 0 ? EMPTY_BYTES : EMPTY_BYTES + sum(entries) - 1 + this.lineBreak(depth);
  }

  /** Bytes of the value's text when it is written at this depth. */
  private size(value: Json, depth: number): number {
    if (value === null || typeof value !== "object") return bytesOf(value);
    let size = this.sizes.get(value);
    if (size === undefined) {
      const entries = Array.isArray(value)
        ? value.map((entry) => this.lineBreak(depth + 1) + this.size(entry, depth + 1) + 1)
        : Object.entries(value).map(
            ([key, entry]) => this.aroundProperty(key, depth + 1) + this.size(entry, depth + 1),
          );
      size = this.enclosed(entries, depth);
      this.sizes.set(value, size);
    }
    return size;
  }

  /** Bytes that are left of a value when it is shortened as far as possible. */
  least(value: Json, depth = 0): number {
    if (typeof value === "string") {
      // Its JSON form is no shorter than the text, and to write it takes time for a long one.
      const size = value.length > MIN_TEXT_BYTES ? value.length : bytesOf(value);
      return size > MIN_TEXT_BYTES ? this.minText : size;
    }
    if (value === null || typeof value !== "object") return bytesOf(value);
    if (Array.isArray(value) || !this.keepProperties) return EMPTY_BYTES;
    let least = this.minima.get(value);
    if (least === undefined) {
      const entries = Object.entries(value).map(
        ([key, entry]) => this.aroundProperty(key, depth + 1) + this.least(entry, depth + 1),
      );
      least = this.enclosed(entries, depth);
      this.minima.set(value, least);
    }
    return least;
  }

  /** The value, shortened to `budget` bytes, or to the least that is left of it if that is more. */
  fit(value: Json, budget: number, depth = 0): Json {
    if (typeof value === "string") return this.fitText(value, Math.max(budget, this.least(value)));
    if (value === null || typeof value !== "object") return value;
    if (this.size(value, depth) <= budget) return value;
    const space = budget - EMPTY_BYTES + 1 - this.lineBreak(depth);
    return Array.isArray(value) ? this.fitList(value, space, depth + 1) : this.fitObject(value, space, depth + 1);
  }

  private fitText(text: string, budget: number): string {
    if (bytesOf(text) <= budget) return text;
    const cutAt = (length: number) =>
      // Not between the two halves of a character outside the basic plane.
      `${text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "")}… [truncated ${text.length - length} characters]`;
    let low = 0;
    let high = Math.min(text.length, budget);
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (bytesOf(cutAt(middle)) <= budget) low = middle;
      else high = middle - 1;
    }
    const cut = cutAt(low);
    return bytesOf(cut) <= budget ? cut : OMITTED;
  }

  private fitList(list: readonly Json[], space: number, depth: number): Json[] {
    const kept: Json[] = [];
    let left = space;
    for (const entry of list) {
      const around = this.lineBreak(depth) + 1;
      if (around + this.size(entry, depth) > left) {
        const canStart = kept.length === 0 && around + this.least(entry, depth) <= left;
        return canStart ? [this.fit(entry, left - around, depth)] : kept;
      }
      kept.push(entry);
      left -= around + this.size(entry, depth);
    }
    return kept;
  }

  private fitObject(object: Readonly<Record<string, Json>>, space: number, depth: number): Record<string, Json> {
    const properties = Object.entries(object).map(([key, value]) => {
      const around = this.aroundProperty(key, depth);
      const least = this.least(value, depth);
      return { key, value, around, least, more: this.size(value, depth) - least };
    });
    // The least of every property first. What is left of the space goes to those that need more, in
    // equal parts, so that a short text stays whole and only the long ones are cut.
    let left = space;
    const kept = properties.filter(({ around, least }) => {
      if (!this.keepProperties && around + least > left) return false;
      left -= around + least;
      return true;
    });
    const fitted = new Map<string, Json>();
    let waiting = kept.length;
    for (const { key, value, least, more } of [...kept].sort((a, b) => a.more - b.more)) {
      const share = Math.min(more, Math.max(0, Math.floor(left / waiting--)));
      const result = this.fit(value, least + share, depth);
      fitted.set(key, result);
      left -= this.size(result, depth) - least;
    }
    return Object.fromEntries(kept.map(({ key }) => [key, fitted.get(key) as Json]));
  }
}

/** The value and its JSON text, shortened when the text is longer than `maxBytes`. */
export function fitJson(value: unknown, maxBytes: number, options: FitOptions = {}): FittedJson {
  const { indent } = options;
  const text = JSON.stringify(value, null, indent) ?? "null";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { value, text, shortened: false };
  // The parsed text has no undefined entries and no dates, only what is written.
  const written = JSON.parse(text) as Json;
  const withWords = new Fitter(options, MIN_TEXT_BYTES);
  const withMarks = new Fitter(options, bytesOf(OMITTED));
  const wordsAreTooMuch = withWords.least(written) > maxBytes && withMarks.least(written) <= maxBytes;
  const fitted = (wordsAreTooMuch ? withMarks : withWords).fit(written, maxBytes);
  return { value: fitted, text: JSON.stringify(fitted, null, indent), shortened: true };
}
