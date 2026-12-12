// Markdown to Notion blocks, for MarkDownRenderer, TextContent and card bodies.
// Covers headings, paragraphs, bulleted/numbered/task lists (nested), quotes, code fences,
// dividers, pipe tables, images on their own line and $$ equations. Inline styling goes
// through inlineMarkdown. Keys are by block position, so a block keeps its key as text streams.
import { inlineMarkdown, isHttpUrl, text, type RichText } from "../notion/rich-text.js";
import { codeLanguage } from "./languages.js";
import { block, divider, heading, paragraph, type VBlock } from "./vblock.js";

interface ListFrame {
  indent: number;
  block: VBlock;
}

export function markdownBlocks(source: string, key: string): VBlock[] {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out: VBlock[] = [];
  let n = 0;
  const nextKey = () => `${key}:md${n++}`;
  let para: string[] = [];
  let lists: ListFrame[] = [];

  const flushPara = () => {
    if (!para.length) return;
    const only = para.join("\n").trim();
    // A link alone on its line becomes a bookmark, as when pasting a link in Notion
    const bare = /^<?(https?:\/\/\S+?)>?$/.exec(only) ?? /^\[[^\]]*\]\((https?:\/\/[^)\s]+)\)$/.exec(only);
    if (bare && isHttpUrl(bare[1])) out.push(block(nextKey(), "bookmark", { url: bare[1], caption: [] }));
    else out.push(paragraph(nextKey(), inlineMarkdown(para.join("\n"))));
    para = [];
  };
  const flushLists = () => {
    lists = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Code fence: runs to the closing fence, or to the end while streaming
    const fence = /^(\s*)(```|~~~)\s*([\w#+.-]*)/.exec(line);
    if (fence) {
      flushPara();
      flushLists();
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !lines[j].trim().startsWith(fence[2])) body.push(lines[j++]);
      out.push(codeBlock(nextKey(), body.join("\n"), fence[3]));
      i = j;
      continue;
    }
    if (!trimmed) {
      flushPara();
      flushLists();
      continue;
    }
    if (/^\$\$/.test(trimmed)) {
      flushPara();
      flushLists();
      let expr = trimmed.slice(2);
      let j = i;
      while (!expr.trimEnd().endsWith("$$") && j + 1 < lines.length) expr += "\n" + lines[++j];
      i = j;
      out.push(block(nextKey(), "equation", { expression: expr.replace(/\$\$\s*$/, "").trim().slice(0, 1000) }));
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (h) {
      flushPara();
      flushLists();
      const level = Math.min(h[1].length, 3) as 1 | 2 | 3;
      out.push(heading(nextKey(), level, inlineMarkdown(h[2].replace(/\s+#+\s*$/, ""))));
      continue;
    }
    if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) {
      flushPara();
      flushLists();
      out.push(divider(nextKey()));
      continue;
    }
    if (trimmed.startsWith(">")) {
      flushPara();
      flushLists();
      const quote: string[] = [];
      let j = i;
      while (j < lines.length && lines[j].trim().startsWith(">")) quote.push(lines[j++].trim().replace(/^(?:>\s?)+/, "")); // nested quotes are flattened
      i = j - 1;
      out.push(block(nextKey(), "quote", { rich_text: inlineMarkdown(quote.join("\n")) }));
      continue;
    }
    const img = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(trimmed);
    if (img && isHttpUrl(img[2])) {
      flushPara();
      flushLists();
      out.push(imageBlock(nextKey(), img[2], img[1]));
      continue;
    }
    if (trimmed.startsWith("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      flushPara();
      flushLists();
      const rows: string[][] = [];
      let j = i;
      while (j < lines.length && lines[j].trim().startsWith("|")) {
        if (j !== i + 1) rows.push(splitRow(lines[j]));
        j++;
      }
      i = j - 1;
      out.push(tableBlock(nextKey(), rows.map((r) => r.map((c) => inlineMarkdown(c))), true));
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(\[( |x|X)\]\s+)?(.*)$/.exec(line);
    if (item) {
      flushPara();
      const indent = item[1].replace(/\t/g, "  ").length;
      const rich = inlineMarkdown(item[5]);
      const k = nextKey();
      const b = item[3]
        ? block(k, "to_do", { rich_text: rich, checked: item[4] !== " " })
        : /\d/.test(item[2])
          ? block(k, "numbered_list_item", { rich_text: rich })
          : block(k, "bulleted_list_item", { rich_text: rich });
      while (lists.length && lists[lists.length - 1].indent >= indent) lists.pop();
      const parent = lists[lists.length - 1];
      if (parent) parent.block.children.push(b);
      else out.push(b);
      lists.push({ indent, block: b });
      continue;
    }
    flushLists();
    para.push(trimmed);
  }
  flushPara();
  return out;
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

export function codeBlock(key: string, code: string, language: string): VBlock {
  return block(key, "code", { rich_text: text(code.slice(0, 2000 * 100)), language: codeLanguage(language) });
}

export function imageBlock(key: string, url: string, caption?: string): VBlock {
  const data: Record<string, unknown> = { type: "external", external: { url } };
  if (caption) data.caption = text(caption);
  return block(key, "image", data);
}

/** A Notion table. Rows are padded to the widest row; the first row is the header. */
export function tableBlock(key: string, rows: RichText[][][], header: boolean, rowHeader = false): VBlock {
  const width = Math.max(1, ...rows.map((r) => r.length));
  return block(
    key,
    "table",
    { table_width: width, has_column_header: header, has_row_header: rowHeader },
    rows.map((cells, i) =>
      block(`${key}:r${i}`, "table_row", {
        cells: Array.from({ length: width }, (_, c) => cells[c] ?? []),
      }),
    ),
  );
}
