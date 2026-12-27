/**
 * src/domains/CloudIntegration/tools/artifact-files.ts
 *
 * The files of a saved artifact, from the ZIP archive that SAP exports (docs/adr/0022, section 2). It is the only
 * published way that works for all four types, and one request gets every file.
 * Reads specs/CloudIntegration/IntegrationContent.yaml.
 */

import { sapObject, type Identifier } from "../../../core/agent-audit/identifiers.js";
import type { BinaryPayload, SapClient } from "../../../core/apiClient.js";
import { contentHash } from "../../../core/content-hash.js";
import { ToolInputError } from "../../../core/errors.js";
import { odataKey } from "../../../core/odata.js";
import { readZip, ZipError, type ZipFile } from "../../../core/zip.js";

/** Of the archive as SAP sends it. */
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const ARCHIVE_LIMITS = { maxFiles: 2_000, maxBytes: 100 * 1024 * 1024 };
/** Lines of a file that a call returns, unless the caller asks for more. */
export const LINES_OF_A_PART = 500;
/** Of a file whose text is shown. */
export const MAX_TEXT_BYTES = 1024 * 1024;

export const ARTIFACT_TYPES = ["integration_flow", "script_collection", "message_mapping", "value_mapping"] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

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

/** The archive as SAP sends it. Rejects with SAP's error when it doesn't hand it out. */
export async function downloadArchive(client: SapClient, saved: string): Promise<Buffer> {
  const { data } = await client.request<BinaryPayload>({
    method: "GET",
    path: `${saved}/$value`,
    responseType: "binary",
    maxResponseBytes: MAX_ARCHIVE_BYTES,
  });
  return Buffer.from(data.base64, "base64");
}

export interface ArtifactFiles {
  readonly files: readonly ZipFile[];
  /** Missing when a file name has a control character. */
  readonly hash?: string | undefined;
}

export async function readArtifact(client: SapClient, artifact: SavedArtifact): Promise<ArtifactFiles> {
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

const NUMBER = /^\d{1,9}(?:\.\d{1,9}){0,3}$/;
/** `1.0` and `1.0.0` are the same version. */
const partsOf = (version: string) =>
  version
    .replace(/(?:\.0+)+$/, "")
    .split(".")
    .map(Number)
    .join(".");

/** Whether these are two numbers, and not of the same version. Nobody can tell for a name such as `active`. */
export const areOtherVersions = (one: string, other: string | undefined): boolean =>
  other !== undefined && NUMBER.test(one) && NUMBER.test(other) && partsOf(one) !== partsOf(other);

/** Whether both are the number of the same version. */
export const isSameVersion = (one: string, other: string): boolean =>
  NUMBER.test(one) && NUMBER.test(other) && partsOf(one) === partsOf(other);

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
