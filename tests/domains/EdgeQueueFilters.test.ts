/**
 * tests/domains/EdgeQueueFilters.test.ts
 *
 * The filters that `sap_eic_manage_messaging_queues` has had since 5.0.0, as a client calls it. An empty one that is left
 * out without a word would let more messages move than the call says (docs/adr/0018).
 */

import { afterEach, describe, expect, it } from "vitest";
import { CHARACTERIZATION_ENV, connectHarness, textOf, type ConnectedHarness } from "../characterization/harness.js";

let h: ConnectedHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

it.each(["sap_eic_manage_messaging_queues", "sap_cpi_manage_messaging_queues"])(
  "%s takes no time for a limit that leaves the whole queue",
  async (name) => {
    h = await connectHarness(CHARACTERIZATION_ENV);
    for (const time of ["0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z"]) {
      for (const limit of ["createdAfter", "createdBefore"]) {
        const args = { action: "retry_messages", queueName: "orders.err", [limit]: time };
        const text = textOf(await h.client.callTool({ name, arguments: args }));
        expect(text).toMatch(/^\[INVALID_REQUEST\]/);
        expect(text).toContain(`${limit} must be later than 1970`);
      }
    }
    expect(h.recorder.calls).toHaveLength(0);
  },
);

describe.each(["messageType", "applicationId", "createdAfter", "createdBefore"])("an empty %s", (name) => {
  it.each([
    { action: "list_messages", queueName: "orders.err" },
    { action: "retry_messages", queueName: "orders.err" },
    { action: "move_messages", sourceQueue: "orders.err", targetQueue: "orders.in" },
  ])("is refused before anything is sent: %j", async (call) => {
    h = await connectHarness(CHARACTERIZATION_ENV);
    for (const empty of ["", " ", "\t"]) {
      for (const other of [{}, { sender: "SHOP" }, { jmsMessageId: "x-hex-01" }, { allMessages: true }]) {
        const result = await h.client.callTool({
          name: "sap_eic_manage_messaging_queues",
          arguments: { ...call, ...other, [name]: empty },
        });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/must not be blank/);
        expect(textOf(result)).toContain(name);
      }
    }
    expect(h.recorder.calls).toHaveLength(0);
  });
});
