/**
 * src/core/http/resilience.ts
 *
 * Retry policy (exponential backoff with full jitter, Retry-After), circuit
 * breaker and bulkhead used by the SAP client (docs/adr/0005).
 */

import { RequestCancelledError } from "./transport.js";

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

/** Resolves after `ms`, or rejects with RequestCancelledError when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new RequestCancelledError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RequestCancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Waits for `promise` but stops waiting when `signal` aborts (the promise itself keeps running). */
export function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new RequestCancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RequestCancelledError());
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
    this.now = options.now ?? Date.now;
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

export class Bulkhead {
  private active = 0;
  private readonly waiting: Array<{ resolve: () => void; reject: (e: Error) => void; signal?: AbortSignal }> = [];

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
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.maxConcurrent <= 0) return () => undefined;
    if (signal?.aborted) throw new RequestCancelledError();
    if (this.active < this.maxConcurrent) {
      this.active++;
      return this.releaser();
    }
    if (this.waiting.length >= this.maxQueue) throw new BulkheadRejectedError();
    await new Promise<void>((resolve, reject) => {
      const entry = { resolve, reject, signal };
      this.waiting.push(entry);
      signal?.addEventListener(
        "abort",
        () => {
          const index = this.waiting.indexOf(entry);
          if (index !== -1) {
            this.waiting.splice(index, 1);
            reject(new RequestCancelledError());
          }
        },
        { once: true },
      );
    });
    return this.releaser();
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next.resolve();
      else this.active--;
    };
  }
}
