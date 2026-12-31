/**
 * src/domains/CloudIntegration/tools/artifact-files.ts
 *
 * The files of a saved artifact, from the ZIP archive that SAP exports (docs/adr/0022, section 2). It is the only
 * published way that works for all four types, and one request gets every file.
 * Reads specs/CloudIntegration/IntegrationContent.yaml.
 */

import { sapObject, type Identifier } from "../../../core/agent-audit/identifiers.js";
import type { BinaryPayload, SapClient } from "../../../core/apiClient.js";
import { ifThere } from "../../../core/change-plan/state.js";
import { contentHash } from "../../../core/content-hash.js";
import { SapApiError, ToolInputError } from "../../../core/errors.js";
import { odataKey } from "../../../core/odata.js";
import { readZip, ZipError, type ZipFile } from "../../../core/zip.js";

/** Of the archive as SAP sends it. */
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const ARCHIVE_LIMITS = { maxFiles: 2_000, maxBytes: 100 * 1024 * 1024 };
/** Of a file whose text is shown. */
const MAX_TEXT_BYTES = 1024 * 1024;

export const ARTIFACT_TYPES = ["integration_flow", "script_collection", "message_mapping", "value_mapping"] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

/** SAP's name for the current version. */
const CURRENT = "active";
const NUMBER = /^\d{1,9}(?:\.\d{1,9}){0,3}$/;

const COLLECTIONS: Readonly<Record<ArtifactType, string>> = {
  integration_flow: "IntegrationDesigntimeArtifacts",
  script_collection: "ScriptCollectionDesigntimeArtifacts",
  message_mapping: "MessageMappingDesigntimeArtifacts",
  value_mapping: "ValueMappingDesigntimeArtifacts",
};

/** Where an audit record has the ID of an artifact. */
export const artifactName: Identifier = (id, { artifactType }) =>
  artifactType === "integration_flow" ? [sapObject.flow, id] : ["targets.artifact", id];

export interface SavedArtifact {
  readonly type: ArtifactType;
  readonly id: string;
  /** `active`, or the number of a saved version. */
  readonly version: string;
}

export const artifactPath = ({ type, id, version }: SavedArtifact): string =>
  `/api/v1/${COLLECTIONS[type]}${odataKey({ Id: id, Version: version })}`;

/**
 * SAP blocks the download of integration content. It answers 403, as it does without a role, but the reason is another
 * one: "The integration content cannot be downloaded due to security restrictions. For more information and
 * instructions on how to request temporary access, see SAP Note 3869706."
 *   https://me.sap.com/notes/3869706
 */
export class DownloadBlockedError extends ToolInputError {
  constructor(consequence = "") {
    const reason =
      "SAP blocks the download of integration content. It names security restrictions as the reason, not a missing role. SAP Note 3869706 says how to ask for temporary access.";
    super(`${reason} ${consequence}`.trim(), "NOT_AVAILABLE");
  }
}

const isBlocked = (error: unknown) =>
  error instanceof SapApiError &&
  error.status === 403 &&
  `${error.message} ${JSON.stringify(error.responseBody ?? "")}`.includes("3869706");

/** The archive as SAP sends it. Rejects with SAP's error when it doesn't hand it out. */
export async function downloadArchive(client: SapClient, saved: string): Promise<Buffer> {
  try {
    const { data } = await client.request<BinaryPayload>({
      method: "GET",
      path: `${saved}/$value`,
      responseType: "binary",
      maxResponseBytes: MAX_ARCHIVE_BYTES,
    });
    return Buffer.from(data.base64, "base64");
  } catch (error) {
    throw isBlocked(error) ? new DownloadBlockedError() : error;
  }
}

export interface ArtifactFiles {
  readonly files: readonly ZipFile[];
  /** Missing when a file name has a control character. */
  readonly hash?: string | undefined;
}

/** SAP has the artifact, but not in the version that was asked for. */
export class OtherVersionError extends ToolInputError {
  /** @param current SAP's number of the version that it has. Missing when SAP names it with something else. */
  constructor(readonly current: string | undefined) {
    const which = current === undefined ? "" : `, which is ${current}`;
    const text = `SAP has this artifact, but not in the version that was asked for: it hands out the current one only${which}. Leave the version out to get it.`;
    super(text, "NOT_AVAILABLE");
  }
}

