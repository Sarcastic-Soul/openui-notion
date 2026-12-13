// Keeps a Notion page in step with the virtual block tree, under Notion's rate limits.
//
// `reconcile(blocks)` diffs the new tree against the mounted one by key and queues operations;
// the writer runs them one at a time and reads the latest wanted content when an operation runs,
// so a paragraph that grows over twenty chunks is written once or twice, not twenty times.
//
//   - New blocks are appended in order, after their previous sibling. Neighbours queued
//     together go in one request (up to 100), with children and grandchildren inline.
//   - A block whose content changed is updated in place. Its Notion id never changes.
//   - A block whose type changed (or a table whose width changed) is replaced.
//   - Ids of blocks created inline are looked up only when something needs them.
//   - A chart is uploaded in the background. The blocks after it are written meanwhile; the
//     image is inserted in its place (after its previous sibling) once the upload is done.
//   - `poll()` reads back blocks the user can change (to-dos, inputs, dates, table cells)
//     and hands the changes to their controls. Typed text is taken only once it has settled.
import type { NotionApi, NotionBlock, Position } from "./api.js";
import { findDateMention, plainText } from "./rich-text.js";
import { type BlockType, type Control, type Upload, type VBlock } from "../render/vblock.js";

interface Node {
  key: string;
  type: BlockType | "page";
  data: Record<string, unknown>;
  children: Node[];
  parent: Node | null;
  /** Notion block id once known. */
  id?: string;
  /** pending: not created; live: exists in Notion (id may still be unknown); gone: deleted or failed. */
  state: "pending" | "live" | "gone";
  /** The content Notion holds, as JSON of `data`: what we wrote or what we read back. */
  remote?: string;
  control?: Control;
  upload?: Upload;
  /** Hash and file upload id of the last finished upload. */
  uploaded?: { hash: string; id: string };
  /** Hash of the upload in flight. */
  uploading?: string;
  /** Hash of the image Notion shows. */
  shown?: string;
  queued?: boolean;
  /** The user's edit, not settled yet: what was read and when it was first read. */
  typing?: { seen: string; since: number };
  /** An update held back while the user was typing in the block. */
  deferred?: boolean;
}

type Op =
  | { kind: "create" | "update"; node: Node }
  /** `siblings`: the parent's children when it was removed, to find an id it never got. */
  | { kind: "delete"; node: Node; siblings: Node[] }
  | { kind: "poll" };

export interface SyncStats {
  creates: number;
  updates: number;
  deletes: number;
  reads: number;
  uploads: number;
  /** Updates skipped because Notion already held the latest content. */
  coalesced: number;
}

export interface BlockSyncOptions {
  api: NotionApi;
  /** The page (or block) the tree renders into. */
  rootId: string;
  /** Render after this existing block instead of at the start of an empty page. */
  afterId?: string | null;
  /**
   * How long typed text must stay the same before it is taken (ms, default 1500). A changed
   * input is read on two polls at least this far apart before its control hears of it, so a
   * poll that lands mid-word never commits half-typed text. 0 takes text on the first read.
   */
  settleMs?: number;
  onError?(error: unknown, context: string): void;
}

export const DEFAULT_SETTLE_MS = 1500;

/** Fields Notion does not accept in an update for a block type. */
const NOT_UPDATABLE: Partial<Record<BlockType, string[]>> = {
  // Updating an image takes caption plus external or file_upload, without `type`
  image: ["type"],
  table: ["table_width"],
  heading_1: ["is_toggleable"],
  heading_2: ["is_toggleable"],
  heading_3: ["is_toggleable"],
};
const NOTHING_TO_UPDATE = new Set<string>(["divider", "column_list", "column"]);
const MAX_BATCH = 100;
/** Levels of children a block type must be created with. */
const LEVELS_NEEDED: Partial<Record<BlockType, number>> = { column_list: 2, table: 1 };
const MAX_NESTING = 2;

