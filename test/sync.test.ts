// BlockSync against the strict mock: order, in-place updates, coalescing, deletes.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BlockSync, withoutPlaceholder } from "../src/notion/sync.js";
import { ClientApi } from "../src/notion/api.js";
import { text } from "../src/notion/rich-text.js";
import { callout, columns, divider, heading, paragraph, todo, toggle, type VBlock } from "../src/render/vblock.js";
import { tableBlock } from "../src/render/markdown.js";
import { mockNotion, outline, type MockHandle } from "./helpers.js";

let notion: MockHandle;
beforeAll(async () => (notion = await mockNotion()));
afterAll(() => notion.close());

async function fresh() {
  const page = await notion.api.createPage(notion.root, "sync");
  const errors: string[] = [];
  const sync = new BlockSync({ api: notion.api, rootId: page, onError: (e, c) => errors.push(`${c}: ${(e as Error).message}`) });
  const view = () => outline(notion.mock.tree(page));
  const ids = () => (notion.mock.tree(page) as any).children.map((b: any) => b.id);
  return { sync, page, errors, view, ids };
}

const p = (key: string, s: string) => paragraph(key, text(s));

describe("BlockSync", () => {
  it("writes blocks in order and in few requests", async () => {
    const { sync, view, errors } = await fresh();
    const before = notion.mock.stats.requests;
    sync.reconcile([heading("h", 2, text("Title")), p("a", "one"), todo("t", text("task"), false), divider("d"), toggle("tg", text("more"), [p("tg/x", "inside")])]);
    await sync.idle();
    expect(view()).toEqual(["heading_2: Title", "paragraph: one", "to_do [ ]: task", "divider", "toggle: more", "  paragraph: inside"]);
    expect(notion.mock.stats.requests - before).toBe(1);
    expect(errors).toEqual([]);
  });

  it("updates blocks in place and keeps their ids", async () => {
    const { sync, view, ids } = await fresh();
    sync.reconcile([p("a", "one"), p("b", "two")]);
    await sync.idle();
    const first = ids();
    sync.reconcile([p("a", "one!"), p("b", "two")]);
    await sync.idle();
    expect(view()).toEqual(["paragraph: one!", "paragraph: two"]);
    expect(ids()).toEqual(first);
    expect(sync.stats.updates).toBe(1);
  });

  it("coalesces many quick changes into a few writes", async () => {
    const { sync, view } = await fresh();
    sync.reconcile([p("a", "v0")]);
    for (let i = 1; i <= 30; i++) sync.reconcile([p("a", `v${i}`)]);
    await sync.idle();
    expect(view()).toEqual(["paragraph: v30"]);
    expect(sync.stats.creates + sync.stats.updates).toBeLessThanOrEqual(2);
  });

  it("inserts in the middle and at the start", async () => {
    const { sync, view } = await fresh();
    sync.reconcile([p("b", "B"), p("d", "D")]);
    await sync.idle();
    sync.reconcile([p("a", "A"), p("b", "B"), p("c", "C"), p("d", "D"), p("e", "E")]);
    await sync.idle();
    expect(view()).toEqual(["paragraph: A", "paragraph: B", "paragraph: C", "paragraph: D", "paragraph: E"]);
  });

  it("replaces a block whose type changed and deletes removed ones", async () => {
    const { sync, view } = await fresh();
    sync.reconcile([p("a", "A"), p("b", "B"), p("c", "C")]);
    await sync.idle();
    sync.reconcile([heading("a", 1, text("A")), p("c", "C")]);
    await sync.idle();
    expect(view()).toEqual(["heading_1: A", "paragraph: C"]);
  });

  it("creates tables and column lists with the children Notion requires", async () => {
    const { sync, view, errors } = await fresh();
    const table = tableBlock("t", [[text("h1"), text("h2")], [text("1"), text("2")]], true);
    sync.reconcile([...columns("cols", [[p("c1", "left"), callout("co", text("note"), "💡", "gray_background", [p("co/x", "deep")])], [p("c2", "right")]]), table]);
    await sync.idle();
    expect(errors).toEqual([]);
    expect(view()).toEqual([
      "column_list",
      "  column",
      "    paragraph: left",
      "    callout: note",
      "      paragraph: deep",
      "  column",
      "    paragraph: right",
      "table",
      "  table_row h1 | h2",
      "  table_row 1 | 2",
    ]);
    // A table that gets wider must be created again (table_width cannot change)
    sync.reconcile([...columns("cols", [[p("c1", "left")], [p("c2", "right")]]), tableBlock("t", [[text("h1"), text("h2"), text("h3")]], true)]);
    await sync.idle();
    expect(errors).toEqual([]);
    expect(view().slice(-2)).toEqual(["table", "  table_row h1 | h2 | h3"]);
  });

  it("splits more than 100 blocks across requests", async () => {
    const { sync, view } = await fresh();
    const many: VBlock[] = Array.from({ length: 230 }, (_, i) => p(`p${i}`, `#${i}`));
    sync.reconcile(many);
    await sync.idle();
    const v = view();
    expect(v).toHaveLength(230);
    expect(v[229]).toBe("paragraph: #229");
  });

  it("survives a block the user deleted in Notion", async () => {
    const { sync, view, ids, errors } = await fresh();
    sync.reconcile([p("a", "A"), p("b", "B")]);
    await sync.idle();
    await notion.api.remove(ids()[0]);
    sync.reconcile([p("a", "A2"), p("b", "B2")]);
    await sync.idle();
    expect(view()).toContain("paragraph: B2");
    expect(view()).toEqual(["paragraph: A2", "paragraph: B2"]);
    expect(errors).toEqual([]);
  });
});

