// Mapping the runtime's evaluated element tree to virtual Notion blocks.
//
// Every library component carries a `NotionComponent` as its opaque `component` value: a
// `blocks` mapper (the blocks it becomes) and, for small pieces such as Tag or Text, an `inline`
// mapper (the rich text it becomes inside another block).
import type { ActionPlan, ElementNode, ParsedRule, StateField } from "@openuidev/lang-core";
import { isElementNode, parseStructuredRules, resolveStateField } from "@openuidev/lang-core";
import {
  createFieldValidator,
  type DefaultValueRequest,
  type FieldErrors,
  type FieldValidator,
  type RendererView,
} from "@openuidev/lang-core/runtime";
import { join, str, text, type RichText } from "../notion/rich-text.js";
import { paragraph, type VBlock } from "./vblock.js";

export interface NotionComponent {
  blocks?(node: ElementNode, ctx: MapContext): VBlock[];
  inline?(node: ElementNode, ctx: MapContext): RichText[];
}

export interface RenderOptions {
  /** "image": charts are drawn to PNG and uploaded. "text": Unicode bar charts in a code block. */
  charts: "image" | "text";
  /** Show a "Data" toggle with a table under each chart image. */
  chartData: boolean;
}

export const defaultRenderOptions: RenderOptions = { charts: "image", chartData: true };

/** State shared by one render pass: defaults to apply and per-form validation. */
export interface PassState {
  view: RendererView;
  library: { components: Record<string, { component: unknown }> };
  options: RenderOptions;
  defaults: DefaultValueRequest[];
  /** Field errors per form name ("" for page-level fields); they live across passes. */
  errors: Map<string, FieldErrors>;
  validators: Map<string, FieldValidator>;
  /** Called when field errors change, to render again. */
  invalidate(): void;
  /** While streaming: the statement still being written, held back until it is complete. */
  openStatement?: string | null;
  /** While streaming: whether a statement still refers to names not written yet. */
  waitsForRefs?: (statement: string) => boolean;
}

export class MapContext {
  constructor(
    readonly pass: PassState,
    readonly key: string,
    readonly formName: string | undefined = undefined,
    /** Inside a Notion column: column lists cannot nest. */
    readonly inColumn = false,
  ) {}

  get view() {
    return this.pass.view;
  }
  get options() {
    return this.pass.options;
  }
  get isStreaming() {
    return this.pass.view.isStreaming;
  }

  with(patch: { key?: string; formName?: string; inColumn?: boolean }): MapContext {
    return new MapContext(
      this.pass,
      patch.key ?? this.key,
      "formName" in patch ? patch.formName : this.formName,
      patch.inColumn ?? this.inColumn,
    );
  }

  /** A sub-key of the current node, for the extra blocks one component writes. */
  sub(name: string) {
    return `${this.key}:${name}`;
  }

  /** Blocks for any child value: an element, a list, text, or nothing. */
  blocks(value: unknown, slot = "c"): VBlock[] {
    const used = new Map<string, number>();
    const out: VBlock[] = [];
    const visit = (v: unknown, i: number) => {
      if (v == null || v === false) return;
      if (Array.isArray(v)) return v.forEach((x, j) => visit(x, j));
      if (isElementNode(v)) {
        // Not written until its statement is complete, so its block type doesn't change mid-stream
        if (this.isStreaming && this.pass.openStatement && statementOf(v) === this.pass.openStatement) return;
        out.push(...this.element(v, this.childKey(v, slot, used)));
        return;
      }
      if (typeof v === "string" || typeof v === "number" || v === true) {
        const k = `${this.key}/${slot}#t${i}`;
        out.push(paragraph(k, text(String(v))));
      }
    };
    visit(value, 0);
    return out;
  }

  /**
   * While streaming, true when this element's statement still refers to children that haven't
   * arrived. Layouts whose block type depends on how many children there are (a single item is
   * drawn flat, two or more become a column list) wait for them instead of being rebuilt.
   */
  waitingForChildren(node: ElementNode): boolean {
    const statement = statementOf(node);
    return Boolean(this.isStreaming && statement && this.pass.waitsForRefs?.(statement));
  }

  /** Rich text for a child value: inline components keep their styling. */
  inline(value: unknown): RichText[] {
    if (value == null || value === false) return [];
    if (Array.isArray(value)) {
      const parts = value.map((v) => this.inline(v)).filter((p) => p.length);
      return join(...parts.flatMap((p, i) => (i ? [text("  "), p] : [p])));
    }
    if (isElementNode(value)) {
      const impl = this.impl(value);
      if (impl?.inline) return impl.inline(value, this.with({ key: `${this.key}/${value.componentId ?? value.typeName}` }));
      return text(plainOf(value));
    }
    return text(str(value));
  }