export class BlockSync {
  readonly root: Node;
  readonly stats: SyncStats = { creates: 0, updates: 0, deletes: 0, reads: 0, uploads: 0, coalesced: 0 };
  private queue: Op[] = [];
  private running: Promise<void> | null = null;
  private idleWaiters: (() => void)[] = [];
  private byId = new Map<string, Node>();
  /** Chart uploads running in the background. */
  private uploads = 0;
  private readonly settleMs: number;

  constructor(private readonly options: BlockSyncOptions) {
    this.root = { key: "", type: "page", data: {}, children: [], parent: null, id: options.rootId, state: "live" };
    this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  }

  // ─── Diff ───

  /** Makes the page match `blocks`: queues creates, updates and deletes. */
  reconcile(blocks: VBlock[]) {
    this.diffChildren(this.root, blocks);
    this.kick();
  }

  private diffChildren(parent: Node, next: VBlock[]) {
    const old = new Map(parent.children.map((c, i) => [c.key, { node: c, index: i }]));
    const result: Node[] = [];
    let lastIndex = -1;
    for (const v of next) {
      const found = old.get(v.key);
      // Notion can't move blocks: a kept block must also keep its order
      // A block the user deleted in Notion (state "gone") is written again
      if (found && found.node.state !== "gone" && found.index > lastIndex && this.sameShape(found.node, v)) {
        old.delete(v.key);
        lastIndex = found.index;
        const node = found.node;
        node.control = v.control;
        const uploadChanged = v.upload?.hash !== node.upload?.hash;
        node.upload = v.upload;
        if (!sameJson(node.data, v.data) || uploadChanged) {
          node.data = v.data;
          this.enqueueUpdate(node);
        }
        this.diffChildren(node, v.children);
        result.push(node);
      } else {
        const node = this.mount(v, parent);
        result.push(node);
        this.queue.push({ kind: "create", node });
      }
    }
    for (const { node } of old.values()) this.unmount(node, parent.children);
    parent.children = result;
  }

  private sameShape(node: Node, v: VBlock) {
    if (node.type !== v.type) return false;
    if (v.type === "table") return node.data.table_width === v.data.table_width;
    if (v.type.startsWith("heading_")) return Boolean(node.data.is_toggleable) === Boolean(v.data.is_toggleable);
    return true;
  }

  private mount(v: VBlock, parent: Node): Node {
    const node: Node = {
      key: v.key,
      type: v.type,
      data: v.data,
      children: [],
      parent,
      state: "pending",
      control: v.control,
      upload: v.upload,
    };
    node.children = v.children.map((c) => this.mount(c, node));
    return node;
  }

  private unmount(node: Node, siblings: Node[]) {
    const wasCreated = node.state === "live";
    this.markGone(node);
    // Deleting a block deletes its children in Notion too
    if (wasCreated) this.queue.push({ kind: "delete", node, siblings: [...siblings] });
  }

  /** Gone nodes keep their id in `byId` until deleted, so their blocks are never matched to others. */
  private markGone(node: Node) {
    node.state = "gone";
    node.children.forEach((c) => this.markGone(c));
  }

  private enqueueUpdate(node: Node) {
    if (node.queued || node.state === "gone") return;
    node.queued = true;
    this.queue.push({ kind: "update", node });
  }

  // ─── Writer ───

