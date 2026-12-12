// The virtual block tree: what the renderer wants the Notion page to hold. Each node is one
// Notion block (its type and type-specific content) under a stable key, so a node that keeps its
// key between renders keeps its Notion block, and only changed content is written.
import type { NotionColor, RichText } from "../notion/rich-text.js";

export type BlockType =
  | "paragraph"
  | "heading_1"
  | "heading_2"
  | "heading_3"
  | "bulleted_list_item"
  | "numbered_list_item"
  | "to_do"
  | "toggle"
  | "quote"
  | "callout"
  | "code"
  | "divider"
  | "image"
  | "bookmark"
  | "equation"
  | "table"
  | "table_row"
  | "column_list"
  | "column";

/** How a user's edit to this block in Notion flows back into OpenUI state. */
export type Control =
  /** A to-do the user ticks: a checkbox, switch or selection item. */
  | { kind: "check"; onChange(checked: boolean): void }
  /** A to-do that runs an action when ticked, then unticks itself. */
  | { kind: "press"; onPress(): void }
  /** Editable text (an input): the plain text the user typed. `placeholder` reads as empty. */
  | { kind: "text"; placeholder?: string; onChange(text: string): void }
  /** A date mention the user picks (`@today`, `@Dec 24`...). */
  | { kind: "date"; onChange(start: string | null, end: string | null): void }
  /** A table whose body cells the user edits; rows are plain text, header row excluded. */
  | { kind: "table"; onChange(rows: string[][]): void };

/** Content made by the writer at write time: a chart drawn to PNG and uploaded to Notion. */
export interface Upload {
  filename: string;
  contentType: "image/png" | "image/svg+xml";
  /** Same hash, same image: unchanged charts are not uploaded again. */
  hash: string;
  render(): Uint8Array | Promise<Uint8Array>;
  caption: RichText[];
}

export interface VBlock {
  key: string;
  type: BlockType;
  /** Type-specific content without children, as sent to Notion (`{ rich_text, color }`...). */
  data: Record<string, unknown>;
  children: VBlock[];
  control?: Control;
  upload?: Upload;
}

let warnedKeys = new Set<string>();

export function block(
  key: string,
  type: BlockType,
  data: Record<string, unknown> = {},
  children: VBlock[] = [],
  extra: Partial<Pick<VBlock, "control" | "upload">> = {},
): VBlock {
  return { key, type, data, children, ...extra };
}

/** Types whose blocks Notion lets hold children. */
export const CAN_HAVE_CHILDREN = new Set<BlockType>([
  "paragraph",
  "bulleted_list_item",
  "numbered_list_item",
  "to_do",
  "toggle",
  "quote",
  "callout",
  "column_list",
  "column",
  "table",
  // headings only when toggleable; handled by the caller
]);

/** Types that Notion only creates together with their children in one request. */
export const CREATED_WITH_CHILDREN = new Set<BlockType>(["column_list", "table"]);

// ─── Small builders the component mappers share ───

export const paragraph = (key: string, rich_text: RichText[], color?: NotionColor, children: VBlock[] = []) =>
  block(key, "paragraph", color && color !== "default" ? { rich_text, color } : { rich_text }, children);

export const heading = (key: string, level: 1 | 2 | 3, rich_text: RichText[], children?: VBlock[]) =>
  block(
    key,
    `heading_${level}` as BlockType,
    children ? { rich_text, is_toggleable: true } : { rich_text },
    children ?? [],
  );

export const divider = (key: string) => block(key, "divider", {});

export function callout(
  key: string,
  rich_text: RichText[],
  emoji: string,
  color: NotionColor = "gray_background",
  children: VBlock[] = [],
) {
  return block(key, "callout", { rich_text, icon: { type: "emoji", emoji }, color }, children);
}

export const toggle = (key: string, rich_text: RichText[], children: VBlock[]) =>
  block(key, "toggle", { rich_text }, children);

export function todo(key: string, rich_text: RichText[], checked: boolean, control?: Control) {
  return block(key, "to_do", { rich_text, checked }, [], control ? { control } : {});
}

/** Rows of 2..N columns. A single item is returned as is: Notion needs two columns. */
export function columns(key: string, cols: VBlock[][], perRow = 3): VBlock[] {
  const filled = cols.filter((c) => c.length > 0);
  if (filled.length === 0) return [];
  if (filled.length === 1) return filled[0];
  const rows: VBlock[] = [];
  for (let r = 0; r * perRow < filled.length; r++) {
    const slice = filled.slice(r * perRow, r * perRow + perRow);
    if (slice.length === 1) {
      rows.push(...slice[0]);
      continue;
    }
    rows.push(
      block(
        `${key}:row${r}`,
        "column_list",
        {},
        slice.map((content, i) => block(`${key}:row${r}:col${i}`, "column", {}, content)),
      ),
    );
  }
  return rows;
}

/** Testing hook: reset warning dedupe. */
export function resetWarnings() {
  warnedKeys = new Set();
}

export function warnOnce(key: string, message: string) {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  if (process.env.OPENUI_NOTION_DEBUG) console.warn(`[openui-notion] ${message}`);
}
