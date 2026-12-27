/**
 * tests/domains/ErrorFingerprint.test.ts
 *
 * `error-fingerprint/v1`, by which people and programs recognise an error that they know. A changed value would
 * make them miss it without a sign, so this file pins what the rules give (docs/adr/0016).
 */

import { describe, expect, it } from "vitest";
import type { SapClient } from "../../src/core/apiClient.js";
import { ERROR_FINGERPRINT, errorFingerprint } from "../../src/domains/CloudIntegration/tools/error-fingerprint.js";
import { messageError } from "../../src/domains/CloudIntegration/tools/message-errors.js";

/**
 * What, its fingerprint, the text, and the IDs of the message. The values come from 3.4.0, and every version since
 * 3.1.0 gives the same. Don't change one to make this test pass: other values are another format, with another name.
 */
const PINNED: ReadonlyArray<[string, string, string, Array<string | null>?]> = [
  ["a number, and an address with its port", "95ba085f672e", "Connection to 10.0.0.1:443 refused for order 4711"],
  ["a status at the end", "ed03be76a700", "com.sap.it.rt.adapter.http.api.exception.HttpResponseException: 401"],
  [
    "the query of an address",
    "853288915f31",
    "HTTP operation failed invoking https://erp.acme.example/orders?sap-client=100&id=4711 with statusCode: 503",
  ],
  [
    "a message GUID",
    "195bed6b46c5",
    "Read timed out, The MPL ID for the failed message is : AGc1wXyZ_0123456789abcdefghi",
  ],
  [
    "message GUIDs of other times",
    "7adb26e60a66",
    "Retry of AF-Bblxi_wCjBcDbxG_vAGGZGabc after AH_Bblxi-wCjBcDbxG_vAGGZGabc",
  ],
  ["a word as long as a message GUID", "b695c7cc4fb7", "AcmeOrdersReplicationForSale failed"],
  [
    "a UUID and a checksum",
    "44fc66cf8d10",
    "Message 9f1c2d3e-1111-4222-8333-444455556666 has checksum 0123456789abcdef0123456789abcdef",
  ],
  [
    "long names with few digits",
    "508b2ba009d5",
    "Queue acme-orders-replication-v2 has no consumer, step CallActivity_12_inbound",
  ],
  [
    "times with a date",
    "dd317a6ed1ac",
    "Lock from 2026-12-24T10:11:12.345Z to 2026-12-24 11:12:13,5+01:00, checked 2026-12-24T12:13 and 2026-12-24T12:13:14-0530",
  ],
  [
    "times of day",
    "5f32050c0c18",
    "No answer between 9:05 and 10:11:12.5, next try at 11:30 PM or 7:15:30 AM, ratio 1:2, address [::1]:8443",
  ],
  [
    "days before months",
    "2d3939206091",
    "Mon 1 Jan, Monday, 2 January 2026; Tue 3 Feb, Tues, 4 February; Tuesday 5 Mar 26, Wed 6 March; Wednesday, 7 Apr 2026, Thu 8 April; Thurs 9 May, Thursday 10 Jun; Fri 11 June, Friday 12 Jul; Sat 13 July, Saturday 14 Aug; Sun 15 August, Sunday 16 Sep; 17 September, 18 Oct; 19 October, 20 Nov; 21 November, 22 Dec; 23 December",
  ],
  [
    "months before days",
    "982cc916e86a",
    "Mon, Jan 1, Monday January 2, 2026, Tue Feb-3, Tues, February 4, Tuesday, Mar 5, Wed March 6, Wednesday Apr 7, Thu April 8, Thurs May 9, Thursday Jun 10, Fri June 11, Friday Jul 12, Sat July 13, Saturday Aug 14, Sun August 15, Sunday Sep 16, September 17, Oct 18, October 19, Nov 20, November 21, Dec 22, December 23",
  ],
  ["words that begin like a day or a month", "0be4b4ceb68a", "Marketing-1 failed for Mayor 5, Sunny 3 and Decimal 12"],
  ["the date of Java", "b40f58949b27", "Certificate expired on Wed Dec 24 10:11:12 UTC 2025"],
  ["numbers with separators", "f191ae244cda", "Amount 1,234.56 of 1.2.3 in 12:34:56:78 exceeds -99% by 0x1F"],
  [
    "line breaks and tabs",
    "0926171ea4dc",
    "java.lang.IllegalStateException: Mapping failed\r\n\tat com.acme.Mapping.run(Mapping.java:42)\n\nCaused by: java.net.UnknownHostException: erp.acme.example  ",
  ],
  ["quotes around a question mark", "bade2353d215", "Unexpected 'a?b' and \"c?d=1\" in <e?f>? No"],
  ["letters of other languages", "ef0b0582e06f", "Größe überschritten: 日本語 12, Ошибка №5, ١٢٣ and 𝟙𝟚"],
  ["marks that it puts in itself", "0794378537ba", "Order # of #… and ?… with $& and $1"],
  [
    "IDs of the message itself",
    "dd3f7d508999",
    "No receiver for acme-order in acme-order-list, correlation AcmeOrder",
    ["acme-order", "AcmeOrder", null, "", "for"],
  ],
  ["an ID inside a longer one", "aa6ca81e87ea", "Document PO-4711-A of PO-4711 is locked", ["PO-4711"]],
  [
    "words of 16 and 15 characters with three digits, and one with two",
    "8649ecd68420",
    "Step acmeOrdersA1B2C3 failed after acmeOrderA1B2C3 and acmeOrdersABA1B2",
  ],
  ["IDs of six and of five characters", "a4102dcf6e59", "Order PO-471 was refused by ERP-1", ["PO-471", "ERP-1"]],
];

