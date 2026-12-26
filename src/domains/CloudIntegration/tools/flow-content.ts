/**
 * src/domains/CloudIntegration/tools/flow-content.ts
 *
 * Reads an integration flow as SAP exports it (docs/adr/0019): the hash of its content, and its sender and
 * receiver channels. SAP publishes no schema of a channel's properties. The names here were found in the
 * flows that SAP publishes itself: https://github.com/SAP/apibusinesshub-integration-recipes
 *
 * A property that isn't in these lists is never shown, because an adapter by somebody else can keep a
 * password under any name.
 */

import { contentHash } from "../../../core/content-hash.js";
import { maskCredentials, REDACTED } from "../../../core/redaction.js";
import { readXml, XmlError, type XmlElement } from "../../../core/xml.js";
import { readZip, ZipError, type ZipFile } from "../../../core/zip.js";
import { compact } from "./diagnostics-support.js";

/** Of the archive as SAP sends it. */
export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const ARCHIVE_LIMITS = { maxFiles: 2_000, maxBytes: 100 * 1024 * 1024 };
const MODEL_LIMITS = { maxDepth: 64, maxElements: 200_000 };
const MAX_MODEL_BYTES = 10 * 1024 * 1024;
const MAX_VALUE = 500;
/** More of a value isn't looked at. Whoever builds a flow decides how long and how many the values are. */
const MAX_READ = 2_000;
/** What a cut leaves of a credential can be too little for the patterns, so this much in front of one isn't shown. */
const NEAR_CUT = 1_000;
const MAX_CHANNELS = 500;

const MODEL = /^src\/main\/resources\/scenarioflows\/integrationflow\/[^/]+\.iflw$/;

// ---------------------------------------------------------------------------
// Externalized parameters
// ---------------------------------------------------------------------------

export interface Parameter {
  readonly name: string;
  readonly value: string;
  readonly type?: unknown;
  /** Something in the value was replaced. */
  readonly masked: boolean;
}

/** Not "private key": in a flow that is the alias of an entry in the keystore. */
const SECRET_NAME = /passw|passphrase|pwd|secret|token|(?:api|access|account|auth|shared|subscription)_?key/;
/** What ends like this names something next to the secret: the alias of a credential, the address of a token service. */
const NAMES_NO_SECRET = /(?:alias|name|url|uri|endpoint|type)$/;

/** Everybody names parameters as they like, so this errs on the side of masking. */
export function namesSecret(name: string): boolean {
  const plain = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/_+$/, "");
  return SECRET_NAME.test(plain) && !NAMES_NO_SECRET.test(plain);
}

const masked = (text: string) => maskCredentials(text.slice(0, MAX_READ));

function shown(text: string): string {
  const safe = masked(text);
  const safeEnd = text.length > MAX_READ ? Math.max(0, safe.length - NEAR_CUT) : safe.length;
  const end = Math.min(MAX_VALUE, safeEnd);
  return end < safe.length ? `${safe.slice(0, end)}… [truncated]` : safe;
}

export function describeParameter(row: Readonly<Record<string, unknown>>): Parameter | undefined {
  const { ParameterKey: name, ParameterValue: raw, DataType: type } = row;
  if (typeof name !== "string" || !name) return undefined;
  const value = typeof raw === "string" ? raw : "";
  if (value && namesSecret(name)) return { name, value: REDACTED, type, masked: true };
  return { name, value: shown(value), type, masked: masked(value) !== value.slice(0, MAX_READ) };
}

/**
 * Puts in the values of `{{parameter}}`. One without a value, or that SAP didn't give, stays as it is. The rest of a
 * long text is left out, once there is more than anybody reads.
 */
