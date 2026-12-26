/**
 * src/core/http/mutual-tls.ts
 *
 * `fetch` with a client certificate, for the token request alone (docs/adr/0020, section 1). Node's own
 * `fetch` takes a certificate only through the package undici, which would be another dependency.
 */

import { request } from "node:https";
import { Readable } from "node:stream";
import type { FetchLike } from "./transport.js";

/** Statuses for which a Response takes no body. */
const WITHOUT_BODY = new Set([204, 205, 304]);

/** Sends text bodies only. Like every `node:https` request it doesn't follow a redirect. */
export function mutualTlsFetch({ cert, key }: { readonly cert: string; readonly key: string }): FetchLike {
  return (url, { method, headers, body, signal }) =>
    new Promise((resolve, reject) => {
      const options = {
        method: method ?? "GET",
        headers: Object.fromEntries(new Headers(headers)),
        signal: signal ?? undefined,
        cert,
        key,
      };
      const sent = request(url, options, (answer) => {
        const received = new Headers();
        for (let i = 0; i + 1 < answer.rawHeaders.length; i += 2) {
          received.append(answer.rawHeaders[i] ?? "", answer.rawHeaders[i + 1] ?? "");
        }
        const { statusCode = 0, statusMessage: statusText = "" } = answer;
        const empty = WITHOUT_BODY.has(statusCode);
        if (empty) answer.resume();
        const stream = empty ? null : (Readable.toWeb(answer) as ConstructorParameters<typeof Response>[0]);
        try {
          resolve(new Response(stream, { status: statusCode, statusText, headers: received }));
        } catch (error) {
          answer.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      sent.once("error", reject);
      // After an answer with status 101 there is neither an answer nor an error.
      sent.once("close", () => reject(new Error("The connection was closed without an answer")));
      sent.end(typeof body === "string" ? body : undefined);
    });
}