export const isNotThere = (error: unknown): boolean => error instanceof SapApiError && error.status === 404;

/**
 * What SAP has in place of a version that isn't there. SAP's definition offers a number "for retrieving the current
 * version", and a tenant has none of the earlier ones. Undefined when SAP has no such artifact, or has this version by
 * now. Rejects when SAP doesn't say which one it has: whether there is such an artifact isn't known then.
 */
export async function otherVersion(client: SapClient, asked: SavedArtifact): Promise<OtherVersionError | undefined> {
  if (asked.version === CURRENT) return undefined;
  const path = artifactPath({ ...asked, version: CURRENT });
  const current = await ifThere(client.get<{ readonly Version?: unknown } | null>(path));
  const number = String(current?.data?.Version);
  if (!current || number === asked.version) return undefined;
  return new OtherVersionError(NUMBER.test(number) ? number : undefined);
}

/** What to tell somebody who reads a version that isn't there. SAP's own answer stays when nobody knows more. */
export async function whyMissing(client: SapClient, asked: SavedArtifact, error: unknown): Promise<unknown> {
  if (!isNotThere(error)) return error;
  return (await otherVersion(client, asked).catch(() => undefined)) ?? error;
}

export async function readArtifact(client: SapClient, artifact: SavedArtifact): Promise<ArtifactFiles> {
  try {
    return await readFiles(client, artifact);
  } catch (error) {
    throw await whyMissing(client, artifact, error);
  }
}

/** Rejects with SAP's own answer when this version isn't there. */
export async function readFiles(client: SapClient, artifact: SavedArtifact): Promise<ArtifactFiles> {
  const archive = await downloadArchive(client, artifactPath(artifact));
  try {
    const files = await readZip(archive, ARCHIVE_LIMITS);
    return { files, hash: contentHash(files) };
  } catch (error) {
    if (!(error instanceof ZipError)) throw error;
    const text = `The archive that SAP sent can't be read (${error.message}).`;
    throw new ToolInputError(text, "UPSTREAM_INVALID_RESPONSE");
  }
}

/** The version that the manifest of an archive names. In a saved version it is the number of that version. */
export function versionIn(files: readonly ZipFile[]): string | undefined {
  const manifest = files.find(({ path }) => path === "META-INF/MANIFEST.MF");
  return /^Bundle-Version:[ \t]*(\S{1,50})(?!\S)/im.exec(manifest ? (textOf(manifest.content) ?? "") : "")?.[1];
}

/** `1.0` and `1.0.0` are the same version. */
const partsOf = (version: string) =>
  version
    .replace(/(?:\.0+)+$/, "")
    .split(".")
    .map(Number)
    .join(".");

/** Whether these are numbers of the same version. Undefined when one is none, such as `active`, which can be any. */
export const isSameVersion = (one: string | undefined, other: string | undefined): boolean | undefined =>
  NUMBER.test(one ?? "") && NUMBER.test(other ?? "") ? partsOf(String(one)) === partsOf(String(other)) : undefined;

export const areOtherVersions = (one: string, other: string | undefined) => isSameVersion(one, other) === false;

/**
 * The types that SAP calls resources, by their usual endings, and JSON and XML files next to them. The parameters of a
 * flow aren't among them, and its model is left out below: a channel can keep a password under any name (docs/adr/0019).
 */
const TEXT = /\.(?:groovy|gsh|js|xslt?|mmap|opmap|xsd|wsdl|edmx|json|xml)$/i;
const MODEL = /(?:^|\/)scenarioflows\//i;

/** Why the text of a file isn't shown; undefined when it is. */
export function hiddenBecause({ path, content }: ZipFile): string | undefined {
  if (MODEL.test(path)) return "the model of a flow can hold a password under any name";
  if (!TEXT.test(path)) return "it is no script, mapping or schema";
  if (content.length > MAX_TEXT_BYTES) return `it has more than ${MAX_TEXT_BYTES} bytes`;
  return textOf(content) === undefined ? "it isn't text in UTF-8" : undefined;
}

/** The text of a file, without the mark for its byte order. Undefined when it isn't text. */
export function textOf(content: Buffer): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}
