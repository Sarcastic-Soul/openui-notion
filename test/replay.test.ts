import { describe, expect, it } from "vitest";
import { chunkText, replayChunks } from "../src/stream/replay.js";

describe("replay", () => {
  it("chunks text without losing anything", async () => {
    const t = 'root = Stack([a])\na = TextContent("hello world, this is streamed")';
    expect(chunkText(t, 10).join("")).toBe(t);
    let acc = "";
    for await (const c of replayChunks(t, { chunkSize: 7, delayMs: 0 })) acc += c;
    expect(acc).toBe(t);
  });
});
