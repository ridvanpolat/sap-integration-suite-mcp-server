/**
 * tests/transports/listen.test.ts
 *
 * The error of a server that can't open its port. With a port of another program, tests/integration/transports.test.ts
 * starts the whole server.
 */

import { createServer } from "node:http";
import { expect, it } from "vitest";
import { listen } from "../../src/transports/listen.js";

it("says so when the host is no address of this computer", async () => {
  // An address for documentation (RFC 5737), so no computer has it.
  const address = { host: "192.0.2.1", port: 0, settings: "PORT or MCP_PORT, and HOST" };
  await expect(listen(createServer(), address)).rejects.toThrow(
    /^Can't listen on port 0 of 192\.0\.2\.1 \(PORT or MCP_PORT, and HOST\): .*EADDRNOTAVAIL/,
  );
});
