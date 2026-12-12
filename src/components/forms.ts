// Forms and buttons, kept live in Notion:
//   - choices (checkboxes, radios, selects, switches, chips, option cards) are to-dos the user ticks;
//   - text inputs, text areas and sliders are callouts whose text the user edits;
//   - a date picker is a callout holding a Notion date mention (`@today`, `@Dec 24`);
//   - a button is a to-do that runs its action when ticked, then unticks itself.
// Values go through the same field and $binding helpers as the web, so form state and
// action events have the same shape.
import type { ActionPlan, ElementNode } from "@openuidev/lang-core";
import { isElementNode } from "@openuidev/lang-core";
import {
  bold,
  dateMention,
  gray,
  inlineMarkdown,
  isHttpUrl,
  join,
  str,
  text,
  type RichText,
} from "../notion/rich-text.js";
import type { MapContext, NotionComponent } from "../render/context.js";
import { emojiFor } from "../render/icons.js";
import { callout, paragraph, todo, type VBlock } from "../render/vblock.js";

type P = Record<string, any>;
const props = (n: ElementNode) => n.props as P;
const elements = (v: unknown) => (Array.isArray(v) ? v : []).filter(isElementNode) as ElementNode[];

function errorLine(ctx: MapContext, error: string | undefined): VBlock[] {
  return error ? [paragraph(ctx.sub("error"), text(`⚠ ${error}`), "red")] : [];
}

const Form: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const form = ctx.with({ formName: str(p.name) || undefined });
    return [...form.blocks(p.fields, "f"), ...form.blocks(p.buttons, "b")];
  },
};

const FormControl: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const out: VBlock[] = [];
    if (p.label) out.push(paragraph(ctx.sub("label"), inlineMarkdown(str(p.label), { bold: true })));
    out.push(...ctx.blocks(p.input, "in"));
    if (p.hint) out.push(paragraph(ctx.sub("hint"), inlineMarkdown(str(p.hint)), "gray"));
    return out;
  },
};

const Label: NotionComponent = {
  blocks: (n, ctx) => [paragraph(ctx.key, inlineMarkdown(str(props(n).text), { bold: true }))],
  inline: (n) => bold(str(props(n).text)),
};

// ─── Text inputs ───

const INPUT_EMOJI: Record<string, string> = { email: "✉️", password: "🔒", number: "🔢", url: "🔗" };

function textInput(emoji: (p: P) => string, componentType: string): NotionComponent {
  return {
    blocks(n, ctx) {
      const p = props(n);
      const field = ctx.field<string | undefined>(str(p.name), p.value);
      const value = field.value == null ? "" : str(field.value);
      const error = ctx.registerRules(field.name, p.rules, () => field.value);
      const placeholder = str(p.placeholder) || "Type here";
      const rich = value ? text(value) : text(placeholder, { italic: true, color: "gray" });
      const block = callout(ctx.key, rich, emoji(p), "gray_background");
      block.control = {
        kind: "text",
        placeholder: value ? undefined : placeholder,
        onChange(next) {
          if (ctx.isStreaming) return;
          // A $binding takes the plain value; a form field is stored as { value, componentType }
          if (field.isReactive) field.setValue(next);
          else ctx.setFieldValue(componentType, field.name, next);
          ctx.checkField(field.name, next, p.rules);
        },
      };
      return [block, ...errorLine(ctx, error)];
    },
    inline: (n) => text(str(props(n).placeholder), { italic: true, color: "gray" }),
  };
}

// ─── Choices as to-dos ───

interface Choice {
  key: string;
  label: RichText[];
  value: string;
  disabled?: boolean;
}

/**
 * A to-do per choice. Single choice: ticking one unticks the others. `current` reads the
 * selection when a tick arrives (several ticks can arrive in one poll).
 */
function choiceList(
  ctx: MapContext,
  choices: Choice[],
  current: () => string[],
  single: boolean,
  select: (next: string[]) => void,
): VBlock[] {
  const selectedNow = current();
  return choices.map((c) => {
    const checked = selectedNow.includes(c.value);
    if (c.disabled) return paragraph(c.key, join(text("☐ "), c.label.map((t) => ({ ...t, annotations: { ...t.annotations, color: "gray" as const } }))));
    return todo(c.key, c.label, checked, {
      kind: "check",
      onChange(now) {
        if (ctx.isStreaming) return;
        const selected = current();
        if (single) select(now ? [c.value] : selected.filter((v) => v !== c.value));
        else select(now ? [...new Set([...selected, c.value])] : selected.filter((v) => v !== c.value));
      },
    });
  });
}

