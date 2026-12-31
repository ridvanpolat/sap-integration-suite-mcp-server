/**
 * src/core/http/resilience.ts
 *
 * Retry policy (exponential backoff with full jitter, Retry-After), circuit
 * breaker, bulkhead and request rate limiter used by the SAP client (docs/adr/0005).
 */

import { abortError } from "./transport.js";

export interface RetryPolicy {
  /** Total attempts for idempotent requests (1 disables retries). */
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Retry-After values above this are not waited for; the error is returned instead. */
  readonly maxRetryAfterMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 200,
  maxDelayMs: 5_000,
  maxRetryAfterMs: 30_000,
};

/** Statuses that indicate a transient upstream condition. */
export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

/** Full jitter: uniform in [0, min(maxDelay, base * 2^(retry-1))]. `retry` starts at 1. */
export function backoffDelay(retry: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, retry - 1));
  return Math.floor(random() * ceiling);
}

/** Parses Retry-After (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

/** Resolves after `ms`, or rejects when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Waits for `promise` but stops waiting when `signal` aborts (the promise itself keeps running). */
export function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Goes on evenly. The system clock can be set back, and a wait would last until it has caught up. */
const steadyClock = () => performance.now();

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
  /** Consecutive failures that open the circuit; 0 disables the breaker. */
  readonly failureThreshold: number;
  /** Time the circuit stays open before a single trial request is let through. */
  readonly resetMs: number;
  readonly now?: () => number;
  readonly onStateChange?: (state: CircuitState) => void;
}

export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private current: CircuitState = "closed";
  private trialInFlight = false;
  private readonly now: () => number;

  constructor(private readonly options: CircuitBreakerOptions) {
    this.now = options.now ?? steadyClock;
  }

  get state(): CircuitState {
    if (this.current === "open" && this.now() - this.openedAt >= this.options.resetMs) return "half_open";
    return this.current;
  }

  /** Remaining open time in milliseconds (0 when not open). */
  retryInMs(): number {
    return this.current === "open" ? Math.max(0, this.options.resetMs - (this.now() - this.openedAt)) : 0;
  }

  /** True when a request may proceed; in half-open state only one trial at a time. */
  tryAcquire(): boolean {
    if (this.options.failureThreshold <= 0) return true;
    const state = this.state;
    if (state === "closed") return true;
    if (state === "half_open" && !this.trialInFlight) {
      this.trialInFlight = true;
      this.transition("half_open");
      return true;
    }
    return false;
  }

  onSuccess(): void {
    this.failures = 0;
    this.trialInFlight = false;
    if (this.current !== "closed") this.transition("closed");
  }

  onFailure(): void {
    if (this.options.failureThreshold <= 0) return;
    this.trialInFlight = false;
    this.failures++;
    if (this.current === "half_open" || this.failures >= this.options.failureThreshold) {
      this.openedAt = this.now();
      this.transition("open");
    }
  }

  /** A request that neither proves health nor failure (e.g. 4xx) releases a half-open trial. */
  onNeutral(): void {
    if (this.trialInFlight) this.onSuccess();
  }

  private transition(next: CircuitState): void {
    if (this.current === next) return;
    this.current = next;
    this.options.onStateChange?.(next);
  }
}

// ---------------------------------------------------------------------------
// Bulkhead
// ---------------------------------------------------------------------------

/** The bulkhead queue is full. */
export class BulkheadRejectedError extends Error {
  constructor() {
    super("Too many concurrent requests to this SAP service; try again shortly");
    this.name = "BulkheadRejectedError";
  }
}

interface Waiting {
  readonly admit: () => void;
  readonly refuse: (error: Error) => void;
  readonly givesWay: boolean;
}

/**
 * So many requests at once, and so many more that wait. One that gives way lets every other request go first: it leaves
 * its place in a full queue to another, and its kind never has more than half of the slots, or the only one there is.
 */
