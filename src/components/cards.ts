// Card blocks (Snippet, Overview, Context, Composite, Visual): a grid of gray callouts in
// Notion columns, three per row (two for composite cards). A block-level action becomes an
// "Open" to-do inside each card, carrying the card's id like the web's card click.
import type { ActionPlan, ElementNode } from "@openuidev/lang-core";
import { isElementNode } from "@openuidev/lang-core";
import { bold, gray, inlineMarkdown, isHttpUrl, join, str, text, type RichText } from "../notion/rich-text.js";
import type { MapContext, NotionComponent } from "../render/context.js";
import { emojiFor } from "../render/icons.js";
import { imageBlock } from "../render/markdown.js";
import { callout, columns, paragraph, todo, type VBlock } from "../render/vblock.js";
import { tagText } from "./content.js";

type P = Record<string, any>;
const props = (n: ElementNode) => n.props as P;
const elements = (v: unknown) => (Array.isArray(v) ? v : []).filter(isElementNode) as ElementNode[];

/** The emoji a card shows as its callout icon: its IconText icon, else a default. */
function iconOf(value: unknown, fallback: string): string {
  if (isElementNode(value) && value.typeName === "IconText") {
    const icon = (value.props as P).icon;
    return isElementNode(icon) ? emojiFor((icon.props as P).name, fallback) : emojiFor(icon, fallback);
  }
  return fallback;
}

/** Like react-ui's withItemContext: the card's id goes along as @ToAssistant context. */
function withItem(action: unknown, item: P): ActionPlan | undefined {
  const context = Object.fromEntries(Object.entries({ id: item.id }).filter(([, v]) => v != null));
  const plan = action as ActionPlan | undefined;
  if (!plan?.steps) return Object.keys(context).length ? { steps: [{ type: "continue_conversation", message: "", context: `id: ${context.id}` }] } as ActionPlan : undefined;
  if (!Object.keys(context).length) return plan;
  return {
    ...plan,
    steps: plan.steps.map((s) => (s.type === "continue_conversation" && s.context == null ? { ...s, context: `id: ${context.id}` } : s)),
  };
}

function openTodo(ctx: MapContext, key: string, action: unknown, item: P, label: string): VBlock[] {
  if (!action) return [];
  return [
    todo(key, join(bold("Open "), gray("(tick to run)")), false, {
      kind: "press",
      onPress: () => ctx.trigger(label, withItem(action, item)),
    }),
  ];
}

type CardBody = (item: ElementNode, ctx: MapContext, key: string) => { rich: RichText[]; emoji: string; children: VBlock[]; label: string };

function cardBlock(body: CardBody, perRow = 3): NotionComponent {
  return {
    blocks(n, ctx) {
      const p = props(n);
      const cards = elements(p.items).map((item, i) => {
        const key = `${ctx.key}/${item.componentId ?? `card${i}`}`;
        const inner = ctx.with({ key, inColumn: true });
        const b = body(item, inner, key);
        const children = [...b.children, ...openTodo(inner, `${key}:open`, p.action, item.props as P, b.label)];
        return [callout(key, b.rich, b.emoji, "gray_background", children)];
      });
      return ctx.inColumn ? cards.flat() : columns(ctx.key, cards, perRow);
    },
  };
}

/** An item alone (outside its block) renders as one card. */
function cardItem(body: CardBody): NotionComponent {
  return {
    blocks(n, ctx) {
      const b = body(n, ctx, ctx.key);
      return [callout(ctx.key, b.rich, b.emoji, "gray_background", b.children)];
    },
  };
}

/** Inline text of a card part; an IconText's icon is left out since it becomes the callout icon. */
function withoutIcon(ctx: MapContext, value: unknown): RichText[] {
  if (isElementNode(value) && value.typeName === "IconText") return ctx.inline({ ...value, props: { ...value.props, icon: null } });
  return ctx.inline(value);
}

const snippet: CardBody = (item, ctx) => {
  const p = item.props as P;
  const rich = join(withoutIcon(ctx, p.lhs), p.rhs ? text("\n") : null, ctx.inline(p.rhs));
  return { rich, emoji: iconOf(p.lhs, "📌"), children: [], label: plain(rich) };
};

const overview: CardBody = (item, ctx) => {
  const p = item.props as P;
  const rich = join(withoutIcon(ctx, p.top), p.bottom ? text("\n") : null, ctx.inline(p.bottom));
  return { rich, emoji: iconOf(p.top, "📊"), children: [], label: plain(rich) };
};

const context: CardBody = (item, ctx, key) => {
  const p = item.props as P;
  const title = isElementNode(p.title) ? ctx.inline(p.title) : bold(str(p.title));
  const children: VBlock[] = [];
  if (isHttpUrl(p.bgImageSrc)) children.push(imageBlock(`${key}:bg`, p.bgImageSrc, str(p.bgImageAlt)));
  const rich = join(title, p.body ? text("\n") : null, p.body ? inlineMarkdown(str(p.body)) : null);
  return { rich, emoji: "🗂️", children, label: plain(title) };
};

const composite: CardBody = (item, ctx, key) => {
  const p = item.props as P;
  const header = p.header;
  const children: VBlock[] = [];
  let rich: RichText[] = [];
  if (isElementNode(header) && (header.typeName === "Image" || header.typeName === "ImageTextLarge")) {
    children.push(...ctx.with({ key: `${key}:h` }).blocks([header]));
  } else rich = withoutIcon(ctx, header);
  // Body pieces: inline ones join a paragraph, block ones (charts, lists, tables) stay blocks
  const inlineTypes = new Set(["Text", "BoldText", "MetricIndicatorInline", "IconText"]);
  for (const [i, part] of (Array.isArray(p.body) ? p.body : []).entries()) {
    if (isElementNode(part) && inlineTypes.has(part.typeName)) children.push(paragraph(`${key}:b${i}`, ctx.inline(part)));
    else children.push(...ctx.with({ key: `${key}:b${i}` }).blocks([part]));
  }
  const footer = (p.footer ?? {}) as P;
  if (footer.price) children.push(paragraph(`${key}:price`, ctx.inline(footer.price)));
  if (footer.button) children.push(...ctx.with({ key: `${key}:btn` }).blocks([footer.button]));
  return { rich: rich.length ? rich : bold(" "), emoji: iconOf(header, "🧾"), children, label: plain(rich) };
};

const visual: CardBody = (item, ctx, key) => {
  const p = item.props as P;
  const children: VBlock[] = [];
  if (isHttpUrl(p.bgImageSrc)) children.push(imageBlock(`${key}:img`, p.bgImageSrc, str(p.bgImageAlt)));
  const rich = join(ctx.inline(p.body), p.tag ? text("  ") : null, isElementNode(p.tag) ? tagText(str((p.tag.props as P).text), (p.tag.props as P).variant) : null);
  return { rich, emoji: "🖼️", children, label: plain(rich) };
};

function plain(rich: RichText[]): string {
  return rich.map((r) => (r.type === "text" ? r.text.content : "")).join("").trim();
}

export const cardComponents: Record<string, NotionComponent> = {
  SnippetCardBlock: cardBlock(snippet),
  SnippetCardItem: cardItem(snippet),
  OverviewCardBlock: cardBlock(overview),
  OverviewCardItem: cardItem(overview),
  ContextCardBlock: cardBlock(context),
  ContextCardItem: cardItem(context),
  CompositeCardBlock: cardBlock(composite, 2),
  CompositeCardItem: cardItem(composite),
  VisualCardBlock: cardBlock(visual),
  VisualCardItem: cardItem(visual),
};