function itemLabel(title: unknown, description?: unknown, icon?: string): RichText[] {
  return join(
    icon ? text(`${icon} `) : null,
    bold(str(title)),
    description ? gray(` — ${str(description)}`) : null,
  );
}

const Select: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const field = ctx.field<string | undefined>(str(p.name), p.value);
    const value = field.value == null ? "" : str(field.value);
    const error = ctx.registerRules(field.name, p.rules, () => field.value);
    const items = elements(p.items);
    const choices = items.map((it, i) => ({
      key: `${ctx.key}/${it.componentId ?? `o${i}`}`,
      label: text(str((it.props as P).label ?? (it.props as P).value)),
      value: str((it.props as P).value),
    }));
    const out: VBlock[] = [];
    if (!value && p.placeholder) out.push(paragraph(ctx.sub("ph"), text(str(p.placeholder), { italic: true }), "gray"));
    out.push(
      ...choiceList(ctx, choices, () => [str(ctx.field(str(p.name), p.value).value ?? "")].filter(Boolean), true, (next) => {
        field.setValue(next[0] ?? "");
        ctx.checkField(field.name, next[0] ?? "", p.rules);
      }),
    );
    return [...out, ...errorLine(ctx, error)];
  },
};

const RadioGroup: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const field = ctx.field<string | undefined>(str(p.name), p.value);
    const value = str(field.value ?? p.defaultValue ?? "");
    const error = ctx.registerRules(field.name, p.rules, () => field.value);
    const choices = elements(p.items).map((it, i) => {
      const ip = it.props as P;
      return { key: `${ctx.key}/${it.componentId ?? `o${i}`}`, label: itemLabel(ip.label, ip.description), value: str(ip.value) };
    });
    return [
      ...choiceList(ctx, choices, () => [str(ctx.field(str(p.name), p.value).value ?? p.defaultValue ?? "")].filter(Boolean), true, (next) => {
        field.setValue(next[0] ?? "");
        ctx.checkField(field.name, next[0] ?? "", p.rules);
      }),
      ...errorLine(ctx, error),
    ];
  },
};

/** CheckBoxGroup and SwitchGroup: a `{ [itemName]: boolean }` value, like react-ui. */
function booleanGroup(): NotionComponent {
  return {
    blocks(n, ctx) {
      const p = props(n);
      const field = ctx.field<Record<string, boolean> | undefined>(str(p.name), p.value);
      const items = elements(p.items).map((it) => it.props as P);
      // Read the store on every call: several ticks can arrive in one poll
      const aggregate = (): Record<string, boolean> => {
        const stored = (ctx.field<Record<string, boolean> | undefined>(str(p.name), p.value).value ?? {}) as Record<string, boolean>;
        return Object.fromEntries(items.map((it) => [str(it.name), stored?.[str(it.name)] ?? it.defaultChecked ?? false]));
      };
      const error = ctx.registerRules(field.name, p.rules, () => field.value);
      const agg = aggregate();
      const nodes = elements(p.items);
      return [
        ...items.map((it, i) =>
          todo(`${ctx.key}/${nodes[i].componentId ?? `o${i}`}`, itemLabel(it.label ?? it.name, it.description), agg[str(it.name)] ?? false, {
            kind: "check",
            onChange(checked) {
              if (ctx.isStreaming) return;
              const next = { ...aggregate(), [str(it.name)]: checked };
              field.setValue(next);
              ctx.checkField(field.name, next, p.rules);
            },
          }),
        ),
        ...errorLine(ctx, error),
      ];
    },
  };
}

