/**
 * tests/core/xml.test.ts
 *
 * The XML reader of docs/adr/0019: a tree of plain data, and no way for a document to declare an entity,
 * to fetch something or to exhaust the server.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readXml, XmlError } from "../../src/core/xml.js";

const LIMITS = { maxDepth: 10, maxElements: 100 };
const read = (document: string) => readXml(document, LIMITS);
const HEAD = `<?xml version="1.0" encoding="UTF-8"?>`;

describe("reading an XML document", () => {
  it("gives elements, attributes and text without prefixes", () => {
    const root = read(
      `\uFEFF${HEAD}\n<!-- a > comment -->\n<bpmn2:flow xmlns:bpmn2='urn:acme' id = "f1" ifl:type="Sender" >` +
        `<ifl:property><key>address</key><value>/acme</value></ifl:property ><empty/><?skip <this>?></bpmn2:flow>\n`,
    );
    expect(root.name).toBe("flow");
    expect({ ...root.attributes }).toEqual({ bpmn2: "urn:acme", id: "f1", type: "Sender" });
    expect(root.children.map(({ name }) => name)).toEqual(["property", "empty"]);
    expect(root.children[0]?.children.map(({ name, text }) => [name, text])).toEqual([
      ["key", "address"],
      ["value", "/acme"],
    ]);
  });

  it("reads the five entities, characters by number and CDATA, each once", () => {
    const { text, attributes } = read(
      `<a q="&quot;&apos;&#65;">1 &lt; 2 &amp;amp; &#x1F600;<![CDATA[<b>&amp;</b>]]><!-- no --> end</a>`,
    );
    expect(text).toBe("1 < 2 &amp; \u{1F600}<b>&amp;</b> end");
    expect(attributes["q"]).toBe(`"'A`);
  });

  it("takes any name for an attribute without touching the object", () => {
    const { attributes } = read(`<a __proto__="x" constructor="y"/>`);
    expect(Object.keys(attributes)).toEqual(["__proto__", "constructor"]);
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
  });

  it.each<[string, string, RegExp]>([
    ["a document type", `<!DOCTYPE a><a/>`, /document type/],
    [
      "entities that grow",
      `${HEAD}<!DOCTYPE a [<!ENTITY x "xxxx"><!ENTITY y "&x;&x;&x;">]><a>&y;</a>`,
      /document type/,
    ],
    ["a file from outside", `<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>`, /document type/],
    ["a declaration inside the document", `<a><!ENTITY x "y"></a>`, /document type/],
    ["an entity without a declaration", `<a>&x;</a>`, /isn't declared/],
    ["an ampersand alone", `<a>a & b</a>`, /isn't declared/],
    ["a character that XML doesn't have", `<a>&#0;</a>`, /no character/],
    ["half a surrogate pair", `<a>&#xD800;</a>`, /no character/],
    ["a number beyond Unicode", `<a>&#x110000;</a>`, /no character/],
    ["too many levels", `${"<a>".repeat(11)}${"</a>".repeat(11)}`, /more than 10 levels/],
    ["too many elements", `<a>${"<b/>".repeat(100)}</a>`, /more than 100 elements/],
    ["a wrong end tag", `<a><b></a></b>`, /fits no start tag/],
    ["another prefix at the end", `<x:a></y:a>`, /fits no start tag/],
    ["an end tag alone", `</a>`, /fits no start tag/],
    ["an open element", `<a><b></b>`, /incomplete/],
    ["nothing", ``, /incomplete/],
    ["two documents", `<a/><b/>`, /second document element/],
    ["text before the document", `text<a/>`, /outside/],
    ["CDATA after the document", `<a/><![CDATA[ ]]>`, /outside/],
    ["an open comment", `<a><!-- </a>`, /no -->/],
    ["an attribute without quotes", `<a b=c/>`, /damaged attribute/],
    ["an attribute without a value", `<a b/>`, /damaged attribute/],
    ["attributes without a space", `<a b="1"c="2"/>`, /damaged attribute/],
    ["a tag inside an attribute", `<a b="<c>"/>`, /damaged attribute/],
    ["an attribute that never ends", `<a b="c>`, /no " at the end/],
    ["a tag without a name", `<a>< b/></a>`, /missing name/],
    ["a damaged tag", `<a / >`, /damaged tag/],
  ])("refuses %s", (_what, document, reason) => {
    expect(() => read(document)).toThrow(XmlError);
    expect(() => read(document)).toThrow(reason);
  });

  it("answers any text with a tree or an XmlError", async () => {
    const piece = fc.constantFrom(
      "<",
      ">",
      "/",
      "a",
      "b",
      " ",
      "=",
      '"',
      "'",
      "&",
      "&lt;",
      "<a>",
      "</a>",
      "<!--",
      "-->",
      "<![CDATA[",
      "]]>",
      "<?",
      "?>",
      "!",
    );
    await fc.assert(
      fc.property(fc.array(piece, { maxLength: 30 }), (pieces) => {
        try {
          expect(read(pieces.join("")).name).toBeTypeOf("string");
        } catch (err) {
          expect(err).toBeInstanceOf(XmlError);
        }
      }),
      { numRuns: 2_000 },
    );
  });
});
