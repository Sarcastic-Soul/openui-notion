// A local, strict mock of the Notion endpoints openui-notion uses, so everything can be tested
// without a workspace. It checks request shapes the way Notion does (unknown keys, rich text and
// array limits, nesting depth, table widths, column rules, file upload states), enforces rate
// limits with 429 + Retry-After, and serves a Notion-style preview of the pages at /preview.
//
// Extra endpoints under /__mock/ let tests and the preview act as a user (tick a to-do, type
// into a block, pick a date, edit a table cell) and read request statistics.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ─── Model ───

export interface MockBlock {
  id: string;
  type: string;
  parent: { type: "page_id"; page_id: string } | { type: "block_id"; block_id: string };
  content: Record<string, any>;
  children: string[];
  created_time: string;
  last_edited_time: string;
  last_edited_by: "bot" | "user";
  in_trash: boolean;
}

export interface MockPage {
  id: string;
  title: string;
  icon?: unknown;
  parent: { type: "page_id"; page_id: string } | { type: "workspace"; workspace: true };
  children: string[];
  created_time: string;
  last_edited_time: string;
  in_trash: boolean;
}

interface MockUpload {
  id: string;
  filename: string;
  content_type: string;
  status: "pending" | "uploaded" | "expired";
  bytes?: Buffer;
  created_time: string;
}

export interface MockOptions {
  port?: number;
  host?: string;
  /** The token requests must carry. */
  token?: string;
  /** Rolling-window limits: at most `perSecond` in any 1s and `perMinute` in any 60s. */
  perSecond?: number;
  perMinute?: number;
  /** Simulated latency per request, in ms. */
  latencyMs?: number;
  /** Seed a root page with this id and title (shared with the integration). */
  rootPage?: { id: string; title: string };
  log?: boolean;
}

export interface MockStats {
  requests: number;
  rateLimited: number;
  byRoute: Record<string, number>;
  /** Most requests seen in any rolling second. */
  peakPerSecond: number;
  errors: { status: number; code: string; message: string; route: string }[];
}

const VERSIONS = new Set(["2022-06-28", "2025-09-03", "2026-03-11", "2026-12-01"]);
const COLORS = new Set(
  ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"].flatMap((c) =>
    c === "default" ? [c] : [c, `${c}_background`],
  ),
);
const LANGUAGES = new Set(
  "abap abc agda arduino assembly bash basic bnf c c# c++ clojure coffeescript coq css dart dhall diff docker ebnf elixir elm erlang f# flow fortran gherkin glsl go graphql groovy haskell hcl html idris java javascript json julia kotlin latex less lisp livescript lua makefile markdown markup matlab mathematica mermaid nix objective-c ocaml pascal perl php powershell prolog protobuf purescript python r racket reason ruby rust sass scala scheme scss shell smalltalk solidity sql swift toml typescript verilog vhdl webassembly xml yaml"
    .split(" ")
    .concat(["plain text", "ascii art", "llvm ir", "notion formula", "vb.net", "visual basic", "java/c/c++/c#"]),
);
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp", "image/tiff", "image/heic", "image/x-icon"]);

const TEXT_TYPES = ["paragraph", "bulleted_list_item", "numbered_list_item", "quote", "toggle"];
const HEADINGS = ["heading_1", "heading_2", "heading_3"];
/** Allowed content keys per type, and whether the type may hold children. */
const SCHEMA: Record<string, { keys: string[]; children: boolean }> = {
  ...Object.fromEntries(TEXT_TYPES.map((t) => [t, { keys: ["rich_text", "color", "children"], children: true }])),
  ...Object.fromEntries(HEADINGS.map((t) => [t, { keys: ["rich_text", "color", "is_toggleable", "children"], children: true }])),
  to_do: { keys: ["rich_text", "checked", "color", "children"], children: true },
  callout: { keys: ["rich_text", "icon", "color", "children"], children: true },
  code: { keys: ["rich_text", "language", "caption"], children: false },
  divider: { keys: [], children: false },
  image: { keys: ["type", "external", "file_upload", "caption"], children: false },
  bookmark: { keys: ["url", "caption"], children: false },
  equation: { keys: ["expression"], children: false },
  table: { keys: ["table_width", "has_column_header", "has_row_header", "children"], children: true },
  table_row: { keys: ["cells"], children: false },
  column_list: { keys: ["children"], children: true },
  column: { keys: ["children", "width_ratio"], children: true },
  table_of_contents: { keys: ["color"], children: false },
};

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
const invalid = (message: string) => new ApiError(400, "validation_error", message);

