/**
 * src/core/agent-audit/stream.ts
 *
 * The audit records of one process in their order (docs/adr/0017, sections 6 and 7). Every record gets
 * the next number, also one that is lost, so that a reader sees the gap. Records that wait are written
 * together, and share one flush.
 */

import { randomUUID } from "node:crypto";
import type { AuditOutput } from "./output.js";

/** A write that takes longer has failed. */
const WRITE_DEADLINE_MS = 5_000;
/** Records that wait for the output. More of them are lost, instead of filling the memory. */
const MAX_WAITING = 10_000;

/** What the stream tells the server about itself. */
export interface StreamReport {
  record(result: "written" | "lost"): void;
  /** The output has failed, or works again after `lost` records. Told once each. */
  state(state: "failing" | "working", details: { readonly lost: number; readonly error?: unknown }): void;
}

interface Waiting {
  readonly line: string;
  readonly flush: boolean;
  /** Counts for the first call only. */
  settle(written: boolean): void;
}

export class AuditStream {
  /** New for every process. */
  readonly instanceId = randomUUID();
  private seq = 0;
  private waiting: Waiting[] = [];
  private writing = false;
  /** The output still works on something that has missed its deadline. */
  private stuck = false;
  private lost = 0;
  private failed = false;

  constructor(
    private readonly output: AuditOutput,
    private readonly report: StreamReport,
    /** Fields that every record starts and goes on with. */
    private readonly head: { readonly schema: string; readonly common: object },
  ) {}

  /** False from a loss until the next record that is written. */
  get works(): boolean {
    return !this.failed;
  }

  open(): Promise<void> {
    return this.output.open();
  }

  /** Numbers a record and writes it. Resolves with whether it was written, and never rejects. */
  add(type: string, fields: object, options: { readonly flush?: boolean } = {}): Promise<boolean> {
    const record = {
      schema: this.head.schema,
      type,
      time: new Date().toISOString(),
      instance_id: this.instanceId,
      seq: ++this.seq,
      ...this.head.common,
      ...fields,
    };
    return new Promise((resolve) => {
      let settled = false;
      const settle = (written: boolean) => {
        if (settled) return;
        settled = true;
        this.report.record(written ? "written" : "lost");
        if (!written) this.lost++;
        resolve(written);
      };
      if (this.stuck || this.waiting.length >= MAX_WAITING) {
        settle(false);
        this.changed(new Error("The audit output is too slow for the records"));
        return;
      }
      this.waiting.push({ line: `${JSON.stringify(record)}\n`, flush: options.flush ?? false, settle });
      if (!this.writing) void this.write();
    });
  }

  close(): Promise<void> {
    return this.output.close();
  }

  private async write(): Promise<void> {
    this.writing = true;
    while (this.waiting.length > 0) await this.writeWaiting();
    this.writing = false;
  }

  /** Writes everything that waits, in one go. */
  private async writeWaiting(): Promise<void> {
    const records = this.waiting.splice(0);
    const deadline = setTimeout(() => {
      // Nothing else is started until the output answers: more writes would only block more threads.
      this.stuck = true;
      for (const record of [...records, ...this.waiting.splice(0)]) record.settle(false);
      this.changed(new Error(`The audit output took longer than ${WRITE_DEADLINE_MS} ms`));
    }, WRITE_DEADLINE_MS);
    const lines = records.map(({ line }) => line);
    const flush = records.some((record) => record.flush);
    const { complete, flushed, error } = await this.output
      .write(lines, flush)
      .catch((error: unknown) => ({ complete: 0, flushed: false, error }));
    clearTimeout(deadline);
    this.stuck = false;
    for (const [index, record] of records.entries()) record.settle(index < complete && (flushed || !record.flush));
    this.changed(error);
  }

  private changed(error: unknown): void {
    const failed = error !== undefined;
    if (failed === this.failed) return;
    this.failed = failed;
    this.report.state(failed ? "failing" : "working", { lost: this.lost, error });
    if (!failed) this.lost = 0;
  }
}