/** Chips and OptionCards: form fields (no $binding), single or multiple selection. */
function selectionCards(componentType: "Chips" | "OptionCards"): NotionComponent {
  return {
    blocks(n, ctx) {
      const p = props(n);
      const name = str(p.name);
      const type: "single" | "multiple" = p.type === "single" ? "single" : "multiple";
      const def = p.defaultValue as string | string[] | undefined;
      const selection = () => normalize(type, ctx.getFieldValue(name), def);
      ctx.hydrateDefault(componentType, name, storedDefault(type, def));
      const error = ctx.registerRules(name, p.rules, () => {
        const v = ctx.getFieldValue(name) ?? storedDefault(type, def);
        return type === "single" ? (typeof v === "string" && v ? v : undefined) : Array.isArray(v) && v.length ? v : undefined;
      });
      const choices = elements(p.items)
        .filter((it) => (it.props as P).value)
        .map((it, i) => {
          const ip = it.props as P;
          const icon = isElementNode(ip.icon) ? emojiFor((ip.icon.props as P).name, "") : isElementNode(ip.topContent) && ip.topContent.typeName === "Icon" ? emojiFor((ip.topContent.props as P).name, "") : "";
          return {
            key: `${ctx.key}/${it.componentId ?? `o${i}`}`,
            label: componentType === "Chips" ? itemLabel(ip.label ?? ip.value, undefined, icon) : itemLabel(ip.title ?? ip.value, ip.subtitle, icon),
            value: str(ip.value),
            disabled: ip.disabled === true,
          };
        });
      return [
        ...choiceList(ctx, choices, selection, type === "single", (next) => {
          const value = type === "single" ? (next[0] ?? undefined) : next;
          ctx.setFieldValue(componentType, name, value);
          ctx.checkField(name, value, p.rules);
        }),
        ...errorLine(ctx, error),
      ];
    },
  };
}

function normalize(type: "single" | "multiple", stored: unknown, def: string | string[] | undefined): string[] {
  const pick = (v: unknown): string[] | null => {
    if (typeof v === "string") return v ? [v] : [];
    if (Array.isArray(v)) return type === "single" ? (typeof v[0] === "string" && v[0] ? [v[0]] : []) : v.filter((x) => typeof x === "string");
    return null;
  };
  return pick(stored) ?? pick(def) ?? [];
}

function storedDefault(type: "single" | "multiple", def: string | string[] | undefined) {
  if (type === "single") return typeof def === "string" ? def || undefined : Array.isArray(def) ? def[0] || undefined : undefined;
  if (Array.isArray(def)) return def.filter((x) => typeof x === "string");
  return typeof def === "string" ? (def ? [def] : []) : undefined;
}

// ─── Dates and sliders ───

const DatePicker: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const field = ctx.field<unknown>(str(p.name), p.value);
    const error = ctx.registerRules(field.name, p.rules, () => field.value);
    const range = p.mode === "range";
    const v = field.value as any;
    const start = range ? (v?.from ?? v?.start) : typeof v === "string" ? v : (v?.start ?? null);
    const end = range ? (v?.to ?? v?.end ?? null) : null;
    const rich: RichText[] = start
      ? [dateMention(String(start).slice(0, 10), end ? String(end).slice(0, 10) : null)]
      : text(range ? "Type @ and pick a date range" : "Type @ and pick a date", { italic: true, color: "gray" });
    const block = callout(ctx.key, rich, "📅", "gray_background");
    block.control = {
      kind: "date",
      onChange(s, e) {
        if (ctx.isStreaming) return;
        const next = s == null ? undefined : range ? { from: s, to: e ?? s } : s;
        field.setValue(next);
        ctx.checkField(field.name, next, p.rules);
      },
    };
    return [block, ...errorLine(ctx, error)];
  },
};

function gauge(value: number, min: number, max: number, width = 20): string {
  const t = max > min ? Math.min(1, Math.max(0, (value - min) / (max - min))) : 0;
  const filled = Math.round(t * width);
  return "▰".repeat(filled) + "▱".repeat(width - filled);
}

