// Content and data display: text, headers, callouts, images, code, tags, lists, and the small
// inline pieces (Text, BoldText, IconText, metrics) that cards are made of.
import type { ElementNode } from "@openuidev/lang-core";
import { isElementNode } from "@openuidev/lang-core";
import {
  bold,
  gray,
  inlineMarkdown,
  isHttpUrl,
  join,
  str,
  text,
  type NotionColor,
  type RichText,
} from "../notion/rich-text.js";
import type { MapContext, NotionComponent } from "../render/context.js";
import { emojiFor } from "../render/icons.js";
import { codeBlock, imageBlock, markdownBlocks, tableBlock } from "../render/markdown.js";
import {
  block,
  callout,
  columns,
  heading,
  paragraph,
  todo,
  type VBlock,
} from "../render/vblock.js";

type P = Record<string, any>;
const props = (n: ElementNode) => n.props as P;

export const VARIANT_STYLE: Record<string, { emoji: string; color: NotionColor; text: NotionColor }> = {
  info: { emoji: "ℹ️", color: "blue_background", text: "blue" },
  warning: { emoji: "⚠️", color: "yellow_background", text: "orange" },
  error: { emoji: "⛔", color: "red_background", text: "red" },
  danger: { emoji: "⛔", color: "red_background", text: "red" },
  success: { emoji: "✅", color: "green_background", text: "green" },
  neutral: { emoji: "💬", color: "gray_background", text: "gray" },
};

/** Text that may hold markdown: one block when it is a single paragraph, else full markdown. */
function textBlocks(key: string, source: string, size?: string): VBlock[] {
  const s = String(source ?? "");
  const multi = /\n\s*\n|^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|\|)/m.test(s);
  switch (size) {
    case "large-heavy":
      return [heading(key, 2, inlineMarkdown(s))];
    case "large":
      return [heading(key, 3, inlineMarkdown(s))];
    case "small":
      return [paragraph(key, inlineMarkdown(s), "gray")];
    case "small-heavy":
      return [paragraph(key, inlineMarkdown(s, { bold: true }))];
  }
  if (multi) {
    const blocks = markdownBlocks(s, key);
    // The first block keeps the component's own key, so text that grows into markdown stays put
    if (blocks.length) blocks[0] = { ...blocks[0], key };
    return blocks;
  }
  return [paragraph(key, inlineMarkdown(s))];
}

const TextContent: NotionComponent = {
  blocks: (n, ctx) => textBlocks(ctx.key, str(props(n).text), props(n).size),
  inline: (n) => inlineMarkdown(str(props(n).text)),
};

const MarkDownRenderer: NotionComponent = {
  blocks(n, ctx) {
    const blocks = markdownBlocks(str(props(n).textMarkdown), ctx.key);
    const variant = props(n).variant;
    if (variant === "card" || variant === "sunk")
      return blocks.length ? [callout(ctx.sub("box"), [], "📝", "gray_background", blocks)] : [];
    return blocks;
  },
  inline: (n) => inlineMarkdown(str(props(n).textMarkdown)),
};

const CardHeader: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const out: VBlock[] = [];
    if (p.title) out.push(heading(ctx.key, 2, inlineMarkdown(str(p.title))));
    if (p.subtitle) out.push(paragraph(ctx.sub("sub"), inlineMarkdown(str(p.subtitle)), "gray"));
    return out;
  },
  inline: (n) => join(bold(str(props(n).title)), props(n).subtitle ? gray(` ${str(props(n).subtitle)}`) : null),
};

const InlineHeader: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const out = [heading(ctx.key, 3, inlineMarkdown(str(p.heading)))];
    if (p.description) out.push(paragraph(ctx.sub("desc"), inlineMarkdown(str(p.description)), "gray"));
    return out;
  },
  inline: (n) => bold(str(props(n).heading)),
};

function calloutBlocks(
  key: string,
  variant: string,
  title: unknown,
  description: unknown,
): VBlock[] {
  const style = VARIANT_STYLE[variant] ?? VARIANT_STYLE.neutral;
  const t = str(title);
  const d = str(description);
  if (!t && !d) return [];
  const rich = join(t ? inlineMarkdown(t, { bold: true }) : null, t && d ? text("\n") : null, d ? inlineMarkdown(d) : null);
  return [callout(key, rich, style.emoji, style.color)];
}

