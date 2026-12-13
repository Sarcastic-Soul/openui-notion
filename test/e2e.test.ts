// End to end against the strict mock: stream a program into a page under the real rate limit,
// then act like a person in Notion (tick to-dos, type into inputs, pick dates, edit cells) and
// check that the renderer reads it back, updates $state and rewrites the dependent blocks.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionEvent } from "@openuidev/lang-core";
import { ClientApi, type NotionApi } from "../src/notion/api.js";
import { NotionRenderer, type NotionRendererOptions } from "../src/renderer.js";
import { chunkText } from "../src/stream/replay.js";
import { allBlocks, blockText, findBlock, mockNotion, outline, sleep, type MockHandle } from "./helpers.js";

const example = (name: string) => fs.readFileSync(path.join(import.meta.dirname, "../examples", name), "utf8");

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** Typed text settles quickly in these tests; the input-settling tests set their own. */
const SETTLE_MS = 30;

async function setup(program: string | null, opts: Partial<NotionRendererOptions> & { mock?: Parameters<typeof mockNotion>[0] } = {}) {
  const notion = await mockNotion(opts.mock);
  cleanup.push(() => notion.close());
  const page = await notion.api.createPage(notion.root, "test");
  const events: ActionEvent[] = [];
  const writeErrors: string[] = [];
  const renderer = new NotionRenderer({
    api: notion.api,
    pageId: page,
    onAction: (e) => events.push(e),
    onWriteError: (e, c) => writeErrors.push(`${c}: ${(e as Error).message}`),
    inputSettleMs: SETTLE_MS,
    ...opts,
  });
  cleanup.push(() => renderer.close());
  if (program !== null) {
    renderer.update(program, false);
    await renderer.idle();
  }
  const tree = () => notion.mock.tree(page) as any;
  /** The renderer polls, and polls again once typed text has had time to settle. */
  const poll = async () => {
    await renderer.pollOnce();
    await sleep((opts.inputSettleMs ?? SETTLE_MS) + 5);
    await renderer.pollOnce();
  };
  /** A finished edit by a person in Notion (they stopped typing), then the renderer's polls. */
  const edit = async (e: Parameters<MockHandle["mock"]["userEdit"]>[0]) => {
    notion.mock.userEdit(e);
    await poll();
  };
  return { notion, page, renderer, events, writeErrors, tree, edit, poll };
}

