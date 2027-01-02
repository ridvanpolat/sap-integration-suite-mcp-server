/**
 * src/core/export-content.ts
 *
 * What the export tool may return, and in which form. Payloads have a switch of their own, and a `$value` that SAP
 * doesn't publish counts as one (docs/adr/0013). Secrets are masked by the names of their fields, and only JSON has those.
 * So while the server masks them, whatever isn't JSON is returned only if it is no data: a payload, a file, or something
 * that holds no secret (docs/adr/0008-output-redaction.md).
 */

import { expandsToProperties, namesExchangeProperties } from "./access.js";
import type { DomainKey } from "./domains.js";
import { isFieldValue, namesIn } from "./http/address.js";
import type { BinaryPayload } from "./http/types.js";
import type { QueryParams } from "./http/url.js";

const setOf = (...names: readonly string[]): ReadonlySet<string> => new Set(names.map((name) => name.toLowerCase()));

/**
 * Entity sets (and navigation properties) whose `$value` is a business payload: message bodies,
 * attachments, traced messages, B2B documents and acknowledgements, stored entries, and log files
 * (trace logs contain message payloads). Reading them needs payload access.
 */
const PAYLOADS = setOf(
  "MessageStoreEntries",
  "MessageStoreEntryAttachments",
  "MessageProcessingLogAttachments",
  "Attachments",
  "TraceMessages",
  "BusinessDocumentPayloads",
  "FunctionalAcknowledgements",
  "TechnicalAcknowledgements",
  "DataStoreEntries",
  "Variables",
  "MessagingMessages",
  "LogFiles",
  "LogFileArchives",
  // Links from another object to one of these. tests/conformance/published-requests.test.ts looks for more of them.
  ...["BusinessDocumentPayload", "FunctionalAcknowledgement", "TechnicalAcknowledgement"],
  ...["SenderFunctionalAcknowledgement", "ReceiverFunctionalAcknowledgement"],
  ...["SenderTechnicalAcknowledgement", "ReceiverTechnicalAcknowledgement"],
  "Entries",
);

/** What else SAP publishes with a `$value`, next to the archives of artifacts. */
const OTHERS = setOf(
  // Files. They are of use only as a whole.
  ...["IntegrationPackages", "Resources", "CustomTagConfigurations", "DesignGuidelineExecutionResults"],
  // Texts and a number. Of a key pair, each of them is the public part.
  ...["ErrorInformation", "Certificate", "ChainResource", "SigningRequest", "Sshkey", "Size"],
);
const ARTIFACT = /^\w+designtimeartifacts$/;

/** The last names of an address, from the end. SAP's are compared in lower case. */
const lastNames = (address: string) =>
  namesIn(address)
    .slice(-3)
    .reverse()
    .map((name) => name.toLowerCase());

/**
 * True when a path (or a pagination link) addresses the `$value` of a payload entity. In doubt it does: OData servers take
 * `Container.Set` for `Set`, and some others leave out an ending such as `.json`.
 */
export function isPayloadPath(pathOrUrl: string): boolean {
  const [last, owner = ""] = lastNames(pathOrUrl);
  return last === "$value" && owner.split(".").some((name) => PAYLOADS.has(name));
}

/**
 * True when what stands at this address is no data, so that it's returned in any form. In doubt it isn't, so this takes the
 * very names of SAP's definitions.
 */
export function isContentPath(pathOrUrl: string): boolean {
  const [last, owner = "", list] = lastNames(pathOrUrl);
  if (last !== "$value") return last === "$count" || last === "$metadata";
  // The binary parameters of a partner are files. Masking leaves them alone in JSON, too.
  const isFileOfPartner = owner === "value" && list === "binaryparameters";
  return PAYLOADS.has(owner) || OTHERS.has(owner) || ARTIFACT.test(owner) || isFileOfPartner;
}

/**
 * Open Connectors has payloads in its JSON. The steps of a formula's run have the bodies that they sent and received. SAP
 * describes a run with its steps and without, so in doubt it has them, also in a list.
 */
const isRunOfFormula = (names: readonly string[]) => names.includes("formulas") && names.includes("executions");

/** Lists of a connector whose entries get their names from people, so that `events` can be one of them. */
const NAMED_BY_PEOPLE = setOf("objects", "transformations", "docs", "configuration");