const Callout: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    // `visible` is a $binding: hidden while it is false
    const visible = ctx.field<boolean | undefined>("visible", p.visible);
    if (visible.isReactive && visible.value === false) return [];
    return calloutBlocks(ctx.key, p.variant, p.title, p.description);
  },
};

const TextCallout: NotionComponent = {
  blocks: (n, ctx) => calloutBlocks(ctx.key, props(n).variant ?? "neutral", props(n).title, props(n).description),
};

function image(key: string, src: unknown, alt: unknown): VBlock[] {
  if (isHttpUrl(src)) return [imageBlock(key, src, str(alt))];
  // No usable URL (Notion needs a public http(s) link): keep the description
  const a = str(alt);
  return a ? [paragraph(key, join(text("🖼️ "), text(a, { italic: true, color: "gray" })))] : [];
}

const Image: NotionComponent = {
  blocks: (n, ctx) => image(ctx.key, props(n).src, props(n).alt),
  inline: (n) => (isHttpUrl(props(n).src) ? text(`🖼️ ${str(props(n).alt) || "image"}`, undefined, props(n).src) : text("🖼️")),
};

const ImageBlock: NotionComponent = {
  blocks: (n, ctx) => image(ctx.key, props(n).src, props(n).alt),
};

const ImageGallery: NotionComponent = {
  blocks(n, ctx) {
    const images = Array.isArray(props(n).images) ? props(n).images : [];
    const cols = images.map((img: P, i: number) => {
      const out = image(`${ctx.key}:img${i}`, img?.src, img?.alt);
      if (img?.details) out.push(paragraph(`${ctx.key}:img${i}:d`, inlineMarkdown(str(img.details)), "gray"));
      return out;
    });
    return ctx.inColumn ? cols.flat() : columns(ctx.key, cols, 3);
  },
};

const CodeBlock: NotionComponent = {
  blocks: (n, ctx) => [codeBlock(ctx.key, str(props(n).codeString), str(props(n).language))],
  inline: (n) => text(str(props(n).codeString), { code: true }),
};

// ─── Tags, icons, lists ───

export function tagText(label: string, variant?: string, icon?: unknown, ctx?: MapContext): RichText[] {
  const color: NotionColor = (
    {
      info: "blue_background",
      success: "green_background",
      warning: "yellow_background",
      danger: "red_background",
    } as Record<string, NotionColor>
  )[variant ?? ""] ?? "gray_background";
  const iconText = icon && ctx ? plainIcon(icon) : "";
  return text(` ${iconText ? `${iconText} ` : ""}${label} `, { code: true, color });
}

function plainIcon(icon: unknown): string {
  if (isElementNode(icon)) return emojiFor((icon.props as P).name, "");
  return emojiFor(icon, "");
}

const Tag: NotionComponent = {
  inline: (n, ctx) => tagText(str(props(n).text), props(n).variant, props(n).icon, ctx),
};

const TagBlock: NotionComponent = {
  blocks(n, ctx) {
    const tags = Array.isArray(props(n).tags) ? props(n).tags : [];
    const rich = join(...tags.map((t: unknown, i: number) => join(i ? text(" ") : null, tagText(str(t)))));
    return rich.length ? [paragraph(ctx.key, rich)] : [];
  },
  inline: (n) => join(...(props(n).tags ?? []).map((t: unknown) => join(tagText(str(t)), text(" ")))),
};

const Icon: NotionComponent = {
  inline: (n) => text(emojiFor(props(n).name)),
};

function entityRow(r: P | undefined): RichText[][] {
  if (!r) return [[], []];
  return [inlineMarkdown(str(r.left)), text(str(r.right), r.rightVariant === "number" ? { code: false } : undefined)];
}

const EntityList: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const rows = (Array.isArray(p.rows) ? p.rows : []).map(entityRow);
    if (!rows.length && !p.header) return [];
    const all: RichText[][][] = [];
    if (p.header && p.size !== "small") all.push(entityRow(p.header).map((c) => c.map((t) => ({ ...t, annotations: { ...t.annotations, bold: true } }))));
    all.push(...rows);
    if (p.footer && p.size !== "small")
      all.push(entityRow(p.footer).map((c) => c.map((t) => ({ ...t, annotations: { ...t.annotations, bold: true } }))));
    return [tableBlock(ctx.key, all, Boolean(p.header && p.size !== "small"))];
  },
};

const ListItem: NotionComponent = {
  inline(n) {
    const p = props(n);
    return join(bold(str(p.title)), p.subtitle ? gray(` — ${str(p.subtitle)}`) : null);
  },
};