describe("streaming into Notion", () => {
  it("streams the demo under 3 requests per second with no 429s, same result as one write", async () => {
    const program = example("launch-plan.oui");
    // Real limits: 3 requests per second on average, as Notion documents
    const notion = await mockNotion({ perSecond: 3, perMinute: 180 });
    cleanup.push(() => notion.close());
    const api = new ClientApi({ auth: notion.mock.token, baseUrl: notion.url, rps: 3 });
    const page = await api.createPage(notion.root, "streamed");
    const errors: string[] = [];
    const renderer = new NotionRenderer({ api, pageId: page, onWriteError: (e, c) => errors.push(`${c}: ${e}`) });
    cleanup.push(() => renderer.close());
    const before = notion.mock.stats.requests;
    const t0 = Date.now();
    // Feed chunk by chunk like a model, with a small delay
    let acc = "";
    for (const chunk of chunkText(program, 40)) {
      renderer.update((acc += chunk), true);
      await new Promise((r) => setTimeout(r, 15));
    }
    renderer.update(acc, false);
    await renderer.idle();
    const requests = notion.mock.stats.requests - before;
    expect(errors).toEqual([]);
    expect(notion.mock.stats.rateLimited).toBe(0);
    expect(notion.mock.stats.peakPerSecond).toBeLessThanOrEqual(3);
    // Far fewer writes than chunks: updates are coalesced
    expect(requests).toBeLessThan(chunkText(program, 40).length);
    expect(Date.now() - t0).toBeLessThan(30_000);

    const streamed = outline(notion.mock.tree(page));
    const once = await setup(program);
    expect(streamed).toEqual(outline(once.tree()));
    expect(streamed.slice(0, 3)).toEqual([
      "heading_2: Launch plan: OpenUI for Notion",
      "paragraph: Everything below is native Notion, written while the answer streams",
      "callout: How to use this page\nTick the to-dos, edit the inputs, or move the slider: the page updates itself.",
    ]);
  });

  it("never writes a block as one type and then replaces it while streaming", async () => {
    for (const name of ["all-components.oui", "launch-plan.oui", "team-dashboard.oui", "live-standup.oui"]) {
      const { renderer, writeErrors } = await setup(null);
      let acc = "";
      for (const chunk of chunkText(example(name), 24)) {
        renderer.update((acc += chunk), true);
        await new Promise((r) => setTimeout(r, 1));
      }
      renderer.update(acc, false);
      await renderer.idle();
      expect(writeErrors, name).toEqual([]);
      expect(renderer.sync.stats.deletes, name).toBe(0);
    }
  });

  it("recovers from 429s when the client is faster than the server allows", async () => {
    const notion = await mockNotion({ perSecond: 2, perMinute: 1000 });
    cleanup.push(() => notion.close());
    const api = new ClientApi({ auth: notion.mock.token, baseUrl: notion.url, rps: 50 });
    const page = await api.createPage(notion.root, "429");
    const errors: string[] = [];
    const renderer = new NotionRenderer({ api, pageId: page, onWriteError: (e, c) => errors.push(`${c}: ${e}`) });
    cleanup.push(() => renderer.close());
    let acc = "";
    for (const chunk of chunkText(example("launch-plan.oui"), 60)) {
      renderer.update((acc += chunk), true);
      await renderer.idle();
    }
    renderer.update(acc, false);
    await renderer.idle();
    expect(notion.mock.stats.rateLimited).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    expect(outline(notion.mock.tree(page))).toContain("paragraph: 0 of 4 launch tasks done");
  });

  it("uploads charts as PNG images with the file upload API", async () => {
    const { tree, notion } = await setup(example("launch-plan.oui"));
    const image = tree().children.find((b: any) => b.type === "image");
    expect(image.image.type).toBe("file");
    expect(notion.mock.stats.byRoute["POST /v1/file_uploads"]).toBe(1);
    const bytes = await fetch(image.image.file.url).then((r) => r.arrayBuffer());
    expect([...new Uint8Array(bytes).slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
  });

  it("re-uploads a chart whose data changed and updates the same image block", async () => {
    const program = `$n = [5]
root = Stack([s, c])
s = Slider("n", "discrete", 0, 10, 1, [5], "N", null, $n)
c = BarChart(["a", "b"], [Series("x", [@First($n), 3])])`;
    const { tree, edit, notion, writeErrors } = await setup(program);
    const image = () => allBlocks(tree()).find((b: any) => b.type === "image");
    const first = image();
    await edit({ blockId: findBlock(tree(), "callout", "N").id, text: "N: 8" });
    expect(writeErrors).toEqual([]);
    expect(image().id).toBe(first.id);
    expect(image().image.file.url).not.toBe(first.image.file.url);
    expect(notion.mock.stats.byRoute["POST /v1/file_uploads"]).toBe(2);
  });

  it("renders all 82 standard components without a Notion error", async () => {
    const { writeErrors, tree, renderer } = await setup(example("all-components.oui"));
    expect(writeErrors).toEqual([]);
    expect(renderer.runtime.getParseResult()?.meta.errors ?? []).toEqual([]);
    expect(outline(tree()).length).toBeGreaterThan(150);
  });
});

describe("live state from Notion edits", () => {
  it("ticking to-dos updates $state and rewrites the progress line", async () => {
    const { tree, edit } = await setup(example("launch-plan.oui"));
    findBlock(tree(), "paragraph", "0 of 4");
    await edit({ blockId: findBlock(tree(), "to_do", "Write the README").id, checked: true });
    await edit({ blockId: findBlock(tree(), "to_do", "Record the demo").id, checked: true });
    expect(blockText(findBlock(tree(), "paragraph", "launch tasks done"))).toBe("2 of 4 launch tasks done");
    for (const t of ["Test against the mock", "Post on X"]) await edit({ blockId: findBlock(tree(), "to_do", t).id, checked: true });
    expect(blockText(findBlock(tree(), "paragraph", "launch tasks done"))).toBe("4 of 4 launch tasks done 🎉");
    await edit({ blockId: findBlock(tree(), "to_do", "Post on X").id, checked: false });
    expect(blockText(findBlock(tree(), "paragraph", "launch tasks done"))).toBe("3 of 4 launch tasks done");
  });

  it("two ticks in one poll both count", async () => {
    const { tree, notion, renderer } = await setup(example("launch-plan.oui"));
    notion.mock.userEdit({ blockId: findBlock(tree(), "to_do", "Write the README").id, checked: true });
    notion.mock.userEdit({ blockId: findBlock(tree(), "to_do", "Post on X").id, checked: true });
    await renderer.pollOnce();
    expect(blockText(findBlock(tree(), "paragraph", "launch tasks done"))).toBe("2 of 4 launch tasks done");
  });

  it("typing a number into the slider callout moves the slider and the derived text", async () => {
    const { tree, edit, renderer } = await setup(example("launch-plan.oui"));
    await edit({ blockId: findBlock(tree(), "callout", "Ad budget").id, text: "Ad budget (k$): 75" });
    expect(renderer.last!.view.store.get("$budget")).toEqual([75]);
    expect(blockText(findBlock(tree(), "paragraph", "Planned spend"))).toBe("Planned spend: $75000 (over plan)");
    expect(blockText(findBlock(tree(), "callout", "Ad budget"))).toContain("75");
  });

  it("checks required fields before a submit, then sends the form state", async () => {
    const { tree, edit, events } = await setup(example("launch-plan.oui"));
    const submit = () => findBlock(tree(), "to_do", "Join the beta");
    await edit({ blockId: submit().id, checked: true });
    expect(events).toEqual([]);
    expect(submit().to_do.checked).toBe(false);
    expect(allText(tree())).toContain("⚠ This field is required");

    await edit({ blockId: findBlock(tree(), "callout", "Your name").id, text: "Ada" });
    await edit({ blockId: findBlock(tree(), "callout", "you@example.com").id, text: "ada@example.com" });
    await edit({ blockId: findBlock(tree(), "callout", "pick a date").id, date: { start: "2027-01-04" } });
    expect(allText(tree())).not.toContain("⚠");
    await edit({ blockId: submit().id, checked: true });
    expect(submit().to_do.checked).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "continue_conversation",
      humanFriendlyMessage: "Sign me up for the beta",
      formName: "signup",
      formState: {
        signup: {
          name: { value: "Ada", componentType: "input" },
          email: { value: "ada@example.com", componentType: "input" },
          start: { value: "2027-01-04" },
        },
      },
    });
  });

  it("a link button sends open_url", async () => {
    const { tree, edit, events } = await setup(example("launch-plan.oui"));
    await edit({ blockId: findBlock(tree(), "to_do", "Read the docs").id, checked: true });
    expect(events[0]).toMatchObject({ type: "open_url", params: { url: "https://www.openui.com/docs" } });
  });

  it("edited table cells are read back and saved", async () => {
    const program = `root = Stack([t])
t = EditableTable("scores", [{type: "text", key: "name", header: "Name"}, {type: "number", key: "score", header: "Score"}], [{id: "r1", values: ["Ada", 97]}, {id: "r2", values: ["Linus", 88]}])`;
    const { tree, edit, events } = await setup(program);
    const row = findBlock(tree(), "table_row", "Linus");
    await edit({ blockId: row.id, cells: ["Linus", "91"] });
    await edit({ blockId: findBlock(tree(), "to_do", "Save changes").id, checked: true });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      formName: "scores",
      formState: { scores: { scores: { componentType: "EditableTable", value: [{ id: "r1", values: ["Ada", 97] }, { id: "r2", values: ["Linus", 91] }] } } },
    });
  });

  it("a Query reruns when the state it reads changes", async () => {
    const calls: unknown[] = [];
    const program = `root = Stack([pick, out])
$team = "eng"
pick = Select("team", [SelectItem("eng", "Engineering"), SelectItem("design", "Design")], null, null, $team)
people = Query("list_people", {team: $team}, {count: 0})
out = TextContent("People: " + people.count)`;
    const { tree, edit } = await setup(program, {
      toolProvider: { list_people: async (args: Record<string, unknown>) => (calls.push(args), { count: args.team === "eng" ? 12 : 4 }) },
    });
    await waitFor(() => blockText(findBlock(tree(), "paragraph", "People")) === "People: 12");
    await edit({ blockId: findBlock(tree(), "to_do", "Design").id, checked: true });
    await waitFor(() => blockText(findBlock(tree(), "paragraph", "People")) === "People: 4");
    expect(calls).toEqual([{ team: "eng" }, { team: "design" }]);
    expect(findBlock(tree(), "to_do", "Engineering").to_do.checked).toBe(false);
  });
});

