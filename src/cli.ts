#!/usr/bin/env node
// openui-notion: stream an OpenUI answer into a Notion page as native blocks, then keep it live.
//
//   openui-notion --page <id|url> --prompt "Plan our product launch"     live model answer
//   openui-notion --page <id|url> --replay examples/launch-plan.oui      saved program, no model call
//   openui-notion --mock --replay examples/launch-plan.oui               local mock + preview, no Notion
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { ActionEvent } from "@openuidev/lang-core";
import { systemPrompt } from "./library/index.js";
import { ClientApi, DEFAULT_NOTION_VERSION, parsePageId } from "./notion/api.js";
import { NotionRenderer } from "./renderer.js";
import { DEFAULT_GATEWAY, DEFAULT_MODEL, GatewayError, streamCompletion, type ChatMessage } from "./stream/gateway.js";
import { replayChunks } from "./stream/replay.js";

const HELP = `openui-notion: render OpenUI Lang as live, native Notion blocks

Usage
  openui-notion --page <id|url> --prompt "<what to build>"   ask a model (OpenUI Gateway)
  openui-notion --page <id|url> --replay <file.oui>          stream a saved program (no model)
  openui-notion --mock --replay <file.oui>                   local mock Notion + preview page

Input
  --prompt <text>       Ask the model; needs THESYS_API_KEY in the environment or env file
  --replay <file>       Stream a saved .oui program as if a model wrote it; a bundled
                        example by name also works: launch-plan, all-components,
                        team-dashboard (with --tools), live-standup
  --stdin               Read the program from stdin (streamed as it arrives)
  --chunk <n>           Replay chunk size in characters (default 24)
  --delay <ms>          Replay delay between chunks (default 60)
  --save <file>         Save the model's answer as a .oui file for replay

Notion
  --page <id|url>       The page shared with your integration
  --append              Render into that page (default: a new sub-page under it)
  --title <text>        Title of the new sub-page
  --env-file <path>     Env file with NOTION_TOKEN (and THESYS_API_KEY); default ./.env
  --rps <n>             Requests per second (default 3, Notion's limit)
  --no-watch            Exit when the stream ends (default: keep watching for edits)
  --poll <ms>           How often to read back editable blocks (default 2500)
  --settle <ms>         How long typed text must stay unchanged before it is taken
                        (default 1500); ticks are taken at once
  --charts <mode>       image (PNG via file upload, default) or text (Unicode bars)
  --no-chart-data       No "Data" table under chart images
  --tools <module>      JS module whose exports are the tools for Query()/Mutation()
  --follow-ups          With --prompt: answer @ToAssistant clicks with an edit-mode patch
                        that updates the page in place (only changed blocks rewritten)
  --new-turns           With --follow-ups: write each answer below the last, after a divider
  --patch <file>        With --replay: answer the first @ToAssistant click with this saved
                        patch (bundled: launch-plan.patch), merged into the page in place

Mock
  --mock                Run against a local mock of the Notion API with a preview page
  --port <n>            Mock port (default 5304)
  --notion-url <url>    Base URL of another Notion-compatible API
  --notion-version <v>  Notion-Version header (default ${DEFAULT_NOTION_VERSION})

Model
  --model <id>          Default ${DEFAULT_MODEL}
  --gateway-url <url>   Default ${DEFAULT_GATEWAY}
  --print-prompt        Print the system prompt and exit
`;

