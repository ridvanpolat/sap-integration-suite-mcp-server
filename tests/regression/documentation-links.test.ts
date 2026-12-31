/**
 * tests/regression/documentation-links.test.ts
 *
 * Links between the documents of the repository lead somewhere: the file exists, and it has the
 * heading that the link names. Two entries of the README's contents led nowhere.
 */

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");

const DIRECTORIES = ["docs", "deploy", ".github"];
const documents = [
  ...["README.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md"],
  ...DIRECTORIES.flatMap((directory) =>
    readdirSync(path.join(ROOT, directory), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".md"))
      .map((file) => `${directory}/${file.split(path.sep).join("/")}`),
  ),
];

/** The text without code, where brackets and `#` mean something else. */
const prose = (markdown: string) =>
  markdown.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, (code) => code.replace(/[[\]()]/g, ""));

/** Anchors GitHub gives the headings of a document; a repeated heading gets a number. */
function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const text = markdown.replace(/^(```|~~~)[\s\S]*?^\1/gm, "");
  for (const [, heading = ""] of text.matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const plain = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    const slug = plain
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    let anchor = slug;
    for (let n = 1; anchors.has(anchor); n++) anchor = `${slug}-${n}`;
    anchors.add(anchor);
  }
  return anchors;
}

/** What a link leads to: the text of a file, nothing for a folder; undefined when it isn't there. */
function read(target: string): string | undefined {
  try {
    return readFileSync(target, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EISDIR" ? "" : undefined;
  }
}

function deadLinks(file: string, markdown = readFileSync(path.join(ROOT, file), "utf8")): string[] {
  const targets = [...prose(markdown).matchAll(/\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)*)(?:\s+"[^"]*")?\)/g)].map(
    (m) => m[1] ?? "",
  );
  return targets
    .filter((target) => !/^[a-z][a-z+.-]*:/i.test(target))
    .filter((target) => {
      const [relative = "", anchor] = target.split("#");
      const linked = relative
        ? path.resolve(ROOT, path.dirname(file), decodeURIComponent(relative))
        : path.join(ROOT, file);
      const text = linked.startsWith(ROOT) ? read(linked) : undefined;
      if (text === undefined) return true;
      if (!anchor || !linked.endsWith(".md")) return false;
      return !anchorsOf(text).has(decodeURIComponent(anchor));
    });
}

describe("documentation links", () => {
  it("covers the documents of the repository", () => {
    expect(documents).toEqual(expect.arrayContaining(["README.md", "docs/operations.md", "docs/adr/README.md"]));
  });

  it.each(documents)("%s links only to files and headings that exist", (file) => {
    expect(deadLinks(file)).toEqual([]);
  });

  it("finds a dead link", () => {
    const dead = ["docs/gone.md", "#gone", "docs/operations.md#gone", "../gone.md"];
    const alive = ["docs", "docs/adr/README.md", "docs/operations.md#5-logs", "https://example.test/gone"];
    expect(deadLinks("README.md", [...dead, ...alive].map((target) => `[link](${target})`).join(" "))).toEqual(dead);
  });

  it("names headings as GitHub does", () => {
    expect(anchorsOf("# A `b` & C\n\n## A\n\n## A\n\n```\n# no heading\n```\n")).toEqual(
      new Set(["a-b--c", "a", "a-1"]),
    );
  });
});
