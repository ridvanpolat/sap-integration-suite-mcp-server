/**
 * tests/domains/ErrorFingerprint.test.ts
 *
 * `error-fingerprint/v2`, by which people and programs recognise an error that they know. A changed value would
 * make them miss it without a sign, so this file pins what the rules give (docs/adr/0016 and 0029).
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SapClient } from "../../src/core/apiClient.js";
import {
  ERROR_FINGERPRINT,
  errorFingerprint,
  errorPattern,
} from "../../src/domains/CloudIntegration/tools/error-fingerprint.js";
import { messageError } from "../../src/domains/CloudIntegration/tools/message-errors.js";
import { CHANGED, DIFFERENT, SAME, UNCHANGED } from "./error-texts.js";

/**
 * What, its fingerprint, the text, and the IDs of the message. The values come from 5.0.0. Don't change one to make this
 * test pass: other values are another format, with another name.
 */
const PINNED: ReadonlyArray<[string, string, string, Array<string | null>?]> = [
  ["a number, and an address with its port", "95ba085f672e", "Connection to 10.0.0.1:443 refused for order 4711"],
  ["a status at the end", "a608aed3dbba", "com.sap.it.rt.adapter.http.api.exception.HttpResponseException: 401"],
  [
    "the query of an address",
    "4ef45c612638",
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
    "88e3214b3963",
    "Lock from 2026-12-24T10:11:12.345Z to 2026-12-24 11:12:13,5+01:00, checked 2026-12-24T12:13 and 2026-12-24T12:13:14-0530",
  ],
  [
    "times of day",
    "37ad401e3181",
    "No answer between 9:05 and 10:11:12.5, next try at 11:30 PM or 7:15:30 AM, ratio 1:2, address [::1]:8443",
  ],
  [
    "days before months",
    "334359b90efe",
    "Mon 1 Jan, Monday, 2 January 2026; Tue 3 Feb, Tues, 4 February; Tuesday 5 Mar 26, Wed 6 March; Wednesday, 7 Apr 2026, Thu 8 April; Thurs 9 May, Thursday 10 Jun; Fri 11 June, Friday 12 Jul; Sat 13 July, Saturday 14 Aug; Sun 15 August, Sunday 16 Sep; 17 September, 18 Oct; 19 October, 20 Nov; 21 November, 22 Dec; 23 December",
  ],
  [
    "months before days",
    "334359b90efe",
    "Mon, Jan 1, Monday January 2, 2026, Tue Feb-3, Tues, February 4, Tuesday, Mar 5, Wed March 6, Wednesday Apr 7, Thu April 8, Thurs May 9, Thursday Jun 10, Fri June 11, Friday Jul 12, Sat July 13, Saturday Aug 14, Sun August 15, Sunday Sep 16, September 17, Oct 18, October 19, Nov 20, November 21, Dec 22, December 23",
  ],
  ["words that begin like a day or a month", "0be4b4ceb68a", "Marketing-1 failed for Mayor 5, Sunny 3 and Decimal 12"],
  ["the date of Java", "e3ba60fd72dc", "Certificate expired on Wed Dec 24 10:11:12 UTC 2025"],
  ["numbers with separators", "66811977906b", "Amount 1,234.56 of 1.2.3 in 12:34:56:78 exceeds -99% by 0x1F"],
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
    "e57694abe496",
    "Step acmeOrdersA1B2C3 failed after acmeOrderA1B2C3 and acmeOrdersABA1B2",
  ],
  ["IDs of six and of five characters", "a4102dcf6e59", "Order PO-471 was refused by ERP-1", ["PO-471", "ERP-1"]],
  [
    "the status of an answer",
    "604c3966c0b2",
    "HTTP operation failed invoking https://erp.acme.example/orders with statusCode: 401",
  ],
  ["codes of a database", "daa362a86cc7", "Insert failed at 2026-12-24T10:11:12Z, SQLCODE=-803, SQLSTATE=23505"],
  [
    "a message of ABAP, and a document",
    "1abcb723aff2",
    '{"code":"M7/021","text":"Order 4500001234, items 10, 20 and 30"}',
  ],
  ["a code in German", "712e2f766d29", "Fehlercode 1205: Auftrag 4711 ist seit dem 24. Dezember 2026 gesperrt"],
  [
    "a code in Turkish",
    "4595d4e1039b",
    "Hata kodu: 1205, 4711 numaralı sipariş 24 Aralık 2026 tarihinden beri kilitli",
  ],
  [
    "a name made of words and numbers",
    "96373f375c7f",
    "Queue AUTHENTICATION_FAILED_401 of IF0012_Order_to_C4C_v2 is full",
  ],
];

