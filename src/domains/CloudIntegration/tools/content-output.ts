/**
 * src/domains/CloudIntegration/tools/content-output.ts
 *
 * The structured form of sap_cpi_read_artifact_content (docs/adr/0016 and 0022). People choose the names of files and
 * write what is in them, so both stand in `untrusted`.
 */

import { z } from "zod";
import { CONTENT_HASH } from "../../../core/content-hash.js";
import {
  listOrItemSchema,
  toolOutputSchema,
  untrustedSchema,
  untrustedTexts,
  type DataFor,
} from "../../../core/results.js";
import { ARTIFACT_TYPES, type SavedArtifact } from "./artifact-files.js";

const CHANGES = ["added", "removed", "changed"] as const;

const hashSchema = () => z.string().optional().describe("SHA-256 by the rules of content_hash_format");

const contentSchema = listOrItemSchema(
  z.object({
    change: z
      .enum(CHANGES)
      .optional()
      .describe("From compare. added: only `version` has the file. removed: only `otherVersion` has it"),
    bytes: z.int().optional(),
    sha256: z
      .string()
      .optional()
      .describe("As it goes into the content hash: of a .prop file without the line that says when it was saved"),
    other_bytes: z.int().optional().describe("In `otherVersion`"),
    other_sha256: z.string().optional().describe("In `otherVersion`"),
    readable: z.boolean().optional().describe("The action read shows its text"),
    untrusted: untrustedSchema("path"),
  }),
  z.object({
    bytes: z.int().describe("Of the whole file"),
    sha256: z.string().describe("As the action list shows it"),
    first_line: z.int().describe("Number of the first line in `text`"),
    masked_places: z.int().describe("Secrets that are masked in the whole file. With any, `text` isn't the original"),
    masked_characters: z.int().describe("How many characters of the file these marks stand for"),
    untrusted: untrustedSchema("path", "text"),
  }),
  {
    summary: z.object({
      artifact_type: z.enum(ARTIFACT_TYPES),
      content_hash: hashSchema(),
      content_hash_format: z.literal(CONTENT_HASH).optional(),
      files: z.int().describe("In the artifact"),
      other_content_hash: hashSchema(),
      other_files: z.int().optional().describe("In `otherVersion`"),
      added: z.int().optional(),
      removed: z.int().optional(),
      changed: z.int().optional(),
      notes: z.array(z.string()).optional(),
      // The version of the manifest is the one that the archive names itself.
      untrusted: untrustedSchema(
        "artifact_id",
        "version",
        "manifest_version",
        "other_version",
        "other_manifest_version",
      ),
    }),
  },
);

export const contentOutput = toolOutputSchema(contentSchema);

type ContentData = DataFor<typeof contentSchema>;

export interface FileFacts {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly readable: boolean;
}

/** One version of an artifact. */
export interface VersionFacts {
  readonly version: string;
  /** The one that the archive names itself. */
  readonly named?: string | undefined;
  readonly hash?: string | undefined;
  /** Number of its files. */
  readonly files: number;
}

/** The same file in both versions, or in one of them. */
export interface FileChange {
  readonly path: string;
  readonly change: (typeof CHANGES)[number];
  readonly file?: FileFacts | undefined;
  readonly other?: FileFacts | undefined;
}

export interface FilePart {
  readonly file: FileFacts;
  readonly firstLine: number;
  readonly text: string;
  readonly masked: { readonly places: number; readonly characters: number };
  readonly lines: number;
  readonly returned: number;
}

type Head = Pick<ContentData, "summary">;

function headOf(
  { type, id }: SavedArtifact,
  found: VersionFacts,
  notes: readonly string[],
  other?: { readonly version: VersionFacts; readonly changes: readonly FileChange[] },
): Head {
  const count = (kind: FileChange["change"]) => other?.changes.filter(({ change }) => change === kind).length;
  return {
    summary: {
      artifact_type: type,
      content_hash: found.hash,
      content_hash_format: found.hash ? CONTENT_HASH : undefined,
      files: found.files,
      other_content_hash: other?.version.hash,
      other_files: other?.version.files,
      added: count("added"),
      removed: count("removed"),
      changed: count("changed"),
      notes: notes.length > 0 ? [...notes] : undefined,
      untrusted: untrustedTexts({
        artifact_id: id,
        version: found.version,
        manifest_version: found.named,
        other_version: other?.version.version,
        other_manifest_version: other?.version.named,
      }),
    },
  };
}

/** Some of the entries of a list, and how many it has. */
export interface Listed<T> {
  readonly shown: readonly T[];
  readonly total: number;
  readonly more: boolean;
}

export const listed = (
  artifact: SavedArtifact,
  found: VersionFacts,
  { shown, total, more }: Listed<FileFacts>,
  notes: readonly string[],
): ContentData => ({
  ...headOf(artifact, found, notes),
  items: shown.map(({ path, ...facts }) => ({ ...facts, untrusted: untrustedTexts({ path }) })),
  total,
  truncated: more,
});

export const compared = (
  artifact: SavedArtifact,
  found: VersionFacts,
  other: { readonly version: VersionFacts; readonly changes: readonly FileChange[] },
  { shown, total, more }: Listed<FileChange>,
  notes: readonly string[],
): ContentData => ({
  ...headOf(artifact, found, notes, other),
  items: shown.map(({ path, change, file, other }) => ({
    change,
    bytes: file?.bytes,
    sha256: file?.sha256,
    other_bytes: other?.bytes,
    other_sha256: other?.sha256,
    readable: file?.readable,
    untrusted: untrustedTexts({ path }),
  })),
  total,
  truncated: more,
});

export const shownText = (
  artifact: SavedArtifact,
  found: VersionFacts,
  { file, firstLine, text, masked, lines, returned }: FilePart,
  notes: readonly string[],
): ContentData => ({
  ...headOf(artifact, found, notes),
  item: {
    bytes: file.bytes,
    sha256: file.sha256,
    first_line: firstLine,
    masked_places: masked.places,
    masked_characters: masked.characters,
    untrusted: { path: file.path, text },
  },
  part: { returned, total: lines },
});
