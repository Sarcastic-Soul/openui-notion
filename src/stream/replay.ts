// Replay: a saved OpenUI Lang program streamed as if a model were writing it (no model call).
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Splits text into chunks of roughly `size` characters, breaking after spaces when it can. */
export function chunkText(text: string, size = 24): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + size);
    const space = text.lastIndexOf(" ", end);
    if (end < text.length && space > i + size / 2) end = space + 1;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

export async function* replayChunks(text: string, options: { chunkSize?: number; delayMs?: number } = {}) {
  for (const chunk of chunkText(text, options.chunkSize ?? 24)) {
    if (options.delayMs) await sleep(options.delayMs);
    yield chunk;
  }
}
