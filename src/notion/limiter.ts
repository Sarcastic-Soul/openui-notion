// One gate for every Notion request: requests start at most `rps` per second, one after the
// other (one in flight at a time, in call order, so requests made from the background, such as
// chart uploads, take turns with the page writes instead of bunching up), and a 429 (or 529)
// waits for Retry-After and tries again. Plugged into
// @notionhq/client as its `fetch`, so pagination and file uploads are paced too.

export interface LimiterStats {
  requests: number;
  rateLimited: number;
  retries: number;
}

export interface LimitedFetchOptions {
  /** Requests per second. Notion's standard limit is about 3 (180 per minute). */
  rps?: number;
  fetch?: typeof fetch;
  /** How often a 429 or a transient error is retried before giving up. */
  maxRetries?: number;
  onRetry?(info: { status: number; waitMs: number; url: string }): void;
}

export type LimitedFetch = typeof fetch & { stats: LimiterStats };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function rateLimitedFetch(options: LimitedFetchOptions = {}): LimitedFetch {
  const rps = options.rps ?? 3;
  // A little slack, so the server never counts rps + 1 starts inside one second
  const gap = 1000 / rps + 10;
  const base = options.fetch ?? globalThis.fetch;
  const maxRetries = options.maxRetries ?? 6;
  const stats: LimiterStats = { requests: 0, rateLimited: 0, retries: 0 };
  let nextStart = 0;
  let chain: Promise<void> = Promise.resolve();

  /** Waits for this request's start slot; slots are handed out in call order. */
  const slot = (delayAfter = 0) => {
    const mine = chain.then(async () => {
      const now = Date.now();
      const start = Math.max(now, nextStart);
      nextStart = start + gap + delayAfter;
      if (start > now) await sleep(start - now);
      // Started later than planned (a busy event loop): the next one keeps its distance from now
      nextStart = Math.max(nextStart, Date.now() + gap + delayAfter);
    });
    chain = mine.catch(() => {});
    return mine;
  };

  /** One request in flight at a time, in call order: until its response (headers) arrives. */
  let lane: Promise<unknown> = Promise.resolve();
  const inLane = <T>(run: () => Promise<T>): Promise<T> => {
    const mine = lane.then(run);
    lane = mine.catch(() => {});
    return mine;
  };

  const limited = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const idempotent = method === "GET" || method === "DELETE";
    for (let attempt = 0; ; attempt++) {
      const res = await inLane(async () => {
        await slot();
        stats.requests++;
        return base(input, init);
      });
      const transient = (res.status >= 500 && res.status !== 501 && idempotent) || res.status === 529;
      if ((res.status !== 429 && !transient) || attempt >= maxRetries) return res;
      let waitMs: number;
      if (res.status === 429 || res.status === 529) {
        const body = (await res.clone().json().catch(() => null)) as { code?: string } | null;
        if (body?.code === "public_api_request_blocked") return res;
        stats.rateLimited++;
        const header = Number(res.headers.get("retry-after"));
        waitMs = (Number.isFinite(header) && header > 0 ? header : 1) * 1000;
      } else waitMs = Math.min(8000, 500 * 2 ** attempt) * (0.75 + Math.random() / 2);
      stats.retries++;
      options.onRetry?.({ status: res.status, waitMs, url: String(input) });
      // Everyone waits: the whole connection is over its budget, not just this request
      nextStart = Math.max(nextStart, Date.now() + waitMs);
      await res.body?.cancel().catch(() => {});
    }
  }) as LimitedFetch;
  limited.stats = stats;
  return limited;
}
