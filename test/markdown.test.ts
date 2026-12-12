import { describe, expect, it } from "vitest";
import { markdownBlocks } from "../src/render/markdown.js";
import { codeLanguage } from "../src/render/languages.js";
import { inlineMarkdown, plainText } from "../src/notion/rich-text.js";

const shape = (bs: any[]): any[] => bs.map((b) => (b.children.length ? [b.type, shape(b.children)] : b.type));

describe("markdown to blocks", () => {
  it("maps headings, lists, quotes, code, tables and dividers", () => {
    const md = "# Title\n\nSome text\n\n- a\n  - a1\n- b\n\n1. one\n2. two\n\n- [x] done\n- [ ] todo\n\n> quote\n\n```py\nprint(1)\n```\n\n---\n\n| h1 | h2 |\n|---|---|\n| 1 | 2 |";
    expect(shape(markdownBlocks(md, "k"))).toEqual([
      "heading_1",
      "paragraph",
      ["bulleted_list_item", ["bulleted_list_item"]],
      "bulleted_list_item",
      "numbered_list_item",
      "numbered_list_item",
      "to_do",
      "to_do",
      "quote",
      "code",
      "divider",
      ["table", ["table_row", "table_row"]],
    ]);
  });

  it("gives every block a stable key", () => {
    const a = markdownBlocks("# A\n\ntext", "x").map((b) => b.key);
    const b = markdownBlocks("# A\n\ntext\n\nmore", "x").map((b) => b.key);
    expect(b.slice(0, 2)).toEqual(a);
  });

  it("keeps code language names Notion accepts", () => {
    const [code] = markdownBlocks("```ts\nlet a = 1\n```", "c");
    expect(code.data.language).toBe("typescript");
    expect(plainText(code.data.rich_text)).toBe("let a = 1");
    expect(codeLanguage("sh")).toBe("shell");
    expect(codeLanguage("brainfuck-ish")).toBe("plain text");
  });
});

describe("links", () => {
  it("turns a link alone on its line into a bookmark", () => {
    const bs = markdownBlocks("Read this:\n\nhttps://www.openui.com/docs\n\n[Spec](https://example.com/spec)", "b");
    expect(bs.map((b) => b.type)).toEqual(["paragraph", "bookmark", "bookmark"]);
    expect(bs[1].data.url).toBe("https://www.openui.com/docs");
    expect(bs[2].data.url).toBe("https://example.com/spec");
  });
});

describe("edge cases", () => {
  it("drops unsafe links but keeps their text", () => {
    const r = inlineMarkdown("[d](javascript:alert(1)) e");
    expect(plainText(r)).toBe("d e");
    expect(JSON.stringify(r)).not.toContain("javascript");
  });

  it("keeps parentheses inside link URLs", () => {
    const r = inlineMarkdown("[wiki](https://en.wikipedia.org/wiki/Notion_(app)) ok") as any[];
    expect(r[0].text.link.url).toBe("https://en.wikipedia.org/wiki/Notion_(app)");
    expect(plainText(r)).toBe("wiki ok");
  });

  it("flattens nested quotes", () => {
    const [q] = markdownBlocks("> > x\n> y", "q");
    expect(q.type).toBe("quote");
    expect(plainText(q.data.rich_text)).toBe("x\ny");
  });
});
