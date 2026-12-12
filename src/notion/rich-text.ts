// Notion rich text: building it from strings and inline markdown, and reading it back.
// Limits from Notion's request limits: 2000 characters per text item, 100 items per array.

export type NotionColor =
  | "default"
  | "gray"
  | "brown"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple"
  | "pink"
  | "red"
  | `${"gray" | "brown" | "orange" | "yellow" | "green" | "blue" | "purple" | "pink" | "red"}_background`;

export interface Annotations {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
  code?: boolean;
  color?: NotionColor;
}

export type RichText =
  | {
      type: "text";
      text: { content: string; link?: { url: string } | null };
      annotations?: Annotations;
    }
  | {
      type: "mention";
      mention: { type: "date"; date: { start: string; end?: string | null } };
      annotations?: Annotations;
    }
  | { type: "equation"; equation: { expression: string }; annotations?: Annotations };

export const MAX_TEXT = 2000;
export const MAX_ITEMS = 100;

/** One text item per 2000-character slice, so long strings stay valid. */
export function text(content: string, annotations?: Annotations, link?: string): RichText[] {
  if (!content) return [];
  const out: RichText[] = [];
  for (let i = 0; i < content.length; i += MAX_TEXT) {
    const item: RichText = { type: "text", text: { content: content.slice(i, i + MAX_TEXT) } };
    if (link && isHttpUrl(link)) item.text.link = { url: link };
    if (annotations && Object.keys(annotations).length) item.annotations = { ...annotations };
    out.push(item);
  }
  return out;
}

export const bold = (s: string, color?: NotionColor) => text(s, color ? { bold: true, color } : { bold: true });
export const gray = (s: string) => text(s, { color: "gray" });

export function dateMention(start: string, end?: string | null): RichText {
  return { type: "mention", mention: { type: "date", date: end ? { start, end } : { start } } };
}

export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2000) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** Joins rich text arrays, merges neighbours with the same style and caps the item count. */
export function join(...parts: (RichText[] | null | undefined | false)[]): RichText[] {
  const flat = parts.filter(Boolean).flat() as RichText[];
  const merged: RichText[] = [];
  for (const item of flat) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.type === "text" &&
      item.type === "text" &&
      sameStyle(prev, item) &&
      prev.text.content.length + item.text.content.length <= MAX_TEXT
    ) {
      merged[merged.length - 1] = {
        ...prev,
        text: { ...prev.text, content: prev.text.content + item.text.content },
      };
    } else merged.push(item);
  }
  if (merged.length <= MAX_ITEMS) return merged;
  // Too many styled runs: keep the first 99 and flatten the rest into plain text slices
  const head = merged.slice(0, MAX_ITEMS - 1);
  const rest = plainText(merged.slice(MAX_ITEMS - 1)).slice(0, MAX_TEXT);
  return [...head, ...text(rest)];
}

function sameStyle(a: RichText, b: RichText): boolean {
  const la = a.type === "text" ? (a.text.link?.url ?? null) : null;
  const lb = b.type === "text" ? (b.text.link?.url ?? null) : null;
  return la === lb && JSON.stringify(a.annotations ?? {}) === JSON.stringify(b.annotations ?? {});
}

/** The visible text of rich text we wrote or Notion returned. */
export function plainText(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return items
    .map((item: any) => {
      if (typeof item?.plain_text === "string") return item.plain_text;
      if (item?.type === "text") return item.text?.content ?? "";
      if (item?.type === "mention" && item.mention?.type === "date") {
        const d = item.mention.date;
        return d?.end ? `${d.start} → ${d.end}` : (d?.start ?? "");
      }
      if (item?.type === "equation") return item.equation?.expression ?? "";
      return "";
    })
    .join("");
}

/** The first date mention in rich text, if any. */
export function findDateMention(items: unknown): { start: string; end: string | null } | null {
  if (!Array.isArray(items)) return null;
  for (const item of items as any[]) {
    if (item?.type === "mention" && item.mention?.type === "date" && item.mention.date?.start)
      return { start: item.mention.date.start, end: item.mention.date.end ?? null };
  }
  return null;
}

// ─── Inline markdown ───

const INLINE =
  /(\*\*\*([^*]+)\*\*\*)|(\*\*([^*]+)\*\*)|(__([^_]+)__)|(~~([^~]+)~~)|(`([^`]+)`)|(\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\))|(\*([^*\s][^*]*)\*)|(_([^_\s][^_]*)_)|(\$([^$\n]+)\$)/g;

/** Inline markdown (bold, italic, strike, code, links, $math$) to rich text. */
export function inlineMarkdown(source: string, base: Annotations = {}): RichText[] {
  const out: RichText[][] = [];
  let last = 0;
  const s = String(source ?? "");
  for (const m of s.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push(text(s.slice(last, at), base));
    if (m[1]) out.push(inlineMarkdown(m[2], { ...base, bold: true, italic: true }));
    else if (m[3]) out.push(inlineMarkdown(m[4], { ...base, bold: true }));
    else if (m[5]) out.push(inlineMarkdown(m[6], { ...base, bold: true }));
    else if (m[7]) out.push(inlineMarkdown(m[8], { ...base, strikethrough: true }));
    else if (m[9]) out.push(text(m[10], { ...base, code: true }));
    else if (m[11]) out.push(text(m[12], base, m[13]));
    else if (m[14]) out.push(inlineMarkdown(m[15], { ...base, italic: true }));
    else if (m[16]) out.push(inlineMarkdown(m[17], { ...base, italic: true }));
    else if (m[18]) out.push([{ type: "equation", equation: { expression: m[19].slice(0, 1000) } }]);
    last = at + m[0].length;
  }
  if (last < s.length) out.push(text(s.slice(last), base));
  return join(...out);
}

/** Turns any value the runtime gives a text prop into display text. */
export function str(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(str).join(", ");
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}
