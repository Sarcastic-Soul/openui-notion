// The handful of Notion endpoints the renderer uses, over @notionhq/client.
import { Client } from "@notionhq/client";
import { rateLimitedFetch, type LimitedFetch } from "./limiter.js";

export type Position = { type: "start" } | { type: "end" } | { type: "after_block"; after_block: { id: string } };

/** A block as Notion returns it (only the fields the renderer reads). */
export interface NotionBlock {
  id: string;
  type: string;
  has_children?: boolean;
  in_trash?: boolean;
  archived?: boolean;
  [type: string]: any;
}

export interface NotionApi {
  append(parentId: string, children: object[], position?: Position): Promise<NotionBlock[]>;
  update(blockId: string, body: object): Promise<void>;
  remove(blockId: string): Promise<void>;
  children(blockId: string): Promise<NotionBlock[]>;
  /** Creates a single-part file upload, sends the bytes, and returns the upload id. */
  upload(filename: string, contentType: string, bytes: Uint8Array): Promise<string>;
  createPage(parentPageId: string, title: string, icon?: string): Promise<string>;
}

export interface ClientApiOptions {
  auth: string;
  /** Another Notion-compatible server, such as the local mock. */
  baseUrl?: string;
  rps?: number;
  notionVersion?: string;
  onRetry?(info: { status: number; waitMs: number; url: string }): void;
}

export class ClientApi implements NotionApi {
  readonly client: Client;
  readonly fetch: LimitedFetch;

  constructor(options: ClientApiOptions) {
    this.fetch = rateLimitedFetch({ rps: options.rps ?? 3, onRetry: options.onRetry });
    this.client = new Client({
      auth: options.auth,
      baseUrl: options.baseUrl,
      notionVersion: options.notionVersion,
      fetch: this.fetch as any,
      // The limiter retries 429s for every request; the SDK must not retry on its own too
      retry: false,
    });
  }

  async append(parentId: string, children: object[], position?: Position) {
    const res = await this.client.blocks.children.append({
      block_id: parentId,
      children: children as any,
      ...(position ? { position: position as any } : {}),
    });
    return res.results as NotionBlock[];
  }

  async update(blockId: string, body: object) {
    await this.client.blocks.update({ block_id: blockId, ...(body as any) });
  }

  async remove(blockId: string) {
    await this.client.blocks.delete({ block_id: blockId });
  }

  async children(blockId: string) {
    const out: NotionBlock[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.client.blocks.children.list({ block_id: blockId, page_size: 100, start_cursor: cursor });
      out.push(...(res.results as NotionBlock[]));
      cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
    } while (cursor);
    return out;
  }

  async upload(filename: string, contentType: string, bytes: Uint8Array) {
    const created = await this.client.fileUploads.create({ mode: "single_part", filename, content_type: contentType });
    await this.client.fileUploads.send({
      file_upload_id: created.id,
      file: { filename, data: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: contentType }) },
    });
    return created.id;
  }

  async createPage(parentPageId: string, title: string, icon?: string) {
    const page = await this.client.pages.create({
      parent: { page_id: parentPageId },
      properties: { title: { title: [{ type: "text", text: { content: title.slice(0, 2000) } }] } } as any,
      ...(icon ? { icon: { type: "emoji", emoji: icon as any } } : {}),
    });
    return page.id;
  }
}

/** A page id from a raw id, a dashed id, or a notion.so URL. */
export function parsePageId(input: string): string {
  const s = input.trim();
  const m = /([0-9a-f]{32})(?:[?#].*)?$/i.exec(s.replace(/-/g, "")) ?? /([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})/i.exec(s);
  if (!m) return s;
  const hex = m[1].replace(/-/g, "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