describe("error-fingerprint/v1", () => {
  it("has a name that changes with its rules", () => {
    expect(ERROR_FINGERPRINT).toBe("error-fingerprint/v1");
  });

  it.each(PINNED)("keeps its value for %s", (_what, fingerprint, text, ids) => {
    expect(errorFingerprint(text, ids)).toBe(fingerprint);
  });

  it("comes from the whole text of a message's error, without the three IDs of the message", async () => {
    // Longer than what a result shows of it. Only the message itself tells that these three are IDs.
    const [MessageGuid, CorrelationId, ApplicationMessageId] = ["acme-message", "acme-correlation", "acme-order"];
    const causes = Array.from({ length: 30 }, (_, n) => `Caused by: com.acme.Step${"ABCDE"[n % 5]} refused ${n}`);
    const ids = `message ${MessageGuid}, correlation ${CorrelationId}, order ${ApplicationMessageId}`;
    const whole = [`Mapping failed for ${ids}`, ...causes, `No receiver for ${ids}`].join("\n");
    const client = { get: () => Promise.resolve({ data: whole }) } as unknown as SapClient;
    const error = await messageError(client, { MessageGuid, CorrelationId, ApplicationMessageId });
    expect(error?.text).toMatch(/ … \[\d+ characters left out\] … /);
    // As above, the value of 3.4.0.
    expect(error?.fingerprint).toBe("3d783950a4cd");
  });

  it("is the same for texts that differ in IDs, numbers and times", () => {
    const texts = [
      "HTTP 500 at 2026-12-24T10:11:12.345Z for order 4711 (9f1c2d3e-1111-4222-8333-444455556666). The MPL ID for the failed message is : AGc1wXyZ_0123456789abcdefghi",
      "HTTP 503 at 2026-01-02T01:02:03+01:00 for order 12 (00000000-aaaa-4bbb-8ccc-1234567890ab). The MPL ID for the failed message is : AFabcdefghijklmnopqrstuvwxyz",
    ];
    expect(new Set(texts.map((text) => errorFingerprint(text))).size).toBe(1);
    const times = ["Wed Dec 24 10:11:12 UTC 2026", "Fri Jan 2 01:02:03 UTC 2026", "Friday, 2 January 01:02 UTC 2027"];
    expect(new Set(times.map((time) => errorFingerprint(`Timeout at ${time}`))).size).toBe(1);
    // An ID that no rule recognises is known from the message itself; a short one could be part of a word.
    expect(errorFingerprint("No receiver for acme-order", ["acme-order"])).toBe(
      errorFingerprint("No receiver for globex-order", ["globex-order"]),
    );
    expect(errorFingerprint("No receiver", ["No"])).toBe(errorFingerprint("No receiver"));

    const distinct = ["Connection refused", "Connection reset", "Http4OperationFailedException", "Marketing-1 failed"];
    expect(new Set(distinct.map((text) => errorFingerprint(text))).size).toBe(distinct.length);
  });

  it("takes little time for a long text without a variable part", () => {
    const text = `${"a".repeat(200_000)} ${"1a".repeat(50_000)}`;
    const started = performance.now();
    errorFingerprint(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