const now = () => new Date().toISOString();
const normId = (id: string) => {
  const hex = id.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export class MockNotion {
  pages = new Map<string, MockPage>();
  blocks = new Map<string, MockBlock>();
  uploads = new Map<string, MockUpload>();
  stats: MockStats = { requests: 0, rateLimited: 0, byRoute: {}, peakPerSecond: 0, errors: [] };
  private times: number[] = [];
  baseUrl = "";

  constructor(readonly options: MockOptions = {}) {
    const root = options.rootPage ?? { id: "11111111-2222-3333-4444-555555555555", title: "OpenUI demo" };
    this.addPage(root.id, root.title, { type: "workspace", workspace: true });
  }

  get token() {
    return this.options.token ?? "secret_mock_token";
  }

  get rootPageId() {
    return [...this.pages.values()][0].id;
  }

  reset() {
    const root = [...this.pages.values()][0];
    this.pages = new Map([[root.id, { ...root, children: [] }]]);
    this.blocks.clear();
    this.uploads.clear();
    this.stats = { requests: 0, rateLimited: 0, byRoute: {}, peakPerSecond: 0, errors: [] };
    this.times = [];
  }

  addPage(id: string, title: string, parent: MockPage["parent"]) {
    const t = now();
    const page: MockPage = { id: normId(id) ?? id, title, parent, children: [], created_time: t, last_edited_time: t, in_trash: false };
    this.pages.set(page.id, page);
    return page;
  }

  // ─── Rate limit ───

  private admit(): number | null {
    const t = Date.now();
    this.times = this.times.filter((x) => t - x < 60_000);
    const lastSecond = this.times.filter((x) => t - x < 1000).length;
    const perSecond = this.options.perSecond ?? 5;
    const perMinute = this.options.perMinute ?? 180;
    if (lastSecond >= perSecond || this.times.length >= perMinute) {
      const oldest = lastSecond >= perSecond ? this.times.filter((x) => t - x < 1000)[0] + 1000 : this.times[0] + 60_000;
      return Math.max(1, Math.ceil((oldest - t) / 1000));
    }
    this.times.push(t);
    this.stats.peakPerSecond = Math.max(this.stats.peakPerSecond, lastSecond + 1);
    return null;
  }

  // ─── Request handling ───

  async handle(method: string, url: URL, headers: Headers, rawBody: Buffer): Promise<{ status: number; body: unknown; headers?: Record<string, string> }> {
    const route = `${method} ${url.pathname.replace(/[0-9a-f-]{32,36}/gi, ":id")}`;
    try {
      if (headers.get("authorization") !== `Bearer ${this.token}`)
        throw new ApiError(401, "unauthorized", "API token is invalid.");
      const version = headers.get("notion-version");
      if (!version) throw invalid("Notion-Version header failed validation: Notion-Version header should be defined.");
      if (!VERSIONS.has(version)) throw invalid(`Notion-Version header failed validation: unsupported version ${version}.`);
      const wait = this.admit();
      if (wait != null) {
        this.stats.rateLimited++;
        throw new ApiError(429, "rate_limited", "You have been rate limited. Please try again in a few minutes.", {
          additional_data: { retry_after: wait },
        });
      }
      this.stats.requests++;
      this.stats.byRoute[route] = (this.stats.byRoute[route] ?? 0) + 1;
      if (this.options.latencyMs) await new Promise((r) => setTimeout(r, this.options.latencyMs));
      if (rawBody.length > 500 * 1024 && !url.pathname.endsWith("/send"))
        throw new ApiError(413, "payload_too_large", "Request body too large.");
      const body = rawBody.length && !url.pathname.endsWith("/send") ? this.json(rawBody) : {};
      return { status: 200, body: await this.route(method, url, headers, body, rawBody) };
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(500, "internal_server_error", String((e as Error)?.message ?? e));
      if (err.status !== 429) this.stats.errors.push({ status: err.status, code: err.code, message: err.message, route });
      if (this.options.log) console.error(`[mock] ${route} → ${err.status} ${err.message}`);
      return {
        status: err.status,
        body: { object: "error", status: err.status, code: err.code, message: err.message, request_id: randomUUID(), ...err.extra },
        headers: err.status === 429 ? { "retry-after": String((err.extra.additional_data as any).retry_after) } : undefined,
      };
    }
  }

  private json(raw: Buffer) {
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      throw invalid("Error parsing JSON body.");
    }
  }

  private async route(method: string, url: URL, headers: Headers, body: any, raw: Buffer): Promise<unknown> {
    const parts = url.pathname.split("/").filter(Boolean); // v1, blocks, id, children
    if (parts[0] !== "v1") throw new ApiError(400, "invalid_request_url", "Invalid request URL.");
    const [, resource, rawId, sub] = parts;
    const id = rawId ? normId(rawId) : null;
    if (rawId && !id && rawId !== "me") throw invalid(`path failed validation: path.id should be a valid uuid, instead was "${rawId}".`);

    if (resource === "users" && rawId === "me" && method === "GET")
      return { object: "user", id: "bbbbbbbb-0000-0000-0000-000000000001", type: "bot", name: "OpenUI (mock)", bot: {} };

    if (resource === "pages") {
      if (method === "POST" && !rawId) return this.createPage(body);
      if (method === "GET" && id) return this.pageJson(this.page(id));
    }
    if (resource === "blocks" && id) {
      if (sub === "children" && method === "GET") return this.listChildren(id, url);
      if (sub === "children" && method === "PATCH") return this.append(id, body, headers.get("notion-version") ?? "");
      if (!sub && method === "GET") return this.blockJson(this.block(id));
      if (!sub && method === "PATCH") return this.updateBlock(id, body);
      if (!sub && method === "DELETE") return this.deleteBlock(id);
    }
    if (resource === "file_uploads") {
      if (method === "POST" && !rawId) return this.createUpload(body);
      if (method === "POST" && id && sub === "send") return this.sendUpload(id, headers, raw);
      if (method === "GET" && id) return this.uploadJson(this.upload(id));
    }
    throw new ApiError(400, "invalid_request_url", `Invalid request URL: ${method} ${url.pathname}`);
  }

  // ─── Pages ───

  private page(id: string) {
    const p = this.pages.get(id);
    if (!p || p.in_trash) throw new ApiError(404, "object_not_found", `Could not find page with ID: ${id}. Make sure the relevant pages and databases are shared with your integration.`);
    return p;
  }

  private createPage(body: any) {
    onlyKeys(body, ["parent", "properties", "icon", "cover", "children"], "body");
    const parentId = normId(String(body?.parent?.page_id ?? ""));
    if (!parentId) throw invalid("body.parent.page_id should be defined.");
    this.page(parentId);
    const title = body?.properties?.title?.title;
    if (!Array.isArray(title)) throw invalid("body.properties.title.title should be an array.");
    checkRichText(title, "body.properties.title.title");
    const page = this.addPage(randomUUID(), title.map((t: any) => t.text?.content ?? "").join(""), { type: "page_id", page_id: parentId });
    if (body.icon) page.icon = body.icon;
    // In Notion a sub-page is also a child_page block in its parent, with the same id
    const t = now();
    const parentIsPage = this.pages.has(parentId);
    this.blocks.set(page.id, {
      id: page.id,
      type: "child_page",
      parent: { type: "page_id", page_id: parentId },
      content: { title: page.title },
      children: [],
      created_time: t,
      last_edited_time: t,
      last_edited_by: "bot",
      in_trash: false,
    });
    if (parentIsPage) this.page(parentId).children.push(page.id);
    return this.pageJson(page);
  }

  private pageJson(p: MockPage) {
    return {
      object: "page",
      id: p.id,
      created_time: p.created_time,
      last_edited_time: p.last_edited_time,
      parent: p.parent,
      in_trash: p.in_trash,
      archived: p.in_trash,
      icon: p.icon ?? null,
      properties: { title: { id: "title", type: "title", title: [richOut({ type: "text", text: { content: p.title } })] } },
      url: `https://www.notion.so/${p.id.replace(/-/g, "")}`,
    };
  }

  // ─── Blocks ───

  private block(id: string) {
    const b = this.blocks.get(id);
    if (!b || this.trashed(b)) throw new ApiError(404, "object_not_found", `Could not find block with ID: ${id}. Make sure the relevant pages and databases are shared with your integration.`);
    return b;
  }

  /** A block is unreachable when it or any ancestor is in the trash. */
  private trashed(b: MockBlock): boolean {
    for (let cur: MockBlock | undefined = b; cur; ) {
      if (cur.in_trash) return true;
      if (cur.parent.type === "page_id") return this.pages.get(cur.parent.page_id)?.in_trash ?? true;
      cur = this.blocks.get(cur.parent.block_id);
    }
    return false;
  }

  /** The child list of a page or block, and the parent's type ("page" for pages). */
  private container(id: string): { children: string[]; type: string; content?: any } {
    const page = this.pages.get(id);
    if (page && !page.in_trash) return { children: page.children, type: "page" };
    const b = this.block(id);
    return { children: b.children, type: b.type, content: b.content };
  }

  private listChildren(id: string, url: URL) {
    const { children } = this.container(id);
    const size = Number(url.searchParams.get("page_size") ?? 100);
    if (!Number.isInteger(size) || size < 1 || size > 100) throw invalid("page_size should be an integer between 1 and 100.");
    const live = children.filter((c) => !this.blocks.get(c)?.in_trash);
    const cursor = url.searchParams.get("start_cursor");
    const start = cursor ? live.indexOf(cursor) : 0;
    if (cursor && start < 0) throw invalid("start_cursor is not valid.");
    const page = live.slice(start, start + size);
    const next = live[start + size] ?? null;
    return { object: "list", results: page.map((c) => this.blockJson(this.blocks.get(c)!)), next_cursor: next, has_more: Boolean(next), type: "block", block: {} };
  }

  private append(parentId: string, body: any, version: string) {
    // `position` arrived in 2026-03-11 (replacing the flat `after` id, which stays deprecated)
    if (version < "2026-03-11") {
      onlyKeys(body, ["children", "after"], "body");
    } else onlyKeys(body, ["children", "after", "position", "notifications"], "body");
    if (!Array.isArray(body.children)) throw invalid("body.children should be defined, instead was `undefined`.");
    if (body.children.length > 100) throw invalid(`body.children.length should be ≤ \`100\`, instead was \`${body.children.length}\`.`);
    if (body.after && body.position) throw invalid("Provide either `after` or `position`, not both.");
    const parent = this.container(parentId);
    if (parent.type !== "page") {
      if (!SCHEMA[parent.type]?.children) throw invalid(`Block type ${parent.type} does not support children.`);
      if (HEADINGS.includes(parent.type) && !parent.content?.is_toggleable) throw invalid(`Block type ${parent.type} does not support children unless is_toggleable is true.`);
    }
    let count = 0;
    body.children.forEach((child: any, i: number) => {
      count += this.validateBlock(child, `body.children[${i}]`, 0, parent.type, parent.content);
    });
    if (count > 1000) throw invalid(`Too many blocks in request: ${count} > 1000.`);

    let index = parent.children.length;
    const pos = body.position ?? (body.after ? { type: "after_block", after_block: { id: body.after } } : undefined);
    if (pos) {
      onlyKeys(pos, ["type", "after_block"], "body.position");
      if (pos.type === "start") index = 0;
      else if (pos.type === "after_block") {
        const after = normId(String(pos.after_block?.id ?? ""));
        const at = after ? parent.children.indexOf(after) : -1;
        if (at < 0 || this.blocks.get(after!)?.in_trash) throw invalid(`body.position.after_block.id ${pos.after_block?.id} is not a child of ${parentId}.`);
        index = at + 1;
      } else if (pos.type !== "end") throw invalid(`body.position.type should be one of "after_block", "start", "end".`);
    }
    const created = body.children.map((child: any) => this.insert(child, parentId, parent.type === "page"));
    parent.children.splice(index, 0, ...created.map((b: MockBlock) => b.id));
    this.touch(parentId);
    return { object: "list", results: created.map((b: MockBlock) => this.blockJson(b)), next_cursor: null, has_more: false, type: "block", block: {} };
  }

  /** Validates one block of an append request; returns how many blocks it holds. */
  private validateBlock(b: any, at: string, depth: number, parentType: string, parentContent?: any): number {
    if (!b || typeof b !== "object" || Array.isArray(b)) throw invalid(`${at} should be an object.`);
    const typeKeys = Object.keys(b).filter((k) => k !== "object" && k !== "type");
    if (typeKeys.length !== 1) throw invalid(`${at} should have exactly one block type key, found ${typeKeys.join(", ") || "none"}.`);
    const type = typeKeys[0];
    if (b.type !== undefined && b.type !== type) throw invalid(`${at}.type ${b.type} does not match ${type}.`);
    if (b.object !== undefined && b.object !== "block") throw invalid(`${at}.object should be "block".`);
    const schema = SCHEMA[type];
    if (!schema) throw invalid(`${at}.${type} is not a supported block type.`);
    const c = b[type];
    if (!c || typeof c !== "object" || Array.isArray(c)) throw invalid(`${at}.${type} should be an object.`);
    onlyKeys(c, schema.keys, `${at}.${type}`);
    this.validateContent(type, c, `${at}.${type}`, true);

    if (type === "table_row" && parentType !== "table") throw invalid(`${at}: table_row blocks can only be children of a table.`);
    if (parentType === "table" && type !== "table_row") throw invalid(`${at}: a table can only contain table_row blocks.`);
    if (type === "table_row") {
      const width = parentContent?.table_width;
      if (width != null && c.cells.length !== width) throw invalid(`${at}.table_row.cells.length should be ${width}, instead was ${c.cells.length}.`);
    }
    if (type === "column" && parentType !== "column_list") throw invalid(`${at}: column blocks can only be children of a column_list.`);
    if (parentType === "column_list" && type !== "column") throw invalid(`${at}: a column_list can only contain column blocks.`);
    if (type === "column_list" && parentType === "column") throw invalid(`${at}: column_list blocks cannot be nested in a column.`);

    const kids = c.children;
    if (kids !== undefined) {
      if (!schema.children) throw invalid(`${at}.${type}.children should be not present.`);
      if (HEADINGS.includes(type) && !c.is_toggleable) throw invalid(`${at}.${type}.children requires is_toggleable: true.`);
      if (!Array.isArray(kids)) throw invalid(`${at}.${type}.children should be an array.`);
      if (kids.length > 100) throw invalid(`${at}.${type}.children.length should be ≤ 100.`);
      if (kids.length && depth >= 2) throw invalid(`${at}.${type}.children: too many levels of nesting (at most two levels per request).`);
    }
    if (type === "table") {
      if (!Number.isInteger(c.table_width) || c.table_width < 1) throw invalid(`${at}.table.table_width should be a positive integer.`);
      if (!Array.isArray(kids) || !kids.length) throw invalid(`${at}.table.children should contain at least one table_row.`);
    }
    if (type === "column_list" && (!Array.isArray(kids) || kids.length < 2)) throw invalid(`${at}.column_list.children should contain at least 2 columns.`);
    if (type === "column" && (!Array.isArray(kids) || kids.length < 1)) throw invalid(`${at}.column.children should contain at least 1 block.`);
    let n = 1;
    (kids ?? []).forEach((k: any, i: number) => (n += this.validateBlock(k, `${at}.${type}.children[${i}]`, depth + 1, type, c)));
    return n;
  }

  /** Content checks shared by create and update. */
  private validateContent(type: string, c: any, at: string, creating: boolean) {
    if (SCHEMA[type]?.keys.includes("rich_text")) {
      if (creating && !Array.isArray(c.rich_text)) throw invalid(`${at}.rich_text should be defined, instead was \`undefined\`.`);
      if (c.rich_text !== undefined) checkRichText(c.rich_text, `${at}.rich_text`);
    }
    if (c.color !== undefined && !COLORS.has(c.color)) throw invalid(`${at}.color should be a valid color, instead was "${c.color}".`);
    if (c.caption !== undefined) checkRichText(c.caption, `${at}.caption`);
    if (c.checked !== undefined && typeof c.checked !== "boolean") throw invalid(`${at}.checked should be a boolean.`);
    if (c.is_toggleable !== undefined && typeof c.is_toggleable !== "boolean") throw invalid(`${at}.is_toggleable should be a boolean.`);
    if (type === "code" && (creating || c.language !== undefined) && !LANGUAGES.has(c.language)) throw invalid(`${at}.language should be a supported language, instead was "${c.language}".`);
    if (type === "callout" && c.icon !== undefined && c.icon !== null) {
      const icon = c.icon;
      if (icon.type === "emoji" || (icon.emoji && !icon.type)) {
        if (typeof icon.emoji !== "string" || !icon.emoji) throw invalid(`${at}.icon.emoji should be an emoji.`);
      } else if (icon.type === "external" || icon.external) checkUrl(icon.external?.url, `${at}.icon.external.url`);
      else throw invalid(`${at}.icon should be an emoji or an external file.`);
    }
    if (type === "image") {
      const kind = c.type ?? (c.external ? "external" : c.file_upload ? "file_upload" : undefined);
      if (kind === "external") checkUrl(c.external?.url, `${at}.external.url`);
      else if (kind === "file_upload") {
        const up = this.uploads.get(normId(String(c.file_upload?.id ?? "")) ?? "");
        if (!up) throw invalid(`${at}.file_upload.id ${c.file_upload?.id} is not a valid file upload.`);
        if (up.status !== "uploaded") throw invalid(`File upload ${up.id} is in status \`${up.status}\`; it must be \`uploaded\` before it is attached.`);
        if (!IMAGE_TYPES.has(up.content_type)) throw invalid(`File upload ${up.id} is not an image.`);
      } else if (creating) throw invalid(`${at} should have external or file_upload.`);
      if (c.external && c.file_upload) throw invalid(`${at} should have external or file_upload, not both.`);
    }
    if (type === "bookmark") checkUrl(c.url, `${at}.url`);
    if (type === "equation" && (typeof c.expression !== "string" || c.expression.length > 1000)) throw invalid(`${at}.expression should be a string of at most 1000 characters.`);
    if (type === "table_row") {
      if (!Array.isArray(c.cells)) throw invalid(`${at}.cells should be an array.`);
      c.cells.forEach((cell: unknown, i: number) => checkRichText(cell, `${at}.cells[${i}]`));
    }
    if (type === "column" && c.width_ratio !== undefined && !(c.width_ratio > 0 && c.width_ratio <= 1)) throw invalid(`${at}.width_ratio should be between 0 and 1.`);
  }

  private insert(b: any, parentId: string, parentIsPage: boolean): MockBlock {
    const type = Object.keys(b).find((k) => k !== "object" && k !== "type")!;
    const { children, ...content } = b[type];
    if (type === "image") {
      const kind = content.type ?? (content.external ? "external" : "file_upload");
      content.type = kind;
    }
    const t = now();
    const block: MockBlock = {
      id: randomUUID(),
      type,
      parent: parentIsPage ? { type: "page_id", page_id: parentId } : { type: "block_id", block_id: parentId },
      content,
      children: [],
      created_time: t,
      last_edited_time: t,
      last_edited_by: "bot",
      in_trash: false,
    };
    this.blocks.set(block.id, block);
    block.children = (children ?? []).map((k: any) => this.insert(k, block.id, false).id);
    return block;
  }

  private updateBlock(id: string, body: any) {
    // Notion still finds a trashed block by id, but refuses to edit it (restoring is allowed)
    const trashed = this.blocks.get(id);
    if (trashed?.in_trash && !("in_trash" in body || "archived" in body))
      throw invalid("Can't edit block that is archived. You must unarchive the block before editing.");
    const b = trashed?.in_trash ? trashed : this.block(id);
    const keys = Object.keys(body);
    if (keys.includes("in_trash") || keys.includes("archived")) {
      onlyKeys(body, ["in_trash", "archived"], "body");
      b.in_trash = Boolean(body.in_trash ?? body.archived);
      return this.blockJson(b);
    }
    onlyKeys(body, [b.type, "type"], "body");
    if (body.type !== undefined && body.type !== b.type) throw invalid(`body.type ${body.type} does not match the block type ${b.type}.`);
    const c = body[b.type];
    if (!c || typeof c !== "object") throw invalid(`body.${b.type} should be defined.`);
    // An image update takes caption, external or file_upload; the `type` key is for creating
    const allowed = b.type === "image" ? ["caption", "external", "file_upload"] : (SCHEMA[b.type]?.keys.filter((k) => k !== "children" && k !== "table_width") ?? []);
    if (b.type === "table" && "table_width" in c) throw invalid("body.table.table_width can't be changed after the table is created.");
    onlyKeys(c, allowed, `body.${b.type}`);
    this.validateContent(b.type, c, `body.${b.type}`, false);
    if (b.type === "table_row") {
      const width = this.blocks.get((b.parent as any).block_id)?.content.table_width;
      if (c.cells.length !== width) throw invalid(`body.table_row.cells.length should be ${width}, instead was ${c.cells.length}.`);
    }
    if (b.type === "image" && (c.external || c.file_upload)) {
      delete b.content.external;
      delete b.content.file_upload;
      c.type = c.external ? "external" : "file_upload";
    }
    Object.assign(b.content, c);
    b.last_edited_time = now();
    b.last_edited_by = "bot";
    return this.blockJson(b);
  }

  private deleteBlock(id: string) {
    const b = this.block(id);
    b.in_trash = true;
    b.last_edited_time = now();
    return this.blockJson(b);
  }

  private touch(id: string) {
    const page = this.pages.get(id);
    if (page) page.last_edited_time = now();
    const b = this.blocks.get(id);
    if (b) b.last_edited_time = now();
  }

  blockJson(b: MockBlock) {
    const content = structuredClone(b.content);
    for (const k of ["rich_text", "caption"]) if (Array.isArray(content[k])) content[k] = content[k].map(richOut);
    if (b.type === "table_row") content.cells = content.cells.map((cell: any[]) => cell.map(richOut));
    if (b.type === "image" && content.type === "file_upload") {
      const id = content.file_upload.id;
      delete content.file_upload;
      content.type = "file";
      content.file = { url: `${this.baseUrl}/files/${id}`, expiry_time: new Date(Date.now() + 3600_000).toISOString() };
    }
    if (b.type === "column_list" || b.type === "column") delete content.children;
    return {
      object: "block",
      id: b.id,
      parent: b.parent,
      created_time: b.created_time,
      last_edited_time: b.last_edited_time,
      created_by: { object: "user", id: "bbbbbbbb-0000-0000-0000-000000000001" },
      last_edited_by: { object: "user", id: b.last_edited_by === "user" ? "uuuuuuuu-0000-0000-0000-000000000002" : "bbbbbbbb-0000-0000-0000-000000000001" },
      has_children: b.children.some((c) => !this.blocks.get(c)?.in_trash),
      archived: b.in_trash,
      in_trash: b.in_trash,
      type: b.type,
      [b.type]: content,
    };
  }

  // ─── File uploads ───

  private upload(id: string) {
    const u = this.uploads.get(id);
    if (!u) throw new ApiError(404, "object_not_found", `Could not find file upload with ID: ${id}.`);
    return u;
  }

  private createUpload(body: any) {
    onlyKeys(body, ["mode", "filename", "content_type", "number_of_parts", "external_url"], "body");
    if (body.mode && body.mode !== "single_part") throw invalid(`The mock supports mode "single_part" only.`);
    if (typeof body.filename !== "string" || !body.filename || body.filename.length > 900) throw invalid("body.filename should be a non-empty string.");
    const type = body.content_type ?? "application/octet-stream";
    if (!IMAGE_TYPES.has(type) && !type.startsWith("text/") && type !== "application/pdf") throw invalid(`content_type ${type} is not supported.`);
    const u: MockUpload = { id: randomUUID(), filename: body.filename, content_type: type, status: "pending", created_time: now() };
    this.uploads.set(u.id, u);
    return this.uploadJson(u);
  }

  private async sendUpload(id: string, headers: Headers, raw: Buffer) {
    const u = this.upload(id);
    if (u.status !== "pending") throw invalid(`File upload ${id} is in status ${u.status}; it can't be sent again.`);
    const ct = headers.get("content-type") ?? "";
    if (!ct.startsWith("multipart/form-data")) throw invalid("Send a file upload as multipart/form-data.");
    const form = await new Request("http://mock/", { method: "POST", headers: { "content-type": ct }, body: new Uint8Array(raw) }).formData();
    const file = form.get("file");
    if (!file || typeof file === "string") throw invalid("The multipart body should have a `file` field.");
    if (file.size > 20 * 1024 * 1024) throw invalid("Files sent in a single part must be at most 20MB.");
    u.bytes = Buffer.from(await file.arrayBuffer());
    u.status = "uploaded";
    return this.uploadJson(u);
  }

  private uploadJson(u: MockUpload) {
    return {
      object: "file_upload",
      id: u.id,
      created_time: u.created_time,
      expiry_time: new Date(Date.parse(u.created_time) + 3600_000).toISOString(),
      status: u.status,
      filename: u.filename,
      content_type: u.content_type,
      content_length: u.bytes?.length ?? null,
      upload_url: u.status === "pending" ? `${this.baseUrl}/v1/file_uploads/${u.id}/send` : undefined,
    };
  }

  fileBytes(id: string) {
    return this.uploads.get(id);
  }

  // ─── As a user (tests and preview) ───

  /** The live tree under a page, as the preview draws it. */
  tree(pageId: string): unknown {
    const page = this.pages.get(normId(pageId) ?? pageId);
    if (!page) return null;
    const node = (id: string): unknown => {
      const b = this.blocks.get(id)!;
      return { ...this.blockJson(b), children: b.children.filter((c) => !this.blocks.get(c)?.in_trash).map(node) };
    };
    return {
      id: page.id,
      title: page.title,
      icon: page.icon ?? null,
      children: page.children.filter((c) => !this.blocks.get(c)?.in_trash).map(node),
      subpages: [...this.pages.values()].filter((p) => p.parent.type === "page_id" && p.parent.page_id === page.id).map((p) => ({ id: p.id, title: p.title })),
    };
  }

  /** A user's edit: tick a to-do, change text, set a date mention, or change table cells. */
  userEdit(edit: { blockId: string; checked?: boolean; text?: string; date?: { start: string; end?: string | null } | null; cells?: string[] }) {
    const b = this.block(normId(edit.blockId) ?? edit.blockId);
    if (edit.checked !== undefined) {
      if (b.type !== "to_do") throw invalid("Only to-dos can be ticked.");
      b.content.checked = edit.checked;
    }
    if (edit.text !== undefined) b.content.rich_text = edit.text ? [{ type: "text", text: { content: edit.text } }] : [];
    if (edit.date !== undefined)
      b.content.rich_text = edit.date ? [{ type: "mention", mention: { type: "date", date: { start: edit.date.start, end: edit.date.end ?? null } } }] : [];
    if (edit.cells) {
      if (b.type !== "table_row") throw invalid("Only table rows have cells.");
      b.content.cells = edit.cells.map((c) => (c ? [{ type: "text", text: { content: c } }] : []));
    }
    b.last_edited_time = now();
    b.last_edited_by = "user";
    return this.blockJson(b);
  }
}