async function main() {
  const { values: a } = parseArgs({
    options: {
      page: { type: "string" },
      prompt: { type: "string" },
      replay: { type: "string" },
      stdin: { type: "boolean" },
      chunk: { type: "string" },
      delay: { type: "string" },
      save: { type: "string" },
      append: { type: "boolean" },
      title: { type: "string" },
      "env-file": { type: "string" },
      rps: { type: "string" },
      "no-watch": { type: "boolean" },
      poll: { type: "string" },
      settle: { type: "string" },
      charts: { type: "string" },
      "no-chart-data": { type: "boolean" },
      tools: { type: "string" },
      "follow-ups": { type: "boolean" },
      "new-turns": { type: "boolean" },
      patch: { type: "string" },
      mock: { type: "boolean" },
      port: { type: "string" },
      "notion-url": { type: "string" },
      "notion-version": { type: "string" },
      model: { type: "string" },
      "gateway-url": { type: "string" },
      "print-prompt": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (a.help) return void process.stdout.write(HELP);
  if (a["print-prompt"]) return void process.stdout.write(systemPrompt() + "\n");

  loadEnv(a["env-file"]);
  const sources = [a.prompt, a.replay, a.stdin].filter(Boolean).length;
  if (sources !== 1) fail("Give exactly one of --prompt, --replay or --stdin. See --help.");

  // ─── Where to write ───
  let baseUrl = a["notion-url"];
  let token = process.env.NOTION_TOKEN;
  let pageId = a.page ? parsePageId(a.page) : undefined;
  let closeMock: (() => Promise<void>) | undefined;
  if (a.mock) {
    const { startMockNotion } = await import("./mock/server.js");
    const running = await startMockNotion({ port: Number(a.port ?? 5304) });
    baseUrl = `${running.url}`;
    token = running.mock.token;
    pageId ??= running.mock.rootPageId;
    closeMock = running.close;
    log(`Mock Notion running. Preview: ${running.url}/preview/`);
  }
  if (!token) fail("NOTION_TOKEN is not set. Put it in .env (or pass --env-file). See the README, \"Use it with your Notion\".");
  if (!pageId) fail("--page is required: the id or URL of a page shared with your integration.");

  const api = new ClientApi({
    auth: token!,
    baseUrl,
    rps: a.rps ? Number(a.rps) : 3,
    notionVersion: a["notion-version"],
    onRetry: ({ status, waitMs }) => log(`Notion said ${status}; waiting ${Math.round(waitMs / 100) / 10}s`),
  });

  let target = pageId!;
  if (!a.append) {
    const title = a.title ?? (a.prompt ? a.prompt.slice(0, 80) : a.replay ? path.basename(a.replay, path.extname(a.replay)) : "OpenUI answer");
    target = await api.createPage(pageId!, title, "✨");
    log(`Created sub-page "${title}"${a.mock ? "" : `: https://www.notion.so/${target.replace(/-/g, "")}`}`);
  }

  const toolProvider = a.tools ? await loadTools(a.tools) : undefined;
  const messages: ChatMessage[] = [];
  let renderer: NotionRenderer;
  const renderers: NotionRenderer[] = [];

  const onAction = (event: ActionEvent) => {
    if (event.type === "open_url") return log(`Open: ${String(event.params?.url)}`);
    if (event.type === "continue_conversation") {
      log(`Message for the assistant: "${event.humanFriendlyMessage}"`);
      if (a["follow-ups"] && a.prompt) void followUp(event).catch((e) => log(`Follow-up failed: ${(e as Error).message}`));
      else if (a.patch && !patched) void replayPatch();
      else if (!a.prompt) log("(replay mode: no model call; use --prompt with --follow-ups to answer it)");
      return;
    }
    log(`Action ${event.type}: ${JSON.stringify(event.params)}`);
  };

  const makeRenderer = (afterId?: string | null) => {
    const r = new NotionRenderer({
      api,
      pageId: target,
      afterId,
      toolProvider,
      render: { charts: a.charts === "text" ? "text" : "image", chartData: !a["no-chart-data"] },
      inputSettleMs: a.settle === undefined ? undefined : Number(a.settle),
      onAction,
      onError: (errors) => errors.forEach((e) => log(`OpenUI ${e.code}${e.statementId ? ` in ${e.statementId}` : ""}: ${e.message}`)),
      onWriteError: (e, ctx) => log(`Notion write failed (${ctx}): ${(e as Error)?.message ?? e}`),
    });
    renderers.push(r);
    return r;
  };

  // ─── The first answer ───
  renderer = makeRenderer();
  const started = Date.now();
  if (a.prompt) {
    // Edit mode only when answers patch the page; otherwise every answer is a full program
    const editMode = Boolean(a["follow-ups"] && !a["new-turns"]);
    messages.push({ role: "system", content: systemPrompt({ editMode }) }, { role: "user", content: a.prompt });
    const answer = await streamAnswer(renderer, messages, a);
    if (a.save) fs.writeFileSync(a.save, answer);
  } else if (a.replay) {
    const program = fs.readFileSync(replayPath(a.replay), "utf8");
    await renderer.stream(replayChunks(program, { chunkSize: Number(a.chunk ?? 24), delayMs: Number(a.delay ?? 60) }));
  } else {
    process.stdin.setEncoding("utf8");
    await renderer.stream(process.stdin as AsyncIterable<string>);
  }
  await renderer.idle();
  const s = api.fetch.stats;
  log(`Done in ${((Date.now() - started) / 1000).toFixed(1)}s: ${s.requests} Notion requests (${s.rateLimited} rate limited).`);

  async function followUp(event: ActionEvent) {
    const context = ["User clicked: " + event.humanFriendlyMessage, event.formState ?? {}, ...(event.params?.context != null ? [event.params.context] : [])];
    const user = `${event.humanFriendlyMessage}\ncontext and form values = ${JSON.stringify(context)}`;
    if (a["new-turns"]) {
      messages.push({ role: "user", content: user });
      // The new answer goes below everything so far, after a divider
      const lastId = (await api.children(target)).at(-1)?.id ?? null;
      const [divider] = await api.append(target, [{ type: "divider", divider: {} }], lastId ? { type: "after_block", after_block: { id: lastId } } : undefined);
      const next = makeRenderer(divider.id);
      await streamAnswer(next, messages, a);
      await next.idle();
      next.watch(Number(a.poll ?? 2500));
      return;
    }
    // Edit mode: the model sees the current program (as its last turn) and answers with a patch
    const last = messages.findLast((m) => m.role === "assistant");
    if (last) last.content = renderer.program ?? last.content;
    messages.push({ role: "user", content: user });
    log("The model is writing an edit…");
    const before = api.fetch.stats.requests;
    let patch = "";
    await renderer.streamPatch(
      (async function* () {
        for await (const delta of modelStream(messages, a)) yield ((patch += delta), delta);
      })(),
    );
    messages.push({ role: "assistant", content: patch });
    await renderer.idle();
    log(`Patched the page in place: ${api.fetch.stats.requests - before} Notion requests.`);
  }

  let patched = false;
  async function replayPatch() {
    patched = true;
    const patch = fs.readFileSync(replayPath(a.patch!), "utf8");
    log(`Replaying the saved patch ${a.patch} as the answer…`);
    const before = api.fetch.stats.requests;
    await renderer.streamPatch(replayChunks(patch, { chunkSize: Number(a.chunk ?? 24), delayMs: Number(a.delay ?? 60) }));
    await renderer.idle();
    log(`Patched the page in place: ${api.fetch.stats.requests - before} Notion requests.`);
  }

  // ─── Live ───
  if (a["no-watch"]) {
    renderers.forEach((r) => r.close());
    await closeMock?.();
    return;
  }
  renderer.watch(Number(a.poll ?? 2500));
  log("Watching the page for edits (tick a to-do, type in an input). Ctrl+C to stop.");
  process.on("SIGINT", async () => {
    renderers.forEach((r) => r.close());
    await closeMock?.();
    process.exit(0);
  });
}

/** A file path, or the name of a bundled example ("launch-plan"). */
function replayPath(name: string): string {
  if (fs.existsSync(name)) return name;
  const bundled = fileURLToPath(new URL(`../examples/${path.basename(name, ".oui")}.oui`, import.meta.url));
  if (fs.existsSync(bundled)) return bundled;
  throw new Error(`No file ${name}, and no bundled example of that name (try launch-plan, all-components, team-dashboard).`);
}

async function streamAnswer(renderer: NotionRenderer, messages: ChatMessage[], a: Record<string, unknown>) {
  const apiKey = process.env.THESYS_API_KEY;
  if (!apiKey) fail("THESYS_API_KEY is not set (needed for --prompt). Use --replay to stream a saved program instead.");
  let text = "";
  try {
    await renderer.stream(
      (async function* () {
        for await (const delta of streamCompletion({
          apiKey: apiKey!,
          baseUrl: a["gateway-url"] as string | undefined,
          model: a.model as string | undefined,
          messages,
        })) {
          text += delta;
          yield delta;
        }
      })(),
    );
  } catch (e) {
    if (e instanceof GatewayError) fail(`Gateway refused the request${e.type ? ` (${e.type})` : ""}: ${e.message}`);
    throw e;
  }
  messages.push({ role: "assistant", content: text });
  return text;
}

/** The model's answer, chunk by chunk (for patches, which are merged once complete). */
async function* modelStream(messages: ChatMessage[], a: Record<string, unknown>): AsyncGenerator<string> {
  const apiKey = process.env.THESYS_API_KEY;
  if (!apiKey) fail("THESYS_API_KEY is not set (needed for --prompt).");
  try {
    yield* streamCompletion({ apiKey: apiKey!, baseUrl: a["gateway-url"] as string | undefined, model: a.model as string | undefined, messages });
  } catch (e) {
    if (e instanceof GatewayError) fail(`Gateway refused the request${e.type ? ` (${e.type})` : ""}: ${e.message}`);
    throw e;
  }
}

async function loadTools(file: string) {
  const mod = await import(pathToFileURL(path.resolve(file)).href);
  const tools = mod.default ?? mod;
  log(`Tools: ${Object.keys(tools).join(", ")}`);
  return tools;
}

/** Reads KEY=value lines into process.env without overriding what is set. Values are never printed. */
function loadEnv(file?: string) {
  const target = file ?? (fs.existsSync(".env") ? ".env" : undefined);
  if (!target) return;
  if (!fs.existsSync(target)) fail(`Env file not found: ${target}`);
  try {
    process.loadEnvFile(target);
  } catch {
    fail(`Could not read env file ${target}`);
  }
}

function log(msg: string) {
  process.stderr.write(`openui-notion: ${msg}\n`);
}

function fail(msg: string): never {
  log(msg);
  process.exit(1);
}

main().catch((e) => {
  log(e?.stack ?? String(e));
  process.exit(1);
});
