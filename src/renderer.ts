// NotionRenderer: one OpenUI message rendered into a Notion page.
//
// The language (parsing, streaming, state, expressions, actions, Query/Mutation) is the official
// runtime from @openuidev/lang-core/runtime, driven the way its headless reference driver does:
// render → mount (first time) or commit → render, plus a subscription that renders again on
// every store or query change. Each render maps the evaluated tree to virtual blocks and hands
// them to BlockSync, which writes the difference to Notion under the rate limit.
import { mergeStatements, type ActionEvent, type Library, type OpenUIError } from "@openuidev/lang-core";
import {
  createRendererRuntime,
  type FieldErrors,
  type RendererRuntime,
  type RendererTree,
  type RendererView,
  type ToolProviderInput,
} from "@openuidev/lang-core/runtime";
import { notionLibrary } from "./library/index.js";
import type { NotionApi } from "./notion/api.js";
import { BlockSync } from "./notion/sync.js";
import { defaultRenderOptions, MapContext, type PassState, type RenderOptions } from "./render/context.js";
import { callout, type VBlock } from "./render/vblock.js";
import { text } from "./notion/rich-text.js";

export interface NotionRendererOptions {
  api: NotionApi;
  /** The page (or block) to render into. */
  pageId: string;
  /** Render after this existing block (to keep what the page already holds above). */
  afterId?: string | null;
  library?: Library<any, any>;
  /** Tools for Query() and Mutation(): a map of async functions, or an MCP client. */
  toolProvider?: ToolProviderInput;
  /** Restored state (`$`-keys are bindings, other keys forms). */
  initialState?: Record<string, unknown>;
  render?: Partial<RenderOptions>;
  /**
   * How long typed text must stay the same before it is taken (ms, default 1500): read the same
   * on two polls this far apart, so a poll that lands mid-word never commits half-typed text.
   * Ticks and picked dates are taken at once. 0 takes text on the first read.
   */
  inputSettleMs?: number;
  onAction?(event: ActionEvent): void;
  onError?(errors: OpenUIError[]): void;
  onStateUpdate?(state: Record<string, unknown>): void;
  /** A Notion request that failed (after retries). */
  onWriteError?(error: unknown, context: string): void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The statement still being written: the last one in the text so far. Its arguments are not all
 * in yet (TextContent's size, Stack's direction, a chart's data…), so the block type it maps to
 * can still change; it is written once the next statement starts or the stream ends.
 */
/** Shown at the top of the page while an edit-mode patch streams in; removed when it is merged. */
const UPDATING_HINT = callout("openui:updating", text("Updating this page…", { italic: true, color: "gray" }), "⏳", "gray_background");

/** Whether a statement still refers to names that haven't been written (or finished) yet. */
function refsWaiting(text: string, unresolved: string[]): (statement: string) => boolean {
  const missing = new Set(unresolved.filter(Boolean));
  if (!missing.size) return () => false;
  const sources = new Map<string, string>();
  for (const m of text.matchAll(/^[ \t]*(\$?[A-Za-z_]\w*)[ \t]*=(?!=)(.*)$/gm)) sources.set(m[1], m[2]);
  return (statement) => {
    // References only: not words inside strings, not component or function calls
    const code = (sources.get(statement) ?? "").replace(/"(?:[^"\\]|\\.)*"?/g, '""');
    return [...code.matchAll(/(\$?[A-Za-z_]\w*)(?![\w(])(?!\s*\()/g)].some((m) => missing.has(m[1]));
  };
}

export function openStatement(text: string): string | null {
  let last: string | null = null;
  for (const m of text.matchAll(/^[ \t]*(\$?[A-Za-z_][\w]*)[ \t]*=(?!=)/gm)) last = m[1];
  return last;
}

export class NotionRenderer {
  readonly runtime: RendererRuntime;
  readonly sync: BlockSync;
  private readonly library: Library<any, any>;
  private readonly renderOptions: RenderOptions;
  private response: string | null = null;
  private streaming = false;
  private mounted = false;
  private closed = false;
  /** While an edit-mode patch streams in: a hint at the top of the page. */
  private patching = false;
  private scheduled = false;
  private unsubscribe: () => void;
  private fieldErrors = new Map<string, FieldErrors>();
  private live: { stop: boolean; done: Promise<void> } | null = null;
  /** The last virtual tree (for tests and the preview). */
  blocks: VBlock[] = [];
  /** The runtime's last output: the evaluated element tree and the view components read. */
  last: { view: RendererView; tree: RendererTree } | null = null;

  constructor(private readonly options: NotionRendererOptions) {
    this.library = options.library ?? notionLibrary;
    this.renderOptions = { ...defaultRenderOptions, ...options.render };
    this.sync = new BlockSync({
      api: options.api,
      rootId: options.pageId,
      afterId: options.afterId,
      settleMs: options.inputSettleMs,
      onError: (e, ctx) => (options.onWriteError ? options.onWriteError(e, ctx) : console.error(`[openui-notion] ${ctx}:`, e)),
    });
    this.runtime = createRendererRuntime({
      library: this.library,
      initialState: () => this.options.initialState,
      toolProvider: () => this.options.toolProvider,
      callbacks: () => ({
        onAction: this.options.onAction,
        onError: this.options.onError,
        onStateUpdate: this.options.onStateUpdate,
      }),
    });
    this.unsubscribe = this.runtime.subscribe(() => this.schedule());
  }

  /** Renders the response so far. Call with each new chunk, then once with `isStreaming: false`. */
  update(response: string | null, isStreaming: boolean) {
    if (this.closed) return;
    this.response = response;
    this.streaming = isStreaming;
    this.render();
  }

  /** Streams text chunks into the page and finishes the stream. */
  async stream(chunks: AsyncIterable<string> | Iterable<string>) {
    let text = "";
    for await (const chunk of chunks) {
      text += chunk;
      this.update(text, true);
    }
    this.update(text, false);
  }

  /** The program on the page: the last response, with every patch merged in. */
  get program(): string | null {
    return this.response;
  }

  /**
   * Edit mode (OpenUI spec: prompt.md 6.4, language.md 7). Merges a patch, only the changed
   * statements (or prose with a fenced patch), into the current program with lang-core's
   * `mergeStatements`, then renders the result. The page is patched in place: statements the
   * patch leaves alone keep their blocks and ids, and only blocks whose content changed are
   * rewritten; `name = null` deletes a statement and its blocks. State is kept.
   */
  applyPatch(patch: string): string {
    const merged = this.response ? mergeStatements(this.response, patch) : patch;
    this.update(merged, false);
    return merged;
  }

  /**
   * Streams an edit-mode patch and merges it once it is complete. The spec merges at the end
   * on purpose: merging a half-written patch could drop statements its unfinished `root`
   * doesn't reach yet. Returns the merged program.
   */
  async streamPatch(chunks: AsyncIterable<string> | Iterable<string>): Promise<string> {
    // The patch is merged only at the end, so the page says it is being updated meanwhile
    this.patching = true;
    if (this.response !== null) this.render();
    let text = "";
    try {
      for await (const chunk of chunks) text += chunk;
    } catch (error) {
      // No patch: take the hint away again
      this.patching = false;
      if (this.response !== null) this.render();
      throw error;
    }
    this.patching = false;
    return this.applyPatch(text);
  }

  /** Resolves when every write so far has reached Notion. */
  async idle() {
    // A render scheduled by a state change may queue more writes
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
      await this.sync.idle();
      if (!this.scheduled && !this.sync.pending) return;
    }
  }

  /**
   * Watches the page for the user's edits (ticked to-dos, typed inputs, picked dates, edited
   * cells) and applies them to state; dependent blocks are rewritten. Notion has no push
   * channel without a public webhook URL, so this polls only the blocks that can change.
   */
  watch(intervalMs = 2500) {
    if (this.live) return;
    const live = { stop: false, done: Promise.resolve() };
    live.done = (async () => {
      while (!live.stop && !this.closed) {
        await sleep(intervalMs);
        if (live.stop || this.closed) break;
        if (this.sync.hasControls()) await this.sync.poll();
      }
    })();
    this.live = live;
  }

  /** Reads the page for edits once, now. */
  async pollOnce() {
    await this.sync.poll();
    await this.idle();
  }

  async stopWatching() {
    if (!this.live) return;
    this.live.stop = true;
    await this.live.done;
    this.live = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.live) this.live.stop = true;
    this.unsubscribe();
    this.runtime.unmount();
  }

  private schedule() {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (!this.closed && this.response !== null) this.render();
    });
  }

  private render() {
    const rt = this.runtime;
    rt.render(this.response, this.streaming);
    if (!this.mounted) {
      this.mounted = true;
      rt.mount();
    } else rt.commit();
    const { view, tree } = (this.last = rt.render(this.response, this.streaming));

    const pass: PassState = {
      view,
      library: this.library as PassState["library"],
      options: this.renderOptions,
      defaults: [],
      errors: this.fieldErrors,
      validators: new Map(),
      invalidate: () => this.schedule(),
      openStatement: this.streaming ? openStatement(this.response ?? "") : null,
      waitsForRefs: this.streaming
        ? refsWaiting(this.response ?? "", [...(rt.getParseResult()?.meta.unresolved ?? []), openStatement(this.response ?? "") ?? ""])
        : undefined,
    };
    let blocks: VBlock[] = [];
    try {
      blocks = tree.root ? new MapContext(pass, "root").blocks([tree.root]) : [];
    } catch (error) {
      // A mapper that throws keeps the last good page, like a render-error boundary
      rt.setRenderError(this, { error } as never);
      this.options.onWriteError?.(error, "render");
      return;
    }
    rt.setRenderError(this, null);
    this.blocks = blocks;
    this.sync.reconcile(this.patching ? [UPDATING_HINT, ...blocks] : blocks);
    // Effects after the render: component defaults (gated on streaming inside the runtime)
    for (const request of pass.defaults) view.applyDefault(request);
  }
}
