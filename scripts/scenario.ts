// The demo scenario, shared by `npm run demo` (for recording) and `npm run screenshots`.
// A mock Notion with the preview page, the launch plan streamed in at Notion's real rate limit,
// then the edits a person makes in Notion, one at a time.
import fs from "node:fs";
import path from "node:path";
import { ClientApi } from "../src/notion/api.js";
import { NotionRenderer } from "../src/renderer.js";
import { startMockNotion } from "../src/mock/server.js";
import { replayChunks } from "../src/stream/replay.js";

export const ROOT = path.resolve(import.meta.dirname, "..");

export async function startScenario(options: { port?: number; file?: string; chunk?: number; delay?: number; poll?: number; log?: (s: string) => void } = {}) {
  const log = options.log ?? (() => {});
  // Notion's limits: about 3 requests per second on average, small bursts allowed
  const running = await startMockNotion({ port: options.port ?? 5304, perSecond: 5, perMinute: 180, latencyMs: 60 });
  const { mock } = running;
  const api = new ClientApi({ auth: mock.token, baseUrl: running.url, rps: 3 });
  const file = options.file ?? path.join(ROOT, "examples/launch-plan.oui");
  const program = fs.readFileSync(file, "utf8");
  let page = "";
  let renderer: NotionRenderer | null = null;
  const events: unknown[] = [];
  let closed = false;
  let replying: Promise<void> = Promise.resolve();

  // The next turn, as `--follow-ups` writes it: a divider, then the answer below. The demo has
  // no model, so the answer is a fixed program filled in with the submitted form.
  function reply(formState: Record<string, any>) {
    const f = formState.signup ?? {};
    const name = String(f.name?.value ?? "there").replace(/"/g, "'");
    const email = String(f.email?.value ?? "").replace(/"/g, "'");
    const start = String(f.start?.value ?? "soon");
    const answer = `root = Stack([done, next])
done = Callout("success", "You're on the beta list, ${name}", "We'll write to ${email} before ${start}.")
next = TextContent("Next: tick the remaining launch tasks above, the progress line keeps count.", "small")`;
    replying = (async () => {
      const lastId = (await api.children(page)).at(-1)?.id;
      const [divider] = await api.append(page, [{ type: "divider", divider: {} }], lastId ? { type: "after_block", after_block: { id: lastId } } : undefined);
      const next = new NotionRenderer({ api, pageId: page, afterId: divider.id });
      await next.stream(replayChunks(answer, { chunkSize: 24, delayMs: 40 }));
      await next.idle();
      next.close();
    })();
  }

  return {
    url: running.url,
    preview: `${running.url}/preview/`,
    mock,
    events,
    /** Creates the page and streams the program into it. */
    async stream() {
      page = await api.createPage(mock.rootPageId, path.basename(file, ".oui").replace(/-/g, " ").replace(/^\w/, (c) => c.toUpperCase()), "🚀");
      renderer = new NotionRenderer({
        api,
        pageId: page,
        onAction: (e) => {
          events.push(e);
          log(`event: ${e.type} ${JSON.stringify(e.humanFriendlyMessage ?? e.params ?? "")}`);
          if (e.type === "continue_conversation") void reply(e.formState ?? {});
        },
      });
      const t0 = Date.now();
      await renderer.stream(replayChunks(program, { chunkSize: options.chunk ?? 24, delayMs: options.delay ?? 50 }));
      await renderer.idle();
      log(`streamed in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${mock.stats.requests} requests, ${mock.stats.rateLimited} rate limited`);
      renderer.watch(options.poll ?? 1000);
    },
    /** Waits for the canned reply to finish writing. */
    replied: () => replying,
    /** Finds a block on the page by type and text, as a person would by looking. */
    find(type: string, contains: string): string {
      const walk = (bs: any[]): any => {
        for (const b of bs) {
          const text = (b[b.type]?.rich_text ?? []).map((r: any) => r.plain_text).join("");
          if (b.type === type && text.includes(contains)) return b;
          const inner = walk(b.children ?? []);
          if (inner) return inner;
        }
      };
      const found = walk((mock.tree(page) as any).children);
      if (!found) throw new Error(`No ${type} with "${contains}"`);
      return found.id;
    },
    async close() {
      if (closed) return;
      closed = true;
      renderer?.close();
      await renderer?.stopWatching();
      await running.close();
    },
  };
}

export type Scenario = Awaited<ReturnType<typeof startScenario>>;

/** The edits of the demo, in order: what a person does in Notion. */
export const EDITS: { say: string; edit: (s: Scenario) => Parameters<Scenario["mock"]["userEdit"]>[0] }[] = [
  { say: "Tick 'Write the README'", edit: (s) => ({ blockId: s.find("to_do", "Write the README"), checked: true }) },
  { say: "Tick 'Test against the mock'", edit: (s) => ({ blockId: s.find("to_do", "Test against the mock"), checked: true }) },
  { say: "Type 80 into the budget slider", edit: (s) => ({ blockId: s.find("callout", "Ad budget"), text: "Ad budget (k$): 80" }) },
  { say: "Tick 'Join the beta' with empty fields", edit: (s) => ({ blockId: s.find("to_do", "Join the beta"), checked: true }) },
  { say: "Type a name", edit: (s) => ({ blockId: s.find("callout", "Your name"), text: "Ada Lovelace" }) },
  { say: "Type an email", edit: (s) => ({ blockId: s.find("callout", "you@example.com"), text: "ada@example.com" }) },
  { say: "Pick a start date", edit: (s) => ({ blockId: s.find("callout", "pick a date"), date: { start: "2027-01-04" } }) },
  { say: "Tick 'Join the beta' again", edit: (s) => ({ blockId: s.find("to_do", "Join the beta"), checked: true }) },
];