function onlyKeys(obj: any, allowed: string[], at: string) {
  if (!obj || typeof obj !== "object") return;
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw invalid(`${at}.${k} should be not present, instead was \`${JSON.stringify(obj[k])?.slice(0, 60)}\`.`);
}

function checkUrl(url: unknown, at: string) {
  if (typeof url !== "string" || url.length > 2000) throw invalid(`${at} should be a URL of at most 2000 characters.`);
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
  } catch {
    throw invalid(`${at} should be a valid URL, instead was "${String(url).slice(0, 80)}".`);
  }
}

const ANNOTATIONS = ["bold", "italic", "strikethrough", "underline", "code", "color"];

function checkRichText(items: unknown, at: string) {
  if (!Array.isArray(items)) throw invalid(`${at} should be an array.`);
  if (items.length > 100) throw invalid(`${at}.length should be ≤ \`100\`, instead was \`${items.length}\`.`);
  items.forEach((item: any, i) => {
    const p = `${at}[${i}]`;
    if (!item || typeof item !== "object") throw invalid(`${p} should be an object.`);
    const kind = item.type ?? (item.text ? "text" : item.mention ? "mention" : item.equation ? "equation" : undefined);
    onlyKeys(item, ["type", "text", "mention", "equation", "annotations"], p);
    if (kind === "text") {
      onlyKeys(item.text, ["content", "link"], `${p}.text`);
      if (typeof item.text?.content !== "string") throw invalid(`${p}.text.content should be a string.`);
      if (item.text.content.length > 2000) throw invalid(`${p}.text.content.length should be ≤ \`2000\`, instead was \`${item.text.content.length}\`.`);
      if (item.text.link != null) checkUrl(item.text.link.url, `${p}.text.link.url`);
    } else if (kind === "mention") {
      const m = item.mention;
      if (m?.type !== "date" && !m?.date) throw invalid(`${p}.mention: the mock supports date mentions only.`);
      if (!/^\d{4}-\d{2}-\d{2}/.test(String(m.date?.start ?? ""))) throw invalid(`${p}.mention.date.start should be an ISO 8601 date.`);
    } else if (kind === "equation") {
      if (typeof item.equation?.expression !== "string" || item.equation.expression.length > 1000) throw invalid(`${p}.equation.expression should be a string of at most 1000 characters.`);
    } else throw invalid(`${p}.type should be one of text, mention, equation.`);
    if (item.annotations !== undefined) {
      onlyKeys(item.annotations, ANNOTATIONS, `${p}.annotations`);
      if (item.annotations.color !== undefined && !COLORS.has(item.annotations.color)) throw invalid(`${p}.annotations.color should be a valid color.`);
    }
  });
}

