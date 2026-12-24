/**
 * src/core/redaction.ts
 *
 * Redaction for everything that leaves the process towards logs or the model
 * (policy: docs/adr/0008-output-redaction.md):
 *   - request/response headers carrying credentials
 *   - URLs: query values are masked, credentials in the authority removed
 *   - objects: values of credential-like keys at any depth
 */

export const REDACTED = "[REDACTED]";

/** Header names whose values must never be logged or echoed. */
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-csrf-token",
  "client_secret",
  "clientsecret",
  "usersecret",
  "orgsecret",
  "password",
  "token",
]);

/** Redacts sensitive header values for safe logging. */
export function sanitizeHeaders(headers: Record<string, string> | Headers): Record<string, string> {
  const result: Record<string, string> = {};
  const add = (value: string, key: string) => {
    result[key] = SENSITIVE_HEADERS.has(key.toLowerCase()) ? REDACTED : value;
  };
  if (headers instanceof Headers) {
    headers.forEach(add);
  } else {
    for (const [key, value] of Object.entries(headers)) add(value, key);
  }
  return result;
}

/**
 * Reduces a URL to a form safe for logs and error messages: path kept, query
 * parameter names kept but values replaced, user info dropped.
 */
export function redactUrl(url: string, options: { keepOrigin?: boolean } = {}): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "[unparseable URL]";
  }
  const query = redactQuery(parsed);
  const origin = options.keepOrigin ? `${parsed.protocol}//${parsed.host}` : "";
  return `${origin}${parsed.pathname}${query ? `?${query}` : ""}`;
}

/** Query string with parameter names only (`a=…&b=…`); empty when the URL has no query. */
export function redactQuery(url: URL): string {
  return [...new Set([...url.searchParams.keys()])].map((n) => `${n}=…`).join("&");
}

// ---------------------------------------------------------------------------
// Object redaction
// ---------------------------------------------------------------------------

const EXACT_SENSITIVE_KEYS = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "apikey",
  "appkey",
  "consumerkey",
  "privatekey",
  "authorization",
  "cookie",
  "setcookie",
  "credential",
  "credentials",
  "csrftoken",
  "xcsrftoken",
]);

const SENSITIVE_SUFFIXES = ["secret", "password", "passphrase", "privatekey", "apikey", "token"];

/** Suffix matches that denote metadata or pagination cursors, not secret material. */
const NON_SECRET_TOKEN_KEYS =
  /(tokenurl|tokenendpoint|tokentype|tokenexpiry|tokenexpiresat|tokenexpiration|tokenlifetime|tokenvalidity|skiptoken|pagetoken|nexttoken|continuationtoken|cursortoken)$/;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** True when a property name denotes credential material. */
export function isSensitiveKey(key: string): boolean {
  const k = normalizeKey(key);
  if (k.length === 0) return false;
  if (EXACT_SENSITIVE_KEYS.has(k)) return true;
  if (NON_SECRET_TOKEN_KEYS.test(k)) return false;
  return SENSITIVE_SUFFIXES.some((suffix) => k.endsWith(suffix));
}

export interface RedactOptions {
  /** When false the value is returned unchanged (explicit operator opt-out). */
  enabled?: boolean;
  /** Additional property names (exact, case-insensitive) to mask, e.g. KVM `value`. */
  extraKeys?: readonly string[];
}

const MAX_DEPTH = 64;

/** Returns a deep copy of `value` with sensitive property values masked. */
export function redactSensitive<T>(value: T, options: RedactOptions = {}): T {
  if (options.enabled === false) return value;
  const extra = new Set((options.extraKeys ?? []).map((k) => normalizeKey(k)));
  const walk = (node: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH || node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      const masked =
        (isSensitiveKey(key) || extra.has(normalizeKey(key))) && child !== null && child !== undefined && child !== "";
      out[key] = masked ? REDACTED : walk(child, depth + 1);
    }
    return out;
  };
  return walk(value, 0) as T;
}

const PAYLOAD_KEYS =
  /^(payload|body|content|data|value|configuration|config|fields|steps|triggers?|parameters|schedule|transformationPayload|contentZipBase64|cloudEventOptions|description|filter|where|select|expand|orderBy|query)$/i;

/** Target identifiers for `audit` events: primitive identifiers only, never payloads or secrets. */
export function auditTargets(args: Readonly<Record<string, unknown>>, dispatchField?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === dispatchField || PAYLOAD_KEYS.test(key) || isSensitiveKey(key)) continue;
    if (typeof value === "string") out[key] = value.length > 200 ? `${value.slice(0, 200)}…` : value;
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (Array.isArray(value) && value.every((v) => typeof v === "string" || typeof v === "number"))
      out[key] = value.slice(0, 10);
  }
  return out;
}

/** Truncates text to `max` characters, marking the cut. */
export function truncateText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [truncated ${text.length - max} characters]`;
}