/** The others are the events of a connector, with the records of the other system. Their number and delivery are none. */
const isEventOfConnector = (names: readonly string[]) =>
  names.some((name, i) => {
    const [list, owner = ""] = [names[i - 2], names[i - 1]];
    const isItsList = owner === "instances" || (list === "instances" && !NAMED_BY_PEOPLE.has(owner));
    return name === "events" && isItsList && !["analytics", "dispositions"].includes(names[i + 1] ?? "");
  });

/** Where SAP traces messages. Elsewhere a queue or an object can have the name of their exchange properties. */
const TRACING: ReadonlySet<DomainKey> = new Set(["cloud-integration", "edge-integration-cell"]);

/** All options of a query. A pagination link has them in its address. */
const queryOf = (address: string, query: QueryParams) =>
  [...address.split("?").slice(1), ...Object.entries(query).map(([name, value]) => `${name}=${value}`)].join("&");

const IS_OFF = "payload access is off on this server (MCP_ALLOW_PAYLOAD_ACCESS=true turns it on).";

/** Why an address isn't read while payload access is off, or undefined if it is. In doubt it isn't. */
export function payloadRefusal(domain: DomainKey, address: string, query: QueryParams = {}): string | undefined {
  if (isPayloadPath(address)) return `This path returns a message or stored payload; ${IS_OFF}`;
  const isOfTrace = namesExchangeProperties(namesIn(address).join()) || expandsToProperties(queryOf(address, query));
  if (TRACING.has(domain) && isOfTrace) {
    return `This returns the exchange properties of a traced message, which can hold its body; ${IS_OFF}`;
  }
  // Some servers leave out an ending such as `.json`.
  const names = namesIn(address).map((name) => name.toLowerCase().replace(/\..*/s, ""));
  if (isRunOfFormula(names)) {
    return `The runs of a formula can have the bodies that its steps sent and received; ${IS_OFF} sap_oc_manage_formula (list_executions, get_execution) shows the runs without them.`;
  }
  if (isEventOfConnector(names)) return `The events of a connector have the records of the other system; ${IS_OFF}`;
  if (lastNames(address)[0] !== "$value" || isContentPath(address)) return undefined;
  return `SAP's definitions have no '/$value' at this path, so it could return a message or a stored payload; ${IS_OFF} Read a single field as JSON, without '/$value' at the end.`;
}

/** Files have control characters right at their start, texts have none. */
// eslint-disable-next-line no-control-regex
const isPlain = (text: string) => !/[\u0000-\u0008\u000e-\u001f]/.test(text);

/** In UTF-16 nearly any bytes are characters. Names, digits and signs make a good part of a text, and not of a file. */
function isUtf16(encoding: "utf-16le" | "utf-16be", bytes: Uint8Array): boolean {
  try {
    // `stream`: the last character may be cut.
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: true });
    return isPlain(text) && text.replace(/[^\s!-~]/g, "").length * 4 >= text.length;
  } catch {
    return false;
  }
}

/** True for an answer in binary form that is data all the same: a single value, JSON or XML. */
export function isDataInBinary({ contentType, base64 }: BinaryPayload, pathOrUrl: string): boolean {
  if (base64 === "") return false;
  if (isFieldValue(pathOrUrl)) return true;
  if (/^\s*text\//i.test(contentType) || /[/+](?:json|xml)\b/i.test(contentType)) return true;
  // SAP can leave the type out, or send a general one. Then the start decides.
  const start = Buffer.from(base64.slice(0, 4096), "base64");
  return isPlain(start.toString("latin1")) || isUtf16("utf-16le", start) || isUtf16("utf-16be", start);
}

/** JSON that came as a text, because SAP gives it another type, as it does for some downloads. */
function jsonInText(text: string): unknown {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * What the names of fields can be read from in a decoded answer, or undefined if there are none. A single value has no
 * name, also if it is JSON itself: a key can be.
 */
export function maskableJson(data: unknown, pathOrUrl: string): unknown {
  if (lastNames(pathOrUrl)[0] === "$value") return undefined;
  return typeof data === "string" ? jsonInText(data) : data;
}

/** JSON that SAP sends as a text stays one. It is written anew, so that nothing in it gets past the masking. */
export const asSent = (sent: unknown, masked: unknown): unknown =>
  typeof sent === "string" && typeof masked !== "string" ? JSON.stringify(masked) : masked;

export const NOT_MASKABLE =
  "This server can't mask secrets in this answer: that takes JSON, in the format 'json'. Ask for the data that way, without '/$value' at the end of the path and without $format. The format 'binary' is for files and payloads. What SAP has in no other form is returned only with MCP_REDACT_SECRETS=false.";
