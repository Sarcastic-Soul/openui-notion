// The OpenUI 1.0 conformance fixtures (spec/fixtures/1.0, copied into test/fixtures) run through
// this renderer: every program is rendered into a page of the mock Notion API by NotionRenderer,
// and the evaluated tree, errors and state are compared with expected.json. Interaction cases
// are replayed the Notion way: a click is a user ticking the button's to-do, typing is a user
// editing the input's callout, and the renderer picks both up by polling the page.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as z from "zod/v4";
import {
  createLibrary,
  defineAction,
  defineComponent,
  defineFunction,
  evaluate,
  markReactive,
  mergeStatements,
  parseStructuredRules,
  validate,
  type ActionEvent,
  type Library,
  type OpenUIError,
} from "@openuidev/lang-core";
import { notionComponents } from "../src/library/index.js";
import { heading, paragraph } from "../src/render/vblock.js";
import { bold, str, text } from "../src/notion/rich-text.js";
import type { NotionComponent } from "../src/render/context.js";
import { NotionRenderer } from "../src/renderer.js";
import { mockNotion, sleep, type MockHandle } from "./helpers.js";

type Dict = Record<string, any>;
const FIXTURES = path.join(import.meta.dirname, "fixtures/openui-1.0");
const read = (...p: string[]) => fs.readFileSync(path.join(FIXTURES, ...p), "utf8");
const dirs = (...p: string[]) =>
  fs.readdirSync(path.join(FIXTURES, ...p), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
const spec = JSON.parse(read("library.json"));

// ─── The fixture library, drawn with this package's Notion mappers ───

const fixtureMappers: Record<string, NotionComponent> = {
  Stack: notionComponents.Stack,
  Card: { blocks: (n, ctx) => [heading(ctx.key, 3, text(str(n.props.title))), ...ctx.blocks(n.props.children)] },
  Text: { blocks: (n, ctx) => [n.props.variant === "heading" ? heading(ctx.key, 2, text(str(n.props.text))) : paragraph(ctx.key, text(str(n.props.text)))] },
  Tag: { inline: (n) => notionComponents.Tag.inline!({ ...n, props: { text: n.props.text, variant: n.props.color === "green" ? "success" : n.props.color === "red" ? "danger" : "neutral" } }, null as never) },
  Metric: { blocks: (n, ctx) => [paragraph(ctx.key, [...text(`${str(n.props.label)}: `), ...bold(str(n.props.value))])] },
  Button: notionComponents.Button,
  Form: { blocks: (n, ctx) => notionComponents.Form.blocks!({ ...n, props: { name: n.props.name, fields: n.props.children } }, ctx) },
  Input: notionComponents.Input,
  Select: notionComponents.Select,
  SelectItem: notionComponents.SelectItem,
  Table: notionComponents.Table,
  Col: notionComponents.Col,
};

function props({ properties = {} }: Dict, bindable: Set<string>) {
  return z.object(
    Object.fromEntries(
      Object.keys(properties).map((key) => {
        const s = z.any();
        if (bindable.has(key)) markReactive(s);
        return [key, s];
      }),
    ),
  );
}

const library = {
  ...createLibrary({
    components: Object.entries<Dict>(spec.components).map(([name, { signature, description }]) =>
      defineComponent({
        name,
        description,
        props: props(spec.schema.$defs[name], new Set([...signature.matchAll(/(\w+)\??: \$binding</g)].map((m: string[]) => m[1]))),
        component: fixtureMappers[name],
      }),
    ),
    functions: [
      defineFunction({
        name: "Upper",
        description: "",
        params: z.object({ text: z.any() }),
        fn: ({ text: t }: { text: unknown }) => String(t ?? "").toUpperCase(),
      } as never),
    ],
    actions: Object.entries<Dict>(spec.schema.actions ?? {}).map(([name, a]) => defineAction({ name, description: "", params: props(a.params, new Set()) })) as never,
    root: spec.root,
  }),
  toJSONSchema: () => spec.schema,
} as unknown as Library;

// ─── Summary of the evaluated tree (fixtures README) ───

const actionParams: Record<string, string[]> = Object.fromEntries(
  Object.entries<Dict>(spec.schema.actions ?? {}).map(([n, a]) => [n, Object.keys(a.params.properties ?? {})]),
);

function summarizeAction(s: Dict, ev: (ast: unknown) => unknown): Dict {
  switch (s.type) {
    case "continue_conversation":
      return { action: "ToAssistant", args: s.context == null ? [s.message] : [s.message, s.context] };
    case "open_url":
      return { action: "OpenUrl", args: [s.url] };
    case "set":
      return { action: "Set", args: [s.target, ev(s.valueAST) ?? null] };
    case "reset":
      return { action: "Reset", args: s.targets };
    case "run":
      return { action: "Run", args: [s.statementId] };
    default: {
      const params = s.params ?? {};
      return { action: s.name, args: (actionParams[s.name] ?? Object.keys(params)).map((k) => summarize(params[k], ev)) };
    }
  }
}

function summarize(v: unknown, ev: (ast: unknown) => unknown): unknown {
  if (v == null || typeof v !== "object") return v ?? null;
  if (Array.isArray(v)) return v.map((x) => summarize(x, ev));
  const o = v as Dict;
  if (o.type === "element")
    return { type: o.typeName, props: Object.fromEntries(Object.entries<unknown>(o.props).map(([k, pv]) => [k, summarize(pv, ev)]).filter(([, s]) => s !== null)) };
  if (Array.isArray(o.steps)) return { actions: o.steps.map((s: Dict) => summarizeAction(s, ev)) };
  if (o.__reactive === "assign") return { $binding: o.target };
  return Object.fromEntries(Object.entries(o).map(([k, pv]) => [k, summarize(pv, ev)]));
}

const json = (v: unknown) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const same = (a: unknown, b: unknown) => isDeepStrictEqual(json(a), json(b));
const asSet = (xs: unknown) => (Array.isArray(xs) ? [...new Set(xs)].sort() : xs);

function claims(expected: Dict[], actual: Dict[]) {
  const pool = [...actual];
  return [...expected]
    .sort((a, b) => Object.keys(b).length - Object.keys(a).length)
    .every((e) => {
      const i = pool.findIndex((a) => Object.entries(e).every(([k, v]) => same(v, a[k] ?? null)));
      return i !== -1 && pool.splice(i, 1).length === 1;
    });
}

// ─── Running cases ───

let notion: MockHandle;
const results: Record<string, "pass" | "fail"> = {};

beforeAll(async () => {
  notion = await mockNotion();
});
afterAll(async () => {
  await notion.close();
  const pass = Object.values(results).filter((r) => r === "pass").length;
  fs.mkdirSync(path.join(import.meta.dirname, "../reports"), { recursive: true });
  fs.writeFileSync(
    path.join(import.meta.dirname, "../reports/conformance.json"),
    JSON.stringify({ total: Object.keys(results).length, pass, results }, null, 2) + "\n",
  );
});

/** Typed text settles quickly here: each typing step is a whole value, typed at once. */
const SETTLE_MS = 20;

async function renderCase(id: string, program: string | string[], extra: { toolProvider?: Dict; onAction?: (e: ActionEvent) => void } = {}) {
  const page = await notion.api.createPage(notion.root, id);
  let errors: OpenUIError[] = [];
  const writeErrors: string[] = [];
  const renderer = new NotionRenderer({
    api: notion.api,
    pageId: page,
    library,
    toolProvider: extra.toolProvider as never,
    onAction: extra.onAction,
    inputSettleMs: SETTLE_MS,
    onError: (e) => (errors = e),
    onWriteError: (e, ctx) => writeErrors.push(`${ctx}: ${(e as Error).message}`),
  });
  if (Array.isArray(program)) {
    let acc = "";
    for (const chunk of program) renderer.update((acc += chunk), true);
    renderer.update(acc, false);
  } else renderer.update(program, false);
  await settle(renderer);
  return { renderer, errors: () => errors, writeErrors, page };
}

async function settle(renderer: NotionRenderer) {
  for (let k = 0; k < 5; k++) {
    await sleep(0);
    await renderer.idle();
  }
}

function programDiffs(r: Awaited<ReturnType<typeof renderCase>>, expected: Dict, statements?: string[]) {
  const { view, tree } = r.renderer.last!;
  const ev = (ast: unknown) => evaluate(ast as never, view.evaluationContext);
  const meta = r.renderer.runtime.getParseResult()?.meta;
  const actual: Dict = {
    root: summarize(tree.root, ev),
    errors: r.errors().map(({ code, statementId }) => ({ code, statementId })),
    unresolved: meta?.unresolved ?? [],
    orphans: meta?.orphaned ?? [],
    incomplete: meta?.incomplete ?? false,
    statements,
    errorObjects: r.errors(),
  };
  const diffs: string[] = [];
  const check = (k: string, ok: boolean) => ok || diffs.push(`${k}: expected ${JSON.stringify(expected[k])}, got ${JSON.stringify(actual[k])}`);
  check("root", same(expected.root, actual.root));
  check("errors", expected.errors.length === actual.errors.length && claims(expected.errors, actual.errors));
  check("unresolved", same(asSet(expected.unresolved), asSet(actual.unresolved)));
  check("orphans", same(asSet(expected.orphans), asSet(actual.orphans)));
  check("incomplete", same(expected.incomplete, actual.incomplete));
  if ("statements" in expected) check("statements", same(expected.statements, statements));
  if ("errorObjects" in expected) check("errorObjects", claims(expected.errorObjects, actual.errorObjects));
  if ("state" in expected)
    for (const [k, v] of Object.entries<unknown>(expected.state))
      if (!same(v, view.store.get(k))) diffs.push(`state ${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify(view.store.get(k))}`);
  if (r.writeErrors.length) diffs.push(`Notion writes failed: ${r.writeErrors.join("; ")}`);
  return diffs;
}

const cases = dirs().flatMap((area) => dirs(area).map((name) => [area, name] as const));

describe("OpenUI 1.0 conformance fixtures, rendered into Notion (mock)", () => {
  for (const [area, name] of cases) {
    const id = `${area}/${name}`;
    const has = (f: string) => fs.existsSync(path.join(FIXTURES, area, name, f));

    it(id, async () => {
      let diffs: string[] = [];
      if (has("validation.json")) {
        // The rules forms in Notion check before an action runs (createFieldValidator → validate)
        const { cases: vcases } = JSON.parse(read(area, name, "validation.json"));
        vcases.forEach(({ rules, value, valid }: Dict, i: number) => {
          if ((validate(value, parseStructuredRules(rules)) === undefined) !== valid) diffs.push(`validation case ${i}`);
        });
      } else {
        const expected = JSON.parse(read(area, name, "expected.json"));
        if (has("chunks.json")) {
          const chunks = JSON.parse(read(area, name, "chunks.json"));
          const r = await renderCase(id, chunks);
          diffs = programDiffs(r, expected).map((d) => `streamed ${d}`);
          r.renderer.close();
        } else if (has("patch.oui")) {
          // The product's edit flow: render the program, then patch the page in place
          const r = await renderCase(id, read(area, name, "input.oui"));
          r.renderer.applyPatch(read(area, name, "patch.oui"));
          await settle(r.renderer);
          const merged = r.renderer.program ?? "";
          expect(merged).toBe(mergeStatements(read(area, name, "input.oui"), read(area, name, "patch.oui")));
          const statements = merged.split("\n").flatMap((l) => /^(\$?\w+)\s*=(?!=)/.exec(l)?.[1] ?? []);
          diffs = programDiffs(r, expected, statements);
          r.renderer.close();
        } else {
          const r = await renderCase(id, read(area, name, "input.oui"));
          diffs = programDiffs(r, expected);
          r.renderer.close();
        }
      }
      results[id] = diffs.length ? "fail" : "pass";
      if (diffs.length) expect.fail(`${id}\n  ${diffs.join("\n  ")}`);
    });

    if (has("interactions.json")) {
      const iid = `${id}#interactions`;
      it(iid, async () => {
        const diffs = await runInteractions(iid, read(area, name, "input.oui"), JSON.parse(read(area, name, "interactions.json")));
        results[iid] = diffs.length ? "fail" : "pass";
        if (diffs.length) expect.fail(`${iid}\n  ${diffs.join("\n  ")}`);
      });
    }
  }
});

async function runInteractions(id: string, program: string, { interactions: steps, expected }: Dict) {
  const events: Dict[] = [];
  const toolCalls: Dict[] = [];
  const tools: Record<string, (args: Dict) => Promise<unknown>> = {};
  const setTool = (name: string, result: unknown) => {
    tools[name] = async (args) => (toolCalls.push({ tool: name, args: json(args) }), json(result));
  };
  let i = 0;
  for (; i < steps.length && "tool" in steps[i]; i++) setTool(steps[i].tool, steps[i].result);

  const r = await renderCase(id, program, { toolProvider: tools, onAction: (e) => events.push(e as Dict) });
  const diffs: string[] = [];
  try {
    for (; i < steps.length; i++) {
      const s = steps[i];
      if ("tool" in s) {
        setTool(s.tool, s.result);
        continue;
      }
      const [target, typed] = "type" in s ? s.type : [s.click, ""];
      const blockId = await r.renderer.sync.idForKey(target);
      if (!blockId) {
        diffs.push(`step ${i}: no Notion block for ${target}`);
        break;
      }
      // What a person does in Notion: tick the button's to-do, or type into the input's callout
      if ("type" in s) notion.mock.userEdit({ blockId, text: typed });
      else notion.mock.userEdit({ blockId, checked: true });
      await r.renderer.pollOnce();
      // Typed text is taken once it reads the same on a later poll: the person stopped typing
      if ("type" in s) {
        await sleep(SETTLE_MS + 5);
        await r.renderer.pollOnce();
      }
      await settle(r.renderer);
    }
    const want: Dict[] = expected.events ?? [];
    const ok = want.length === events.length && want.every((w, k) => Object.entries(w).every(([key, v]) => same(v, events[k][key])));
    if (!ok) diffs.push(`events: expected ${JSON.stringify(want)}, got ${JSON.stringify(json(events))}`);
    for (const [key, v] of Object.entries<unknown>(expected.state ?? {})) {
      const got = r.renderer.last!.view.store.get(key);
      if (!same(v, got)) diffs.push(`state ${key}: expected ${JSON.stringify(v)}, got ${JSON.stringify(got)}`);
    }
    const calls = toolCalls.filter((c, k) => k === 0 || !same(c, toolCalls[k - 1]));
    if (expected.toolCalls && !same(expected.toolCalls, calls)) diffs.push(`toolCalls: expected ${JSON.stringify(expected.toolCalls)}, got ${JSON.stringify(calls)}`);
    if (r.writeErrors.length) diffs.push(`Notion writes failed: ${r.writeErrors.join("; ")}`);
  } finally {
    r.renderer.close();
  }
  return diffs;
}