function richOut(item: any) {
  const annotations = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default", ...item.annotations };
  if ((item.type ?? "text") === "text")
    return { type: "text", text: { content: item.text.content, link: item.text.link ?? null }, annotations, plain_text: item.text.content, href: item.text.link?.url ?? null };
  if (item.type === "mention" || item.mention) {
    const d = item.mention.date;
    return { type: "mention", mention: { type: "date", date: { start: d.start, end: d.end ?? null, time_zone: null } }, annotations, plain_text: d.end ? `${d.start} → ${d.end}` : d.start, href: null };
  }
  return { type: "equation", equation: { expression: item.equation.expression }, annotations, plain_text: item.equation.expression, href: null };
}

// ─── HTTP server ───

const previewDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../preview");
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };

export interface RunningMock {
  mock: MockNotion;
  url: string;
  close(): Promise<void>;
}

export function startMockNotion(options: MockOptions = {}): Promise<RunningMock> {
  const mock = new MockNotion(options);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const text = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
      res.end(text);
    };
    try {
      if (url.pathname.startsWith("/v1/")) {
        const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (v == null ? [] : [[k, Array.isArray(v) ? v.join(",") : v]])) as [string, string][]);
        const out = await mock.handle(req.method ?? "GET", url, headers, raw);
        return send(out.status, out.body, out.headers);
      }
      if (url.pathname === "/" ) return send(302, "", { location: "/preview/" });
      if (url.pathname.startsWith("/files/")) {
        const up = mock.fileBytes(url.pathname.split("/")[2]);
        if (!up?.bytes) return send(404, { error: "not found" });
        res.writeHead(200, { "content-type": up.content_type, "cache-control": "max-age=3600" });
        return res.end(up.bytes);
      }
      if (url.pathname === "/__mock/tree") return send(200, mock.tree(url.searchParams.get("page") ?? mock.rootPageId));
      if (url.pathname === "/__mock/root") return send(200, { id: mock.rootPageId });
      if (url.pathname === "/__mock/stats") return send(200, mock.stats);
      if (url.pathname === "/__mock/reset" && req.method === "POST") return (mock.reset(), send(200, { ok: true }));
      if (url.pathname === "/__mock/edit" && req.method === "POST") return send(200, mock.userEdit(JSON.parse(raw.toString() || "{}")));
      if (url.pathname.startsWith("/preview")) {
        const rel = url.pathname.replace(/^\/preview\/?/, "") || "index.html";
        const file = path.join(previewDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));
        if (!file.startsWith(previewDir) || !fs.existsSync(file)) return send(404, { error: "not found" });
        res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
        return res.end(fs.readFileSync(file));
      }
      send(404, { object: "error", status: 404, code: "invalid_request_url", message: "Invalid request URL." });
    } catch (e) {
      const err = e as ApiError;
      send(err.status ?? 500, { object: "error", status: err.status ?? 500, code: err.code ?? "internal_server_error", message: err.message });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      const url = `http://${options.host ?? "127.0.0.1"}:${addr.port}`;
      mock.baseUrl = url;
      resolve({
        mock,
        url,
        close: () => new Promise((r) => {
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      });
    });
  });
}

// `npm run mock`: a standalone mock with the preview, on the project's dev port
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const port = Number(process.env.PORT ?? 5304);
  startMockNotion({ port, log: true }).then(({ url, mock }) => {
    console.log(`Mock Notion API: ${url}/v1  (token: ${mock.token}, root page: ${mock.rootPageId})`);
    console.log(`Preview:         ${url}/preview/`);
  });
}
