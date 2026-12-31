/**
 * src/core/redaction.ts
 *
 * Redaction for everything that leaves the process towards logs or the model
 * (policy: docs/adr/0008-output-redaction.md):
 *   - request/response headers carrying credentials
 *   - URLs: query values are masked, credentials in the authority removed
 *   - objects: values of credential-like keys at any depth, also where SAP sends the name and the value in two fields,
 *     and values of Key-Value Maps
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

/** Names that denote a secret most of the time. Results show such fields, and plans don't (`strict`). */
const STRICT_KEYS =
  /(?:secret|access|account|shared|signing|encryption)key$|(?:secrets|tokens|passwords)$|^(?:pass|jwt|assertion|signature)$/;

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

/** Not "private key" or "credential": in an integration flow these are aliases of what SAP keeps in its own store. */
const SECRET_NAME =
  /passw|passphrase|pwd|secret|token|cookie|(?:api|app|application|access|account|auth|consumer|shared|subscription)_?key/;
/** What ends like this stands next to a secret: the alias of a credential, the address of a token service, a lifetime. */
const NAMES_NO_SECRET = /(?:alias|name|url|uri|endpoint|type|expiry|expiration|lifetime|validity)$/;

/** For names that people choose, such as those of parameters. They have no rules, so this errs on the side of masking. */
export function namesSecret(name: string): boolean {
  // After the first step there are never two "_" in a row, so one is all there can be at the end.
  const plain = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_$/, "");
  return SECRET_NAME.test(plain) && !NAMES_NO_SECRET.test(plain);
}

/**
 * For parameters of a flow or a partner. `namesSecret` doesn't count `Authorization`, because the description of a flow
 * finds such a value by its form. Other results show a value as a whole, or not at all.
 */
export const isSecretParameterName = (name: string): boolean => namesSecret(name) || /authorization$/i.test(name);

/** For headers. `private_key` is a secret there, as it is as a field, while a parameter with that name has an alias. */
export const isSecretHeaderName = (name: string): boolean => isSensitiveKey(name) || isSecretParameterName(name);

type Fields = Readonly<Record<string, unknown>>;

/** What SAP's rows have for a parameter of an integration flow. */
const PARAMETER_FIELDS = new Set(["ParameterKey", "ParameterValue", "DataType", "Description", "__metadata"]);

/**
 * Without the name of the parameter nobody can tell what the value is. Next to a field that SAP's rows don't have it is
 * something else, such as a part of a message.
 */
function isSecretParameter(fields: Fields): boolean {
  const { ParameterKey: name } = fields;
  if (typeof name === "string") return isSecretParameterName(name);
  return Object.keys(fields).every((field) => PARAMETER_FIELDS.has(field) || field.includes("@odata."));
}

/** The setting of a connector (Open Connectors). Its name is the one that it has as a field in other answers. */
const isSecretSetting = ({ key: name }: Fields): boolean =>
  typeof name === "string" && (isSensitiveKey(name) || namesSecret(name));

/** What SAP's rows have for a custom header property of a message. */
const HEADER_FIELDS = new Set(["Id", "Name", "Value", "Log", "__metadata"]);

/** What SAP's definition calls a row, such as `StringParameter`. A value that comes without its name has only this. */
function kindOf({ __metadata: metadata }: Fields): string {
  const { type } = (metadata ?? {}) as { readonly type?: unknown };
  return typeof type === "string" ? type.slice(type.lastIndexOf(".") + 1) : "";
}

/** A string parameter of the Partner Directory has its name in `Id`, and a custom header property of a message in `Name`. */
function isSecretValue(fields: Fields): boolean {
  const { Pid: partner, Id: id, Name: name } = fields;
  const kind = kindOf(fields);
  // Binary parameters have the same names. They hold files, and whoever reads one needs all of it.
  const isBinary = kind === "BinaryParameter" || "ContentType" in fields;
  if (kind === "StringParameter" || (typeof partner === "string" && typeof id === "string" && !isBinary)) {
    return typeof id !== "string" || isSecretParameterName(id);
  }
  const isHeader =
    kind === "MessageProcessingLogCustomHeaderProperty" ||
    (typeof name === "string" && Object.keys(fields).every((field) => HEADER_FIELDS.has(field)));
  return isHeader && (typeof name !== "string" || isSecretHeaderName(name));
}

