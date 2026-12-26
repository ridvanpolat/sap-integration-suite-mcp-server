/**
 * src/transports/lifecycle.ts
 *
 * Process lifecycle shared by every entry point: one shutdown path for
 * SIGINT/SIGTERM with a grace period, and a fatal start-up handler. Neither
 * writes to stdout, which STDIO reserves for MCP frames.
 */

import { readsHang } from "../core/credentials/source.js";
import { createLogger } from "../core/logger.js";

export type ShutdownHandler = (reason: string) => Promise<void>;

const log = createLogger({ level: "info" });

/**
 * Ends the process. `process.exit()` waits for the threads that read files, and one of them can wait for a
 * network drive that never answers. Then only a signal helps.
 */
export function endProcess(code: number): void {
  if (readsHang()) process.kill(process.pid, "SIGKILL");
  process.exit(code);
}

/**
 * Runs `handler` once on SIGINT, SIGTERM or an explicit trigger, then exits.
 * The process is terminated with exit code 1 if shutdown exceeds `graceMs`.
 */
export function installShutdown(label: string, graceMs: number, handler: ShutdownHandler): (reason: string) => void {
  let stopping = false;
  const shutdown = (reason: string) => {
    if (stopping) return;
    stopping = true;
    log.info("server.shutdown", { component: label, reason });
    const force = setTimeout(() => {
      log.error("server.shutdown_timeout", { component: label, graceMs });
      endProcess(1);
    }, graceMs);
    force.unref();
    handler(reason)
      .catch((err: unknown) =>
        log.error("server.shutdown_error", {
          component: label,
          message: err instanceof Error ? err.message : String(err),
        }),
      )
      .finally(() => {
        clearTimeout(force);
        endProcess(0);
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT received"));
  process.once("SIGTERM", () => shutdown("SIGTERM received"));
  return shutdown;
}

/** True with `--check` on the command line: report on the configured services instead of serving. */
export function checkRequested(args: readonly string[] = process.argv.slice(2)): boolean {
  return args.includes("--check");
}

/** Entry-point wrapper: a start-up failure is fatal (exit 1) and reported on stderr. */
export function runEntry(label: string, main: () => Promise<unknown>): void {
  main().catch((err: unknown) => {
    log.error("server.fatal", { component: label, message: err instanceof Error ? err.message : String(err) });
    endProcess(1);
  });
}