const Slider: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const min = Number(p.min ?? 0);
    const max = Number(p.max ?? 100);
    const step = Number(p.step ?? (p.variant === "discrete" ? 1 : 0)) || 0;
    const field = ctx.field<number[] | undefined>(str(p.name), p.value);
    const error = ctx.registerRules(field.name, p.rules, () => field.value);
    const current = (Array.isArray(field.value) ? field.value : Array.isArray(p.defaultValue) ? p.defaultValue : [min]).map(Number);
    const shown = current.map((v) => fmt(v)).join(" – ");
    const rich = join(
      p.label ? text(`${str(p.label)}: `) : null,
      bold(shown),
      gray(`   ${gauge(current[current.length - 1] ?? min, min, max)}  ${fmt(min)}–${fmt(max)}`),
    );
    const block = callout(ctx.key, rich, "🎚️", "gray_background");
    block.control = {
      kind: "text",
      onChange(typed) {
        if (ctx.isStreaming) return;
        // The numbers the user typed come before the gauge; keep as many as the slider has thumbs
        const afterLabel = p.label ? typed.replace(`${str(p.label)}:`, "") : typed;
        const nums = (afterLabel.match(/-?\d+(?:\.\d+)?/g) ?? []).slice(0, current.length).map(Number);
        if (!nums.length) return;
        const snapped = nums.map((v) => {
          let x = Math.min(max, Math.max(min, v));
          if (step > 0) x = min + Math.round((x - min) / step) * step;
          return Number(x.toFixed(6));
        });
        field.setValue(snapped);
        ctx.checkField(field.name, snapped, p.rules);
      },
    };
    return [block, ...errorLine(ctx, error)];
  },
};

function fmt(n: number) {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

// ─── Buttons ───

/** A single @OpenUrl action: a real link, nothing to tick. */
function openUrlOnly(action: unknown): string | null {
  const plan = action as ActionPlan | undefined;
  if (plan?.steps?.length !== 1) return null;
  const step = plan.steps[0];
  return step.type === "open_url" && isHttpUrl(step.url) ? step.url : null;
}

function button(ctx: MapContext, label: string, action: unknown, variant: string | undefined, emoji = "", destructive = false): VBlock[] {
  // A plain @OpenUrl button: the label is a real link (click it in Notion), and ticking still
  // sends the open_url event to the host like a click on the web
  const url = openUrlOnly(action);
  const name = join(
    emoji ? text(`${emoji} `) : null,
    text(label, { bold: true, ...(destructive ? { color: "red" as const } : {}) }, url ?? undefined),
  );
  return [
    todo(ctx.key, join(name, gray(url ? "  ↗ open link" : "  ↵ tick to run")), false, {
      kind: "press",
      onPress() {
        if (ctx.isStreaming) return;
        if (!ctx.validateBeforeAction(action, variant)) return;
        ctx.trigger(label, action ?? undefined);
      },
    }),
  ];
}

const Button: NotionComponent = {
  blocks: (n, ctx) => button(ctx, str(props(n).label), props(n).action, props(n).variant, "", props(n).type === "destructive"),
  inline: (n) => text(`▸ ${str(props(n).label)}`, { bold: true }),
};

const IconButton: NotionComponent = {
  blocks(n, ctx) {
    const p = props(n);
    const icon = isElementNode(p.icon) ? emojiFor((p.icon.props as P).name) : emojiFor(p.icon);
    return button(ctx, str(p.name), p.action, p.variant, icon);
  },
  inline: (n) => text(`▸ ${str(props(n).name)}`, { bold: true }),
};

const Buttons: NotionComponent = {
  blocks: (n, ctx) => ctx.blocks(props(n).buttons),
};

/** Items render through their group; alone they show their label. */
const itemText = (keys: string[]): NotionComponent => ({
  inline(n) {
    const p = props(n);
    for (const k of keys) if (p[k] != null) return text(str(p[k]));
    return [];
  },
});

export const formComponents: Record<string, NotionComponent> = {
  Form,
  FormControl,
  Label,
  Input: textInput((p) => INPUT_EMOJI[p.type] ?? "✏️", "input"),
  TextArea: textInput(() => "📝", "textarea"),
  Select,
  SelectItem: itemText(["label", "value"]),
  DatePicker,
  Slider,
  CheckBoxGroup: booleanGroup(),
  CheckBoxItem: itemText(["label", "name"]),
  RadioGroup,
  RadioItem: itemText(["label", "value"]),
  SwitchGroup: booleanGroup(),
  SwitchItem: itemText(["label", "name"]),
  Chips: selectionCards("Chips"),
  ChipItem: itemText(["label", "value"]),
  OptionCards: selectionCards("OptionCards"),
  OptionCard: itemText(["title", "value"]),
  Button,
  Buttons,
  IconButton,
};
