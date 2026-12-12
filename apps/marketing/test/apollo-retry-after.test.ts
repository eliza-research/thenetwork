import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { createApolloEnrichmentAdapter } from "../src/adapters/apollo.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const BASE_MS = Date.parse("2026-12-11T08:00:00Z");

async function searchAfter429(retryAfter: string): Promise<{ ok: boolean; calls: number; sleeps: number[] }> {
  const clock = new SimClock(BASE_MS);
  const store = new MemoryMarketingStore({ clock });
  const sleeps: number[] = [];
  let calls = 0;
  const fetchFn: typeof fetch = () => {
    calls += 1;
    if (calls === 1) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "retry-after": retryAfter },
        }),
      );
    }
    return Promise.resolve(new Response(JSON.stringify({ people: [] }), { status: 200 }));
  };
  const apollo = createApolloEnrichmentAdapter({
    store,
    clock,
    fetchFn,
    env: { APOLLO_API_KEY: "ap_k", MARKETING_LIVE_BILLING: "1" },
    sleepFn: (ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  const result = await apollo.searchPeople({ city: "nyc" });
  return { ok: result.ok, calls, sleeps };
}

describe("Apollo 429 Retry-After", () => {
  test("honors an HTTP-date Retry-After instead of retrying after one second", async () => {
    const r = await searchAfter429(new Date(BASE_MS + 8000).toUTCString());
    expect(r).toEqual({ ok: true, calls: 2, sleeps: [8000] });
  });

  test("honors fractional and zero delay-seconds", async () => {
    expect((await searchAfter429("2.5")).sleeps).toEqual([2500]);
    expect((await searchAfter429("0")).sleeps).toEqual([0]);
  });

  test("falls back to the attempt delay for an unreadable header", async () => {
    expect((await searchAfter429("soon")).sleeps).toEqual([1000]);
  });
});