const millisecondsFor = (text: string) => {
  const started = performance.now();
  errorFingerprint(text);
  return performance.now() - started;
};

describe("error-fingerprint/v2", () => {
  it("has a name that changes with its rules", () => {
    expect(ERROR_FINGERPRINT).toBe("error-fingerprint/v2");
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
    // As above, the value of 5.0.0.
    expect(error?.fingerprint).toBe("3d783950a4cd");
  });

  it("tells errors apart by their codes and names", () => {
    const takenForOne = DIFFERENT.filter(
      ([, texts]) => new Set(texts.map((t) => errorFingerprint(t))).size < texts.length,
    );
    expect(takenForOne).toEqual([]);
  });

  it("takes texts for one error that differ in an ID, a number or a time", () => {
    const toldApart = SAME.filter(([, texts]) => new Set(texts.map((t) => errorFingerprint(t))).size > 1);
    expect(toldApart).toEqual([]);
  });

  it("knows a code by the words, marks and digits around it", () => {
    expect(UNCHANGED.map((text) => errorPattern(text))).toEqual(UNCHANGED);
    expect(CHANGED.map(([text]) => [text, errorPattern(text)])).toEqual(CHANGED);
  });

  it("keeps the value of every one of these texts", () => {
    const texts = [
      ...[...DIFFERENT, ...SAME].flatMap(([, group]) => group),
      ...UNCHANGED,
      ...CHANGED.map(([text]) => text),
    ];
    const values = texts.map((text) => errorFingerprint(text)).join("\n");
    // Pinned like the values above. A new text belongs there, because this value would change with it.
    expect(createHash("sha256").update(values).digest("hex")).toBe(
      "581f9cc880ea20abd6e10b6da95dc7d3417d0840e2279a19233b537492bc0cb5",
    );
  });

  it("is the same for a whole error text of another message, and another one for another status", () => {
    const first =
      "HTTP 503 at 2026-12-24T10:11:12.345Z for order 4711 (9f1c2d3e-1111-4222-8333-444455556666). The MPL ID for the failed message is : AGc1wXyZ_0123456789abcdefghi";
    const second =
      "HTTP 503 at 2026-01-02T01:02:03+01:00 for order 12 (00000000-aaaa-4bbb-8ccc-1234567890ab). The MPL ID for the failed message is : AFabcdefghijklmnopqrstuvwxyz";
    expect(errorFingerprint(second)).toBe(errorFingerprint(first));
    expect(errorFingerprint(second.replace("503", "500"))).not.toBe(errorFingerprint(first));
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

  // Each is the beginning of something that a rule looks for, over and over again, and then something that it isn't.
  it.each([
    ...[
      "a",
      "1a",
      "a2a-1-",
      "a_",
      "ab12_",
      "1:",
      "ab:",
      "a2",
      "1, ",
      "'1','",
      "a#a a#a ",
      "2026-12-24T",
      "12. M",
      "@1234",
    ],
    ...[
      "reason: ",
      "error_",
      "error code: a/a:a.",
      "http status code_",
      "550-5.",
      "17 hata kodu ",
      "response was ",
      "PT1",
      "/code",
      "&quot;",
      ' a="b"',
      "1, and ",
      "1'",
      "::",
      ".prod.outlook.com",
      "ab+/",
    ],
    ...["a-", "a.", "0m0.", "S1.1", "s1.5", "1m1.1", "1\n", "1 - ", "10 ", "-eyJa", "eyJa.", "Smtpa", "smtp", "index"],
    ...["Fri 1.", "Message no. 1", "id>a", '"id":"', '"id":"M7","', "Client name: a", "abcdef1:", "Request ID: a-"],
    ...["2Aa", "a2a", "Ab12Cd", "1aA", "code-/", "Error: 503\n", "failed with ", "417, rows ", "1\n\n"],
  ])("takes little time for a long text of %j", (part) => {
    const long = part.repeat(100_000 / part.length);
    expect(millisecondsFor(`${long}x ${long} 503!`)).toBeLessThan(1_000);
  });

  // None of them is a name at its end. If a rule could read its parts in two ways, each part would double the time.
  it.each(["a2Aa_", "S4Hana_", "Order2Cash-", "S4Hana2Sfdc_", "a5A", "a12Ab", "A1_", "2Aa/"])(
    "takes little time for a name made of %j",
    (part) => {
      const names = ["1a", "1ab", "_", "-x", "x1"].map((end) => `Flow ${part.repeat(30)}${end}`);
      expect(millisecondsFor(names.join(" failed, flow "))).toBeLessThan(1_000);
    },
  );
});
