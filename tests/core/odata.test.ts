/**
 * tests/core/odata.test.ts
 *
 * Unit and property tests for the OData builder (src/core/odata.ts): no value
 * can terminate a literal, add a key property, or leave the URL path segment.
 */

import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import {
  ODataInputError,
  odataAnd,
  odataEq,
  odataKey,
  odataKeyFromInput,
  odataKeyLiteral,
  odataKeyValue,
  odataString,
  pathSegment,
} from "../../src/core/odata.js";

/** Parses one quoted OData literal starting at index 0; returns [value, rest]. */
function readQuoted(text: string): [string, string] {
  expect(text.startsWith("'")).toBe(true);
  let value = "";
  let i = 1;
  for (;;) {
    const ch = text[i];
    if (ch === undefined) throw new Error("unterminated literal");
    if (ch === "'") {
      if (text[i + 1] === "'") {
        value += "'";
        i += 2;
        continue;
      }
      return [value, text.slice(i + 1)];
    }
    value += ch;
    i++;
  }
}

describe("odataString", () => {
  it("doubles single quotes", () => {
    expect(odataString("O'Brien Flow")).toBe("'O''Brien Flow'");
  });

  it("round-trips any string as exactly one literal (property)", async () => {
    await fc.assert(
      fc.property(fc.string(), (value) => {
        const [parsed, rest] = readQuoted(odataString(value));
        expect(parsed).toBe(value);
        expect(rest).toBe("");
      }),
    );
  });
});

describe("odataKey", () => {
  it("builds single and composite keys", () => {
    expect(odataKey("MyPackage")).toBe("('MyPackage')");
    expect(odataKey({ Id: "Flow1", Version: "active" })).toBe("(Id='Flow1',Version='active')");
    expect(odataKey(42)).toBe("(42)");
    expect(odataKey(true)).toBe("(true)");
  });

  it("rejects invalid property names and empty composites", () => {
    expect(() => odataKey({ "Id')/x": "a" })).toThrow(ODataInputError);
    expect(() => odataKey({})).toThrow(ODataInputError);
    expect(() => odataKey(Number.NaN)).toThrow(ODataInputError);
  });

  it("never emits a path separator, query or fragment, and decodes to the original value (property)", async () => {
    await fc.assert(
      fc.property(fc.string(), (value) => {
        const literal = odataKeyLiteral(value);
        expect(literal).not.toMatch(/[/?#\\]/);
        const [decoded, rest] = readQuoted(decodeURIComponent(literal));
        expect(decoded).toBe(value);
        expect(rest).toBe("");
      }),
    );
  });

  it("keeps composite keys at exactly the declared properties (property)", async () => {
    await fc.assert(
      fc.property(fc.string(), fc.string(), (id, version) => {
        const key = decodeURIComponent(odataKey({ Id: id, Version: version }));
        expect(key.startsWith("(Id=")).toBe(true);
        const [first, afterFirst] = readQuoted(key.slice("(Id=".length));
        expect(first).toBe(id);
        expect(afterFirst.startsWith(",Version=")).toBe(true);
        const [second, end] = readQuoted(afterFirst.slice(",Version=".length));
        expect(second).toBe(version);
        expect(end).toBe(")");
      }),
    );
  });
});

describe("odataKeyValue", () => {
  it("reads a property of the key that odataKeyFromInput builds", () => {
    expect(odataKeyValue("Flow1", "Id")).toBe("Flow1");
    expect(odataKeyValue("('It''s')", "Id")).toBe("It's");
    // Without parentheses it is a plain id, quotes included, and SAP gets it like that too.
    expect(odataKeyValue("'Flow1'", "Id")).toBe("'Flow1'");
    expect(odataKeyValue("(Id='Flow1',Version='active')", "Version")).toBe("active");
    expect(odataKeyValue("Id='Flow1',Number=7L", "Number")).toBe("7L");
    expect(odataKeyValue("Id='Flow1',Version='active'", "Name")).toBeUndefined();
  });

  it("has no value for input that is no key", () => {
    for (const input of ["Id='a' or Id='b'", "Id='a", ""]) expect(odataKeyValue(input, "Id"), input).toBeUndefined();
  });
});

describe("odataKeyFromInput", () => {
  it.each([
    ["MyPackage", "('MyPackage')"],
    ["Flow(1)", "('Flow(1)')"],
    ["O'Brien", "('O''Brien')"],
    ["('1001')", "('1001')"],
    ["(1001)", "(1001)"],
    ["Id='Flow1',Version='active'", "(Id='Flow1',Version='active')"],
    ["(Id='Flow1', Version='active')", "(Id='Flow1',Version='active')"],
    ["(Id='It''s',Version='1')", "(Id='It''s',Version='1')"],
    ["(Guid=guid'0b3a6c1e-2f4d-4a5b-8c9d-0e1f2a3b4c5d')", "(Guid=guid'0b3a6c1e-2f4d-4a5b-8c9d-0e1f2a3b4c5d')"],
    ["(Id='a/b')", "(Id='a%2Fb')"],
  ])("accepts %s", (input, expected) => {
    expect(odataKeyFromInput(input)).toBe(expected);
  });

  it.each([
    "Id='x')/../../IntegrationRuntimeArtifacts('X'",
    "('1')/../../../management/v1/ImportContent(')",
    "Id='unterminated",
    "Id=unquoted-value",
    "(Id='a';drop)",
    "",
  ])("rejects %j", (input) => {
    expect(() => odataKeyFromInput(input)).toThrow(ODataInputError);
  });

  it("never produces a path separator for arbitrary input (property)", async () => {
    await fc.assert(
      fc.property(fc.string(), (input) => {
        try {
          const key = odataKeyFromInput(input);
          expect(key.startsWith("(")).toBe(true);
          expect(key.endsWith(")")).toBe(true);
          expect(key).not.toMatch(/[/?#\\]/);
        } catch (err) {
          expect(err).toBeInstanceOf(ODataInputError);
        }
      }),
    );
  });
});

describe("filters and path segments", () => {
  it("builds escaped comparisons and joins clauses", () => {
    expect(odataEq("IntegrationFlowName", "x' or Status eq 'FAILED")).toBe(
      "IntegrationFlowName eq 'x'' or Status eq ''FAILED'",
    );
    expect(odataEq("Count", 3)).toBe("Count eq 3");
    expect(odataAnd(odataEq("A", "1"), undefined, false, odataEq("B", "2"))).toBe("A eq '1' and B eq '2'");
    expect(odataAnd(undefined, "")).toBeUndefined();
    expect(() => odataEq("Name) or (1 eq 1", "x")).toThrow(ODataInputError);
  });

  it("encodes path segments and rejects dot segments", () => {
    expect(pathSegment("orders/created")).toBe("orders%2Fcreated");
    expect(pathSegment(7)).toBe("7");
    for (const bad of ["", ".", ".."]) expect(() => pathSegment(bad)).toThrow(ODataInputError);
  });

  it("keeps every encoded segment inside one path segment (property)", async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1 }), (value) => {
        fc.pre(value !== "." && value !== "..");
        const url = new URL(`https://sap.example.test/base/${pathSegment(value)}/tail`);
        expect(url.pathname.startsWith("/base/")).toBe(true);
        expect(url.pathname.endsWith("/tail")).toBe(true);
        expect(url.pathname.split("/")).toHaveLength(4);
      }),
    );
  });
});