describe("placeholders", () => {
  const program = `$name = ""
root = Stack([Input("name", "Your name", "text", {}, $name), TextContent("Hello " + $name)])`;

  it("ignores the gray placeholder when a person types next to it", async () => {
    const { tree, edit, renderer, notion, poll } = await setup(program);
    const box = () => findBlock(tree(), "callout", "");
    // Typed at the end of the placeholder run: Notion keeps it in the same run
    await edit({ blockId: box().id, text: "Your nameAda" });
    expect(renderer.last!.view.store.get("$name")).toBe("Ada");
    expect(blockText(findBlock(tree(), "paragraph", "Hello"))).toBe("Hello Ada");
    // Cleared again: back to the placeholder
    await edit({ blockId: box().id, text: "" });
    expect(renderer.last!.view.store.get("$name")).toBe("");
    // The placeholder as its own gray italic run, then the typed text in a plain run
    notion.mock.userEdit({ blockId: box().id, text: "x" });
    const rt = [
      { type: "text", text: { content: "Your name" }, annotations: { italic: true, color: "gray" } },
      { type: "text", text: { content: "Grace" } },
    ];
    await notion.api.update(box().id, { callout: { rich_text: rt } });
    await poll();
    expect(renderer.last!.view.store.get("$name")).toBe("Grace");
  });
});