describe("Notion-Version", () => {
  it("defaults to 2026-03-11, the first version with position on append", async () => {
    expect(new ClientApi({ auth: "x" }).notionVersion).toBe("2026-03-11");
  });

  it("uses the flat after id on older versions, where the mock rejects position", async () => {
    const old = new ClientApi({ auth: notion.mock.token, baseUrl: notion.url, rps: 500, notionVersion: "2025-09-03" });
    const page = await old.createPage(notion.root, "old version");
    const [a] = await old.append(page, [{ type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "A" } }] } }]);
    await old.append(page, [{ type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "C" } }] } }]);
    await old.append(page, [{ type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "B" } }] } }], { type: "after_block", after_block: { id: a.id } });
    expect(outline(notion.mock.tree(page))).toEqual(["paragraph: A", "paragraph: B", "paragraph: C"]);
    await expect(old.append(page, [], { type: "start" })).rejects.toThrow(/2026-03-11/);
    const raw = await fetch(`${notion.url}/v1/blocks/${page}/children`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${notion.mock.token}`, "notion-version": "2025-09-03", "content-type": "application/json" },
      body: JSON.stringify({ children: [], position: { type: "start" } }),
    });
    expect(raw.status).toBe(400);
  });
});

describe("append results", () => {
  it("re-reads the parent when Notion's results don't match the request", async () => {
    const page = await notion.api.createPage(notion.root, "bad results");
    const errors: string[] = [];
    const liar = Object.create(notion.api) as typeof notion.api;
    // Both blocks are created, but the response leaves the first one out
    liar.append = async (parent, children, position) => (await notion.api.append(parent, children, position)).slice(1);
    const sync = new BlockSync({ api: liar, rootId: page, onError: (e) => errors.push((e as Error).message) });
    sync.reconcile([p("a", "A"), p("b", "B")]);
    await sync.idle();
    sync.reconcile([p("a", "A2"), p("b", "B2")]);
    await sync.idle();
    expect(errors).toEqual([]);
    expect(outline(notion.mock.tree(page))).toEqual(["paragraph: A2", "paragraph: B2"]);
  });

  it("writes again what an append didn't create", async () => {
    const page = await notion.api.createPage(notion.root, "short append");
    const errors: string[] = [];
    let first = true;
    const lossy = Object.create(notion.api) as typeof notion.api;
    // The first request only creates its first block (and says so)
    lossy.append = async (parent, children, position) => {
      const kept = first ? children.slice(0, 1) : children;
      first = false;
      return notion.api.append(parent, kept, position);
    };
    const sync = new BlockSync({ api: lossy, rootId: page, onError: (e) => errors.push((e as Error).message) });
    sync.reconcile([p("a", "A"), p("b", "B"), p("c", "C")]);
    await sync.idle();
    expect(errors).toEqual([]);
    expect(outline(notion.mock.tree(page))).toEqual(["paragraph: A", "paragraph: B", "paragraph: C"]);
  });
});

describe("withoutPlaceholder", () => {
  const gray = (s: string) => ({ plain_text: s, annotations: { italic: true, color: "gray" } });
  const plain = (s: string) => ({ plain_text: s, annotations: {} });
  it("keeps what was typed before, after, inside or instead of the placeholder", () => {
    expect(withoutPlaceholder([gray("Your name")], "Your name")).toBe("");
    expect(withoutPlaceholder([gray("Your nameAda")], "Your name")).toBe("Ada");
    expect(withoutPlaceholder([gray("AdaYour name")], "Your name")).toBe("Ada");
    expect(withoutPlaceholder([gray("Your Ada name")], "Your name")).toBe("Ada ");
    expect(withoutPlaceholder([gray("Your name"), plain("Grace")], "Your name")).toBe("Grace");
    expect(withoutPlaceholder([plain("Grace Hopper")], "Your name")).toBe("Grace Hopper");
    expect(withoutPlaceholder([plain("Your")], "Your name")).toBe("Your");
  });
});
