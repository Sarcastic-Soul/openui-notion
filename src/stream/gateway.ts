// Live mode: stream an answer from an OpenAI-compatible chat completions endpoint
// (OpenUI Gateway by default). The API key is read by the caller from the environment and only
// sent in the Authorization header; it is never logged.
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompletionOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
}

export const DEFAULT_GATEWAY = "https://api.thesys.dev/v1";
export const DEFAULT_MODEL = "google/gemini-4-hydrogen-free";

/** An error the gateway sent, with its `type` and `message` kept as they are. */
export class GatewayError extends Error {
  constructor(
    message: string,
    readonly type?: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export async function* streamCompletion(options: CompletionOptions): AsyncGenerator<string> {
  const res = await fetch(`${(options.baseUrl ?? DEFAULT_GATEWAY).replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
    body: JSON.stringify({ model: options.model ?? DEFAULT_MODEL, messages: options.messages, stream: true }),
    signal: options.signal,
  });
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string; type?: string } } | null;
    throw new GatewayError(body?.error?.message ?? `Gateway request failed (${res.status})`, body?.error?.type, res.status);
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(part, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      // A refused streaming request arrives as an error chunk
      if (json.error) throw new GatewayError(json.error.message ?? "Gateway error", json.error.type, json.error.code);
      const delta = json.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) yield delta;
    }
  }
}