describe("edit mode: patching the page in place", () => {
  it("rewrites only the blocks a patch changes", async () => {
    const { tree, renderer, notion, writeErrors } = await setup(example("launch-plan.oui"));
    const before = new Map(allBlocks(tree()).map((b: any) => [b.id, `${b.type}:${blockText(b)}`]));
    const requests = notion.mock.stats.requests;
    const merged = await renderer.streamPatch(chunkText(example("launch-plan.patch.oui"), 30));
    await renderer.idle();
    expect(writeErrors).toEqual([]);
    expect(merged).toContain(`signup = TextContent("**Signed up.**`);
    const after = allBlocks(tree());
    const kept = after.filter((b: any) => before.has(b.id));
    const changed = kept.filter((b: any) => before.get(b.id) !== `${b.type}:${blockText(b)}`).map((b: any) => b.type);
    const added = after.filter((b: any) => !before.has(b.id)).map((b: any) => `${b.type}:${blockText(b)}`);
    // Two statements replaced in place, the form replaced by one paragraph, the rest untouched
    expect(changed.sort()).toEqual(["callout", "to_do"]);
    expect(added).toEqual(["paragraph:Signed up. We'll write to you before your start date."]);
    expect(kept.length).toBe(before.size - 8);
    expect(findBlock(tree(), "callout", "beta list").id).toBe([...before].find(([, t]) => t.startsWith("callout:How to use"))![0]);
    // 11 for the patch itself, plus writing and removing the "Updating…" hint
    expect(notion.mock.stats.requests - requests).toBeLessThanOrEqual(13);
    expect(allText(tree())).not.toContain("Join the beta");
  });

  it("shows an Updating hint while the patch streams, then removes it", async () => {
    const { tree, renderer } = await setup(example("launch-plan.oui"));
    let seen: string[] = [];
    const slow = async function* () {
      for (const chunk of chunkText(example("launch-plan.patch.oui"), 60)) {
        await new Promise((r) => setTimeout(r, 30));
        if (!seen.length) {
          await renderer.idle();
          seen = outline(tree()).slice(0, 2);
        }
        yield chunk;
      }
    };
    await renderer.streamPatch(slow());
    await renderer.idle();
    expect(seen[0]).toBe("callout: Updating this page…");
    expect(outline(tree())[0]).toBe("heading_2: Launch plan: OpenUI for Notion");
    expect(allText(tree())).not.toContain("Updating this page");
  });

  it("keeps state across a patch", async () => {
    const { tree, edit, renderer } = await setup(example("launch-plan.oui"));
    await edit({ blockId: findBlock(tree(), "to_do", "Write the README").id, checked: true });
    renderer.applyPatch('progress = TextContent("Done so far: " + doneCount)');
    await renderer.idle();
    expect(blockText(findBlock(tree(), "paragraph", "Done so far"))).toBe("Done so far: 1");
    expect(findBlock(tree(), "to_do", "Write the README").to_do.checked).toBe(true);
  });
});