/** SAP sends some things as two fields, so the name of the field with the value says nothing about it. */
function isNamedLikeSecret(key: string, fields: Fields): boolean {
  if (key === "ParameterValue") return isSecretParameter(fields);
  if (key === "Value") return isSecretValue(fields);
  // The second is what a setting is if nobody sets it.
  return (key === "propertyValue" || key === "defaultValue") && isSecretSetting(fields);
}

/** SAP's names for the entries of a Key-Value Map. People keep secrets there, and the field with each is just `value`. */
const MAP_ENTRIES = /keymapentryvalues/i;

/**
 * Whether an address is one of values that come without anything to tell what they are, also in percent-encoding: the
 * entries of a Key-Value Map, and the field `Value` of one string parameter or custom header property.
 */
export function isOfValuesAlone(url: string): boolean {
  const plain = url.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const isOneValue = /(?:stringparameters|customheaderproperties)\(/i.test(plain) && /\)\/value(?:$|\?)/i.test(plain);
  return MAP_ENTRIES.test(plain) || isOneValue;
}

export interface RedactOptions {
  /** When false the value is returned unchanged (explicit operator opt-out). */
  enabled?: boolean;
  /** Additional property names (exact, case-insensitive) to mask, e.g. `value` where all rows are of a Key-Value Map. */
  extraKeys?: readonly string[];
  /** Mask more names, for something that is made to be passed on. A number or a boolean is no secret. */
  strict?: boolean;
}

const MAX_DEPTH = 64;

/** Returns a deep copy of `value` with sensitive property values masked. */
export function redactSensitive<T>(value: T, options: RedactOptions = {}): T {
  if (options.enabled === false) return value;
  const extra = new Set((options.extraKeys ?? []).map((k) => normalizeKey(k)));
  const isStrict = (key: string, child: unknown) =>
    options.strict === true &&
    typeof child !== "number" &&
    typeof child !== "boolean" &&
    STRICT_KEYS.test(normalizeKey(key));
  const walk = (node: unknown, depth: number, isMap: boolean): unknown => {
    if (depth > MAX_DEPTH || node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1, isMap));
    // `fromEntries` keeps a field with the name `__proto__`; an assignment would drop it without a trace.
    return Object.fromEntries(
      Object.entries(node).map(([key, child]: [string, unknown]) => {
        const sensitive =
          isSensitiveKey(key) ||
          extra.has(normalizeKey(key)) ||
          isStrict(key, child) ||
          isNamedLikeSecret(key, node as Fields) ||
          (isMap && key === "value");
        const masked = sensitive && child !== null && child !== undefined && child !== "";
        return [key, masked ? REDACTED : walk(child, depth + 1, isMap || MAP_ENTRIES.test(key))];
      }),
    );
  };
  return walk(value, 0, false) as T;
}

const PAYLOAD_KEYS =
  /^(payload|body|content|data|value|configuration|config|fields|steps|triggers?|parameters|schedule|transformationPayload|contentZipBase64|cloudEventOptions|description|filter|where|select|expand|orderBy|query)$/i;

const SECRET_WORD =
  "(?:password|passwd|passphrase|pwd|secret|token|api[-_]?key|access[-_]?key|account[-_]?key|private[-_]?key)";