  /** Resolves when every queued operation and chart upload has run. */
  idle(): Promise<void> {
    if (!this.running && !this.queue.length && !this.uploads) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  get pending() {
    return this.queue.length + this.uploads;
  }

  private kick() {
    if (this.running) return;
    if (!this.queue.length) {
      if (!this.uploads) this.idleWaiters.splice(0).forEach((r) => r());
      return;
    }
    this.running = this.drain().finally(() => {
      this.running = null;
      this.kick();
    });
  }

  private async drain() {
    while (this.queue.length) {
      const op = this.queue.shift()!;
      try {
        if (op.kind === "create") await this.runCreate(op.node);
        else if (op.kind === "update") await this.runUpdate(op.node);
        else if (op.kind === "delete") await this.runDelete(op.node, op.siblings);
        else await this.runPoll();
      } catch (error) {
        if (op.kind !== "poll" && op.kind !== "delete") op.node.state = op.node.state === "pending" ? "gone" : op.node.state;
        this.options.onError?.(error, op.kind === "poll" ? "poll" : `${op.kind} ${op.node.type} ${op.node.key}`);
      }
    }
  }

  private async runCreate(first: Node) {
    if (first.state !== "pending") return;
    const parent = first.parent!;
    if (parent.state === "gone") return;
    if (parent.state === "pending") {
      // Its parent is created later in the queue; it will bring this node with it
      return;
    }
    // A chart whose image isn't uploaded yet is written when it is; the blocks after it don't wait
    if (!this.ready(first)) return this.startUpload(first);
    const parentId = await this.idOf(parent);
    if (!parentId) return;

    // Neighbours still waiting right after this one go in the same request
    const siblings = parent.children;
    const start = siblings.indexOf(first);
    const batch: Node[] = [];
    for (let i = start; i < siblings.length && batch.length < MAX_BATCH; i++) {
      if (siblings[i].state !== "pending" || !this.ready(siblings[i])) break;
      batch.push(siblings[i]);
    }
    const position = await this.positionFor(parent, start);
    const leftovers: Node[] = [];
    const payload: object[] = [];
    let budget = 900; // Notion allows 1000 block elements per request
    for (const node of batch) {
      if (budget <= 0) break;
      const counter = { n: 0 };
      payload.push(await this.serialize(node, 0, leftovers, counter));
      budget -= counter.n;
    }
    const sent = batch.slice(0, payload.length);
    const results = await this.options.api.append(parentId, payload, position);
    this.stats.creates += 1;
    // Notion returns the created blocks in request order. If the results don't match the request
    // (count or types), ids by position can't be trusted: read the parent and match again
    const matches = results.length === sent.length && sent.every((n, i) => results[i]?.type === n.type);
    if (matches) sent.forEach((node, i) => this.setId(node, results[i].id));
    else await this.recoverIds(parent, parentId, sent);
    // Too deep or too many for this request: they follow, right away, in order
    const rest = batch.slice(payload.length);
    this.queue.unshift(...[...leftovers, ...rest].map((node) => ({ kind: "create" as const, node })));
  }

  /**
   * After an append whose results didn't line up: match the sent blocks to the parent's real
   * children by order and type. Anything that didn't arrive is queued to be written again.
   */
  private async recoverIds(parent: Node, parentId: string, sent: Node[]) {
    await this.readChildren(parent, parentId);
    const missing = sent.filter((n) => !n.id);
    const reset = (n: Node) => {
      n.state = "pending";
      n.id = undefined;
      n.children.forEach(reset);
    };
    missing.forEach(reset);
    this.queue.unshift(...missing.map((node) => ({ kind: "create" as const, node })));
  }

  /** The block as Notion's append endpoint takes it; marks what it includes as live. */
  private async serialize(node: Node, depth: number, leftovers: Node[], counter: { n: number }): Promise<object> {
    counter.n++;
    node.state = "live";
    node.queued = false;
    const data = this.contentOf(node);
    node.remote = JSON.stringify(node.data);
    node.shown = node.upload?.hash;
    const body: Record<string, any> = { object: "block", type: node.type, [node.type]: { ...data } };
    const live = node.children.filter((c) => c.state === "pending");
    if (live.length && depth < MAX_NESTING) {
      body[node.type].children = [];
      for (const [i, child] of live.entries()) {
        // A table needs its rows, a column list its columns and their blocks, in the same request.
        // A chart still uploading follows on its own once it is uploaded
        if (i >= MAX_BATCH || !this.ready(child) || depth + 1 + (LEVELS_NEEDED[child.type as BlockType] ?? 0) > MAX_NESTING) leftovers.push(child);
        else body[node.type].children.push(await this.serialize(child, depth + 1, leftovers, counter));
      }
      if (!body[node.type].children.length) delete body[node.type].children;
    } else if (live.length) leftovers.push(...live);
    if (node.type === "column" && !body.column.children) {
      // Notion needs at least one block in a column
      body.column.children = [{ object: "block", type: "paragraph", paragraph: { rich_text: [] } }];
    }
    return body;
  }

  /** The type-specific content; a chart's points to its uploaded image (see `ready`). */
  private contentOf(node: Node): Record<string, unknown> {
    if (!node.upload) return node.data;
    return { ...node.data, type: "file_upload", file_upload: { id: node.uploaded!.id }, caption: node.upload.caption };
  }

  /** Whether the block can be written now: it has no chart, or its chart image is uploaded. */
  private ready(node: Node): boolean {
    return !node.upload || node.uploaded?.hash === node.upload.hash;
  }

  /**
   * Draws and uploads a chart in the background (through the same rate-limited client), so the
   * write queue keeps going. When it is done, the block is created or updated.
   */
  private startUpload(node: Node) {
    const up = node.upload!;
    if (node.uploading === up.hash) return;
    node.uploading = up.hash;
    this.uploads++;
    void (async () => {
      try {
        const bytes = await up.render();
        const id = await this.options.api.upload(up.filename, up.contentType, bytes);
        this.stats.uploads++;
        if (node.uploading === up.hash) node.uploading = undefined;
        // A newer chart replaced it in the meantime: that one's upload writes the block
        if (node.upload?.hash !== up.hash) {
          if (node.state !== "gone" && !this.ready(node)) this.startUpload(node);
          return;
        }
        node.uploaded = { hash: up.hash, id };
        if (node.state === "pending") this.queue.push({ kind: "create", node });
        else this.enqueueUpdate(node);
      } catch (error) {
        if (node.uploading === up.hash) node.uploading = undefined;
        // Not written: the next render of this element tries again
        if (node.state === "pending") this.markGone(node);
        this.options.onError?.(error, `upload ${node.type} ${node.key}`);
      } finally {
        this.uploads--;
        this.kick();
      }
    })();
  }

  private async runUpdate(node: Node) {
    node.queued = false;
    if (node.state !== "live" || NOTHING_TO_UPDATE.has(node.type)) return;
    // Never write over a block (or table) the user is still typing in; it is written once settled
    if (node.typing || node.parent?.typing) {
      node.deferred = true;
      return;
    }
    // A changed chart: Notion shows the old image until the new one is uploaded
    if (!this.ready(node)) return this.startUpload(node);
    const uploadStale = node.upload && node.shown !== node.upload.hash;
    if (!uploadStale && node.remote === JSON.stringify(node.data)) {
      this.stats.coalesced++;
      return;
    }
    // An input that already reads as its value, the way the person typed it: leave it alone, so
    // a person who goes on typing doesn't have the block rewritten under the cursor
    if (node.control?.kind === "text" && node.remote && typedAsWanted(JSON.parse(node.remote), node.data)) {
      node.remote = JSON.stringify(node.data);
      this.stats.coalesced++;
      return;
    }
    const id = await this.idOf(node);
    if (!id) return;
    const content = { ...this.contentOf(node) };
    for (const f of NOT_UPDATABLE[node.type as BlockType] ?? []) delete content[f];
    node.remote = JSON.stringify(node.data);
    node.shown = node.upload?.hash;
    try {
      await this.options.api.update(id, { [node.type]: content });
    } catch (error) {
      if (!isGoneError(error)) throw error;
      this.recreate(node);
      return;
    }
    this.stats.updates++;
  }

  /** The user deleted the block in Notion: write it again where it was, as a new block. */
  private recreate(node: Node) {
    const parent = node.parent!;
    const index = parent.children.indexOf(node);
    this.markGone(node);
    if (index === -1) return;
    const toVBlock = (n: Node): VBlock => ({ key: n.key, type: n.type as BlockType, data: n.data, children: n.children.map(toVBlock), control: n.control, upload: n.upload });
    const fresh = this.mount(toVBlock(node), parent);
    parent.children[index] = fresh;
    this.queue.unshift({ kind: "create", node: fresh });
  }

  private async runDelete(node: Node, siblings: Node[]) {
    let id = node.id;
    if (!id && node.parent) {
      const parentId = await this.idOf(node.parent, true);
      if (parentId) await this.readChildren(node.parent, parentId, siblings);
      id = node.id;
    }
    if (!id) return;
    // An ancestor deleted in the same pass takes this block with it
    if (!this.hasLiveAncestorDeletePending(node)) {
      await this.options.api.remove(id);
      this.stats.deletes++;
    }
    this.byId.delete(id);
  }

  private hasLiveAncestorDeletePending(node: Node) {
    for (let p = node.parent; p && p !== this.root; p = p.parent) if (p.state === "gone") return true;
    return false;
  }

  private setId(node: Node, id: string) {
    node.id = id;
    this.byId.set(id, node);
  }

  /** The node's Notion id, reading its parent's children if it was created inline. */
  private async idOf(node: Node, includeGone = false): Promise<string | undefined> {
    if (node.id) return node.id;
    if (!node.parent || (node.state !== "live" && !includeGone)) return undefined;
    const parentId = await this.idOf(node.parent, includeGone);
    if (!parentId) return undefined;
    await this.readChildren(node.parent, parentId);
    return node.id;
  }

  /** Lists a parent's children and matches unknown ids by order and type. */
  private async readChildren(parent: Node, parentId: string, candidates = parent.children): Promise<NotionBlock[]> {
    const blocks = await this.options.api.children(parentId);
    this.stats.reads++;
    const known = new Set(blocks.map((b) => b.id));
    const unmatched = blocks.filter((b) => !this.byId.has(b.id));
    let cursor = 0;
    for (const child of candidates) {
      if (child.id) {
        // Deleted by the user in Notion
        if (!known.has(child.id) && child.state === "live") child.state = "gone";
        continue;
      }
      if (child.state === "pending") continue;
      while (cursor < unmatched.length && unmatched[cursor].type !== child.type) cursor++;
      if (cursor < unmatched.length) this.setId(child, unmatched[cursor++].id);
    }
    return blocks;
  }

  /** Where a new block goes: after the nearest created sibling before it. */
  private async positionFor(parent: Node, index: number): Promise<Position | undefined> {
    for (let i = index - 1; i >= 0; i--) {
      const sib = parent.children[i];
      if (sib.state !== "live") continue;
      const id = await this.idOf(sib);
      if (id) return { type: "after_block", after_block: { id } };
    }
    if (parent === this.root && this.options.afterId) return { type: "after_block", after_block: { id: this.options.afterId } };
    // Nothing of ours before it: first, unless nothing of ours exists at all (then just append)
    const anyLive = parent.children.some((c) => c.state === "live" && parent.children.indexOf(c) > index);
    return anyLive ? { type: "start" } : undefined;
  }

  /** The Notion id of the block rendered for a key (or the first key ending with `/suffix`). */
  async idForKey(key: string): Promise<string | undefined> {
    let found: Node | undefined;
    const visit = (n: Node) => {
      for (const c of n.children) {
        if (found) return;
        if (c.state === "live" && (c.key === key || c.key.endsWith(`/${key}`))) found = c;
        else visit(c);
      }
    };
    visit(this.root);
    return found ? this.idOf(found) : undefined;
  }

  // ─── Reading back user edits ───

  /** Queues one read of every block the user can change. Runs after pending writes. */
  poll(): Promise<void> {
    if (!this.queue.some((op) => op.kind === "poll")) this.queue.push({ kind: "poll" });
    this.kick();
    return this.idle();
  }

  /** Whether any block has a control (something worth polling). */
  hasControls(): boolean {
    const visit = (n: Node): boolean => (n.state === "live" && !!n.control) || n.children.some(visit);
    return visit(this.root);
  }

  private async runPoll() {
    // Parents whose children hold controls, and tables whose rows are editable
    const parents = new Set<Node>();
    const tables: Node[] = [];
    const visit = (n: Node) => {
      for (const c of n.children) {
        if (c.state !== "live") continue;
        if (c.control?.kind === "table") tables.push(c);
        else if (c.control) parents.add(n);
        visit(c);
      }
    };
    visit(this.root);
    const read: { node: Node; b: NotionBlock }[] = [];
    for (const parent of parents) {
      const parentId = await this.idOf(parent);
      if (!parentId) continue;
      const blocks = await this.readChildren(parent, parentId);
      for (const b of blocks) {
        const node = this.byId.get(b.id);
        if (node?.control && node.state === "live") read.push({ node, b });
      }
    }
    const tableRows: { table: Node; rows: NotionBlock[] }[] = [];
    for (const table of tables) {
      const id = await this.idOf(table);
      if (!id) continue;
      tableRows.push({ table, rows: await this.readChildren(table, id) });
    }
    // A tick is one atomic change and is taken at once. It also means the person stopped typing
    // (they clicked elsewhere), so text read in the same poll is final: it is taken first, and a
    // button pressed right after typing sees the typed values.
    const isTick = ({ node }: { node: Node }) => node.control!.kind === "check" || node.control!.kind === "press";
    const ticked = read.some((r) => isTick(r) && this.tickChanged(r.node, r.b));
    let took = false;
    for (const r of read) if (!isTick(r)) took = this.observe(r.node, r.b, ticked) || took;
    for (const { table, rows } of tableRows) took = this.observeTable(table, rows, ticked) || took;
    // Let the page render with the typed values first: a button's checks read the last render
    if (ticked && took) await new Promise((r) => setTimeout(r, 0));
    for (const r of read) if (isTick(r)) this.observe(r.node, r.b, ticked);
  }

  private tickChanged(node: Node, b: NotionBlock) {
    const remote = node.remote ? JSON.parse(node.remote) : {};
    return Boolean(b[b.type]?.checked) !== Boolean(remote.checked);
  }

  /**
   * Whether a user's changed value can be taken. Notion has no "done typing" signal, and a poll
   * can land mid-word ("ada@e", "7" of "75"), so a value is taken once it reads the same on two
   * polls at least `settleMs` apart. Until then the block is left alone: updates to it wait.
   * (`last_edited_time` can't tell: Notion rounds it to the minute.)
   */
  private settled(node: Node, seen: string, now: boolean): boolean {
    const t = Date.now();
    if (now || this.settleMs <= 0 || (node.typing?.seen === seen && t - node.typing.since >= this.settleMs)) {
      this.doneTyping(node);
      return true;
    }
    if (node.typing?.seen !== seen) node.typing = { seen, since: t };
    return false;
  }

  /** The user's edit settled (or was undone): updates held back for it can be written. */
  private doneTyping(node: Node) {
    node.typing = undefined;
    for (const n of [node, ...node.children]) {
      if (!n.deferred) continue;
      n.deferred = false;
      this.enqueueUpdate(n);
    }
  }

  /** Compares what Notion holds with what we wrote, and reports a user's change once. Returns whether it did. */
  private observe(node: Node, b: NotionBlock, now = false): boolean {
    const control = node.control!;
    const remote = node.remote ? JSON.parse(node.remote) : {};
    const content = b[b.type] ?? {};
    if (control.kind === "check" || control.kind === "press") {
      const checked = Boolean(content.checked);
      if (checked === Boolean(remote.checked)) return false;
      node.remote = JSON.stringify({ ...remote, checked });
      if (control.kind === "check") control.onChange(checked);
      else if (checked) control.onPress();
      // A pressed button unticks itself: the next render still wants checked: false
      if (control.kind === "press") this.enqueueUpdate(node);
      return true;
    }
    if (control.kind === "text") {
      const typed = plainText(content.rich_text);
      if (typed === plainText(remote.rich_text)) {
        this.doneTyping(node);
        return false;
      }
      if (!this.settled(node, typed, now)) return false;
      node.remote = JSON.stringify({ ...remote, rich_text: content.rich_text ?? [] });
      control.onChange(control.placeholder ? withoutPlaceholder(content.rich_text, control.placeholder) : typed);
      return true;
    }
    // A picked date mention is one atomic change, like a tick
    if (control.kind === "date") {
      const now = findDateMention(content.rich_text);
      const was = findDateMention(remote.rich_text);
      if (JSON.stringify(now) === JSON.stringify(was)) return false;
      node.remote = JSON.stringify({ ...remote, rich_text: content.rich_text ?? [] });
      control.onChange(now?.start ?? null, now?.end ?? null);
      return true;
    }
    return false;
  }

  /** Edited cells are typed text too: taken once they settle, or when "Save changes" is ticked. */
  private observeTable(table: Node, rows: NotionBlock[], now = false): boolean {
    if (table.control?.kind !== "table") return false;
    const changed: { node: Node; remote: Record<string, unknown>; cells: unknown[][] }[] = [];
    const body: string[][] = [];
    rows.forEach((row, i) => {
      const node = this.byId.get(row.id) ?? table.children[i];
      const cells: unknown[][] = row.table_row?.cells ?? [];
      if (i === 0) return; // header row
      body.push(cells.map((c) => plainText(c)));
      if (!node || node.state !== "live") return;
      const remote = node.remote ? JSON.parse(node.remote) : {};
      const was = ((remote.cells ?? []) as unknown[][]).map((c) => plainText(c));
      if (JSON.stringify(was) !== JSON.stringify(cells.map((c) => plainText(c)))) changed.push({ node, remote, cells });
    });
    if (!changed.length) {
      this.doneTyping(table);
      return false;
    }
    if (!this.settled(table, JSON.stringify(body), now)) return false;
    for (const { node, remote, cells } of changed) node.remote = JSON.stringify({ ...remote, cells });
    table.control.onChange(body);
    return true;
  }
}

/**
 * What the user typed into an input that showed a placeholder. Notion has no placeholders, so
 * the renderer writes it as gray italic text; a person may type before, after or over it, and
 * text typed right next to it often takes on the same gray italic style.
 */
export function withoutPlaceholder(richText: unknown, placeholder: string): string {
  const items = Array.isArray(richText) ? (richText as { plain_text?: string; annotations?: { italic?: boolean; color?: string } }[]) : [];
  // Runs the renderer wrote (gray italic, exactly the placeholder) are dropped
  const kept = items.filter((r) => !(r.annotations?.italic && r.annotations?.color === "gray" && r.plain_text === placeholder));
  let typed = plainText(kept);
  // Typed into the placeholder run itself (before, after or in the middle of it): the text is
  // the placeholder with one stretch inserted. Keep only that stretch.
  let pre = 0;
  while (pre < placeholder.length && typed[pre] === placeholder[pre]) pre++;
  let suf = 0;
  while (suf < placeholder.length - pre && typed[typed.length - 1 - suf] === placeholder[placeholder.length - 1 - suf]) suf++;
  if (pre + suf === placeholder.length && typed.length >= placeholder.length) typed = typed.slice(pre, typed.length - suf);
  return typed.trim() === "" ? "" : typed;
}

/**
 * Whether the text a person typed (`remote`) already shows what the renderer wants (`data`): the
 * same plain text and other fields, and no gray or italic runs on either side (a placeholder, or
 * a slider's gauge, has to be written).
 */
function typedAsWanted(remote: Record<string, unknown>, data: Record<string, unknown>): boolean {
  type Run = { annotations?: { italic?: boolean; color?: string } };
  const plainLook = (rich: unknown) => (Array.isArray(rich) ? (rich as Run[]) : []).every((r) => !r.annotations?.italic && (r.annotations?.color ?? "default") === "default");
  return (
    plainText(remote.rich_text) === plainText(data.rich_text) &&
    plainLook(remote.rich_text) &&
    plainLook(data.rich_text) &&
    sameJson({ ...remote, rich_text: null }, { ...data, rich_text: null })
  );
}

/** Notion's answer for a block that was deleted (moved to the trash) in the meantime. */
function isGoneError(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  return e?.code === "object_not_found" || (e?.code === "validation_error" && /archived|in_trash|trash/i.test(e.message ?? ""));
}

function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}