describe("typing in progress (a poll that lands mid-word)", () => {
  // Notion has no "done typing" signal, so these polls see half-typed text first
  const SETTLE = 300;
  const byId = (tree: any, id: string) => allBlocks(tree).find((b: any) => b.id === id);
  /** The person's next keystrokes, landing at the end of whatever the block holds now. */
  const typeMore = (notion: MockHandle, tree: any, id: string, more: string) =>
    notion.mock.userEdit({ blockId: id, text: blockText(byId(tree, id)) + more });
  const updates = (notion: MockHandle) => notion.mock.stats.byRoute["PATCH /v1/blocks/:id"] ?? 0;

  it("doesn't take half an email address or flag it as invalid", async () => {
    const { tree, notion, renderer, edit, events } = await setup(example("launch-plan.oui"), { inputSettleMs: SETTLE });
    const id = findBlock(tree(), "callout", "you@example.com").id;
    notion.mock.userEdit({ blockId: id, text: "ada@e" });
    const before = updates(notion);
    await renderer.pollOnce();
    // Not taken yet: no validation line, and the block being typed in is not written
    expect(allText(tree())).not.toContain("valid email");
    expect(updates(notion)).toBe(before);
    expect(blockText(byId(tree(), id))).toBe("ada@e");

    typeMore(notion, tree(), id, "xample.com");
    await renderer.pollOnce();
    expect(updates(notion)).toBe(before);
    await sleep(SETTLE + 20);
    await renderer.pollOnce();
    expect(blockText(byId(tree(), id))).toBe("ada@example.com");
    expect(allText(tree())).not.toContain("valid email");
    // Taken as typed: the block is left as the person wrote it, not rewritten
    expect(byId(tree(), id).last_edited_by.id).toMatch(/^uuuuuuuu/);

    await edit({ blockId: findBlock(tree(), "callout", "Your name").id, text: "Ada" });
    await edit({ blockId: findBlock(tree(), "callout", "pick a date").id, date: { start: "2027-01-04" } });
    await edit({ blockId: findBlock(tree(), "to_do", "Join the beta").id, checked: true });
    expect(events).toHaveLength(1);
    expect((events[0].formState as any)?.signup?.email?.value).toBe("ada@example.com");
  });

  it("doesn't snap a half-typed slider value and rewrite the callout under the cursor", async () => {
    const { tree, notion, renderer } = await setup(example("launch-plan.oui"), { inputSettleMs: SETTLE });
    const id = findBlock(tree(), "callout", "Ad budget").id;
    // "75" read as "7" would snap to 5 (step 5) and rewrite the callout; the next "5" would
    // then land after the gauge ("0–1005") and the spend would read $5000
    notion.mock.userEdit({ blockId: id, text: "Ad budget (k$): 7" });
    await renderer.pollOnce();
    expect(renderer.last!.view.store.get("$budget")).toEqual([40]);
    expect(blockText(byId(tree(), id))).toBe("Ad budget (k$): 7");

    typeMore(notion, tree(), id, "5");
    await renderer.pollOnce();
    // Changed since the last poll: still settling
    expect(renderer.last!.view.store.get("$budget")).toEqual([40]);
    await sleep(SETTLE + 20);
    await renderer.pollOnce();
    expect(renderer.last!.view.store.get("$budget")).toEqual([75]);
    expect(blockText(findBlock(tree(), "paragraph", "Planned spend"))).toBe("Planned spend: $75000 (over plan)");
    expect(blockText(byId(tree(), id))).toMatch(/^Ad budget \(k\$\): 75 .*0–100$/);
  });

  it("holds back other updates to the block being typed in until the text settles", async () => {
    const program = `$name = ""
root = Stack([box, hello])
box = Input("name", "Your name", "text", {}, $name)
hello = TextContent("Hello " + $name)`;
    const { tree, notion, renderer } = await setup(program, { inputSettleMs: SETTLE });
    const id = findBlock(tree(), "callout", "Your name").id;
    notion.mock.userEdit({ blockId: id, text: "Gr" });
    await renderer.pollOnce();
    // A patch arrives meanwhile and changes the input's placeholder: it must not overwrite "Gr"
    renderer.applyPatch(`box = Input("name", "Full name", "text", {}, $name)`);
    await renderer.idle();
    expect(blockText(byId(tree(), id))).toBe("Gr");

    typeMore(notion, tree(), id, "ace");
    await renderer.pollOnce();
    await sleep(SETTLE + 20);
    await renderer.pollOnce();
    expect(renderer.last!.view.store.get("$name")).toBe("Grace");
    expect(blockText(byId(tree(), id))).toBe("Grace");
    expect(blockText(findBlock(tree(), "paragraph", "Hello"))).toBe("Hello Grace");
  });

  it("takes ticks on the first poll, and typed text along with a tick in the same poll", async () => {
    // A long settle time: only a tick can make these show up after one poll
    const { tree, notion, renderer, events } = await setup(example("launch-plan.oui"), { inputSettleMs: 60_000 });
    notion.mock.userEdit({ blockId: findBlock(tree(), "to_do", "Write the README").id, checked: true });
    await renderer.pollOnce();
    expect(blockText(findBlock(tree(), "paragraph", "launch tasks done"))).toBe("1 of 4 launch tasks done");

    // Typed, then ticked "Join the beta" before the next poll: clicking means they stopped typing
    notion.mock.userEdit({ blockId: findBlock(tree(), "callout", "Your name").id, text: "Ada" });
    notion.mock.userEdit({ blockId: findBlock(tree(), "callout", "you@example.com").id, text: "ada@example.com" });
    notion.mock.userEdit({ blockId: findBlock(tree(), "callout", "pick a date").id, date: { start: "2027-01-04" } });
    notion.mock.userEdit({ blockId: findBlock(tree(), "to_do", "Join the beta").id, checked: true });
    await renderer.pollOnce();
    expect(events).toHaveLength(1);
    expect(events[0].formState?.signup).toMatchObject({ name: { value: "Ada" }, email: { value: "ada@example.com" } });
  });
});

