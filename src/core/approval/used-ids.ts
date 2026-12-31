/**
 * src/core/approval/used-ids.ts
 *
 * IDs that work once (docs/adr/0021, sections 4 and 5). They are kept in the memory of this process until
 * whatever carries them has expired, so another replica doesn't know them.
 */

export interface Reservation {
  /** From now on the ID is used up, whatever happens next. */
  use(): void;
  /** Gives the ID back unless it was used. */
  release(): void;
}

const SWEEP_MS = 60_000;

export class UsedIds {
  /** The time from which on nobody can present the ID any more. */
  private readonly expiry = new Map<string, number>();
  private swept = 0;

  /** Undefined when the ID was used, or when another call holds it. */
  reserve(id: string, expiresAt: number): Reservation | undefined {
    this.sweep();
    if (this.expiry.has(id)) return undefined;
    this.expiry.set(id, expiresAt);
    let open = true;
    return {
      use: () => {
        open = false;
      },
      release: () => {
        if (open) this.expiry.delete(id);
        open = false;
      },
    };
  }

  private sweep(): void {
    const now = Date.now();
    if (now - this.swept < SWEEP_MS) return;
    this.swept = now;
    for (const [id, expiresAt] of this.expiry) if (expiresAt < now) this.expiry.delete(id);
  }
}
