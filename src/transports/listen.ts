/**
 * src/transports/listen.ts
 *
 * Opens a port. When that fails, the server must not start, and the error says which address it was and which setting
 * names it. The `listen` of an Express app isn't used, because it hands an error to the callback for success as well.
 */

import type { Server } from "node:http";

export interface ListenAddress {
  readonly host: string;
  readonly port: number;
  /** The environment variable that names the port. */
  readonly setting: string;
}

/** Resolves with the port once the server listens. That is another one than asked for when this was 0. */
export async function listen(server: Server, { host, port, setting }: ListenAddress): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", (cause) =>
      reject(new Error(`Can't listen on port ${port} of ${host} (${setting}): ${cause.message}`, { cause })),
    );
    server.listen(port, host, resolve);
  });
  const address = server.address();
  return typeof address === "object" && address ? address.port : port;
}
