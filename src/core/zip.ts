/**
 * src/core/zip.ts
 *
 * Reads the files of a ZIP archive from memory (docs/adr/0019). The archive is untrusted: every number in
 * it is checked before it is used, and unpacking stops at a limit that is counted, not declared. Nothing is
 * written to disk, so the paths are only names.
 *
 * Read are archives as SAP exports them: files stored or compressed with Deflate, listed in the central
 * directory. Encryption, ZIP64 and archives in several parts are refused.
 * Format: https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 */

import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";

const inflate = promisify(inflateRaw);

export interface ZipLimits {
  readonly maxFiles: number;
  /** Of all files together, unpacked. */
  readonly maxBytes: number;
}

export interface ZipFile {
  readonly path: string;
  readonly content: Buffer;
}

/** The archive is damaged, breaks a limit, or uses something this reader refuses. */
export class ZipError extends Error {
  override readonly name = "ZipError";
}

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_FILE = 0x04034b50;
const END_BYTES = 22;
const ENTRY_BYTES = 46;
const LOCAL_BYTES = 30;
const MAX_COMMENT_BYTES = 0xffff;
const ENCRYPTED = 0x1 | 0x40 | 0x2000;
const STORED = 0;
const DEFLATED = 8;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface Entry {
  readonly path: string;
  readonly method: number;
  readonly checksum: number;
  readonly packedBytes: number;
  readonly bytes: number;
  readonly offset: number;
}

/** The record at the end of the archive says where the directory is. A comment can follow it. */
function findEnd(archive: Buffer): number {
  const first = Math.max(0, archive.length - END_BYTES - MAX_COMMENT_BYTES);
  for (let at = archive.length - END_BYTES; at >= first; at--) {
    if (
      archive.readUInt32LE(at) === END_OF_DIRECTORY &&
      at + END_BYTES + archive.readUInt16LE(at + 20) === archive.length
    )
      return at;
  }
  throw new ZipError("not a ZIP archive");
}

function pathOf(name: Buffer): string {
  try {
    return utf8.decode(name);
  } catch {
    throw new ZipError("a file name isn't UTF-8");
  }
}

function readDirectory(archive: Buffer, { maxFiles }: ZipLimits): Entry[] {
  const end = findEnd(archive);
  const count = archive.readUInt16LE(end + 10);
  const start = archive.readUInt32LE(end + 16);
  // 0xffff and 0xffffffff announce ZIP64.
  if (archive.readUInt16LE(end + 4) !== 0 || archive.readUInt16LE(end + 8) !== count || count === 0xffff) {
    throw new ZipError("an archive in several parts, or ZIP64");
  }
  if (count > maxFiles) throw new ZipError(`more than ${maxFiles} files`);

  const entries: Entry[] = [];
  const paths = new Set<string>();
  let at = start;
  for (let n = 0; n < count; n++) {
    if (at + ENTRY_BYTES > end || archive.readUInt32LE(at) !== DIRECTORY_ENTRY) throw new ZipError("damaged directory");
    const nameEnd = at + ENTRY_BYTES + archive.readUInt16LE(at + 28);
    const next = nameEnd + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    if (next > end) throw new ZipError("damaged directory");
    if (archive.readUInt16LE(at + 8) & ENCRYPTED) throw new ZipError("an encrypted file");
    const path = pathOf(archive.subarray(at + ENTRY_BYTES, nameEnd));
    if (paths.has(path)) throw new ZipError("two files with the same name");
    paths.add(path);
    // A name that ends with a slash is a directory.
    if (!path.endsWith("/")) {
      entries.push({
        path,
        method: archive.readUInt16LE(at + 10),
        checksum: archive.readUInt32LE(at + 16),
        packedBytes: archive.readUInt32LE(at + 20),
        bytes: archive.readUInt32LE(at + 24),
        offset: archive.readUInt32LE(at + 42),
      });
    }
    at = next;
  }
  return entries;
}

async function unpack(archive: Buffer, entry: Entry): Promise<Buffer> {
  const { offset, packedBytes, method } = entry;
  if (offset + LOCAL_BYTES > archive.length || archive.readUInt32LE(offset) !== LOCAL_FILE) {
    throw new ZipError("damaged file header");
  }
  // The sizes in this header can be missing; those in the directory count.
  const start = offset + LOCAL_BYTES + archive.readUInt16LE(offset + 26) + archive.readUInt16LE(offset + 28);
  if (start + packedBytes > archive.length) throw new ZipError("a file that ends after the archive");
  const packed = archive.subarray(start, start + packedBytes);
  if (method === STORED) return packed;
  if (method !== DEFLATED) throw new ZipError("a compression other than Deflate");
  try {
    // At least 1: a limit of 0 would be none.
    return await inflate(packed, { maxOutputLength: Math.max(1, entry.bytes) });
  } catch {
    throw new ZipError("a file that can't be unpacked to the size it declares");
  }
}

/** Every file of the archive, in the order of its directory. */
export async function readZip(archive: Buffer, limits: ZipLimits): Promise<ZipFile[]> {
  const entries = readDirectory(archive, limits);
  if (entries.reduce((sum, { bytes }) => sum + bytes, 0) > limits.maxBytes) {
    throw new ZipError(`more than ${limits.maxBytes} bytes unpacked`);
  }
  const files: ZipFile[] = [];
  for (const entry of entries) {
    const content = await unpack(archive, entry);
    if (content.length !== entry.bytes || crc32(content) !== entry.checksum) throw new ZipError("a wrong checksum");
    files.push({ path: entry.path, content });
  }
  return files;
}
