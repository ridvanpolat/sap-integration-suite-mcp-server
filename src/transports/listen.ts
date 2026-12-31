/**
 * src/transports/listen.ts
 *
 * Opens a port. When that fails, the server must not start, and the error says which address it was and which settings
 * name it. The `listen` of an Express app isn't used, because it hands an error to the callback for success as well.
 */

import type { Server } from "node:http";

export interface ListenAddress {
  readonly host: string;
  readonly port: number;
  /** The environment variables that name the port and the host: either can be the reason. */
  readonly settings: string;
}

/** Resolves with the port once the server listens. That is another one than asked for when this was 0. */
export async function listen(server: Server, { host, port, settings }: ListenAddress): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", (cause) =>
      reject(new Error(`Can't listen on port ${port} of ${host} (${settings}): ${cause.message}`, { cause })),
    );
    server.listen(port, host, resolve);
  });
  const address = server.address();
  return typeof address === "object" && address ? address.port : port;
}
