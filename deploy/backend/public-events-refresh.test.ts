import { describe, expect, test } from "vitest";
import { createPublicEventRefresh } from "./public-events.ts";

const asOf = Date.UTC(2026, 9, 6, 12);

// A lease whose advisory lock is free and whose last recorded scan is the
// given checked_at; the feed is down, so a refresh that decides a scan is
// due surfaces the feed failure instead of returning not_due.
function refreshWith(checkedAt: Date | null, feedCalls: { count: number }) {
  const lease = Object.assign(
    async (strings: TemplateStringsArray) => {
      const query = strings.join("?");
      if (query.includes("pg_try_advisory_lock")) return [{ locked: true }];
      if (query.includes("max(checked_at)")) return [{ checked_at: checkedAt }];
      return [];
    },
    { release: () => {} },
  );
  return createPublicEventRefresh({
    sql: { reserve: async () => lease } as never,
    clock: { now: () => asOf } as never,
    request: (async () => { feedCalls.count++; return new Response(null, { status: 503 }); }) as typeof fetch,
    env: {} as never,
  });
}

describe("createPublicEventRefresh", () => {
  test("a checked_at in the future does not suppress the daily scan", async () => {
    const feedCalls = { count: 0 };
    const refresh = refreshWith(new Date(asOf + 30 * 86_400_000), feedCalls);
    await expect(refresh()).rejects.toThrow(/HTTP 503/);
    expect(feedCalls.count).toBe(1);
  });

  test("an invalid checked_at is no recorded scan, not a throw on every tick", async () => {
    const feedCalls = { count: 0 };
    const refresh = refreshWith(new Date(Number.NaN), feedCalls);
    await expect(refresh()).rejects.toThrow(/HTTP 503/);
    expect(feedCalls.count).toBe(1);
  });

  test("a scan recorded an hour ago is still not due", async () => {
    const feedCalls = { count: 0 };
    const refresh = refreshWith(new Date(asOf - 3_600_000), feedCalls);
    expect(await refresh()).toEqual({ kind: "not_due" });
    expect(feedCalls.count).toBe(0);
  });
});
