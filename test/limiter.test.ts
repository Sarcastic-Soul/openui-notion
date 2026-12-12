import { describe, expect, it } from "vitest";
import { rateLimitedFetch } from "../src/notion/limiter.js";

const ok = () => new Response("{}", { status: 200 });

describe("rate limited fetch", () => {
  it("spaces requests to the requested rate", async () => {
    const starts: number[] = [];
    const f = rateLimitedFetch({ rps: 10, fetch: (async () => (starts.push(Date.now()), ok())) as typeof fetch });
    await Promise.all(Array.from({ length: 6 }, () => f("http://x/v1/blocks")));
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(90);
  });

  it("waits Retry-After on a 429 and retries", async () => {
    let calls = 0;
    const t0 = Date.now();
    const f = rateLimitedFetch({
      rps: 100,
      fetch: (async () => (++calls === 1 ? new Response('{"code":"rate_limited"}', { status: 429, headers: { "retry-after": "1" } }) : ok())) as typeof fetch,
    });
    const res = await f("http://x/v1/blocks", { method: "PATCH" });
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(950);
    expect(f.stats.rateLimited).toBe(1);
  });

  it("retries a 502 for reads but not for writes", async () => {
    let calls = 0;
    const flaky = (async () => (++calls % 2 ? new Response("{}", { status: 502 }) : ok())) as typeof fetch;
    const f = rateLimitedFetch({ rps: 100, fetch: flaky });
    expect((await f("http://x/v1/blocks/a/children")).status).toBe(200);
    calls = 0;
    expect((await f("http://x/v1/blocks/a/children", { method: "PATCH" })).status).toBe(502);
  });
});