const ListBlock: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const items = (Array.isArray(p.items) ? p.items : []).filter(isElementNode) as ElementNode[];
    return items.map((item, i) => {
      const ip = item.props as P;
      const key = `${ctx.key}/${item.componentId ?? `i${i}`}`;
      const rich = join(bold(str(ip.title)), ip.subtitle ? text("\n") : null, ip.subtitle ? inlineMarkdown(str(ip.subtitle), { color: "gray" }) : null);
      const children: VBlock[] = [];
      if (p.variant === "image" && isHttpUrl(ip.image?.src)) children.push(imageBlock(`${key}:img`, ip.image.src, ip.image.alt));
      if (ip.action || ip.actionLabel) {
        const label = str(ip.actionLabel) || "Open";
        children.push(
          todo(`${key}:act`, join(text(`${label} `, { bold: true }), gray("(tick to run)")), false, {
            kind: "press",
            onPress: () => ctx.trigger(label, ip.action ?? undefined),
          }),
        );
      }
      return block(key, p.variant === "image" ? "bulleted_list_item" : "numbered_list_item", { rich_text: rich }, children);
    });
  },
};

// ─── Card building blocks (mostly inline) ───

function valueText(p: P, strong: boolean): RichText[] {
  const v = str(p.value);
  const size = p.size;
  const sub = str(p.subtext);
  const subColor: NotionColor = p.subtextVariant === "metric" ? (sub.trim().startsWith("-") ? "red" : "green") : "gray";
  return join(
    text(v, strong || size === "lg" ? { bold: true } : undefined),
    sub ? text(` ${sub}`, { color: subColor }) : null,
  );
}

const Text: NotionComponent = { inline: (n) => valueText(props(n), false) };
const BoldText: NotionComponent = { inline: (n) => valueText(props(n), true) };

const IconText: NotionComponent = {
  inline(n) {
    const p = props(n);
    return join(
      text(`${plainIcon(p.icon) || "•"} `),
      text(str(p.title), p.bold === false ? undefined : { bold: true }),
      p.subtitle ? gray(` ${str(p.subtitle)}`) : null,
    );
  },
};

const ImageText: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const rich = join(bold(str(p.title)), p.subtitle ? gray(` ${str(p.subtitle)}`) : null);
    return [...image(ctx.sub("img"), p.src, p.alt), paragraph(ctx.key, rich)];
  },
  inline(n) {
    const p = props(n);
    return join(
      isHttpUrl(p.src) ? text("🖼️ ", undefined, p.src) : null,
      text(str(p.title), p.bold === false ? undefined : { bold: true }),
      p.subtitle ? gray(` ${str(p.subtitle)}`) : null,
    );
  },
};

const ImageTextLarge: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    return [...image(ctx.sub("img"), p.src, p.alt), paragraph(ctx.key, join(bold(str(p.title)), p.subtitle ? gray(`\n${str(p.subtitle)}`) : null))];
  },
  inline: (n) => ImageText.inline!(n, null as never),
};

function trendText(trend: P | undefined): RichText[] {
  if (!trend || (trend.direction !== "up" && trend.direction !== "down")) return [];
  const up = trend.direction === "up";
  return text(` ${up ? "▲" : "▼"} ${str(trend.value)}%`, { color: up ? "green" : "red", bold: true });
}

const MetricIndicatorInline: NotionComponent = {
  inline(n) {
    const p = props(n);
    return join(bold(str(p.value)), trendText(p.trend), p.subtext ? gray(` ${str(p.subtext)}`) : null);
  },
};

const MetricIndicatorWithStrikethrough: NotionComponent = {
  inline(n) {
    const p = props(n);
    return join(
      bold(str(p.value)),
      p.previousValue ? text(` ${str(p.previousValue)}`, { strikethrough: true, color: "gray" }) : null,
      trendText(p.trend),
      p.subtext ? gray(` ${str(p.subtext)}`) : null,
    );
  },
};

export const contentComponents: Record<string, NotionComponent> = {
  TextContent,
  MarkDownRenderer,
  CardHeader,
  InlineHeader,
  Callout,
  TextCallout,
  Image,
  ImageBlock,
  ImageGallery,
  CodeBlock,
  Tag,
  TagBlock,
  Icon,
  EntityList,
  ListBlock,
  ListItem,
  Text,
  BoldText,
  IconText,
  ImageText,
  ImageTextLarge,
  MetricIndicatorInline,
  MetricIndicatorWithStrikethrough,
};
