/**
 * src/transports/http/session-store.ts
 *
 * Session store abstraction for the HTTP transport (docs/adr/0004). Only an
 * in-memory implementation exists: MCP SDK transports hold live sockets and
 * cannot be serialized, so a shared store could only move routing state. The
 * interface keeps quotas and eviction independent of the storage.
 */

export interface SessionRecord<T> {
  readonly id: string;
  /** Quota key: authenticated subject or client address. */
  readonly owner: string;
  /** Authenticated subject the session is bound to (undefined when unauthenticated). */
  readonly subject?: string;
  readonly value: T;
  /** By `performance.now()`: the system clock can be set. */
  lastActive: number;
  /** Open HTTP responses (an event stream counts as one). */
  openRequests: number;
}

export interface SessionStore<T> {
  get(id: string): SessionRecord<T> | undefined;
  set(record: SessionRecord<T>): void;
  delete(id: string): boolean;
  size(): number;
  countByOwner(owner: string): number;
  values(): IterableIterator<SessionRecord<T>>;
}

export class InMemorySessionStore<T> implements SessionStore<T> {
  private readonly records = new Map<string, SessionRecord<T>>();
  private readonly owners = new Map<string, number>();

  get(id: string): SessionRecord<T> | undefined {
    return this.records.get(id);
  }

  set(record: SessionRecord<T>): void {
    const previous = this.records.get(record.id);
    if (previous) this.decrement(previous.owner);
    this.records.set(record.id, record);
    this.owners.set(record.owner, (this.owners.get(record.owner) ?? 0) + 1);
  }

  delete(id: string): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    this.records.delete(id);
    this.decrement(record.owner);
    return true;
  }

  size(): number {
    return this.records.size;
  }

  countByOwner(owner: string): number {
    return this.owners.get(owner) ?? 0;
  }

  values(): IterableIterator<SessionRecord<T>> {
    return this.records.values();
  }

  private decrement(owner: string): void {
    const count = (this.owners.get(owner) ?? 1) - 1;
    if (count <= 0) this.owners.delete(owner);
    else this.owners.set(owner, count);
  }
}
