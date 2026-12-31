/**
 * src/flow-content.ts
 *
 * What the server reads in the archive of an integration flow, for a program that has such an archive at hand
 * (docs/adr/0028). It is the one module of the package that others import. Nothing in it calls SAP or reads a setting.
 *
 * The version of the package covers what this file declares. So the types are written out here, and an inner change that
 * doesn't fit them doesn't compile.
 */

import { namesSecret as isSecret } from "./core/redaction.js";
import { readZip as unzip } from "./core/zip.js";
import {
  readFlowContent as read,
  type FlowContent as ReadContent,
} from "./domains/CloudIntegration/tools/flow-content.js";

export interface ZipLimits {
  readonly maxFiles: number;
  /** Of all files together, unpacked. */
  readonly maxBytes: number;
}

export interface ZipFile {
  readonly path: string;
  readonly content: Buffer;
}

/** Of its settings only those that are known to hold no secret. Which there are depends on the adapter. */
export interface Channel {
  readonly direction?: "sender" | "receiver";
  readonly adapter?: string;
  readonly name?: string;
  /** The participant at the other end. */
  readonly system?: string;
  readonly address?: string;
  readonly path?: string;
  readonly authMethod?: string;
  readonly credentialAlias?: string;
  readonly keyAlias?: string;
  readonly queue?: string;
}

export interface ExceptionSubprocess {
  readonly name: string;
  /** The process whose errors it catches. */
  readonly process: "main" | "local";
  readonly processName: string;
  /** The kinds of its end events, each once. */
  readonly endsWith: ReadonlyArray<"error" | "escalation" | "normal" | "other">;
}

export interface FlowContent {
  /** In the format content-hash/v1 (docs/content-hash.md). */
  readonly hash?: string;
  /** Left out, like the next two, if the model of the flow can't be read. */
  readonly startedBy?: ReadonlyArray<"message" | "timer" | "other">;
  readonly channels?: readonly Channel[];
  readonly exceptionSubprocesses?: readonly ExceptionSubprocess[];
  /** What couldn't be read, and why. */
  readonly notes: readonly string[];
}

type Full<T> =
  T extends ReadonlyArray<infer Item>
    ? ReadonlyArray<Full<Item>>
    : T extends object
      ? { readonly [Key in keyof T]-?: Full<T[Key]> }
      : T;
/** Nearly every field above can be missing, so an assignment alone wouldn't notice that the server lost one. */
type Checked<Content> = Full<Content> extends Full<FlowContent> ? FlowContent : never;

/** The files of a ZIP archive. Fails if the archive is damaged or goes beyond a limit. */
export async function readZip(archive: Buffer, limits: ZipLimits): Promise<ZipFile[]> {
  // Without types a limit can be missing, and nothing is more than that.
  for (const name of ["maxFiles", "maxBytes"] as const) {
    if (!(limits[name] >= 0)) throw new TypeError(`readZip needs a number for ${name}`);
  }
  return unzip(archive, limits);
}

/**
 * What an integration flow is made of, from the ZIP archive that SAP exports. `parameters` are the values of its
 * externalized parameters, which replace `{{name}}` in a channel. For one that may be a secret by its name, that is
 * `[REDACTED]`. An archive that can't be read gives a note.
 */
export async function readFlowContent(archive: Buffer, parameters: ReadonlyMap<string, string>): Promise<FlowContent> {
  const content: Checked<ReadContent> = await read(archive, parameters);
  return content;
}

/** Whether a parameter with this name may hold a secret. Don't pass the value of such a parameter on. */
export function namesSecret(name: string): boolean {
  return isSecret(name);
}