  element(node: ElementNode, key: string): VBlock[] {
    const impl = this.impl(node);
    const ctx = this.with({ key });
    if (impl?.blocks) return impl.blocks(node, ctx);
    if (impl?.inline) {
      const rich = impl.inline(node, ctx);
      return rich.length ? [paragraph(key, rich)] : [];
    }
    return [];
  }

  private impl(node: ElementNode): NotionComponent | undefined {
    return this.pass.library.components[node.typeName]?.component as NotionComponent | undefined;
  }

  private childKey(node: ElementNode, slot: string, used: Map<string, number>) {
    const base = `${this.key}/${node.componentId ?? `${slot}.${node.typeName}`}`;
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    return n ? `${base}~${n}` : base;
  }

  // ─── State and forms ───

  /** A component's value: a bound `$variable`, or a field of the enclosing form. */
  field<T = unknown>(name: string, binding: unknown): StateField<T> {
    const { view } = this;
    return resolveStateField<T>(
      name,
      binding,
      view.store,
      view.evaluationContext,
      (fieldName) => view.getFieldValue(this.formName, fieldName),
      (fieldName, next) => view.setFieldValue(this.formName, undefined, fieldName, next),
    );
  }

  getFieldValue(name: string) {
    return this.view.getFieldValue(this.formName, name);
  }

  setFieldValue(componentType: string, name: string, value: unknown) {
    this.view.setFieldValue(this.formName, componentType, name, value);
  }

  /** Like react-ui's useHydrateDefaultFieldValue: a default applied after the render. */
  hydrateDefault(componentType: string, name: string, defaultValue: unknown) {
    if (defaultValue === undefined) return;
    this.pass.defaults.push({
      formName: this.formName,
      componentType,
      name,
      existingValue: this.getFieldValue(name),
      defaultValue,
    });
  }

  validator(): FieldValidator {
    const form = this.formName ?? "";
    let v = this.pass.validators.get(form);
    if (!v) {
      const { errors, invalidate } = this.pass;
      v = createFieldValidator({
        get: () => errors.get(form) ?? {},
        update: (next) => {
          const prev = errors.get(form) ?? {};
          const value = typeof next === "function" ? next(prev) : next;
          if (JSON.stringify(value) === JSON.stringify(prev)) return;
          errors.set(form, value);
          invalidate();
        },
      });
      this.pass.validators.set(form, v);
    }
    return v;
  }

  /** Registers a field's rules (after streaming, as react-ui does) and returns its error. */
  registerRules(name: string, rules: unknown, getValue: () => unknown): string | undefined {
    const parsed: ParsedRule[] = parseStructuredRules(rules);
    if (!parsed.length || this.isStreaming) return undefined;
    const v = this.validator();
    v.registerField(name, parsed, getValue);
    return v.getFieldError(name);
  }

  checkField(name: string, value: unknown, rules: unknown) {
    const parsed = parseStructuredRules(rules);
    if (parsed.length) this.validator().validateField(name, value, parsed);
  }

  /** react-ui Button's rule: primary buttons validate the form before actions that submit. */
  validateBeforeAction(action: unknown, variant: string | undefined): boolean {
    if (!this.formName || (variant ?? "primary") !== "primary") return true;
    const plan = action as ActionPlan | undefined;
    const submits =
      !plan?.steps ||
      plan.steps.some(
        (s: any) =>
          s.type === "continue_conversation" ||
          s.type === "custom_action" ||
          (s.type === "run" && s.refType === "mutation"),
      );
    return submits ? this.validator().validateForm() : true;
  }

  /** Runs an action the way a click does, unless streaming. */
  trigger(label: string, action: unknown) {
    if (this.isStreaming) return;
    void this.view.triggerAction(label, this.formName, action as ActionPlan | undefined);
  }
}

/** Plain text of an element, for places that only take text (table cells, captions). */
/** The statement an element comes from: its own, or the one it is written inline in. */
function statementOf(node: ElementNode): string | undefined {
  return node.statementId ?? node.componentId?.split(".")[0];
}

export function plainOf(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) return value.map(plainOf).filter(Boolean).join(", ");
  if (isElementNode(value)) {
    const p = value.props as Record<string, unknown>;
    for (const k of ["text", "label", "title", "value", "name", "heading", "trigger"]) {
      if (typeof p[k] === "string" || typeof p[k] === "number") return String(p[k]);
    }
    return Object.values(p)
      .map((v) => (typeof v === "string" ? v : isElementNode(v) ? plainOf(v) : ""))
      .filter(Boolean)
      .join(" ");
  }
  return str(value);
}
