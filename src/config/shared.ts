/**
 * src/config/shared.ts
 *
 * Reusable Zod building blocks for environment parsing.
 */

import { z } from "zod";
import type { AllowedTools } from "../core/access.js";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "[::1]", "::1"]);

/** True for localhost, 127.0.0.0/8 and ::1. */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTNAMES.has(host) || /^127(\.\d{1,3}){3}$/.test(host);
}

/** True when the URL is https, or plain http to a loopback host (local development). */
export function isSecureOrLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

/** An absolute URL that must use https, except for loopback hosts. */
export const secureUrl = (label: string) =>
  z
    .string()
    .url()
    .refine(isSecureOrLoopbackUrl, {
      message: `${label} must use https:// (plain http is only accepted for loopback hosts such as localhost or 127.0.0.1)`,
    })
    .describe(label);

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

/** Boolean from an environment string; unknown strings are rejected. */
export const envBoolean = (defaultValue: boolean) =>
  z.preprocess((val) => {
    if (typeof val !== "string") return val;
    const v = val.trim().toLowerCase();
    if (v === "") return undefined;
    if (TRUE_VALUES.has(v)) return true;
    if (FALSE_VALUES.has(v)) return false;
    return val;
  }, z.boolean().default(defaultValue));

/** Positive integer from an environment string. */
export const envInt = (defaultValue: number, options: { min?: number; max?: number } = {}) =>
  z.preprocess(
    (val) => (val !== undefined && val !== "" ? Number(val) : undefined),
    z
      .number()
      .int()
      .min(options.min ?? 1)
      .max(options.max ?? Number.MAX_SAFE_INTEGER)
      .default(defaultValue),
  );

/** Comma-separated list from an environment string (empty entries dropped). */
export const envList = () =>
  z.preprocess(
    (val) =>
      typeof val === "string"
        ? val
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : val,
    z.array(z.string()).default([]),
  );

const ALLOWED_TOOL = /^(sap_[a-z0-9_]+)(?::([a-z0-9_]+))?$/;

/** `<tool>[:<action>],…` from an environment string. Messages name an entry by its position, never its text. */
export const envAllowedTools = (variable: string) =>
  z
    .string()
    .transform((value, ctx): AllowedTools => {
      const entries = value.split(",").map((entry) => entry.trim());
      const named = entries.filter((entry) => entry.length > 0);
      if (named.length === 0) ctx.addIssue({ code: "custom", message: `${variable} names no tool` });
      const tools = new Map<string, "all" | Set<string>>();
      for (const [index, entry] of named.entries()) {
        const [, tool, action] = ALLOWED_TOOL.exec(entry) ?? [];
        if (tool === undefined) {
          const message = `${variable}: entry ${index + 1} is neither "<tool>" nor "<tool>:<action>"`;
          ctx.addIssue({ code: "custom", message });
          continue;
        }
        const actions = tools.get(tool) ?? new Set<string>();
        if (action === undefined || actions === "all") tools.set(tool, "all");
        else tools.set(tool, actions.add(action));
      }
      return tools;
    })
    .optional();

/** Formats Zod issues for a start-up error message. */
export function formatIssues(error: z.ZodError, source = "Environment"): Error {
  const formatted = error.issues.map((i) => `  • ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
  return new Error(`${source} validation failed:\n${formatted}\n\nSee .env.example for the supported variables.`);
}
