/**
 * src/core/credentials/source.ts
 *
 * Secrets that can change while the server runs (docs/adr/0020). A file that can't be used stops the
 * start; once the server runs, the last good values stay in use instead. Messages name the variable that
 * holds the path, never the path or the content.
 */

import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { Bulkhead, raceSignal } from "../http/resilience.js";

export interface CredentialSource<T> {
  /** The last good values: the same object for as long as they are the same. */
  readonly current: T;
  /** Reads the files again, or with `ifChanged` only those that were written since. Never rejects. */
  refresh(options?: { readonly ifChanged?: boolean }): Promise<void>;
}

/** Values that come from the environment and stay as they are. */
export const fixedSource = <T>(current: T): CredentialSource<T> => ({ current, refresh: () => Promise.resolve() });

/** Paths by the name of the variable that holds them. */
export type FilePaths = ReadonlyMap<string, string>;
export type FileTexts = ReadonlyMap<string, string>;

/** `failing` ends with `replaced`, or with `working` when the files hold the old values again. */
export type CredentialEvent = "replaced" | "failing" | "working";
export type CredentialReport = (event: CredentialEvent, message?: string) => void;

export class CredentialFileError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.join("; "));
    this.name = "CredentialFileError";
  }
}

/** A network drive can hang. A request for a token doesn't wait longer than this for the files. */
const READ_TIMEOUT_MS = 5_000;

/**
 * Node reads files and looks up host names with four threads, and one that waits for a drive that hangs is
 * gone until the drive answers. So at most two of them read credentials, whatever the number of services.
 */
const MAX_READS = 2;
const reads = new Bulkhead(MAX_READS, Infinity);
/** Reads that nobody waits for any more, and that still have a thread. */
let hanging = 0;

const READ_ERRORS: Readonly<Record<string, string>> = {
  ENOENT: "there is no such file",
  ENOTDIR: "there is no such file",
  EACCES: "this user may not read the file",
  EPERM: "this user may not read the file",
  EISDIR: "it is a directory",
};

function unreadable(variable: string, error: unknown): CredentialFileError {
  const code = error instanceof Error && "code" in error ? String(error.code) : "unknown error";
  return new CredentialFileError([`${variable}: ${READ_ERRORS[code] ?? `the file can't be read (${code})`}`]);
}

function decode(variable: string, bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CredentialFileError([`${variable}: the file isn't text in UTF-8`]);
  }
  text = text.replace(/[\r\n]+$/, "");
  if (text.trim() === "") throw new CredentialFileError([`${variable}: the file is empty`]);
  return text;
}

/** The text of a file that holds one secret on one line. */
export function singleLine(texts: FileTexts, variable: string): string | undefined {
  const text = texts.get(variable);
  if (text !== undefined && /\p{Cc}/u.test(text)) {
    throw new CredentialFileError([`${variable}: the file has more than one line, or control characters`]);
  }
  return text;
}

function readNow(paths: FilePaths): FileTexts {
  const texts = new Map<string, string>();
  const problems: string[] = [];
  for (const [variable, path] of paths) {
    try {
      let bytes: Uint8Array;
      try {
        bytes = readFileSync(path);
      } catch (error) {
        throw unreadable(variable, error);
      }
      texts.set(variable, decode(variable, bytes));
    } catch (error) {
      if (!(error instanceof CredentialFileError)) throw error;
      problems.push(...error.problems);
    }
  }
  if (problems.length > 0) throw new CredentialFileError(problems);
  return texts;
}

/** One file after the other, so that this never takes more than one thread. */
async function readLater(paths: FilePaths): Promise<FileTexts> {
  const texts = new Map<string, string>();
  for (const [variable, path] of paths) {
    const bytes = await readFile(path).catch((error: unknown) => Promise.reject(unreadable(variable, error)));
    texts.set(variable, decode(variable, bytes));
  }
  return texts;
}

/** Changes whenever one of the files is written or replaced, also through a symbolic link. */
async function versionOf(paths: FilePaths): Promise<string> {
  const versions: string[] = [];
  for (const [variable, path] of paths) {
    const found = await stat(path).catch((error: unknown) => Promise.reject(unreadable(variable, error)));
    versions.push([found.ino, found.size, found.mtimeMs, found.ctimeMs].join(":"));
  }
  return versions.join();
}

export interface FileSourceOptions {
  readonly report?: CredentialReport;
  readonly timeoutMs?: number;
}

export class FileSource<T> implements CredentialSource<T> {
  private values: T;
  private texts: FileTexts;
  private version?: string;
  private failing = false;
  private reading?: Promise<void>;
  /** The last read still hangs, although nobody waits for it any more. */
  private hangs = false;

  /** `parse` gets the values in use as well, once there are any. Throws a CredentialFileError when a file can't be used. */
  constructor(
    private readonly paths: FilePaths,
    private readonly parse: (texts: FileTexts, current?: T) => T,
    private readonly options: FileSourceOptions = {},
  ) {
    this.texts = readNow(paths);
    this.values = parse(this.texts);
  }

  get current(): T {
    return this.values;
  }

  refresh({ ifChanged = false } = {}): Promise<void> {
    if (this.hangs || hanging >= MAX_READS) {
      this.fail();
      return Promise.resolve();
    }
    this.reading ??= this.read(ifChanged).finally(() => {
      this.reading = undefined;
    });
    return this.reading;
  }

  private async read(ifChanged: boolean): Promise<void> {
    const deadline = AbortSignal.timeout(this.options.timeoutMs ?? READ_TIMEOUT_MS);
    const loading = this.load(ifChanged, deadline);
    try {
      const { version, texts = this.texts } = await raceSignal(loading, deadline);
      const replaced = [...texts].some(([variable, text]) => text !== this.texts.get(variable));
      if (replaced) {
        this.values = this.parse(texts, this.values);
        this.texts = texts;
      }
      this.version = version;
      if (replaced || this.failing) this.options.report?.(replaced ? "replaced" : "working");
      this.failing = false;
    } catch (error) {
      if (deadline.aborted) this.giveUp(loading);
      else this.fail(error instanceof CredentialFileError ? error.message : "the files can't be used");
    }
  }

  /** `texts` is missing when the files haven't changed. */
  private async load(ifChanged: boolean, deadline: AbortSignal): Promise<{ version?: string; texts?: FileTexts }> {
    const release = await reads.acquire(deadline);
    try {
      // The version is read first: a file that is written in between is read again next time.
      const version = ifChanged ? await versionOf(this.paths) : undefined;
      if (ifChanged && version === this.version) return { version };
      return { version, texts: await readLater(this.paths) };
    } finally {
      release();
    }
  }

  /** Until the read ends after all, no other one is started. */
  private giveUp(loading: Promise<unknown>): void {
    this.hangs = true;
    hanging++;
    const ended = () => {
      this.hangs = false;
      hanging--;
    };
    loading.then(ended, ended);
    this.fail();
  }

  private fail(reason = `${[...this.paths.keys()].join(", ")}: the files can't be read in time`): void {
    if (!this.failing) this.options.report?.("failing", reason);
    this.failing = true;
  }
}