describe("slow chart uploads", () => {
  /** The mock's API, with chart uploads held until `release()`. */
  async function slowUploads() {
    const notion = await mockNotion();
    cleanup.push(() => notion.close());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const api: NotionApi = {
      append: (...a) => notion.api.append(...a),
      update: (...a) => notion.api.update(...a),
      remove: (...a) => notion.api.remove(...a),
      children: (...a) => notion.api.children(...a),
      createPage: (...a) => notion.api.createPage(...a),
      upload: async (...a) => {
        await gate;
        return notion.api.upload(...a);
      },
    };
    const page = await api.createPage(notion.root, "slow");
    const writeErrors: string[] = [];
    const renderer = new NotionRenderer({ api, pageId: page, onWriteError: (e, c) => writeErrors.push(`${c}: ${(e as Error).message}`) });
    cleanup.push(() => renderer.close());
    return { notion, renderer, release, writeErrors, view: () => outline(notion.mock.tree(page)) };
  }

  it("keeps writing the blocks after a chart while it uploads, then puts the image in its place", async () => {
    const { renderer, release, writeErrors, view } = await slowUploads();
    renderer.update(`root = Stack([title, chart, after])
title = TextContent("Before the chart", "large-heavy")
chart = BarChart(["a", "b"], [Series("x", [1, 2])])
after = TextContent("After the chart")`, false);
    await waitFor(() => view().includes("paragraph: After the chart"), 3000);
    expect(view().some((l) => l.startsWith("image"))).toBe(false);
    release();
    await renderer.idle();
    expect(writeErrors).toEqual([]);
    const top = view().filter((l) => !l.startsWith(" "));
    expect(top).toEqual(["heading_2: Before the chart", "image", "toggle: Data (bar chart)", "paragraph: After the chart"]);
  });

  it("inserts a chart inside a column at its place", async () => {
    const { renderer, release, writeErrors, view } = await slowUploads();
    renderer.update(`root = Stack([chart, side], "row")
chart = BarChart(["a", "b"], [Series("x", [1, 2])])
side = TextContent("Beside the chart")`, false);
    await waitFor(() => view().some((l) => l.includes("Beside the chart")), 3000);
    release();
    await renderer.idle();
    expect(writeErrors).toEqual([]);
    expect(view().filter((l) => /^ {2,4}\S/.test(l) && !/^ {5}/.test(l)).map((l) => l.trim())).toEqual([
      "column",
      "image",
      "toggle: Data (bar chart)",
      "column",
      "paragraph: Beside the chart",
    ]);
  });
});

function allText(tree: any): string {
  return outline(tree).join("\n");
}

async function waitFor(check: () => boolean, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      if (check()) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(check()).toBe(true);
}