export class Bulkhead {
  private active = 0;
  /** Those of the active ones that give way. */
  private givingWay = 0;
  private readonly waiting: Waiting[] = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueue: number,
  ) {}

  get inFlight(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiting.length;
  }

  /** Waits for a slot; returns the release function. */
  async acquire(signal?: AbortSignal, givesWay = false): Promise<() => void> {
    if (this.maxConcurrent <= 0) return () => undefined;
    if (signal?.aborted) throw abortError(signal);
    if (this.hasSlot(givesWay)) return this.take(givesWay);
    if (this.waiting.length >= this.maxQueue) {
      const least = givesWay ? undefined : this.waiting.filter((entry) => entry.givesWay).at(-1);
      if (!least) throw new BulkheadRejectedError();
      this.waiting.splice(this.waiting.indexOf(least), 1);
      least.refuse(new BulkheadRejectedError());
    }
    return new Promise((resolve, reject) => {
      const entry: Waiting = { admit: () => resolve(this.take(givesWay)), refuse: reject, givesWay };
      this.waiting.push(entry);
      const onAbort = () => {
        const index = this.waiting.indexOf(entry);
        if (index === -1) return;
        this.waiting.splice(index, 1);
        reject(abortError(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private hasSlot(givesWay: boolean): boolean {
    if (this.active >= this.maxConcurrent) return false;
    return !givesWay || this.givingWay < Math.max(1, Math.floor(this.maxConcurrent / 2));
  }

  private take(givesWay: boolean): () => void {
    this.active++;
    if (givesWay) this.givingWay++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      if (givesWay) this.givingWay--;
      this.admitNext();
    };
  }

  private admitNext(): void {
    const other = this.waiting.findIndex((entry) => !entry.givesWay);
    if (this.hasSlot(other === -1)) this.waiting.splice(Math.max(0, other), 1)[0]?.admit();
  }
}

// ---------------------------------------------------------------------------
// Rate limiter
// ---------------------------------------------------------------------------

/** The wait for a request slot would exceed the allowed time. */
export class RateLimitExceededError extends Error {
  constructor(
    readonly retryInMs: number,
    /** True when SAP's own Retry-After caused the wait. */
    readonly upstream: boolean,
  ) {
    super(
      upstream
        ? `SAP is throttling this service (Retry-After); retry in ${Math.ceil(retryInMs / 1000)}s`
        : `Request rate limit for this SAP service reached (SAP_RATE_LIMIT_PER_MINUTE); retry in ${Math.ceil(retryInMs / 1000)}s`,
    );
    this.name = "RateLimitExceededError";
  }
}

export interface RateLimiterOptions {
  /** Sustained requests per minute; 0 disables the limit (a pause still applies). */
  readonly perMinute: number;
  /** Requests that may be sent at once before the rate applies. */
  readonly burst: number;
  /** Longest wait for a slot; a longer wait is refused instead. */
  readonly maxWaitMs: number;
  readonly now?: () => number;
  readonly onEvent?: (event: "delayed" | "rejected" | "paused") => void;
}

/** Longest pause accepted from a Retry-After header. */
export const MAX_RATE_LIMIT_PAUSE_MS = 5 * 60_000;

/**
 * Limits the request rate towards one SAP service (generic cell rate algorithm: a burst, then one
 * request per interval). Requests wait for their slot in order. `pause()` holds every request back
 * after SAP answered 429, so that a throttled tenant is not called again before it allows it. The clock
 * of the slots stands still in a pause: everybody waits longer by its length, and no burst builds up.
 */
export class RateLimiter {
  /** Time at which the next request's slot begins, on the clock of the slots. */
  private nextSlot = 0;
  private pausedUntil = 0;
  /** Length of all pauses, by which the clock of the slots is behind. */
  private pausedMs = 0;
  private readonly intervalMs: number;
  private readonly toleranceMs: number;
  private readonly now: () => number;

  constructor(private readonly options: RateLimiterOptions) {
    this.intervalMs = options.perMinute > 0 ? 60_000 / options.perMinute : 0;
    this.toleranceMs = this.intervalMs * Math.max(0, options.burst - 1);
    this.now = options.now ?? steadyClock;
  }

  /** Waits for a request slot; throws RateLimitExceededError when the wait would be too long. */
  async acquire(signal?: AbortSignal, maxWaitMs = this.options.maxWaitMs): Promise<void> {
    const now = this.now();
    const latest = now + Math.min(maxWaitMs, this.options.maxWaitMs);
    const pauseLeft = Math.max(0, this.pausedUntil - now);
    const slot = Math.max(this.nextSlot, now + pauseLeft - this.pausedMs);
    const dueWithoutPause = slot - this.toleranceMs + this.pausedMs - pauseLeft;
    let wait = this.waitFor(slot, latest, dueWithoutPause);
    if (this.intervalMs > 0) this.nextSlot = slot + this.intervalMs;
    if (wait > 0) this.options.onEvent?.("delayed");
    while (wait > 0) {
      const { pausedMs } = this;
      await sleep(wait, signal);
      // Only a pause that began in the meantime makes this request wait longer.
      wait = this.pausedMs === pausedMs ? 0 : this.waitFor(slot, latest, dueWithoutPause);
    }
  }

  private waitFor(slot: number, latest: number, dueWithoutPause: number): number {
    const due = Math.max(slot - this.toleranceMs + this.pausedMs, this.pausedUntil);
    const wait = due - this.now();
    if (due > latest) {
      this.options.onEvent?.("rejected");
      // SAP is the reason also if only the pause and the line together are too long: "raise the limit" would be wrong.
      throw new RateLimitExceededError(wait, this.pausedUntil > latest || dueWithoutPause <= latest);
    }
    return wait;
  }

  /** Holds every request back for `ms` (bounded), e.g. for the Retry-After of a 429. */
  pause(ms: number): void {
    const now = this.now();
    const until = now + Math.min(Math.max(0, ms), MAX_RATE_LIMIT_PAUSE_MS);
    if (until > this.pausedUntil) {
      this.pausedMs += until - Math.max(now, this.pausedUntil);
      this.pausedUntil = until;
      this.options.onEvent?.("paused");
    }
  }
}
