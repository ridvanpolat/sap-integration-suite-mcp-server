/**
 * src/core/agent-audit/output.ts
 *
 * Where audit records go (docs/adr/0017, section 6): a file, or stderr. An output takes whole lines in
 * their order and says how many of them it has handed over.
 */

import { constants } from "node:fs";
import { access, lstat, open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface Handover {
  /** Lines, counted from the first, that the operating system has completely. */
  readonly complete: number;
  /** They are on the disk too, if that was asked for. */
  readonly flushed: boolean;
  readonly error?: unknown;
}

export interface AuditOutput {
  /** Rejects when the output can't be used. */
  open(): Promise<void>;
  /** Hands over lines, each with its line break. Reports a failure instead of rejecting. */
  write(lines: readonly string[], flush: boolean): Promise<Handover>;
  close(): Promise<void>;
}

const LINE_BREAK = 0x0a;

/** Reading is for the last character only. Windows doesn't know O_NOFOLLOW; there `lstat` alone finds a link. */
const FLAGS = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);

/** What is at the path; undefined for nothing. Rejects for anything but a regular file. */
async function regularFileAt(path: string) {
  const found = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (found && !found.isFile()) throw new Error(`${path} is not a regular file`);
  return found;
}

/**
 * Brings the name of a new file to the disk. A power failure could take the whole file otherwise, whatever
 * was flushed in it. Not every system can do that (Windows can't), so a failure is no error.
 */
async function flushDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY).catch(() => undefined);
  await directory?.sync().catch(() => undefined);
  await directory?.close();
}

interface OpenFile {
  readonly handle: FileHandle;
  readonly dev: bigint;
  readonly ino: bigint;
  /** Its size when it was last seen without a line break at its end. */
  unfinishedAt?: bigint;
}

/** Linux can hold a writer back for 200 ms between two parts of what it writes. */
const STILL_WRITING_MS = 250;

/**
 * Whether the last line has no end because a full disk or a crash cut it off. It can be another server's
 * line, and what another server is writing shows in parts for a moment. So a line is cut off only if it
 * stays as it is.
 */
async function endsWithinLine(file: OpenFile, size: bigint): Promise<boolean> {
  const last = Buffer.alloc(1);
  for (let now = size; now > 0n; now = (await file.handle.stat({ bigint: true })).size) {
    await file.handle.read(last, 0, 1, Number(now) - 1);
    if (last[0] === LINE_BREAK) return false;
    if (now === file.unfinishedAt) return true;
    file.unfinishedAt = now;
    await sleep(STILL_WRITING_MS);
  }
  return false;
}

class AuditFile implements AuditOutput {
  private file?: OpenFile;

  constructor(private readonly path: string) {}

  async open(): Promise<void> {
    await this.current();
  }

  async write(lines: readonly string[], flush: boolean): Promise<Handover> {
    let written = 0;
    let end = 0;
    let handedOver = false;
    const complete = () =>
      lines.filter((line) => {
        end += Buffer.byteLength(line, "utf8");
        return end <= written;
      }).length;
    try {
      const { file, size } = await this.current();
      const { handle } = file;
      const start = (await endsWithinLine(file, size)) ? "\n" : "";
      end = start.length;
      const data = Buffer.from(`${start}${lines.join("")}`, "utf8");
      while (written < data.length) {
        const { bytesWritten } = await handle.write(data, written);
        if (bytesWritten === 0) throw new Error("The file takes no more data");
        written += bytesWritten;
      }
      handedOver = true;
      if (flush) await handle.sync();
      return { complete: lines.length, flushed: true };
    } catch (error) {
      // After a failed flush the system may forget what it couldn't write, so the file is opened anew.
      if (handedOver) await this.close();
      return { complete: complete(), flushed: false, error };
    }
  }

  async close(): Promise<void> {
    const { handle } = this.file ?? {};
    this.file = undefined;
    await handle?.close().catch(() => undefined);
  }

  /** The open file and its size. Opens it at first, and again once the path leads elsewhere, as after a rotation. */
  private async current(): Promise<{ readonly file: OpenFile; readonly size: bigint }> {
    const found = await regularFileAt(this.path);
    if (found && this.file?.ino === found.ino && this.file.dev === found.dev) {
      return { file: this.file, size: found.size };
    }
    await this.close();
    const handle = await open(this.path, FLAGS, 0o600);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) throw new Error(`${this.path} is not a regular file`);
      await flushDirectory(dirname(this.path));
      this.file = { handle, dev: opened.dev, ino: opened.ino };
      return { file: this.file, size: opened.size };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
}

const ignored = () => undefined;

class AuditStderr implements AuditOutput {
  open(): Promise<void> {
    // The write itself reports a closed pipe. Without a listener the event would end the process as well.
    if (!process.stderr.listeners("error").includes(ignored)) process.stderr.on("error", ignored);
    return Promise.resolve();
  }

  write(lines: readonly string[]): Promise<Handover> {
    return new Promise((resolve) => {
      process.stderr.write(lines.join(""), (error) =>
        resolve(error ? { complete: 0, flushed: false, error } : { complete: lines.length, flushed: true }),
      );
    });
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** The output that MCP_AUDIT_OUTPUT names: "stderr" or the path of a file. */
export function auditOutput(target: string): AuditOutput {
  return target === "stderr" ? new AuditStderr() : new AuditFile(target);
}

/** Rejects when the server could not write to the output (`--check`). Creates and writes nothing. */
export async function assertWritable(target: string): Promise<void> {
  if (target === "stderr") return;
  if (await regularFileAt(target)) await access(target, constants.R_OK | constants.W_OK);
  else await access(dirname(target), constants.W_OK | constants.X_OK);
}
