/**
 * src/domains/CloudIntegration/tools/flow-model.ts
 *
 * What the readers of a flow's model share (docs/adr/0019): how an element keeps its settings, and how much of a text
 * by the people who build flows is shown.
 */

import { maskCredentials } from "../../../core/redaction.js";
import type { XmlElement } from "../../../core/xml.js";

const MAX_VALUE = 500;
/** More of a value isn't looked at. Whoever builds a flow decides how long and how many the values are. */
export const MAX_READ = 2_000;
/** What a cut leaves of a credential can be too little for the patterns, so this much in front of one isn't shown. */
const NEAR_CUT = 1_000;

export const masked = (text: string) => maskCredentials(text.slice(0, MAX_READ));

export function shown(text: string): string {
  const safe = masked(text);
  const safeEnd = text.length > MAX_READ ? Math.max(0, safe.length - NEAR_CUT) : safe.length;
  const end = Math.min(MAX_VALUE, safeEnd);
  return end < safe.length ? `${safe.slice(0, end)}… [truncated]` : safe;
}

export const childrenOf = (element: XmlElement, name: string) =>
  element.children.filter((child) => child.name === name);
const childOf = (element: XmlElement, name: string) => element.children.find((child) => child.name === name);

/** The settings of an element, by their name in lower case: adapters spell the same one differently. */
export function settingsOf(element: XmlElement): Map<string, string> {
  const settings = new Map<string, string>();
  for (const property of childOf(element, "extensionElements")?.children ?? []) {
    const key = childOf(property, "key")?.text.trim().toLowerCase();
    const value = childOf(property, "value")?.text.trim();
    if (key && value && !settings.has(key)) settings.set(key, value);
  }
  return settings;
}
