/**
 * src/transports/lifecycle.ts
 *
 * Process lifecycle shared by every entry point: one shutdown path for
 * SIGINT/SIGTERM with a grace period, and one handler for fatal errors. Neither
 * writes to stdout, which STDIO reserves for MCP frames.
 */

import { readsEnd } from "../core/credentials/source.js";
import { createLogger } from "../core/logger.js";

export type ShutdownHandler = (reason: string) => Promise<void>;

export interface ShutdownOptions {
  readonly graceMs: number;
  /** MCP_AUDIT_OUTPUT. A server whose audit records go to stderr refuses changes without it, and goes on. */
  readonly auditOutput: string | undefined;
}

const log = createLogger({ level: "info" });

/**
 * Ends the process. `process.exit()` waits for the threads that read files, and one of them can wait for a
 * network drive that never answers. Then only a signal helps, and the exit code is 137.
 */
export async function endProcess(code: number): Promise<void> {
  if (!(await readsEnd())) {
    log.warn("server.killed", {
      message: `A file with credentials doesn't answer. Node would wait for it, so the process ends with a signal and not with exit code ${code}.`,
    });
    process.kill(process.pid, "SIGKILL");
  }
  process.exit(code);
}

/**
 * Runs `handler` once on SIGINT, SIGTERM or an explicit trigger, then exits.
 * The process is terminated with exit code 1 if shutdown exceeds `graceMs`. It also
 * ends with 1 once its log can't be written any more: a server doesn't go on without one.
 */
export function installShutdown(
  label: string,
  { graceMs, auditOutput }: ShutdownOptions,
  handler: ShutdownHandler,
): (reason: string) => void {
  let stopping = false;
  const shutdown = (reason: string, code = 0) => {
    if (stopping) return;
    stopping = true;
    log.info("server.shutdown", { component: label, reason });
    const force = setTimeout(() => {
      log.error("server.shutdown_timeout", { component: label, graceMs });
      void endProcess(1);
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
        return endProcess(code);
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT received"));
  process.once("SIGTERM", () => shutdown("SIGTERM received"));
  // Whether somebody listens already says nothing: Node does as soon as the process has a thread, such as the one
  // of a tracing preload, and stops at the first error.
  if (auditOutput !== "stderr") {
    process.stderr.on("error", () => shutdown("the log can't be written any more", 1));
  }
  return shutdown;
}

/** True with `--check` on the command line: report on the configured services instead of serving. */
export function checkRequested(args: readonly string[] = process.argv.slice(2)): boolean {
  return args.includes("--check");
}

/**
 * Entry-point wrapper: a start-up failure and an error that nobody caught are fatal (exit 1) and reported on stderr.
 * Warnings of Node go there as well.
 */
export function runEntry(label: string, main: () => Promise<unknown>): void {
  let failed = false;
  const fail = (message: string) => {
    if (failed) return;
    failed = true;
    log.error("server.fatal", { component: label, message });
    void endProcess(1);
  };
  // Node prints its warnings as plain text with a listener of its own, which isn't there if they are switched off.
  const plain = process.listeners("warning").find(({ name }) => name === "onWarning");
  if (plain) {
    process.off("warning", plain);
    process.on("warning", (warning: Error & { readonly code?: string }) => {
      // Other code in the process can emit anything. Node ignores what isn't an error, too.
      if (!(warning instanceof Error)) return;
      const { name, code, message } = warning;
      // A deprecation can repeat an address from a request, but its code says it all.
      log.warn("node.warning", name === "DeprecationWarning" ? { name, code } : { name, code, message });
    });
  }
  // By default Node prints such an error with everything it holds, and then waits for the threads that read files.
  process.on("uncaughtException", (err: unknown) => fail(String(err instanceof Error ? err.stack : err)));
  main().catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
}
