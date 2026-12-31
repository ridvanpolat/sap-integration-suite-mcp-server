/**
 * tests/core/credential-reads.test.ts
 *
 * How often the server reads its credential files (docs/adr/0020, section 3), and how it ends while a read
 * hangs. The files are read as usual; only the reads are counted.
 */

import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type * as Files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FileSource } from "../../src/core/credentials/source.js";
import { installShutdown } from "../../src/transports/lifecycle.js";

const drive = vi.hoisted(() => ({
  reads: 0,
  /** Runs before a read. A promise that never resolves is a drive that hangs. */
  before: (): Promise<void> | void => undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof Files>();
  const readFile = async (path: string) => {
    drive.reads++;
    await drive.before();
    return real.readFile(path);
  };
  return { ...real, readFile };
});

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "credential-reads-"));
});
afterAll(() => rmSync(folder, { recursive: true }));
beforeEach(() => {
  drive.reads = 0;
  drive.before = () => undefined;
});

const at = (name: string) => join(folder, name);
/** Another file in the place of the old one, as Kubernetes does it. */
const replace = (name: string, content: string) => {
  writeFileSync(at(`${name}.new`), content);
  renameSync(at(`${name}.new`), at(name));
};
const open = (...names: string[]) => {
  for (const name of names) replace(name, "first");
  return new FileSource(new Map(names.map((name) => [name, at(name)])), (texts) => [...texts.values()].join());
};

describe("a file with a secret", () => {
  it("is read again only when it was written, where every request asks for it", async () => {
    const source = open("secret");
    await source.refresh({ ifChanged: true });
    const { reads } = drive;
    for (let i = 0; i < 3; i++) await source.refresh({ ifChanged: true });
    expect(drive.reads).toBe(reads);
    replace("secret", "second");
    await source.refresh({ ifChanged: true });
    expect([drive.reads, source.current]).toEqual([reads + 1, "second"]);
    await source.refresh();
    expect(drive.reads).toBe(reads + 2);
  });

  it("is read twice when it is swapped meanwhile, and not a third time", async () => {
    const source = open("id", "key");
    let swapped = false;
    drive.before = () => {
      if (swapped) return;
      swapped = true;
      for (const name of ["id", "key"]) replace(name, "second");
    };
    await source.refresh();
    expect([drive.reads, source.current]).toEqual([4, "second,second"]);
    await source.refresh({ ifChanged: true });
    expect(drive.reads).toBe(4);
  });
});

describe("a process that has to end", () => {
  const signals = ["SIGINT", "SIGTERM"] as const;
  const before = new Map(signals.map((signal) => [signal, process.listeners(signal)]));
  afterEach(() => {
    for (const signal of signals) {
      for (const listener of process.listeners(signal)) {
        if (!before.get(signal)?.includes(listener)) process.removeListener(signal, listener);
      }
    }
  });
  /** Notes how the process would end. */
  const watch = () => {
    const ends: unknown[] = [];
    vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      ends.push(signal);
      return true;
    });
    vi.spyOn(process, "exit").mockImplementation((code) => ends.push(code) as never);
    return ends;
  };

  it("waits for a file that is read at that moment", async () => {
    const source = open("secret");
    const ends = watch();
    drive.before = () => new Promise((resolve) => setTimeout(resolve, 100));
    const reading = source.refresh();
    await vi.waitFor(() => expect(drive.reads).toBeGreaterThan(0));
    installShutdown("tests", { graceMs: 1_000, auditOutput: undefined }, () => Promise.resolve())("a test");
    await vi.waitFor(() => expect(ends).toEqual([0]));
    await reading;
  });

  it.each([
    ["when its shutdown is done", () => Promise.resolve(), 0],
    ["when its shutdown takes too long", () => new Promise<void>(() => undefined), 1],
  ])("does so with its exit code %s, and with a signal if a read hangs", async (_when, shutdown, code) => {
    const source = open("secret");
    const ends = watch();
    installShutdown("tests", { graceMs: 20, auditOutput: undefined }, shutdown)("a test");
    await vi.waitFor(() => expect(ends).toEqual([code]));

    let answer = () => undefined as void;
    drive.before = () => new Promise((resolve) => (answer = resolve));
    const reading = source.refresh();
    await vi.waitFor(() => expect(drive.reads).toBeGreaterThan(0));
    installShutdown("tests", { graceMs: 20, auditOutput: undefined }, shutdown)("a test");
    await vi.waitFor(() => expect(ends).toEqual([code, "SIGKILL", code]), { timeout: 3_000 });
    answer();
    await reading;
  });
});
