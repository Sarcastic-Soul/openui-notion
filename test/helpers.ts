import { ClientApi } from "../src/notion/api.js";
import { startMockNotion, type MockOptions, type RunningMock } from "../src/mock/server.js";

/** A mock Notion server and a client for it. Fast settings unless the test asks for real limits. */
export async function mockNotion(options: MockOptions & { rps?: number } = {}) {
  const running: RunningMock = await startMockNotion({ perSecond: 1000, perMinute: 100_000, ...options });
  const api = new ClientApi({ auth: running.mock.token, baseUrl: running.url, rps: options.rps ?? 500 });
  return { ...running, api, root: running.mock.rootPageId };
}

export type MockHandle = Awaited<ReturnType<typeof mockNotion>>;

/** The page as a compact outline: "type: text" lines, children indented. */
export function outline(tree: any, depth = 0): string[] {
  const out: string[] = [];
  for (const b of tree.children ?? []) {
    const c = b[b.type] ?? {};
    const text = (c.rich_text ?? []).map((r: any) => r.plain_text).join("");
    const extra = b.type === "to_do" ? ` [${c.checked ? "x" : " "}]` : b.type === "table_row" ? ` ${c.cells.map((cell: any[]) => cell.map((r) => r.plain_text).join("")).join(" | ")}` : "";
    out.push(`${"  ".repeat(depth)}${b.type}${extra}${text ? `: ${text}` : ""}`);
    out.push(...outline(b, depth + 1));
  }
  return out;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every block of a page tree, depth first. */
export function allBlocks(tree: any): any[] {
  return (tree.children ?? []).flatMap((b: any) => [b, ...allBlocks(b)]);
}

export function blockText(b: any): string {
  if (b.type === "table_row") return b.table_row.cells.map((c: any[]) => c.map((r) => r.plain_text).join("")).join(" | ");
  return (b[b.type]?.rich_text ?? []).map((r: any) => r.plain_text).join("");
}

/** The first block whose type matches and whose text includes `contains`. */
export function findBlock(tree: any, type: string, contains: string): any {
  const b = allBlocks(tree).find((x) => x.type === type && blockText(x).includes(contains));
  if (!b) throw new Error(`No ${type} with "${contains}" in:\n${outline(tree).join("\n")}`);
  return b;
}
