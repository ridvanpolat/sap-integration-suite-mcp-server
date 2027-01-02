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

describe.each(["sap_eic_manage_messaging_queues", "sap_cpi_manage_messaging_queues"])("%s", (name) => {
  const RETRY = { action: "retry_messages", queueName: "orders.err" };
  const MOVE = { action: "move_messages", sourceQueue: "orders.err", targetQueue: "orders.in" };
  const NO_LIMITS = [
    { createdAfter: "1970-01-01T00:00:00Z" },
    { createdBefore: "9999-12-31T23:59:59Z" },
    { createdAfter: "0001-01-01T00:00:00Z", createdBefore: "9999-12-31T23:59:59Z" },
  ];
  const send = async (args: Record<string, unknown>) => {
    h ??= await connectHarness(CHARACTERIZATION_ENV);
    h.recorder.respondWith(() => Response.json({ d: { results: [] } }));
    return textOf(await h.client.callTool({ name, arguments: args }));
  };

  it.each([RETRY, MOVE])("takes no time for a limit that leaves the whole queue: %j", async (call) => {
    for (const times of NO_LIMITS) {
      expect(await send({ ...call, ...times })).toMatch(
        /^\[INVALID_REQUEST\].*created(After|Before): .*doesn't say which messages are meant/,
      );
    }
    expect(h?.recorder.calls).toHaveLength(0);
  });

  it.each([
    { action: "list_messages", queueName: "orders.err" },
    { ...RETRY, sender: "SHOP" },
    { ...MOVE, sender: "SHOP" },
  ])("sends such a time all the same where it can't do that: %j", async (call) => {
    for (const times of NO_LIMITS) expect(await send({ ...call, ...times })).not.toMatch(/^\[[A-Z]/);
    const sent = h?.recorder.calls.filter(({ kind }) => kind === "api") ?? [];
    expect(sent.length).toBeGreaterThanOrEqual(NO_LIMITS.length);
  });
});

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
