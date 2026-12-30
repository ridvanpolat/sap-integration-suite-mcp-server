/**
 * src/domains/CloudIntegration/tools/file-changes.ts
 *
 * The files of an artifact by name, size and hash, and what differs between two states of them.
 */

import { fileHash } from "../../../core/content-hash.js";
import type { ZipFile } from "../../../core/zip.js";
import { hiddenBecause } from "./artifact-files.js";

export interface FileFacts {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly readable: boolean;
}

export const FILE_CHANGES = ["added", "removed", "changed"] as const;

/** The same file in both states, or in one of them. */
export interface FileChange {
  readonly path: string;
  readonly change: (typeof FILE_CHANGES)[number];
  readonly file?: FileFacts | undefined;
  readonly other?: FileFacts | undefined;
}

const byPath = (a: { readonly path: string }, b: { readonly path: string }) => (a.path < b.path ? -1 : 1);

/** Small enough to be kept, so that two archives needn't be in memory at once. */
export const factsOf = (files: readonly ZipFile[]): FileFacts[] =>
  files
    .map((file) => ({
      path: file.path,
      bytes: file.content.length,
      sha256: fileHash(file),
      readable: hiddenBecause(file) === undefined,
    }))
    .sort(byPath);

/** added: only `files` has it. removed: only `others` has it. */
export function changesOf(files: readonly FileFacts[], others: readonly FileFacts[]): FileChange[] {
  const before = new Map(others.map((file) => [file.path, file]));
  const own = new Set(files.map(({ path }) => path));
  return [
    ...files.flatMap((file): FileChange[] => {
      const { path } = file;
      const other = before.get(path);
      if (!other) return [{ path, change: "added", file }];
      return other.sha256 === file.sha256 ? [] : [{ path, change: "changed", file, other }];
    }),
    ...others
      .filter(({ path }) => !own.has(path))
      .map((other): FileChange => ({ path: other.path, change: "removed", other })),
  ].sort(byPath);
}
