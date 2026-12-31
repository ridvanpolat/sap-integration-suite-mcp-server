/**
 * src/core/http/transport.ts
 *
 * One HTTP attempt under a deadline that covers connect, headers AND body
 * (R1), with caller cancellation (R4) and a byte limit enforced while the
 * body streams (R5). Bodies that are not needed are cancelled, never left
 * dangling (R6).
 */

import type { ReadableStreamReadResult } from "node:stream/web";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** The attempt exceeded its deadline. */
export class DeadlineExceededError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = "DeadlineExceededError";
  }
}

/** The caller cancelled the request (MCP cancellation or client disconnect). */
export class RequestCancelledError extends Error {
  constructor() {
    super("The request was cancelled");
    this.name = "AbortError";
  }
}

/** Who ended the request with this signal: a time limit gives itself as the reason, anything else is the caller. */
export const abortError = (signal: AbortSignal | undefined): Error =>
  signal?.reason instanceof DeadlineExceededError ? signal.reason : new RequestCancelledError();

/** The body exceeded the byte limit; `declared` is set when Content-Length already told us. */
export class BodyTooLargeError extends Error {
  constructor(
    readonly limit: number,
    readonly declared?: number,
  ) {
    super(`Response body exceeds the ${limit} byte limit${declared !== undefined ? ` (${declared} bytes)` : ""}`);
    this.name = "BodyTooLargeError";
  }
}

/** Transport-level failure (DNS, refused, reset, TLS). */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super(
      `Network request failed: ${cause instanceof Error ? (cause.cause instanceof Error ? cause.cause.message : cause.message) : String(cause)}`,
      {
        cause,
      },
    );
    this.name = "NetworkError";
  }
}

/** Something that HTTP or `fetch` doesn't allow, such as a header value with a line break. */
class UnsendableError extends Error {}

/** `fetch` repeats what it can't send in its error, and that can be a secret. This says only where it is. */
function assertSendable(url: string, headers: RequestInit["headers"]): void {
  const { username = "", password = "" } = URL.parse(url) ?? {};
  if (username || password) {
    throw new UnsendableError("The address has a user name or a password in it, which can't be sent");
  }
  if (headers === undefined || headers instanceof Headers) return;
  for (const [name, value] of Array.isArray(headers) ? headers : Object.entries(headers)) {
    try {
      new Headers([[name ?? "", value ?? ""]]);
    } catch {
      throw new UnsendableError(
        `The value for the header ${name} has a line break or another character that can't be sent`,
      );
    }
  }
}

export interface AttemptOptions {
  readonly url: string;
  readonly init: RequestInit;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** `body`: read fully within the deadline; `headers`: cancel the body after the headers arrive. */
  readonly read: "body" | "headers";
  readonly maxBytes: number;
  readonly fetchImpl?: FetchLike;
}

export interface AttemptResult {
  readonly response: Response;
  /** Empty when `read` is `headers`. */
  readonly body: Uint8Array;
}

/** Cancels a body we do not need; errors are irrelevant at that point. */
function discardBody(response: Response): void {
  if (response.body && !response.bodyUsed) response.body.cancel().catch(() => undefined);
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (response.headers.has("content-length") && Number.isFinite(declared) && declared > maxBytes) {
    discardBody(response);
    throw new BodyTooLargeError(maxBytes, declared);
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Performs one attempt; never retries. */
export async function fetchAttempt(options: AttemptOptions): Promise<AttemptResult> {
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  if (options.signal?.aborted) throw abortError(options.signal);

  const controller = new AbortController();
  // The end doesn't depend on whether the connection takes notice of the signal.
  const ended = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  ended.catch(() => undefined);
  let reason: "deadline" | "cancelled" | undefined;
  const timer = setTimeout(() => {
    reason = "deadline";
    controller.abort();
  }, options.timeoutMs);
  const onCancel = () => {
    reason ??= "cancelled";
    controller.abort();
  };
  options.signal?.addEventListener("abort", onCancel, { once: true });
  let answer: Promise<Response> | undefined;

  try {
    assertSendable(options.url, options.init.headers);
    answer = fetchImpl(options.url, { ...options.init, signal: controller.signal });
    const response = await Promise.race([answer, ended]);
    if (options.read === "headers") {
      discardBody(response);
      return { response, body: new Uint8Array(0) };
    }
    const body = await Promise.race([readLimited(response, options.maxBytes), ended]);
    return { response, body };
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    // An answer that comes after all isn't needed any more.
    if (reason) answer?.then(discardBody, () => undefined);
    if (reason === "deadline") throw new DeadlineExceededError(options.timeoutMs);
    if (reason === "cancelled") throw abortError(options.signal);
    throw new NetworkError(err);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onCancel);
  }
}
