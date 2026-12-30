/**
 * scripts/verify/names.ts
 *
 * What the report may say about an answer of a tenant: its kind, and names that this repository
 * publishes anyway. Any other name could be the customer's own (a key of a map, a property), so it is
 * only counted. A text is reduced to its pattern.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const MAX_DEPTH = 3;

/** Every word in SAP's definitions and in the source of one service. */
export function publishedNames(module: string): ReadonlySet<string> {
  const words = new Set<string>();
  for (const folder of [`specs/${module}`, `src/domains/${module}`, "src/core"]) {
    for (const entry of readdirSync(path.join(ROOT, folder), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const text = readFileSync(path.join(entry.parentPath, entry.name), "utf8");
      for (const [word] of text.matchAll(/[A-Za-z_][\w-]*/g)) words.add(word);
    }
  }
  return words;
}

export interface Shape {
  readonly kind: "list" | "object" | "text" | "number" | "nothing";
  /** Published field names as paths; the entries of a list count together. */
  readonly fields: readonly string[];
  /** How many other field names there are. */
  readonly others: number;
}

export function shapeOf(data: unknown, published: ReadonlySet<string>): Shape {
  const fields = new Set<string>();
  const others = new Set<string>();
  const visit = (value: unknown, prefix: string, depth: number): void => {
    if (Array.isArray(value)) return value.forEach((entry) => visit(entry, prefix, depth));
    if (value === null || typeof value !== "object" || depth === MAX_DEPTH) return;
    for (const [name, inner] of Object.entries(value)) {
      if (name.startsWith("__")) continue;
      if (published.has(name)) {
        fields.add(prefix + name);
        visit(inner, `${prefix}${name}.`, depth + 1);
      } else {
        others.add(prefix + name);
      }
    }
  };
  visit(data, "", 0);
  return { kind: kindOf(data), fields: [...fields], others: others.size };
}

function kindOf(data: unknown): Shape["kind"] {
  if (Array.isArray(data)) return data.length > 0 ? "list" : "nothing";
  if (typeof data === "number" || (typeof data === "string" && /^\d+$/.test(data))) return "number";
  if (typeof data === "string") return data.trim() ? "text" : "nothing";
  return data !== null && typeof data === "object" && Object.keys(data).length > 0 ? "object" : "nothing";
}

/** Words of file names and log lines that say nothing about a tenant. */
const COMMON_WORDS = new Set(
  "http access log trace default gz zip tar txt json HTTP GET HEAD POST PUT PATCH MERGE DELETE OPTIONS".split(" "),
);

/**
 * The pattern of a text: `9` for each digit of a number, also before a unit of time, `x` for a hexadecimal word, `a` for
 * any other word.
 */
export function patternOf(text: string): string {
  return text.replace(/[\p{L}\p{N}]+/gu, (word) => {
    if (COMMON_WORDS.has(word)) return word;
    const [, digits, unit = ""] = /^(\d+)(ms|us|s)?$/.exec(word) ?? [];
    if (digits) return "9".repeat(Math.min(digits.length, 8)) + unit;
    return /^[\da-f]+$/i.test(word) ? "x" : "a";
  });
}

/** The patterns of texts with their number, the most frequent first. */
export function patternsOf(texts: readonly string[], limit: number): string[] {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(patternOf(text), (counts.get(patternOf(text)) ?? 0) + 1);
  const sorted = [...counts].sort((a, b) => b[1] - a[1]);
  const shown = sorted.slice(0, limit).map(([pattern, count]) => `\`${pattern}\` (${count})`);
  return sorted.length > limit ? [...shown, `${sorted.length - limit} more patterns`] : shown;
}
