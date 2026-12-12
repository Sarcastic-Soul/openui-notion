import { describe, expect, it } from "vitest";
import { dateMention, findDateMention, inlineMarkdown, join, plainText, text, MAX_ITEMS } from "../src/notion/rich-text.js";

const content = (r: any) => r.text?.content;

describe("rich text", () => {
  it("splits long text at Notion's 2000 character limit", () => {
    const parts = text("x".repeat(4500));
    expect(parts.map((p) => content(p).length)).toEqual([2000, 2000, 500]);
  });

  it("joins runs with the same style and caps the array at 100 items", () => {
    expect(join(text("a"), text("b"))).toHaveLength(1);
    expect(content(join(text("a"), text("b"))[0])).toBe("ab");
    const many = join(...Array.from({ length: 150 }, (_, i) => text(String(i), i % 2 ? { bold: true } : {})));
    expect(many.length).toBeLessThanOrEqual(MAX_ITEMS);
    expect(plainText(many)).toContain("149");
  });

  it("reads inline markdown", () => {
    const r = inlineMarkdown("Plain **bold** _it_ `code` [link](https://x.dev) ~~gone~~");
    const styled = Object.fromEntries(r.map((x: any) => [x.text.content, { ...x.annotations, href: x.text.link?.url }]));
    expect(styled.bold.bold).toBe(true);
    expect(styled.it.italic).toBe(true);
    expect(styled.code.code).toBe(true);
    expect(styled.link.href).toBe("https://x.dev");
    expect(styled.gone.strikethrough).toBe(true);
  });

  it("finds date mentions in what a user typed", () => {
    const typed = [{ type: "text", text: { content: "on " }, plain_text: "on " }, dateMention("2026-12-24")];
    expect(findDateMention(typed)).toEqual({ start: "2026-12-24", end: null });
    expect(findDateMention(text("no date"))).toBeNull();
  });
});
