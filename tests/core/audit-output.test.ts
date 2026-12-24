/**
 * tests/core/audit-output.test.ts
 *
 * Where audit records go (ADR 0017, section 6) and how their stream numbers, groups and loses them
 * (section 7). A file is a real one here. Failures of the disk are played by an output of the test.
 */

import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach, beforeEach, vi, type MockInstance } from "vitest";
import { assertWritable, auditOutput, type AuditOutput, type Handover } from "../../src/core/agent-audit/output.js";
import { AuditStream } from "../../src/core/agent-audit/stream.js";
import { captureStderr } from "../support/capture-stderr.js";

const onWindows = platform() === "win32";
const asRoot = process.getuid?.() === 0;

let folder = "";
let path = "";
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "audit-output-"));
  path = join(folder, "audit.ndjson");
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(folder, { recursive: true, force: true });
});

const linesOf = (file: string) => readFileSync(file, "utf8").split("\n");

/** What all open files have in common, to watch what is done with them. */
async function fileHandles(): Promise<FileHandle> {
  const file = await open(fileURLToPath(import.meta.url));
  await file.close();
  return Object.getPrototypeOf(file) as FileHandle;
}

describe("a file for audit records", () => {
  it("is created for its owner alone, appended to and never emptied", async () => {
    const first = auditOutput(path);
    await first.open();
    expect(await first.write(['{"n":1}\n', '{"n":2}\n'], true)).toEqual({ complete: 2, flushed: true });
    await first.close();

    const second = auditOutput(path);
    await second.open();
    await second.write(['{"n":3}\n'], false);
    await second.close();
    expect(readFileSync(path, "utf8")).toBe('{"n":1}\n{"n":2}\n{"n":3}\n');
    if (!onWindows) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("stays open from one record to the next", async () => {
    // A file is looked at once, when it has been opened.
    const opened = vi.spyOn(await fileHandles(), "stat");
    try {
      const output = auditOutput(path);
      for (const line of ["1\n", "2\n", "3\n"]) await output.write([line], true);
      await output.close();
      expect(opened).toHaveBeenCalledOnce();
    } finally {
      opened.mockRestore();
    }
  });

  describe("brings to the disk", () => {
    const flushed: string[] = [];
    let sync: MockInstance<FileHandle["sync"]>;
    beforeEach(async () => {
      flushed.length = 0;
      const proto = await fileHandles();
      const flush = proto.sync;
      sync = vi.spyOn(proto, "sync").mockImplementation(async function (this: FileHandle) {
        // Windows refuses it for a directory.
        await flush.call(this);
        flushed.push((await this.stat()).isDirectory() ? "directory" : "file");
      });
    });
    afterEach(() => sync.mockRestore());

    it("a record that has to be there, and no other", async () => {
      const output = auditOutput(path);
      await output.open();
      flushed.length = 0;
      await output.write(["1\n"], false);
      expect(flushed).toEqual([]);
      await output.write(["2\n"], true);
      expect(flushed).toEqual(["file"]);
      await output.close();
    });

    it.skipIf(onWindows)("the name of a file that is new to it, before the first record in there counts", async () => {
      const output = auditOutput(path);
      await output.write(["1\n"], true);
      expect(flushed).toEqual(["directory", "file"]);
      renameSync(path, `${path}.1`);
      await output.write(["2\n"], true);
      expect(flushed).toEqual(["directory", "file", "directory", "file"]);
      await output.close();
    });

    it("a record in a file opened anew, after a flush that failed", async () => {
      const output = auditOutput(path);
      await output.write(["1\n"], true);
      const broken = new Error("EIO");
      sync.mockRejectedValueOnce(broken);
      expect(await output.write(["2\n"], true)).toEqual({ complete: 1, flushed: false, error: broken });
      const before = flushed.length;
      expect(await output.write(["3\n"], true)).toEqual({ complete: 1, flushed: true });
      expect(flushed.slice(before)).toEqual(onWindows ? ["file"] : ["directory", "file"]);
      expect(linesOf(path)).toEqual(["1", "2", "3", ""]);
      await output.close();
    });

    it.skipIf(onWindows)("the record alone, where a directory can't be flushed", async () => {
      sync.mockRejectedValueOnce(new Error("EINVAL"));
      const output = auditOutput(path);
      expect(await output.write(["1\n"], true)).toEqual({ complete: 1, flushed: true });
      expect(flushed).toEqual(["file"]);
      await output.close();
    });
  });

  it("starts a new line after one that a crash or a full disk cut off", async () => {
    writeFileSync(path, '{"n":1}\n{"n":2,"cut o');
    const output = auditOutput(path);
    await output.write(['{"n":3}\n'], false);
    await output.write(['{"n":4}\n'], false);
    await output.close();
    expect(linesOf(path)).toEqual(['{"n":1}', '{"n":2,"cut o', '{"n":3}', '{"n":4}', ""]);
  });

  it("starts a new line after one that another server could not finish", async () => {
    const [first, second] = [auditOutput(path), auditOutput(path)];
    await first.write(["1\n"], false);
    await second.write(["2\n"], false);
    appendFileSync(path, '{"n":3,"cut o');
    await first.write(["4\n"], false);
    await second.write(["5\n"], false);
    await Promise.all([first.close(), second.close()]);
    expect(linesOf(path)).toEqual(["1", "2", '{"n":3,"cut o', "4", "5", ""]);
  });

  it("waits for the end of a line that another server is still writing", async () => {
    // What a server writes shows in parts for a moment.
    writeFileSync(path, '{"n":1}\n{"n":2,"half');
    const output = auditOutput(path);
    const written = output.write(['{"n":3}\n'], false);
    for (const part of ["way", " the", 're"}\n']) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      appendFileSync(path, part);
    }
    expect(await written).toEqual({ complete: 1, flushed: true });
    await output.close();
    expect(linesOf(path)).toEqual(['{"n":1}', '{"n":2,"halfway there"}', '{"n":3}', ""]);
  });

  it("waits only once for a line that stays cut off, while the disk is full", async () => {
    writeFileSync(path, '{"n":1}\n{"n":2,"cut o');
    const handles = (await fileHandles()) as { write(data: Buffer, from: number): Promise<object> };
    const writes = vi.spyOn(handles, "write").mockRejectedValue(new Error("ENOSPC"));
    try {
      const output = auditOutput(path);
      expect(await output.write(['{"n":3}\n'], false)).toMatchObject({ complete: 0 });
      const before = performance.now();
      for (let i = 0; i < 5; i++) expect(await output.write(['{"n":4}\n'], false)).toMatchObject({ complete: 0 });
      expect(performance.now() - before).toBeLessThan(200);
      writes.mockRestore();
      expect(await output.write(['{"n":5}\n'], false)).toEqual({ complete: 1, flushed: true });
      await output.close();
      expect(linesOf(path)).toEqual(['{"n":1}', '{"n":2,"cut o', '{"n":5}', ""]);
    } finally {
      writes.mockRestore();
    }
  });

  it("says which lines a full disk still took, and goes on with a new one", async () => {
    const output = auditOutput(path);
    await output.open();
    const full = new Error("ENOSPC");
    const handles = (await fileHandles()) as { write(data: Buffer, from: number, length?: number): Promise<object> };
    const { write } = handles;
    const writes = vi.spyOn(handles, "write");
    // The first line and three characters of the second.
    writes.mockImplementationOnce(function (this: FileHandle, data, from) {
      return write.call(this, data, from, 11);
    });
    writes.mockRejectedValueOnce(full);
    try {
      const lines = ['{"n":1}\n', '{"n":2}\n', '{"n":3}\n'];
      expect(await output.write(lines, false)).toEqual({ complete: 1, flushed: false, error: full });
      expect(await output.write(['{"n":4}\n'], false)).toEqual({ complete: 1, flushed: true });
      expect(linesOf(path)).toEqual(['{"n":1}', '{"n', '{"n":4}', ""]);
    } finally {
      writes.mockRestore();
      await output.close();
    }
  });

  it("follows its path after a rotation, whether or not a new file is there", async () => {
    const output = auditOutput(path);
    await output.write(["1\n"], false);
    renameSync(path, `${path}.1`);
    await output.write(["2\n"], true);
    renameSync(path, `${path}.2`);
    writeFileSync(path, "");
    await output.write(["3\n"], false);
    await output.close();
    expect([`${path}.1`, `${path}.2`, path].map((file) => readFileSync(file, "utf8"))).toEqual(["1\n", "2\n", "3\n"]);
  });

  it("is refused when the path leads to a directory or nowhere", async () => {
    mkdirSync(path);
    await expect(auditOutput(path).open()).rejects.toThrow("is not a regular file");
    await expect(auditOutput(join(folder, "missing", "audit.ndjson")).open()).rejects.toThrow("ENOENT");
    expect(await auditOutput(path).write(["1\n"], true)).toMatchObject({ complete: 0, flushed: false });
  });

  // Creating a symbolic link needs a privilege on Windows that a test user often lacks.
  it.skipIf(onWindows)("is refused when the path is a symbolic link, also one that appears later", async () => {
    const elsewhere = join(folder, "elsewhere");
    writeFileSync(elsewhere, "");
    symlinkSync(elsewhere, path);
    await expect(auditOutput(path).open()).rejects.toThrow("is not a regular file");

    rmSync(path);
    const output = auditOutput(path);
    await output.write(["1\n"], false);
    rmSync(path);
    symlinkSync(elsewhere, path);
    const { complete, error } = await output.write(["2\n"], false);
    expect(complete).toBe(0);
    expect(String(error)).toContain("is not a regular file");
    expect(readFileSync(elsewhere, "utf8")).toBe("");
    await output.close();
  });

  it("is shared by several servers without a mixed line", async () => {
    const servers = [auditOutput(path), auditOutput(path), auditOutput(path)];
    const line = (server: number, n: number) => `${JSON.stringify({ server, n, fill: "x".repeat(700) })}\n`;
    await Promise.all(
      servers.map(async (output, server) => {
        for (let n = 0; n < 100; n++) await output.write([line(server, n)], false);
        await output.close();
      }),
    );
    const records = linesOf(path).slice(0, -1);
    expect(records).toHaveLength(300);
    for (const server of [0, 1, 2]) {
      const own = records.map((text) => JSON.parse(text) as { server: number; n: number });
      expect(own.filter((record) => record.server === server).map(({ n }) => n)).toEqual([...Array(100).keys()]);
    }
  });

  it("can be checked without leaving a trace", async () => {
    await assertWritable("stderr");
    await assertWritable(path);
    expect(readdirSync(folder)).toEqual([]);
    appendFileSync(path, "1\n");
    await assertWritable(path);
    expect(readFileSync(path, "utf8")).toBe("1\n");
    await expect(assertWritable(folder)).rejects.toThrow("is not a regular file");
    await expect(assertWritable(join(folder, "missing", "audit.ndjson"))).rejects.toThrow("ENOENT");
  });

  it.skipIf(onWindows || asRoot)("is refused by the check when this user can't write to it", async () => {
    writeFileSync(path, "", { mode: 0o400 });
    await expect(assertWritable(path)).rejects.toThrow("EACCES");
    chmodSync(folder, 0o500);
    await expect(assertWritable(join(folder, "new.ndjson"))).rejects.toThrow("EACCES");
    chmodSync(folder, 0o700);
  });
});

describe("stderr for audit records", () => {
  it("takes whole lines between those of the log", async () => {
    const captured = captureStderr();
    try {
      const output = auditOutput("stderr");
      await output.open();
      expect(await output.write(['{"n":1}\n', '{"n":2}\n'], true)).toEqual({ complete: 2, flushed: true });
      await output.close();
      expect(captured.lines).toEqual(['{"n":1}', '{"n":2}']);
    } finally {
      captured.restore();
    }
  });

  it("reports a pipe that its reader has closed, and the process goes on", async () => {
    const broken = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const write = vi.spyOn(process.stderr, "write").mockImplementation((...args: unknown[]) => {
      (args.at(-1) as (error: Error) => void)(broken);
      return false;
    });
    try {
      const output = auditOutput("stderr");
      await output.open();
      expect(await output.write(["1\n"], true)).toEqual({ complete: 0, flushed: false, error: broken });
      // The stream also emits the error as an event, and that ends a process without a listener.
      expect(() => process.stderr.emit("error", broken)).not.toThrow();
    } finally {
      write.mockRestore();
    }
  });
});

/** An output whose writes the test answers itself. */
function playedOutput() {
  const writes: Array<{ lines: readonly string[]; flush: boolean; answer: (handover: Handover) => void }> = [];
  const output: AuditOutput = {
    open: () => Promise.resolve(),
    write: (lines, flush) => new Promise((answer) => writes.push({ lines, flush, answer })),
    close: () => Promise.resolve(),
  };
  return { output, writes };
}

function streamOn(output: AuditOutput) {
  const results: string[] = [];
  const states: Array<{ state: string; lost: number; message?: string }> = [];
  const stream = new AuditStream(
    output,
    {
      record: (result) => results.push(result),
      state: (state, { lost, error }) =>
        states.push({ state, lost, ...(error instanceof Error && { message: error.message }) }),
    },
    { schema: "test/v1", common: { product: "test" } },
  );
  return { stream, results, states };
}

const seqOf = (line: string) => (JSON.parse(line) as { seq: number }).seq;
const settled = () => new Promise((resolve) => setImmediate(resolve));

describe("the stream of audit records", () => {
  it("numbers records from 1 and writes those that wait together, in their order", async () => {
    const { output, writes } = playedOutput();
    const { stream, results } = streamOn(output);
    const first = stream.add("a", { x: 1 });
    const others = [stream.add("b", {}), stream.add("c", {}, { flush: true }), stream.add("d", {})];
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]?.lines[0] ?? "")).toEqual({
      schema: "test/v1",
      type: "a",
      time: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) as string,
      instance_id: stream.instanceId,
      seq: 1,
      product: "test",
      x: 1,
    });
    expect(writes[0]?.flush).toBe(false);
    writes[0]?.answer({ complete: 1, flushed: true });
    expect(await first).toBe(true);

    await settled();
    expect(writes).toHaveLength(2);
    expect(writes[1]?.lines.map(seqOf)).toEqual([2, 3, 4]);
    expect(writes[1]?.flush).toBe(true);
    writes[1]?.answer({ complete: 3, flushed: true });
    expect(await Promise.all(others)).toEqual([true, true, true]);
    expect(results).toEqual(["written", "written", "written", "written"]);
  });

  it("loses only the records that the output doesn't have, and says once that it failed and works again", async () => {
    const { output, writes } = playedOutput();
    const { stream, results, states } = streamOn(output);
    const before = stream.add("a", {});
    const batch = [stream.add("b", {}), stream.add("c", {}, { flush: true }), stream.add("d", {})];
    writes[0]?.answer({ complete: 1, flushed: true });
    await before;
    await settled();
    // The disk is full within the third line: the second is handed over, though not on the disk.
    writes[1]?.answer({ complete: 2, flushed: false, error: new Error("ENOSPC") });
    expect(await Promise.all(batch)).toEqual([true, false, false]);
    expect(stream.works).toBe(false);

    const again = stream.add("e", {});
    writes[2]?.answer({ complete: 0, flushed: false, error: new Error("ENOSPC") });
    expect(await again).toBe(false);
    const after = stream.add("f", {});
    await settled();
    writes[3]?.answer({ complete: 1, flushed: true });
    expect(await after).toBe(true);
    expect(stream.works).toBe(true);

    // The numbers of lost records are used up, so a reader sees the gap.
    expect(seqOf(writes[3]?.lines[0] ?? "")).toBe(6);
    expect(results).toEqual(["written", "written", "lost", "lost", "lost", "written"]);
    expect(states).toEqual([
      { state: "failing", lost: 2, message: "ENOSPC" },
      { state: "working", lost: 3 },
    ]);
  });

  it("gives up on a write that hangs, starts no other, and goes on when the output answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { output, writes } = playedOutput();
    const { stream, states } = streamOn(output);
    const hanging = stream.add("a", {}, { flush: true });
    const waiting = stream.add("b", {});
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stream.works).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.all([hanging, waiting])).toEqual([false, false]);
    expect(await stream.add("c", {})).toBe(false);
    expect(writes).toHaveLength(1);
    expect(stream.works).toBe(false);

    writes[0]?.answer({ complete: 1, flushed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.works).toBe(true);
    const after = stream.add("d", {});
    writes[1]?.answer({ complete: 1, flushed: true });
    expect(await after).toBe(true);
    expect(states).toEqual([
      { state: "failing", lost: 2, message: "The audit output took longer than 5000 ms" },
      { state: "working", lost: 3 },
    ]);
  });

  it("keeps a limited number of records waiting", async () => {
    const { output, writes } = playedOutput();
    const { stream, results, states } = streamOn(output);
    const adds = Array.from({ length: 10_002 }, () => stream.add("a", {}));
    expect(await adds.at(-1)).toBe(false);
    expect(results).toEqual(["lost"]);
    expect(states).toMatchObject([{ state: "failing", lost: 1 }]);
    writes[0]?.answer({ complete: 1, flushed: true });
    await settled();
    writes[1]?.answer({ complete: 10_000, flushed: true });
    await Promise.all(adds);
    expect(results.filter((result) => result === "written")).toHaveLength(10_001);
  });

  it("counts an output that throws as one that has nothing", async () => {
    const { stream } = streamOn({
      open: () => Promise.resolve(),
      write: () => Promise.reject(new Error("broken")),
      close: () => Promise.resolve(),
    });
    expect(await stream.add("a", {})).toBe(false);
  });
});