/** "unexpected token:" of a compiler, which goes on with a sign or a word of the code. Other tokens look different. */
const OF_COMPILER = /(?<=\bunexpected )token\s?:\s{0,5}(?:[^\w\s"']{1,3}(?!\S)|[a-z]{1,30}(?!\.?[\w~+/=-]))/.source;

/** A text in quotes, or what a cut has left of one. */
const quotation = (quote: string) => `${quote}(?:[^${quote}\\\\]|\\\\[^]?)*(?:${quote}|$)`;

/**
 * Forms that a credential takes inside a longer text. The text is untrusted, so what stands before a credential is
 * bounded. The credential itself mostly isn't, and some patterns take memory for each of its characters, so whoever
 * has a text of any length cuts it first.
 */
const CREDENTIAL_FORMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]{1,40}-----[^]*/, REDACTED],
  // The user part of a URL, and one in front of a host without a scheme.
  [/([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/?#@]{1,500}@/gi, "$1…@"],
  [/(^|[\s"'])[^\s/:@"']{1,200}:[^\s/@"']{1,200}@/g, "$1…@"],
  [
    new RegExp(
      `((?:^|[^\\w.-])(?!${OF_COMPILER})[\\w.-]{0,64}${SECRET_WORD}["']?\\s{0,5}[=:]\\s{0,5})(${quotation('"')}|${quotation("'")}|[^\\s;,&"']+)`,
      "gi",
    ),
    `$1${REDACTED}`,
  ],
  // With a digit, a sign or a capital inside a word: "Basic Authentication" is no credential.
  [
    /\b([Bb]asic|BASIC|[Bb]earer|BEARER)\s{1,5}(?=[A-Za-z]{0,200}(?:[0-9+/=._~-]|[a-z][A-Z]))[A-Za-z0-9+/=._~-]{8,}/g,
    `$1 ${REDACTED}`,
  ],
  [/(?<![\w-])eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/g, REDACTED],
];

/** Masks the query of a URL, and of a path at the beginning. A question mark elsewhere can be an expression. */
function maskQuery(word: string, offset: number): string {
  const query = word.indexOf("?");
  if (query < 0 || query === word.length - 1) return word;
  const address = word.slice(0, query);
  return address.includes("://") || (offset === 0 && word.startsWith("/")) ? `${address}?…` : word;
}

/** Masks what looks like a credential in a text that somebody else wrote. It finds the usual forms, not all. */
export function maskCredentials(text: string): string {
  const withoutQueries = text.replace(/[^\s"']+/g, maskQuery);
  return CREDENTIAL_FORMS.reduce((masked, [form, by]) => masked.replace(form, by), withoutQueries);
}

/**
 * Credentials as headers and cookies hold them. They are masked in every text of the log. One that was cut before
 * keeps the sign for it, the last character.
 */
const LOGGED_FORMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\bUser\s+[^,\s]{8,},\s*Organization\s+(?:(?!…$)[^,\s]){8,}/g, `User ${REDACTED}, Organization ${REDACTED}`],
  [/\b(JSESSIONID|__VCAP_ID__|SAP_SESSIONID_[A-Z0-9_]+)=(?:(?!…$)[^;\s"])+/g, `$1=${REDACTED}`],
];

/** No line of the log shows more of a text, and the patterns take memory for each of its characters. */
const MAX_LOGGED = 20_000;

/** What a cut at that length leaves of a credential can be too little for the patterns above. */
const UNFINISHED = /\b(Bearer|Basic|User)\s+(?:\S+\s+){0,2}\S*$/i;

export const cutText = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** A text for the log. Its credentials are masked before it is cut, because no pattern finds a part of one. */
export function loggedText(text: string, max = MAX_LOGGED): string {
  const isLong = text.length > MAX_LOGGED;
  const start = isLong ? text.slice(0, MAX_LOGGED).replace(UNFINISHED, `$1 ${REDACTED}`) : text;
  const masked = LOGGED_FORMS.reduce((out, [form, by]) => out.replace(form, by), start);
  return isLong || masked.length > max ? `${masked.slice(0, max)}…` : masked;
}

const shortTarget = (value: unknown) => (typeof value === "string" ? loggedText(value, 200) : value);

/** Target identifiers for `audit` events: primitive identifiers only, never payloads or secrets. */
export function auditTargets(args: Readonly<Record<string, unknown>>, dispatchField?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === dispatchField || PAYLOAD_KEYS.test(key) || isSensitiveKey(key)) continue;
    if (["string", "number", "boolean"].includes(typeof value)) out[key] = shortTarget(value);
    else if (Array.isArray(value) && value.every((v) => typeof v === "string" || typeof v === "number"))
      out[key] = value.slice(0, 10).map(shortTarget);
  }
  return out;
}

/** Truncates text to `max` characters, marking the cut. */
export function truncateText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [truncated ${text.length - max} characters]`;
}
