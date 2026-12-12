// Layout: stacks become the page flow or Notion columns, tabs become toggle headings,
// accordions become toggles, steps a numbered list, a modal a callout you can close.
import type { ElementNode } from "@openuidev/lang-core";
import { isElementNode } from "@openuidev/lang-core";
import { bold, gray, inlineMarkdown, join, str, text } from "../notion/rich-text.js";
import type { MapContext, NotionComponent } from "../render/context.js";
import { block, callout, columns, divider, heading, todo, toggle, type VBlock } from "../render/vblock.js";

type P = Record<string, any>;
const props = (n: ElementNode) => n.props as P;
const elements = (v: unknown) => (Array.isArray(v) ? v : []).filter(isElementNode) as ElementNode[];

/** Side-by-side children: one Notion column each, unless already inside a column. */
function row(ctx: MapContext, children: unknown[], perRow: number): VBlock[] {
  if (ctx.inColumn) return ctx.blocks(children);
  const inner = ctx.with({ inColumn: true });
  const used = new Map<string, number>();
  const cols = children.map((child, i) => {
    // One child per column; keys stay those the child gets in a vertical stack
    const id = isElementNode(child) ? (child.componentId ?? child.typeName) : `t${i}`;
    const n = used.get(id) ?? 0;
    used.set(id, n + 1);
    return inner.with({ key: ctx.key }).blocks([child], n ? `c~${n}` : "c");
  });
  return columns(ctx.key, cols, perRow);
}

const Stack: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const children = Array.isArray(p.children) ? p.children : [];
    if (p.direction === "row") {
      if (!ctx.inColumn && ctx.waitingForChildren(n)) return [];
      return row(ctx, children, p.wrap ? 3 : Math.min(Math.max(children.length, 2), 4));
    }
    return ctx.blocks(children);
  },
};

/** A Card is a group: on a Notion page the group is the page (or the column) itself. */
const Card: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const children = Array.isArray(p.children) ? p.children : [];
    if (p.direction === "row") {
      if (!ctx.inColumn && ctx.waitingForChildren(n)) return [];
      return row(ctx, children, p.wrap ? 3 : Math.min(Math.max(children.length, 2), 4));
    }
    return ctx.blocks(children);
  },
};

function itemsAs(kind: "tab" | "accordion"): NotionComponent {
  return {
    blocks(n, ctx) {
      return elements(props(n).items).flatMap((item, i) => {
        const ip = item.props as P;
        const key = `${ctx.key}/${item.componentId ?? `i${i}`}`;
        const inner = ctx.with({ key });
        const content = inner.blocks(ip.content);
        const label = inlineMarkdown(str(ip.trigger ?? ip.value));
        // Toggles open on click in Notion; tabs read as titled sections
        return kind === "tab" ? [heading(key, 3, label, content)] : [toggle(key, label, content)];
      });
    },
  };
}

const ItemShell: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    return [toggle(ctx.key, inlineMarkdown(str(p.trigger ?? p.value)), ctx.blocks(p.content))];
  },
};

const Steps: NotionComponent = {
  blocks(n, ctx) {
    return elements(props(n).items).map((item, i) => {
      const ip = item.props as P;
      const rich = join(inlineMarkdown(str(ip.title), { bold: true }), ip.details ? text("\n") : null, ip.details ? inlineMarkdown(str(ip.details)) : null);
      return block(`${ctx.key}/${item.componentId ?? `s${i}`}`, "numbered_list_item", { rich_text: rich });
    });
  },
};

const StepsItem: NotionComponent = {
  blocks: (n, ctx) => [
    block(ctx.key, "numbered_list_item", {
      rich_text: join(bold(str(props(n).title)), props(n).details ? text(`\n${str(props(n).details)}`) : null),
    }),
  ],
};

const Carousel: NotionComponent = {
  blocks(n, ctx) {
    const slides = (Array.isArray(props(n).children) ? props(n).children : []) as unknown[];
    if (ctx.inColumn) return ctx.blocks(slides);
    if (ctx.waitingForChildren(n)) return [];
    const inner = ctx.with({ inColumn: true });
    const cols = slides.map((slide, i) => inner.blocks(Array.isArray(slide) ? slide : [slide], `slide${i}`));
    return columns(ctx.key, cols, 3);
  },
};

const Separator: NotionComponent = {
  blocks: (n, ctx) => (props(n).orientation === "vertical" ? [] : [divider(ctx.key)]),
};

/** A modal is a callout while `open` is true, with a to-do that closes it. */
const Modal: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const open = ctx.field<boolean | undefined>("open", p.open);
    if (open.value !== true) return [];
    const content = ctx.blocks(p.children);
    const close = todo(ctx.sub("close"), join(text("Close ", { bold: true }), gray("(tick to close)")), false, {
      kind: "press",
      onPress: () => {
        if (!ctx.isStreaming) open.setValue(false);
      },
    });
    return [callout(ctx.key, bold(str(p.title)), "🪟", "default", [...content, close])];
  },
};

export const layoutComponents: Record<string, NotionComponent> = {
  Stack,
  Card,
  Tabs: itemsAs("tab"),
  TabItem: ItemShell,
  Accordion: itemsAs("accordion"),
  AccordionItem: ItemShell,
  Steps,
  StepsItem,
  Carousel,
  Separator,
  Modal,
};
