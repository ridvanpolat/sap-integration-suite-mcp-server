/**
 * tests/support/zip.ts
 *
 * Writes ZIP archives for tests, also damaged ones: any field of an entry can be given a wrong value.
 */

import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
  readonly path: string | Buffer;
  readonly content?: string | Buffer;
  readonly method?: number;
  readonly flags?: number;
  /** Values that the archive declares, in place of the true ones. */
  readonly declares?: { readonly bytes?: number; readonly packedBytes?: number; readonly checksum?: number };
  /** Where the directory says the file is. */
  readonly offset?: number;
}

export interface ZipShape {
  readonly comment?: string;
  /** Number of entries that the end record declares. */
  readonly count?: number;
  readonly disk?: number;
}

export function zipOf(entries: readonly ZipEntry[], { comment = "", count, disk = 0 }: ZipShape = {}): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const { method = 8, flags = 0x0800, declares = {} } = entry;
    const name = Buffer.from(entry.path as string);
    const content = Buffer.from(entry.content ?? "");
    const packed = method === 8 ? deflateRawSync(content) : content;
    const facts = Buffer.alloc(16);
    facts.writeUInt32LE(0x5c21_6d00, 0); // time and date: never read
    facts.writeUInt32LE(declares.checksum ?? crc32(content), 4);
    facts.writeUInt32LE(declares.packedBytes ?? packed.length, 8);
    facts.writeUInt32LE(declares.bytes ?? content.length, 12);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x0403_4b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    facts.copy(local, 10);
    local.writeUInt16LE(name.length, 26);
    files.push(local, name, packed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x0201_4b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    facts.copy(central, 12);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.offset ?? offset, 42);
    directory.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x0605_4b50, 0);
  end.writeUInt16LE(disk, 4);
  end.writeUInt16LE(count ?? entries.length, 8);
  end.writeUInt16LE(count ?? entries.length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([...files, ...directory, end, Buffer.from(comment)]);
}
