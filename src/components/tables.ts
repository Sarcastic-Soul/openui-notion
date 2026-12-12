// Tables: Table (column-oriented data) and EditableTable become native Notion tables.
// EditableTable stays live: cell edits in Notion flow back into the form state, and a
// "Save changes" to-do submits them like the web's Save button.
import type { ElementNode } from "@openuidev/lang-core";
import { isElementNode } from "@openuidev/lang-core";
import { bold, gray, join, str, text, type RichText } from "../notion/rich-text.js";
import { plainOf, type NotionComponent } from "../render/context.js";
import { tableBlock } from "../render/markdown.js";
import { todo, toggle, type VBlock } from "../render/vblock.js";

type P = Record<string, any>;
const props = (n: ElementNode) => n.props as P;

function formatNumber(v: unknown): string {
  if (typeof v === "number") return Number.isInteger(v) ? v.toLocaleString("en-US") : v.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return str(v);
}

const BUTTONS = new Set(["Button", "IconButton"]);

const Table: NotionComponent = {
  blocks(n, ctx) {
    const cols = (Array.isArray(props(n).columns) ? props(n).columns : []).filter(isElementNode) as ElementNode[];
    if (!cols.length) return [];
    const data = cols.map((c) => {
      const d = (c.props as P).data;
      return Array.isArray(d) ? d : d == null ? [] : [d];
    });
    const height = Math.max(0, ...data.map((d) => d.length));
    const header = cols.map((c) => bold(str((c.props as P).label)));
    const actions: VBlock[] = [];
    const rows: RichText[][][] = [header];
    for (let r = 0; r < height; r++) {
      rows.push(
        cols.map((c, ci) => {
          const v = data[ci][r];
          if (isElementNode(v) && BUTTONS.has(v.typeName)) {
            // Table cells can't hold to-dos: the button runs from a to-do below the table
            const vp = v.props as P;
            const label = str(vp.label ?? vp.name);
            const rowName = plainOf(data[0][r]) || `Row ${r + 1}`;
            actions.push(
              todo(`${ctx.key}:act${r}.${ci}`, join(text(`${rowName}: `), bold(label)), false, {
                kind: "press",
                onPress: () => ctx.trigger(label, vp.action ?? undefined),
              }),
            );
            return text(`▸ ${label}`, { color: "gray" });
          }
          if (isElementNode(v)) return ctx.inline(v);
          return text((c.props as P).type === "number" ? formatNumber(v) : str(v));
        }),
      );
    }
    const out = [tableBlock(ctx.key, rows, true)];
    if (actions.length) out.push(toggle(ctx.sub("actions"), join(text("Row actions "), gray("(tick one to run it)")), actions));
    return out;
  },
};

const Col: NotionComponent = {
  // A Col outside a Table: a one-column table
  blocks: (n, ctx) => Table.blocks!({ ...n, props: { columns: [n] } }, ctx),
};

interface EditableColumn {
  type: string;
  key?: string;
  header?: string;
  options?: { value: string; label: string }[];
}

const EditableTable: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const name = str(p.name) || "table";
    const columns = (Array.isArray(p.columns) ? p.columns : []) as EditableColumn[];
    if (!columns.length) return [];
    // react-ui keeps the table's rows under its own name, in a form of the same name
    const form = ctx.with({ formName: name });
    const stored = form.getFieldValue(name);
    const rows = (Array.isArray(stored) ? stored : Array.isArray(p.data) ? p.data : []) as { id: string; values: unknown[] }[];
    const label = (c: EditableColumn) => {
      if (c.type === "select") return c.options?.map((o) => o.label).join(" / ") ?? "";
      return "";
    };
    const header = columns.map((c) => join(bold(str(c.header || c.key)), label(c) ? gray(` (${label(c)})`) : null));
    const body = rows.map((r) => columns.map((c, i) => {
      const v = r.values?.[i];
      if (c.type === "select") return text(c.options?.find((o) => o.value === v)?.label ?? str(v));
      return text(str(v));
    }));
    const table = tableBlock(ctx.key, [header, ...body], true);
    table.control = {
      kind: "table",
      onChange(edited) {
        if (ctx.isStreaming) return;
        const next = rows.map((r, ri) => ({
          id: r.id,
          values: columns.map((c, ci) => {
            const cell = edited[ri]?.[ci] ?? str(r.values?.[ci]);
            if (c.type === "number") {
              const num = Number(cell.replace(/[, ]/g, ""));
              return cell.trim() === "" || Number.isNaN(num) ? cell : num;
            }
            if (c.type === "select") return c.options?.find((o) => o.label === cell || o.value === cell)?.value ?? cell;
            return cell;
          }),
        }));
        form.setFieldValue("EditableTable", name, next);
      },
    };
    const save = todo(ctx.sub("save"), join(bold("Save changes "), gray("(edit cells above, then tick)")), false, {
      kind: "press",
      onPress: () => {
        if (ctx.isStreaming) return;
        void ctx.view.triggerAction("Save Changes", name);
      },
    });
    return [table, save];
  },
};

export const tableComponents: Record<string, NotionComponent> = { Table, Col, EditableTable };
