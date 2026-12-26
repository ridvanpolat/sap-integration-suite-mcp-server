/**
 * src/core/credentials/watch.ts
 *
 * Says that a client certificate ends soon (docs/adr/0020, section 4): in the log once a day, and at any
 * time as a metric. Once an hour the files are read again, so that both are right on a server that has
 * nothing to do and asks for no token.
 */

import type { Logger } from "../logger.js";
import { certificateState, type CertificateState } from "./certificate.js";
import type { ServiceCredentials } from "./service.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Returns a function that ends the watch. The timer doesn't keep the process alive. */
export function watchCertificates(
  credentials: ReadonlyMap<string, ServiceCredentials>,
  logger: Logger,
  now: () => number = Date.now,
): () => void {
  const watched = [...credentials].filter(([, service]) => service.certificate());
  if (watched.length === 0) return () => undefined;
  const logged = new Map<string, { readonly state: CertificateState; readonly at: number }>();
  const look = () => {
    for (const [domain, service] of watched) {
      const certificate = service.certificate();
      if (!certificate) continue;
      const time = now();
      const state = certificateState(certificate, time);
      const last = logged.get(domain);
      // Half an hour less than a day, because the timer is never exact.
      if (state === last?.state && time - last.at < DAY_MS - HOUR_MS / 2) continue;
      logged.set(domain, { state, at: time });
      if (state === "valid") continue;
      const [starts, expires] = [certificate.validFrom.toISOString(), certificate.validTo.toISOString()];
      if (state === "not_yet_valid") logger.error("sap.certificate", { domain, state, starts, expires });
      else logger[state === "expired" ? "error" : "warn"]("sap.certificate", { domain, state, expires });
    }
  };
  look();
  const refresh = () => Promise.all(watched.map(([, service]) => service.refresh()));
  const timer = setInterval(() => void refresh().then(look), HOUR_MS).unref();
  return () => clearInterval(timer);
}