function resolve(text: string, parameters: ReadonlyMap<string, string>): string {
  let out = "";
  for (const [part, name] of text.matchAll(/\{\{([^{}]{1,500})\}\}|[^{]{1,500}|\{/g)) {
    out += (name && parameters.get(name)?.slice(0, MAX_READ + 1)) || part;
    if (out.length > MAX_READ) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

const SETTINGS = {
  address: ["urlPath", "httpAddressWithoutQuery", "address", "receipientURL", "host", "hostname", "server"],
  path: ["path", "resourcePath"],
  authMethod: ["authenticationMethod", "authentication", "authenticationType", "auth", "senderAuthType"],
  credentialAlias: [
    "credentialName",
    "credential_name",
    "userCredentialAlias",
    "BasicAuthCredentialName",
    "tokenCredential",
  ],
  keyAlias: ["privateKeyAlias", "odataCertAuthPrivateKeyAlias"],
  queue: ["QueueName_inbound", "QueueName_outbound", "queueName", "queue", "destinationName"],
} as const;

/** Names that mean a credential in one adapter, and could mean anything in another. */
const CREDENTIAL_OF: ReadonlyMap<string | undefined, string> = new Map([
  ["HCIOData", "alias"],
  ["Mail", "user"],
]);

export interface Channel {
  readonly direction?: "sender" | "receiver";
  readonly adapter?: string;
  readonly name?: string;
  readonly system?: string;
  readonly address?: string;
  readonly path?: string;
  readonly authMethod?: string;
  readonly credentialAlias?: string;
  readonly keyAlias?: string;
  readonly queue?: string;
}

const childOf = (element: XmlElement, name: string) => element.children.find((child) => child.name === name);

/** The settings of an element, by their name in lower case: adapters spell the same one differently. */
function settingsOf(element: XmlElement): Map<string, string> {
  const settings = new Map<string, string>();
  for (const property of childOf(element, "extensionElements")?.children ?? []) {
    const key = childOf(property, "key")?.text.trim().toLowerCase();
    const value = childOf(property, "value")?.text.trim();
    if (key && value && !settings.has(key)) settings.set(key, value);
  }
  return settings;
}

function channelOf(flow: XmlElement, systems: ReadonlyMap<string, string>, parameters: ReadonlyMap<string, string>) {
  const settings = settingsOf(flow);
  const read = (...names: readonly string[]) => {
    const value = names.map((name) => settings.get(name.toLowerCase())).find(Boolean);
    return value && shown(resolve(value, parameters));
  };
  const direction = settings.get("direction")?.toLowerCase();
  const adapter = settings.get("componenttype");
  const authMethod = read(...SETTINGS.authMethod);
  // A credential that was chosen before authentication was turned off stays in the model.
  const signsIn = authMethod?.toLowerCase() !== "none";
  const ownCredential = CREDENTIAL_OF.get(adapter);
  const { sourceRef = "", targetRef = "" } = flow.attributes;
  return compact({
    direction: direction === "sender" || direction === "receiver" ? direction : undefined,
    adapter: adapter && shown(adapter),
    name: shown(flow.attributes["name"] ?? ""),
    system: systems.get(direction === "sender" ? sourceRef : targetRef),
    address: read(...SETTINGS.address),
    path: read(...SETTINGS.path),
    authMethod,
    credentialAlias: signsIn ? read(...SETTINGS.credentialAlias, ...(ownCredential ? [ownCredential] : [])) : undefined,
    keyAlias: signsIn ? read(...SETTINGS.keyAlias) : undefined,
    queue: read(...SETTINGS.queue),
  }) satisfies Channel;
}

function channelsOf(models: readonly XmlElement[], parameters: ReadonlyMap<string, string>) {
  const parts = models
    .flatMap(({ children }) => children)
    .filter(({ name }) => name === "collaboration")
    .flatMap(({ children }) => children);
  const systems = new Map(
    parts.flatMap(({ name, attributes: { id, name: system } }) =>
      name === "participant" && id && system ? [[id, shown(system)] as const] : [],
    ),
  );
  const flows = parts.filter(({ name }) => name === "messageFlow");
  const channels = flows.slice(0, MAX_CHANNELS).map((flow) => channelOf(flow, systems, parameters));
  const more = flows.length > channels.length;
  return {
    channels,
    notes: more ? [`The flow has ${flows.length} channels. The first ${MAX_CHANNELS} are shown.`] : [],
  };
}

// ---------------------------------------------------------------------------
// The archive
// ---------------------------------------------------------------------------

export interface FlowContent {
  readonly hash?: string;
  readonly channels?: readonly Channel[];
  /** What couldn't be read, and why. */
  readonly notes: readonly string[];
}

function readModel({ content }: ZipFile): XmlElement {
  if (content.length > MAX_MODEL_BYTES) throw new XmlError(`more than ${MAX_MODEL_BYTES} bytes`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw new XmlError("text that isn't UTF-8");
  }
  return readXml(text, MODEL_LIMITS);
}

/** `parameters` are the values that replace `{{name}}` in a channel. */
export async function readFlowContent(archive: Buffer, parameters: ReadonlyMap<string, string>): Promise<FlowContent> {
  let files: ZipFile[];
  try {
    files = await readZip(archive, ARCHIVE_LIMITS);
  } catch (err) {
    if (!(err instanceof ZipError)) throw err;
    return { notes: [`No content hash and no channels: the archive that SAP sent can't be read (${err.message}).`] };
  }
  const hash = contentHash(files);
  const notes = hash ? [] : ["No content hash: a file name in the archive has a control character."];
  const models = files.filter(({ path }) => MODEL.test(path));
  if (models.length === 0) return { hash, notes: [...notes, "No channels: the archive has no model of a flow."] };
  try {
    const { channels, notes: more } = channelsOf(models.map(readModel), parameters);
    return { hash, channels, notes: [...notes, ...more] };
  } catch (err) {
    if (!(err instanceof XmlError)) throw err;
    return { hash, notes: [...notes, `No channels: the model of the flow can't be read (${err.message}).`] };
  }
}
