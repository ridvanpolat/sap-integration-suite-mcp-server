/**
 * tests/support/refused.ts
 *
 * Asserts that the server refused a tool call. A call the tool pipeline refuses comes back as an
 * error result; a call to a tool the server does not offer to the caller is answered by the
 * protocol layer with the JSON-RPC error for an unknown tool (-32602).
 */

import { expect } from "vitest";
import { ProtocolError } from "@modelcontextprotocol/client";

export async function expectRefused(call: Promise<unknown>): Promise<"result" | "protocol"> {
  let result: unknown;
  try {
    result = await call;
  } catch (err) {
    expect(err).toBeInstanceOf(ProtocolError);
    expect(err).toMatchObject({ code: -32602 });
    return "protocol";
  }
  expect(result).toMatchObject({ isError: true });
  return "result";
}
